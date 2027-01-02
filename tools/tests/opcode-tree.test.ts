/**
 * The tree builder of a linked-in OPCODE (hle-lib/libs/opcode): how it is found, and the native kernel behind
 * the filter, EXECUTED as translated x86 and compared with a builder that is written out here.
 *
 * To compare it with the original, name a copy of a program's code section and the address it is loaded at:
 *   OPCODE_TEXT=text.bin OPCODE_TEXT_BASE=0x401000 bun test tools/tests/opcode-tree.test.ts
 */
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import "../../src/worker/core/hle-lib/lib-hle-manager";
import { hypercallDataManager } from "../../src/worker/core/cpu/hypercall-data";
import { HANDLER_OPCODE_TREE } from "../../src/worker/core/cpu/inner-loop-handler-ids";
import { validatePrologueBytes } from "../../src/worker/core/hle-lib/lib-patcher";
import { assembleFilter, opcodeDescriptor } from "../../src/worker/core/hle-lib/libs/opcode/descriptor";
import { findTreeBuilder, routineHash, type Revision, type Routine } from "../../src/worker/core/hle-lib/libs/opcode/detect";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import type { LoadedPEModule } from "../../src/worker/core/module-registry";
import { WwtCpu } from "../../src/worker/wwt/cpu";
import { installWwtHypercall } from "../../src/worker/wwt/hypercall";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { runGuest } from "./helpers/run-guest";

const asset = (path: string) => Bun.file(new URL(`../../public/${path}`, import.meta.url)).arrayBuffer();
const image = process.env.OPCODE_TEXT;
const IMAGE_BASE = Number(process.env.OPCODE_TEXT_BASE ?? 0x401000);

const RAM = 32 << 20, DATA = 24 << 20, STACK = DATA - 0x1000, CODE = 0x20000, ID = 20;
const STUB = CODE, FILTER = CODE + 0x100, TRAMPOLINE = CODE + 0x200, CALL = CODE + 0x300, CALL_WITH_ONE = CODE + 0x380, DONE = CODE + 0x400;
const TABLE = DATA, HALF = DATA + 0x100, COUNTER = DATA + 0x200, BUILDER = DATA + 0x300, ROOT = DATA + 0x1000;
const LIST = DATA + 0x100000, BOXES = DATA + 0x200000, END = DATA + 0x300000;
const METHODS = [0x501000, 0x502000, 0x503000, 0x504000, 0x505000];
const SAVED = [0x0b0b0b0b, 0x0e0e0e0e, 0x51515151, 0x71717171];
const PC53 = 0x027f;

let machine: BottleShipMachine, cpu: WwtCpu, mem: Uint8Array, view: DataView, declined = 0, done = false, counter = COUNTER, half = HALF;
const u32 = (at: number) => view.getUint32(at, true);
const put = (at: number, value: number) => view.setUint32(at, value, true);

beforeAll(async () => {
    machine = new BottleShipMachine(await WwtCompiler.fromBytes(await asset("wwt-provider/wwt_abi11.wasm"), "fast"), RAM);
    await machine.init();
    const state = machine.nativeAlloc(4096, 4096);
    const hypercall = await installWwtHypercall(machine, RAM, state, {
        hypercall: await asset("wwt-hypercall.wasm"), d3d9Arena: await asset("wwt-d3d9-arena.wasm"),
    });
    cpu = new WwtCpu(machine, RAM, hypercall, state);
    mem = cpu.mem8 as Uint8Array;
    view = new DataView(mem.buffer, mem.byteOffset);
    const host = new Uint8Array(machine.memory.buffer);
    host[hypercall.pageAddress + 8] = 1;
    host[hypercall.pageAddress + 0x100 + ID] = HANDLER_OPCODE_TREE;
    mem.set([0xb8, ID, 0, 0, 0, 0xba, 0x77, 0xb0, 0, 0, 0xef, 0xc3], STUB);    // mov eax,ID ; mov edx,0B077h ; out dx,eax ; ret
    mem.set([0xc2, 4, 0], TRAMPOLINE);                                          // ret 4
    mem.set([0xba, 0x34, 0x12, 0, 0, 0xef], DONE);                              // mov edx,1234h ; out dx,eax
    // fninit ; fldcw [esp+8] ; jmp eax
    mem.set([0xdb, 0xe3, 0xd9, 0x6c, 0x24, 0x08, 0xff, 0xe0], CALL);
    // The same with fld1 before the jump.
    mem.set([0xdb, 0xe3, 0xd9, 0x6c, 0x24, 0x08, 0xd9, 0xe8, 0xff, 0xe0], CALL_WITH_ONE);
    let sites = [COUNTER, HALF, ...METHODS];
    if (image) {
        mem.set(new Uint8Array(await Bun.file(image).arrayBuffer()).subarray(0, STACK - 0x100000 - IMAGE_BASE), IMAGE_BASE);
        const found = findTreeBuilder(mem.subarray(IMAGE_BASE, STACK - 0x100000), IMAGE_BASE);
        if (!found) throw new Error("OPCODE_TEXT does not hold the known revision");
        sites = [...found.sites];
        [counter, half] = sites as [number, number];
        entry = found.entry;
        const prologue = mem.slice(entry, entry + 6);
        expect(validatePrologueBytes(prologue)).toBeNull();
        mem.set(prologue, TRAMPOLINE);
        mem[TRAMPOLINE + 6] = 0xe9;
        view.setInt32(TRAMPOLINE + 7, entry + 6 - (TRAMPOLINE + 11), true);
        METHODS.splice(0, 5, ...sites.slice(2));
    }
    mem.set(assembleFilter(FILTER, STUB, TRAMPOLINE, sites), FILTER);
    cpu.io.register_write(0xb077, null, undefined, undefined, () => { declined++; cpu.reg32[0] = 0; });
    cpu.io.register_write(0x1234, null, undefined, undefined, () => { done = true; cpu.requestYield(); });
    cpu.enterProtectedMode({ eip: DONE, esp: STACK, gdtBase: 0, idtBase: 0 });
});
let entry = 0;
afterAll(() => machine.dispose());

let seed = 1;
const random = () => (seed = Math.imul(seed, 48271) & 0x7fffffff) / 0x80000000;
type Boxes = Float32Array<ArrayBuffer>;
const makeBoxes = (count: number, box: (i: number) => number[]): Boxes => 
    Float32Array.from(Array.from({ length: count }, (_, i) => box(i)).flat());
const scattered = (scale: number) => () => {
    const low = [0, 1, 2].map(() => (random() - 0.5) * scale);
    return [...low, ...low.map(v => v + random() * scale / 8)];
};

/** The arguments and everything the builder works on. */
function prepare(boxes: Boxes, order: (i: number) => number = i => i): void {
    const count = boxes.length / 6;
    mem.fill(0, DATA, END);
    view.setFloat32(half, 0.5, true);
    put(counter, 1000);
    METHODS.forEach((method, i) => put(TABLE + 4 + 4 * i, method));
    [TABLE, 1, 34, 0, 0xffffffff, 0, 0, ROOT].forEach((value, i) => put(BUILDER + 4 * i, value));
    put(BUILDER + 64, 1);
    put(BUILDER + 72, BOXES);
    put(ROOT + 32, LIST);
    put(ROOT + 36, count);
    for (let i = 0; i < count; i++) put(LIST + 4 * i, order(i));
    mem.set(new Uint8Array(boxes.buffer, boxes.byteOffset, boxes.byteLength), BOXES);
}

const result = (): string => Bun.hash(mem.subarray(DATA, END)).toString(16) + ":" + u32(counter);

/** Calls _BuildHierarchy at `target` with the root as `this`. */
function call(target: number, control = PC53, from = CALL): void {
    const esp = STACK - 64;
    [DONE, BUILDER, control].forEach((value, i) => put(esp + 4 * i, value));
    done = false;
    declined = 0;
    cpu.reg32.set([target, ROOT, 0x0d0d0d0d, SAVED[0]!, esp, SAVED[1]!, SAVED[2]!, SAVED[3]!]);
    cpu.instruction_pointer[0] = from;
    runGuest(cpu, () => done);
    expect([4, 3, 5, 6, 7].map(r => cpu.reg32[r]! >>> 0)).toEqual([esp + 8, ...SAVED]);
}

/** The builder as its source reads, with a float wherever the original stores one. */
function build(node: number): void {
    const f32 = (at: number) => view.getFloat32(at, true);
    put(counter, u32(counter) + 1);
    const list = u32(node + 32), count = u32(node + 36);
    put(BUILDER + 60, u32(BUILDER + 60) + count);
    const box = (i: number) => BOXES + 24 * u32(list + 4 * i);
    const centre = (at: number, axis: number) => (f32(at + 4 * axis) + f32(at + 12 + 4 * axis)) * 0.5;
    for (let word = 0; word < 6; word++) put(node + 4 * word, u32(box(0) + 4 * word));
    for (let i = 1; i < count; i++) for (let axis = 0; axis < 3; axis++) {
        if (f32(box(i) + 4 * axis) <= f32(node + 4 * axis)) put(node + 4 * axis, u32(box(i) + 4 * axis));
        if (f32(box(i) + 12 + 4 * axis) >= f32(node + 12 + 4 * axis)) put(node + 12 + 4 * axis, u32(box(i) + 12 + 4 * axis));
    }
    if (count === 1) return;
    const variances = [0, 1, 2].map(axis => {
        let sum = 0, squares = 0;
        for (let i = 0; i < count; i++) sum = Math.fround(sum) + Math.fround(centre(box(i), axis));
        const mean = Math.fround(Math.fround(sum) * (1 / count));
        for (let i = 0; i < count; i++) squares = Math.fround(squares) + (Math.fround(centre(box(i), axis)) - mean) ** 2;
        return squares * (1 / (count - 1));
    }) as [number, number, number];
    let axis = variances[1] > variances[0] ? 1 : 0;
    if (variances[2] > Math.fround(variances[axis]!)) axis = 2;
    const plane = Math.fround(centre(node, axis));
    let above = 0;
    for (let i = 0; i < count; i++) {
        const index = u32(list + 4 * i);
        if (centre(BOXES + 24 * index, axis) <= plane) continue;
        put(list + 4 * i, u32(list + 4 * above));
        put(list + 4 * above++, index);
    }
    if (above === 0 || above === count) {
        above = count >> 1;
        put(BUILDER + 68, u32(BUILDER + 68) + 1);
    }
    const child = u32(BUILDER + 28) + 40 * u32(BUILDER + 64);
    put(BUILDER + 64, u32(BUILDER + 64) + 2);
    put(node + 24, child | 1);
    [[list, above], [list + 4 * above, count - above]].forEach(([from, size], i) => {
        put(child + 40 * i + 28, node);
        put(child + 40 * i + 32, from!);
        put(child + 40 * i + 36, size!);
    });
    build(child);
    build(child + 40);
}

const same = (count: number, box: number[]) => makeBoxes(count, () => box);
const ordinary: [string, () => Boxes][] = [
    ...[2, 3, 4, 5, 7, 16, 63, 64, 65, 300, 2047, 8192].flatMap(count => [0.01, 27, 1e5].map((scale): [string, () => Boxes] =>
        [`${count} boxes across ${scale}`, () => makeBoxes(count, scattered(scale))])),
    ["equal boxes", () => same(100, [1, 2, 3, 4, 5, 6])],
    ["points", () => makeBoxes(200, () => { const p = [random(), random(), random()].map(v => v * 9 + 1); return [...p, ...p]; })],
    ["boxes on a line", () => makeBoxes(333, i => [i, 1, 1, i + 1, 2, 2])],
    ["boxes in a plane", () => makeBoxes(256, i => [i & 15, i >> 4, 0, (i & 15) + 1, (i >> 4) + 1, 0])],
    ["both zeros", () => makeBoxes(128, i => [i & 1 ? -0 : 0, i & 2 ? -0 : 0, i & 4 ? -0 : 0, i & 8 ? -0 : 0, i & 16 ? -0 : 0, i & 32 ? -0 : 0])],
    ["inverted boxes", () => makeBoxes(128, () => scattered(50)().map(v => -v))],
    ["ties at the middle", () => makeBoxes(129, i => [(i % 3) - 1, 0, 0, (i % 3) - 1, 0, 0].map(v => v * 2))],
    ["distances that double", () => makeBoxes(60, i => [2 ** (i / 2), 1, 1, 2 ** (i / 2), 1, 1])],
];
const unusual: [string, number][] = [
    ["a NaN", 0x7fc00000], ["a signalling NaN", 0x7f800001], ["infinity", 0x7f800000], ["minus infinity", 0xff800000],
    ["a denormal", 1], ["the largest number", 0x7f7fffff], ["the smallest normal number", 0x00800000],
];

test("the tree, the order of the boxes and the builder's counts are those of the written-out builder", () => {
    for (const [name, boxes] of ordinary) for (const mixed of [false, true]) {
        const data = boxes(), count = data.length / 6;
        const order = (i: number) => mixed ? (i * 4099 + 3) % count : i;
        prepare(data, order);
        build(ROOT);
        const expected = result();
        prepare(data, order);
        call(FILTER);
        expect([name, mixed, declined, result()]).toEqual([name, mixed, 0, expected]);
        expect(u32(BUILDER + 64)).toBe(2 * count - 1);
    }
});

test("a call that the kernel does not cover reaches the original with nothing written", () => {
    if (image) return;
    const data = makeBoxes(40, scattered(10));
    const refuse = (change: () => void, control = PC53, from = CALL) => {
        prepare(data);
        change();
        const before = result();
        call(FILTER, control, from);
        expect([declined, result()]).toEqual([1, before]);
    };
    refuse(() => {}, PC53, CALL_WITH_ONE);
    for (const control of [0x007f, 0x037f, 0x067f, 0x0a7f, 0x0e7f, 0x027e, 0x025f]) refuse(() => {}, control);
    for (const [, bits] of unusual) for (const at of [0, 5, 6 * 39 + 2]) refuse(() => put(BOXES + 4 * at, bits));
    for (let method = 0; method < 5; method++) refuse(() => put(TABLE + 4 + 4 * method, 0x506000));
    const values: [number, number][] = [
        [BUILDER, 0], [BUILDER, RAM - 8], [BUILDER + 4, 2], [BUILDER + 8, 33], [BUILDER + 16, 0], [BUILDER + 20, 0x3f800000],
        [BUILDER + 28, 0], [BUILDER + 28, ROOT + 1], [BUILDER + 28, RAM - 80], [BUILDER + 28, 0xffffff00], [BUILDER + 28, LIST], [BUILDER + 28, BUILDER - 40],
        [BUILDER + 64, 0], [BUILDER + 64, 0x7fffffff], [BUILDER + 72, RAM - 64], [BUILDER + 72, ROOT], [BUILDER + 72, 0xffffffff],
        [ROOT + 32, RAM - 4], [ROOT + 32, BOXES], [ROOT + 32, BUILDER], [ROOT + 36, 0], [ROOT + 36, 1], [ROOT + 36, 8193], [ROOT + 36, 0xffffffff],
        [LIST + 8, 0xffffffff], [LIST + 8, 0x0aaaaaab], [ROOT + 40 * 3 + 24, ROOT | 1], [HALF, 0x3e800000],
    ];
    for (const [at, value] of values) refuse(() => put(at, value));
});

test.skipIf(!image)("the tree is that of the original, also where the original has to run", () => {
    const cases: { name: string; data: Boxes; order: (i: number) => number; control: number; taken: boolean; from?: number }[] = [];
    const add = (name: string, data: Boxes, taken: boolean, control = PC53, mixed = false) => {
        const count = data.length / 6;
        cases.push({ name, data, order: i => mixed ? (i * 4099 + 3) % count : i, control, taken });
    };
    for (const [name, boxes] of ordinary) for (const mixed of [false, true]) add(name, boxes(), true, PC53, mixed);
    for (let i = 0; i < 400; i++) add(`random ${i}`, makeBoxes(2 + Math.floor(random() * 200), scattered(10 ** (random() * 8 - 3))), true);
    for (const control of [0x007f, 0x037f, 0x067f, 0x0a7f, 0x0e7f]) add(`control ${control}`, makeBoxes(200, scattered(30)), false, control);
    for (const [name, bits] of unusual) for (const at of [0, 5, 6 * 39 + 2]) {
        const data = makeBoxes(80, scattered(30));
        new Uint32Array(data.buffer)[at] = bits;
        add(name, data, false);
    }
    cases.push({ name: "a value on the x87 stack", data: makeBoxes(200, scattered(30)), order: i => i, control: PC53, taken: false, from: CALL_WITH_ONE });
    const run = ({ data, order, control, from }: (typeof cases)[number]) => {
        prepare(data, order);
        call(entry, control, from);
        return result();
    };
    const expected = cases.map(run);
    mem[entry] = 0xe9;
    view.setInt32(entry + 1, FILTER - (entry + 5), true);
    cpu.invalidateCode(entry, entry + 5);
    const wrong = cases.flatMap((one, i) => {
        const actual = run(one), taken = declined === 0;
        return actual === expected[i] && taken === one.taken ? [] : [`${one.name}: ${taken} ${actual} ${expected[i]}`];
    });
    expect(wrong).toEqual([]);
    expect(cases.length).toBeGreaterThan(400);
});

const LEAVES = ["globalBox", "addBox", "validate"] as const;

/** A library whose routines are random bytes, and the revision that describes it. */
function invent() {
    const code = Uint8Array.from({ length: 0x4000 }, () => random() * 256), data = new DataView(code.buffer);
    const HALF_AT = 0x700100, COUNTER_AT = 0x700200;
    const routine = (at: number, bytes: number, fields: number[]): Routine => ({
        start: Buffer.from(code.subarray(at, at + 8)).toString("hex"), bytes, fields, hash: routineHash(code, at, bytes, fields),
    });
    const at = { hierarchy: 0x100, globalBox: 0x1000, addBox: 0x1400, values: [0x2000, 0x2100, 0x2200], validate: 0x3000 };
    for (const field of [0x140, 0x180, ...at.values.map(v => v + 0x10)]) data.setUint32(field, HALF_AT, true);
    data.setUint32(0x1c2, COUNTER_AT, true);
    data.setInt32(0x1020, at.addBox - 0x1024, true);
    const revision: Revision = {
        hierarchy: routine(at.hierarchy, 0x200, [0x40, 0x80, 0xc2]), build: 0xc0, counter: 0xc2, halves: [0x40, 0x80],
        globalBox: routine(at.globalBox, 0x60, [0x20]), addBoxCall: 0x20, addBox: routine(at.addBox, 0x80, []),
        values: at.values.map(v => ({ ...routine(v, 0x40, [0x10]), half: 0x10 })), validate: routine(at.validate, 0x10, []),
    };
    const BASE = 0x401000;
    const found = { entry: BASE + 0x1c0, sites: [COUNTER_AT, HALF_AT, ...[at.globalBox, ...at.values, at.validate].map(v => BASE + v)] };
    return { code, data, revision, at, BASE, found };
}

test("the library is found by all of its routines, wherever its addresses point", () => {
    const { code, data, revision, at, BASE, found } = invent();
    expect(findTreeBuilder(code, BASE, revision)).toEqual(found);
    for (const field of [0x140, 0x180, ...at.values.map(v => v + 0x10)]) data.setUint32(field, 0x812345, true);
    expect(findTreeBuilder(code, BASE, revision)?.sites[1]).toBe(0x812345);
    expect(findTreeBuilder(code, BASE)).toBeNull();
    const starts = [[at.hierarchy, 0x200, [0x40, 0x80, 0xc2]], ...LEAVES.map(name => [at[name], revision[name].bytes, revision[name].fields]),
        ...at.values.map(v => [v, 0x40, [0x10]])] as [number, number, number[]][];
    for (const [start, bytes, fields] of starts) for (const offset of [0, 9, bytes - 1]) {
        if (fields.some(field => offset >= field && offset < field + 4)) continue;
        code[start + offset]! ^= 4;
        expect(findTreeBuilder(code, BASE, revision)).toBeNull();
        code[start + offset]! ^= 4;
    }
    for (const field of [0x140, 0x180, 0x2010, 0x2110, 0x2210, 0x1020]) {
        code[field]! ^= 4;
        expect(findTreeBuilder(code, BASE, revision)).toBeNull();
        code[field]! ^= 4;
    }
    expect(findTreeBuilder(code.subarray(0, 0x3008), BASE, revision)).toBeNull();
});

test("nothing is looked for unless the switch is on, nor with savestates", () => {
    const flags = globalThis as { __opcodeHle?: boolean; __savestates?: boolean };
    const module = { name: "game.exe", baseAddress: IMAGE_BASE - 0x1000, sections: [
        { name: ".text", virtualAddress: 0x1000, virtualSize: STACK - 0x100000 - IMAGE_BASE, characteristics: 0x60000020 },
    ] } as unknown as LoadedPEModule;
    let reads = 0;
    const found = () => {
        reads = 0;
        return opcodeDescriptor.resolveAdditionalFunctions!({ module, signatureHits: [], getSection: () => undefined });
    };
    const { __savestates } = flags;
    const native = spyOn(hypercallDataManager, "hasNativeHandler").mockReturnValue(true);
    const bytes = spyOn(Mem, "readBytes").mockImplementation((at, size) => { reads++; return mem.subarray(at, at + size); });
    try {
        flags.__savestates = false;
        expect([found(), reads]).toEqual([[], 0]);
        flags.__opcodeHle = true;
        if (image) mem.set([0xff, 0x05], entry), view.setUint32(entry + 2, counter, true);
        expect([found().map(match => match.address), reads]).toEqual([image ? [entry] : [], 1]);
        flags.__savestates = true;
        expect([found(), reads]).toEqual([[], 0]);
    } finally {
        delete flags.__opcodeHle;
        flags.__savestates = __savestates;
        native.mockRestore();
        bytes.mockRestore();
    }
});
