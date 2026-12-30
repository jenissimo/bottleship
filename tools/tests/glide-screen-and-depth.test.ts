/** Where a Glide vertex lands on the screen, what depth it gets, and what grBufferClear reaches. */
import { describe, expect, test } from "bun:test";
import { cullModeToGpu } from "../../src/worker/backends/webgpu/glide/glide-pipeline-factory";
import { generateGlideShader } from "../../src/worker/backends/webgpu/glide/glide-shader-generator";
import type { Legacy3DClearCommand, Legacy3DDrawCommand } from "../../src/worker/backends/webgpu/legacy3d/types";
import { gammaService } from "../../src/worker/core/gamma-service";
import { createLfbExports } from "../../src/worker/modules/glide2x/lfb";
import { probeOfflineWgslValidator, validateWgslOffline } from "../d3d9-parity/wgsl-validator";
import { glideRig } from "./helpers/glide-rig";
import { useProcessTestTimeout } from "./helpers/process-test-timeout";
useProcessTestTimeout();

const LEQUAL = 3, ALWAYS = 7;
const Z_BUFFER = 1, W_BUFFER = 2, Z_AGAINST_BIAS = 3;
const VERTEX = 0x100;

interface Vertex { x?: number; y?: number; ooz?: number; oow?: number; red?: number }

function setUp(process?: unknown) {
    const rig = glideRig(process);
    const { context, view, call } = rig, stream = context.stream;
    const place = ({ x = 0, y = 0, ooz = 0, oow = 1, red = 0 }: Vertex, at = VERTEX) => {
        // GrVertex: x, y, z, r, g, b, ooz, a, oow
        [x, y, 0, red, 0, 0, ooz, 255, oow].forEach((value, i) => view.setFloat32(at + i * 4, value, true));
    };
    const commands = (): Array<{ clear?: Legacy3DClearCommand; draw?: Legacy3DDrawCommand }> =>
        Array.from({ length: stream.commandCount }, (_, i) => {
            const clear = stream.getClearCommand(i);
            return clear ? { clear } : { draw: stream.getDrawCommand(i)! };
        });
    const vertex = (index: number) => {
        const v = { x: 0, y: 0, z: 0, u: 0, v: 0, q: 0, color: 0 };
        stream.readVertex(index, v);
        return v;
    };
    return {
        ...rig, place, commands, vertex,
        /** Draws one vertex three times and gives the command and the vertex the renderer gets. */
        drawn(v: Vertex) {
            place(v);
            call("grDrawTriangle", VERTEX, VERTEX, VERTEX);
            const draw = commands().at(-1)!.draw!;
            return { draw, vertex: vertex(draw.firstVertex) };
        },
    };
}

describe("a vertex on the screen", () => {
    test("counts modulo 4096: a title snaps coordinates by adding 3 << 18", () => {
        const { drawn } = setUp(), snap = 3 << 18;
        const at = (x: number, y: number) => { const { vertex } = drawn({ x, y }); return [vertex.x, vertex.y]; };
        expect(at(snap + 366.8125, snap + 53.25)).toEqual([366.8125, 53.25]);
        expect(at(snap - 3, snap + 0)).toEqual([-3, 0]);
        expect(at(100.5, -12)).toEqual([100.5, -12]);
        expect(at(2047.5, -2048)).toEqual([2047.5, -2048]);
    });

    test("does not wrap around when guDrawTriangleWithClip draws it", () => {
        const { place, call, vertex } = setUp();
        place({ x: 5000, y: -3000 });
        call("guDrawTriangleWithClip", VERTEX, VERTEX, VERTEX);
        expect([vertex(0).x, vertex(0).y]).toEqual([5000, -3000]);
    });

    test("is counted from the bottom with GR_ORIGIN_LOWER_LEFT, and so are the clip window and the sign of the area", () => {
        const { drawn, call } = setUp();
        call("grClipWindow", 10, 20, 100, 200);
        call("grCullMode", 1);
        const above = drawn({ x: 5, y: 30 });
        call("grSstOrigin", 1);
        const below = drawn({ x: 5, y: 30 });
        const clip = (d: Legacy3DDrawCommand) => [d.clipX0, d.clipY0, d.clipX1, d.clipY1];
        expect([above.vertex.y, below.vertex.y]).toEqual([30, 450]);
        expect([clip(above.draw), clip(below.draw)]).toEqual([[10, 20, 100, 200], [10, 280, 100, 460]]);
        // GR_CULL_NEGATIVE: seen on the screen, the triangle that it rejects turned round.
        expect([above, below].map(({ draw }) => cullModeToGpu(draw.cullMode))).toEqual(["front", "back"]);
    });

    test("has colours from 0 to 255: 1.0 is nearly black", () => {
        const { drawn } = setUp();
        const red = (value: number) => drawn({ red: value }).vertex.color & 0xff;
        expect([red(0), red(0.5), red(1), red(2), red(255), red(300)]).toEqual([0, 0, 1, 2, 255, 255]);
    });
});

describe("the depth of a vertex", () => {
    test("is ooz with a Z buffer and 1/w with a W buffer", () => {
        const { drawn, call } = setUp();
        call("grDepthBufferMode", Z_BUFFER);
        const z = drawn({ ooz: 65535 / 4, oow: 1 / 8 });
        call("grDepthBufferMode", W_BUFFER);
        const w = drawn({ ooz: 65535 / 4, oow: 1 / 8 });
        expect([z.draw.depthFromW, z.vertex.z]).toEqual([false, 0.25]);
        expect([w.draw.depthFromW, w.vertex.z]).toEqual([true, 0.125]);
    });

    test("gets grDepthBiasLevel, a signed 16-bit number, except where the level is what is compared with", () => {
        const { drawn, call } = setUp();
        call("grDepthBufferMode", W_BUFFER);
        call("grDepthBiasLevel", 0xffff);
        call("grAlphaTestReferenceValue", 127);
        const { draw } = drawn({});
        expect([draw.depthBias, draw.alphaRef]).toEqual([-1, 127]);
        call("grDepthBiasLevel", 8);
        expect(drawn({}).draw.depthBias).toBe(8);
        call("grDepthBufferMode", Z_AGAINST_BIAS);
        expect(drawn({}).draw.depthBias).toBe(0);
    });
});

describe("grBufferClear", () => {
    test("reaches the buffers that grColorMask and grDepthMask let through", () => {
        const { call, commands } = setUp();
        call("grDepthMask", 0);
        call("grBufferClear", 0x112233, 0x44, 0xffff);
        call("grColorMask", 0, 0);
        call("grBufferClear", 0x445566, 0, 0xffff);
        call("grDepthMask", 1);
        call("grBufferClear", 0x778899, 0, 0x8000);
        expect(commands().map(c => c.clear)).toEqual([
            { color: 0x44112233, depth: 0xffff, clearColor: true, clearDepth: false },
            { color: 0x778899, depth: 0x8000, clearColor: false, clearDepth: true },
        ]);
    });

    test("keeps its place among the draws of a frame", () => {
        const { call, commands, drawn, vertex } = setUp();
        call("grDepthBufferMode", W_BUFFER);
        call("grDepthBufferFunction", LEQUAL);
        call("grDepthMask", 1);
        call("grBufferClear", 0, 0, 0xffff);
        drawn({ x: 1 });
        call("grColorMask", 0, 0);
        call("grBufferClear", 0x112233, 0, 0x4000);
        call("grColorMask", 1, 0);
        drawn({ x: 2 });

        const [first, world, second, weapon] = commands();
        expect([first!.clear?.clearDepth, world!.draw?.depthFunction, weapon!.draw?.depthFunction]).toEqual([true, LEQUAL, LEQUAL]);
        // The depth is the board's own number, whatever the buffer holds: nothing is made from w here.
        expect(second!.draw).toMatchObject({
            vertexCount: 6, useTexture: false, blendEnabled: false, alphaTestEnabled: false, fogMode: 0, cullMode: 0,
            depthTestEnabled: true, depthWriteEnabled: true, depthFunction: ALWAYS, depthFromW: false, depthBias: 0,
            colorMaskRgb: false, colorMaskAlpha: false,
        });
        const at = second!.draw!.firstVertex;
        expect([vertex(at).x, vertex(at).y, vertex(at + 2).x, vertex(at + 2).y]).toEqual([0, 0, 640, 480]);
        expect(vertex(at).z).toBeCloseTo(0x4000 / 0xffff, 6);
        expect(weapon!.draw!.depthFromW).toBe(true);
    });

    test("stays inside grClipWindow", () => {
        const { call, commands, vertex } = setUp();
        call("grClipWindow", 100, 50, 300, 200);
        call("grBufferClear", 0x112233, 0x44, 0xffff);
        const { draw } = commands()[0]!;
        expect(draw).toMatchObject({ clipX0: 100, clipY0: 50, clipX1: 300, clipY1: 200, colorMaskRgb: true, depthFunction: ALWAYS });
        expect(vertex(draw!.firstVertex).color >>> 0).toBe(0x44332211);
    });
});

test("grGammaCorrectionValue brightens the finished picture and ends with the window", () => {
    const { call, context, view } = setUp();
    const bits = (value: number) => { view.setFloat32(0, value, true); return view.getUint32(0, true); };
    const shown = (value: number) => (gammaService.captureRamp()?.red[value] ?? value / 255) * 255;
    try {
        call("grGammaCorrectionValue", bits(2));
        expect([shown(0), shown(64), shown(255)].map(Math.round)).toEqual([0, 128, 255]);
        call("grGammaCorrectionValue", bits(0));
        expect(Math.round(shown(64))).toBe(128);
        call("grSstWinClose");
        expect([context.winOpen, shown(64)]).toEqual([false, 64]);
    } finally { gammaService.restoreRamp(null); }
});

test("grLfbLock with GR_ORIGIN_LOWER_LEFT gives the bottom row first", () => {
    const SURFACE = 0x40000, INFO = 0x300, WRITE = 1, BACK = 1, MODE_565 = 0;
    const { view, context } = setUp({ allocateSurface: () => SURFACE });
    const lfb = createLfbExports(context);
    const call = (name: "grLfbLock@24" | "grLfbUnlock@8", ...args: number[]) => lfb[`_${name}`]!(null as never, null as never, args as never);
    const lock = (type: number, origin: number) => {
        view.setUint32(INFO, 20, true);
        expect(call("grLfbLock@24", type, BACK, MODE_565, origin, 0, INFO)).toBe(1);
        return { data: view.getUint32(INFO + 4, true), stride: view.getUint32(INFO + 8, true) };
    };
    const upward = lock(WRITE, 1);
    view.setUint16(upward.data, 0x1234, true);
    call("grLfbUnlock@8", WRITE, BACK);
    const { data, stride } = lock(WRITE, 0);
    expect([view.getUint16(data, true), view.getUint16(data + 479 * stride, true)]).toEqual([0, 0x1234]);
    call("grLfbUnlock@8", WRITE, BACK);
});

/** What the shader's depthOfW does, in the same steps. */
function boardDepth(w: number, bias = 0): number {
    const c = Math.min(65528, Math.max(1, w)), exponent = Math.floor(Math.log2(c));
    return Math.floor((exponent + c * 2 ** -exponent - 1) * 4096) + bias;
}

describe("the shader", () => {
    test("knows the 16-bit w of the board", () => {
        expect([1, 1.5, 2, 3, 4096, 65528, 1e9].map(w => boardDepth(w).toString(16)))
            .toEqual(["0", "800", "1000", "1800", "c000", "ffff", "ffff"]);
        const wgsl = generateGlideShader({ useTexture: false, depthFromW: true });
        expect(wgsl).toContain("(exponent + w * ldexp(1.0, -i32(exponent)) - 1.0) * 4096.0");
        expect(generateGlideShader({ useTexture: true, depthFromW: false })).not.toContain("frag_depth");
    });

    const capability = probeOfflineWgslValidator();
    test.skipIf(!capability.available)("is valid WGSL in all four variants", () => {
        for (const useTexture of [false, true]) for (const depthFromW of [false, true]) {
            const result = validateWgslOffline(generateGlideShader({ useTexture, depthFromW }), capability);
            expect(result.status, `texture ${useTexture}, depth from w ${depthFromW}: ${result.diagnostics}`).toBe("passed");
        }
    });
});
