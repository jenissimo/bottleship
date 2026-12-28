import { beforeEach, expect, test } from "bun:test";
import { d3d9WasmArena } from "../../src/worker/backends/webgpu/d3d9/d3d9-wasm-arena";
import { cpuViewsForBuffer } from "../../src/worker/core/cpu/cpu-views";
import { FPU_ST_OFFSET } from "../../src/worker/core/fpu-helper";
import type { WwtMachine } from "../../src/worker/wwt/cpu-provider";
import { installWwtHypercall, type WwtHypercall } from "../../src/worker/wwt/hypercall";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import type { ThunkImplementation } from "../../src/worker/core/thunking/thunk-dispatcher";
import { registerCrtBoundedFormatExports } from "../../src/worker/modules/crt-bounded-format";
import { registerCrtConvExports, type CrtConvHost } from "../../src/worker/modules/crt-conv";
import { readDouble, registerCrtNumberTextExports } from "../../src/worker/modules/crt-number-text";
import { countScanfConversions, scanfCore, scanfText } from "../../src/worker/modules/crt-scanf";
import { ArrayVaListReader } from "../../src/worker/modules/crt-format";
import { registerCrtVc8Exports, type CrtVc8Host } from "../../src/worker/modules/crt-vc8";
import { Msvcrt } from "../../src/worker/modules/msvcrt";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

const hypercall = Bun.file(new URL("../../public/wwt-hypercall.wasm", import.meta.url));
const d3d9Arena = Bun.file(new URL("../../public/wwt-d3d9-arena.wasm", import.meta.url));
const guestSize = 0x40000;
const stack = 0x14000;
const storeMap = guestSize;
const totalPages = 16;
const cpuStateBase = 0x4f000;
let memory: WebAssembly.Memory;
let bytes: Uint8Array;
let view: DataView;
let cpu: ReturnType<typeof cpuViewsForBuffer>;
let machine: WwtMachine;
let portable: WwtHypercall;
let page: number;

function set32(address: number, value: number): void {
    view.setUint32(address, value, true);
}

function get32(address: number): number {
    return view.getUint32(address, true);
}

function bind(functionId: number, handler: number, args: number[]): void {
    const offset = functionId < 4096 ? 0x100 + functionId : 0x4000 + functionId - 4096;
    bytes[page + offset] = handler;
    cpu.reg32[4] = stack;
    cpu.reg32[0] = functionId;
    args.forEach((value, index) => set32(stack + (index + 1) * 4, value));
}

async function install(target: WwtMachine): Promise<WwtHypercall> {
    return installWwtHypercall(target, guestSize, cpuStateBase, {
        hypercall: await hypercall.arrayBuffer(), d3d9Arena: await d3d9Arena.arrayBuffer(),
    });
}

beforeEach(async () => {
    memory = new WebAssembly.Memory({ initial: totalPages, maximum: totalPages, shared: true });
    bytes = new Uint8Array(memory.buffer);
    view = new DataView(memory.buffer);
    cpu = cpuViewsForBuffer(memory.buffer, cpuStateBase);
    cpu.memorySize[0] = guestSize;
    let next = 0x50000;
    machine = {
        memory, guestLimit: guestSize, storeMap,
        abi: { cpu: { GPR: 32, RETIRED_INSNS: 128, SIZE: 512 } },
        nativeAlloc(size: number, align: number) {
            const address = Math.ceil(next / align) * align;
            next = address + size;
            return address;
        },
    } as WwtMachine;
    bytes.fill(0x39, 0, 0x12000);
    portable = await install(machine);
    page = portable.pageAddress;
    set32(page + 8, 1);
    expect(bytes.subarray(0, 0x12000).every(value => value === 0x39)).toBe(true);
});

test("extended dispatch IDs honor executable-page guards and count both routes", () => {
    const id = 65535, handler = 60, src = 0x21000, dst = 0x20000;
    bytes.set([65, 66, 67, 0], src);

    bind(id, handler, [dst, src]);
    expect(portable.dispatch(id)).toBe(true);
    expect(cpu.reg32[0]).toBe(dst);
    expect([...bytes.subarray(dst, dst + 4)]).toEqual([65, 66, 67, 0]);
    expect(get32(page + 0x2000 + handler * 4)).toBe(1);

    bytes[storeMap + (dst >>> 12)] = 1;
    bytes.fill(0x7b, dst, dst + 4);
    bind(id, handler, [dst, src]);
    expect(portable.dispatch(id)).toBe(false);
    expect(cpu.reg32[0]).toBe(id);
    expect([...bytes.subarray(dst, dst + 4)]).toEqual([0x7b, 0x7b, 0x7b, 0x7b]);
    expect(get32(page + 0x2400 + handler * 4)).toBe(1);
});

test("native _ftol declines a raw extended value whose exponent matches the relaxed tag", () => {
    bind(12, 17, []);
    const slot = cpuStateBase + FPU_ST_OFFSET;
    view.setBigUint64(slot, 0x8000000000000000n, true);
    view.setUint16(slot + 8, 0x7ffe, true);
    view.setUint16(slot + 10, 1, true);
    expect(portable.dispatch(12)).toBe(false);
    expect(cpu.reg32[0]).toBe(12);
    view.setFloat64(slot, -3.25, true);
    view.setUint16(slot + 10, 0, true);
    expect(portable.dispatch(12)).toBe(true);
    expect(cpu.reg32[0]).toBe(-3);
    expect(cpu.reg32[2]).toBe(-1);
});

test("direct native dispatch reads WWT registers and updates only WWT EAX", () => {
    const native = 0x80000;
    const direct = portable.directInteger!;
    bind(12, 58, [0x20000]);
    bytes.set([65, 66, 0], 0x20000);
    set32(native + 32, 12);
    set32(native + 32 + 16, stack);
    cpu.reg32[0] = 0xabcdef;
    expect(direct.dispatch(direct.configAddress, native)).toBe(0);
    expect(get32(native + 128)).toBe(0);
    set32(native + 32 + 8, 0xb077);
    expect(direct.dispatch(direct.configAddress, native)).toBe(1);
    expect(get32(native + 32)).toBe(2);
    expect(get32(native + 128)).toBe(1);
    expect(cpu.reg32[0]).toBe(0xabcdef);

    bind(12, 58, [guestSize]);
    set32(native + 32, 12);
    expect(direct.dispatch(direct.configAddress, native)).toBe(-1);
    expect(get32(native + 32)).toBe(12);
    expect(get32(native + 128)).toBe(1);
    expect(get32(page + 0x2400 + 58 * 4)).toBe(1);
});

test("native clock interpolation uses WWT's retired OUT and preserves wrapping counters", () => {
    const native = 0x80000;
    const direct = portable.directInteger!;
    bind(11, 1, []);
    set32(native + 32, 11);
    set32(native + 40, 0xb077);
    set32(native + 128, 4999);
    set32(page + 0x10, 100);
    set32(page + 0x2c, 0);
    set32(page + 0x30, 5);
    set32(page + 0xc, 0xffffffff);
    set32(page + 0x2004, 0xffffffff);
    expect(direct.dispatch(direct.configAddress, native)).toBe(1);
    expect(get32(native + 32)).toBe(101);
    expect(get32(native + 128)).toBe(5000);
    expect(get32(page + 0xc)).toBe(0);
    expect(get32(page + 0x2004)).toBe(0xffffffff);
});

test("direct native dispatch counts in the compatibility state when WWT counts no instructions", async () => {
    const native = 0x80000;
    const { GPR, SIZE } = machine.abi.cpu;
    const fast = await install({ ...machine, abi: { cpu: { GPR, SIZE } } } as WwtMachine);
    set32(fast.pageAddress + 8, 1);
    page = fast.pageAddress;
    bind(12, 58, [0x20000]);
    bytes.set([65, 66, 0], 0x20000);
    set32(native + 32, 12);
    set32(native + 40, 0xb077);
    set32(native + 32 + 16, stack);
    const before = bytes.slice(native + 64, native + SIZE!);
    cpu.instructionCounter[0] = 7;
    expect(fast.directInteger!.dispatch(fast.directInteger!.configAddress, native)).toBe(1);
    expect(get32(native + 32)).toBe(2);
    expect(cpu.instructionCounter[0]).toBe(8);
    expect(bytes.slice(native + 64, native + SIZE!)).toEqual(before);
});

test("guarded memory reads decline on a non-present guest page", () => {
    cpu.cr[0] = 0x80010000;
    cpu.cr[3] = 0x30000;
    set32(0x30000, 0x31007);
    set32(0x31000 + (stack >>> 12) * 4, stack | 7);
    const str = 0x20000;
    bytes.set([65, 0], str);
    bind(4, 58, [str]);
    expect(portable.dispatch(4)).toBe(false);
    set32(0x31000 + (str >>> 12) * 4, str | 7);
    expect(portable.dispatch(4)).toBe(true);
    expect(cpu.reg32[0]).toBe(1);
});

test("portable _ftol pops x87 and returns the full integer", () => {
    bytes[cpuStateBase + 816] = 0xfe;
    view.setFloat64(cpuStateBase + 1152, 0x1_00000005 + 0.75, true);
    view.setUint16(cpuStateBase + 1160, 0x7ffe, true);
    bind(7, 17, []);
    expect(portable.dispatch(7)).toBe(true);
    expect(cpu.reg32[0]).toBe(5);
    expect(cpu.reg32[2]).toBe(1);
    expect(bytes[cpuStateBase + 1032]).toBe(1);
    expect(bytes[cpuStateBase + 816]).toBe(0xff);
});

/** Handler: [what it computes, whether it takes two operands]. */
const MATH: Record<number, [(x: number, y: number) => number, boolean]> = {
    30: [Math.sin, false], 31: [Math.cos, false], 32: [Math.tan, false], 33: [Math.sqrt, false], 34: [Math.log, false],
    35: [Math.exp, false], 36: [Math.acos, false], 37: [Math.asin, false], 38: [Math.log10, false], 39: [Math.atan, false],
    40: [Math.abs, false], 41: [Math.atan2, true], 42: [(x, y) => y !== 0 ? x % y : 0, true], 43: [Math.pow, true],
    44: [Math.ceil, false], 45: [Math.floor, false],
};
/** The _CI* handlers, which differ only in where the operands are. */
const INTRINSIC: Record<number, number> = {
    18: 30, 19: 31, 20: 32, 21: 33, 22: 34, 23: 35, 24: 36, 25: 37, 26: 38, 27: 41, 28: 42, 29: 43,
};
const OPERANDS = [[0.5, 0.25], [-0.75, 3], [2.5, -1.5], [1e300, 2], [-0, 0], [NaN, 1], [Infinity, -2]];
const native = 0x80000, FPU = { FPU_TOP: 84, FPU_TAG: 92, FPU_ST: 96, FPU_I64_VALID: 400 };

/** The x87 registers that a route works on. */
function x87(translated: boolean) {
    const top = translated ? native + FPU.FPU_TOP : cpuStateBase + 1032;
    const slot = (index: number) => translated ? native + FPU.FPU_ST + 8 * index : cpuStateBase + 1152 + 16 * index;
    return {
        load(values: number[]) {
            const first = 8 - values.length;
            bytes[top] = first & 7;
            const used = values.reduce((mask, value, i) => {
                view.setFloat64(slot(first + i), value, true);
                if (!translated) set32(slot(first + i) + 8, 0x7ffe);
                return mask | 1 << (first + i);
            }, 0);
            if (translated) bytes[native + FPU.FPU_TAG] = used;
            else bytes[cpuStateBase + 816] = ~used;
        },
        stack(): number[] {
            const used = translated ? bytes[native + FPU.FPU_TAG]! : ~bytes[cpuStateBase + 816]! & 0xff;
            const values: number[] = [];
            for (let i = 0; i < 8; i++) {
                const index = (bytes[top]! + i) & 7;
                if (used & 1 << index) values.push(view.getFloat64(slot(index), true));
            }
            return values;
        },
    };
}

for (const translated of [false, true]) {
    test(`CRT math computes what the thunks do in the ${translated ? "translated CPU" : "compatibility state"}`, async () => {
        const { GPR, RETIRED_INSNS, SIZE } = machine.abi.cpu;
        const target = await install({ ...machine, abi: { cpu: { GPR, RETIRED_INSNS, SIZE, ...FPU } } } as WwtMachine);
        page = target.pageAddress;
        set32(page + 8, 1);
        const direct = target.directInteger!, fpu = x87(translated);
        const call = (handler: number) => {
            bind(12, handler, []);
            if (!translated) return target.dispatch(12);
            set32(native + GPR!, 12);
            set32(native + GPR! + 8, 0xb077);
            set32(native + GPR! + 16, stack);
            return direct.dispatch(direct.configAddress, native) === 1;
        };
        const written = (value: number) => { view.setFloat64(native + 500, value, true); return view.getFloat64(native + 500, true); };
        for (const [x, y] of OPERANDS) {
            for (const [id, [compute]] of Object.entries(MATH)) {
                view.setFloat64(stack + 4, x!, true);
                view.setFloat64(stack + 12, y!, true);
                fpu.load([7]);
                expect(call(Number(id))).toBe(true);
                expect([Number(id), ...fpu.stack()]).toEqual([Number(id), written(compute(x!, y!)), 7]);
            }
            for (const [id, cdecl] of Object.entries(INTRINSIC)) {
                const [compute, two] = MATH[cdecl]!;
                fpu.load(two ? [y!, x!, 7] : [x!, 7]);
                expect(call(Number(id))).toBe(true);
                expect([Number(id), ...fpu.stack()]).toEqual([Number(id), written(compute(x!, y!)), 7]);
            }
        }

        // An operand that is not there and a full stack are the shared handler's business.
        fpu.load([1]);
        expect(call(29)).toBe(false);
        expect(fpu.stack()).toEqual([1]);
        fpu.load([1, 2, 3, 4, 5, 6, 7, 8]);
        expect(call(30)).toBe(false);
        expect(fpu.stack()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    });
}

test("a native result replaces the exact integer that the translated CPU keeps for the register", async () => {
    const { GPR, SIZE } = machine.abi.cpu;
    const target = await install({ ...machine, abi: { cpu: { GPR, SIZE, ...FPU } } } as WwtMachine);
    page = target.pageAddress;
    set32(page + 8, 1);
    bind(12, 21, []);
    x87(true).load([16, 5]);
    bytes[native + FPU.FPU_I64_VALID] = 0b1100_0000;
    set32(native + GPR!, 12);
    set32(native + GPR! + 8, 0xb077);
    expect(target.directInteger!.dispatch(target.directInteger!.configAddress, native)).toBe(1);
    expect(x87(true).stack()).toEqual([4, 5]);
    expect(bytes[native + FPU.FPU_I64_VALID]).toBe(0b1000_0000);
});

test("EAGL register converter applies guest data and advances all cursors", () => {
    const descriptorCell = 0x20000, sourceCell = 0x20004, targetCell = 0x20008, budget = 0x2000c;
    const descriptor = 0x21000, source = 0x22000, target = 0x23000;
    set32(descriptorCell, descriptor);
    set32(sourceCell, source);
    set32(targetCell, target);
    set32(budget, 1);
    set32(descriptor, 1); // signed int -> float
    set32(descriptor + 0x14, 2);
    set32(descriptor + 0x18, 1);
    set32(source, 14);
    set32(source + 4, -6);
    bind(13, 129, [descriptorCell, sourceCell, targetCell, budget]);
    expect(portable.dispatch(13)).toBe(true);
    expect(cpu.reg32[0]).toBe(0);
    expect(view.getFloat32(target, true)).toBe(14);
    expect(view.getFloat32(target + 4, true)).toBe(-6);
    expect([get32(descriptorCell), get32(sourceCell), get32(targetCell), get32(budget)]).toEqual([
        descriptor + 0x1c, source + 8, target + 16, 0,
    ]);
});

test("RTTI resolves a single-inheritance cast against WWT memory", () => {
    const object = 0x21000, vtable = 0x22000, locator = 0x23000;
    const hierarchy = 0x24000, bases = 0x25000, entry = 0x26000, targetType = 0x27000;
    set32(object, vtable);
    set32(vtable - 4, locator);
    set32(locator + 4, 8);
    set32(locator + 16, hierarchy);
    set32(hierarchy + 8, 1);
    set32(hierarchy + 12, bases);
    set32(bases, entry);
    set32(entry, targetType);
    set32(entry + 8, 12);
    set32(entry + 12, -1); // non-virtual base
    bind(25, 77, [object, 0, targetType, targetType, 0]);
    expect(portable.dispatch(25)).toBe(true);
    expect(cpu.reg32[0]).toBe(object + 4);
});

test("slab bump, free and reuse preserve the guest heap headers and counters", () => {
    const control = 0x20000, base = 0x21000;
    set32(page + 0x1444, control);
    set32(control, base);
    set32(control + 4, 0x29000);
    set32(control + 8, base);
    bytes.fill(0x42, base + 16, base + 48);
    bind(20, 70, [0, 8, 17]);
    expect(portable.dispatch(20)).toBe(true);
    expect(cpu.reg32[0]).toBe(base + 16);
    expect(get32(base + 12)).toBe(0x534c4101);
    expect(get32(control + 8)).toBe(base + 48);
    expect(bytes.subarray(base + 16, base + 48).every(value => value === 0)).toBe(true);

    set32(base + 16, 0xabcdef);
    bind(21, 71, [0, 0, base + 16]);
    expect(portable.dispatch(21)).toBe(true);
    expect(get32(base + 12)).toBe(0x534c4601);
    expect(get32(base + 16)).toBe(0xabcdef);
    expect(portable.dispatch(21)).toBe(false);
    bind(20, 70, [0, 0, 17]);
    expect(portable.dispatch(20)).toBe(true);
    expect(cpu.reg32[0]).toBe(base + 16);
    expect(get32(control + 0x10)).toBe(2);
    expect(get32(control + 0x14)).toBe(1);
    expect(get32(control + 0x24)).toBe(0);
});

test("malloc and free take the blocks of HeapAlloc, the larger sizes in the order they came back", () => {
    const control = 0x20000, base = 0x21000, recent = 0x2a000, large = 0x2b000;
    bytes.fill(0, control, control + 0x80);
    bytes.fill(0, recent, recent + 256);
    set32(page + 0x1444, control);
    [base, 0x29000, base].forEach((v, i) => set32(control + 4 * i, v));
    set32(control + 0x70, recent);
    set32(recent, large);
    set32(recent + 4, 5120 | 1);
    const malloc = (n: number) => { bind(20, 118, [n]); return portable.dispatch(20) ? cpu.reg32[0]! >>> 0 : null; };
    const free = (ptr: number) => { bind(21, 119, [ptr]); return portable.dispatch(21); };
    bytes.fill(0x42, base, 0x29000);
    const [a, b] = [malloc(1000), malloc(600)];
    expect([a, b, bytes[a!], get32(a! - 4)]).toEqual([base + 16, base + 16 + 1024 + 16, 0x42, 0x534c4106]);
    expect([free(a!), free(b!), free(b!), malloc(513), malloc(1024)]).toEqual([true, true, false, a, b]);
    bind(21, 71, [0, 0, b!]);
    expect([portable.dispatch(21), malloc(1024)]).toEqual([true, b]);
    expect([malloc(5117), malloc(5117), free(large), malloc(5120), malloc(4096)! > b!]).toEqual([large, null, true, large, true]);
    // Zero bytes, and what no list has, are the host's.
    expect([malloc(0), malloc(70000), free(0), free(0x2c000), free(a! + 16)]).toEqual([null, null, true, false, false]);
});

test("a recent block above the slab's sizes is handed out zeroed and given back", () => {
    const control = 0x20000, base = 0x21000, recent = 0x23000, block = 0x24000, size = 5120;
    bytes.fill(0, control, control + 0x80);
    bytes.fill(0, recent, recent + 256);
    set32(page + 0x1444, control);
    [base, base + 0x1000, base].forEach((v, i) => set32(control + 4 * i, v));
    bind(20, 70, [0, 0, size]);
    expect(portable.dispatch(20)).toBe(false);
    set32(control + 0x70, recent);
    set32(recent + 8, block);
    set32(recent + 12, size | 1);
    bytes.fill(0x42, block, block + size + 8);
    const alloc = (n: number) => { bind(20, 70, [0, 0, n]); return portable.dispatch(20) ? cpu.reg32[0]! >>> 0 : null; };
    const free = (ptr: number) => { bind(21, 71, [0, 0, ptr]); return portable.dispatch(21); };
    expect(alloc(size + 1)).toBeNull();
    expect(alloc(size - 7)).toBe(block);
    expect(bytes.subarray(block, block + size).every(value => value === 0)).toBe(true);
    expect(get32(block + size)).toBe(0x42424242);
    expect(get32(recent + 12)).toBe(size);
    expect(alloc(size)).toBeNull();
    expect(free(block + 16)).toBe(false);
    expect(free(block)).toBe(true);
    expect(get32(recent + 12)).toBe(size | 1);
    expect(free(block)).toBe(false);
    // Translated code in the block: the host has to drop it.
    bytes[storeMap + (block >>> 12)] = 1;
    expect(alloc(size)).toBeNull();
    bytes[storeMap + (block >>> 12)] = 0;
    expect(alloc(size)).toBe(block);
});

test("EAGL token routing appends validated state and class-6 records to the existing WBUF", () => {
    const config = 0x20000, table = 0x21000, control = 0x22000, ring = 0x23000;
    const context = 0x24000, device = 0x25000, vtable = 0x26000, stub = 0x27000, node = 0x28000;
    const setter = 19, fvf = 20;
    set32(page + 0x1c54, config);
    set32(config, 2);
    set32(config + 4, table);
    set32(config + 8, control);
    set32(config + 12, ring);
    set32(config + 0x10, 256);
    set32(config + 0x18, setter);
    set32(config + 0x3c, fvf);
    set32(context + 8, device);
    set32(device, vtable);
    set32(vtable + 0xe4, stub);
    set32(vtable + 0x164, stub + 16);
    bytes[stub] = bytes[stub + 16] = 0xb8;
    set32(stub + 1, setter);
    set32(stub + 17, fvf);
    set32(node + 0x68, 0x12345678);
    set32(table, 0x01000055);
    cpu.reg32[1] = context;
    bind(14, 132, [node, 0]);
    expect(portable.dispatch(14)).toBe(true);
    expect(get32(control)).toBe(16);
    expect([0, 4, 8, 12].map(offset => get32(ring + offset))).toEqual([setter, device, 0x55, 0x12345678]);

    set32(table, 0x06000008);
    expect(portable.dispatch(14)).toBe(true);
    expect(get32(control)).toBe(28);
    expect([16, 20, 24].map(offset => get32(ring + offset))).toEqual([fvf, device, 0x12345678]);

    bytes[storeMap + (ring >>> 12)] = 1;
    expect(portable.dispatch(14)).toBe(false);
    expect(get32(control)).toBe(28);
});

test("original D3D9 arena copies WWT guest vertices into a programmable draw", () => {
    const originalGuest = bytes.subarray(0x22000, 0x22030);
    originalGuest.fill(0x3a);
    d3d9WasmArena.initialize({ wm: { exports: portable.d3d9ArenaExports } });
    expect(d3d9WasmArena.isInitialized()).toBe(true);
    d3d9WasmArena.setVertexShader(17);
    d3d9WasmArena.setPixelShader(23);
    d3d9WasmArena.setVertexDeclaration(42);
    const record = portable.d3d9ArenaExports.d3d9_record_draw_up as (
        topology: number, vertices: number, pointer: number, stride: number, byteLen: number, forceCullNone: number,
    ) => bigint;
    expect(record(0, 3, 0x22000, 16, 48, 0)).not.toBe(-1n);
    const commandCount = d3d9WasmArena.getCommandCount();
    expect(commandCount).toBeGreaterThanOrEqual(3);
    expect(d3d9WasmArena.getCommandTypes()[commandCount - 1]).toBe(7);
    expect(record(0, 3, guestSize - 32, 16, 48, 0)).toBe(-1n);
});

test("clock reads republish the guest clock as real time passes, not on the ticker cell", async () => {
    let refreshes = 0;
    const ticks: number[] = [];
    let next = 0x50000;
    const machine = {
        memory, guestLimit: guestSize, storeMap,
        abi: { cpu: { GPR: 32, RETIRED_INSNS: 128, SIZE: 512 } },
        // A browser worker steps this cell every 3-5 ms; a polling guest must not wait on it.
        wallClock: { now: () => 7, publish: (now: number) => ticks.push(now) },
        refreshWallTimers: () => { refreshes++; },
        nativeAlloc(size: number, align: number) {
            const address = Math.ceil(next / align) * align;
            next = address + size;
            return address;
        },
    } as unknown as WwtMachine;
    const timed = await installWwtHypercall(machine, guestSize, cpuStateBase, {
        hypercall: await hypercall.arrayBuffer(), d3d9Arena: await d3d9Arena.arrayBuffer(),
    });
    const offset = 0x100 + 11;
    bytes[timed.pageAddress + offset] = 3;
    const native = 0x80000;
    const direct = timed.directInteger!;
    set32(native + 32, 11);
    set32(native + 40, 0xb077);
    set32(native + 48, stack);
    set32(timed.pageAddress + 8, 0);
    expect(direct.dispatch(direct.configAddress, native)).toBe(0);
    expect(get32(native + 128)).toBe(0);
    set32(timed.pageAddress + 8, 1);
    cpu.reg32[4] = stack;
    set32(stack + 4, 0x20000);
    // A polling guest costs at most one publish per republish interval, not one per read.
    const begin = performance.now();
    for (let i = 0; i < 1000; i++) timed.dispatch(11);
    const elapsed = performance.now() - begin;
    expect(refreshes).toBeGreaterThanOrEqual(1);
    expect(refreshes).toBeLessThanOrEqual(Math.ceil(elapsed / 0.05) + 1);
    const before = refreshes;
    const until = performance.now() + 0.2;
    while (performance.now() < until) { /* real time passes, the ticker cell does not */ }
    timed.dispatch(11);
    expect(refreshes).toBe(before + 1);
    expect(ticks).toHaveLength(refreshes);
    expect(ticks.at(-1)!).toBeGreaterThan(ticks[0]);

    // A translated OUT is served without leaving Wasm, by the same rule: one publish once the
    // clock has aged, anchored to the instruction count of the translated CPU.
    const wait = performance.now() + 0.2;
    while (performance.now() < wait) { /* let the published clock age */ }
    set32(native + 128, 500);
    set32(native + 52, 0);
    expect(direct.dispatch(direct.configAddress, native)).toBe(1);
    expect(refreshes).toBe(before + 2);
    expect(cpu.instructionCounter[0]).toBe(501);
    expect(get32(native + 32)).toBe(1);
    // A pointer the handler declines goes to the host with the count as it was.
    set32(native + 32, 11);
    set32(stack + 4, 0xfffffff0);
    expect(direct.dispatch(direct.configAddress, native)).toBe(-1);
    expect(get32(native + 128)).toBe(501);
});

test("native fabs replaces the full marker when reusing an extended slot", () => {
    bind(12, 40, []);
    view.setFloat64(stack + 4, -3.25, true);
    const slot = cpuStateBase + FPU_ST_OFFSET + 7 * 16;
    view.setUint16(slot + 10, 1, true);
    bytes[cpuStateBase + 816] = 0xff;
    expect(portable.dispatch(12)).toBe(true);
    expect(view.getFloat64(slot, true)).toBe(3.25);
    expect(get32(slot + 8)).toBe(0x7ffe);
});

/** What the narrow string leaves have to answer, by handler id. */
const stringLeaves: Record<number, (a: number, b: number, n: number) => number> = (() => {
    const length = (p: number, limit = Infinity) => { let n = 0; while (n < limit && bytes[p + n]) n++; return n; };
    const fold = (c: number) => c >= 65 && c <= 90 ? c + 32 : c;
    const compare = (a: number, b: number, limit: number, map = (c: number) => c) => {
        for (let i = 0; i < limit; i++) {
            const diff = map(bytes[a + i]!) - map(bytes[b + i]!);
            if (diff || !bytes[a + i]) return Math.sign(diff);
        }
        return 0;
    };
    const chars = (p: number, c: number) => Array.from({ length: length(p) + 1 }, (_, i) => p + i).filter(at => bytes[at] === (c & 0xff));
    return {
        59: (a, b) => compare(a, b, Infinity),
        61: (a, b) => compare(a, b, Infinity, fold),
        74: (a, b, n) => compare(a, b, n, fold),
        87: a => length(a),
        88: (a, n) => length(a, n),
        89: (a, n) => a + length(a, n),
        90: a => a + 1,
        91: (a, b, n) => compare(a, b, n),
        93: (a, c) => chars(a, c)[0] ?? 0,
        94: (a, c) => chars(a, c).at(-1) ?? 0,
    };
})();

test("narrow string leaves answer as C does, on both sides of a page boundary", () => {
    let seed = 1;
    const random = (n: number) => Math.floor((seed = Math.imul(seed, 48271) & 0x7fffffff) / 0x80000000 * n);
    const alphabet = [65, 97, 66, 98, 0x80, 0xff];
    const string = (at: number) => {
        const size = random(12);
        for (let i = 0; i < size; i++) bytes[at + i] = alphabet[random(alphabet.length)]!;
        bytes[at + size] = 0;
    };
    const comparisons = [59, 61, 74, 91];
    for (let round = 0; round < 4000; round++) {
        const a = 0x20ff4 + random(16), b = 0x24ff4 + random(16), n = random(14);
        string(a);
        if (random(3)) bytes.copyWithin(b, a, a + 13); else string(b);
        for (const [id, expected] of Object.entries(stringLeaves)) {
            const handler = Number(id), second = comparisons.includes(handler) ? b : handler >= 93 ? alphabet[n] ?? 0x100 : n;
            bind(12, handler, [a, second, n]);
            expect(portable.dispatch(12)).toBe(true);
            const answer = cpu.reg32[0]! | 0;
            expect([handler, comparisons.includes(handler) ? Math.sign(answer) : answer]).toEqual([handler, expected(a, second, n)]);
        }
        const dst = 0x28ff4 + random(16), size = stringLeaves[88]!(a, n, 0);
        bytes.fill(0x7b, dst, dst + 16);
        bind(12, 92, [dst, a, n]);
        expect(portable.dispatch(12)).toBe(true);
        expect(cpu.reg32[0]).toBe(dst);
        expect([...bytes.subarray(dst, dst + 16)]).toEqual([
            ...bytes.subarray(a, a + size), ...Array(n - size).fill(0), ...Array(16 - n).fill(0x7b)]);
    }
});

test("narrow string leaves leave NULL and absent pages to the host", () => {
    for (const handler of [87, 91, 93, 94]) {
        bind(12, handler, [0, 0, 4]);
        expect(portable.dispatch(12)).toBe(false);
    }
    for (const handler of [89, 90]) {
        bind(12, handler, [0, 4]);
        expect(portable.dispatch(12)).toBe(true);
        expect(cpu.reg32[0]).toBe(0);
    }
    cpu.cr[0] = 0x80010000;
    cpu.cr[3] = 0x30000;
    set32(0x30000, 0x31007);
    for (const address of [stack, 0x20000, 0x24000]) set32(0x31000 + (address >>> 12) * 4, address | 7);
    bytes.fill(65, 0x20ffc, 0x21004);
    bytes.fill(65, 0x24ffc, 0x25004);
    const ends: Array<[number, number[], number | null]> = [
        [91, [0x20ffc, 0x24ffc, 4], 0], [91, [0x20ffc, 0x24ffc, 5], null],
        [88, [0x20ffc, 4], 4], [88, [0x20ffc, 5], null],
        [93, [0x20ffc, 65], 0x20ffc], [93, [0x20ffc, 66], null], [94, [0x20ffc, 65], null],
    ];
    for (const [handler, args, answer] of ends) {
        bind(12, handler, args);
        expect(portable.dispatch(12)).toBe(answer !== null);
        if (answer !== null) expect(cpu.reg32[0]).toBe(answer);
    }
});

/** The host's handlers of the calls that the module answers from text, over the same memory. */
function crtHandlers() {
    Mem.bind(() => bytes);
    const exports: Record<string, ThunkImplementation> = {}, errors: number[] = [];
    const text = (at: number) => { let end = at; while (bytes[end]) end++; return String.fromCharCode(...bytes.subarray(at, end)); };
    const host = {
        setErrno: (code: number) => { errors.push(code); }, readCString: text,
        writeCString: (at: number, value: string) => { bytes.set([...value, "\0"].map(c => c.charCodeAt(0)), at); },
    };
    registerCrtNumberTextExports(exports, host as never);
    registerCrtConvExports(exports, host as unknown as CrtConvHost);
    registerCrtVc8Exports(exports, host as unknown as CrtVc8Host);
    registerCrtBoundedFormatExports(exports, host);
    const crt = Object.assign(Object.create(Msvcrt.prototype), { setErrno: host.setErrno });
    exports["sprintf"] = (_ctx, _mem, args) => crt.vsprintf(args[0], args[1], new ArrayVaListReader(args, 2));
    exports["_snprintf"] = (_ctx, _mem, args) => crt.countedPrintf(args, new ArrayVaListReader(args, 3), false);
    exports["sscanf"] = (_ctx, _mem, args) => {
        const input = scanfText(args[0]!, 0x10000), format = text(args[1]!);
        const { assigned, eof } = scanfCore(input.text, format, args.slice(2, 2 + countScanfConversions(format)), 0, false, input.more);
        return eof && assigned === 0 ? -1 : assigned;
    };
    return { errors, call: (name: string, args: number[]) => (exports[name]!({} as never, bytes, args) as number) | 0 };
}

const random = (() => { let seed = 7; return (n: number) => Math.floor((seed = Math.imul(seed, 48271) & 0x7fffffff) / 0x80000000 * n); })();
const pick = <T>(list: ArrayLike<T>): T => list[random(list.length)]!;
const put = (at: number, text: string) => { bytes.set([...text, "\0"].map(c => c.charCodeAt(0)), at); return at; };
/** An address a few bytes in front of a page boundary. */
const nearPageEnd = (page: number) => page + 0xff0 + random(24);
const numberText = () => [
    pick(["", " ", "\t\n "]), pick(["", "", "-", "+"]), pick(["", "0", "0x", "00", "12", "7", "255", "65536", "2147483648", "9999999999"]),
    pick(["", "", ".", ".5", ".25", ".000125", "12", "f", "z", "."]), pick(["", "", "0", "00000", "5"]),
    pick(["", "", "", "e", "e5", "E-3", "e+", "d2", "e+12", "e-30"]), pick(["", ",", " 1", "\n", "%", "x"]),
].join("");

/** Runs a call on the module and on the host's handler from the same memory. Null where the module declined. */
function compare(handler: number, name: string, args: number[], host: ReturnType<typeof crtHandlers>): boolean {
    const before = bytes.slice(0x20000, 0x30000);
    bind(12, handler, args);
    const done = portable.dispatch(12), answer = cpu.reg32[0]! | 0, after = bytes.slice(0x20000, 0x30000);
    if (!done) return false;
    bytes.set(before, 0x20000);
    host.errors.length = 0;
    expect([name, host.call(name, args), host.errors]).toEqual([name, answer, []]);
    if (Buffer.compare(bytes.subarray(0x20000, 0x30000), after) !== 0) throw new Error(`${name} left other bytes for ${JSON.stringify(args)}`);
    return true;
}

test("text to integer and back is what the shared handlers answer", () => {
    const host = crtHandlers();
    let declined = 0;
    for (let round = 0; round < 6000; round++) {
        const at = put(nearPageEnd(0x20000), numberText()), end = random(4) ? 0x24000 + random(8) : 0, base = pick([0, 0, 10, 10, 16, 8, 2, 36]);
        for (const [handler, name] of [[97, "strtol"], [98, "strtoul"]] as const) if (!compare(handler, name, [at, end, base], host)) declined++;
        const value = pick([0, 1, -1, 9, 10, 255, 0x7fffffff, -0x80000000, random(1 << 30), -random(1 << 30)]), buffer = nearPageEnd(0x28000);
        for (const [handler, name] of [[100, "_itoa"], [100, "_ltoa"], [101, "_ultoa"]] as const)
            expect([name, compare(handler, name, [value, buffer, pick([10, 10, 16, 2, 8, 36])], host)]).toEqual([name, true]);
    }
    // What is out of range sets errno and stays with the host.
    expect(declined).toBeGreaterThan(0);
    expect(declined).toBeLessThan(4000);
    for (const [text, base] of [["2147483648", 10], ["-2147483649", 10], ["4294967296", 0], ["1", 1], ["1", 37]] as const) {
        bind(12, base === 0 ? 98 : 97, [put(0x20000, text), 0, base]);
        expect([text, portable.dispatch(12)]).toEqual([text, false]);
    }
});

test("text to double is the nearest double, or the shared handler's", () => {
    const host = crtHandlers(), fpu = x87(false);
    expect(host.errors).toEqual([]);
    const read = (text: string, handler = 95, end = 0): number | null => {
        const at = put(nearPageEnd(0x20000), text);
        fpu.load([3]);
        bind(12, handler, [at, end]);
        const done = portable.dispatch(12), stack = fpu.stack(), expected = readDouble(at);
        if (!done) { expect(stack).toEqual([3]); return null; }
        expect([text, stack]).toEqual([text, [expected.value, 3]]);
        if (end && handler === 96) expect([text, get32(end)]).toEqual([text, at + expected.length]);
        return stack[0]!;
    };
    for (let round = 0; round < 6000; round++) read(numberText(), 95 + random(2), random(3) ? 0x24000 : 0);
    // What programs write: up to six decimals, and the 17 digits of an exact double.
    for (let round = 0; round < 3000; round++) {
        const value = (random(1 << 30) - (1 << 29)) / 10 ** random(8);
        for (const text of [value.toFixed(6), String(value), value.toExponential(8)]) expect(read(text)).toBe(Number(text));
        expect([null, Number(value.toFixed(12))]).toContain(read(value.toFixed(12)));
    }
    expect([read("-0"), read("1.50000000000000000000"), read("9007199254740992"), read("1e22"), read(".5"), read("5.e1")]).toEqual([-0, 1.5, 2 ** 53, 1e22, 0.5, 50]);
    // More than one rounding, or an error to report.
    for (const text of ["9007199254740993", "1e23", "0.1234567890123456789", "1e400", "1e-400"]) expect([text, read(text)]).toEqual([text, null]);
    fpu.load([1, 2, 3, 4, 5, 6, 7, 8]);
    bind(12, 96, [put(0x20000, "1"), 0x24000]);
    set32(0x24000, 77);
    expect([portable.dispatch(12), get32(0x24000)]).toEqual([false, 77]);
});

test("sscanf stores and counts what the shared scan does", () => {
    const host = crtHandlers();
    const pieces = ["%d", "%i", "%u", "%x", "%X", "%o", "%p", "%f", "%lf", "%g", "%e", "%Lf", "%hd", "%hhd", "%ld", "%lld", "%3d", "%2x", "%2i", "%1x", "%4f", "%0d",
        "%s", "%4s", "%c", "%3c", "%[a-z]", "%[^,]", "%[]x1]", "%[^]]", "%[0-9.-]", "%[a", "%5[0-9]", "%*d", "%*s", "%*f", "%*[a-z ]", "%n", "%hn", "%%", ",", " ", "x", "(", "%", "%5", "%*"];
    let done = 0, assigned = 0;
    for (let round = 0; round < 40000; round++) {
        const format = Array.from({ length: 1 + random(5) }, () => pick(pieces)).join(pick(["", "", " ", ","]));
        const input = Array.from({ length: random(5) }, () => pick([numberText(), "abc", "x", ",", "] ", "%", "(1,2)"])).join(pick(["", " ", ",", "\n"]));
        bytes.fill(0x7b, 0x24000, 0x24400);
        const targets = Array.from({ length: 5 }, (_, i) => random(20) ? 0x24000 + i * 128 + random(5) : 0);
        const args = [put(nearPageEnd(0x20000), input), put(nearPageEnd(0x28000), format), ...targets];
        const ran = compare(99, "sscanf", args, host);
        // Only a number of too many digits and a conversion that does not exist are the host's here.
        if (!ran) expect([format, input, /\d{10}|e[-+]?\d/i.test(input) || /%\*?\d*[,( ]/.test(format)]).toEqual([format, input, true]);
        done += Number(ran);
        assigned += Number(ran && cpu.reg32[0]! > 0);
    }
    expect(done).toBeGreaterThan(36000);
    expect(assigned).toBeGreaterThan(5000);
    // The vectors and pairs of settings files.
    for (let round = 0; round < 2000; round++) {
        const numbers = Array.from({ length: 3 }, () => ((random(1 << 20) - (1 << 19)) / 1000).toFixed(random(7))), end = nearPageEnd(0x20000);
        for (const [input, format] of [[numbers.join(","), "%f,%f,%f"], [`(${numbers.join(" ")})`, "(%f %f %f)"], [`key = ${numbers[0]}`, "%s = %lf"]] as const) {
            expect([input, compare(99, "sscanf", [put(end, input), put(0x28000, format), 0x24000, 0x24100, 0x24200], host)]).toEqual([input, true]);
        }
    }
    for (const [input, format] of [["\u00e9", "%s"], ["\u00e9", "\u00e9"], ["a", "%ls"], ["a", "%S"], ["1", "%I64d"], ["\u00e9", "%c"], ["\u00e9", "%[^a]"], ["a", "%[\u00e9]"], ["1", "%a"]] as const) {
        bind(12, 99, [put(0x20000, input), put(0x28000, format), 0x24000]);
        expect([input, format, portable.dispatch(12)]).toEqual([input, format, false]);
    }
    for (const args of [[0, 0x28000], [0x20000, 0]]) {
        bind(12, 99, args);
        expect(portable.dispatch(12)).toBe(false);
    }
});

test("strcpy_s and strcat_s copy what fits and leave the errors to the host", () => {
    const host = crtHandlers();
    for (let round = 0; round < 6000; round++) {
        const src = nearPageEnd(0x20000), dst = nearPageEnd(0x24000), length = random(20), used = random(12), size = random(34);
        put(src, "s".repeat(length));
        bytes.fill(0x7b, dst, dst + 40);
        put(dst, "d".repeat(used));
        expect([length, size, compare(102, "strcpy_s", [dst, size, src], host)]).toEqual([length, size, length < size]);
        put(dst, "d".repeat(used));
        expect([length, used, size, compare(103, "strcat_s", [dst, size, src], host)]).toEqual([length, used, size, used + length < size]);
    }
    // Appending a text to itself, and one that starts inside the buffer.
    put(0x24000, "abc");
    expect(compare(103, "strcat_s", [0x24000, 16, 0x24001], host)).toBe(true);
    for (const args of [[0, 8, 0x20000], [0x24000, 8, 0]]) {
        bind(12, 102, args);
        expect(portable.dispatch(12)).toBe(false);
    }
});

/** The two argument slots of a double or of a 64-bit integer. */
const slots = (value: number | bigint) => {
    const cell = new DataView(new ArrayBuffer(8));
    if (typeof value === "bigint") cell.setBigInt64(0, value, true); else cell.setFloat64(0, value, true);
    return [cell.getUint32(0, true), cell.getUint32(4, true)];
};
const PRINTERS = [
    [108, "sprintf", 0], [110, "_snprintf", 1], [112, "sprintf_s", 1], [114, "_snprintf_s", 2], [116, "_scprintf", -1],
] as const;

/** Prints on the module and on the host, with the values on the stack and in a list. False where the module declined. */
function print([handler, name, sizes]: typeof PRINTERS[number], room: number[], format: string, values: number[], host: ReturnType<typeof crtHandlers>): boolean {
    const target = sizes < 0 ? [] : [0x2a000 + random(8), ...room.slice(0, sizes)];
    const pattern = put(nearPageEnd(0x28000), format), list = 0x2c000 + 4 * random(1024);
    values.forEach((value, i) => set32(list + 4 * i, value));
    bytes.fill(0x7b, 0x2a000, 0x2b000);
    const direct = compare(handler, name, [...target, pattern, ...values], host), length = cpu.reg32[0], stored = bytes.slice(0x2a000, 0x2b000);
    bytes.fill(0x7b, 0x2a000, 0x2b000);
    bind(12, handler + 1, [...target, pattern, list]);
    expect([format, portable.dispatch(12)]).toEqual([format, direct]);
    if (direct) expect([format, cpu.reg32[0], Buffer.compare(bytes.subarray(0x2a000, 0x2b000), stored)]).toEqual([format, length, 0]);
    return direct;
}

const doubles = [
    () => pick([0, -0, 1, 0.5, 2.5, 1 / 3, 0.1, 1e-5, 9.9999995, 999999.5, 99999.95, 0.00099999, 1e15, 1e16, 1e17, 123456789012345680, 1e22, 3e38, 0.7, 0.07]),
    () => Math.fround((random(1 << 30) - (1 << 29)) / 10 ** random(12)),
    () => (random(1 << 30) - (1 << 29)) / 10 ** random(12),
    () => (random(1 << 30) + random(1 << 30) * 2 ** 30) * 2 ** (random(100) - 75),
    // Where a text of 17 or of fewer digits ends in a tie.
    () => (2 * random(1 << random(20)) + 1) * 2 ** -random(26),
    () => (random(1 << 20) + 0.5) / 10 ** random(4),
];

test("a double prints in all formats as the shared printf prints it", () => {
    const host = crtHandlers();
    for (let round = 0; round < 60000; round++) {
        const value = pick(doubles)(), format = "%" + pick(["", "", "", "-", "0", "+", " ", "#", "#0+", "- "]) + pick(["", "", "9", "24"])
            + pick(["", "", ".0", ".1", ".2", ".3", ".8", ".9", ".15", ".16", ".17", ".20", "."]) + pick(["", "", "l", "L"]) + pick([..."fgeGE"]);
        const done = print(PRINTERS[0], [], format, slots(value), host);
        // Smaller ones need more than 128 bits unless they come from a float.
        if (value === 0 || Math.abs(value) >= 1e-6 || Math.fround(value) === value) expect([format, value, done]).toEqual([format, value, true]);
    }
    for (const value of [1e300, 1.1e-9, 5e-324, NaN, Infinity]) expect([value, print(PRINTERS[0], [], "%g", slots(value), host)]).toEqual([value, false]);
});

test("printf puts together what the shared one does and stores what the buffer has room for", () => {
    const host = crtHandlers();
    const values: Record<string, () => number[]> = {
        d: () => [pick([0, 1, -1, 7, 255, 65535, 0x7fffffff, -0x80000000, random(1 << 30), -random(1 << 30)])],
        q: () => slots(pick([0n, 1n, -1n, -(1n << 63n), 0x4004000001n, BigInt(random(1 << 30)) << BigInt(random(34))])),
        s: () => [put(0x20000 + 0x200 * random(16) + 0xf0 + random(24), pick(["", "a", "Materials/water", "x".repeat(random(60)), "%d"]))],
        c: () => [pick([65, 0x20, 0x161, 0, 0x7f])],
        g: () => slots(pick(doubles)()),
    };
    const conversions = [
        ..."diuxXo".split("").map(c => [c, "d"]), ["ld", "d"], ["hd", "d"], ["hx", "d"], ["hu", "d"], ["I32x", "d"], ["p", "d"],
        ["I64X", "q"], ["I64x", "q"], ["lld", "q"], ["llu", "q"], ["I64o", "q"], ["I64i", "q"], ["s", "s"], ["hs", "s"], ["Ls", "s"], ["c", "c"], ["hc", "c"], ["g", "g"], ["f", "g"],
    ] as const;
    const done = PRINTERS.map(() => 0), rounds = 12000;
    for (let round = 0; round < rounds; round++) {
        let format = "";
        const args: number[] = [];
        for (let part = random(6); part >= 0; part--) {
            format += pick(["", "", " ", "%%", "(", "RT_", ", ", "\n"]);
            const [conversion, kind] = pick(conversions);
            format += "%" + pick(["", "", "", "-", "0", "+", " ", "#", "#0", "-+ "]);
            const width = pick(["", "", "", "1", "8", "12", "*"]), precision = pick(["", "", "", ".", ".0", ".3", ".8", ".*"]);
            if (width === "*") args.push(random(30) - 15);
            if (precision === ".*") args.push(random(12) - 3);
            format += width + precision + conversion;
            args.push(...values[kind]!());
        }
        const size = 1 + random(random(3) ? 200 : 20), room = random(4) ? [size, pick([-1, random(200), random(20)])] : [size, size];
        const native = PRINTERS.map(printer => print(printer, room, format, args, host));
        native.forEach((ran, i) => { done[i]! += Number(ran); });
        // A count below the size, and _TRUNCATE, cut the text off without an error.
        if (room[1]! < room[0]!) expect([format, native[3]]).toEqual([format, native[0]]);
    }
    // The host reports what does not fit into a checked buffer.
    expect(done.map(count => count > rounds * 0.5)).toEqual([true, true, true, true, true]);
    expect([done[0]! > rounds * 0.9, done[2]! < rounds * 0.95, done[4]]).toEqual([true, true, done[0]!]);
});

test("printf leaves errors, wide text and the code page to the host", () => {
    const host = crtHandlers(), text = put(0x20000, "abc"), accent = put(0x20100, "\u00e9");
    for (const [format, value] of [
        ["%ls", text], ["%S", text], ["%C", 65], ["%lc", 65], ["%s", 0], ["%s", accent], ["\u00e9", 0], ["%c", 0xe9], ["%n", 0x24000], ["%a", 0], ["%hhd", 1],
        ["%zd", 1], ["%Id", 1], ["%F", 1], ["%5%", 1], ["%", 1], ["%5", 1], ["%*5d", 1], ["%3000d", 1], ["%.3000f", 1], ["%k", 1],
    ] as const) expect([format, print(PRINTERS[0], [], format, [value, 0], host)]).toEqual([format, false]);
    // A buffer that is printed into itself, and one that ends at an absent page.
    put(0x24000, "path");
    expect(compare(108, "sprintf", [0x24000, put(0x28000, "%s/%s.%d"), 0x24000, 0x24000, 7], host)).toBe(true);
    expect(String.fromCharCode(...bytes.subarray(0x24000, 0x2400c))).toBe("path/path.7\0");
    expect(compare(110, "_snprintf", [0, 0, put(0x28000, "%d"), 12345], host)).toBe(true);
    for (const [handler, args] of [
        [108, [0, 0x28000]], [108, [0x24000, 0]], [110, [0, 5, 0x28000, 1]], [112, [0x24000, 0, 0x28000, 1]], [112, [0x24000, 5, 0x28000, 12345]],
        [114, [0x24000, 0, 0, 0x28000, 1]], [114, [0x24000, 5, 9, 0x28000, 12345]], [109, [0x24000, 0x28000, 0]], [116, [0]], [108, [guestSize - 5, 0x28000, 12345]],
    ] as const) {
        bind(12, handler, [...args]);
        expect([handler, args, portable.dispatch(12)]).toEqual([handler, args, false]);
    }
});
