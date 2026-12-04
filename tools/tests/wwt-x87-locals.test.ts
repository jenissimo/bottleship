import { expect, test } from "bun:test";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCompiler } from "../../src/worker/wwt/translator";

const cases = [
    {
        name: "preserves the live value on a taken integer branch",
        code: [0xd9, 0x68, 2, 0xdd, 0x06, 0x85, 0xf6, 0x75, 0x02, 0xd9, 0xe8, 0xdc, 0x46, 8, 0xdd, 0x1f, 0xc3],
        result: [16777217],
    },
    {
        name: "observes the replacement x87 value at a control-flow join",
        code: [0xdd, 0x06, 0x85, 0xf6, 0x74, 0x02, 0xd9, 0xe8, 0xdc, 0x46, 8, 0xdd, 0x1f, 0xc3],
        result: [2],
    },
    {
        name: "forwards values through FXCH and stack pops",
        code: [0xdd, 0x06, 0xdd, 0x46, 8, 0xd9, 0xc9, 0xde, 0xe9, 0xdd, 0x1f, 0xc3],
        result: [-16777215],
    },
    {
        name: "reloads the right values after an explicit TOP change",
        code: [0xdd, 0x06, 0xdd, 0x46, 8, 0xd9, 0xf7, 0xdd, 0x17, 0xd9, 0xf6,
            0xdd, 0x5f, 8, 0xdd, 0x5f, 16, 0xc3],
        result: [16777216, 1, 16777216],
    },
    {
        name: "observes a control word change in the same basic block",
        code: [0xd9, 0x28, 0xdd, 0x06, 0xdc, 0x46, 8, 0xdd, 0x1f,
            0xd9, 0x68, 2, 0xdd, 0x06, 0xdc, 0x46, 8, 0xdd, 0x5f, 8, 0xc3],
        result: [16777216, 16777217],
    },
    {
        // FNSAVE reads every register, then empties the stack and sets TOP to 0.
        // ST(1) after the next push is the untouched physical register 0.
        name: "drops forwarded values after FNSAVE reinitializes the stack",
        code: [0xdd, 0x06, 0xdd, 0x46, 8, 0xdd, 0x30, 0xd9, 0xe8, 0xd9, 0xc1,
            0xdd, 0x1f, 0xdd, 0x5f, 8, 0xc3],
        result: [0, 1],
    },
    {
        name: "restores the saved stack with FRSTOR in the same basic block",
        code: [0xdd, 0x06, 0xdd, 0x46, 8, 0xdd, 0x30, 0xdd, 0x20, 0xde, 0xe9, 0xdd, 0x1f, 0xc3],
        result: [16777215],
    },
];

for (const [file, flat] of [["wwt_abi11.wasm", true], ["wwt_wasm.wasm", false]] as const) {
    for (const { name, code, result } of cases) {
        test(`${file}: ${name}`, async () => {
            const dir = process.env.WWT_PROVIDER_DIR;
            const path = dir ? `${dir}/${file}` : new URL(`../../public/wwt-provider/${file}`, import.meta.url);
            const provider = await WwtCompiler.fromBytes(await Bun.file(path).arrayBuffer(), flat);
            const machine = new BottleShipMachine(provider, 4 << 20);
            await machine.init();
            const state = machine.newCpu();
            const { GPR, PREEMPT_AT } = machine.abi.cpu;
            const memory = new Uint8Array(machine.memory.buffer);
            const view = new DataView(memory.buffer);
            const pc = 0x20000;
            const src = 0x30000;
            const dst = 0x31000;
            const control = 0x32000;
            const stack = 0x54000;
            memory.set(code, pc);
            view.setFloat64(src, 16777216, true);
            view.setFloat64(src + 8, 1, true);
            view.setUint16(control, 0x007f, true);
            view.setUint16(control + 2, 0x027f, true);
            view.setUint32(state + PREEMPT_AT, 0x70000000, true);
            view.setUint32(state + GPR, control, true);
            view.setUint32(state + GPR + 16, stack, true);
            view.setUint32(state + GPR + 24, src, true);
            view.setUint32(state + GPR + 28, dst, true);
            view.setUint32(stack, machine.stopAddress, true);
            expect(machine.run(state, pc)).toBe(machine.stopAddress);
            for (const [i, value] of result.entries()) {
                expect(view.getBigUint64(dst + i * 8, true)).toBe(new BigUint64Array(new Float64Array([value]).buffer)[0]);
            }
        });
    }
}