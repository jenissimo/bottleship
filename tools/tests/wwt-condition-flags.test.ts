import { expect, test } from 'bun:test';
import { BottleShipMachine } from '../../src/worker/wwt/machine';
import { WwtCompiler } from '../../src/worker/wwt/translator';

test('all SETcc conditions consume the flags from a separately translated comparison', async () => {
    const wasm = await Bun.file(new URL('../../public/wwt-provider/wwt_abi11.wasm', import.meta.url)).arrayBuffer();
    const machine = new BottleShipMachine(await WwtCompiler.fromBytes(wasm, "fast"), 4 << 20);
    await machine.init();
    try {
        const cpu = machine.newCpu();
        const ram = new Uint8Array(machine.memory.buffer);
        const words = new Uint32Array(ram.buffer);
        const { GPR, PREEMPT_AT } = machine.abi.cpu;
        const compare = 0x20000, consume = 0x21000;
        ram.set([0x39, 0xd0, 0xc3], compare);
        for (let cc = 0; cc < 16; cc++) ram.set([0x0f, 0x90 + cc, 0xc0, 0xc3], consume + 16 * cc);
        function run(pc: number) {
            words[(cpu + GPR + 16) >>> 2] = 0x54000;
            words[0x54000 >>> 2] = machine.stopAddress;
            words[(cpu + PREEMPT_AT) >>> 2] = 0x70000000;
            expect(machine.run(cpu, pc)).toBe(machine.stopAddress);
        }
        for (const [left, right] of [[0,0],[1,0],[0,1],[0x80000000,1],[0x7fffffff,0xffffffff],[0xaa,0x55]]) {
            const result = (left! - right!) | 0;
            const overflow = ((left! ^ right!) & (left! ^ result)) < 0;
            const carry = left! < right!, zero = result === 0, sign = result < 0;
            const parity = (result & 255).toString(2).split('1').length % 2 === 1;
            const even = [overflow, carry, zero, carry || zero, sign, parity, sign !== overflow, zero || sign !== overflow];
            words[(cpu + GPR) >>> 2] = left!;
            words[(cpu + GPR + 8) >>> 2] = right!;
            run(compare);
            for (let cc = 0; cc < 16; cc++) {
                run(consume + 16 * cc);
                expect(words[(cpu + GPR) >>> 2]! & 255).toBe(Number(even[cc >>> 1]) ^ (cc & 1));
            }
        }
    } finally { machine.dispose(); }
});
