import { afterAll, describe, expect, test } from "bun:test";
import type { ZipArchive, ZipEntry } from "@bottleship/formats/zip";
import { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import { TimeService } from "../../src/worker/runtime/time";
import { WHOLE_FILE_BYTES } from "../../src/worker/winapi/kernel32/moves";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { installWin64Files } from "../../src/worker/wwt/win64/files";
import { Win64Handles } from "../../src/worker/wwt/win64/handles";
import { Win64Machine } from "../../src/worker/wwt/win64/machine";
import { installWin64Memory } from "../../src/worker/wwt/win64/pages";
import { Win64Threads } from "../../src/worker/wwt/win64/threads";
import { installFakeOpfs } from "./fixtures/fake-opfs";

const compiler = await WwtCompiler.fromBytes(await Bun.file("public/wwt-provider/wwt_abi11.wasm").arrayBuffer(), "fast");
const originalNavigator = globalThis.navigator;
afterAll(() => { (globalThis as unknown as { navigator: unknown }).navigator = originalNavigator; });

const BAD = 0xffff_ffff_ffff_ffffn;
const READ = 0x80000000n, WRITE = 0x40000000n;
let sequence = 0;

async function harness(existing?: string) {
    if (!existing) installFakeOpfs();
    const gameId = existing ?? "test:win64-files-" + ++sequence;
    const fs = new VirtualFileSystem();
    await fs.initOverlay(gameId);
    await fs.ensureOverlayIndex();
    const machine = new Win64Machine(compiler, { guestMiB: 8, nativeMiB: 8, memory64: false });
    const { memory, imports, call } = machine;
    const handles = new Win64Handles();
    const threads = new Win64Threads(machine, handles, () => {});
    const files = installWin64Files(machine, { fileSystem: fs }, handles, threads.guest, installWin64Memory(machine, threads.guest));
    const stack = memory.allocate(65536) + 65536n;
    const teb = memory.allocate(4096);
    call.setGs(teb);
    const output = memory.allocate(4096), count = output + 1024n;
    const data = memory.allocate(4096);
    let ptr = memory.allocate(4096);
    function string(value: string, wide = true): bigint {
        const addr = ptr, bytes = Buffer.from(value + "\0", wide ? "utf16le" : "ascii");
        memory.bytes(addr, bytes.length).set(bytes);
        ptr += BigInt(bytes.length + (bytes.length & 1));
        return addr;
    }
    function wideAt(addr: bigint): string {
        return Buffer.from(memory.bytes(addr, 520)).toString("utf16le").split("\0")[0];
    }
    const pending: Promise<number | bigint | void>[] = [];
    machine.suspendAsync = work => { pending.push(work); };
    function api(name: string, ...args: bigint[]): Promise<bigint> {
        call.enter(machine.stop, stack, args);
        const mod = name === "timeGetTime" ? "winmm.dll" : "kernel32.dll";
        expect(imports.dispatch(call, imports.resolve(mod, name)!)).toBe(machine.stop);
        const work = pending.shift();
        if (!work) return Promise.resolve(call.reg(0));
        return work.then(value => typeof value === "bigint" ? BigInt.asUintN(64, value) : BigInt((value ?? 0) >>> 0));
    }
    const open = (path: string, access = READ | WRITE, share = 1n, mode = 2n) =>
        api("CreateFileW", string(path), access, share, 0n, mode, 0n, 0n);
    const error = () => memory.u32(teb + 0x68n);
    return { gameId, fs, files, handles, memory, api, call, teb, output, count, data, string, wideAt, open, error };
}

function barrier() {
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    return { entered, release, hold() { enter(); return wait; } };
}

function pauseAfter<A extends unknown[], T>(fn: (...args: A) => Promise<T>, gate: ReturnType<typeof barrier>) {
    return async (...args: A) => {
        const result = await fn(...args);
        await gate.hold();
        return result;
    };
}

async function contents(fs: VirtualFileSystem, name: string) {
    const file = fs.openSync(name, Number(READ), 3);
    if (!file) return null;
    const bytes = new Uint8Array(fs.getFileSize(name));
    expect(await fs.readInto(file, bytes, 0, bytes.length)).toBe(bytes.length);
    return Array.from(bytes);
}

function mountRom(fs: VirtualFileSystem, name: string, readEntry: () => Promise<Uint8Array>) {
    const entry: ZipEntry = { name, compressedSize: 1, uncompressedSize: 1, compression: 0,
        localHeaderOffset: 0, isDirectory: false };
    fs.mountRom({ readEntry, readEntryRangeSync: () => null } as unknown as ZipArchive, "rom", new Map([[name, entry]]));
}

describe("WWT Win64 file lifetime", () => {
    test("a socket is a pipe for GetFileType", async () => {
        const { handles, api } = await harness();
        expect(await api("GetFileType", BigInt(handles.create("socket", 1)))).toBe(3n);
    });

    test("shutdown rejects new calls and drains a move before the next mount", async () => {
        const { gameId, fs, files, handles, open, api, string, error } = await harness();
        expect(await fs.replaceFile("slot.dat", Uint8Array.of(1))).toBe(true);
        const gate = barrier();
        const read = fs.readInto.bind(fs);
        fs.readInto = pauseAfter(read, gate);
        const move = api("MoveFileW", string("slot.dat"), string("moved.dat"));
        await gate.entered;
        files.dispose();
        handles.dispose();
        let drained = false;
        const closed = files.drain().then(() => { drained = true; });
        await open("late.dat");
        expect(error()).toBe(995);
        expect(drained).toBe(false);
        gate.release();
        await closed;
        expect(await move).toBe(1n);
        fs.readInto = read;
        fs.reset();
        await fs.detachOverlay();
        expect(fs.fileExists("moved.dat")).toBe(false);
        await fs.initOverlay(gameId);
        await fs.ensureOverlayIndex();
        expect(await contents(fs, "moved.dat")).toEqual([1]);
        expect(fs.fileExists("slot.dat")).toBe(false);
        expect(fs.fileExists("late.dat")).toBe(false);
    });

    for (const edge of ["readInto", "replaceFile", "flushFile"] as const) {
        test(`a forced remount after ${edge} cannot redirect the rest of a move to another container`, async () => {
            const { gameId, fs, files, handles, api, string, error } = await harness();
            // Only a file too large for one replacement is copied in pieces, and then flushed.
            const size = edge === "flushFile" ? WHOLE_FILE_BYTES + 1 : 1;
            expect(await fs.replaceFile("slot.dat", new Uint8Array(size).fill(1))).toBe(true);
            const gate = barrier();
            const { readInto, replaceFile, flushFile } = fs;
            if (edge === "readInto") fs.readInto = pauseAfter(readInto.bind(fs), gate);
            if (edge === "replaceFile") fs.replaceFile = pauseAfter(replaceFile.bind(fs), gate);
            if (edge === "flushFile") fs.flushFile = pauseAfter(flushFile.bind(fs), gate);
            const move = api("MoveFileExW", string("slot.dat"), string("moved.dat"), 1n | 8n);
            await gate.entered;
            Object.assign(fs, { readInto, replaceFile, flushFile });
            files.dispose();
            handles.dispose();
            // Exercise the mount guard independently of the normal drain-before-switch order.
            if (edge !== "replaceFile") fs.reset();
            const next = gameId + "-next";
            await fs.initOverlay(next);
            await fs.ensureOverlayIndex();
            expect(await fs.replaceFile("slot.dat", Uint8Array.of(2))).toBe(true);
            expect(await fs.replaceFile("moved.dat", Uint8Array.of(3))).toBe(true);
            gate.release();
            expect(await move).toBe(0n);
            expect(error()).toBe(995);
            await files.drain();
            await fs.initOverlay(gameId);
            await fs.ensureOverlayIndex();
            expect(fs.getFileSize("slot.dat")).toBe(size);
            if (edge === "readInto") expect(fs.fileExists("moved.dat")).toBe(false);
            await fs.initOverlay(next);
            await fs.ensureOverlayIndex();
            expect(await contents(fs, "slot.dat")).toEqual([2]);
            expect(await contents(fs, "moved.dat")).toEqual([3]);
        });
    }

    test("a failed destination commit leaves the original file and settles shutdown", async () => {
        const { fs, files, handles, api, string, error } = await harness();
        expect(await fs.replaceFile("slot.dat", Uint8Array.of(1))).toBe(true);
        fs.replaceFile = async () => { throw new DOMException("full", "QuotaExceededError"); };
        const move = api("MoveFileW", string("slot.dat"), string("moved.dat"));
        files.dispose();
        handles.dispose();
        await files.drain();
        expect(await move).toBe(0n);
        expect(error()).toBe(112);
        expect(await contents(fs, "slot.dat")).toEqual([1]);
        expect(fs.fileExists("moved.dat")).toBe(false);
    });

    for (const pin of [false, true]) {
        test(`a delayed ROM ${pin ? "pin" : "read"} cannot populate the next game's cache`, async () => {
            const fs = new VirtualFileSystem(), gate = barrier();
            const name = "slot.dat";
            mountRom(fs, name, pauseAfter(async () => Uint8Array.of(1), gate));
            const target = new Uint8Array(1);
            const pending = pin ? fs.pinRomFiles([name])
                : fs.readInto(fs.openSync(name, Number(READ), 3)!, target, 0, 1);
            await gate.entered;
            fs.reset();
            mountRom(fs, name, async () => Uint8Array.of(2));
            gate.release();
            if (pin) expect(await pending).toBe(0);
            else await expect(pending).rejects.toThrow("filesystem changed");
            expect(target[0]).toBe(0);
            expect(await contents(fs, name)).toEqual([2]);
        });
    }

    for (const remove of [false, true]) {
        test(`a delayed overlay ${remove ? "delete" : "replacement"} cannot publish a ROM whiteout change in another session`, async () => {
            const { fs, gameId } = await harness();
            const gate = barrier(), name = "slot.dat";
            mountRom(fs, name, async () => Uint8Array.of(1));
            const { overlay } = fs as unknown as { overlay: Pick<VirtualFileSystem, "deleteFile" | "replaceFile"> };
            if (remove) overlay.deleteFile = pauseAfter(overlay.deleteFile.bind(overlay), gate);
            else overlay.replaceFile = pauseAfter(overlay.replaceFile.bind(overlay), gate);
            const old = remove ? fs.deleteFile(name) : fs.replaceFile(name, Uint8Array.of(7));
            await gate.entered;
            fs.reset();
            await fs.initOverlay(gameId + "-next");
            await fs.ensureOverlayIndex();
            mountRom(fs, name, async () => Uint8Array.of(2));
            if (!remove) expect(await fs.deleteFile(name)).toBe(true);
            gate.release();
            await expect(old).rejects.toThrow("filesystem changed");
            expect(await contents(fs, name)).toEqual(remove ? [2] : null);
        });
    }

    for (const forceSwitch of [false, true]) {
        test(`queued write and close ${forceSwitch ? "cannot run on the new mount" : "finish before drain"}`, async () => {
            const { fs, files, handles, memory, open, api, count, data } = await harness();
            const h = await open("slot.dat");
            const flushing = barrier(), committed: string[] = [];
            fs.flushFile = pauseAfter(fs.flushFile.bind(fs), flushing);
            fs.holdFlush = path => { committed.push(path); };
            const first = api("FlushFileBuffers", h);
            await flushing.entered;
            memory.set32(data, 0x01020304);
            const write = api("WriteFile", h, data, 4n, count, 0n);
            files.dispose();
            handles.dispose();
            let drained = false;
            const closed = files.drain().then(() => { drained = true; });
            if (forceSwitch) {
                await fs.initOverlay("test:switched");
                await fs.ensureOverlayIndex();
                expect(await fs.replaceFile("slot.dat", Uint8Array.of(9))).toBe(true);
            }
            expect(drained).toBe(false);
            expect(committed).toEqual([]);
            flushing.release();
            await first;
            expect(await write).toBe(forceSwitch ? 0n : 1n);
            await closed;
            expect(committed).toEqual(forceSwitch ? [] : ["C:\\slot.dat"]);
            expect(await contents(fs, "slot.dat")).toEqual(forceSwitch ? [9] : [4, 3, 2, 1]);
        });
    }
});

describe("WWT Win64 filesystem", () => {
    test("file objects retain separate cursors, sharing is checked in both directions and EOF is successful", async () => {
        const { fs, handles, memory, data, count, api, open, error } = await harness();
        const h = await open("One.bin");
        expect(h).not.toBe(BAD);
        expect(await open("one.bin", READ, 1n, 3n)).toBe(BAD);
        expect(error()).toBe(32);
        expect(await open("ONE.BIN", WRITE, 3n, 3n)).toBe(BAD);
        expect(error()).toBe(32);
        memory.set32(data, 0x11223344);
        expect(await api("WriteFile", h, data, 4n, count, 0n)).toBe(1n);
        expect(memory.u32(count)).toBe(4);
        const other = await open("one.bin", READ, 3n, 3n);
        expect(other).not.toBe(BAD);
        expect(await api("WriteFile", other, data, 4n, count, 0n)).toBe(0n);
        expect(error()).toBe(5);
        expect(memory.u32(count)).toBe(0);
        expect(await api("GetFileSize", h, count)).toBe(4n);
        expect(memory.u32(count)).toBe(0);
        expect(await api("SetFilePointer", h, -5n, 0n, 2n)).toBe(0xffffffffn);
        expect(error()).toBe(131);
        expect(await api("SetFilePointer", h, 0n, 0n, 1n)).toBe(4n);
        expect(await api("ReadFile", other, 1n, 4n, count, 0n)).toBe(0n);
        expect(error()).toBe(998);
        memory.set32(data, 0);
        expect(await api("ReadFile", other, data, 8n, count, 0n)).toBe(1n);
        expect(memory.u32(count)).toBe(4);
        expect(memory.u32(data)).toBe(0x11223344);
        expect(await api("ReadFile", other, data, 8n, count, 0n)).toBe(1n);
        expect(memory.u32(count)).toBe(0);
        memory.set32(count, 1);
        expect(await api("SetFilePointer", h, 23n, count, 0n)).toBe(23n);
        expect(memory.u32(count)).toBe(1);
        expect(await api("SetFilePointerEx", h, -2n, data, 1n)).toBe(1n);
        expect(memory.u64(data)).toBe(0x1_00000015n);
        handles.dispose();
        expect(await api("GetFileSize", other, 0n)).toBe(0xffffffffn);
        expect(error()).toBe(6);
        await fs.flushAll();
    });

    test("wide directories, wildcard enumeration, FILETIME, replacement and removal use one VFS", async () => {
        const { fs, handles, memory, data, count, output, api, string, wideAt, open, error } = await harness();
        const dir = string("Миры");
        expect(await api("CreateDirectoryW", dir, 0n)).toBe(1n);
        expect(await api("CreateDirectoryW", dir, 0n)).toBe(0n);
        expect(error()).toBe(183);
        expect(await api("GetFileAttributesW", dir)).toBe(0x10n);
        expect(await api("SetCurrentDirectoryW", dir)).toBe(1n);
        expect(await api("GetCurrentDirectoryW", 0n, 0n)).toBe(8n);
        expect(await api("GetCurrentDirectoryW", 8n, output)).toBe(7n);
        expect(wideAt(output)).toBe("C:\\Миры");
        const file = await open("Карта.DAT");
        const stamp = 132_000_000_000_000_123n;
        memory.set64(data, stamp);
        expect(await api("WriteFile", file, data, 8n, count, 0n)).toBe(1n);
        expect(await api("SetFileTime", file, 0n, 0n, data)).toBe(1n);
        expect(await api("GetFileTime", file, 0n, 0n, output)).toBe(1n);
        expect(memory.u64(output)).toBe(stamp);
        handles.close(file);
        const target = string("save.tmp", false);
        const temp = await api("CreateFileA", target, WRITE, 1n, 0n, 1n, 0n, 0n);
        expect(temp).not.toBe(BAD);
        handles.close(temp);
        const find = await api("FindFirstFileW", string("*.dat"), output);
        expect(find).not.toBe(BAD);
        expect(memory.u32(output + 32n)).toBe(8);
        expect(memory.u64(output + 20n)).toBe(stamp);
        expect(wideAt(output + 44n)).toBe("Карта.DAT");
        expect(await api("FindNextFileW", find, output)).toBe(0n);
        expect(error()).toBe(18);
        expect(await api("FindClose", find)).toBe(1n);
        expect(await api("FindClose", find)).toBe(0n);
        expect(error()).toBe(6);
        const src = string("Карта.DAT"), to = string("save.tmp");
        expect(await api("MoveFileExW", src, to, 0n)).toBe(0n);
        expect(error()).toBe(183);
        expect(await api("MoveFileExW", src, to, 1n)).toBe(1n);
        expect(await api("GetFileAttributesW", src)).toBe(0xffffffffn);
        expect(error()).toBe(2);
        const saved = await open("save.tmp", READ, 1n, 3n);
        expect(await api("ReadFile", saved, output, 8n, count, 0n)).toBe(1n);
        expect(memory.u64(output)).toBe(stamp);
        handles.close(saved);
        expect(await api("DeleteFileW", to)).toBe(1n);
        expect(await api("FindFirstFileA", target, output)).toBe(BAD);
        expect(error()).toBe(2);
        await fs.flushAll();
    });

    test("a fresh Win64 process reads persisted directory entries and data after the overlay is remounted", async () => {
        const writer = await harness();
        expect(await writer.api("CreateDirectoryA", writer.string("saves", false), 0n)).toBe(1n);
        const file = await writer.open("saves\\one.dat");
        writer.memory.set64(writer.data, 0x123456789abcdef0n);
        expect(await writer.api("WriteFile", file, writer.data, 8n, writer.count, 0n)).toBe(1n);
        writer.handles.dispose();
        await writer.fs.flushAll();

        const reader = await harness(writer.gameId);
        expect(await reader.api("SetCurrentDirectoryW", reader.string("saves"))).toBe(1n);
        const find = await reader.api("FindFirstFileA", reader.string("*.*", false), reader.output);
        expect(find).not.toBe(BAD);
        expect(await reader.api("FindNextFileA", find, reader.output)).toBe(1n);
        expect(await reader.api("FindNextFileA", find, reader.output)).toBe(1n);
        expect(Buffer.from(reader.memory.bytes(reader.output + 44n, 8)).toString()).toBe("one.dat\0");
        const input = await reader.open("one.dat", READ, 1n, 3n);
        expect(await reader.api("ReadFile", input, reader.data, 8n, reader.count, 0n)).toBe(1n);
        expect(reader.memory.u32(reader.count)).toBe(8);
        expect(reader.memory.u64(reader.data)).toBe(0x123456789abcdef0n);
        reader.handles.dispose();
    });

    test("a queued seek sees the completed read and writes errors to the original caller's TEB", async () => {
        const { fs, handles, memory, data, count, api, open, call, teb, error } = await harness();
        const h = await open("queued.dat");
        memory.set32(data, 0x78563412);
        expect(await api("WriteFile", h, data, 4n, count, 0n)).toBe(1n);
        expect(await api("SetFilePointer", h, 0n, 0n, 0n)).toBe(0n);
        const readInto = fs.readInto.bind(fs);
        let release!: () => void;
        const wait = new Promise<void>(resolve => { release = resolve; });
        fs.readIntoSync = () => null;
        fs.readInto = (...args) => wait.then(() => readInto(...args));
        memory.set32(data, 0);
        const read = api("ReadFile", h, data, 4n, count, 0n);
        const another = memory.allocate(4096);
        call.setGs(another);
        const position = api("SetFilePointer", h, 0n, 0n, 1n);
        const failure = api("SetFilePointer", h, -5n, 0n, 1n);
        call.setGs(teb);
        await api("GetFileSize", h, 0n);
        release();
        expect(await read).toBe(1n);
        expect(memory.u32(data)).toBe(0x78563412);
        expect(memory.u32(count)).toBe(4);
        expect(await position).toBe(4n);
        expect(await failure).toBe(0xffffffffn);
        expect(memory.u32(another + 0x68n)).toBe(131);
        expect(error()).toBe(0);
        handles.dispose();
        await fs.flushAll();
    });
});

test("Win64 SYSTEMTIME and FILETIME cover UTC, leap dates and the manual performance clock", async () => {
    const { memory, api, data, output, error } = await harness();
    const clock = TimeService.getInstance();
    const unix = Date.UTC(2024, 1, 29, 23, 59, 58, 123);
    const ticks = BigInt(unix + 11_644_473_600_000) * 10_000n;
    clock.setManualTime(1234, unix);
    try {
        expect(await api("QueryPerformanceFrequency", output)).toBe(1n);
        expect(memory.u64(output)).toBe(1_000_000n);
        expect(await api("QueryPerformanceCounter", output)).toBe(1n);
        expect(memory.u64(output)).toBe(1_234_000n);
        expect(await api("GetTickCount64")).toBe(BigInt(TimeService.GUEST_BOOT_UPTIME_MS + 1234));
        expect(await api("timeGetTime")).toBe(await api("GetTickCount"));
        await api("GetSystemTimeAsFileTime", output);
        expect(memory.u64(output)).toBe(ticks);
        await api("GetSystemTime", data);
        expect(Array.from(new Uint16Array(memory.wasm.buffer, Number(data), 8))).toEqual([2024, 2, 4, 29, 23, 59, 58, 123]);
        expect(await api("SystemTimeToFileTime", data, output)).toBe(1n);
        expect(memory.u64(output)).toBe(ticks);
        memory.set32(data, 0);
        expect(await api("FileTimeToSystemTime", output, data)).toBe(1n);
        expect(memory.u32(data)).toBe(2024 | (2 << 16));
        memory.set32(data, 2023 | (2 << 16));
        expect(await api("SystemTimeToFileTime", data, output)).toBe(0n);
        expect(error()).toBe(87);
        expect(memory.u64(output)).toBe(ticks);
    } finally {
        clock.setMode("realtime");
    }
});
