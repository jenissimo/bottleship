import { describe, expect, test } from "bun:test";
import {
    createOpenGLContext, GLDrawCommandType, CMD_I32, CI_TYPE, CI_CLEAR_MASK, CI_FLAGS,
    CI_SCISSOR_X, CI_SCISSOR_Y, CI_SCISSOR_W, CI_SCISSOR_H, CI_STENCIL_FUNC,
    CI_STENCIL_REF, CI_STENCIL_ZPASS, CI_STENCIL_WRITE_MASK, DF_SCISSOR, DF_STENCIL_TEST,
    DF_COLOR_MASK_R, DF_COLOR_MASK_G, DF_COLOR_MASK_B, DF_COLOR_MASK_A,
} from "../../src/worker/modules/opengl32/context";
import { createBlendStencilExports } from "../../src/worker/modules/opengl32/blend-stencil";
import { createStateExports } from "../../src/worker/modules/opengl32/state";
import * as GL from "../../src/worker/modules/opengl32/constants";

describe("glClear outside rendering", () => {
    for (const mode of [GL.GL_SELECT, GL.GL_FEEDBACK]) {
        for (const scissored of [false, true]) {
            test(`mode ${mode}, scissor ${scissored}: preserves the rendered frame and resumes clearing`, () => {
                const mem = new Uint8Array(4096);
                const ctx = createOpenGLContext({ getCurrentMemory: () => mem } as never);
                const api = { ...createStateExports(ctx), ...createBlendStencilExports(ctx) };
                const call = (name: string, ...args: number[]) => api[name]!(null as never, mem, args);
                const mask = GL.GL_COLOR_BUFFER_BIT | GL.GL_DEPTH_BUFFER_BIT | GL.GL_STENCIL_BUFFER_BIT;

                // Keep real work before the picking pass; dropping/resetting the whole
                // stream would hide the bad clear but lose the frame just as surely.
                call("glClear", mask);
                const before = ctx.commands.i32.slice(0, ctx.commands.count * CMD_I32);
                const clears = ctx.frameSnapshot.clearCalls;
                if (scissored) {
                    call("glScissor", 10, 20, 100, 80);
                    call("glEnable", GL.GL_SCISSOR_TEST);
                }
                call("glSelectBuffer", 32, 256);
                call("glFeedbackBuffer", 32, 0x0601 /* GL_3D */, 512);
                call("glRenderMode", mode);
                const count = ctx.commands.count;
                const vertices = ctx.vertArena.used;
                call("glClear", mask);
                expect(ctx.commands.count).toBe(count);
                expect(ctx.commands.i32.slice(0, before.length)).toEqual(before);
                expect(ctx.vertArena.used).toBe(vertices);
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
});

test("a scissored stencil clear replaces only selected bits inside the rectangle", () => {
    const mem = new Uint8Array(4096);
    const ctx = createOpenGLContext({ getCurrentMemory: () => mem } as never);
    const api = { ...createStateExports(ctx), ...createBlendStencilExports(ctx) };
    const call = (name: string, ...args: number[]) => api[name]!(null as never, mem, args);

    call("glScissor", 17, 29, 160, 90);
    call("glEnable", GL.GL_SCISSOR_TEST);
    call("glClearStencil", 0x185);
    call("glStencilMask", 0xf3);
    call("glClear", GL.GL_STENCIL_BUFFER_BIT);

    const command = ctx.commands.i32;
    expect(ctx.commands.count).toBe(1);
    expect(command[CI_TYPE]).toBe(GLDrawCommandType.DRAW);
    expect(command[CI_FLAGS]).toBe(DF_SCISSOR | DF_STENCIL_TEST);
    expect([CI_SCISSOR_X, CI_SCISSOR_Y, CI_SCISSOR_W, CI_SCISSOR_H].map(field => command[field])).toEqual([17, 29, 160, 90]);
    expect(command[CI_STENCIL_FUNC]).toBe(GL.GL_ALWAYS);
    expect(command[CI_STENCIL_REF]).toBe(0x85);
    expect(command[CI_STENCIL_ZPASS]).toBe(GL.GL_REPLACE);
    expect(command[CI_STENCIL_WRITE_MASK]).toBe(0xf3);
    expect(ctx.enableFlags.has(GL.GL_STENCIL_TEST)).toBe(false);

    call("glScissor", 0, 0, 0, 90);
    call("glClear", GL.GL_STENCIL_BUFFER_BIT);
    expect(ctx.commands.count).toBe(1);
});

function setup() {
    const mem = new Uint8Array(4096);
    const ctx = createOpenGLContext({ getCurrentMemory: () => mem } as never);
    const api = { ...createStateExports(ctx), ...createBlendStencilExports(ctx) };
    const call = (name: string, ...args: number[]) => api[name]!(null as never, mem, args);
    return { ctx, call };
}

test("a scissored colour+stencil clear writes both inside the rectangle in one draw", () => {
    const { ctx, call } = setup();
    call("glScissor", 5, 7, 120, 60);
    call("glEnable", GL.GL_SCISSOR_TEST);
    call("glClearStencil", 0x2a);
    call("glClear", GL.GL_COLOR_BUFFER_BIT | GL.GL_STENCIL_BUFFER_BIT);

    const command = ctx.commands.i32;
    const colorBits = DF_COLOR_MASK_R | DF_COLOR_MASK_G | DF_COLOR_MASK_B | DF_COLOR_MASK_A;
    expect(ctx.commands.count).toBe(1);
    expect(command[CI_TYPE]).toBe(GLDrawCommandType.DRAW);
    expect(command[CI_FLAGS]).toBe(DF_SCISSOR | DF_STENCIL_TEST | colorBits);
    expect([CI_SCISSOR_X, CI_SCISSOR_Y, CI_SCISSOR_W, CI_SCISSOR_H].map(field => command[field])).toEqual([5, 7, 120, 60]);
    expect(command[CI_STENCIL_FUNC]).toBe(GL.GL_ALWAYS);
    expect(command[CI_STENCIL_REF]).toBe(0x2a);
    expect(command[CI_STENCIL_ZPASS]).toBe(GL.GL_REPLACE);
    expect(command[CI_STENCIL_WRITE_MASK]).toBe(0xff);
});

test("a scissored clear with a zero-sized scissor box clears nothing", () => {
    for (const box of [[10, 10, 0, 50], [10, 10, 50, 0], [10, 10, 0, 0]]) {
        for (const mask of [
            GL.GL_STENCIL_BUFFER_BIT,
            GL.GL_COLOR_BUFFER_BIT | GL.GL_STENCIL_BUFFER_BIT,
            GL.GL_COLOR_BUFFER_BIT | GL.GL_DEPTH_BUFFER_BIT | GL.GL_STENCIL_BUFFER_BIT,
        ]) {
            const { ctx, call } = setup();
            call("glScissor", ...box);
            call("glEnable", GL.GL_SCISSOR_TEST);
            const vertices = ctx.vertArena.used;
            call("glClear", mask);
            expect(ctx.commands.count).toBe(0);
            expect(ctx.vertArena.used).toBe(vertices);
            expect(ctx.frameSnapshot.clearCalls).toBe(0);
        }
    }
});

test("a scissored stencil clear with write mask 0 leaves the stencil buffer untouched", () => {
    const { ctx, call } = setup();
    call("glScissor", 17, 29, 160, 90);
    call("glEnable", GL.GL_SCISSOR_TEST);
    call("glClearStencil", 0x85);
    call("glStencilMask", 0);
    expect(ctx.stencilWriteMask).toBe(0);

    call("glClear", GL.GL_STENCIL_BUFFER_BIT);
    expect(ctx.commands.count).toBe(0);

    call("glClear", GL.GL_COLOR_BUFFER_BIT | GL.GL_STENCIL_BUFFER_BIT);
    const command = ctx.commands.i32;
    expect(ctx.commands.count).toBe(1);
    expect(command[CI_FLAGS] & DF_STENCIL_TEST).toBe(DF_STENCIL_TEST);
    expect(command[CI_STENCIL_WRITE_MASK]).toBe(0);
});
