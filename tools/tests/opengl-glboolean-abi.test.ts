import { expect, test } from "bun:test";
import { GL_TRIANGLES } from "../../src/worker/modules/opengl32/constants";
import { CI_FLAGS, createOpenGLContext, DF_DEPTH_MASK } from "../../src/worker/modules/opengl32/context";
import { colorMaskOf } from "../../src/worker/modules/opengl32/draw-buffers";
import { createImmediateExports } from "../../src/worker/modules/opengl32/immediate";
import { createStateExports } from "../../src/worker/modules/opengl32/state";
import { registerWriteBufferGLStateFunctions } from "../../src/worker/modules/opengl32/wbuf-state";

function fixture() {
    const memory = new Uint8Array(64);
    const ctx = createOpenGLContext({ getCurrentMemory: () => memory } as never);
    const api = { ...createStateExports(ctx), ...createImmediateExports(ctx) };
    return {
        ctx,
        api,
        call: (name: string, args: number[]) => api[name](null as never, memory, args),
    };
}

const colorCases = [
    { raw: [0x100, 0, 0, 1], mask: [false, false, false, true] },
    { raw: [0xffffffff, 0x321200, 0xffff0001, 0xffffff00], mask: [true, false, true, false] },
    { raw: [0x100, 0x200, 0xffffff00, 0x123400], mask: [false, false, false, false] },
    { raw: [2, 128, 255, 1], mask: [true, true, true, true] },
];

test("color masks read GLboolean from the low byte of each DWORD", () => {
    const { ctx, call } = fixture();
    for (const { raw, mask } of colorCases) {
        call("glColorMask", raw);
        expect(colorMaskOf(ctx, 0).map(Boolean)).toEqual(mask);
    }
});

test("depth masks ignore upper bytes when emitting a draw", () => {
    const { ctx, call } = fixture();
    for (const [raw, enabled] of [
        [0, false], [0x100, false], [0xffffff00, false],
        [1, true], [0x10001, true], [255, true],
    ] as const) {
        call("glDepthMask", [raw]);
        expect(ctx.depthMask).toBe(enabled);
        ctx.commands.reset();
        ctx.vertArena.reset();
        call("glBegin", [GL_TRIANGLES]);
        call("glVertex2i", [0, 0]);
        call("glVertex2i", [0, 1]);
        call("glVertex2i", [1, 0]);
        call("glEnd", []);
        expect(Boolean(ctx.commands.i32[CI_FLAGS] & DF_DEPTH_MASK)).toBe(enabled);
    }
});

test("raw WBUF state calls use the same GLboolean width as direct calls", () => {
    const { ctx, api } = fixture();
    type RingHandler = (memory: Uint8Array, words: Uint32Array, ptr: number) => void;
    const handlers: Record<string, RingHandler> = {};
    const dispatcher = {
        registerWriteBufferFunction: (_dll: string, name: string, _argCount: number, handle: RingHandler) => {
            handlers[name] = handle;
            return true;
        },
        registerZeroArgWriteBufferFunction: () => true,
    };
    registerWriteBufferGLStateFunctions(dispatcher, api, api, ctx);
    const words = new Uint32Array(8);
    const bytes = new Uint8Array(words.buffer);
    for (const { raw, mask } of colorCases) {
        words.set(raw, 1);
        handlers.glColorMask(bytes, words, 4);
        expect(colorMaskOf(ctx, 0).map(Boolean)).toEqual(mask);
    }
    words[1] = 0x100;
    handlers.glDepthMask(bytes, words, 4);
    expect(ctx.depthMask).toBe(false);
    words[1] = 0xffffff01;
    handlers.glDepthMask(bytes, words, 4);
    expect(ctx.depthMask).toBe(true);
});
