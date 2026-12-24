import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { expect, test } from "bun:test";
import { readCallSamples } from "../../src/worker/wwt/call-samples";

const layout = { CALL_SAMPLES: 16, CALL_SAMPLE_PERIOD: 4, CALL_SAMPLE_CAPACITY: 4,
    EVENT_COUNTERS: 0, EVENT_COUNT: 4, SIZE: 80 };

test("WWT indirect call samples are chronological and report overwritten records", () => {
    const words = new Int32Array(24);
    const read = (calls?: number) => readCallSamples(layout, words, 16, 1,
        calls === undefined ? undefined : { generation: 1, calls })!;
    words[7] = 23;
    for (let i = 2; i <= 5; ++i) words.set([i, -i, 0xff00, 0], 8 + (i % 4) * 4);
    expect(read().cursor.calls).toBe(23);
    expect(read().samples.length).toBe(0);
    expect(read(20).samples.length).toBe(0);
    const result = read(2);
    expect(result.dropped).toBe(1);
    expect(Array.from(result.samples.filter((_, i) => i % 4 === 0))).toEqual([2, 3, 4, 5]);
    expect(read(15).samples).toEqual(new Uint32Array([4, -4, 0xff00, 0, 5, -5, 0xff00, 0]));
    words.fill(0);
    expect(result.samples[0]).toBe(2);
});

test("WWT samples handle counter rollover and reject stale cursors or invalid bounds", () => {
    const words = new Int32Array(20);
    words[3] = 1;
    words[4] = 42;
    const cursor = { generation: 0, calls: 0xffffffff };
    expect(readCallSamples(layout, words, 0, 0, cursor)?.samples).toEqual(new Uint32Array([42, 0, 0, 0]));
    expect(() => readCallSamples(layout, words, 0, 1, cursor)).toThrow("stale");
    expect(() => readCallSamples(layout, words, 4, 0)).toThrow("layout");
    expect(readCallSamples({}, words, 0, 0)).toBeNull();
});

test("WWT samples the executed indirect edge at the interval boundary", async () => {
    const path = process.env.BOTTLESHIP_TEST_WWT_SAMPLES ??
        new URL("../../public/wwt-provider/wwt_abi11.wasm", import.meta.url);
    const compiler = await WwtCompiler.fromBytes(await Bun.file(path).arrayBuffer(), "fast");
    const machine = new BottleShipMachine(compiler, 8 << 20, 0x40000, 0);
    await machine.init();
    try {
        const pc = 0x20000, stack = 0x54000, target = pc + 0x40;
        const cpu = machine.newCpu(), abi = machine.abi.cpu;
        const words = new Int32Array(machine.memory.buffer);
        const memory = new Uint8Array(machine.memory.buffer);
        // call eax / dec ecx / jnz start / ret
        memory.set([0xff, 0xd0, 0x49, 0x75, 0xfb, 0xc3], pc);
        memory[target] = 0xc3;
        const start = readCallSamples(abi, words, cpu, 0);
        if (process.env.BOTTLESHIP_TEST_WWT_SAMPLES) expect(start?.period).toBe(1024);
        else expect(start).toBeNull();
        const regs = (cpu + abi.GPR) >>> 2;
        words[regs] = target;
        words[regs + 1] = 1024;
        words[regs + 4] = stack;
        words[stack >>> 2] = machine.stopAddress;
        words[(cpu + abi.PREEMPT_AT) >>> 2] = 0x70000000;
        expect(machine.run(cpu, pc)).toBe(machine.stopAddress);
        expect(words[regs + 1]).toBe(0);
        expect(words[regs + 4]).toBe(stack + 4);
        if (start) {
            const result = readCallSamples(abi, words, cpu, 0, start.cursor)!;
            expect(result.cursor.calls).toBe(1024);
            expect(result.dropped).toBe(0);
            expect(result.samples.length).toBe(4);
            expect(result.samples[0]).toBe(pc + 2);
            expect(result.samples[1]).toBe(target);
            expect(result.samples[2] & 16).toBe(16);
            expect(result.samples[3]).toBe(pc);
        }
    } finally {
        machine.dispose();
    }
});
