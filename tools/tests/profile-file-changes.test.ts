/**
 * The profile API and the ordinary file API work on the same file. A profile read keeps the
 * parsed file, so every other way to change that file has to drop the copy; the reads and the
 * edits that follow start from what is on the disk.
 */

import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { ZipArchive, ZipEntry } from "@bottleship/formats/zip";
import { CHILD_IO_BYTES, createChildVfsClient, createChildVfsServer } from "../../src/worker/core/child-vfs";
import { Scheduler } from "../../src/worker/core/scheduler/scheduler";
import { System } from "../../src/worker/core/system";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { exports as fileIo, resetFileIoState } from "../../src/worker/modules/kernel32/file-io";
import { exports as profile, resetIniCache } from "../../src/worker/modules/kernel32/profile";
import { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import { installFakeOpfs } from "./fixtures/fake-opfs";

const system = System.getInstance() as any;
const saved = {
    fileSystem: system.fileSystem, scheduler: system.scheduler, process: system.process, navigator: globalThis.navigator,
};
const GENERIC_READ = 0x80000000, GENERIC_WRITE = 0x40000000;
const CREATE_ALWAYS = 2, OPEN_EXISTING = 3, OPEN_ALWAYS = 4, TRUNCATE_EXISTING = 5;
const S1 = 0x11000, S2 = 0x11400, S3 = 0x11800, S4 = 0x11c00, OUT = 0x12000, DATA = 0x13000, COUNT = 0x14000, VIEW = 0x15000;
const INI = "C:\\G\\Game.ini", OTHER = "C:\\G\\other.txt", ROM_INI = "C:\\rom.ini";
const OLD = "[Set]\r\nKey=old\r\n", NEW = "[Set]\r\nKey=new\r\n";
let mem: Uint8Array;
let vfs: VirtualFileSystem;

beforeEach(async () => {
    installFakeOpfs();
    resetIniCache();
    vfs = new VirtualFileSystem();
    const entry: ZipEntry = { name: "rom.ini", compressedSize: 9, uncompressedSize: 9, compression: 0, localHeaderOffset: 0, isDirectory: false };
    vfs.mountRom({ readEntryRangeSync: () => null } as unknown as ZipArchive, "rom", new Map([["rom.ini", entry]]));
    await vfs.initOverlay("test:profile-changes");
    vfs.createDirectorySync("C:\\G");
    mem = new Uint8Array(1 << 17);
    Mem.bind(() => mem);
    system.fileSystem = vfs;
    system.scheduler = new Scheduler();
    system.process = {
        getCurrentMemory: () => mem, memory: { alloc: () => VIEW, getSize: () => undefined }, resetGeneration: 0,
        addressSpace: { validateRange: (at: number, size: number) => at > 0 && at + size <= mem.length, getRegion: () => null },
    };
    resetFileIoState();
    store(INI, OLD);
});
afterAll(() => {
    resetFileIoState();
    resetIniCache();
    system.fileSystem = saved.fileSystem;
    system.scheduler = saved.scheduler;
    system.process = saved.process;
    (globalThis as any).navigator = saved.navigator;
});

const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);
function put(at: number, s: string): number {
    mem.fill(0, at, at + 0x400);
    mem.set(bytes(s), at);
    return at;
}
function store(path: string, s: string): void {
    vfs.writeSync(vfs.openSync(path, GENERIC_WRITE, CREATE_ALWAYS)!, bytes(s));
}
async function call(table: Record<string, any>, name: string, ...args: number[]): Promise<number> {
    const r = await table[name]({ esp: 0x800 }, mem, args);
    return (typeof r === "number" ? r : r.value) >>> 0;
}
const win = (name: string, ...args: number[]) => call(fileIo, name, ...args);
const open = (path: string, access: number, disposition: number) => win("CreateFileA", put(S1, path), access, 3, 0, disposition, 0x80, 0);
async function writeFile(handle: number, s: string): Promise<void> {
    expect(await win("WriteFile", handle, put(DATA, s), s.length, COUNT, 0)).toBe(1);
}
async function key(file = INI, name = "Key"): Promise<string> {
    const n = await call(profile, "GetPrivateProfileStringA", put(S1, "Set"), put(S2, name), put(S3, "none"), OUT, 0x100, put(S4, file));
    return new TextDecoder().decode(mem.slice(OUT, OUT + n));
}
const setKey = (name: string, value: string, file = INI) =>
    call(profile, "WritePrivateProfileStringA", put(S1, "Set"), put(S2, name), put(S3, value), put(S4, file));
async function disk(path = INI): Promise<string> {
    return new TextDecoder().decode(await vfs.read(vfs.openSync(path, GENERIC_READ, OPEN_EXISTING)!, 4096));
}

/** Each entry changes INI from OLD; the value is what a profile read must answer afterwards. */
const changes: Record<string, [change: () => Promise<unknown>, value: string]> = {
    "CreateFile CREATE_ALWAYS and WriteFile": [async () => {
        const h = await open(INI, GENERIC_WRITE, CREATE_ALWAYS);
        await writeFile(h, NEW);
        await win("CloseHandle", h);
    }, "new"],
    "WriteFile into the existing file": [async () => {
        const h = await open(INI, GENERIC_WRITE, OPEN_EXISTING);
        await win("SetFilePointer", h, OLD.indexOf("old"), 0, 0);
        await writeFile(h, "new");
    }, "new"],
    "a path in another case and with '..'": [async () => {
        await writeFile(await open("c:/g/../G/GAME.INI", GENERIC_WRITE, OPEN_ALWAYS), NEW);
    }, "new"],
    "CreateFile TRUNCATE_EXISTING": [() => open(INI, GENERIC_WRITE, TRUNCATE_EXISTING), "none"],
    "SetEndOfFile": [async () => {
        const h = await open(INI, GENERIC_WRITE, OPEN_EXISTING);
        await win("SetFilePointer", h, OLD.indexOf("ld"), 0, 0);
        expect(await win("SetEndOfFile", h)).toBe(1);
    }, "o"],
    "DeleteFile": [() => win("DeleteFileA", put(S1, INI)), "none"],
    "MoveFile away": [() => win("MoveFileA", put(S1, INI), put(S2, OTHER)), "none"],
    "MoveFileEx over it": [async () => {
        store(OTHER, NEW);
        expect(await win("MoveFileExA", put(S1, OTHER), put(S2, INI), 1)).toBe(1);
    }, "new"],
    "CopyFile over it": [async () => {
        store(OTHER, NEW);
        expect(await win("CopyFileA", put(S1, OTHER), put(S2, INI), 0)).toBe(1);
    }, "new"],
    "a flushed file mapping": [async () => {
        const h = await open(INI, (GENERIC_READ | GENERIC_WRITE) >>> 0, OPEN_EXISTING);
        const mapping = await win("CreateFileMappingA", h, 0, 4, 0, 0, 0);
        expect(await win("MapViewOfFile", mapping, 2, 0, 0, 0)).toBe(VIEW);
        mem.set(bytes("new"), VIEW + OLD.indexOf("old"));
        expect(await win("FlushViewOfFile", VIEW, 0)).toBe(1);
    }, "new"],
    "a synchronous write, as the CRT does it": [async () => store(INI, NEW), "new"],
    "a structured-storage commit": [() => vfs.replaceFile(INI, bytes(NEW)), "new"],
    "a child process": [async () => {
        const serve = createChildVfsServer(vfs, new SharedArrayBuffer(CHILD_IO_BYTES));
        await serve({ method: "deleteFile", args: [INI] });
    }, "none"],
};

for (const [name, [change, value]] of Object.entries(changes)) {
    test(`a profile read sees ${name}`, async () => {
        expect(await key()).toBe("old");
        await change();
        expect(await key()).toBe(value);
        // An edit starts from the new contents too.
        const before = vfs.fileExists(INI) ? await disk() : "";
        expect(await setKey("Added", "1")).toBe(1);
        const after = await disk();
        expect(after.startsWith(before.trimEnd())).toBe(true);
        expect(after).toContain("\r\nAdded=1");
        expect(await key()).toBe(value);
    });
}

test("a file created after a read that did not find it is found", async () => {
    expect(await key(OTHER)).toBe("none");
    store(OTHER, NEW);
    expect(await key(OTHER)).toBe("new");
});

test("a profile write is visible to file handles, including one opened before it", async () => {
    const h = await open(INI, GENERIC_READ, OPEN_EXISTING);
    expect(await win("ReadFile", h, DATA, 4, COUNT, 0)).toBe(1);
    expect(await setKey("Key", "new")).toBe(1);
    await win("SetFilePointer", h, 0, 0, 0);
    expect(await win("ReadFile", h, DATA, 0x100, COUNT, 0)).toBe(1);
    expect(new TextDecoder().decode(mem.slice(DATA, DATA + Mem.readUint32(COUNT)!))).toBe(NEW);
});

test("writes to other files leave the parsed copy in place", async () => {
    expect(await key()).toBe("old");
    const openSync = spyOn(vfs, "openSync");
    const h = vfs.openSync(OTHER, GENERIC_WRITE, CREATE_ALWAYS)!;
    for (let i = 0; i < 100; i++) vfs.writeSync(h, bytes("x"));
    openSync.mockClear();
    expect(await key()).toBe("old");
    expect(openSync).not.toHaveBeenCalled();
});

test("reverting a file to the shipped one drops the copy", async () => {
    store(ROM_INI, NEW);
    expect(await key(ROM_INI)).toBe("new");
    expect((await vfs.revertToRom(ROM_INI)).reverted).toBe(true);
    vfs.read = async () => bytes("[Set]\r\nKe");
    expect(await key(ROM_INI)).toBe("none");
});

describe("a file whose bytes are not resident", () => {
    /** The next read misses synchronously and waits for `finish`, which hands out what it read at its start. */
    function deferRead(): { finish: () => void } {
        const readSync = spyOn(vfs, "readSync").mockImplementationOnce(() => null);
        const read = vfs.read.bind(vfs);
        const gate = Promise.withResolvers<void>();
        const slow = spyOn(vfs, "read").mockImplementationOnce(async (handle, length) => {
            const data = (await read(handle, length)).slice();
            await gate.promise;
            readSync.mockRestore();
            slow.mockRestore();
            return data;
        });
        return { finish: gate.resolve };
    }

    test("a change during the read is not hidden by what the read returns", async () => {
        const { finish } = deferRead();
        const first = key();
        await Bun.sleep(0);
        store(INI, NEW);
        finish();
        await first;
        expect(await key()).toBe("new");
    });

    test("an edit waits for the contents and keeps what was written meanwhile", async () => {
        const { finish } = deferRead();
        const edit = setKey("Added", "1");
        await Bun.sleep(0);
        store(INI, NEW + "Other=2\r\n");
        finish();
        expect(await edit).toBe(1);
        expect(await disk()).toBe(NEW + "Other=2\r\nAdded=1\r\n");
    });

    test("an edit that cannot read the file leaves it alone", async () => {
        spyOn(vfs, "readSync").mockImplementationOnce(() => null);
        spyOn(vfs, "read").mockImplementationOnce(async () => new Uint8Array(3));
        expect(await setKey("Added", "1")).toBe(0);
        spyOn(vfs, "readSync").mockImplementationOnce(() => null);
        spyOn(vfs, "duplicateHandle").mockImplementationOnce(() => { throw new Error("closed"); });
        expect(await setKey("Added", "1")).toBe(0);
        expect(await disk()).toBe(OLD);
    });
});

test("in a child process, its own file writes drop its copy", async () => {
    // The child blocks on the mailbox; here the request is answered before it waits.
    const buffer = new SharedArrayBuffer(CHILD_IO_BYTES);
    const control = new Int32Array(buffer, 0, 2), payload = new Uint8Array(buffer, 8);
    let contents = OLD;
    const client = createChildVfsClient(buffer, ({ method, args }) => {
        const answers: Record<string, () => unknown> = {
            openSync: () => ({ childHandle: 1, kind: "file", path: INI, access: 0, source: "overlay" }),
            getFileSize: () => contents.length,
            read: () => ({ childBytes: [...bytes(contents)] }),
            write: () => { contents = new TextDecoder().decode(args[1] as Uint8Array); return contents.length; },
        };
        const reply = bytes(JSON.stringify({ value: answers[method]!() }));
        payload.set(reply);
        Atomics.store(control, 1, reply.length);
        Atomics.store(control, 0, 1);
    }, "C:\\G");
    system.fileSystem = client;
    expect(await key()).toBe("old");
    client.writeSync(client.openSync(INI, GENERIC_WRITE, OPEN_EXISTING)!, bytes(NEW));
    expect(await key()).toBe("new");
});
