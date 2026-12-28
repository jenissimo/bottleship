import { expect, test } from "bun:test";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCompiler, type WwtTarget } from "../../src/worker/wwt/translator";

const pc = 0x20000;
const tail = 0x22000;
const src = 0x30000;
const dst = 0x31000;
const stack = 0x54000;
const ramSize = 4 << 20;
const unmapped = ramSize + 0x1000;

// The entry block leaves two live x87 values and ends with TEST/JNZ. The taken
// successor has that block as its only predecessor, so it reads both values
// from the carried stack, combines them and swaps them before the exit under test.
const head = [
    0xdd, 0x06,
    0xdc, 0x46, 0x08,
    0xdd, 0x46, 0x10,
    0x85, 0xf6,
    0x75, 0x01,
    0xc3,
    0xd8, 0xc9,
    0xd9, 0xc9,
];
const edgeEnd = pc + head.length;
const loop = pc + 4;
/** A short loop looks at the deadline every 64 rounds. */
const ROUNDS = 200;

const programs = {
    exit: [...head, 0xff, 0xe0],
    fault: [...head, 0xdc, 0x03, 0xc3],
    // fldz; fldz; loop: fstp st(0); fstp st(0); ..; fst qword [edi]; dec ecx; jnz loop
    preempt: [0xd9, 0xee, 0xd9, 0xee, 0xdd, 0xd8, 0xdd, 0xd8, ...head, 0xdd, 0x17, 0x49, 0x75, 0x100 - (head.length + 9), 0xc3],
};

// The tail is reached through the dispatcher and reloads both values from the CPU struct.
const tailCode = [0xdd, 0x1f, 0xdd, 0x5f, 0x08, 0xc3];

interface X87State {
    top: number;
    cw: number;
    sw: number;
    tag: number;
    i64Valid: number;
    st: bigint[];
}

const bits = (value: number) => new BigUint64Array(new Float64Array([value]).buffer)[0];

function snapshot(machine: BottleShipMachine, cpu: number): X87State {
    const A = machine.abi.cpu;
    const view = new DataView(machine.memory.buffer);
    return {
        top: view.getUint8(cpu + A.FPU_TOP) & 7,
        cw: view.getUint16(cpu + A.FPU_CW, true),
        sw: view.getUint16(cpu + A.FPU_SW, true),
        tag: view.getUint8(cpu + A.FPU_TAG),
        i64Valid: view.getUint8(cpu + A.FPU_I64_VALID),
        st: Array.from({ length: 8 }, (_, i) => view.getBigUint64(cpu + A.FPU_ST + i * 8, true)),
    };
}

function expected(cw: number, first: number, product: number): X87State {
    const st = Array<bigint>(8).fill(0n);
    st[6] = bits(first);
    st[7] = bits(product);
    return { top: 6, cw, sw: 0, tag: 0xc0, i64Valid: 0, st };
}

async function fixture(target: WwtTarget, cw: number, program: number[]) {
    const dir = process.env.WWT_PROVIDER_DIR;
    const path = dir ? `${dir}/wwt_abi11.wasm` : new URL("../../public/wwt-provider/wwt_abi11.wasm", import.meta.url);
    const machine = new BottleShipMachine(await WwtCompiler.fromBytes(await Bun.file(path).arrayBuffer(), target), ramSize);
    await machine.init();
    const cpu = machine.newCpu();
    const A = machine.abi.cpu;
    const memory = new Uint8Array(machine.memory.buffer);
    const view = new DataView(machine.memory.buffer);
    memory.set(program, pc);
    memory.set(tailCode, tail);
    view.setFloat64(src, 16777216, true);
    view.setFloat64(src + 8, 1, true);
    view.setFloat64(src + 16, 3, true);
    view.setUint16(cpu + A.FPU_CW, cw, true);
    view.setUint32(cpu + A.PREEMPT_AT, 0x70000000, true);
    view.setUint32(cpu + A.GPR, tail, true);
    view.setUint32(cpu + A.GPR + 4, 2, true);
    view.setUint32(cpu + A.GPR + 12, unmapped, true);
    view.setUint32(cpu + A.GPR + 16, stack, true);
    view.setUint32(cpu + A.GPR + 24, src, true);
    view.setUint32(cpu + A.GPR + 28, dst, true);
    view.setUint32(stack, machine.stopAddress, true);
    return { machine, cpu, view };
}

// 53-bit precision keeps 2^24 + 1; 24-bit precision rounds the sum to 2^24 before the edge.
const precisions = [
    { name: "PC=53", cw: 0x027f, first: 16777217, product: 50331651 },
    { name: "PC=24", cw: 0x007f, first: 16777216, product: 50331648 },
];

for (const target of ["fast", "protected"] as const) {
    for (const { name, cw, first, product } of precisions) {
        test(`${target} ${name}: canonical x87 state at a dispatcher exit after a carried edge`, async () => {
            const { machine, cpu, view } = await fixture(target, cw, programs.exit);
            let atExit: X87State | undefined;
            const onMiss = machine.onMiss;
            machine.onMiss = (state, address) => {
                if (address === tail) atExit = snapshot(machine, state);
                return onMiss(state, address);
            };
            expect(machine.run(cpu, pc)).toBe(machine.stopAddress);
            expect(atExit).toEqual(expected(cw, first, product));
            expect(view.getBigUint64(dst, true)).toBe(bits(first));
            expect(view.getBigUint64(dst + 8, true)).toBe(bits(product));
            expect(snapshot(machine, cpu).top).toBe(0);
        });

        test(`${target} ${name}: canonical x87 state at a fault after a carried edge`, async () => {
            const { machine, cpu } = await fixture(target, cw, programs.fault);
            let fault: [number, number, X87State] | undefined;
            machine.onFault = (state, _code, eip, address) => {
                fault = [eip, address, snapshot(machine, state)];
                return machine.stopAddress;
            };
            expect(machine.run(cpu, pc)).toBe(machine.stopAddress);
            expect(fault).toEqual([edgeEnd, unmapped, expected(cw, first, product)]);
        });

        test(`${target} ${name}: canonical x87 state at scheduler preemption after a carried edge`, async () => {
            const reference = await fixture(target, cw, programs.preempt);
            reference.view.setUint32(reference.cpu + reference.machine.abi.cpu.GPR + 4, ROUNDS, true);
            expect(reference.machine.run(reference.cpu, pc)).toBe(reference.machine.stopAddress);
            const uninterrupted = snapshot(reference.machine, reference.cpu);

            const { machine, cpu, view } = await fixture(target, cw, programs.preempt);
            const A = machine.abi.cpu;
            view.setUint32(cpu + A.GPR + 4, ROUNDS, true);
            view.setUint32(cpu + A.PREEMPT_AT, 1, true);
            view.setUint32(machine.tickAddr, 100, true);
            let paused: [number, X87State] | undefined;
            machine.onPreempt = (state, eip) => {
                paused = [eip, snapshot(machine, state)];
                return true;
            };
            expect(machine.run(cpu, pc)).toBe(machine.yieldAddress);
            const atYield = expected(cw, first, product);
            expect(paused).toEqual([loop, atYield]);
            expect(view.getUint32(cpu + A.GPR + 4, true)).toBeGreaterThan(0);
            expect(view.getUint32(cpu + A.GPR + 4, true)).toBeLessThan(ROUNDS);
            expect(view.getBigUint64(dst, true)).toBe(bits(first));

            view.setUint32(cpu + A.PREEMPT_AT, 0x70000000, true);
            view.setUint32(machine.tickAddr, 0, true);
            machine.onPreempt = undefined;
            expect(machine.run(cpu, loop)).toBe(machine.stopAddress);
            const resumed = snapshot(machine, cpu);
            expect(resumed).toEqual(uninterrupted);
            expect(resumed).toEqual(atYield);
        });
    }
}
