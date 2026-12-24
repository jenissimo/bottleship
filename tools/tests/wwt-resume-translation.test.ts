import { expect, test } from "bun:test";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCompiler } from "../../src/worker/wwt/translator";

const GUEST_LIMIT = 4 << 20;
const CODE = 0x100000;
const HOST = 0x200000;
const STACK = 0x18000;
const compiler = await WwtCompiler.fromBytes(
    await Bun.file(new URL("../../public/wwt-provider/wwt_abi11.wasm", import.meta.url)).arrayBuffer(), "fast");

/** Runs one function of `calls` call sites. With `unwind`, every call yields the thread, so the
 *  function is entered again at each return address, as after a switch to another thread. */
async function runCalls(calls: number, unwind: boolean) {
    const site = [
        0xe8, 0, 0, 0, 0,                          // call host
        0x40,                                      // inc eax
        ...Array(5).fill([0x81, 0xc1, 1, 0, 0, 0]).flat(), // add ecx,1 (x5)
        0x42,                                      // inc edx
    ];
    const code = new Uint8Array(calls * site.length + 1);
    const codeView = new DataView(code.buffer);
    for (let i = 0; i < calls; i++) {
        const at = i * site.length;
        code.set(site, at);
        codeView.setInt32(at + 1, HOST - (CODE + at + 5), true);
    }
    code[code.length - 1] = 0xc3;

    const machine = new BottleShipMachine(compiler, GUEST_LIMIT, 0x40000, 0);
    await machine.init();
    try {
        const cpu = machine.newCpu();
        const view = new DataView(machine.memory.buffer);
        const bytes = new Uint8Array(machine.memory.buffer);
        const { GPR, PREEMPT_AT } = machine.abi.cpu;
        const reg = (index: number) => view.getUint32(cpu + GPR + index * 4, true);
        bytes.set(code, CODE);
        bytes.set([0x0f, 0x0b], HOST);             // ud2 stands in for the host call
        machine.codeEnd = address => address < HOST ? CODE + code.length : HOST + 2;
        machine.canWriteCode = () => false;
        let resume = CODE;
        machine.onFault = (_cpu, _fault, pc) => {
            expect(pc).toBe(HOST);
            const esp = reg(4);
            resume = view.getUint32(esp, true);
            view.setUint32(cpu + GPR + 16, esp + 4, true);
            return unwind ? machine.yieldAddress : resume;
        };
        view.setUint32(STACK, machine.stopAddress, true);
        view.setUint32(cpu + GPR + 16, STACK, true);
        view.setUint32(cpu + PREEMPT_AT, 0x70000000, true);
        let slices = 0;
        while (machine.run(cpu, resume) !== machine.stopAddress) {
            if (++slices > calls) throw new Error("the function did not finish");
        }
        expect([reg(0), reg(1), reg(2), reg(4)]).toEqual([calls, calls * 5, calls, STACK + 4]);
        return { slices, ...machine.translationStats };
    } finally { machine.dispose(); }
}

test("resuming a function at every call it makes translates code in proportion to its size", async () => {
    const small = await runCalls(150, true);
    const large = await runCalls(300, true);
    expect(small.slices).toBe(150);
    expect(large.slices).toBe(300);
    // Translating the rest of the function at each resume makes this ratio 4.
    expect(large.wasmBytes / small.wasmBytes).toBeLessThan(2.5);
});

test("a function that is not interrupted stays one translation", async () => {
    const { slices, compiled } = await runCalls(300, false);
    expect(slices).toBe(0);
    expect(compiled).toBe(2);                      // the function and the host stub
});
