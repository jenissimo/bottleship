import { expect, test } from "bun:test";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCompiler } from "../../src/worker/wwt/translator";

const LIMIT = 4 << 20;
const PAGE = 0x1000;
const START = 0x20000;
const STACK = 0x18000;

const artifact = process.env.BS_WWT_TEST_COMPILER ??
    new URL("../../public/wwt-provider/wwt_abi11.wasm", import.meta.url);

async function execute(code: Uint8Array, entry = START, expectedTranslations?: number, cold = false) {
    const compiler = await WwtCompiler.fromBytes(await Bun.file(artifact).arrayBuffer(), true);
    const machine = new BottleShipMachine(compiler, LIMIT, 0x40000, 0);
    await machine.init();
    try {
        const cpu = machine.newCpu();
        const bytes = new Uint8Array(machine.memory.buffer);
        const view = new DataView(bytes.buffer);
        const { GPR, PREEMPT_AT } = machine.abi.cpu;
        bytes.set(code, entry);
        const nearby = START + 2 * PAGE;
        bytes.set(Uint8Array.of(0xb8, 42, 0, 0, 0, 0xc3), nearby);
        const warm = START + PAGE + 0x800;
        bytes[warm] = 0xc3;
        machine.codeEnd = address => {
            if (address === nearby) return nearby + 6;
            if (address === warm) return warm + 1;
            if (cold && address < START + PAGE) return START + 13;
            return entry + code.length;
        };
        machine.canWriteCode = page => cold ? page === START + PAGE : page >= START && page <= START + PAGE;
        view.setUint32(STACK, machine.stopAddress, true);
        view.setUint32(cpu + PREEMPT_AT, 1000, true);
        const faults: { code: number; pc: number }[] = [];
        machine.onFault = (_cpu, code, pc) => {
            faults.push({ code, pc });
            return machine.stopAddress;
        };
        if (!cold) {
            view.setUint32(cpu + GPR + 16, STACK, true);
            expect(machine.run(cpu, warm)).toBe(machine.stopAddress);
        }
        view.setUint32(cpu + GPR + 16, STACK, true);
        expect(machine.run(cpu, nearby)).toBe(machine.stopAddress);
        const nearbySlot = machine.lookup(nearby);
        expect(nearbySlot).toBeGreaterThan(0);
        view.setUint32(cpu + GPR + 16, STACK, true);
        const compiledBefore = machine.translationStats.compiled;
        expect(machine.run(cpu, entry)).toBe(machine.stopAddress);
        if (expectedTranslations !== undefined) {
            expect(machine.translationStats.compiled - compiledBefore).toBe(expectedTranslations);
        }
        if (!cold) expect(machine.lookup(nearby)).toBe(nearbySlot);
        expect(faults).toEqual([]);
        expect(view.getUint32(cpu + GPR + 16, true)).toBe(STACK + 4);
        return view.getUint32(cpu + GPR, true);
    } finally { machine.dispose(); }
}

function dword(code: Uint8Array, offset: number, value: number) {
    new DataView(code.buffer).setUint32(offset, value, true);
}

test("a completed store replaces a later instruction and preserves carry", async () => {
    const code = Uint8Array.of(
        0xf9,                                // stc
        0xc7, 0x05, 0, 0, 0, 0, 5, 0, 0, 0,  // mov dword [mov's immediate],5
        0xb8, 1, 0, 0, 0,                    // mov eax,1 (rewritten to 5)
        0x83, 0xd0, 0,                       // adc eax,0
        0xc3,
    );
    dword(code, 3, START + 12);
    expect(await execute(code)).toBe(6);
});

test("a write crossing a page invalidates a decoded block without its own entry", async () => {
    const entry = START + PAGE - 32;
    const code = new Uint8Array(38).fill(0x90);
    code.set(Uint8Array.of(0xc7, 0x05, 0, 0, 0, 0, 0x90, 0x90, 0xb8, 5, 0xe9, 17, 0, 0, 0));
    dword(code, 2, START + PAGE - 2);
    code.set(Uint8Array.of(0xb8, 1, 0, 0, 0, 0xc3), 32);
    expect(await execute(code, entry)).toBe(5);
});

test("a callee can replace the caller's continuation before returning", async () => {
    const code = new Uint8Array(43).fill(0x90);
    code.set(Uint8Array.of(0xe8, 27, 0, 0, 0, 0xb8, 1, 0, 0, 0, 0xc3));
    code.set(Uint8Array.of(0xc7, 0x05, 0, 0, 0, 0, 5, 0, 0, 0, 0xc3), 32);
    dword(code, 34, START + 6);
    expect(await execute(code)).toBe(5);
});

test("a data store on a code page keeps the live translation", async () => {
    const code = Uint8Array.of(0xc7, 0x05, 0, 0, 0, 0, 0x34, 0x12, 0, 0, 0xb8, 5, 0, 0, 0, 0xc3);
    dword(code, 2, START + 0x180);
    expect(await execute(code, START, 1)).toBe(5);
});

test("an active read-only caller unwinds before entering the first writable code", async () => {
    const code = new Uint8Array(PAGE + 6);
    code.set(Uint8Array.of(0xb9, 41, 0, 0, 0, 0xe8, 0, 0, 0, 0, 0x01, 0xc8, 0xc3));
    dword(code, 6, PAGE - 10);
    code.set(Uint8Array.of(0xb8, 1, 0, 0, 0, 0xc3), PAGE);
    expect(await execute(code, START, undefined, true)).toBe(42);
});
