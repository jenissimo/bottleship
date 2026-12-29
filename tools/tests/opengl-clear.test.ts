import { afterEach, describe, expect, test } from "bun:test";
import { clearShader, isWhole, OpenGLClearer } from "../../src/worker/backends/webgpu/opengl/opengl-clear";
import { OpenGLPasses, type PassTarget } from "../../src/worker/backends/webgpu/opengl/opengl-passes";
import { createBlendStencilExports } from "../../src/worker/modules/opengl32/blend-stencil";
import { createClearExports } from "../../src/worker/modules/opengl32/clear";
import * as GL from "../../src/worker/modules/opengl32/constants";
import {
    CF_CLEAR_DEPTH, CI_CLEAR_COMPONENTS, CI_CLEAR_MASK, CI_CLEAR_STENCIL, CI_CLEAR_STENCIL_MASK, CI_SCISSOR_X, CLEAR_PART, CMD_I32, createOpenGLContext, GLCommandStream,
    GLDrawCommandType,
} from "../../src/worker/modules/opengl32/context";
import { countGLPasses } from "../../src/worker/harness/cmds/gl";
import { createStateExports } from "../../src/worker/modules/opengl32/state";
import { probeOfflineWgslValidator, validateWgslOffline } from "../d3d9-parity/wgsl-validator";
import { bits, COLOR, newerContext, OUT, resetNewerContexts } from "./helpers/opengl-objects-rig";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();
afterEach(resetNewerContexts);

const C = GL.GL_COLOR_BUFFER_BIT, D = GL.GL_DEPTH_BUFFER_BIT, S = GL.GL_STENCIL_BUFFER_BIT, VALUES = 0x4000;
const EVERYWHERE = [0, 0, 0x7FFFFFFF, 0x7FFFFFFF], COLORS = [0.25, 0.5, 0.75, 1];
const validator = probeOfflineWgslValidator();

function setup() {
    const g = newerContext();
    /** What the CLEAR records say; a part only where one has it. */
    const clears = () => g.records().filter(({ type }) => type === GLDrawCommandType.CLEAR).map(({ I, F }) => ({
        mask: I[CI_CLEAR_MASK] & ~CLEAR_PART, color: [...F.subarray(0, 4)], depth: F[CF_CLEAR_DEPTH], stencil: I[CI_CLEAR_STENCIL],
        part: I[CI_CLEAR_MASK] & CLEAR_PART ? [I[CI_CLEAR_COMPONENTS], I[CI_CLEAR_STENCIL_MASK], ...I.subarray(CI_SCISSOR_X, CI_SCISSOR_X + 4)] : null,
    }));
    const last = (name: string, ...args: number[]) => { const before = clears().length; g.call(name, ...args); return clears().slice(before); };
    const values = (...numbers: number[]): number => { numbers.forEach((value, i) => g.view.setFloat32(VALUES + i * 4, value, true)); return VALUES; };
    g.call("glClearColor", ...COLORS.map(bits));
    g.call("glClearStencil", 0x185);
    return { ...g, clears, last, values };
}

describe("glClear", () => {
    for (const mode of [GL.GL_SELECT, GL.GL_FEEDBACK]) {
        for (const scissored of [false, true]) {
            test(`mode ${mode}, scissor ${scissored}: preserves the rendered frame and resumes clearing`, () => {
                const mem = new Uint8Array(4096);
                const ctx = createOpenGLContext({ getCurrentMemory: () => mem } as never);
                const api = { ...createStateExports(ctx), ...createBlendStencilExports(ctx), ...createClearExports(ctx) };
                const call = (name: string, ...args: number[]) => api[name]!(null as never, mem, args);
                const mask = C | D | S;

                // Real work before the picking pass; dropping the whole stream would hide the
                // bad clear but lose the frame just as surely.
                call("glClear", mask);
                const before = ctx.commands.i32.slice(0, ctx.commands.count * CMD_I32), clears = ctx.frameSnapshot.clearCalls;
                if (scissored) {
                    call("glScissor", 10, 20, 100, 80);
                    call("glEnable", GL.GL_SCISSOR_TEST);
                }
                call("glSelectBuffer", 32, 256);
                call("glFeedbackBuffer", 32, 0x0601 /* GL_3D */, 512);
                call("glRenderMode", mode);
                const count = ctx.commands.count;
                call("glClear", mask);
                expect(ctx.commands.count).toBe(count);
                expect(ctx.commands.i32.slice(0, before.length)).toEqual(before);
                expect(ctx.frameSnapshot.clearCalls).toBe(clears);

                call("glRenderMode", GL.GL_RENDER);
                call("glDisable", GL.GL_SCISSOR_TEST);
                call("glClear", mask);
                expect(ctx.commands.count).toBe(count + 1);
                expect(ctx.commands.i32[count * CMD_I32 + CI_CLEAR_MASK]).toBe(mask);
                expect(ctx.frameSnapshot.clearCalls).toBe(clears + 1);
            });
        }
    }

    test("of whole buffers names them and their values", () => {
        const g = setup(), whole = { color: COLORS, depth: 1, stencil: 0x185, part: null };
        expect(g.last("glClear", C | D | S)).toEqual([{ ...whole, mask: C | D | S }]);
        // Nothing has an accumulation buffer.
        expect(g.last("glClear", D | 0x200)).toEqual([{ ...whole, mask: D }]);
        expect([g.last("glClear", 0), g.error(), g.last("glClear", C | 1), g.error()]).toEqual([[], 0, [], GL.GL_INVALID_VALUE]);
    });

    test("obeys the masks of colour, depth and stencil", () => {
        const g = setup();
        g.call("glColorMask", 1, 0, 0, 1);
        g.call("glStencilMask", 0xF3);
        expect(g.last("glClear", C | S)).toMatchObject([{ mask: C | S, part: [9, 0xF3, ...EVERYWHERE] }]);
        expect(g.last("glClear", C | D)).toMatchObject([{ mask: C | D, part: [9, 0, ...EVERYWHERE] }]);
        expect(g.last("glClear", D)).toMatchObject([{ mask: D, part: null }]);
        g.call("glDepthMask", 0);
        g.call("glColorMask", 0, 0, 0, 0);
        expect(g.last("glClear", C | D | S)).toMatchObject([{ mask: S, part: [0, 0xF3, ...EVERYWHERE] }]);
        g.call("glStencilMask", 0);
        expect(g.last("glClear", C | D | S)).toEqual([]);
    });

    test("stays in the scissor box", () => {
        const g = setup();
        g.call("glScissor", 17, -9, 160, 90);
        expect(g.last("glClear", C)).toMatchObject([{ part: null }]);
        g.call("glEnable", GL.GL_SCISSOR_TEST);
        expect(g.last("glClear", C | D | S)).toMatchObject([{ mask: C | D | S, part: [15, 0xFF, 17, -9, 160, 90] }]);
        for (const [w, h] of [[0, 50], [50, 0], [0, 0]]) {
            g.call("glScissor", 10, 10, w, h);
            expect(g.last("glClear", C | D | S)).toEqual([]);
        }
        expect(g.ctx.frameSnapshot.clearCalls).toBe(2);
    });

    test("reaches the outputs and the buffers that the target has", () => {
        const g = setup();
        g.object();
        g.attach(COLOR, g.texture(8, 8, 0x8051));
        g.attach(COLOR + 1, g.texture(8, 8));
        [COLOR, COLOR + 1].forEach((buffer, i) => g.view.setUint32(OUT + i * 4, buffer, true));
        g.call("glDrawBuffers", 2, OUT);
        expect(g.last("glClear", C | D | S)).toMatchObject([{ mask: C, part: null }]);
        // The first image has no alpha, so that mask takes nothing from it.
        g.call("glColorMaski", 0, 1, 1, 1, 0);
        expect(g.last("glClear", C)).toMatchObject([{ part: null }]);
        g.call("glColorMaski", 1, 0, 0, 1, 0);
        expect(g.last("glClear", C)).toMatchObject([{ part: [0x47, 0, ...EVERYWHERE] }]);
        g.call("glDrawBuffer", 0);
        expect([g.last("glClear", C), g.error()]).toEqual([[], 0]);
    });
});

describe("glClearBuffer", () => {
    test("clears one buffer with values of its own, and leaves those of glClear alone", () => {
        const g = setup();
        expect(g.last("glClearBufferfv", GL.GL_COLOR, 0, g.values(2, 0.5, -1, 0.25))).toMatchObject([{ mask: C, color: [2, 0.5, -1, 0.25] }]);
        expect(g.last("glClearBufferfv", GL.GL_DEPTH, 0, g.values(0.5))).toMatchObject([{ mask: D, depth: 0.5 }]);
        g.view.setInt32(VALUES, 9, true);
        expect(g.last("glClearBufferiv", GL.GL_STENCIL, 0, VALUES)).toMatchObject([{ mask: S, stencil: 9 }]);
        expect(g.last("glClearBufferfi", GL.GL_DEPTH_STENCIL, 0, bits(0.25), 7)).toMatchObject([{ mask: D | S, depth: 0.25, stencil: 7 }]);
        expect(g.last("glClear", C)).toMatchObject([{ color: COLORS, depth: 1, stencil: 0x185 }]);
        expect(g.error()).toBe(0);
    });

    test("takes one output, with its mask and in the scissor box", () => {
        const g = setup();
        g.object();
        for (const point of [0, 2]) g.attach(COLOR + point, g.texture(8, 8));
        [COLOR, 0, COLOR + 2].forEach((buffer, i) => g.view.setUint32(OUT + i * 4, buffer, true));
        g.call("glDrawBuffers", 3, OUT);
        const clear = (output: number) => g.last("glClearBufferfv", GL.GL_COLOR, output, g.values(1, 1, 1, 1));
        expect([clear(2), clear(1)]).toMatchObject([[{ mask: C, part: [0xF00, 0, ...EVERYWHERE] }], []]);
        g.call("glColorMaski", 2, 0, 1, 0, 0);
        g.call("glEnable", GL.GL_SCISSOR_TEST);
        g.call("glScissor", 1, 2, 3, 4);
        expect(clear(2)).toMatchObject([{ part: [0x200, 0, 1, 2, 3, 4] }]);
        g.call("glColorMaski", 2, 0, 0, 0, 0);
        expect([clear(2), g.error()]).toEqual([[], 0]);
    });

    test("refuses other buffers and other numbers, and does nothing with values of another kind", () => {
        const g = setup(), at = g.values(1, 1, 1, 1), { GL_COLOR, GL_DEPTH, GL_STENCIL, GL_DEPTH_STENCIL, GL_INVALID_ENUM, GL_INVALID_VALUE } = GL;
        const failed = (name: string, ...args: number[]): number => { g.call(`glClearBuffer${name}`, ...args); return g.error(); };
        expect(["fv", "iv", "uiv"].flatMap(kind => [GL_DEPTH_STENCIL, C].map(buffer => failed(kind, buffer, 0, at)))).toEqual(Array(6).fill(GL_INVALID_ENUM));
        expect([failed("fv", GL_COLOR, 8, at), failed("fv", GL_COLOR, -1, at), failed("fv", GL_DEPTH, 1, at), failed("iv", GL_STENCIL, 1, at), failed("fi", GL_DEPTH_STENCIL, 1, 0, 0), failed("fi", GL_DEPTH, 0, 0, 0)])
            .toEqual([...Array(5).fill(GL_INVALID_VALUE), GL_INVALID_ENUM]);
        expect([failed("iv", GL_COLOR, 0, at), failed("uiv", GL_COLOR, 0, at), failed("fv", GL_STENCIL, 0, at), g.clears()]).toEqual([0, 0, 0, []]);
    });

    test("waits in a display list with the values that it had", () => {
        const g = setup();
        g.call("glNewList", 1, 0x1300);
        g.call("glClearBufferfv", GL.GL_COLOR, 0, g.values(0.5, 0.25, 0.125, 1));
        g.call("glClearBufferfv", GL.GL_DEPTH, 0, g.values(0.75));
        g.call("glEndList");
        g.values(0, 0, 0, 0);
        expect(g.clears()).toEqual([]);
        g.call("glCallList", 1);
        expect(g.clears()).toMatchObject([{ color: [0.5, 0.25, 0.125, 1] }, { depth: 0.75 }]);
    });
});

describe("the renderer", () => {
    const target = (given: Partial<PassTarget> = {}): PassTarget => ({
        colors: [{} as GPUTextureView], outputSet: 1, depthStencil: {} as GPUTextureView, format: "rgba8unorm", components: 15, guestW: 8, guestH: 8, scale: 2, renderW: 16, renderH: 16,
        bottomUp: false, samples: 0, images: [], hasColor: true, hasDepthStencil: true, ...given,
    });
    /** Plays a CLEAR record twice, and tells the passes that began, the draws and the pipelines. */
    function play(into: PassTarget, mask: number, part?: { components?: number; stencilMask?: number; box?: number[] }) {
        const began: GPURenderPassDescriptor[] = [], calls: unknown[][] = [], pipelines: GPURenderPipelineDescriptor[] = [];
        const pass = new Proxy({}, { get: (_, name: string) => (...args: unknown[]) => { if (name !== "end" && name !== "setPipeline") calls.push([name, ...args]); } });
        const passes = new OpenGLPasses({ beginRenderPass: (descriptor: GPURenderPassDescriptor) => { began.push(descriptor); return pass; } } as never, into, () => {});
        const clearer = new OpenGLClearer({
            createShaderModule: () => ({}), createPipelineLayout: () => ({}), createRenderPipeline: (descriptor: GPURenderPipelineDescriptor) => { pipelines.push(descriptor); return {}; },
        } as never);
        const stream = new GLCommandStream(), i = stream.alloc(GLDrawCommandType.CLEAR) * CMD_I32, I = stream.i32;
        // Slots that no part fills hold what was there before.
        I.fill(0x55, i + CI_CLEAR_COMPONENTS, i + CMD_I32);
        I[i + CI_CLEAR_MASK] = part ? mask | CLEAR_PART : mask;
        I[i + CI_CLEAR_STENCIL] = 0x1A5;
        if (part) {
            I[i + CI_CLEAR_COMPONENTS] = part.components ?? 0;
            I[i + CI_CLEAR_STENCIL_MASK] = part.stencilMask ?? 0;
            I.set(part.box ?? EVERYWHERE, i + CI_SCISSOR_X);
        }
        stream.f32.set([2, 0.5, Number.NaN, 0.25, 0.75]);
        for (let times = 0; times < 2; times++) clearer.clear(passes, stream, 0);
        return { began, calls, pipelines };
    }

    test("clears whole images at the start of a pass, with a box or masks that take nothing away as well", () => {
        const start = ({ began: [{ colorAttachments, depthStencilAttachment: other }] }: ReturnType<typeof play>): unknown[] =>
            [[...colorAttachments].map(color => color && [color.loadOp, ...Object.values(color.clearValue as GPUColorDict)]), other?.depthLoadOp, other?.depthClearValue, other?.stencilLoadOp, other?.stencilClearValue];
        const everything: unknown[] = [[["clear", 1, 0.5, 0, 0.25]], "clear", 0.75, "clear", 0xA5];
        expect(start(play(target(), C | D | S))).toEqual(everything);
        expect(start(play(target(), C | D | S, { components: 15, stencilMask: 0xFF, box: [-1, 0, 9, 8] }))).toEqual(everything);
        const one = play(target({ colors: [{}, null, {}] as (GPUTextureView | null)[], components: 0xF07 }), C, { components: 0xF00 });
        expect(start(one)).toEqual([[["load", 0, 0, 0, 1], null, ["clear", 1, 0.5, 0, 0.25]], "load", 1, "load", 0]);
        expect([one.calls, one.pipelines]).toEqual([[], []]);
    });

    test("draws a part of them, in the pass that there is", () => {
        const { began, calls, pipelines } = play(target(), C | D | S, { components: 5, stencilMask: 0x0F, box: [1, 2, 3, 4] }), [{ fragment, depthStencil }] = pipelines;
        expect([began.length, began[0].depthStencilAttachment!.depthLoadOp, pipelines.length]).toEqual([1, "load", 1]);
        expect(calls.slice(0, calls.length / 2)).toEqual([
            ["setViewport", 0, 0, 16, 16, 0.75, 0.75], ["setScissorRect", 2, 4, 6, 8], ["setBlendConstant", { r: 1, g: 0.5, b: 0, a: 0.25 }], ["setStencilReference", 0xA5], ["draw", 3],
        ]);
        expect([[...fragment!.targets][0]!.writeMask, depthStencil!.depthWriteEnabled, depthStencil!.stencilWriteMask]).toEqual([5, true, 0x0F]);
        const [color] = play(target({ depthStencil: null }), C, { components: 1 }).pipelines, [depth] = play(target({ colors: [], outputSet: 0, components: 0 }), D, { box: [0, 0, 1, 1] }).pipelines;
        expect([color.depthStencil, depth.fragment, depth.depthStencil!.stencilWriteMask]).toEqual([undefined, undefined, 0]);
    });

    test("is what the harness counts passes by", () => {
        const stream = new GLCommandStream(), { CLEAR, DRAW, COPY_TEX_IMAGE } = { CLEAR: GLDrawCommandType.CLEAR, DRAW: GLDrawCommandType.DRAW, COPY_TEX_IMAGE: GLDrawCommandType.COPY_TEX_IMAGE };
        const passes = (...records: [GLDrawCommandType, number?][]): number => {
            stream.reset();
            for (const [type, mask = 0] of records) stream.i32[stream.alloc(type) * CMD_I32 + CI_CLEAR_MASK] = mask;
            return countGLPasses({ count: stream.count, i32: stream.i32, textureChanges: [] }).all;
        };
        expect([passes([CLEAR, C], [DRAW]), passes([CLEAR, C], [DRAW], [CLEAR, D | CLEAR_PART], [DRAW]), passes([CLEAR, D | CLEAR_PART]), passes([DRAW], [CLEAR, D], [COPY_TEX_IMAGE], [DRAW])]).toEqual([1, 1, 1, 4]);
    });

    test("does nothing where the box is off the target", () => {
        expect(play(target(), C, { components: 15, box: [8, 0, 4, 4] })).toEqual({ began: [], calls: [], pipelines: [] });
    });

    test("tells whether outputs are cleared with all that they have", () => {
        const pairs = [[0, 0xF], [0xF, 0xF], [0x70, 0x7F], [0x3, 0xF], [0xF0F, 0xF0F], [0x30F, 0xF0F], [-1, -1], [0x70000000, 0x7FFFFFFF]];
        expect(pairs.map(([cleared, components]) => isWhole(cleared, components))).toEqual([true, true, true, false, true, false, true, true]);
    });

    test.skipIf(!validator.available)("has valid shaders", () => {
        for (const outputs of [0, 1, 8]) expect({ outputs, ...validateWgslOffline(clearShader(outputs), validator) }).toMatchObject({ outputs, status: "passed" });
    });
});
