import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Heat, HeatSource } from "../../src/worker/wwt/heat-sampler";
import type { HotCodeStart } from "../../src/worker/wwt/hot-code";
import { readHotList, writeHotList, type HotList } from "../../src/worker/wwt/hot-list";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { packMappedPe } from "../../src/worker/wwt/pe-aot";
import type { PeAotCompileMessage, PeAotWorkerRequest } from "../../src/worker/wwt/pe-aot-compiler";
import { hostBuildsHotCode, hostRecordsHeat, peAotHost } from "../../src/worker/wwt/pe-aot-thread-count";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { WwtCpu } from "../../src/worker/wwt/cpu";
import { installFakeOpfs } from "./fixtures/fake-opfs";
import { minimalPe } from "./fixtures/minimal-pe";
import { sha256Hex } from "../../src/worker/savestate/chunk-store";

const artifact = await Bun.file(process.env.BS_WWT_TEST_COMPILER ?? new URL("../../public/wwt-provider/wwt_abi11.wasm", import.meta.url)).arrayBuffer();
const translator = await WwtCompiler.fromBytes(artifact, "fast");
const PROGRAM = "e".repeat(64), LIMIT = 4 << 20, STACK = 0x18000, POINTER = 0x20000, SIZE = 0x3000;
const A = 0x100000, B = 0x110000, MAIN = A + 0x1000, ADD_3 = A + 0x1100, LOAD = A + 0x1200, COLD = A + 0x2000, ADD_5 = B + 0x1000;
const dword = (value: number) => [value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24];
/** EAX = 10 * (3 + 5), one of them from another image. */
const LOOP = MAIN + 8, AFTER_ADD_3 = LOOP + 5, AFTER_ADD_5 = AFTER_ADD_3 + 6;
const main = [0x56, 0xbe, ...dword(10), 0x31, 0xc0, 0xe8, ...dword(ADD_3 - AFTER_ADD_3), 0xff, 0x15, ...dword(POINTER), 0x4e, 0x75, LOOP - AFTER_ADD_5 - 3, 0x5e, 0xc3];
const CODE: [number, number[]][] = [[MAIN, main], [ADD_3, [0x83, 0xc0, 3, 0xc3]], [LOAD, [0x8b, 0x01, 0xc3]], [COLD, [0xb8, ...dword(7), 0xc3]], [ADD_5, [0x83, 0xc0, 5, 0xc3]]];

const requests: PeAotWorkerRequest[] = [];
class TranslateHere {
    onmessage: ((event: { data: PeAotCompileMessage }) => void) | null = null;
    postMessage(request: PeAotWorkerRequest): void {
        requests.push(request);
        const wasm = "hot" in request ? translator.translateHot(request.hot, request.guestLimit)
            : translator.translatePe(request.file, request.profile, request.guestLimit, false, false, request.codeWrites);
        queueMicrotask(() => this.onmessage?.({ data: { type: "done", wasm } }));
    }
    terminate(): void {}
}
const builds = () => requests.splice(0).filter(request => "hot" in request).length;

const navigatorBefore = Object.getOwnPropertyDescriptor(globalThis, "navigator"), workerBefore = globalThis.Worker;
beforeEach(() => {
    installFakeOpfs();
    globalThis.Worker = TranslateHere as unknown as typeof Worker;
    requests.length = 0;
});
afterEach(() => {
    globalThis.Worker = workerBefore;
    if (navigatorBefore) Object.defineProperty(globalThis, "navigator", navigatorBefore);
    else Reflect.deleteProperty(globalThis, "navigator");
});

/** One start of the program: its image A, and B, which A calls through a pointer. */
async function withStart(run: (program: Awaited<ReturnType<typeof start>>) => void | Promise<void>): Promise<void> {
    const program = await start();
    try { await run(program); } finally { program.machine.dispose(); }
}

async function start() {
    const machine = new BottleShipMachine(await WwtCompiler.fromBytes(artifact, "fast"), LIMIT, 0x40000, 0);
    await machine.init();
    machine.canWriteCode = () => false;
    machine.keepsImages = true;
    const memory = new Uint8Array(machine.memory.buffer), view = new DataView(machine.memory.buffer), cpu = machine.newCpu();
    for (const [at, code] of CODE) memory.set(code, at);
    view.setUint32(POINTER, ADD_5, true);
    const { GPR, PREEMPT_AT } = machine.abi.cpu;
    const recording: { source?: HeatSource; found?: (heat: Heat) => void } = {};
    machine.wallClock!.recordHeat = (source, found) => { Object.assign(recording, { source, found }); };
    const settle = async () => { for (let i = 0; i < 5; i++) await machine.settlePeAotWrites(); };
    const load = async (base: number, digest: string, entries: number[]) => {
        await machine.loadPeAot(packMappedPe(memory.subarray(base, base + SIZE), minimalPe(0x1000), base), "image", pc => pc >= base + 0x1000 && pc < base + SIZE,
            () => true, entries, { digest: digest.repeat(64), base, end: base + SIZE, executableRanges: [{ start: base + 0x1000, end: base + SIZE }] });
        await settle();
    };
    let now = performance.now(), presents = 0;
    return {
        machine, memory, cpu, view, recording, settle,
        loadA: () => load(A, "a", [MAIN, ADD_3, LOAD, COLD]),
        loadB: () => load(B, "b", [ADD_5]),
        startHotCode: (start: Partial<HotCodeStart> = {}) => machine.startHotCode(PROGRAM, { records: true, builds: true, cpus: () => [machine.heatCpu(cpu)], ...start }),
        /** The program shows frames for some time. */
        play(ms: number, frames = 10) {
            for (let i = 0; i <= ms; i += 1000) machine.hotCode!.poll(now += 1000, presents += frames);
        },
        async find(rows: Partial<Record<keyof Heat, number[]>> = {}) {
            const list = (values: number[] = []) => Uint32Array.from(values);
            recording.found!({ looks: 100, running: list(rows.running ?? [MAIN, 20, ADD_3, 40, ADD_5, 40]), callers: list(rows.callers), stacked: list(rows.stacked ?? [AFTER_ADD_3, 40, AFTER_ADD_5, 40]),
                resumed: list(rows.resumed), calls: list(rows.calls ?? [AFTER_ADD_5, ADD_5, 40]) });
            await settle();
        },
        call(address: number, ecx = 0): number {
            view.setUint32(STACK, machine.stopAddress, true);
            view.setUint32(cpu + GPR + 4, ecx, true);
            view.setUint32(cpu + GPR + 16, STACK, true);
            view.setUint32(cpu + PREEMPT_AT, 0x70000000, true);
            expect(machine.run(cpu, address)).toBe(machine.stopAddress);
            return view.getUint32(cpu + GPR, true);
        },
        isHot: () => machine.linkedPeAot().some(module => module.hot),
    };
}

test("the functions that a recording found run in one module, now and at the next start", async () => {
    await withStart(async program => {
        const { machine, recording } = program;
        program.startHotCode();
        await program.loadA();
        await program.loadB();
        const before = machine.lookup(MAIN), cold = machine.lookup(COLD);
        expect(program.call(MAIN)).toBe(80);
        // Still loading, or nothing to see.
        program.play(10_000);
        program.play(30_000, 0);
        expect(recording.source).toBeUndefined();
        program.play(5_000);
        expect(recording.source!.code).toEqual([{ start: A + 0x1000, end: A + SIZE }, { start: B + 0x1000, end: B + SIZE }]);
        const wanted = new Int32Array(machine.memory.buffer, recording.source!.wanted, 1);
        expect(wanted[0]).toBe(1);
        program.play(1000, 0);
        expect(wanted[0]).toBe(0);
        expect(builds()).toBe(0);
        await program.find();
        expect(builds()).toBe(1);
        expect(program.isHot()).toBe(true);
        for (const entry of [MAIN, ADD_3, ADD_5]) expect(machine.lookup(entry)).toBeGreaterThan(Math.max(before, cold));
        expect(machine.lookup(COLD)).toBe(cold);
        expect([program.call(MAIN), program.call(COLD), program.call(ADD_5)]).toEqual([80, 7, 12]);
        // The next one comes later, and the one after it later still.
        for (const [quiet, rest] of [[280_000, 40_000], [560_000, 80_000]] as const) {
            Object.assign(recording, { source: undefined });
            program.play(quiet);
            expect(recording.source).toBeUndefined();
            program.play(rest);
            expect(recording.source).toBeDefined();
            await program.find();
            expect(builds()).toBe(0);
        }
    });
    await withStart(async program => {
        program.startHotCode();
        await program.loadA();
        expect(program.isHot()).toBe(false);
        await program.loadB();
        expect([program.isHot(), builds()]).toEqual([true, 0]);
        expect(program.call(MAIN)).toBe(80);
        // The same functions again, with other shares: nothing to gain.
        program.play(30_000);
        await program.find({ running: [MAIN, 50, ADD_3, 10, ADD_5, 40] });
        expect(builds()).toBe(0);
        expect(program.call(MAIN)).toBe(80);
    });
    const options = globalThis as { __wwtPeUsualTargets?: unknown };
    try {
        // Meanwhile this call mostly went to another function.
        options.__wwtPeUsualTargets = { images: { ["a".repeat(64)]: [[AFTER_ADD_5 - A, COLD - A]] } };
        await withStart(async program => {
            program.startHotCode();
            await program.loadA();
            await program.loadB();
            const slot = program.machine.lookup(MAIN);
            program.play(30_000);
            await program.find();
            expect(builds()).toBe(1);
            expect(program.machine.lookup(MAIN)).toBeGreaterThan(slot);
            expect(program.call(MAIN)).toBe(80);
        });
    } finally { Reflect.deleteProperty(options, "__wwtPeUsualTargets"); }
    await withStart(async program => {
        program.startHotCode();
        await program.loadA();
        await program.loadB();
        // Another part of the game.
        program.play(30_000);
        const slot = program.machine.lookup(MAIN);
        await program.find({ running: [COLD, 90, MAIN, 10] });
        expect([program.isHot(), builds()]).toEqual([true, 1]);
        expect(program.machine.lookup(MAIN)).toBeGreaterThan(slot);
        expect([program.call(MAIN), program.call(COLD)]).toEqual([80, 7]);
        expect(program.machine.linkedPeAot().filter(module => module.hot).length).toBe(1);
        expect((await readHotList(PROGRAM))!.functions.length / 3).toBe(4);
    });
}, 60_000);

test("an image that did not come this time is left out, until it comes", async () => {
    await withStart(async program => {
        program.startHotCode();
        await program.loadA();
        await program.loadB();
        program.play(30_000);
        await program.find();
        expect(builds()).toBe(1);
    });
    await withStart(async program => {
        const { machine } = program;
        program.startHotCode();
        await program.loadA();
        expect(program.isHot()).toBe(false);
        program.play(30_000);
        await program.settle();
        expect([program.isHot(), builds()]).toEqual([true, 1]);
        const partly = machine.lookup(MAIN);
        await program.loadB();
        expect([program.isHot(), builds()]).toEqual([true, 0]);
        expect(machine.lookup(MAIN)).toBeGreaterThan(partly);
        expect(program.call(MAIN)).toBe(80);
    });
}, 60_000);

/** MAIN and ADD_3 of A with ADD_5 of B, or COLD of A. */
const RECORDED: HotList = { images: ["a".repeat(64), "b".repeat(64)], functions: Uint32Array.of(0, MAIN - A, 9, 0, ADD_3 - A, 8, 1, ADD_5 - B, 7), calls: Uint32Array.of(0, AFTER_ADD_5 - A, 1, ADD_5 - B) };
const ONLY_COLD: HotList = { images: ["a".repeat(64)], functions: Uint32Array.of(0, COLD - A, 9), calls: new Uint32Array() };

test("a weak host builds the module once from the list of the bundle and records nothing", async () => {
    const weakStart = (run: Parameters<typeof withStart>[0]) => withStart(async program => {
        program.machine.keepsImages = false;
        program.startHotCode({ records: false, bundled: RECORDED });
        await program.loadA();
        await run(program);
    });
    for (const expected of [1, 0]) {
        await weakStart(async program => {
            expect(program.isHot()).toBe(false);
            // Data may change before the module is built from what is in memory.
            program.memory[A + 0x10] ^= 0xff;
            await program.loadB();
            expect([program.isHot(), builds()]).toEqual([true, expected]);
            expect(program.call(MAIN)).toBe(80);
            program.play(1_000_000);
            expect(program.recording.source).toBeUndefined();
        });
    }
    // Without the second image, once the program is loaded.
    await weakStart(async program => {
        program.play(10_000);
        await program.settle();
        expect(builds()).toBe(0);
        program.play(20_000);
        await program.settle();
        expect([program.isHot(), builds()]).toEqual([true, 1]);
    });
    // Files of another version, all or one of them.
    for (const [images, expected] of [[["c".repeat(64), "d".repeat(64)], [false, 0]], [[RECORDED.images[0]!, "d".repeat(64)], [true, 1]]] as const) {
        installFakeOpfs();
        await withStart(async program => {
            program.startHotCode({ records: false, bundled: { ...RECORDED, images } });
            await program.loadA();
            await program.loadB();
            program.play(30_000);
            await program.settle();
            expect([program.isHot(), builds()]).toEqual([...expected]);
            expect(program.call(MAIN)).toBe(80);
        });
    }
    // The program has changed its code since the image was linked.
    installFakeOpfs();
    await weakStart(async program => {
        program.memory[COLD + 1] = 9;
        await program.loadB();
        expect([program.isHot(), builds()]).toEqual([false, 0]);
    });
    await withStart(async program => {
        program.startHotCode({ records: false });
        expect(program.machine.hotCode).toBeUndefined();
    });
}, 60_000);

test("a host that is short of memory takes a module that is ready and builds none", async () => {
    let baked: Uint8Array<ArrayBuffer> | undefined;
    const bundle = { read: async () => baked && { bytes: baked, seeds: [] }, record: async () => {} };
    const play = (start: Partial<HotCodeStart>, expected: [hot: boolean, builds: number]) => withStart(async program => {
        program.machine.keepsImages = false;
        program.startHotCode({ records: false, bundled: RECORDED, bundle, ...start });
        await program.loadA();
        await program.loadB();
        program.play(30_000);
        await program.settle();
        expect([program.isHot(), builds()]).toEqual(expected);
        expect(program.call(MAIN)).toBe(80);
    });
    await play({ builds: false }, [false, 0]);
    // Refusing leaves nothing behind that would keep a later start from building.
    const translate = translator.translateHot;
    translator.translateHot = (...args) => baked = translate.apply(translator, args);
    try { await play({ builds: true, bundle: undefined }, [true, 1]); } finally { translator.translateHot = translate; }
    await play({ builds: false, bundle: undefined }, [true, 0]);
    installFakeOpfs();
    await play({ builds: false }, [true, 0]);
}, 60_000);

test("a module that cannot be built is not tried at every start", async () => {
    const translate = translator.translateHot;
    translator.translateHot = () => new Uint8Array((24 << 20) + 1);
    try {
        for (const expected of [1, 0]) {
            await withStart(async program => {
                program.startHotCode({ records: false, bundled: ONLY_COLD });
                await program.loadA();
                expect([program.isHot(), builds()]).toEqual([false, expected]);
                expect(program.call(COLD)).toBe(7);
            });
        }
    } finally { translator.translateHot = translate; }
}, 60_000);

test("a strong host starts from the bundle's list, and later has its own", async () => {
    const recorded: string[] = [];
    let baked: Uint8Array<ArrayBuffer> | undefined;
    const bundle = { read: async () => baked && { bytes: baked, seeds: [] }, record: async (key: string) => { recorded.push(key); } };
    await withStart(async program => {
        program.startHotCode({ bundled: RECORDED, bundle });
        await program.loadA();
        await program.loadB();
        expect([program.isHot(), builds(), recorded.length]).toEqual([true, 1, 1]);
        program.play(30_000);
        await program.find({ running: [COLD, 90, MAIN, 10] });
        expect([builds(), recorded.length]).toEqual([1, 1]);
        expect((await readHotList(PROGRAM))!.functions.length / 3).toBe(4);
    });
    const places = async (bundled: HotList) => {
        let found: number[] = [];
        await withStart(async program => {
            program.startHotCode({ bundled, bundle });
            await program.loadA();
            await program.loadB();
            found = [MAIN, COLD].map(entry => program.machine.lookup(entry));
            baked ??= translator.translateHot((requests.findLast(request => "hot" in request) as { hot: Parameters<typeof translator.translateHot>[0] }).hot, LIMIT);
            expect(program.call(MAIN)).toBe(80);
        });
        return found[0]! > found[1]!;
    };
    // The own list has COLD as well, that of the bundle has not.
    await writeHotList(PROGRAM, ONLY_COLD);
    expect(await places(RECORDED)).toBe(false);
    // A module that comes with the bundle needs no build.
    installFakeOpfs();
    builds();
    expect(await places(ONLY_COLD)).toBe(false);
    expect(builds()).toBe(0);
}, 60_000);

test("an image that changes takes the module with it, and the other images are as before", async () => {
    await withStart(async program => {
        const { machine, memory } = program;
        program.startHotCode();
        await program.loadA();
        await program.loadB();
        const slots = [MAIN, ADD_3, ADD_5].map(entry => machine.lookup(entry));
        program.play(30_000);
        await program.find();
        expect(program.isHot()).toBe(true);
        // A page of B that no hot function is on.
        machine.invalidateTranslationPages((B + 0x2000) >>> 12, (B + 0x2000 >>> 12) + 1);
        memory[ADD_5 + 2] = 6;
        expect(program.isHot()).toBe(false);
        expect([MAIN, ADD_3].map(entry => machine.lookup(entry))).toEqual(slots.slice(0, 2));
        expect(machine.lookup(ADD_5)).toBe(0);
        expect(program.call(MAIN)).toBe(90);

        // The image comes back with its old code, and the module with it.
        memory[ADD_5 + 2] = 5;
        machine.invalidateTranslationPages(B >>> 12, (B + SIZE) >>> 12);
        await program.loadB();
        expect([program.isHot(), builds()]).toEqual([true, 1]);
        expect(program.call(MAIN)).toBe(80);
        // Everything goes: no entry may lead to a module that is gone.
        machine.invalidateTranslationPages(0, LIMIT >>> 12);
        expect([MAIN, ADD_3, ADD_5].map(entry => machine.lookup(entry))).toEqual([0, 0, 0]);
        expect(program.call(MAIN)).toBe(80);
    });
}, 60_000);

test("a trap is looked up in the module that it happened in", async () => {
    await withStart(async program => {
        const { machine, cpu } = program, modules: { module: WebAssembly.Module; firstSlot: number; slotCount: number }[] = [];
        if (!machine.compiler.memTraps) return;
        machine.onLink = code => { modules.push(code); };
        program.startHotCode();
        await program.loadA();
        await program.loadB();
        const slots = [machine.lookup(LOAD)];
        program.play(30_000);
        await program.find({ running: [LOAD, 100] });
        slots.push(machine.lookup(LOAD));
        const traps = slots.map(slot => {
            const { module } = modules.find(({ firstSlot, slotCount }) => slot >= firstSlot && slot < firstSlot + slotCount)!;
            const words = new Uint32Array(WebAssembly.Module.customSections(module, machine.abi.traps_section!)[0]!);
            const at = words.findIndex((word, i) => i % 4 === 2 && word === LOAD);
            return { entry: LOAD, offset: words[at - 1]!, index: Number(machine.table.get(slot)!.name) };
        });
        program.view.setUint32(cpu + machine.abi.cpu.GPR + 4, 0xfffff000, true);
        const fault = { code: machine.abi.fault.ACCESS_VIOLATION, eip: LOAD, address: 0xfffff000 };
        for (const trap of traps) expect(machine.trapFault(cpu, trap)).toEqual(fault);
        expect(machine.trapFault(cpu, { ...traps[1]!, offset: traps[0]!.offset })).toBeUndefined();
        // The other image is not in the module.
        machine.invalidateTranslationPages(B >>> 12, (B >>> 12) + 3);
        expect(program.isHot()).toBe(true);
    });
}, 60_000);

test("a recording that new code interrupts starts again, and one that the program outlives is dropped", async () => {
    await withStart(async program => {
        const { recording, machine } = program;
        program.startHotCode();
        await program.loadA();
        program.play(30_000);
        expect(recording.source!.code.length).toBe(1);
        await program.loadB();
        expect(recording.source).toBeUndefined();
        program.play(30_000);
        expect(recording.source!.code.length).toBe(2);
        machine.endProgram();
        expect(recording.source).toBeUndefined();
        expect(machine.hotCode).toBeUndefined();
    });
}, 60_000);

test("the CPU counts as running translated code only while it does", async () => {
    await withStart(async program => {
        const { machine, memory, cpu, view } = program, elsewhere = 0x30000;
        await program.loadA();
        const [[address, value]] = machine.heatCpu(cpu).runs, running = () => view.getUint32(address!, true) === value;
        const seen: [string, boolean][] = [], translate = machine.onMiss;
        machine.onMiss = (at, pc) => { seen.push(["miss", running()]); return translate.call(machine, at, pc); };
        machine.onFault = () => { seen.push(["fault", running()]); return elsewhere + 1; };
        expect(running()).toBe(false);
        // int3; ret
        memory.set([0xcc, 0xc3], elsewhere);
        view.setUint32(POINTER, elsewhere, true);
        expect(program.call(MAIN)).toBe(30);
        expect(seen.filter(([what]) => what === "fault").length).toBe(10);
        expect(seen.filter(([what]) => what === "miss").length).toBeGreaterThan(0);
        expect(seen.filter(([, ran]) => ran)).toEqual([]);
        expect(running()).toBe(false);
    });
}, 60_000);

test("once writes to code matter an image is linked again, also where it is not kept, but not with other code", async () => {
    const writable = 0x120000;
    for (const { keeps, code, linked } of [{ keeps: true, code: 7, linked: ["record"] }, { keeps: false, code: 7, linked: ["record"] }, { keeps: false, code: 9, linked: [] }]) {
        installFakeOpfs();
        await withStart(async ({ machine, memory, loadA, settle, call }) => {
            const writes = () => machine.linkedPeAot().map(image => image.codeWrites);
            machine.keepsImages = keeps;
            await loadA();
            expect(writes()).toEqual(["ignore"]);
            memory[COLD + 1] = code;
            memory[writable] = 0xc3;
            machine.canWriteCode = address => address >= writable;
            call(writable);
            await settle();
            expect(writes()).toEqual(linked);
            expect(call(COLD)).toBe(code);
        });
    }
});

test("the file of an image goes after it is linked, and its packed copy stays only for a hot module", async () => {
    const options = globalThis as { __wwtHotModule?: boolean };
    const load = async (machine: BottleShipMachine, mem8: Uint8Array) => {
        const file = minimalPe(0x1000), loadPeAot = machine.loadPeAot.bind(machine), seen = { file: new WeakRef(file), packed: new WeakRef(file) };
        machine.loadPeAot = (...args) => { seen.packed = new WeakRef(args[0]); return loadPeAot(...args); };
        const cpu: WwtCpu = Object.assign(Object.create(WwtCpu.prototype), { machine, mem8, peImages: [], peAotGeneration: 0,
            moduleRanges: [{ start: MAIN, end: A + SIZE, writable: false }] });
        await cpu.registerPeImage("engine.dll", A, SIZE, file);
        return seen;
    };
    try {
        for (const keeps of [false, true]) {
            options.__wwtHotModule = keeps;
            await withStart(async ({ machine, memory, settle }) => {
                const seen = await load(machine, memory);
                await settle();
                requests.length = 0;
                const kept = () => [seen.file, seen.packed].filter(ref => ref.deref()).length, expected = keeps ? 1 : 0;
                for (let i = 0; i < 50 && kept() > expected; i++) { await Bun.sleep(1); Bun.gc(true); }
                expect(machine.linkedPeAot()).toHaveLength(1);
                expect(kept()).toBe(expected);
            });
        }
    } finally { Reflect.deleteProperty(options, "__wwtHotModule"); }
});

test("strong hosts record, a switch decides for any host, and only the program itself starts it", async () => {
    const host = (processors: unknown, memoryGB?: unknown) => hostRecordsHeat({ sharedMemory: true, processors, memoryGB });
    expect([host(4), host(16, 8), host(3), host(undefined), host(8, 2), host(8, 4)]).toEqual([true, true, false, false, false, true]);
    const mayBuild = (processors: unknown, memoryGB?: unknown) => hostBuildsHotCode({ sharedMemory: true, processors, memoryGB });
    expect([mayBuild(2, 4), mayBuild(2), mayBuild(2, 2), hostBuildsHotCode(peAotHost({ hardwareConcurrency: 6, userAgent: "iPhone" }))]).toEqual([true, true, false, false]);
    const options = globalThis as { __wwtHotModule?: boolean }, mayBuildAt: boolean[] = [];
    const register = async (name: string, processors: number, setting?: boolean, bundled?: string) => {
        Object.assign(navigator, { hardwareConcurrency: processors });
        options.__wwtHotModule = setting;
        const started: string[] = [];
        const machine = { wallClock: {}, keepsImages: false, loadPeAot: async () => {},
            startHotCode: (program: string, { records, builds, bundled }: HotCodeStart) => { if (records || bundled) { started.push(program); mayBuildAt.push(builds); } } };
        const cpu: WwtCpu = Object.assign(Object.create(WwtCpu.prototype), { machine, mem8: new Uint8Array(0x20000), peImages: [], peAotGeneration: 0,
            moduleRanges: [{ start: 0x11000, end: 0x13000, writable: false }], bundleHotCode: bundled ? new Map([[bundled, ONLY_COLD]]) : undefined });
        await cpu.registerPeImage(name, 0x10000, SIZE, minimalPe(0x1000));
        return [started.length, machine.keepsImages];
    };
    try {
        expect([await register("game.exe", 8), await register("game.exe", 2), await register("game.exe", 2, true), await register("game.exe", 8, false), await register("engine.DLL", 8)])
            .toEqual([[1, true], [0, false], [1, true], [0, false], [0, true]]);
        const own = await sha256Hex(minimalPe(0x1000)), other = "c".repeat(64);
        expect([await register("game.exe", 2, undefined, own), await register("game.exe", 2, false, own), await register("engine.dll", 2, undefined, own), await register("game.exe", 2, undefined, other)])
            .toEqual([[1, false], [0, false], [0, false], [0, false]]);
        mayBuildAt.length = 0;
        Object.assign(navigator, { deviceMemory: 2 });
        await register("game.exe", 2, undefined, own);
        await register("game.exe", 2, true, own);
        expect(mayBuildAt).toEqual([false, true]);
    } finally { Reflect.deleteProperty(options, "__wwtHotModule"); }
});
