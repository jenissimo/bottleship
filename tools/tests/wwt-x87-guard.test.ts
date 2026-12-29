import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCompiler } from "../../src/worker/wwt/translator";

const compilerPath = process.env.BOTTLESHIP_TEST_WWT_FAST_COMPILER
    ?? fileURLToPath(new URL("../../public/wwt-provider/wwt_abi11.wasm", import.meta.url));
const compiler = await WwtCompiler.fromBytes(await Bun.file(compilerPath).arrayBuffer(), "fast");

const ram = 4 << 20;
const entry = 0x20000;
const output = 0x31000;
const stack = 0x54000;
const exact = 9007199254740993n;

function compile(code: Uint8Array, address: number) {
    const wasm = compiler.translate(code, address, [], ram);
    const [section] = WebAssembly.Module.customSections(new WebAssembly.Module(wasm), "wwt.residue");
    const rows: { x87_zero_fragments?: number }[] = JSON.parse(new TextDecoder().decode(section));
    const liftedGuards = rows.reduce((sum, row) => sum + (row.x87_zero_fragments ?? 0), 0);
    const expected = process.env.BOTTLESHIP_TEST_WWT_X87_GUARDED;
    if (expected !== undefined) expect(liftedGuards).toBe(expected === "1" ? 1 : 0);
    return wasm;
}

async function fixture(top: number, valid: boolean, code: Uint8Array) {
    const machine = new BottleShipMachine(compiler, ram);
    await machine.init();
    const cpu = machine.newCpu(), abi = machine.abi.cpu;
    const memory = new Uint8Array(machine.memory.buffer), view = new DataView(memory.buffer);
    memory.set(code, entry);
    view.setUint8(cpu + abi.FPU_TOP, top);
    view.setUint8(cpu + abi.FPU_TAG, 1 << top);
    view.setUint8(cpu + abi.FPU_I64_VALID, valid ? 1 << top : 0);
    view.setFloat64(cpu + abi.FPU_ST + top * 8, Number(exact), true);
    view.setBigInt64(cpu + abi.FPU_I64 + top * 8, exact, true);
    view.setUint32(cpu + abi.GPR + 16, stack, true);
    view.setUint32(cpu + abi.GPR + 28, output, true);
    view.setUint32(stack, machine.stopAddress, true);
    view.setUint32(cpu + abi.PREEMPT_AT, 0x70000000, true);
    return { machine, cpu, abi, view };
}

test("x87 fault retry stores and pops once and preserves GPRs and an exact neighbor", async () => {
    const code = Uint8Array.of(
        0xd9, 0xe8,                         // fld1
        0xb9, 0x44, 0x33, 0x22, 0x11,       // mov ecx,0x11223344
        0xd9, 0xe0,                         // fchs
        0xd9, 0x1b,                         // fstp dword [ebx]
        0x89, 0x4f, 0x08,                   // mov [edi+8],ecx
        0xdf, 0x7f, 0x10,                   // fistp qword [edi+16]
        0xc3,
    );
    const wasm = compile(code, entry);
    for (let top = 0; top < 8; top++) for (const valid of [false, true]) {
        const { machine, cpu, abi, view } = await fixture(top, valid, code);
        try {
            machine.loadModuleSync(wasm, "guarded fault");
            const pushed = (top + 7) & 7, bad = ram + 0x1000;
            view.setUint32(cpu + abi.GPR + 12, bad, true);
            let faults = 0;
            machine.onFault = (state, _code, eip, address) => {
                expect(++faults).toBe(1);
                expect(eip).toBe(entry + 9);
                expect(address).toBe(bad);
                expect(view.getUint8(state + abi.FPU_TOP)).toBe(pushed);
                expect(view.getUint8(state + abi.FPU_TAG)).toBe((1 << top) | (1 << pushed));
                expect(view.getUint8(state + abi.FPU_I64_VALID)).toBe(valid ? 1 << top : 0);
                expect(view.getFloat64(state + abi.FPU_ST + pushed * 8, true)).toBe(-1);
                expect(view.getUint32(state + abi.GPR + 4, true)).toBe(0x11223344);
                view.setUint32(state + abi.GPR + 12, output, true);
                view.setUint8(state + abi.FPU_I64_VALID, 1 << top);
                return eip;
            };
            expect(machine.run(cpu, entry)).toBe(machine.stopAddress);
            expect(faults).toBe(1);
            expect(view.getFloat32(output, true)).toBe(-1);
            expect(view.getUint32(output + 8, true)).toBe(0x11223344);
            expect(view.getBigInt64(output + 16, true)).toBe(exact);
            expect(view.getUint8(cpu + abi.FPU_TOP)).toBe((top + 1) & 7);
            expect(view.getUint8(cpu + abi.FPU_TAG)).toBe(0);
        } finally {
            machine.dispose();
        }
    }
});

test("an interior x87 entry uses its own exact-integer mask", async () => {
    const code = Uint8Array.of(
        0xd9, 0xe8, // fld1
        0xd9, 0xe0, // fchs
        0xdd, 0xd1, // fst st(1)
        0xdd, 0xd9, // fstp st(1)
        0xdf, 0x3f, // fistp qword [edi]
        0xc3,
    );
    const offset = 4, side = entry + offset;
    const mainWasm = compile(code, entry);
    const sideWasm = compile(code.subarray(offset), side);
    for (let top = 0; top < 8; top++) {
        const { machine, cpu, abi, view } = await fixture(top, true, code);
        try {
            machine.loadModuleSync(mainWasm, "x87 main entry");
            machine.loadModuleSync(sideWasm, "x87 side entry");
            machine.onMiss = (_state, address) => {
                throw new Error("Missing installed entry " + address.toString(16));
            };
            expect(machine.run(cpu, side)).toBe(machine.stopAddress);
            expect(view.getBigInt64(output, true)).toBe(exact);
            expect(view.getUint8(cpu + abi.FPU_TOP)).toBe((top + 2) & 7);
        } finally {
            machine.dispose();
        }
    }
});


test("live GPR and EFLAGS cross the x87 guard join", async () => {
    const code = Uint8Array.of(
        0xd9, 0xe8,                         // fld1
        0xb9, 0x44, 0x33, 0x22, 0x11,       // mov ecx,0x11223344
        0x39, 0xc9,                         // cmp ecx,ecx
        0xd9, 0xe0,                         // fchs
        0xd9, 0x1f,                         // fstp dword [edi]
        0x0f, 0x95, 0x47, 0x04,             // setne byte [edi+4]
        0x89, 0x4f, 0x08,                   // mov [edi+8],ecx
        0xc3,
    );
    const wasm = compile(code, entry);
    for (const valid of [false, true]) {
        const { machine, cpu, view } = await fixture(0, valid, code);
        try {
            machine.loadModuleSync(wasm, "guarded join");
            view.setUint8(output + 4, 0xff);
            expect(machine.run(cpu, entry)).toBe(machine.stopAddress);
            expect(view.getFloat32(output, true)).toBe(-1);
            expect(view.getUint8(output + 4)).toBe(0);
            expect(view.getUint32(output + 8, true)).toBe(0x11223344);
        } finally {
            machine.dispose();
        }
    }
});


test("an x87 loop rechecks the exact-integer mask after preemption", async () => {
    const code = Uint8Array.of(
        0xd9, 0xe8,             // fld1
        0xd9, 0xe0,             // fchs
        0xd9, 0x1f,             // fstp dword [edi]
        0x49,                   // dec ecx
        0x75, 0xf7,             // jnz entry
        0xdf, 0x7f, 0x10,       // fistp qword [edi+16]
        0xc3,
    );
    const wasm = compile(code, entry);
    const top = 7;
    const { machine, cpu, abi, view } = await fixture(top, false, code);
    try {
        machine.loadModuleSync(wasm, "guarded loop");
        // A short loop looks at the deadline every 64 rounds.
        view.setUint32(cpu + abi.GPR + 4, 200, true);
        view.setUint32(cpu + abi.PREEMPT_AT, 1, true);
        view.setUint32(machine.tickAddr, 100, true);
        let resume = 0;
        machine.onPreempt = (_state, eip) => { resume = eip; return true; };
        expect(machine.run(cpu, entry)).toBe(machine.yieldAddress);
        expect(resume).toBe(entry);
        expect(view.getUint32(cpu + abi.GPR + 4, true)).toBeGreaterThan(0);
        expect(view.getUint32(cpu + abi.GPR + 4, true)).toBeLessThan(200);
        expect(view.getUint8(cpu + abi.FPU_TOP)).toBe(top);
        expect(view.getUint8(cpu + abi.FPU_I64_VALID)).toBe(0);
        view.setUint8(cpu + abi.FPU_I64_VALID, 1 << top);
        view.setUint32(cpu + abi.PREEMPT_AT, 0x70000000, true);
        expect(machine.run(cpu, resume)).toBe(machine.stopAddress);
        expect(view.getUint32(cpu + abi.GPR + 4, true)).toBe(0);
        expect(view.getBigInt64(output + 16, true)).toBe(exact);
    } finally {
        machine.dispose();
    }
});
