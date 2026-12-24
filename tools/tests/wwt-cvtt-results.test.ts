import { expect, test } from 'bun:test';
import { BottleShipMachine } from '../../src/worker/wwt/machine';
import { WwtCompiler } from '../../src/worker/wwt/translator';

test('CVTT scalar and packed lanes produce the x86 integer-indefinite bit pattern', async () => {
    const wasm = await Bun.file(new URL('../../public/wwt-provider/wwt_abi11.wasm', import.meta.url)).arrayBuffer();
    const machine = new BottleShipMachine(await WwtCompiler.fromBytes(wasm, "fast"), 4 << 20);
    await machine.init();
    try {
        const cpu = machine.newCpu();
        const { GPR, XMM, PREEMPT_AT } = machine.abi.cpu;
        const ram = new Uint8Array(machine.memory.buffer);
        const words = new Uint32Array(ram.buffer);
        const values = [NaN, Infinity, -Infinity, -0, 7.99, -7.99, -2147483648.9, 2147483647.9, 2147483648, -2147483904];
        for (const [index, [prefix, opcode, single, packed]] of [
            [0xf3, 0x2c, true, false], [0xf2, 0x2c, false, false],
            [0xf3, 0x5b, true, true], [0x66, 0xe6, false, true],
        ].entries()) {
            const pc = 0x20000 + index * 4096;
            ram.set([Number(prefix), 0x0f, Number(opcode), 0xc0, 0xc3], pc);
            for (let start = 0; start < values.length; start++) {
                const input = single ? new Float32Array(ram.buffer, cpu + XMM, 4)
                    : new Float64Array(ram.buffer, cpu + XMM, 2);
                input.set(Array.from(input, (_, lane) => values[(start + lane) % values.length]!));
                const expected = Array.from(input, value => Number.isFinite(value) && Math.trunc(value) >= -2147483648
                    && Math.trunc(value) < 2147483648 ? Math.trunc(value) >>> 0 : 0x80000000);
                words[(cpu + GPR + 16) >>> 2] = 0x54000;
                words[0x54000 >>> 2] = machine.stopAddress;
                words[(cpu + PREEMPT_AT) >>> 2] = 0x70000000;
                expect(machine.run(cpu, pc)).toBe(machine.stopAddress);
                if (packed) {
                    if (!single) expected.push(0, 0);
                    expect(Array.from(new Uint32Array(ram.buffer, cpu + XMM, 4))).toEqual(expected);
                } else {
                    expect(words[(cpu + GPR) >>> 2]).toBe(expected[0]);
                }
            }
        }
    } finally { machine.dispose(); }
});

test('packed CVTT converts without the separate truncation step', async () => {
    const wasm = await Bun.file(new URL('../../public/wwt-provider/wwt_abi11.wasm', import.meta.url)).arrayBuffer();
    const provider = await WwtCompiler.fromBytes(wasm, "fast");
    const uses = (code: number[], opcode: number) => {
        const module = provider.translate(Uint8Array.from(code), 0x20000, [], 4 << 20);
        for (let i = 0; i + 1 < module.length; i++) if (module[i] === 0xfd && module[i + 1] === opcode) return true;
        return false;
    };
    expect(uses([0xf3, 0x0f, 0x5b, 0xc0, 0xc3], 0x69)).toBe(false);
    expect(uses([0x66, 0x0f, 0xe6, 0xc0, 0xc3], 0x7a)).toBe(false);
});

test('packed CVTT memory operands preserve their source and clear the high double lanes', async () => {
    const wasm = await Bun.file(new URL('../../public/wwt-provider/wwt_abi11.wasm', import.meta.url)).arrayBuffer();
    const machine = new BottleShipMachine(await WwtCompiler.fromBytes(wasm, "fast"), 4 << 20, 0x40000, 0);
    await machine.init();
    try {
        const cpu = machine.newCpu();
        const { GPR, XMM, PREEMPT_AT } = machine.abi.cpu;
        const memory = new Uint8Array(machine.memory.buffer);
        const view = new DataView(memory.buffer);
        const output = new Uint32Array(memory.buffer, cpu + XMM, 4);
        const source = 0x30000;
        for (const single of [true, false]) {
            const pc = single ? 0x20000 : 0x21000;
            const input = single ? new Float32Array([NaN, -1.75, 2147483520, Infinity])
                : new Float64Array([-2147483647.9, 2147483647.9]);
            const bytes = new Uint8Array(input.buffer);
            memory.set(bytes, source);
            memory.set([single ? 0xf3 : 0x66, 0x0f, single ? 0x5b : 0xe6, 0x05], pc);
            view.setUint32(pc + 4, source, true);
            memory[pc + 8] = 0xc3;
            output.fill(0xdeadbeef);
            view.setUint32(cpu + GPR + 16, 0x54000, true);
            view.setUint32(0x54000, machine.stopAddress, true);
            view.setUint32(cpu + PREEMPT_AT, 0x70000000, true);
            expect(machine.run(cpu, pc)).toBe(machine.stopAddress);
            expect([...output]).toEqual(single ? [0x80000000, 0xffffffff, 0x7fffff80, 0x80000000]
                : [0x80000001, 0x7fffffff, 0, 0]);
            expect(memory.slice(source, source + 16)).toEqual(bytes);
        }
    } finally { machine.dispose(); }
});
