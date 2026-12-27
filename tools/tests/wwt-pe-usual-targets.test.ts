import { expect, test } from "bun:test";
import { PeCallRecorder, peUsualTargets } from "../../src/worker/wwt/pe-call-targets";
import { peInlineProfile } from "../../src/worker/wwt/pe-profile";
import { outgrewUsualTargets, peAotCacheKey, readPeAot, writePeAot } from "../../src/worker/wwt/pe-aot-cache";
import { WwtCpu } from "../../src/worker/wwt/cpu";
import { WwtCompiler, type WwtTarget } from "../../src/worker/wwt/translator";
import { findFakeByName, installFakeOpfs } from "./fixtures/fake-opfs";

type Bytes = Uint8Array<ArrayBuffer>;
const BASE = 0x80000000;
const executable = (pc: number) => pc >= BASE + 0x1000 && pc < BASE + 0x3000;
const encode = (pairs: unknown) => peUsualTargets("image", BASE, 0x4000, executable, { images: { image: pairs } });
const words = (bytes: Bytes | undefined) => bytes && [...new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4)];

test("only pairs inside the code of the image reach the compiler, and calls without a usual target", async () => {
    const pairs = [[0x1020, 0x2030], [0x1030, 0], [-1, 0x1000], [0x1010], [0x1010, 0x3010], ["4096", 0x1000], [0x1020, 0x1000 + 0.5], null, [0x2040, 0x1000]];
    expect(words(await encode(pairs))).toEqual([0x80001020, 0x80002030, 0x80001030, 0, 0x80002040, 0x80001000]);
    for (const nothing of [[], undefined, "pairs", [[0, 0]]]) expect(await encode(nothing)).toBeUndefined();
    for (const source of [{}, { images: { other: [[0x1020, 0x2030]] } }]) {
        expect(await peUsualTargets("image", BASE, 0x4000, executable, source)).toBeUndefined();
    }
});

test("a cached translation remembers its pairs, and is renewed once many others were learned", async () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    try {
        installFakeOpfs();
        const key = await peAotCacheKey(Uint8Array.of(1, 2, 3), "test");
        const pairs = (n: number) => encode(Array.from({ length: n }, (_, i) => [0x1000 + i, 0x2000]));
        const wasm = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
        await writePeAot(key, wasm, [BASE]);
        expect(await readPeAot(key)).toEqual({ bytes: wasm, seeds: [BASE] });
        const three = await pairs(3);
        await writePeAot(key, wasm, [BASE], three);
        expect(await readPeAot(key)).toEqual({ bytes: wasm, seeds: [BASE], usualTargets: three });
        const cached = (await readPeAot(key))!.usualTargets;
        for (const [learned, renew] of [[0, false], [2, false], [3, false], [4, false], [5, true]] as const) {
            expect(outgrewUsualTargets(cached, await pairs(learned))).toBe(renew);
        }
        expect(outgrewUsualTargets(undefined, await pairs(1))).toBe(true);
        // The same call, another function.
        expect(outgrewUsualTargets(await encode([[0x1000, 0x2000]]), await encode([[0x1000, 0x2010]]))).toBe(true);
    } finally {
        if (previous) Object.defineProperty(globalThis, "navigator", previous);
        else Reflect.deleteProperty(globalThis, "navigator");
    }
});

test("a compiler gets the pairs next to the entries and the inline hints, or does without", async () => {
    const memory = new WebAssembly.Memory({ initial: 1 });
    const data = new DataView(memory.buffer);
    data.setUint32(4096, 1, true);
    data.setUint8(4100, 42);
    let next = 64;
    const calls: string[] = [];
    const list = (at: number, count: number) => Array.from({ length: count * 2 }, (_, i) => data.getUint32(at + i * 4, true).toString(16)).join();
    const wasm = {
        memory,
        wwt_alloc(n: number) { next += n; return next - n; },
        wwt_free() {},
        wwt_translate_pe() { calls.push("default"); return 4096; },
        wwt_translate_pe_with_inline_profile() { calls.push("inline"); return 4096; },
        wwt_translate_pe_with_call_profile(_file: number, _length: number, seeds: number, n: number, _opt: number, _flags: number,
            edges: number, edgeCount: number, targets: number, targetCount: number, progress: number) {
            const seed = n ? data.getBigUint64(seeds, true).toString(16) : "";
            calls.push(`${seed} [${list(edges, edgeCount)}] [${list(targets, targetCount)}] ${progress}`);
            return 4096;
        },
    };
    const run = (target: WwtTarget, inline?: Bytes, targets?: Bytes) => {
        const compiler: WwtCompiler = Object.assign(Object.create(WwtCompiler.prototype), { wasm, target, peProgress: undefined, heapLimit: 65536 });
        const out = compiler.translatePe(Uint8Array.of(0x4d), [0x81234567], 0x8000000, false, true, "ignore", inline, targets);
        expect(out).toEqual(Uint8Array.of(42));
    };
    const targets = await encode([[0x1020, 0x2030], [0x2040, 0x1000]]);
    const inline = peInlineProfile("image", BASE, 0x4000, executable, { version: 1, images: { image: [[0x1000, 0x2000]] } });
    run("fast", undefined, targets);
    run("fast", inline, targets);
    run("fast", inline);
    run("fast");
    run("protected", inline, targets);
    Reflect.deleteProperty(wasm, "wwt_translate_pe_with_call_profile");
    run("fast", inline, targets);
    run("fast", undefined, targets);
    const pairs = "80001020,80002030,80002040,80001000";
    expect(calls).toEqual([`81234567 [] [${pairs}] 0`, `81234567 [80001000,80002000] [${pairs}] 0`, "inline", "default", "default", "inline", "default"]);
});

test("calls are written now and then and at the end, not whenever the emulator yields", async () => {
    const recorder = new PeCallRecorder(new Int32Array(64), new Set([0]), 0, 8), written: number[] = [];
    let now = 0;
    recorder.flush = async () => { written.push(now); Object.assign(recorder, { nextFlush: 0 }); };
    const cpu: WwtCpu = Object.assign(Object.create(WwtCpu.prototype), { machine: {}, callRecorder: recorder });
    for (; now < 1_000_000; now += 500) {
        recorder.poll(now);
        cpu.flushPeProfile();
    }
    expect(written.map(ms => Math.round(ms / 10_000))).toEqual([3, 9, 21, 45, 69, 93]);
    cpu.dispose();
    expect(written.length).toBe(7);
});

test("the recorder learns where the calls of an image mostly go, from every processor and over several runs", async () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    try {
        const root = installFakeOpfs();
        const OFFSET = 64, SLOTS = 8, cpus = [0, 256];
        const words = new Int32Array(128);
        let now = 0;
        const start = () => {
            const recorder = new PeCallRecorder(words, new Set(cpus), OFFSET, SLOTS);
            recorder.watch("other", BASE, BASE + 0x4000);
            // Loaded where the other one was.
            recorder.watch("image", BASE, BASE + 0x4000);
            const see = (cpu: number, slot: number, ret: number, target: number, times = 1) => {
                for (; times > 0; times--) {
                    words.set([ret, target], (cpu + OFFSET) / 4 + slot * 2);
                    recorder.poll(now += 1000);
                    expect(words[(cpu + OFFSET) / 4 + slot * 2]).toBe(0);
                }
            };
            return { recorder, see };
        };
        const learned = async (digest = "image") => words2(await peUsualTargets(digest, BASE, 0x4000, executable));
        const words2 = (bytes: Bytes | undefined) => bytes && [...new Uint32Array(bytes.buffer)].map(word => word ? (word - BASE).toString(16) : "none");
        const first = start();
        first.see(0, 0, BASE + 0x1020, BASE + 0x2030, 2);
        first.see(256, 0, BASE + 0x1020, BASE + 0x2000);
        // Mostly into another image, too rare, from no image.
        first.see(0, 1, BASE + 0x1040, 0x5000, 6);
        first.see(0, 1, BASE + 0x1040, BASE + 0x2000, 5);
        first.see(0, 2, BASE + 0x1060, BASE + 0x2000);
        first.see(0, 3, 0x5000, BASE + 0x2000, 5);
        await first.recorder.flush();
        expect(await learned()).toEqual(["1040", "none"]);
        const second = start();
        second.see(256, 0, BASE + 0x1020, BASE + 0x2030);
        // Seen often without a usual target, and not often enough to tell.
        for (const target of [0x2000, 0x2010]) {
            second.see(0, 1, BASE + 0x1080, BASE + target, 8);
            second.see(0, 1, BASE + 0x10a0, BASE + target, 7);
        }
        // Nothing went by since.
        for (let i = 0; i < 5; i++) second.recorder.poll(now += 1000);
        await second.recorder.flush();
        expect(await learned()).toEqual(["1020", "2030", "1040", "none", "1080", "none"]);
        expect(await learned("other")).toBeUndefined();
        // Another image takes the place of this one while calls of it are not written yet.
        second.see(0, 0, BASE + 0x1040, BASE + 0x2010, 20);
        second.recorder.watch("other", BASE, BASE + 0x4000);
        second.see(0, 0, BASE + 0x1060, BASE + 0x2020, 3);
        await second.recorder.flush();
        expect(await learned()).toEqual(["1020", "2030", "1040", "2010", "1080", "none"]);
        expect(await learned("other")).toEqual(["1060", "2020"]);
        const file = findFakeByName(root, "image.calls")!;
        const rows = [...new Uint32Array(file.data.slice().buffer)].map(word => word.toString(16));
        expect(Array.from({ length: rows.length / 3 }, (_, i) => rows.slice(i * 3, i * 3 + 3).join(" "))).toEqual([
            "1020 2000 1", "1020 2030 3", "1040 0 6", "1040 2000 5", "1040 2010 14", "1060 2000 1",
            "1080 2000 8", "1080 2010 8", "10a0 2000 7", "10a0 2010 7",
        ]);
        file.data = file.data.slice(1);
        expect(await learned()).toBeUndefined();
    } finally {
        if (previous) Object.defineProperty(globalThis, "navigator", previous);
        else Reflect.deleteProperty(globalThis, "navigator");
    }
});
