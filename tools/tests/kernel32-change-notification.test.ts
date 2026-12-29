/**
 * FindFirstChangeNotification handles are waitable objects signalled by changes the VFS
 * makes under the watched directory, filtered by FILE_NOTIFY_CHANGE_* class and the
 * subtree flag. A handle stays signalled until FindNextChangeNotification re-arms it, and
 * a change in between is buffered, so the re-arm completes at once. Disk file handles are
 * waitable too, on the file object's event, which follows the I/O issued on it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { ZipArchive } from "@bottleship/formats/zip";
import { Scheduler } from "../../src/worker/core/scheduler/scheduler";
import { ThreadState, type Thread, type V86Cpu } from "../../src/worker/core/scheduler/types";
import { System } from "../../src/worker/core/system";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { SystemResourceProvider } from "../../src/worker/core/resources/system-resource-provider";
import { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import { exports as fileIo, resetFileIoState } from "../../src/worker/modules/kernel32/file-io";
import { exports as sync } from "../../src/worker/modules/kernel32/sync";
import { ports32 } from "../../src/worker/winapi/kernel32/completion-ports32";
import { installFakeOpfs } from "./fixtures/fake-opfs";

const ESP = 0x1000, STR = 0x3000;
const WAIT_OBJECT_0 = 0, WAIT_TIMEOUT = 0x102, WAIT_FAILED = 0xFFFFFFFF, INVALID_HANDLE_VALUE = 0xFFFFFFFF;
const FILE_NAME = 0x1, DIR_NAME = 0x2, ATTRIBUTES = 0x4, SIZE = 0x8, LAST_WRITE = 0x10;
const GENERIC_WRITE = 0x40000000, CREATE_ALWAYS = 2;

let mem: Uint8Array;
let sched: Scheduler;
let vfs: VirtualFileSystem;
const system = System.getInstance() as any;
let saved: { scheduler: unknown; process: unknown; fileSystem: unknown; navigator: unknown };

function thread(id: number): Thread {
    return {
        id, handle: SystemResourceProvider.getInstance().registerKernelObject({ kind: "thread", threadId: id }),
        state: ThreadState.RUNNING, context: null, stackBase: 0x00200000, stackSize: 0x00100000, stackTop: 0x00300000,
        startAddress: 0x00401000, parameter: 0, waitInfo: null, exitCode: null, tlsValues: new Map(), lastError: 0,
        suspendCount: 0, priority: 0, lastSwitchTime: 0, lastSwitchInsn: 0, tebAddress: 0, kernelPinCount: 0,
        apcQueue: [], quitPosted: false, quitExitCode: 0, asyncParkGeneration: 0,
    };
}

const ctx = () => ({ eax: 0, ecx: 0, edx: 0, ebx: 0, esp: ESP, ebp: 0, esi: 0, edi: 0, eip: 0, eflags: 0x202 });
async function call(table: Record<string, any>, name: string, ...args: number[]): Promise<number> {
    const r = await table[name](ctx(), mem, args);
    return typeof r === "number" ? r >>> 0 : (r.value >>> 0);
}
function str(s: string): number {
    for (let i = 0; i < s.length; i++) mem[STR + i] = s.charCodeAt(i);
    mem[STR + s.length] = 0;
    return STR;
}
const watch = (dir: string, subtree: boolean, filter: number) => call(fileIo, "FindFirstChangeNotificationA", str(dir), subtree ? 1 : 0, filter);
const poll = (h: number) => call(sync, "WaitForSingleObject", h, 0);
const next = (h: number) => call(fileIo, "FindNextChangeNotification", h);
function create(path: string, bytes = 0): void {
    const h = vfs.openSync(path, GENERIC_WRITE, CREATE_ALWAYS)!;
    if (bytes) vfs.writeSync(h, new Uint8Array(bytes));
}

beforeAll(() => {
    saved = { scheduler: system.scheduler, process: system.process, fileSystem: system.fileSystem, navigator: globalThis.navigator };
});
afterAll(() => {
    system.scheduler = saved.scheduler;
    system.process = saved.process;
    system.fileSystem = saved.fileSystem;
    (globalThis as any).navigator = saved.navigator;
    resetFileIoState();
});

beforeEach(async () => {
    installFakeOpfs();
    vfs = new VirtualFileSystem();
    vfs.mountRom(null as unknown as ZipArchive, "rom", new Map());
    await vfs.initOverlay("test:change-notify");
    system.fileSystem = vfs;
    mem = new Uint8Array(0x20000);
    new DataView(mem.buffer).setUint32(ESP, 0x00401000, true);
    Mem.bind(() => mem);
    sched = new Scheduler();
    (sched as any).threads.set(1, thread(1));
    (sched as any).currentThreadId = 1;
    system.scheduler = sched;
    system.process = {
        getCurrentMemory: () => mem, memory: { alloc: () => 0 }, v86: { cpu: {} as V86Cpu },
        addressSpace: {
            validateRange: (at: number, size: number) => at > 0 && at + size <= mem.length,
            write: (at: number, bytes: Uint8Array) => { mem.set(bytes, at); return bytes.length; },
        },
        enqueueCompletion: (_writes: unknown[], complete: () => void) => complete(),
        resetGeneration: 0,
    };
    resetFileIoState();
    vfs.createDirectorySync("C:\\save");
    vfs.createDirectorySync("C:\\save\\slot1");
});

test("CreateFile opens a directory as a waitable disk handle with backup semantics", async () => {
    const path = "C:\\save";
    const OPEN_EXISTING = 3, FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
    expect(await call(fileIo, "CreateFileA", str(path), 1, 7, 0, OPEN_EXISTING, 0, 0)).toBe(INVALID_HANDLE_VALUE);
    expect(sched.getLastError()).toBe(5);
    const handle = await call(fileIo, "CreateFileA", str(path), 1, 7, 0, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, 0);
    expect(handle).not.toBe(INVALID_HANDLE_VALUE);
    expect(await poll(handle)).toBe(WAIT_OBJECT_0);
    expect(await call(fileIo, "GetFileType", handle)).toBe(1);

    const info = 0x11000;
    const view = new DataView(mem.buffer);
    expect(await call(fileIo, "GetFileInformationByHandle", handle, info)).toBe(1);
    expect(view.getUint32(info, true)).toBe(0x10);
    expect(await call(fileIo, "GetFileInformationByHandleEx", handle, 1, info, 24)).toBe(1);
    expect(view.getUint8(info + 21)).toBe(1);

    expect(await call(fileIo, "CloseHandle", handle)).toBe(1);
    expect(await poll(handle)).toBe(WAIT_FAILED);
});

// std::filesystem::canonical opens every path, a directory included, and asks for its name.
test("a directory handle has a final path name, without a trailing separator", async () => {
    const FINAL = 0x4000, VOLUME_NAME_NONE = 4;
    const finalPath = async (path: string, flags = 0): Promise<string> => {
        const handle = await call(fileIo, "CreateFileA", str(path), 0, 7, 0, 3, 0x02000000, 0);
        const length = await call(fileIo, "GetFinalPathNameByHandleA", handle, FINAL, 260, flags);
        await call(fileIo, "CloseHandle", handle);
        return new TextDecoder().decode(mem.subarray(FINAL, FINAL + length));
    };
    expect(await finalPath("C:\\save\\slot1\\")).toBe("\\\\?\\C:\\save\\slot1");
    expect(await finalPath("C:\\save\\..", VOLUME_NAME_NONE)).toBe("\\");
    expect(await call(fileIo, "GetFinalPathNameByHandleA", 0x7777, FINAL, 260, 0)).toBe(0);
    expect(sched.getLastError()).toBe(6);
});

describe("ReadDirectoryChangesW", () => {
    const BUF = 0x4000, COUNT = 0x4800, OVERLAPPED = 0x4900;
    const open = (overlapped: boolean) => call(fileIo, "CreateFileA", str("C:\\save"), 1, 7, 0, 3,
        overlapped ? 0x42000000 : 0x02000000, 0);

    test("blocks until a matching change and returns relative names as UTF-16", async () => {
        const handle = await open(false);
        const read = call(fileIo, "ReadDirectoryChangesW", handle, BUF, 512, 1, FILE_NAME, COUNT, 0, 0);
        create("C:\\unrelated");
        expect(await poll(handle)).toBe(WAIT_TIMEOUT);
        create("C:\\save\\slot1\\sáv");
        expect(await read).toBe(1);
        const view = new DataView(mem.buffer);
        expect(view.getUint32(BUF, true)).toBe(0);
        expect(view.getUint32(BUF + 4, true)).toBe(1);
        expect(view.getUint32(BUF + 8, true)).toBe(18);
        expect(new TextDecoder("utf-16le").decode(mem.subarray(BUF + 12, BUF + 30))).toBe("slot1\\sáv");

        create("C:\\save\\one");
        create("C:\\save\\two");
        expect(await call(fileIo, "ReadDirectoryChangesW", handle, BUF, 512, 1, FILE_NAME, COUNT, 0, 0)).toBe(1);
        const second = view.getUint32(BUF, true);
        expect(second).toBe(20);
        expect(view.getUint32(BUF + second, true)).toBe(0);
        expect(view.getUint32(COUNT, true)).toBe(40);
        expect(await call(fileIo, "CloseHandle", handle)).toBe(1);
    });

    test("publishes OVERLAPPED completion and cancels a selected request", async () => {
        const handle = await open(true);
        const view = new DataView(mem.buffer);
        expect(await call(fileIo, "ReadDirectoryChangesW", handle, BUF, 512, 0, FILE_NAME, 0, OVERLAPPED, 0)).toBe(1);
        expect(view.getUint32(OVERLAPPED, true)).toBe(0x103);
        expect(await poll(handle)).toBe(WAIT_TIMEOUT);
        create("C:\\save\\game.sav");
        expect(view.getUint32(OVERLAPPED, true)).toBe(0);
        expect(view.getUint32(OVERLAPPED + 4, true)).toBe(28);
        expect(await poll(handle)).toBe(WAIT_OBJECT_0);

        expect(await call(fileIo, "ReadDirectoryChangesW", handle, BUF, 512, 0, FILE_NAME, 0, OVERLAPPED, 0)).toBe(1);
        expect(await call(fileIo, "CancelIoEx", handle, OVERLAPPED)).toBe(1);
        expect(view.getUint32(OVERLAPPED, true)).toBe(0xc0000120);
        expect(view.getUint32(OVERLAPPED + 4, true)).toBe(0);
        expect(await call(fileIo, "CloseHandle", handle)).toBe(1);
    });

    test("a completion port hears of a change, of a cancelled request and of the end of the directory", async () => {
        const OUT = 0x11000, handle = await open(true), port = await call(fileIo, "CreateIoCompletionPort", handle, 0, 42, 0);
        const view = new DataView(mem.buffer), word = (address: number) => view.getUint32(address, true);
        const packet = async () => {
            sched.setLastError(777);
            const result = await call(fileIo, "GetQueuedCompletionStatus", port, OUT, OUT + 4, OUT + 8, 0);
            return [result, sched.getLastError(), word(OUT), word(OUT + 4), word(OUT + 8), word(OVERLAPPED)];
        };
        for (const [end, expected] of [
            [() => create("C:\\save\\game.sav"), [1, 777, 28, 42, OVERLAPPED, 0]],
            [() => call(fileIo, "CancelIoEx", handle, OVERLAPPED), [0, 995, 0, 42, OVERLAPPED, 0xc0000120]],
            // STATUS_NOTIFY_CLEANUP is a success.
            [() => call(fileIo, "CloseHandle", handle), [1, 777, 0, 42, OVERLAPPED, 0x10b]],
        ] as const) {
            expect(await call(fileIo, "ReadDirectoryChangesW", handle, BUF, 512, 0, FILE_NAME, 0, OVERLAPPED, 0)).toBe(1);
            expect((await packet()).slice(0, 2)).toEqual([0, 258]);
            await end();
            expect(await packet()).toEqual([...expected]);
        }
        expect(ports32.inUse).toBe(false);
        expect(await call(fileIo, "CloseHandle", port)).toBe(1);
    });
});

describe("FindFirstChangeNotification", () => {
    test("a file created in the watched directory signals a FILE_NAME watch", async () => {
        const h = await watch("C:\\save", false, FILE_NAME);
        expect(h).not.toBe(INVALID_HANDLE_VALUE);
        expect(await poll(h)).toBe(WAIT_TIMEOUT);
        create("C:\\save\\game.sav");
        expect(await poll(h)).toBe(WAIT_OBJECT_0);
        expect(await poll(h)).toBe(WAIT_OBJECT_0);          // stays signalled until re-armed
        expect(await next(h)).toBe(1);
        expect(await poll(h)).toBe(WAIT_TIMEOUT);
    });

    test("the filter decides: a write is LAST_WRITE/SIZE, not FILE_NAME", async () => {
        create("C:\\save\\game.sav");
        const names = await watch("C:\\save", false, FILE_NAME);
        const writes = await watch("C:\\save", false, LAST_WRITE);
        const sizes = await watch("C:\\save", false, SIZE);
        const handle = vfs.openSync("C:\\save\\game.sav", GENERIC_WRITE, 4)!;
        vfs.writeSync(handle, new Uint8Array(16));
        expect(await poll(names)).toBe(WAIT_TIMEOUT);
        expect(await poll(writes)).toBe(WAIT_OBJECT_0);
        expect(await poll(sizes)).toBe(WAIT_OBJECT_0);
        // Rewriting bytes inside the file changes the write time but not the size.
        await next(writes); await next(sizes);
        vfs.setPosition(handle, 0, 0);
        vfs.writeSync(handle, new Uint8Array(4));
        expect(await poll(writes)).toBe(WAIT_OBJECT_0);
        expect(await poll(sizes)).toBe(WAIT_TIMEOUT);
    });

    test("subtree watches see nested changes; flat watches do not", async () => {
        const flat = await watch("C:\\save", false, FILE_NAME);
        const deep = await watch("C:\\save", true, FILE_NAME);
        create("C:\\save\\slot1\\a.sav");
        expect(await poll(flat)).toBe(WAIT_TIMEOUT);
        expect(await poll(deep)).toBe(WAIT_OBJECT_0);
    });

    test("directory creation and removal are DIR_NAME; deletion is FILE_NAME", async () => {
        const dirs = await watch("C:\\save", false, DIR_NAME);
        vfs.createDirectorySync("C:\\save\\slot2");
        expect(await poll(dirs)).toBe(WAIT_OBJECT_0);
        await next(dirs);
        await vfs.removeDirectory("C:\\save\\slot2");
        expect(await poll(dirs)).toBe(WAIT_OBJECT_0);

        create("C:\\save\\gone.sav");
        const names = await watch("C:\\save", false, FILE_NAME);
        expect(await vfs.deleteFile("C:\\save\\gone.sav")).toBe(true);
        expect(await poll(names)).toBe(WAIT_OBJECT_0);
    });

    test("SetFileAttributes is an ATTRIBUTES change", async () => {
        create("C:\\save\\game.sav");
        const h = await watch("C:\\save", false, ATTRIBUTES);
        expect(await call(fileIo, "SetFileAttributesA", str("C:\\save\\game.sav"), 0x20)).toBe(1);
        expect(await poll(h)).toBe(WAIT_OBJECT_0);
    });

    test("a change while signalled is buffered: the re-arm completes at once", async () => {
        const h = await watch("C:\\save", false, FILE_NAME);
        create("C:\\save\\one.sav");
        create("C:\\save\\two.sav");
        expect(await next(h)).toBe(1);
        expect(await poll(h)).toBe(WAIT_OBJECT_0);
        expect(await next(h)).toBe(1);
        expect(await poll(h)).toBe(WAIT_TIMEOUT);
    });

    test("a blocked waiter is woken by the change", async () => {
        const h = await watch("C:\\save", false, FILE_NAME);
        (sched as any).threads.set(2, thread(2));
        (sched as any).runQueue.push(2);
        const r = await sync["WaitForSingleObject"](ctx(), mem, [h, 0xFFFFFFFF]);
        expect((r as any).blockedNoSwitch).toBe(true);
        const t1 = (sched as any).threads.get(1);
        expect(t1.state).toBe(ThreadState.WAITING);
        create("C:\\save\\wake.sav");
        expect(t1.state).toBe(ThreadState.READY);
        expect(t1.context.eax >>> 0).toBe(WAIT_OBJECT_0);
    });

    test("bad arguments fail with Win32 error codes", async () => {
        expect(await watch("C:\\save", false, 0)).toBe(INVALID_HANDLE_VALUE);
        expect(sched.getLastError()).toBe(87);                  // ERROR_INVALID_PARAMETER
        expect(await watch("C:\\save", false, 0x200)).toBe(INVALID_HANDLE_VALUE);
        expect(sched.getLastError()).toBe(87);
        expect(await watch("C:\\nowhere", false, FILE_NAME)).toBe(INVALID_HANDLE_VALUE);
        expect(sched.getLastError()).toBe(2);                   // ERROR_FILE_NOT_FOUND
        expect(await watch("C:\\nowhere\\deeper", false, FILE_NAME)).toBe(INVALID_HANDLE_VALUE);
        expect(sched.getLastError()).toBe(3);                   // ERROR_PATH_NOT_FOUND
        create("C:\\save\\file.sav");
        expect(await watch("C:\\save\\file.sav", false, FILE_NAME)).toBe(INVALID_HANDLE_VALUE);
        expect(sched.getLastError()).toBe(267);                 // ERROR_DIRECTORY
        expect(await next(0xdead0)).toBe(0);
        expect(sched.getLastError()).toBe(6);
    });

    test("FindCloseChangeNotification closes the handle and stops notification", async () => {
        const h = await watch("C:\\save", false, FILE_NAME);
        expect(await call(fileIo, "FindCloseChangeNotification", h)).toBe(1);
        expect(await poll(h)).toBe(WAIT_FAILED);
        expect(sched.getLastError()).toBe(6);
        expect(await call(fileIo, "FindCloseChangeNotification", h)).toBe(0);
        create("C:\\save\\after.sav");                          // no watcher left to notify
    });
});

describe("file handles are waitable", () => {
    test("a disk file handle with no I/O pending is signalled", async () => {
        const h = await call(fileIo, "CreateFileA", str("C:\\save\\f.dat"), GENERIC_WRITE, 0, 0, CREATE_ALWAYS, 0x80, 0);
        expect(h).not.toBe(INVALID_HANDLE_VALUE);
        expect(await poll(h)).toBe(WAIT_OBJECT_0);
    });

    // FILE_OBJECT.Event: cleared by an IRP, set by its successful completion — or, for an
    // overlapped request carrying its own hEvent, that event is set instead.
    const BUF = 0x14000, OVL = 0x15000, OUT = 0x15100;
    const GENERIC_READ = 0x80000000, OPEN_EXISTING = 3, FILE_FLAG_OVERLAPPED = 0x40000000;
    const overlapped = (hEvent: number) => {
        mem.fill(0, OVL, OVL + 20);
        new DataView(mem.buffer).setUint32(OVL + 16, hEvent, true);
        return OVL;
    };
    beforeEach(() => {
        system.process = Object.assign(system.process ?? {}, { addressSpace: { validateRange: () => true, getRegion: () => null } });
    });

    test("an overlapped write with its own event signals that event, not the file", async () => {
        const h = await call(fileIo, "CreateFileA", str("C:\\save\\o.dat"), GENERIC_WRITE, 0, 0, CREATE_ALWAYS, FILE_FLAG_OVERLAPPED, 0);
        expect(await poll(h)).toBe(WAIT_OBJECT_0);                 // signalled once the create completes
        const ev = await call(sync, "CreateEventA", 0, 1, 0, 0);
        expect(await call(fileIo, "WriteFile", h, BUF, 16, OUT, overlapped(ev))).toBe(1);
        expect(await poll(ev)).toBe(WAIT_OBJECT_0);
        expect(await poll(h)).toBe(WAIT_TIMEOUT);
        expect(await call(fileIo, "WriteFile", h, BUF, 16, OUT, overlapped(0))).toBe(1);
        expect(await poll(h)).toBe(WAIT_OBJECT_0);                 // no hEvent: the file object is signalled
    });

    test("a read that hits end of file through an IRP leaves the file object clear", async () => {
        create("C:\\save\\empty.dat");
        const h = await call(fileIo, "CreateFileA", str("C:\\save\\empty.dat"), GENERIC_READ, 0, 0, OPEN_EXISTING, 0x80, 0);
        expect(await call(fileIo, "ReadFile", h, BUF, 16, OUT, 0)).toBe(1);
        expect(await poll(h)).toBe(WAIT_TIMEOUT);
    });

    test("an overlapped read at end of file fails with ERROR_HANDLE_EOF and is done all the same", async () => {
        create("C:\\save\\eof.dat");
        const h = await call(fileIo, "CreateFileA", str("C:\\save\\eof.dat"), GENERIC_READ, 0, 0, OPEN_EXISTING, FILE_FLAG_OVERLAPPED, 0);
        const dv = new DataView(mem.buffer);
        dv.setUint32(OUT, 0xDEAD, true);
        expect(await call(fileIo, "ReadFile", h, BUF, 16, OUT, overlapped(0))).toBe(0);
        expect(sched.getLastError()).toBe(38);
        expect(dv.getUint32(OUT, true)).toBe(0);
        expect(dv.getUint32(OVL, true)).toBe(0xc0000011);             // STATUS_END_OF_FILE
        expect(await poll(h)).toBe(WAIT_OBJECT_0);
    });

    test("fast I/O on a cached synchronous file object leaves the event as it was", async () => {
        create("C:\\save\\data.dat", 8);
        const h = await call(fileIo, "CreateFileA", str("C:\\save\\data.dat"), GENERIC_READ, 0, 0, OPEN_EXISTING, 0x80, 0);
        expect(await call(fileIo, "ReadFile", h, BUF, 8, OUT, 0)).toBe(1);   // first IRP maps the cache
        expect(await call(fileIo, "ReadFile", h, BUF, 8, OUT, 0)).toBe(1);   // EOF through fast I/O
        expect(await poll(h)).toBe(WAIT_OBJECT_0);
    });
});
