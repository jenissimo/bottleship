/** A draw uploads the float constants its vertex shader reads; the shader must find each of them in the packed block. */
import { afterEach, describe, expect, test } from "bun:test";
import { compileVertexShader, linkProgram } from "../../src/worker/backends/webgpu/d3d9/shader/index";
import { Op, RegType } from "../../src/worker/backends/webgpu/d3d9/shader/sm-enums";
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

/** vs_1_1: oPos = v0 * matrix at `matrix`, then r0 = the sum of `reads`, written to oD0. */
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

    test("is not used where it saves nothing or the shader can read any register", () => {
        expect(shader(0, [4]).analysis.packedConstants).toBeNull();
        expect(shader(0, [70], [], true).analysis.packedConstants).toBeNull();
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

const validator = probeOfflineWgslValidator();
if (process.env.BS_REQUIRE_WGSL_VALIDATOR === "1" && !validator.available) throw new Error("the WGSL validator is required");
test.skipIf(!validator.available)("the packed shader is valid WGSL", () => {
    expect(validateWgslOffline(link(shader(8, [70, 90], [9]), true, true), validator)).toMatchObject({ status: "passed" });
});

describe("the capture of a render twin", () => {
    const FLOATS = 1024;
    function twin(vs: ReturnType<typeof shader>, { cached = true, role = "render" } = {}) {
        const made = captureFixture(), { d, frame } = made;
        if (cached) delete d.bankHashCacheFor;
        const blocks = FLOATS / 16;
        Object.assign(d, {
            role, getActiveVsShader: () => vs,
            vsBankHash: { h1: new Uint32Array(blocks), h2: new Uint32Array(blocks), valid: new Uint8Array(blocks) },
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

    test("stays whole on a device without a twin", () => {
        const { draw, constants } = twin(shader(8, [70, 90]), { role: "both" });
        expect(constants(draw())).toEqual(Array.from({ length: 91 }, (_, i) => i + 0.5));
    });
});