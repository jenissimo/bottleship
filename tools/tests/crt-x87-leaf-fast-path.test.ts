/**
 * The `_CI*` helpers run on the fast path with the operation their thunk runs, so the two
 * tiers leave the same x87 state. Under WWT the FPU block sits at the CPU's state base, not at
 * 0: a fast path that addressed it absolutely would pop nothing and write into guest memory.
 */
import { expect, test } from "bun:test";
import { CI_X87_LEAVES, registerCrtMathExports } from "../../src/worker/modules/crt-math";
import { registerFastPathMsvcrtFunctions } from "../../src/worker/modules/msvcrt";
import { F80_SIZE, FPU_ST_OFFSET } from "../../src/worker/core/fpu-helper";
import type { Process } from "../../src/worker/core/process";
import type { ThunkImplementation } from "../../src/worker/core/thunking/thunk-dispatcher";

const STACK_EMPTY = 816;
const STACK_PTR = 1032;
const BASE = 0x1000;

type FastImpl = (esp: number, view: DataView, mem8: Uint8Array, mem32: Uint32Array, cpu: unknown) => number | null | undefined;
type Reg = { dll: string; fn: string; impl: FastImpl; trivial: boolean };

function registrations(): Reg[] {
    const regs: Reg[] = [];
    registerFastPathMsvcrtFunctions({
        registerFastPath: (dll: string, fn: string, impl: FastImpl, opts?: { trivial?: boolean }) => {
            regs.push({ dll, fn, impl, trivial: opts?.trivial === true });
        },
    } as never);
    return regs;
}

/** A relaxed-x87 CPU whose state block starts at BASE; ST(top) = st[0], ST(top+1) = st[1], ... */
function cpuWith(st: number[], top = 5) {
    const buffer = new ArrayBuffer(0x4000);
    const dv = new DataView(buffer, BASE);
    const bytes = new Uint8Array(buffer);
    dv.setUint8(STACK_PTR, top);
    let empty = 0xff;
    st.forEach((value, i) => {
        const slot = (top + i) & 7;
        dv.setFloat64(FPU_ST_OFFSET + slot * F80_SIZE, value, true);
        dv.setUint16(FPU_ST_OFFSET + slot * F80_SIZE + 8, 0x7ffe, true);
        empty &= ~(1 << slot);
    });
    dv.setUint8(STACK_EMPTY, empty);
    return {
        bytes,
        cpu: {
            wasm_memory: { buffer },
            cpuStateBase: BASE,
            wm: { exports: { get_relaxed_fpu: () => 1 } },
            reg32: new Int32Array(8),
            fpu_get_sti_f64: (i: number) => dv.getFloat64(FPU_ST_OFFSET + ((dv.getUint8(STACK_PTR) + i) & 7) * F80_SIZE, true),
        },
    };
}

const view = new DataView(new ArrayBuffer(16));
const mem8 = new Uint8Array(16);
const mem32 = new Uint32Array(4);

test("every _CI* helper has a trivial fast path in every C runtime", () => {
    const regs = registrations();
    for (const [name] of CI_X87_LEAVES) {
        for (const dll of ["msvcrt", "crtdll", "msvcr90"]) {
            expect(regs.find((r) => r.dll === dll && r.fn === name)?.trivial).toBe(true);
        }
    }
});

test("the fast path leaves the x87 state the thunk leaves, for every _CI* helper", () => {
    const regs = registrations();
    const fastOf = (name: string) => regs.find((r) => r.dll === "msvcrt" && r.fn === name)!.impl;
    const exports: Record<string, ThunkImplementation> = {};
    let thunkCpu: unknown = null;
    registerCrtMathExports(exports, {
        process: { get v86() { return thunkCpu; } } as unknown as Process,
        u32PairToDouble: () => 0,
        setErrno: () => undefined,
    });
    for (const operands of [[0.3, 2.5], [-0.75, 7], [0, -3], [1e-300, 1e300], [NaN, 1]]) {
        for (const [name] of CI_X87_LEAVES) {
            const slow = cpuWith(operands);
            thunkCpu = slow.cpu;
            expect(exports[name]!(null as never, new Uint8Array(0), [])).toBe(0);
            const fast = cpuWith(operands);
            expect(fastOf(name)(0, view, mem8, mem32, fast.cpu)).toBe(0);
            expect(Array.from(fast.bytes)).toEqual(Array.from(slow.bytes));
        }
    }
});

test("binary helpers pop one operand and leave the result in the new ST(0)", () => {
    const fmod = registrations().find((r) => r.dll === "msvcrt" && r.fn === "_CIfmod")!.impl;
    const { cpu } = cpuWith([3, 10]);
    fmod(0, view, mem8, mem32, cpu);
    expect(new DataView(cpu.wasm_memory.buffer, BASE).getUint8(STACK_PTR)).toBe(6);
    expect(cpu.fpu_get_sti_f64(0)).toBe(1);
});

test("negative: without an FPU the fast path declines and the thunk answers", () => {
    for (const r of registrations().filter((x) => x.fn.startsWith("_CI"))) {
        expect(r.impl(0, view, mem8, mem32, { reg32: new Int32Array(8) })).toBeNull();
    }
});

test("_ftol pops the stack at the CPU's state base, not at address 0", () => {
    const ftol = registrations().find((r) => r.dll === "msvcrt" && r.fn === "_ftol")!.impl;
    const { cpu, bytes } = cpuWith([-2.0 * 4294967296 - 7.9]);
    expect(ftol(0, view, mem8, mem32, cpu)! >>> 0).toBe((-2 * 4294967296 - 7) >>> 0);
    expect(cpu.reg32[2]).toBe(-3);
    expect(bytes[BASE + STACK_PTR]).toBe(6);
    expect(bytes[BASE + STACK_EMPTY]! & (1 << 5)).not.toBe(0);
    expect(bytes[STACK_PTR]).toBe(0);
    expect(bytes[STACK_EMPTY]).toBe(0);
});
