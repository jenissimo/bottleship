/**
 * A thread whose time slice ends at a loop's back edge comes back in another translation, which starts
 * at the loop. It must find the flags there that the first one left, also where the compiler knew
 * enough of them not to read them all.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCompiler } from "../../src/worker/wwt/translator";

const RAM = 4 << 20, CODE = 0x20000, DATA = 0x30000, STACK = 0x54000;
/** CF, PF, AF, ZF, SF and OF. */
const ARITHMETIC_FLAGS = 0x8d5;
const NEVER = 0x70000000;
/** Words at DATA that a program may write. */
const WORDS = 0x200;

/**
 * Each ends by setting the flags: what it returns with keeps none of the loop's alive. The loops run 512
 * rounds, because a short one looks at its deadline only every 64.
 */
const programs: Record<string, { code: number[]; expected: number }> = {
    // xor ecx, ecx; cmp ecx, 200h; again: jae out; mov byte [esi+ecx], 0; inc ecx; cmp ecx, 200h; jl again;
    // out: mov eax, ecx; test eax, eax; ret
    "a condition on operands compared before the loop": {
        code: [0x31, 0xc9, 0x81, 0xf9, 0, 2, 0, 0, 0x73, 0x0d, 0xc6, 0x04, 0x0e, 0, 0x41, 0x81, 0xf9, 0, 2, 0, 0, 0x7c, 0xf1,
            0x89, 0xc8, 0x85, 0xc0, 0xc3],
        expected: 0x200,
    },
    // xor eax, eax; mov ecx, 200h; test ecx, ecx; again: adc eax, 1; dec ecx; test ecx, ecx; jne again; test eax, eax; ret
    "a carry that is always clear": {
        code: [0x31, 0xc0, 0xb9, 0, 2, 0, 0, 0x85, 0xc9, 0x83, 0xd0, 1, 0x49, 0x85, 0xc9, 0x75, 0xf8, 0x85, 0xc0, 0xc3],
        expected: 0x200,
    },
    // xor ecx, ecx; mov edx, 200h; or eax, -1; stc; again: adc [esi+ecx*4], eax; inc ecx; dec edx; jne again;
    // setc al; movzx eax, al; test eax, eax; ret
    "a carry that inc and dec keep": {
        code: [0x31, 0xc9, 0xba, 0, 2, 0, 0, 0x83, 0xc8, 0xff, 0xf9, 0x11, 0x04, 0x8e, 0x41, 0x4a, 0x75, 0xf9,
            0x0f, 0x92, 0xc0, 0x0f, 0xb6, 0xc0, 0x85, 0xc0, 0xc3],
        expected: 1,
    },
    // xor ecx, ecx; test esi, esi; je second; first: adc ecx, 0; cmp ecx, 600h; second: adc ecx, 1;
    // cmp ecx, 600h; jb first; mov eax, ecx; test eax, eax; ret
    "a loop with two entries": {
        code: [0x31, 0xc9, 0x85, 0xf6, 0x74, 0x09, 0x83, 0xd1, 0, 0x81, 0xf9, 0, 6, 0, 0, 0x83, 0xd1, 1, 0x81, 0xf9, 0, 6, 0, 0,
            0x72, 0xec, 0x89, 0xc8, 0x85, 0xc0, 0xc3],
        expected: 0x601,
    },
};

let machine: BottleShipMachine;
beforeAll(async () => {
    const wasm = await Bun.file(new URL("../../public/wwt-provider/wwt_abi11.wasm", import.meta.url)).arrayBuffer();
    machine = new BottleShipMachine(await WwtCompiler.fromBytes(wasm, "fast"), RAM);
    await machine.init();
    // As in a DLL. Code on a page that may change writes the flags back for other reasons.
    machine.canWriteCode = () => false;
});
afterAll(() => machine.dispose());

/** The result, the memory written and how often the thread was stopped. */
function run(entry: number, preempted: boolean, staleFlags: number) {
    const cpu = machine.newCpu(), words = new Uint32Array(machine.memory.buffer);
    const { GPR, PREEMPT_AT, FK, FR } = machine.abi.cpu;
    const setFlags = (flags: number) => {
        words[(cpu + FK) >>> 2] = 0;
        words[(cpu + FR) >>> 2] = flags & ARITHMETIC_FLAGS;
    };
    words.fill(0x01010101, DATA >>> 2, (DATA >>> 2) + WORDS);
    words.fill(0, (cpu + GPR) >>> 2, ((cpu + GPR) >>> 2) + 8);
    words[(cpu + GPR + 16) >>> 2] = STACK;
    words[(cpu + GPR + 24) >>> 2] = DATA;
    words[STACK >>> 2] = machine.stopAddress;
    words[(cpu + PREEMPT_AT) >>> 2] = preempted ? 0 : NEVER;
    setFlags(staleFlags);
    let stops = 0, resume = entry;
    machine.onPreempt = (_cpu, eip) => { resume = eip; return true; };
    // The host takes the flags as one value and gives them back that way.
    while (machine.run(cpu, resume) !== machine.stopAddress && stops++ < 1000) setFlags(machine.eflags(cpu));
    const result = { eax: words[(cpu + GPR) >>> 2]!, memory: [...words.subarray(DATA >>> 2, (DATA >>> 2) + WORDS)] };
    machine.freeCpu(cpu);
    return { result, stops };
}

for (const [i, [name, { code, expected }]] of Object.entries(programs).entries()) {
    test(`a preempted thread keeps ${name}`, () => {
        const entry = CODE + i * 0x1000;
        new Uint8Array(machine.memory.buffer).set(code, entry);
        const whole = run(entry, false, 0);
        expect(whole.stops).toBe(0);
        expect(whole.result.eax).toBe(expected);
        for (const stale of [0, ARITHMETIC_FLAGS]) {
            const parts = run(entry, true, stale);
            expect(parts.stops).toBeGreaterThan(5);
            expect(parts.result).toEqual(whole.result);
        }
    });
}
