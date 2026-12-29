/**
 * inflate_fast of a linked-in zlib 1.2 (hle-lib/libs/zlib-inflate): how it is found, and the native loop
 * behind the filter, EXECUTED as translated x86 inside an inflate() that is written out in the helper.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { constants, deflateRawSync } from "node:zlib";
import "../../src/worker/core/hle-lib/lib-hle-manager";
import { HANDLER_INFLATE_FAST } from "../../src/worker/core/cpu/inner-loop-handler-ids";
import { findInflateFast, prologueLength, stateLayout } from "../../src/worker/core/hle-lib/libs/zlib-inflate/detect";
import { assembleFilter } from "../../src/worker/core/hle-lib/libs/zlib-inflate/descriptor";
import { WwtCpu } from "../../src/worker/wwt/cpu";
import { installWwtHypercall } from "../../src/worker/wwt/hypercall";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { inflateWith, type InflateFast, type InflateOptions, type Places } from "./helpers/zlib-inflate-driver";
import { runGuest } from "./helpers/run-guest";

const asset = (path: string) => Bun.file(new URL(`../../public/${path}`, import.meta.url)).arrayBuffer();
const RAM = 4 << 20, STACK = 0x40000, FILTERS = 0x22000, STUB = 0x20100, ORIGINAL = 0x20200, DONE = 0x21000, ID = 20;
const PLACES: Places = { stream: 0x60000, state: 0x61000, lengths: 0x62000, distances: 0x63000, window: 0x68000, input: 0x80000, output: 0x100000 };
const LAYOUTS = [0x20, 0x24, 0x28, 0x2c], SAVED = [0x0b0b0b0b, 0x0e0e0e0e, 0x51515151, 0x71717171];

let machine: BottleShipMachine, cpu: WwtCpu, mem: Uint8Array, host: Uint8Array, view: DataView, storeMap = 0, traps = 0, answer = -1, filter = 0;

beforeAll(async () => {
    machine = new BottleShipMachine(await WwtCompiler.fromBytes(await asset("wwt-provider/wwt_abi11.wasm"), "fast"), RAM);
    await machine.init();
    storeMap = machine.storeMap;
    const state = machine.nativeAlloc(4096, 4096);
    const hypercall = await installWwtHypercall(machine, RAM, state, {
        hypercall: await asset("wwt-hypercall.wasm"), d3d9Arena: await asset("wwt-d3d9-arena.wasm"),
    });
    cpu = new WwtCpu(machine, RAM, hypercall, state);
    mem = cpu.mem8 as Uint8Array;
    view = new DataView(mem.buffer, mem.byteOffset);
    host = new Uint8Array(machine.memory.buffer);
    host[hypercall.pageAddress + 8] = 1;
    host[hypercall.pageAddress + 0x100 + ID] = HANDLER_INFLATE_FAST;
    mem.set([0xb8, ID, 0, 0, 0, 0xba, 0x77, 0xb0, 0, 0, 0xef, 0xc3], STUB);   // mov eax,ID ; mov edx,0B077h ; out dx,eax ; ret
    for (const n of LAYOUTS) mem.set(assembleFilter(FILTERS + 16 * n, n, STUB, ORIGINAL), FILTERS + 16 * n);
    mem.set([0xb8, 2, 0, 0, 0, 0xc3], ORIGINAL);                               // mov eax,2 ; ret
    mem.set([0xba, 0x34, 0x12, 0, 0, 0xef], DONE);                             // mov edx,1234h ; out dx,eax
    // What the descriptor's handler answers when the native loop declines.
    cpu.io.register_write(0xb077, null, undefined, undefined, () => { traps++; cpu.reg32[0] = 0; });
    cpu.io.register_write(0x1234, null, undefined, undefined, (v: number) => { answer = v >>> 0; cpu.requestYield(); });
    cpu.enterProtectedMode({ eip: DONE, esp: STACK, gdtBase: 0, idtBase: 0 });
});
beforeEach(() => { traps = 0; });
afterAll(() => machine.dispose());

/** A cdecl call of the filter. */
const native: InflateFast = (stream, start) => {
    const esp = STACK - 12;
    [DONE, stream, start].forEach((v, i) => view.setUint32(esp + 4 * i, v, true));
    answer = -1;
    cpu.reg32.set([0xdead, 0x0c0c0c0c, 0x0d0d0d0d, SAVED[0]!, esp, SAVED[1]!, SAVED[2]!, SAVED[3]!]);
    cpu.instruction_pointer[0] = filter;
    runGuest(cpu, () => answer >= 0);
    expect([4, 3, 5, 6, 7].map(r => cpu.reg32[r]! >>> 0)).toEqual([esp + 4, ...SAVED]);
    expect([view.getUint32(esp + 4, true), view.getUint32(esp + 8, true)]).toEqual([stream, start]);
    return answer === 1 ? "done" : answer === 2 ? "stopped" : (() => { throw new Error(`answer ${answer}`); })();
};

function run(deflated: Uint8Array, options: Partial<InflateOptions> = {}, fast: InflateFast | null = native) {
    const all = { layout: 0x20, inputStep: 0x8000, outputStep: 0x10000, ...options };
    filter = FILTERS + 16 * all.layout;
    return inflateWith(mem, PLACES, deflated, all, fast);
}

let seed = 1;
const random = (n: number) => Math.floor((seed = Math.imul(seed, 48271) & 0x7fffffff) / 0x80000000 * n);
/** Bytes with literals of many kinds and matches of every length and distance. */
function sample(bytes: number, alphabet: number): Uint8Array {
    const data = new Uint8Array(bytes);
    for (let at = 0; at < bytes;) {
        const length = Math.min(bytes - at, random(3) ? 1 + random(12) : 3 + random(400));
        const distance = random(3) ? 1 + random(12) : 1 + random(32768);
        const copy = distance <= at && random(4) !== 0;
        for (let i = 0; i < length; i++, at++) data[at] = copy ? data[at - distance]! : random(alphabet) * random(3);
    }
    return data;
}
const { Z_FIXED, Z_HUFFMAN_ONLY, Z_RLE, Z_DEFAULT_STRATEGY } = constants;

test("every kind of stream comes out as it went in, in every layout of the state", () => {
    let fast = 0, slow = 0;
    for (const [i, strategy] of [Z_DEFAULT_STRATEGY, Z_FIXED, Z_HUFFMAN_ONLY, Z_RLE, Z_DEFAULT_STRATEGY].entries()) {
        for (const level of [1, 6, 9]) {
            const data = sample(150_000 + random(50_000), [256, 20, 120, 4, 90][i]!);
            const result = run(deflateRawSync(data, { level, strategy }), { layout: LAYOUTS[(i + level) % 4]! });
            expect(result.error).toBeNull();
            expect(Buffer.compare(result.output, data)).toBe(0);
            fast += result.fastBytes;
            slow += result.slowSymbols;
        }
    }
    expect(traps).toBe(0);
    // The end of each block, and where a call of inflate() has less than 258 bytes of room.
    expect(fast).toBeGreaterThan(2_000_000);
    expect(slow).toBeLessThan(15_000);
});

test("matches reach back into the window, also over its end", () => {
    const data = sample(260_000, 60);
    const deflated = deflateRawSync(data, { level: 9 });
    for (const outputStep of [259, 700, 5000, 32768, 40000]) {
        const result = run(deflated, { outputStep, inputStep: 100 + random(5000), layout: 0x28 });
        expect(result.error).toBeNull();
        expect(Buffer.compare(result.output, data)).toBe(0);
        expect(result.fastBytes).toBeGreaterThan(outputStep < 5000 ? 0 : 200_000);
    }
});

test("one call takes 256 KB at most", () => {
    const data = new Uint8Array(1_500_000).fill(0x61);
    const result = run(deflateRawSync(data), { outputStep: data.length });
    expect(Buffer.compare(result.output, data)).toBe(0);
    expect(result.fastCalls).toBeGreaterThanOrEqual(6);
    const long = sample(700_000, 256);
    const incompressible = run(deflateRawSync(long, { strategy: Z_HUFFMAN_ONLY }), { outputStep: long.length, inputStep: 0x60000 });
    expect(Buffer.compare(incompressible.output, long)).toBe(0);
});

/** One block with the fixed codes, written by hand: literals, then what `bad` writes, then more literals. */
function fixedBlock(before: number, bad: (code: (value: number, bits: number) => void) => void): Uint8Array {
    const bits: number[] = [1, 1, 0], code = (value: number, n: number) => { while (n--) bits.push((value >> n) & 1); };
    const literals = (n: number) => { while (n--) code(0x30 + random(144), 8); };
    literals(before);
    bad(code);
    literals(400);
    code(0, 7);
    const bytes = new Uint8Array((bits.length + 7) >> 3);
    bits.forEach((bit, i) => { bytes[i >> 3]! |= bit << (i & 7); });
    return bytes;
}

test("each error that a symbol can be is found where it stands", () => {
    const LENGTH_3 = 0b0000001;
    const cases: Array<[string, (code: (value: number, bits: number) => void) => void]> = [
        ["invalid literal/length code", code => code(0xc6, 8)],
        ["invalid literal/length code", code => code(0xc7, 8)],
        ["invalid distance code", code => { code(LENGTH_3, 7); code(30, 5); }],
        ["invalid distance code", code => { code(LENGTH_3, 7); code(31, 5); }],
        // 24577 and more, while a few hundred bytes are out.
        ["invalid distance too far back", code => { code(LENGTH_3, 7); code(29, 5); code(0, 13); }],
    ];
    for (const [error, bad] of cases) {
        for (const layout of LAYOUTS) {
            const before = 300 + random(300), deflated = fixedBlock(before, bad), options = { outputStep: 2000, layout };
            const expected = run(deflated, options, null), result = run(deflated, options);
            expect([error, expected.error, result.error]).toEqual([error, error, error]);
            expect([expected.output.length, result.output.length]).toEqual([before, before]);
            expect(Buffer.compare(result.output, expected.output)).toBe(0);
            expect(result.fastBytes).toBe(before);
        }
    }
});

// Which errors come up here depends on the streams that the runtime's zlib writes: the test above has each of them.
test("a damaged stream stops where zlib's own steps stop, with the same bytes before", () => {
    for (let i = 0; i < 160; i++) {
        const deflated = Uint8Array.from(deflateRawSync(sample(6000, 80), { level: 6, strategy: i % 3 ? Z_DEFAULT_STRATEGY : Z_FIXED }));
        for (let n = 0; n < 1 + random(3); n++) deflated[random(deflated.length)]! ^= 1 << random(8);
        const options = { outputStep: 400 + random(4000), layout: LAYOUTS[i % 4]! };
        const expected = run(deflated, options, null), result = run(deflated, options);
        expect(result.error).toBe(expected.error);
        expect(Buffer.compare(result.output, expected.output)).toBe(0);
    }
});

test("tables, a window and a state that make no sense are left to the original", () => {
    const deflated = deflateRawSync(sample(3000, 80)), stream = PLACES.stream, set = (a: number, v: number) => view.setUint32(a, v, true);
    const once = (change: () => void) => {
        let first = "";
        try {
            run(deflated, { layout: 0x20 }, (s, start) => {
                change();
                const before = mem.slice(PLACES.output, PLACES.output + 3000);
                first = native(s, start) + (Buffer.compare(before, mem.subarray(PLACES.output, PLACES.output + 3000)) ? " after writing" : "");
                throw new Error("enough");
            });
        } catch (e) { expect((e as Error).message).toBe("enough"); }
        return [first, traps];
    };
    const field = (n: number) => PLACES.state + 0x20 + n;
    expect(once(() => undefined)).toEqual(["done after writing", 0]);
    // inflate() of a whole stream in one call never makes a window. Some releases leave the other fields as they came from the heap.
    expect(once(() => [0, 0, 0x81726354, 0xffffff00].forEach((v, i) => set(field(4 * i), v)))).toEqual(["done after writing", 0]);
    // The original runs without a trap where nothing but the next symbol is wrong.
    expect(once(() => mem.fill(0xff, PLACES.lengths, PLACES.lengths + 4096))).toEqual(["stopped", 0]);
    expect(once(() => { mem.fill(0, PLACES.lengths, PLACES.lengths + 4096); for (let i = 0; i < 512; i++) set(PLACES.lengths + 4 * i, (1024 << 16) | 0x0909); })).toEqual(["stopped", 0]);
    // Two levels and extra bits of 15 each, twice: more than the bits that were read.
    expect(once(() => {
        mem.fill(0, PLACES.input, PLACES.input + 6000);
        [100, 0].forEach((v, i) => set(field(4 + 4 * i), v));
        [0, 0].forEach((v, i) => set(field(16 + 4 * i), v));
        for (const [table, value] of [[PLACES.lengths, 3], [PLACES.distances, 1]] as const) {
            for (let i = 0; i < 1024; i++) set(table + 4 * i, i < 512 ? (512 << 16) | 0x0f01 : (value << 16) | 0x0f1f);
        }
    })).toEqual(["stopped", 0]);
    const declined: Array<() => void> = [
        () => set(stream + 28, 0), () => set(stream + 28, 0xfffffff0), () => set(stream, RAM - 4), () => set(stream + 12, 0x1000),
        () => set(field(0), 100), () => set(field(12), RAM - 100), () => set(field(20), 40), () => set(field(36), 8), () => set(field(44), 20),
        () => set(field(48), 20), () => set(stream + 4, 5), () => set(stream + 16, 257),
        // Translated code where the output goes: the host has to see that store.
        () => { host[storeMap + (PLACES.output >>> 12)] = 1; },
    ];
    for (const [i, change] of declined.entries()) {
        const inWindow = i === 4 || i === 5;
        expect([i, ...once(() => { if (inWindow) set(field(4), 200); change(); })]).toEqual([i, "stopped", i + 1]);
    }
    host[storeMap + (PLACES.output >>> 12)] = 0;
});

/** The first instructions as compilers have written them: up to the load of the last field. */
const BUILDS = {
    "Visual C++ 2005, 1.2.1": { layout: 0x20, prologue: 5, code: "83ec3c535556578b4c24508b411c8b51048b58308b2983ed018d542afb895424148b710c8b49108bd12b54245483ee0103d68d8c31fffeffff895424388b5020894c242c8b4824895424288b5028894c243c8b482c895424448b5044894c24408b484889542420894c24248b484cba01000000d3e28b4850894424188b7834" },
    "GCC 3, 1.2.1": { layout: 0x20, prologue: 7, code: "5557565383ec408b5c24548b5424548b7424588b6b1c8b4a048b5a10896c243c8b2a29de4d89ef01cf8b4c243c83ef05897c24388b7a0c4f89f829f08db43bfffeffff8b5c243c894424348b41248b5320897424308b4c243c894424288b74243c8954242c8b512c8b5e28895424208b54243c895c24248b42448b5a308b72348944241cb8010000008b4a48894c24188b4a4c89c2d3e289d18b54243c498b4a50" },
    "Visual C++ 2005, 1.2.3": { layout: 0x28, prologue: 5, code: "83ec3c535556578b4c24508b411c8b51048b58388b2983ed018d542afb895424148b710c8b49108bd12b54245483ee0103d68d8c31fffeffff895424388b5028894c242c8b482c895424288b5030894c243c8b4834895424448b504c894c24408b485089542420894c24248b4854ba01000000d3e28b4858894424188b783c" },
    "Visual C++ 2013, 1.2.8": { layout: 0x28, prologue: 6, code: "558bec83ec3c8b55085356578b4a1c8b1a8b42044b8b720c83c0fb03c38b793c8945d04e8b42108bd02b550c05fffeffff03c6894df48945cc03d68b41288945d88b412c8945c48b41308945e88b41348945d48b414c8945e08b41508945dcb8010000008945f08945ec8b45f48955c88b51388b4954d365f08b48588b45ec" },
};
const AT = 0x40;
function code(hex: string): Uint8Array {
    const bytes = new Uint8Array(0xa00).fill(0xcc);
    bytes.set(Buffer.from(hex, "hex"), AT);
    return bytes;
}

test("inflate_fast is found by its messages, its argument and the fields that it loads", () => {
    for (const [name, build] of Object.entries(BUILDS)) {
        const bytes = code(build.code), messages = [[0x30, 0x400], [0x410], [0x430]];
        expect([name, findInflateFast(bytes, messages, [0x900])]).toEqual([name, AT]);
        expect([stateLayout(bytes, AT), prologueLength(bytes, AT)]).toEqual([build.layout, build.prologue]);
        // inflate() and inflateBack() name "invalid block type" as well.
        expect(findInflateFast(bytes, messages, [0x420])).toBe(-1);
        expect(findInflateFast(bytes, [[0x400], [0x410], []], [])).toBe(-1);
        expect(findInflateFast(bytes, [[0x400], [0x410], [0x900]], [])).toBe(-1);
        // The stream comes in a register: the first load from the stack is of something else.
        const other = code(build.code), load = AT + build.prologue + other.subarray(AT + build.prologue).findIndex((b, i, rest) => b === 0x8b && [0x4c, 0x5c, 0x55].includes(rest[i + 1]!));
        other[load + (other[load + 1] === 0x55 ? 2 : 3)]! += 4;
        expect(findInflateFast(other, messages, [])).toBe(-1);
        // One of the fields is somewhere else.
        const moved = code(build.code);
        for (let i = AT; i < AT + 0xb0; i++) if (moved[i] === 0x8b && (moved[i + 1]! & 0xc0) === 0x40 && moved[i + 2] === build.layout + 36) moved[i + 2]! += 2;
        expect(findInflateFast(moved, messages, [])).toBe(-1);
    }
});
