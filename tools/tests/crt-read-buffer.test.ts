/**
 * The buffer of a FILE that is only read (msvcrt.ts), and the native fread, fseek, ftell and fgetc over it
 * (crt_files.rs). Calls go as in a game: to the module first, to msvcrt.ts where it declines. A plain
 * model of the file, its bytes and one position, says what each of them has to answer.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { cpuViewsForBuffer } from "../../src/worker/core/cpu/cpu-views";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { System } from "../../src/worker/core/system";
import { Msvcrt } from "../../src/worker/modules/msvcrt";
import { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import type { WwtMachine } from "../../src/worker/wwt/cpu-provider";
import { installWwtHypercall, type WwtHypercall } from "../../src/worker/wwt/hypercall";
import { installFakeOpfs } from "./fixtures/fake-opfs";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

const asset = (name: string) => Bun.file(new URL(`../../public/${name}`, import.meta.url)).arrayBuffer();
const GUEST = 0x40000, STACK = 0x14000, CPU = 0x4f000, TARGET = 0x30000, POSITION = 0x3f000;
const FREAD = 104, FSEEK = 105, FTELL = 106, FGETC = 107;
const LEFT = 4, FLAG = 12, BUFFERED = 0x08, END_OF_FILE = 0x10;

let bytes: Uint8Array, view: DataView, cpu: ReturnType<typeof cpuViewsForBuffer>, portable: WwtHypercall;
let crt: any, vfs: VirtualFileSystem, saved: any, savedNavigator: unknown, sequence = 0, native = 0;
/** One in how many reads finds its bytes not resident; 0 is none. */
let absent = 0;

const random = (() => { let seed = 11; return (n: number) => Math.floor((seed = Math.imul(seed, 48271) & 0x7fffffff) / 0x80000000 * n); })();
const pick = <T>(list: ArrayLike<T>): T => list[random(list.length)]!;

beforeEach(async () => {
    const memory = new WebAssembly.Memory({ initial: 16, maximum: 16, shared: true });
    bytes = new Uint8Array(memory.buffer); view = new DataView(memory.buffer);
    cpu = cpuViewsForBuffer(memory.buffer, CPU);
    cpu.memorySize[0] = GUEST;
    let next = 0x50000;
    portable = await installWwtHypercall({
        memory, guestLimit: GUEST, storeMap: GUEST, abi: { cpu: { GPR: 32, RETIRED_INSNS: 128, SIZE: 512 } },
        nativeAlloc: (size: number, align: number) => { const at = Math.ceil(next / align) * align; next = at + size; return at; },
    } as WwtMachine, GUEST, CPU, { hypercall: await asset("wwt-hypercall.wasm"), d3d9Arena: await asset("wwt-d3d9-arena.wasm") });
    view.setUint32(portable.pageAddress + 8, 1, true);

    const system = System.getInstance() as any;
    saved = { fileSystem: system.fileSystem, process: system.process };
    savedNavigator = globalThis.navigator;
    installFakeOpfs();
    vfs = new VirtualFileSystem();
    await vfs.initOverlay(`test:read-buffer-${++sequence}`);
    Mem.bind(() => bytes);
    let heap = 0x20000;
    crt = Object.create(Msvcrt.prototype);
    Object.assign(crt, {
        fileStreams: new Map(), temporaryFiles: new Map(), fds: new Map(), fdHandles: new Map(), useRealFileStructs: false, currentLocale: "C",
        malloc: (n: number) => { const at = heap; heap += (n + 15) & ~15; return at; }, free: () => {}, setErrno: () => true,
        memset: (at: number, c: number, n: number) => bytes.fill(c, at, at + n),
    });
    system.fileSystem = vfs;
    system.process = null;
    native = absent = 0;
    for (const name of ["readSync", "readIntoSync"] as const) {
        const real = (vfs as any)[name].bind(vfs);
        (vfs as any)[name] = (...args: unknown[]) => absent && random(absent) === 0 ? null : real(...args);
    }
});
afterEach(async () => {
    await vfs.flushAll();
    Object.assign(System.getInstance(), saved);
    (globalThis as any).navigator = savedNavigator;
});

function open(content: Uint8Array, mode = "rb"): number {
    const out = vfs.openSync("C:\\data.bin", 0xc0000000, 2)!;
    vfs.writeSync(out, content);
    const handle = vfs.openSync("C:\\data.bin", mode === "rb" ? 0x80000000 : 0xc0000000, 3)!;
    crt.fds.set(3, handle);
    return crt.createFileStream(3, handle, mode);
}

/** The answer of the module, or null where it leaves the call to the host. */
function dispatch(handler: number, args: number[]): number | null {
    bytes[portable.pageAddress + 0x100 + 12] = handler;
    cpu.reg32[4] = STACK; cpu.reg32[0] = 12;
    args.forEach((value, i) => view.setUint32(STACK + 4 + i * 4, value >>> 0, true));
    if (!portable.dispatch(12)) return null;
    native++;
    return cpu.reg32[0]! | 0;
}
const settle = async (answer: any) => (typeof answer === "number" ? answer : (await answer).value) | 0;
const fread = async (file: number, size: number, count: number) =>
    dispatch(FREAD, [TARGET, size, count, file]) ?? settle(crt.fread({}, bytes, TARGET, size, count, file));
const fseek = async (file: number, offset: number, origin: number) => dispatch(FSEEK, [file, offset, origin]) ?? settle(crt.fseek(file, offset, origin));
const ftell = async (file: number) => dispatch(FTELL, [file]) ?? settle(crt.ftell(file));
const fgetc = async (file: number) => dispatch(FGETC, [file]) ?? settle(crt.fgetc(file));
/** The getc macro of MSVC's stdio.h. */
const getc = async (file: number) => {
    const left = view.getInt32(file + LEFT, true) - 1;
    view.setInt32(file + LEFT, left, true);
    if (left < 0) return settle(crt.filbuf(file));
    const next = view.getUint32(file, true);
    view.setUint32(file, next + 1, true);
    return bytes[next]!;
};

for (const [title, misses] of [["resident", 0], ["partly absent", 5]] as const) {
    test(`a stream over a ${title} file reads, seeks and tells as the file does`, async () => {
        const content = Uint8Array.from({ length: 20011 }, () => random(256)), file = open(content);
        absent = misses;
        let at = 0, pushed = -1, eof = false;
        for (let round = 0; round < 12000; round++) {
            const step = random(20), where = `${round}, step ${step}`;
            if (step < 8) {
                const size = pick([1, 1, 2, 4, 12, 64]), count = pick([1, 1, 2, 3, 10, 40, random(200), random(20) ? 1 : 5000]), wanted = size * count;
                const back = pushed >= 0 && wanted ? 1 : 0, want = [...(back ? [pushed] : []), ...content.subarray(at, at + wanted - back)];
                bytes.fill(0xa5, TARGET, TARGET + want.length + 4);
                expect([where, await fread(file, size, count)]).toEqual([where, Math.floor(want.length / size)]);
                expect(Buffer.compare(bytes.subarray(TARGET, TARGET + want.length), Uint8Array.from(want))).toBe(0);
                if (wanted <= 6000) expect([...bytes.subarray(TARGET + want.length, TARGET + want.length + 4)]).toEqual([0xa5, 0xa5, 0xa5, 0xa5]);
                at += want.length - back;
                if (wanted) { pushed = -1; if (want.length < wanted) eof = true; }
            } else if (step < 12) {
                const origin = pick([0, 0, 0, 1, 1, 2]), here = at - (pushed >= 0 ? 1 : 0);
                const target = pick([here + random(300) - 150, here + random(9000) - 4500, random(content.length), content.length - random(50), content.length + random(9)]);
                const offset = target - [0, here, content.length][origin]!;
                expect([where, await fseek(file, offset, origin)]).toEqual([where, target < 0 ? -1 : 0]);
                if (target >= 0) { at = target; pushed = -1; eof = false; }
            } else if (step < 16) {
                const read = step < 14 ? fgetc : getc, want = pushed >= 0 ? pushed : content[at] ?? -1;
                expect([where, await read(file)]).toEqual([where, want]);
                if (pushed >= 0) pushed = -1; else if (want < 0) eof = true; else at++;
                if (want >= 0 && random(3) === 0) {
                    pushed = random(3) ? want : (want + 1) & 0xff; eof = false;
                    expect(crt.ungetc(pushed, file)).toBe(pushed);
                }
            } else if (step === 16) {
                expect(crt.fgetpos(file, POSITION)).toBe(0);
                expect(Number(view.getBigInt64(POSITION, true))).toBe(at - (pushed >= 0 ? 1 : 0));
            } else if (step === 17 && random(4) === 0) {
                crt.fileStreams.get(file).err = true;
                crt.rewind_fn(file);
                expect(crt.ferror_fn(file)).toBe(0);
                at = 0; pushed = -1; eof = false;
            } else if (pushed < 0 && random(4) === 0) {
                // The descriptor under the stream stands where the stream does.
                expect([where, crt.tell(3)]).toEqual([where, at]);
                const want = content.subarray(at, at + 30);
                expect([where, await settle(crt.read({}, bytes, 3, TARGET, 30))]).toEqual([where, want.length]);
                expect([...bytes.subarray(TARGET, TARGET + want.length)]).toEqual([...want]);
                at += want.length;
            }
            expect([where, await ftell(file)]).toEqual([where, at - (pushed >= 0 ? 1 : 0)]);
            expect([where, crt.feof_fn(file), view.getUint32(file + FLAG, true) & END_OF_FILE]).toEqual([where, eof ? 1 : 0, eof ? END_OF_FILE : 0]);
        }
        expect(native).toBeGreaterThan(5000);
    });
}

test("the module declines a FILE that has nothing buffered, is closed, or lies about its buffer", async () => {
    const file = open(Uint8Array.from({ length: 9000 }, (_, i) => i & 0xff));
    expect(dispatch(FREAD, [TARGET, 1, 4, file])).toBeNull();
    expect(await fread(file, 4, 1)).toBe(1);
    expect(view.getUint32(file + FLAG, true) & BUFFERED).toBe(BUFFERED);
    expect(dispatch(FTELL, [file])).toBe(4);
    expect(dispatch(FREAD, [TARGET, 1, 4093, file])).toBeNull();
    expect(dispatch(FREAD, [TARGET, 0x10000, 0x10000, file])).toBeNull();
    expect(dispatch(FREAD, [GUEST - 2, 1, 4, file])).toBeNull();
    expect(dispatch(FTELL, [file])).toBe(4);
    for (const [offset, origin] of [[4097, 0], [-1, 0], [-5, 1], [0, 2], [0, 7]] as const) expect(dispatch(FSEEK, [file, offset, origin])).toBeNull();
    expect(dispatch(FTELL, [0])).toBeNull();
    const left = view.getUint32(file + LEFT, true);
    for (const lie of [0xffffffff, 4093]) { view.setUint32(file + LEFT, lie, true); expect(dispatch(FGETC, [file])).toBeNull(); }
    view.setUint32(file + LEFT, left, true);
    expect(dispatch(FGETC, [file])).toBe(4);
    crt.dropFd = () => true;
    expect(crt.fclose(file)).toBe(0);
    for (const handler of [FTELL, FGETC]) expect(dispatch(handler, [file])).toBeNull();
});

test("streams that are written, or whose file a Win32 handle moves, read nothing ahead", async () => {
    const content = Uint8Array.from({ length: 64 }, (_, i) => i), update = open(content, "r+b");
    expect(await fread(update, 1, 4)).toBe(4);
    expect(view.getUint32(update + FLAG, true) & BUFFERED).toBe(0);
    expect(crt.fds.get(3).position).toBe(4);
    const file = open(content);
    crt.fdHandles.set(3, 0x44);
    expect(await fread(file, 1, 4)).toBe(4);
    expect(view.getUint32(file + FLAG, true) & BUFFERED).toBe(0);
    expect(crt.fds.get(3).position).toBe(4);
});