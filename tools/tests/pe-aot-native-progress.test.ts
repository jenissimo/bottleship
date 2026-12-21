import { expect, spyOn, test } from "bun:test";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCpu } from "../../src/worker/wwt/cpu";
import { installWwtHypercall } from "../../src/worker/wwt/hypercall";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import type { PeAotCompileMessage, PeAotCompileRequest } from "../../src/worker/wwt/pe-aot-compiler";
import type { PeAotStatus } from "../../src/worker/wwt/pe-aot-progress";

/** A PE32 whose entry calls a fixed number of tiny functions. */
function peWithCalls(calls: number): Uint8Array<ArrayBuffer> {
    const pe = 0x80;
    const optional = pe + 24;
    const section = optional + 224;
    const raw = 0x200;
    const virtualAddress = 0x1000;
    const length = calls * 6 + 1;
    const padded = Math.ceil(length / 0x200) * 0x200;
    const bytes = new Uint8Array(raw + padded);
    const view = new DataView(bytes.buffer);
    const u16 = (offset: number, value: number) => view.setUint16(offset, value, true);
    const u32 = (offset: number, value: number) => view.setUint32(offset, value, true);
    u16(0, 0x5a4d);
    u32(0x3c, pe);
    u32(pe, 0x4550);
    u16(pe + 4, 0x14c);
    u16(pe + 6, 1);
    u16(pe + 20, 224);
    u16(pe + 22, 0x0102);
    u16(optional, 0x10b);
    u32(optional + 4, padded);
    u32(optional + 16, virtualAddress);
    u32(optional + 20, virtualAddress);
    u32(optional + 28, 0x400000);
    u32(optional + 32, 0x1000);
    u32(optional + 36, 0x200);
    u32(optional + 56, 0x2000);
    u32(optional + 60, raw);
    u16(optional + 68, 3);
    u32(optional + 92, 16);
    bytes.set(new TextEncoder().encode(".text"), section);
    u32(section + 8, length);
    u32(section + 12, virtualAddress);
    u32(section + 16, padded);
    u32(section + 20, raw);
    u32(section + 36, 0x60000020);
    const firstCallee = raw + calls * 5 + 1;
    for (let i = 0; i < calls; i++) {
        const call = raw + i * 5;
        bytes[call] = 0xe8;
        view.setInt32(call + 1, firstCallee + i - (call + 5), true);
    }
    bytes.fill(0xc3, firstCallee - 1, firstCallee + calls);
    return bytes;
}

test("ABI11 PE compiler reports work while preserving the translated Wasm", async () => {
    const bytes = await Bun.file(new URL("../../public/wwt-provider/wwt_abi11.wasm", import.meta.url)).arrayBuffer();
    const module = await WebAssembly.compile(bytes);
    const progress: Array<[number, number, number]> = [];
    const observed = WwtCompiler.fromAbi11Module(module, "test", (...update) => progress.push(update));
    const plain = WwtCompiler.fromAbi11Module(module, "test");
    const file = peWithCalls(140);
    const wasm = observed.translatePe(file, [], 0x8000000, false, false);
    expect(wasm).toEqual(plain.translatePe(file, [], 0x8000000, false, false));
    expect(WebAssembly.validate(wasm)).toBe(true);
    expect(progress).toContainEqual([0, 281, 0]);
    expect(progress).toContainEqual([1, 64, 0]);
    expect(progress).toContainEqual([1, 141, 0]);
    expect(progress).toContainEqual([2, 64, 141]);
    expect(progress).toContainEqual([2, 141, 141]);
    expect(progress).toContainEqual([3, 64, 141]);
    expect(progress.at(-1)).toEqual([3, 141, 141]);
});

test("profile continuations preserve carry, stack and independent entry points", async () => {
    const path = process.env.BOTTLESHIP_TEST_WWT_COUNTERS ??
        new URL("../../public/wwt-provider/wwt_abi11.wasm", import.meta.url);
    const compiler = await WwtCompiler.fromBytes(await Bun.file(path).arrayBuffer(), true);
    const limit = 8 << 20, start = 0x401000, stack = 0x18000;
    const machine = new BottleShipMachine(compiler, limit, 0x40000, 0);
    await machine.init();
    try {
        const pe = peWithCalls(1);
        // STC followed by two INCs must carry through to ADC even across resume PCs.
        const code = Uint8Array.of(0xf9, 0x41, 0x42, 0x83, 0xd0, 0, 0xc3);
        pe.set(code, 0x200);
        const wasm = compiler.translatePe(pe, [start + 1, start + 2, start + 3], limit, false, false);
        expect(machine.loadModuleSync(wasm, "continuations").entries).toBe(4);
        const { GPR, PREEMPT_AT, EVENT_COUNTERS, EVENT_COUNT } = machine.abi.cpu;
        if (process.env.BOTTLESHIP_TEST_WWT_COUNTERS) expect(EVENT_COUNT).toBe(13);
        const view = new DataView(machine.memory.buffer);
        new Uint8Array(view.buffer).set(code, start);
        for (const offset of [0, 1, 2, 3]) {
            const cpu = machine.newCpu();
            view.setUint32(cpu + GPR, 42, true);
            view.setUint32(cpu + GPR + 16, stack, true);
            view.setUint32(stack, machine.stopAddress, true);
            view.setUint32(cpu + PREEMPT_AT, 0x70000000, true);
            expect(machine.run(cpu, start + offset)).toBe(machine.stopAddress);
            expect([0, 4, 8, 16].map(i => view.getUint32(cpu + GPR + i, true)))
                .toEqual([offset === 0 ? 43 : 42, Number(offset <= 1), Number(offset <= 2), stack + 4]);
            if (EVENT_COUNT) {
                const counters = new Uint32Array(view.buffer, cpu + EVENT_COUNTERS, EVENT_COUNT);
                const exits = offset === 0 ? 0 : 3 - offset;
                expect([counters[0], counters[5], counters[7]]).toEqual([1 + exits, exits, 1]);
            }
            machine.freeCpu(cpu);
        }
    } finally {
        machine.dispose();
    }
});

test("ranked PE calls preserve guest state and the return-address fallback", async () => {
    const bytes = await Bun.file(new URL("../../public/wwt-provider/wwt_abi11.wasm", import.meta.url)).arrayBuffer();
    const module = await WebAssembly.compile(bytes);
    const compiler = WwtCompiler.fromAbi11Module(module, "test");
    const limit = 8 << 20, start = 0x401000, helper = start + 0x20;
    const stack = 0x18000, counter = 0x19000;
    const file = peWithCalls(60);
    const code = file.subarray(0x200);
    code.fill(0xcc);
    // Three sites share a body with enough observable stores to exceed the small-function budget.
    code[0] = 0xf9;
    for (const at of [1, 6, 11]) code.set([0xe8, 0x20 - at - 5, 0, 0, 0], at);
    code.set([0x83, 0xd0, 0, 0xc3], 16); // adc eax, 0; ret
    for (let i = 0; i < 80; i++) code.set([0xff, 0x02], 0x20 + 2 * i); // inc dword [edx]
    // If ECX is set, replace the return PC with the address of the final ADC.
    code.set([0xe3, 7, 0xc7, 4, 0x24, 0x10, 0x10, 0x40, 0, 0xc3], 0x20 + 160);
    const hints = new Uint8Array(new Uint32Array([start, helper]).buffer);
    const base = compiler.translatePe(file, [], limit, false, false);
    const optimized = compiler.translatePe(file, [], limit, false, false, "ignore", hints);
    expect(optimized.length).not.toBe(base.length);
    const stale = new Uint8Array(new Uint32Array([start + 1, helper]).buffer);
    expect(compiler.translatePe(file, [], limit, false, false, "ignore", stale)).toEqual(base);
    expect(compiler.translatePe(file, [], limit, false, false)).toEqual(base);
    const progress: number[] = [];
    const reporting = WwtCompiler.fromAbi11Module(module, "test", phase => progress.push(phase));
    expect(reporting.translatePe(file, [], limit, false, false, "ignore", hints)).toEqual(optimized);
    expect(progress.at(-1)).toBe(3);
    for (const wasm of [base, optimized]) {
        const machine = new BottleShipMachine(compiler, limit, 0x40000, 0);
        await machine.init();
        try {
            machine.loadModuleSync(wasm, "callers");
            const { GPR, PREEMPT_AT } = machine.abi.cpu;
            for (const redirect of [0, 1]) {
                const cpu = machine.newCpu();
                const view = new DataView(machine.memory.buffer);
                new Uint8Array(view.buffer).set(code, start);
                view.setUint32(cpu + GPR, 42, true);
                view.setUint32(cpu + GPR + 4, redirect, true);
                view.setUint32(cpu + GPR + 8, counter, true);
                view.setUint32(cpu + GPR + 16, stack, true);
                view.setUint32(counter, 0, true);
                view.setUint32(stack, machine.stopAddress, true);
                view.setUint32(cpu + PREEMPT_AT, 0x70000000, true);
                expect(machine.run(cpu, start)).toBe(machine.stopAddress);
                expect(view.getUint32(counter, true)).toBe(redirect ? 80 : 240);
                expect(view.getUint32(cpu + GPR, true)).toBe(43);
                expect(view.getUint32(cpu + GPR + 16, true)).toBe(stack + 4);
                machine.freeCpu(cpu);
            }
        } finally {
            machine.dispose();
        }
    }
});

function lateGrowCompilerModule(): Uint8Array<ArrayBuffer> {
    const str = (s: string) => {
        const b = Array.from(new TextEncoder().encode(s));
        return [b.length, ...b];
    };
    const sec = (id: number, body: number[]) => [id, ...leb(body.length), ...body];
    const leb = (n: number) => {
        const out: number[] = [];
        do {
            let b = n & 0x7f;
            n >>>= 7;
            if (n) b |= 0x80;
            out.push(b);
        } while (n);
        return out;
    };
    const abiJson = Array.from(new TextEncoder().encode('{"version":11,"fault":{}}'));
    const types = [
        5,
        0x60, 3, 0x7f, 0x7f, 0x7f, 0,
        0x60, 0, 1, 0x7f,
        0x60, 1, 0x7f, 1, 0x7f,
        0x60, 2, 0x7f, 0x7f, 0,
        0x60, 6, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f,
    ];
    const imports = [1, ...str("bottleship"), ...str("pe_progress"), 0x00, 0];
    const funcs = [6, 1, 2, 3, 1, 4, 4];
    const memory = [1, 0x01, 2, 16];
    const globals = [1, 0x7f, 0x01, 0x41, ...leb(256), 0x0b];
    const exports = [
        7,
        ...str("memory"), 0x02, 0,
        ...str("wwt_abi"), 0x00, 1,
        ...str("wwt_alloc"), 0x00, 2,
        ...str("wwt_free"), 0x00, 3,
        ...str("wwt_kernel"), 0x00, 4,
        ...str("wwt_translate_pe"), 0x00, 5,
        ...str("wwt_translate_pe_with_progress"), 0x00, 6,
    ];
    const fn = (body: number[]) => [...leb(body.length + 2), 0, ...body, 0x0b];
    const code = [
        6,
        ...fn([0x41, 0]),
        ...fn([0x23, 0, 0x20, 0, 0x23, 0, 0x6a, 0x24, 0]),
        ...fn([]),
        ...fn([0x41, 0]),
        ...fn([0x41, 0]),
        ...fn([
            0x41, 0, 0x41, 1, 0x41, 1, 0x10, 0,
            0x41, 3, 0x40, 0x00, 0x1a,
            0x41, 0x80, 0x01, 0x41, 0x80, 0x80, 0x80, 0x80, 0x01, 0x36, 0x02, 0x00,
            0x41, 0x80, 0x01,
        ]),
    ];
    const data = [1, 0, 0x41, 0, 0x0b, ...leb(4 + abiJson.length), abiJson.length, 0, 0, 0, ...abiJson];
    return new Uint8Array([
        0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
        ...sec(1, types),
        ...sec(2, imports),
        ...sec(3, funcs),
        ...sec(5, memory),
        ...sec(6, globals),
        ...sec(7, exports),
        ...sec(10, code),
        ...sec(11, data),
    ]);
}

test("falls back to demand translation when the PE AOT worker crosses the heap limit after the last progress callback", async () => {
    const abi11Bytes = await Bun.file(new URL("../../public/wwt-provider/wwt_abi11.wasm", import.meta.url)).arrayBuffer();
    const machine = new BottleShipMachine(await WwtCompiler.fromBytes(abi11Bytes, true), 4 << 20, 0x40000, 0);
    await machine.init();
    const cpuStateBase = machine.nativeAlloc(4096, 4096);
    const asset = (file: string) => Bun.file(new URL("../../public/" + file, import.meta.url)).arrayBuffer();
    const hypercall = await installWwtHypercall(machine, 4 << 20, cpuStateBase, {
        hypercall: await asset("wwt-hypercall.wasm"),
        d3d9Arena: await asset("wwt-d3d9-arena.wasm"),
    });
    const core = new WwtCpu(machine, 4 << 20, hypercall, cpuStateBase);
    const lateGrowModule = await WebAssembly.compile(lateGrowCompilerModule());
    const originalFromAbi11 = WwtCompiler.fromAbi11Module.bind(WwtCompiler);
    const fromAbi11Spy = spyOn(WwtCompiler, "fromAbi11Module").mockImplementation(
        (_mod, cacheId, peProgress) => originalFromAbi11(lateGrowModule, cacheId, peProgress, 256 << 10),
    );
    const originalWorker = globalThis.Worker;
    const originalOnMessage = (self as unknown as { onmessage: unknown }).onmessage;
    const originalPostMessage = (self as unknown as { postMessage: unknown }).postMessage;
    const workerMessages: PeAotCompileMessage[] = [];
    await import("../../src/worker/wwt/pe-aot-compiler.worker");
    const workerOnMessage = (self as unknown as { onmessage: ((event: MessageEvent<PeAotCompileRequest>) => void) | null }).onmessage!;
    class InlineWorker {
        onmessage: ((event: MessageEvent<PeAotCompileMessage>) => void) | null = null;
        postMessage(request: PeAotCompileRequest): void {
            (self as unknown as { postMessage: (msg: PeAotCompileMessage) => void }).postMessage = msg => {
                workerMessages.push(msg);
                this.onmessage?.({ data: msg } as MessageEvent<PeAotCompileMessage>);
            };
            queueMicrotask(() => workerOnMessage({ data: request } as MessageEvent<PeAotCompileRequest>));
        }
        terminate(): void {}
    }
    globalThis.Worker = InlineWorker as unknown as typeof Worker;
    const statuses: PeAotStatus[] = [];
    core.beginPeAot = () => status => statuses.push(status);
    try {
        const base = 0x100000;
        const entry = base + 0x1000;
        const pe = peWithCalls(1);
        core.mem8.set(pe, base);
        core.mem8.set([0xb8, 42, 0, 0, 0, 0xf4], entry);
        core.setCodePermissionReader(() => false);
        core.registerCodeRange(base, base + 0x2000, false);
        await core.registerPeImage("late-grow.exe", base, 0x2000, pe);

        expect(workerMessages.some(msg => msg.type === "error" && msg.error.includes("PE translation exceeded"))).toBe(true);
        expect(statuses.at(-1)).toEqual({ phase: "fallback", reason: "error" });
        expect(machine.translationStats.compiled).toBe(0);

        core.instruction_pointer[0] = entry;
        core.cycle();
        expect(core.reg32[0]).toBe(42);
        expect(machine.translationStats.compiled).toBe(1);
    } finally {
        globalThis.Worker = originalWorker;
        (self as unknown as { onmessage: unknown }).onmessage = originalOnMessage;
        (self as unknown as { postMessage: unknown }).postMessage = originalPostMessage;
        fromAbi11Spy.mockRestore();
        machine.dispose();
    }
});
