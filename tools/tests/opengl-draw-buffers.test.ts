import { afterEach, describe, expect, test } from "bun:test";
import { assembleProgram } from "../../src/worker/modules/opengl32/arb";
import {
    CI_FLAGS, CI_OTHER_COLOR_MASKS, CI_PROGRAM_PIPELINE, CI_TARGET_COMPONENTS, CI_TARGET_OUTPUT_COUNT, CI_TARGET_OUTPUTS, DF_BLEND, DF_COLOR_MASK_R, DF_OTHER_BLENDS_SHIFT,
    GLDrawCommandType,
} from "../../src/worker/modules/opengl32/context";
import type { GLPipelinePacket } from "../../src/worker/modules/opengl32/frame-data";
import { compileShader, linkProgram } from "../../src/worker/modules/opengl32/glsl";
import { PipelineFlag, PipelineWord } from "../../src/worker/modules/opengl32/pipeline-key";
import { COLOR, FRAMEBUFFER, newerContext, OUT, resetNewerContexts, RGBA, UNSIGNED_BYTE } from "./helpers/opengl-objects-rig";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();
afterEach(resetNewerContexts);

const LIST = 0x2000, PIXELS = 0x4000, BLEND = 0x0BE2, WRITEMASK = 0x0C23, DRAW_BUFFER0 = 0x8825, MAX_DRAW_BUFFERS = 0x8824, RGB8 = 0x8051;
const FRONT = 0x0404, BACK = 0x0405, COMPLETE = 0x8CD5, NO_DRAW_BUFFER = 0x8CDB, UNSUPPORTED = 0x8CDD;
const INVALID_ENUM = 0x0500, INVALID_VALUE = 0x0501, INVALID_OPERATION = 0x0502;

function rig() {
    const g = newerContext(), { call, view, integer } = g;
    const drawBuffers = (...buffers: number[]): number => {
        buffers.forEach((buffer, i) => view.setUint32(LIST + i * 4, buffer, true));
        return call("glDrawBuffers", buffers.length, LIST);
    };
    const buffers = (): number[] => Array.from({ length: 8 }, (_, i) => integer(DRAW_BUFFER0 + i));
    const mask = (output: number): number[] => { call("glGetIntegeri_v", WRITEMASK, output, OUT); return [0, 1, 2, 3].map(i => view.getInt32(OUT + i * 4, true)); };
    const blends = (): number[] => Array.from({ length: 8 }, (_, i) => call("glIsEnabledi", BLEND, i));
    const last = (type: GLDrawCommandType): Int32Array => g.records().filter(record => record.type === type).at(-1)!.I;
    /** An object with an image at each of these attachments, all of them written to. */
    const object = (...points: number[]): number[] => {
        g.object();
        const images = points.map(point => { const id = g.texture(8, 8); g.attach(COLOR + point, id); return id; });
        drawBuffers(...Array.from({ length: Math.max(...points) + 1 }, (_, i) => points.includes(i) ? COLOR + i : 0));
        return images;
    };
    return { ...g, drawBuffers, buffers, mask, blends, last, object };
}

describe("glDrawBuffers", () => {
    test("gives every output its buffer, and none to those behind the last one", () => {
        const g = rig();
        expect([g.integer(MAX_DRAW_BUFFERS), g.integer(0x0C01), ...g.buffers()]).toEqual([8, BACK, BACK, 0, 0, 0, 0, 0, 0, 0]);
        g.object(0);
        g.drawBuffers(COLOR + 2, 0, COLOR);
        expect([g.integer(0x0C01), ...g.buffers()]).toEqual([COLOR + 2, COLOR + 2, 0, COLOR, 0, 0, 0, 0, 0]);
        g.call("glDrawBuffer", COLOR + 1);
        expect(g.buffers()).toEqual([COLOR + 1, 0, 0, 0, 0, 0, 0, 0]);
        g.call("glDrawBuffers", 0, 0);
        expect(g.buffers()).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
        g.call("glBindFramebuffer", FRAMEBUFFER, 0);
        expect([...g.buffers(), g.error()]).toEqual([BACK, 0, 0, 0, 0, 0, 0, 0, 0]);
    });

    test("changes nothing after an error", () => {
        const g = rig(), failed = (...buffers: number[]): number => { g.drawBuffers(...buffers); return g.error(); };
        expect([[BACK, 0], [FRONT], [0x0408], [0x1234], [COLOR]].map(list => failed(...list))).toEqual([INVALID_ENUM, INVALID_ENUM, INVALID_ENUM, INVALID_ENUM, INVALID_OPERATION]);
        expect([g.buffers()[0], failed(BACK), failed(0x0402), failed(0)]).toEqual([BACK, 0, 0, 0]);
        g.object(0, 1);
        expect([[BACK], [COLOR, COLOR], [COLOR, 0, COLOR], Array(9).fill(0)].map(list => failed(...list))).toEqual([INVALID_OPERATION, INVALID_OPERATION, INVALID_OPERATION, INVALID_VALUE]);
        g.call("glDrawBuffers", -1, LIST);
        expect([g.error(), ...g.buffers()]).toEqual([INVALID_VALUE, COLOR, COLOR + 1, 0, 0, 0, 0, 0, 0]);
    });

    test("has as many outputs as the device has", () => {
        const g = rig();
        g.ctx.backend = { getMaxDrawBuffers: () => 4, getMaxTextureSize: () => 8192 } as never;
        g.object(0);
        g.drawBuffers(0, 0, 0, 0, 0);
        expect([g.integer(MAX_DRAW_BUFFERS), g.error()]).toEqual([4, INVALID_VALUE]);
        g.call("glColorMaski", 4, 1, 1, 1, 1);
        expect(g.error()).toBe(INVALID_VALUE);
    });
});

describe("a target with several outputs", () => {
    test("has a place for each of them, also for one without a buffer", () => {
        const g = rig(), [first] = g.object(0), other = g.texture(8, 8, RGB8);
        g.attach(COLOR + 3, other);
        g.drawBuffers(COLOR, 0, 0, COLOR + 3);
        g.call("glClear", 0x4000);
        const I = g.last(GLDrawCommandType.TARGET);
        expect([I[CI_TARGET_OUTPUT_COUNT], I[CI_TARGET_COMPONENTS]]).toEqual([4, 0x700F]);
        expect([0, 1, 2, 3].map(i => I[CI_TARGET_OUTPUTS + i * 2])).toEqual([first, 0, 0, other]);
    });

    test("needs an image for every buffer that is named, and each of them once", () => {
        const g = rig(), [first] = g.object(0, 1), status = (...buffers: number[]): number => { g.drawBuffers(...buffers); return g.status(); };
        expect([status(COLOR, COLOR + 1), status(COLOR, COLOR + 2), status(COLOR + 1), status(0, COLOR + 1)]).toEqual([COMPLETE, NO_DRAW_BUFFER, COMPLETE, COMPLETE]);
        g.attach(COLOR + 1, first);
        expect([status(COLOR, COLOR + 1), status(0, COLOR + 1), g.error()]).toEqual([UNSUPPORTED, COMPLETE, 0]);
    });
});

describe("colour masks and blending", () => {
    test("belong to an output, and the calls without a number are for all of them", () => {
        const g = rig();
        g.call("glColorMaski", 2, 0x100, 1, 0, 0xFF);
        expect([0, 1, 2, 7].map(g.mask)).toEqual([[1, 1, 1, 1], [1, 1, 1, 1], [0, 1, 0, 1], [1, 1, 1, 1]]);
        g.call("glGetBooleani_v", WRITEMASK, 2, OUT);
        expect([...g.mem.subarray(OUT, OUT + 4)]).toEqual([0, 1, 0, 1]);
        g.call("glColorMaski", 7, 0, 0, 0, 1);
        g.call("glColorMaski", 0, 1, 0, 1, 1);
        g.call("glGetIntegerv", WRITEMASK, OUT);
        expect([[0, 4, 8, 12].map(at => g.view.getInt32(OUT + at, true)), g.mask(7)]).toEqual([[1, 0, 1, 1], [0, 0, 0, 1]]);
        g.call("glColorMask", 1, 1, 0, 0);
        expect([0, 2, 7].map(g.mask)).toEqual([[1, 1, 0, 0], [1, 1, 0, 0], [1, 1, 0, 0]]);

        g.call("glEnablei", BLEND, 1);
        expect([g.call("glIsEnabled", BLEND), ...g.blends()]).toEqual([0, 0, 1, 0, 0, 0, 0, 0, 0]);
        g.call("glEnable", BLEND);
        g.call("glDisablei", BLEND, 6);
        expect([g.call("glIsEnabled", BLEND), ...g.blends()]).toEqual([1, 1, 1, 1, 1, 1, 1, 0, 1]);
        g.call("glDisable", BLEND);
        expect([...g.blends(), g.error()]).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0]);
    });

    test("refuse other names and other numbers", () => {
        const g = rig(), DEPTH_TEST = 0x0B71;
        const calls: [string, ...number[]][] = [
            ["glColorMaski", 8, 1, 1, 1, 1], ["glEnablei", BLEND, 8], ["glDisablei", BLEND, 8], ["glIsEnabledi", BLEND, 8], ["glGetIntegeri_v", WRITEMASK, 8, OUT], ["glGetBooleani_v", WRITEMASK, 8, OUT],
            ["glEnablei", DEPTH_TEST, 0], ["glDisablei", DEPTH_TEST, 0], ["glIsEnabledi", DEPTH_TEST, 0], ["glGetIntegeri_v", BLEND, 0, OUT], ["glGetBooleani_v", BLEND, 0, OUT],
        ];
        expect(calls.map(([name, ...args]) => { g.call(name, ...args); return g.error(); })).toEqual([...Array(6).fill(INVALID_VALUE), ...Array(5).fill(INVALID_ENUM)]);
    });

    test("reach the draws of the outputs that there are", () => {
        const g = rig(), pixels = (): number[] => {
            g.call("glDrawPixels", 1, 1, RGBA, UNSIGNED_BYTE, PIXELS);
            const { [CI_FLAGS]: flags, [CI_OTHER_COLOR_MASKS]: others } = g.last(GLDrawCommandType.DRAW);
            return [flags / DF_COLOR_MASK_R & 15, others, +((flags & DF_BLEND) !== 0), flags >>> DF_OTHER_BLENDS_SHIFT];
        };
        const triangle = (): number[] => {
            g.triangle();
            const { pipelines } = g.ctx.frame as unknown as { pipelines: readonly GLPipelinePacket[] }, used = g.last(GLDrawCommandType.PROGRAM_DRAW)[CI_PROGRAM_PIPELINE];
            const { key } = pipelines.find(({ id }) => id === used)!, blends = (key[PipelineWord.FLAGS] & PipelineFlag.EVERY_BLEND) / PipelineFlag.BLEND;
            return [key[PipelineWord.COLOR_MASKS] & 15, key[PipelineWord.COLOR_MASKS] >>> 4, blends & 1, blends >>> 1];
        };
        g.call("glRasterPos2f", 0, 0);
        g.call("glColorMaski", 1, 0, 1, 1, 0);
        g.call("glColorMaski", 2, 1, 0, 0, 0);
        g.call("glEnablei", BLEND, 1);
        g.call("glEnablei", BLEND, 2);
        for (const draw of [pixels, triangle]) {
            g.call("glBindFramebuffer", FRAMEBUFFER, 0);
            expect(draw()).toEqual([15, 0, 0, 0]);
            g.object(0, 2);
            expect(draw()).toEqual([15, 0x10, 0, 2]);
            g.object(0, 1, 2);
            expect(draw()).toEqual([15, 0x16, 0, 3]);
            g.call("glBindFramebuffer", FRAMEBUFFER, 0);
            g.call("glEnable", 0x0B71);
            g.call("glDrawBuffer", 0);
            expect(draw()).toEqual([0, 0, 0, 0]);
            g.call("glDrawBuffer", BACK);
        }
        expect(g.error()).toBe(0);
    });

    test("come back with glPopAttrib: masks, blending and buffers of the colour buffer, blending of the switches as well", () => {
        const g = rig(), state = () => ({ masks: [0, 3].map(g.mask), blends: g.blends().join(""), buffers: g.buffers().slice(0, 2) });
        const change = (): void => {
            g.call("glColorMaski", 3, 0, 0, 1, 1);
            g.call("glEnablei", BLEND, 5);
            g.drawBuffers(0, COLOR);
        };
        g.object(0, 1);
        const before = state();
        g.call("glPushAttrib", 0x4000);
        change();
        const changed = state();
        g.call("glPopAttrib");
        expect(state()).toEqual(before);
        expect(changed).toEqual({ masks: [[1, 1, 1, 1], [0, 0, 1, 1]], blends: "00000100", buffers: [0, COLOR] });
        g.call("glPushAttrib", 0x2000);
        change();
        g.call("glPopAttrib");
        expect(state()).toEqual({ ...changed, blends: before.blends });
    });

    test("wait in a display list, with the buffers of glDrawBuffers as they were", () => {
        const g = rig();
        g.object(0, 1);
        g.call("glNewList", 1, 0x1300);
        g.drawBuffers(COLOR + 1, COLOR);
        g.call("glColorMaski", 1, 0, 0, 0, 0);
        g.call("glEnablei", BLEND, 1);
        g.call("glEndList");
        g.mem.fill(0xFF, LIST, LIST + 8);
        const state = () => [...g.buffers().slice(0, 2), ...g.mask(1), g.blends()[1]];
        expect(state()).toEqual([COLOR, COLOR + 1, 1, 1, 1, 1, 0]);
        g.call("glCallList", 1);
        expect([...state(), g.error()]).toEqual([COLOR + 1, COLOR, 0, 0, 0, 0, 1, 0]);
    });
});

test("an assembly program writes to one of the outputs only with GL_ARB_draw_buffers, and the fog reaches the first", () => {
    const outputs = (text: string) => {
        const { program, log } = assembleProgram("fragment", `!!ARBfp1.0\n${text}\nEND`);
        if (!program) throw new Error(log);
        const linked = linkProgram([compileShader("vertex", "void main() { gl_Position = gl_Vertex; }").unit!, program.unit]).program!;
        return { names: linked.outputs.map(({ name, location }) => [name, location]), text: linked.fragment.text };
    };
    expect(outputs("MOV result.color, 1;").names).toEqual([["gl_FragColor", 0]]);
    expect(outputs("OPTION ARB_draw_buffers; MOV result.color[1], 1; MOV result.color, 0.5;").names).toEqual([["gl_FragData[0]", 0], ["gl_FragData[1]", 1]]);
    const { text } = outputs("OPTION ARB_draw_buffers; OPTION ARB_fog_linear; MOV result.color[0], 1; MOV result.color[1], 1;");
    expect(text.match(/mix\(/g)?.length).toBe(1);
});
