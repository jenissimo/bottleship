import { expect, test } from "bun:test";
import { PeCallRecorder, peUsualTargets } from "../../src/worker/wwt/pe-call-targets";
import { openPeProfiles, peInlineProfile } from "../../src/worker/wwt/pe-profile";
import { joinUsualTargets, outgrewUsualTargets, peAotCacheKey, readPeAot, writePeAot, type PeAotCacheEntry } from "../../src/worker/wwt/pe-aot-cache";
import type { PeAotCompileMessage, PeAotWorkerRequest } from "../../src/worker/wwt/pe-aot-compiler";
import type { BundlePeAot } from "../../src/worker/wwt/pe-aot-layer";
import { packMappedPe } from "../../src/worker/wwt/pe-aot";
import { sha256Hex } from "../../src/worker/savestate/chunk-store";
import { WwtCpu } from "../../src/worker/wwt/cpu";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCompiler, type WwtTarget } from "../../src/worker/wwt/translator";
import { findFakeByName, installFakeOpfs } from "./fixtures/fake-opfs";
import { minimalPe } from "./fixtures/minimal-pe";

type Bytes = Uint8Array<ArrayBuffer>;
const BASE = 0x80000000;
// Below the image, as most libraries of a program are below some other.
const LIBRARY = 0x1000;
const IMAGE = 0xa0000, IMAGE_END = IMAGE + 0x3000;
const executable = (pc: number) => pc >= BASE + 0x1000 && pc < BASE + 0x3000;
const encode = (pairs: unknown) => peUsualTargets("image", BASE, 0x4000, executable, { images: { image: pairs } });
const words = (bytes: Bytes | undefined) => bytes && [...new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4)];

test("only calls in the code of the image reach the compiler, with a target in its code, in another image or none", async () => {
    const pairs = [[0x1020, 0x2030], [0x1030, 0], [-1, 0x1000], [0x1010], [0x1010, 0x3010], ["4096", 0x1000], [0x1020, 0x1000 + 0.5], null, [0x2040, 0x1000],
        [0x2050, 0x90001000], [0x2060, 0x4000], [0x2070, 2 ** 32], [0x4000, 0x90001000]];
    expect(words(await encode(pairs))).toEqual([0x80001020, 0x80002030, 0x80001030, 0, 0x80002040, 0x80001000, 0x80002050, 0x10001000, 0x80002060, 0x80004000]);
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
        // Made on another machine, which learned more than this one so far.
        expect(outgrewUsualTargets(await pairs(8), await encode([[0x1100, 0x2000]]))).toBe(false);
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
            recorder.watch("library", LIBRARY, LIBRARY + 0x4000);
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
        const words2 = (bytes: Bytes | undefined) => bytes && [...new Uint32Array(bytes.buffer)].map(word => word === LIBRARY + 0x1000 ? "library" : word ? (word - BASE).toString(16) : "none");
        const first = start();
        first.see(0, 0, BASE + 0x1020, BASE + 0x2030, 2);
        first.see(256, 0, BASE + 0x1020, BASE + 0x2000);
        first.see(0, 4, BASE + 0x10c0, LIBRARY + 0x1000, 3);
        // Mostly into no image, too rare, from no image.
        first.see(0, 1, BASE + 0x1040, 0x5000, 6);
        first.see(0, 1, BASE + 0x1040, BASE + 0x2000, 5);
        first.see(0, 2, BASE + 0x1060, BASE + 0x2000);
        first.see(0, 3, 0x5000, BASE + 0x2000, 5);
        await first.recorder.flush();
        expect(await learned()).toEqual(["1040", "none", "10c0", "library"]);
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
        expect(await learned()).toEqual(["1020", "2030", "1040", "none", "1080", "none", "10c0", "library"]);
        expect(await learned("other")).toBeUndefined();
        // Another image takes the place of this one while calls of it are not written yet.
        second.see(0, 0, BASE + 0x1040, BASE + 0x2010, 20);
        second.recorder.watch("other", BASE, BASE + 0x4000);
        second.see(0, 0, BASE + 0x1060, BASE + 0x2020, 3);
        await second.recorder.flush();
        expect(await learned()).toEqual(["1020", "2030", "1040", "2010", "1080", "none", "10c0", "library"]);
        expect(await learned("other")).toEqual(["1060", "2020"]);
        const file = findFakeByName(root, "image.calls2")!;
        const rows = [...new Uint32Array(file.data.slice().buffer)].map(word => word.toString(16));
        expect(Array.from({ length: rows.length / 3 }, (_, i) => rows.slice(i * 3, i * 3 + 3).join(" "))).toEqual([
            "1020 2000 1", "1020 2030 3", "1040 0 6", "1040 2000 5", "1040 2010 14", "1060 2000 1",
            "1080 2000 8", "1080 2010 8", "10a0 2000 7", "10a0 2010 7", "10c0 80002000 3",
        ]);
        file.data = file.data.slice(1);
        expect(await learned()).toBeUndefined();
    } finally {
        if (previous) Object.defineProperty(globalThis, "navigator", previous);
        else Reflect.deleteProperty(globalThis, "navigator");
    }
});

test("known and learned pairs join, and for the same call the learned one counts", async () => {
    const known = await encode([[0x1000, 0x2000], [0x1010, 0x2000]]), learned = await encode([[0x1010, 0x2010], [0x1020, 0]]);
    expect(words(joinUsualTargets(known, learned))).toEqual([0x80001000, 0x80002000, 0x80001010, 0x80002010, 0x80001020, 0]);
    expect([joinUsualTargets(known, undefined), joinUsualTargets(undefined, learned), joinUsualTargets(undefined, undefined)]).toEqual([known, learned, undefined]);
});

test("a host with few processors uses known pairs without learning others, unless a flag says so", async () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const options = globalThis as { __wwtRecordCalls?: boolean };
    try {
        installFakeOpfs();
        const base = 0x10000, file = minimalPe(0x1000);
        const writer = await (await (await openPeProfiles(true))!.getFileHandle(await sha256Hex(file) + ".calls2", { create: true })).createWritable();
        await writer.write(new Uint8Array(Uint32Array.of(0x1020, 0x2030, 3).buffer));
        await writer.close();
        const register = async (processors: number, flag?: boolean) => {
            Object.assign(navigator, { hardwareConcurrency: processors });
            options.__wwtRecordCalls = flag;
            const seen: unknown[] = [];
            const machine = {
                wallClock: {}, recordCalls(on: boolean) { seen.push(on); },
                async loadPeAot(...args: Parameters<BottleShipMachine["loadPeAot"]>) { seen.push(words(args[11])); },
            };
            const cpu: WwtCpu = Object.assign(Object.create(WwtCpu.prototype), {
                machine, mem8: new Uint8Array(0x20000), peImages: [], peAotGeneration: 0,
                moduleRanges: [{ start: base + 0x1000, end: base + 0x3000, writable: false }],
            });
            await cpu.registerPeImage("image.dll", base, 0x3000, file);
            return seen;
        };
        const known = [base + 0x1020, base + 0x2030];
        expect(await register(3)).toEqual([false, known]);
        expect(await register(4)).toEqual([true, known]);
        expect(await register(2, true)).toEqual([true, known]);
        expect(await register(16, false)).toEqual([false, undefined]);
    } finally {
        Reflect.deleteProperty(options, "__wwtRecordCalls");
        if (previous) Object.defineProperty(globalThis, "navigator", previous);
        else Reflect.deleteProperty(globalThis, "navigator");
    }
});

type Start = (recordCalls: boolean, profile: number[], pairs?: number[], bundle?: BundlePeAot) => Promise<{ source?: string; translated: unknown[]; lacks: number[] }>;

/** Starts of a program with code at `entries`, each with a new machine and what the hosts keep between them. */
async function withStarts(entries: readonly number[], run: (start: Start) => Promise<void>): Promise<void> {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator"), originalWorker = globalThis.Worker;
    const artifact = await Bun.file(process.env.BS_WWT_TEST_COMPILER ?? new URL("../../public/wwt-provider/wwt_abi11.wasm", import.meta.url)).arrayBuffer();
    const translator = await WwtCompiler.fromBytes(artifact, "fast");
    const requests: PeAotWorkerRequest[] = [];
    class TranslateHere {
        onmessage: ((event: { data: PeAotCompileMessage }) => void) | null = null;
        postMessage(request: PeAotWorkerRequest): void {
            requests.push(request);
            const wasm = translator.translatePe(request.file, request.profile, request.guestLimit, false, false, request.codeWrites);
            queueMicrotask(() => this.onmessage?.({ data: { type: "done", wasm } }));
        }
        terminate(): void {}
    }
    const start: Start = async (recordCalls, profile, pairs = [], bundle) => {
        const compiler = Object.assign(await WwtCompiler.fromBytes(artifact, "fast"), { recordCalls });
        Object.defineProperty(compiler, "supportsUsualTargets", { value: true });
        const machine = new BottleShipMachine(compiler, 4 << 20, 0x40000, 0);
        await machine.init();
        try {
            machine.canWriteCode = () => false;
            const memory = new Uint8Array(machine.memory.buffer);
            for (const entry of entries) memory.set([0xb8, 42, 0, 0, 0, 0xc3], entry);
            const packed = packMappedPe(memory.subarray(IMAGE, IMAGE_END), minimalPe(0x1000), IMAGE);
            let source: string | undefined;
            await machine.loadPeAot(packed, "image.dll", pc => pc >= IMAGE + 0x1000 && pc < IMAGE_END, () => true, profile,
                { base: IMAGE, end: IMAGE_END, executableRanges: [{ start: IMAGE + 0x1000, end: IMAGE_END }] }, status => { if (status.phase === "ready") source = status.source; },
                bundle, true, undefined, undefined, new Uint8Array(Uint32Array.from(pairs).buffer));
            await machine.settlePeAotWrites();
            const translated = requests.splice(0).map(request => [request.recordCalls, words(request.usualTargets), request.profile]);
            return { source, translated, lacks: entries.filter(entry => !machine.lookup(entry)) };
        } finally { machine.dispose(); }
    };
    globalThis.Worker = TranslateHere as unknown as typeof Worker;
    try {
        installFakeOpfs();
        await run(start);
    } finally {
        globalThis.Worker = originalWorker;
        if (previous) Object.defineProperty(globalThis, "navigator", previous);
        else Reflect.deleteProperty(globalThis, "navigator");
    }
}

/** What a host has translated, put into a bundle for others. */
function layerOf() {
    const layer = new Map<string, PeAotCacheEntry>(), made = new Set<string>();
    const bundle: BundlePeAot = { hasLayer: true, has: key => layer.has(key), read: async key => layer.get(key), record: async key => { made.add(key); } };
    return { bundle, async bake() { for (const key of made) layer.set(key, (await readPeAot(key))!); } };
}

test("translations with and without recording stand for each other, in the cache and in a bundle", async () => {
    const entry = IMAGE + 0x1000, other = entry + 0x100, first = [entry + 0x20, other], second = [entry + 0x40, other];
    await withStarts([entry, other], async start => {
        const { bundle, bake } = layerOf(), ready = { source: "cache", lacks: [] as number[], translated: [] as unknown[] }, both = [entry, other];
        expect(await start(true, both, first, bundle)).toEqual({ ...ready, source: "compiler", translated: [[true, first, both]] });
        expect(await start(false, both)).toEqual(ready);

        // Another host, which has only the bundle.
        await bake();
        installFakeOpfs();
        expect(await start(false, both, [], bundle)).toEqual(ready);
        expect(await start(false, both, second, bundle)).toEqual(ready);

        // Made without recording.
        installFakeOpfs();
        await start(false, both, first);
        expect(await start(true, both, first)).toEqual(ready);
        expect(await start(true, both, second)).toEqual({ ...ready, translated: [[true, [...first, ...second], both]] });
        expect(await start(true, both, second)).toEqual(ready);
    });
}, 30_000);

test("a host starts from the bundle's translation although it knows entries that this one lacks", async () => {
    const entries = Array.from({ length: 11 }, (_, i) => IMAGE + 0x1000 + i * 0x20), known = entries.slice(0, 8), pairs = [entries[0]! + 8, entries[1]!];
    await withStarts(entries, async start => {
        const { bundle, bake } = layerOf();
        await start(true, known, pairs, bundle);
        await bake();

        const own = [entries[0]!, entries[8]!], lacks = entries.slice(8);
        installFakeOpfs();
        Object.assign(navigator, { hardwareConcurrency: 3 });
        expect(await start(false, own, [], bundle)).toEqual({ source: "cache", lacks, translated: [] });

        // Enough processors to translate again for the next start, with all that both know.
        installFakeOpfs();
        const all = entries.slice(0, 9);
        expect(await start(false, own, [], bundle)).toEqual({ source: "cache", lacks, translated: [[false, pairs, all]] });
        expect(await start(false, own, [], bundle)).toEqual({ source: "cache", lacks: entries.slice(9), translated: [] });
        // Both lack entries now, its own fewer.
        expect(await start(false, lacks, [], bundle)).toEqual({ source: "cache", lacks: entries.slice(9), translated: [[false, pairs, entries]] });
    });
}, 30_000);

test("the cell of a function in another image follows the lookup", async () => {
    const artifact = await Bun.file(process.env.BS_WWT_TEST_COMPILER ?? new URL("../../public/wwt-provider/wwt_abi11.wasm", import.meta.url)).arrayBuffer();
    const compiler = await WwtCompiler.fromBytes(artifact, "fast"), machine = new BottleShipMachine(compiler, 4 << 20, 0x40000, 0);
    await machine.init();
    try {
        const LIBRARY_AT = IMAGE + 0x10000, from = IMAGE + 0x1000, to = LIBRARY_AT + 0x1000, back = from + 6;
        const memory = new Uint8Array(machine.memory.buffer), words = new Uint32Array(machine.memory.buffer), cells: Array<number | undefined> = [];
        memory.set([0xff, 0x15, 0x00, 0x20, 0x0a, 0x00, 0xc3], from); // call [IMAGE + 0x2000]; ret
        memory.set([0xb8, 42, 0, 0, 0, 0xc3], to);
        machine.canWriteCode = () => false;
        machine.onLink = code => { cells.push(code.cells); };
        const load = async (base: number, entry: number, pairs: number[] = []) => {
            const file = minimalPe(0x1000), end = base + 0x3000, wasm = compiler.translatePe(packMappedPe(memory.subarray(base, end), file, base), [entry], 4 << 20, false, false,
                "ignore", undefined, new Uint8Array(Uint32Array.from(pairs).buffer));
            machine.loadModuleSync(wasm, "image");
        };
        await load(IMAGE, from, [back, to]);
        const cell = cells[0]! / 4;
        expect(words[cell]).toBe(0);
        await load(LIBRARY_AT, to);
        expect(cells[1]).toBeUndefined();
        expect(words[cell]).toBe(machine.lookup(to));
        expect(words[cell]).toBeGreaterThan(1);

        // Translated code that writes there empties the lookup by itself.
        machine.setL1(to >>> 12, machine.zeroL2);
        machine.invalidateTranslationPages(to >>> 12, (to >>> 12) + 1);
        expect(words[cell]).toBe(0);
        await load(LIBRARY_AT, to);
        expect(words[cell]).toBe(machine.lookup(to));
    } finally { machine.dispose(); }
}, 30_000);
