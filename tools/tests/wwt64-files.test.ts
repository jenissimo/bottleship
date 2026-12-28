import { afterAll, describe, expect, test } from "bun:test";
import { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import { TimeService } from "../../src/worker/runtime/time";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { installWin64Files } from "../../src/worker/wwt/win64/files";
import { Win64Handles } from "../../src/worker/wwt/win64/handles";
import { Win64Machine } from "../../src/worker/wwt/win64/machine";
import { installWin64Time } from "../../src/worker/wwt/win64/time";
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
    installWin64Files(machine, { fileSystem: fs }, handles);
    installWin64Time(machine);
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
    return { gameId, fs, handles, memory, api, call, teb, output, count, data, string, wideAt, open, error };
}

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
