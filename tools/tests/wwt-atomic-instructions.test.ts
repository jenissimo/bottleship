/**
 * With a second processor the compiler makes atomic operations of the guest's `lock` instructions and
 * of XCHG. On one processor they must do what the plain ones do: result, memory around it and flags.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { WwtCpu } from "../../src/worker/wwt/cpu";
import { installWwtHypercall } from "../../src/worker/wwt/hypercall";

const asset = (path: string) => Bun.file(new URL(`../../public/${path}`, import.meta.url)).arrayBuffer();
const RAM = 32 << 20;
const CODE = 0x200000, DATA = 0x300000, STACK = 0x400000;
/** CF, PF, AF, ZF, SF and OF. */
const ARITHMETIC_FLAGS = 0x8d5;
const LOCK = 0xf0, WORD = 0x66;

/** ModRM and displacement of [DATA + offset]. */
const at = (reg: number, offset = 0) => [0x05 | (reg << 3), offset, 0, DATA >>> 16, 0];
const instructions: Record<string, number[]> = {
    "lock cmpxchg8b": [LOCK, 0x0f, 0xc7, ...at(1)],
    "lock cmpxchg8b, unaligned": [LOCK, 0x0f, 0xc7, ...at(1, 2)],
    "lock cmpxchg ecx": [LOCK, 0x0f, 0xb1, ...at(1)],
    "lock cmpxchg ecx, unaligned": [LOCK, 0x0f, 0xb1, ...at(1, 1)],
    "lock cmpxchg cx": [WORD, LOCK, 0x0f, 0xb1, ...at(1)],
    "lock cmpxchg cl": [LOCK, 0x0f, 0xb0, ...at(1)],
    "xchg ecx": [0x87, ...at(1)],
    "xchg ecx, unaligned": [0x87, ...at(1, 3)],
    "xchg cx": [WORD, 0x87, ...at(1)],
    "xchg cl": [0x86, ...at(1)],
    "lock xadd ecx": [LOCK, 0x0f, 0xc1, ...at(1)],
    "lock xadd eax": [LOCK, 0x0f, 0xc1, ...at(0)],
    "lock xadd cx": [WORD, LOCK, 0x0f, 0xc1, ...at(1)],
    "lock xadd cl": [LOCK, 0x0f, 0xc0, ...at(1)],
    "lock inc": [LOCK, 0xff, ...at(0)],
    "lock dec": [LOCK, 0xff, ...at(1)],
    "lock inc word": [WORD, LOCK, 0xff, ...at(0)],
    "lock inc byte": [LOCK, 0xfe, ...at(0)],
    "lock neg": [LOCK, 0xf7, ...at(3)],
    "lock not": [LOCK, 0xf7, ...at(2)],
    "lock btr imm": [LOCK, 0x0f, 0xba, ...at(6), 5],
    "lock bts imm": [LOCK, 0x0f, 0xba, ...at(5), 9],
    "lock btc imm": [LOCK, 0x0f, 0xba, ...at(7), 31],
    "lock neg word": [WORD, LOCK, 0xf7, ...at(3, 2)],
    "lock neg byte": [LOCK, 0xf6, ...at(3, 3)],
    "lock not byte": [LOCK, 0xf6, ...at(2, 1)],
    "mfence": [0x0f, 0xae, 0xf0],
};
// Unaligned, within eight aligned bytes and across their border.
for (const offset of [1, 2, 3, 5, 6, 7]) {
    const unaligned: Record<string, number[]> = {
        "lock cmpxchg ecx": [LOCK, 0x0f, 0xb1, ...at(1, offset)],
        "lock cmpxchg cx": [WORD, LOCK, 0x0f, 0xb1, ...at(1, offset | 1)],
        "xchg ecx": [0x87, ...at(1, offset)],
        "lock xadd cx": [WORD, LOCK, 0x0f, 0xc1, ...at(1, offset | 1)],
        "lock neg": [LOCK, 0xf7, ...at(3, offset)],
        "lock not": [LOCK, 0xf7, ...at(2, offset)],
        "lock bts imm": [LOCK, 0x0f, 0xba, ...at(5, offset), 31],
        "lock btc imm": [LOCK, 0x0f, 0xba, ...at(7, offset), 0],
    };
    for (const [i, name] of ["add", "or", "adc", "sbb", "and", "sub", "xor"].entries()) {
        unaligned[`lock ${name} ecx`] = [LOCK, i * 8 + 1, ...at(1, offset)];
    }
    for (const [name, code] of Object.entries(unaligned)) instructions[`${name} at +${offset}`] = code;
}
instructions["lock cmpxchg8b at +4"] = [LOCK, 0x0f, 0xc7, ...at(1, 4)];
for (const [i, name] of ["add", "or", "adc", "sbb", "and", "sub", "xor"].entries()) {
    instructions[`lock ${name} ecx`] = [LOCK, i * 8 + 1, ...at(1)];
    instructions[`lock ${name} ecx, unaligned`] = [LOCK, i * 8 + 1, ...at(1, 1)];
    instructions[`lock ${name} cx`] = [WORD, LOCK, i * 8 + 1, ...at(1)];
    instructions[`lock ${name} cl`] = [LOCK, i * 8, ...at(1)];
    instructions[`lock ${name} imm8`] = [LOCK, 0x83, ...at(i), 0xf0];
    instructions[`lock ${name} imm32`] = [LOCK, 0x81, ...at(i), 0x78, 0x56, 0x34, 0x92];
    instructions[`lock ${name} byte, imm8`] = [LOCK, 0x80, ...at(i), 0x91];
}
const VALUES = [0, 1, 0xffffffff, 0x80000000, 0x7fffffff, 0x12345678, 0x92345691];
const pick = (seed: number) => VALUES[seed % VALUES.length];

const machines: BottleShipMachine[] = [], cpus: WwtCpu[] = [];

async function makeCpu(atomics: boolean): Promise<WwtCpu> {
    const machine = new BottleShipMachine(await WwtCompiler.fromBytes(await asset("wwt-provider/wwt_abi11.wasm"), "fast"), RAM);
    await machine.init();
    await machine.wallClock!.init();
    if (atomics) machine.useAtomics();
    machines.push(machine);
    const state = machine.nativeAlloc(4096, 4096);
    const cpu = new WwtCpu(machine, RAM, await installWwtHypercall(machine, RAM, state, {
        hypercall: await asset("wwt-hypercall.wasm"), d3d9Arena: await asset("wwt-d3d9-arena.wasm"),
    }), state);
    cpu.enterProtectedMode({ eip: CODE, esp: STACK, gdtBase: 0, idtBase: 0 });
    // The machine's clock restarts, and until then nothing runs.
    (cpu.mem8 as Uint8Array)[CODE] = 0xf4;
    for (; !cpu.in_hlt[0]; await Bun.sleep(1)) cpu.main_loop();
    return cpu;
}

beforeAll(async () => { cpus.push(await makeCpu(false), await makeCpu(true)); });
afterAll(() => { for (const machine of machines) machine.dispose?.(); });

/** Runs the program at `eip` on one set of operands: popfd, the instruction, pushfd, hlt. */
function run(cpu: WwtCpu, eip: number, seed: number) {
    const mem = cpu.mem8 as Uint8Array, view = new DataView(mem.buffer, mem.byteOffset);
    const low = pick(seed), high = pick(seed * 5 + 2), equal = seed % 3 === 0;
    [low, high, 0xa5a5a5a5].forEach((value, i) => view.setUint32(DATA + i * 4, value, true));
    cpu.reg32.fill(0);
    cpu.reg32.set([equal ? low : pick(seed + 2), pick(seed * 3 + 1), equal ? high : pick(seed + 4), pick(seed + 6), STACK - 4]);
    view.setUint32(STACK - 4, 0x202 | (seed & 1), true);
    cpu.instruction_pointer[0] = eip;
    cpu.in_hlt[0] = 0;
    cpu.main_loop();
    return { halted: cpu.in_hlt[0], registers: [...cpu.reg32], memory: [0, 4, 8].map(i => view.getUint32(DATA + i, true)),
        flags: view.getUint32(STACK - 4, true) & ARITHMETIC_FLAGS };
}

test("atomic instructions do what the plain ones do", () => {
    for (const [i, [name, code]] of Object.entries(instructions).entries()) {
        const eip = CODE + 0x40 + i * 0x40;
        for (const cpu of cpus) (cpu.mem8 as Uint8Array).set([0x9d, ...code, 0x9c, 0xf4], eip);
        for (let seed = 0; seed < 98; seed++) {
            const [plain, atomic] = cpus.map(cpu => run(cpu, eip, seed));
            expect(plain.halted, name).toBe(1);
            expect({ name, seed, ...atomic }).toEqual({ name, seed, ...plain });
        }
    }
});
