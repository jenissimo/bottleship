/** Bytes that are no instruction raise #UD in the guest, also where execution enters at them. */
import { describe, expect, test } from "bun:test";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCompiler, type WwtTarget } from "../../src/worker/wwt/translator";

const provider = new URL("../../public/wwt-provider/wwt_abi11.wasm", import.meta.url);
const PC = 0x20000, FAR = 0x40000, STACK = 0x54000;
const INVALID = [0xff, 0xff];

async function rig(target: WwtTarget) {
    const machine = new BottleShipMachine(await WwtCompiler.fromBytes(await Bun.file(provider).arrayBuffer(), target), 4 << 20);
    await machine.init();
    const cpu = machine.newCpu(), A = machine.abi.cpu;
    const bytes = new Uint8Array(machine.memory.buffer), words = new Uint32Array(machine.memory.buffer);
    const faults: number[][] = [];
    machine.onFault = (_cpu, code, eip) => { faults.push([code, eip, words[(cpu + A.GPR) >>> 2]!]); return machine.stopAddress; };
    const run = (address: number) => {
        words[(cpu + A.PREEMPT_AT) >>> 2] = 0x70000000;
        words[(cpu + A.GPR + 16) >>> 2] = STACK;
        words[STACK >>> 2] = machine.stopAddress;
        expect(machine.run(cpu, address)).toBe(machine.stopAddress);
        return words[(cpu + A.GPR) >>> 2];
    };
    return { machine, bytes, faults, run, illegal: machine.abi.fault.ILLEGAL_INSTRUCTION };
}

describe.each(["fast", "protected", "protected-flat"] as const)("%s", target => {
    test("at the first instruction, after another one and at the end of a jump", async () => {
        const { bytes, faults, run, illegal } = await rig(target);
        bytes.set(INVALID, PC);
        run(PC);
        // mov eax, 5; (invalid)
        bytes.set([0xb8, 5, 0, 0, 0, ...INVALID], PC + 0x1000);
        run(PC + 0x1000);
        // mov eax, 6; mov ecx, FAR; jmp ecx
        bytes.set([0xb8, 6, 0, 0, 0, 0xb9, FAR & 0xff, FAR >>> 8 & 0xff, FAR >>> 16, 0, 0xff, 0xe1], PC + 0x2000);
        bytes.set(INVALID, FAR);
        run(PC + 0x2000);
        expect(faults).toEqual([[illegal, PC, 0], [illegal, PC + 0x1005, 5], [illegal, FAR, 6]]);
    });

    test("code written there later runs", async () => {
        const { machine, bytes, faults, run } = await rig(target);
        bytes.set(INVALID, PC);
        run(PC);
        bytes.set([0xb8, 42, 0, 0, 0, 0xc3], PC);
        machine.invalidateTranslationPages(PC >>> 12, (PC >>> 12) + 1);
        expect(run(PC)).toBe(42);
        expect(faults).toHaveLength(1);
    });
});
