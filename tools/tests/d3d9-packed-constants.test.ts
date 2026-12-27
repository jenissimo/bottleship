/** A draw uploads the float constants its shaders read; each shader must find every one of them in its packed block. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { compilePixelShader, compileVertexShader, linkProgram } from "../../src/worker/backends/webgpu/d3d9/shader/index";
import { Op, RegType } from "../../src/worker/backends/webgpu/d3d9/shader/sm-enums";
import { D3D9BackendExecutor } from "../../src/worker/backends/webgpu/d3d9/d3d9-backend-executor";
import { RenderFrame } from "../../src/worker/backends/webgpu/render-frame";
import { probeOfflineWgslValidator, validateWgslOffline } from "../d3d9-parity/wgsl-validator";
import { captureFixture } from "./helpers/d3d9-capture-fixture";
import { useProcessTestTimeout } from "./helpers/process-test-timeout";
useProcessTestTimeout();

const flags = globalThis as { __d3d9ConstOnlyCapture?: boolean; __d3d9VerifyConstOnlyCapture?: boolean };
afterEach(() => { delete flags.__d3d9ConstOnlyCapture; delete flags.__d3d9VerifyConstOnlyCapture; });

const reg = (type: number, num: number): number => (((type & 7) << 28) | (((type >>> 3) & 3) << 11) | num) >>> 0;
const dst = (type: number, num: number, mask = 0xF): number => (reg(type, num) | (mask << 16)) >>> 0;
const src = (type: number, num: number, relative = false): number => (reg(type, num) | (0xE4 << 16) | (relative ? 1 << 13 : 0)) >>> 0;
const c = (num: number): number => src(RegType.CONST, num);
const DECL = [{ stream: 0, offset: 0, type: 3, usage: 0, usageIndex: 0 }];

/** vs_1_1: oPos = v0 * matrix at `matrix`, then r0 = the sum of `reads`, written to oD0.
 *  With `relative`, the first of them is c[a0.x + n]. */
function shader(matrix: number, reads: number[], defined: number[] = [], relative = false) {
    return compileVertexShader(new Uint32Array([
        0xFFFE0101,
        Op.DCL, 0x80000000, dst(RegType.INPUT, 0),
        ...defined.flatMap((num, i) => [Op.DEF, dst(RegType.CONST, num), 0x3F800000 + i, 0, 0, 0]),
        ...(relative ? [Op.MOV, dst(RegType.ADDR, 0, 1), src(RegType.INPUT, 0)] : []),
        Op.M4x4, dst(RegType.RASTOUT, 0), src(RegType.INPUT, 0), c(matrix),
        Op.MOV, dst(RegType.TEMP, 0), src(RegType.CONST, reads[0]!, relative),
        ...reads.slice(1).flatMap(num => [Op.ADD, dst(RegType.TEMP, 0), src(RegType.TEMP, 0), c(num)]),
        Op.MOV, dst(RegType.ATTROUT, 0), src(RegType.TEMP, 0),
        0xFFFF,
    ]));
}

/** ps_2_0: r0 = the sum of `reads`, written to oC0. */
function pixelShader(reads: number[], defined: number[] = []) {
    const op = (code: number, ...args: number[]): number[] => [(code | args.length << 24) >>> 0, ...args];
    return compilePixelShader(new Uint32Array([
        0xFFFF0200,
        ...defined.flatMap((num, i) => op(Op.DEF, dst(RegType.CONST, num), 0x3F800000 + i, 0, 0, 0)),
        ...op(Op.MOV, dst(RegType.TEMP, 0), c(reads[0]!)),
        ...reads.slice(1).flatMap(num => op(Op.ADD, dst(RegType.TEMP, 0), src(RegType.TEMP, 0), c(num))),
        ...op(Op.MOV, dst(RegType.COLOROUT, 0), src(RegType.TEMP, 0)),
        0xFFFF,
    ]));
}

const linkPixel = (ps: ReturnType<typeof pixelShader>, packed: boolean) => linkProgram({
    vs: shader(0, [4]), ps, declElements: DECL, streamStride: 16,
    packedPixelConstants: packed ? ps.analysis.packedConstants : null,
}).wgsl;

const link = (vs: ReturnType<typeof shader>, packed: boolean, clipPlanes = false) => linkProgram({
    vs, ps: null, declElements: DECL, streamStride: 16, clipPlanes, depthBias: true,
    packedConstants: packed ? vs.analysis.packedConstants : null,
}).wgsl;

describe("the packed layout", () => {
    test("holds the registers read, without those the shader defines, and every row of a matrix", () => {
        const { packedConstants: packed, constantCount } = shader(8, [70, 71, 90], [71, 9]).analysis;
        expect(constantCount).toBe(91);
        expect([...packed!.slots]).toEqual([[8, 0], [10, 1], [11, 2], [70, 3], [90, 4]]);
        expect([...packed!.runs]).toEqual([8, 1, 10, 2, 70, 1, 90, 1]);
        expect([...packed!.blocks]).toEqual([2, 17, 22]);
    });

    test("is not used where it saves nothing", () => {
        expect(shader(0, [4]).analysis.packedConstants).toBeNull();
    });

    test("leaves what the shader reads by relative address to the pages", () => {
        const { packedConstants: packed } = shader(8, [120, 70], [], true).analysis;
        expect([...packed!.slots.keys()]).toEqual([8, 9, 10, 11, 70]);
        expect(packed!.paged).toBe(true);
        expect(packed!.id).not.toBe(shader(8, [70]).analysis.packedConstants!.id);
    });

    test("names equal layouts alike, and others apart", () => {
        const id = (matrix: number, reads: number[]) => shader(matrix, reads).analysis.packedConstants!.id;
        expect(id(8, [70])).toBe(id(8, [70, 70]));
        expect(id(8, [70])).not.toBe(id(8, [71]));
        expect(id(8, [70])).not.toBe(id(4, [70]));
    });
});

test("the packed shader is the whole one with every constant at its new place", () => {
    let seed = 7;
    const random = (n: number): number => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0, (seed >>> 8) % n);
    for (let round = 0; round < 60; round++) {
        const vs = shader(random(90), Array.from({ length: 1 + random(8) }, () => random(96)), [random(96)]);
        const { packedConstants: packed, constantCount } = vs.analysis;
        if (!packed) continue;
        const registers = [...packed.slots.keys()], clipPlanes = round % 2 === 1;
        // The hidden vectors (pixel centre, point size, clip planes) follow the constants in both.
        const whole = link(vs, true, clipPlanes)
            .replace(/vsc\.c\[(\d+)\]/g, (_, at) => `vsc.c[${registers[+at] ?? +at - packed.count + constantCount}]`)
            .replace(`array<vec4<f32>, ${packed.count + (clipPlanes ? 8 : 2)}>`, `array<vec4<f32>, ${constantCount + (clipPlanes ? 8 : 2)}>`);
        expect(whole).toBe(link(vs, false, clipPlanes));
    }
});

test("the same holds for a pixel shader", () => {
    let seed = 11;
    const random = (n: number): number => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0, (seed >>> 8) % n);
    let packedRounds = 0;
    for (let round = 0; round < 60; round++) {
        const ps = pixelShader(Array.from({ length: 1 + random(6) }, () => random(32)), [random(32)]);
        const { packedConstants: packed, constantCount } = ps.analysis;
        if (!packed) continue;
        packedRounds++;
        const registers = [...packed.slots.keys()];
        const whole = linkPixel(ps, true)
            .replace(/psc\.c\[(\d+)\]/g, (_, at) => `psc.c[${registers[+at]}]`)
            .replace(`struct PsUniforms { c: array<vec4<f32>, ${Math.max(1, packed.count)}>`, `struct PsUniforms { c: array<vec4<f32>, ${constantCount}>`);
        expect(whole).toBe(linkPixel(ps, false));
    }
    expect(packedRounds).toBeGreaterThan(40);
});

const validator = probeOfflineWgslValidator();
if (process.env.BS_REQUIRE_WGSL_VALIDATOR === "1" && !validator.available) throw new Error("the WGSL validator is required");
test.skipIf(!validator.available)("the packed shader is valid WGSL", () => {
    expect(validateWgslOffline(link(shader(8, [70, 90], [9]), true, true), validator)).toMatchObject({ status: "passed" });
    expect(validateWgslOffline(link(shader(8, [120, 70, 9], [9, 121], true), true, true), validator)).toMatchObject({ status: "passed" });
    expect(validateWgslOffline(linkPixel(pixelShader([9, 30], [9]), true), validator)).toMatchObject({ status: "passed" });
    expect(validateWgslOffline(linkPixel(pixelShader([9], [9]), true), validator)).toMatchObject({ status: "passed" });
});

test("a relative read goes to the pages, still over the whole bank, and still sees what the shader defines", () => {
    const wgsl = link(shader(8, [120, 70, 9], [9, 121], true), true);
    expect(wgsl).toContain("vsBank(clamp(a0[0] + 120, 0, 255))");
    expect(wgsl).toContain("(clamp(a0[0] + 120, 0, 255)) == 121)");
    expect(wgsl).toContain("vsc.c[3]"); // c70, the fourth register read by number: c9 is the shader's own
    expect(wgsl).toMatch(/struct VsUniforms \{ c: array<vec4<f32>, 6>, pages: array<vec4<u32>, 4>, \}/);
});

describe("the capture of a render twin", () => {
    const FLOATS = 1024;
    function twin(vs: ReturnType<typeof shader>, { cached = true, role = "render", pages = true } = {}) {
        const made = captureFixture(), { d, frame } = made;
        if (cached) delete d.bankHashCacheFor;
        const blocks = FLOATS / 16;
        Object.assign(d, {
            role, getActiveVsShader: () => vs, backendExecutor: { bindsBankPages: () => pages },
            vsBankHash: { h1: new Uint32Array(blocks), h2: new Uint32Array(blocks), valid: new Uint8Array(blocks), changedPages: 0xFFFF },
            psBankHash: { h1: new Uint32Array(56), h2: new Uint32Array(56), valid: new Uint8Array(56) },
        });
        const set = (register: number, value: number): void => {
            d.vsConstants.fill(value, register * 4, register * 4 + 4);
            d.invalidateBankBlocks(d.vsConstantBits, register * 4, 4);
            d.vsConstantsVersion++;
        };
        for (let register = 0; register < 256; register++) set(register, register + 0.5);
        const draw = () => frame.drawStates[d.captureDrawState()]!;
        /** First lane of every vector before the hidden ones. */
        const constants = (state: { vsConst: Float32Array; vsLen: number }) =>
            Array.from({ length: state.vsLen / 4 - 2 }, (_, i) => state.vsConst[i * 4]!);
        return { ...made, set, draw, constants };
    }

    for (const cached of [true, false]) test(`carries what the shader reads, block hashes ${cached ? "on" : "off"}`, () => {
        const { set, draw, constants } = twin(shader(8, [70, 90], [9]), { cached });
        const first = draw();
        expect(constants(first)).toEqual([8.5, 10.5, 11.5, 70.5, 90.5]);
        const key = first.vsVersion;
        set(90, 1);
        const second = draw();
        expect(constants(second)).toEqual([8.5, 10.5, 11.5, 70.5, 1]);
        expect(second.vsVersion).not.toBe(key);
        expect(constants(first)).toEqual([8.5, 10.5, 11.5, 70.5, 90.5]);
        set(90, 90.5);
        expect(draw().vsVersion).toBe(key!);
        set(40, 1); // far from anything read
        expect(draw().vsVersion).toBe(key!);
    });

    describe("of a pixel shader", () => {
        function pixelTwin(ps: ReturnType<typeof pixelShader>, role = "render") {
            const made = twin(shader(0, [4]), { role }), { d, frame } = made;
            d.getActivePsShader = () => ps;
            const set = (register: number, value: number): void => {
                d.psConstants.fill(value, register * 4, register * 4 + 4);
                d.invalidateBankBlocks(d.psConstantBits, register * 4, 4);
                d.psConstantsVersion++;
            };
            for (let register = 0; register < 224; register++) set(register, register + 0.5);
            const draw = () => frame.drawStates[d.captureDrawState()]!;
            /** First lane of `count` vectors from the start of the block. */
            const lanes = (state: { psConst: Float32Array }, count: number) => Array.from({ length: count }, (_, i) => state.psConst[i * 4]!);
            return { ...made, set, draw, lanes };
        }
        const FOG = 8;

        for (const constantsOnly of [true, false]) test(`carries what it reads, short path ${constantsOnly}`, () => {
            flags.__d3d9ConstOnlyCapture = constantsOnly;
            flags.__d3d9VerifyConstOnlyCapture = constantsOnly;
            const { set, draw, lanes } = pixelTwin(pixelShader([3, 20, 21, 22, 23, 9], [9]));
            const first = draw(), key = first.psVersion;
            expect(first.psLen).toBe(5 * 4 + FOG);
            expect(lanes(first, 5)).toEqual([3.5, 20.5, 21.5, 22.5, 23.5]);
            set(20, 1);
            const second = draw();
            expect(lanes(second, 5)).toEqual([3.5, 1, 21.5, 22.5, 23.5]);
            expect(second.psVersion).not.toBe(key);
            expect(lanes(first, 5)).toEqual([3.5, 20.5, 21.5, 22.5, 23.5]);
            set(20, 20.5);
            set(12, 1); // far from anything read
            expect(draw().psVersion).toBe(key);
        });

        test("puts the integer and boolean banks behind them", () => {
            const ps = pixelShader([3, 20]);
            const { d, draw, lanes } = pixelTwin({ ...ps, analysis: { ...ps.analysis, readsIntegerBooleanBank: true } });
            d.psIntegerBits.set([7, 8, 9]);
            d.psBooleanMask = 5;
            const state = draw();
            expect(lanes(state, 2)).toEqual([3.5, 20.5]);
            expect([...state.psBits.subarray(8, 11)]).toEqual([7, 8, 9]);
            expect(state.psBits[8 + 64]).toBe(5);
            expect(state.psLen).toBe(8 + 68 + FOG);
        });

        test("holds one zero vector when all it reads is its own", () => {
            const { frame, draw } = pixelTwin(pixelShader([9], [9]));
            frame.takePixelBlock({} as never, 64);
            (frame as unknown as { pixelBlocks: { psConst: Float32Array }[] }).pixelBlocks[0]!.psConst.fill(3);
            frame.reset();
            const state = draw();
            expect(state.psLen).toBe(4 + FOG);
            expect([...state.psConst.subarray(0, 4)]).toEqual([0, 0, 0, 0]);
        });

        test("stays whole on a device without a twin", () => {
            const { draw, lanes } = pixelTwin(pixelShader([3, 20]), "both"), state = draw();
            expect(state.psLen).toBe(21 * 4 + FOG);
            expect(lanes(state, 21)).toEqual(Array.from({ length: 21 }, (_, i) => i + 0.5));
        });
    });

    test("tells equal words of different layouts apart", () => {
        const at = (matrix: number, reads: number[]) => {
            const { set, draw } = twin(shader(matrix, reads));
            for (let register = 0; register < 256; register++) set(register, 1);
            return draw();
        };
        const a = at(8, [70]), b = at(12, [70]);
        expect([...a.vsBits.subarray(0, a.vsLen)]).toEqual([...b.vsBits.subarray(0, b.vsLen)]);
        expect(a.vsVersion).not.toBe(b.vsVersion);
    });

    test("is the same when only constants changed since the draw before", () => {
        flags.__d3d9ConstOnlyCapture = true;
        flags.__d3d9VerifyConstOnlyCapture = true; // throws where the short path differs
        const { set, draw, constants } = twin(shader(8, [70, 90]));
        for (let i = 0; i < 8; i++) { set([8, 40, 70, 90][i % 4]!, i); draw(); }
        expect(constants(draw())).toEqual([4, 9.5, 10.5, 11.5, 6, 7]);
    });

    const SKINNED = shader(8, [120, 70], [], true);
    /** First lane of every register, as a relative read of this draw finds it. */
    const bankOf = (frame: RenderFrame, state: { vsBits: Uint32Array; vsLen: number }) => {
        const pages = new Float32Array(frame.bankPages.buffer), table = state.vsBits.subarray(state.vsLen - 16, state.vsLen);
        return Array.from({ length: 256 }, (_, register) => pages[table[register >> 4]! * 64 + (register & 15) * 4]!);
    };

    for (const cached of [true, false]) for (const constantsOnly of [true, false])
        test(`every draw finds the whole bank as it was: block hashes ${cached}, short path ${constantsOnly}`, () => {
            flags.__d3d9ConstOnlyCapture = constantsOnly;
            flags.__d3d9VerifyConstOnlyCapture = constantsOnly;
            const { d, frame, set } = twin(SKINNED, { cached });
            let seed = 99;
            const random = (n: number): number => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0, (seed >>> 8) % n);
            for (let round = 0; round < 3; round++) {
                const expected: [number, number[]][] = [];
                for (let i = 0; i < 60; i++) {
                    for (let writes = random(4); writes > 0; writes--) {
                        const from = random(256);
                        for (let register = from; register < Math.min(256, from + 1 + random(20)); register++) set(register, random(1000));
                    }
                    expected.push([d.captureDrawState(), Array.from({ length: 256 }, (_, register) => d.vsConstants[register * 4])]);
                }
                for (const [index, bank] of expected) expect(bankOf(frame, frame.drawStates[index]!)).toEqual(bank);
                expect(frame.bankPageCount).toBeLessThan(60 * 5);
                set(random(256), -1 - round); // written after the last draw of a frame, read in the next
                frame.reset(); d.lastCaptureIndex = -1;
            }
        });

    test("a draw takes along only the pages written since the one before", () => {
        const { d, frame, set, draw } = twin(SKINNED);
        const key = draw().vsVersion;
        expect(frame.bankPageCount).toBe(16);
        d.pipelineStateGeneration++;
        expect(draw().vsVersion).toBe(key!);
        for (let register = 120; register < 132; register++) set(register, 5);
        expect(draw().vsVersion).not.toBe(key);
        expect(frame.bankPageCount).toBe(18);
    });

    test("takes the whole bank where vertex shaders cannot have storage buffers", () => {
        const { draw, constants } = twin(SKINNED, { pages: false });
        expect(constants(draw())).toEqual(Array.from({ length: 256 }, (_, i) => i + 0.5));
    });

    test("stays whole on a device without a twin", () => {
        const { draw, constants } = twin(shader(8, [70, 90]), { role: "both" });
        expect(constants(draw())).toEqual(Array.from({ length: 91 }, (_, i) => i + 0.5));
    });
});
describe("the pages of a frame on the card", () => {
    const globals = globalThis as { GPUBufferUsage?: unknown };
    function executor(limits: Record<string, number>) {
        const buffers: { size: number; destroyed: boolean }[] = [], writes: { buffer: unknown; words: number[] }[] = [];
        const device = {
            limits,
            createBuffer: ({ size }: { size: number }) => {
                const buffer = { size, destroyed: false, destroy() { buffer.destroyed = true; } };
                buffers.push(buffer);
                return buffer;
            },
        };
        const queue = { writeBuffer: (buffer: unknown, _at: number, data: Uint32Array, from: number, count: number) => writes.push({ buffer, words: [...data.subarray(from, from + count)] }) };
        const e: any = Object.create(D3D9BackendExecutor.prototype);
        Object.assign(e, { backend: { getDevice: () => device }, bankPagesBuffer: null, bankPagesDevice: null, bankPagesBound: false });
        return { e, buffers, writes, upload: (frame: RenderFrame): boolean => e.uploadBankPages(device, queue, frame) };
    }
    const frameOf = (draws: number): RenderFrame => {
        const frame = new RenderFrame(), bank = new Uint32Array(1024), out = new Uint32Array(16);
        for (let i = 0; i < draws; i++) { bank.fill(i + 1); frame.captureBankPages(bank, 0xFFFF, out, 0); }
        return frame;
    };
    const saved = globals.GPUBufferUsage;
    beforeEach(() => { globals.GPUBufferUsage = { STORAGE: 128, COPY_DST: 8 }; });
    afterEach(() => { globals.GPUBufferUsage = saved; });

    test("are written before the draws, into a buffer that groups must be rebuilt for when it grows", () => {
        const { buffers, writes, upload } = executor({ maxStorageBuffersPerShaderStage: 8 });
        expect(upload(new RenderFrame())).toBe(true); // the layout names the buffer even without a page
        expect(writes).toEqual([]);
        expect(upload(frameOf(1))).toBe(false);
        expect(writes.at(-1)).toEqual({ buffer: buffers[0], words: Array(1024).fill(1) });
        expect(upload(frameOf(3))).toBe(true);
        expect(buffers.map(b => b.destroyed)).toEqual([true, false]);
        expect(writes.at(-1)).toEqual({ buffer: buffers[1], words: [1, 2, 3].flatMap(v => Array(1024).fill(v)) });
    });

    test("need storage buffers in the vertex stage", () => {
        for (const limits of [{ maxStorageBuffersPerShaderStage: 0 }, { maxStorageBuffersPerShaderStage: 8, maxStorageBuffersInVertexStage: 0 }]) {
            const { e, buffers, upload } = executor(limits);
            expect(e.bindsBankPages()).toBe(false);
            expect(upload(frameOf(1))).toBe(false);
            expect(buffers).toEqual([]);
        }
    });
});