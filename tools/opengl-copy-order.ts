import { OpenGLRemoteExecutor } from "../src/worker/modules/opengl32/remote-executor";
import { OpenGLBackendExecutor } from "../src/worker/backends/webgpu/opengl/opengl-backend-executor";
import * as C from "../src/worker/modules/opengl32/context";
import { createTextureExports } from "../src/worker/modules/opengl32/texture";
import { createStateExports } from "../src/worker/modules/opengl32/state";
import { GL_RGBA, GL_TEXTURE_2D, GL_TRIANGLES, GL_UNSIGNED_BYTE, GL_REPLACE } from "../src/worker/modules/opengl32/constants";

async function check(packet: boolean) {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error("WebGPU adapter required");
    const device = await adapter.requestDevice();
    device.pushErrorScope("validation");
    const canvas = new OffscreenCanvas(8, 8);
    const context = canvas.getContext("webgpu")!;
    context.configure({ device, format: "rgba8unorm" });
    const backend = {
        getDevice: () => device, getContext: () => context, getQueue: () => device.queue, getFormat: () => "rgba8unorm",
    } as never;
    const executor = packet
        ? new OpenGLRemoteExecutor(backend, Promise.resolve(null), () => true)
        : new OpenGLBackendExecutor(backend);
    executor.setDrawableSize(8, 8);
    const commands = new C.GLCommandStream();
    const mem = new Uint8Array(8192);
    const ctx = {
        commands, executor, textures: new Map(), process: { getCurrentMemory: () => mem },
        textureUnits: [C.createTextureUnit()], activeTextureUnit: 0, frameSnapshot: { texUploads: 0 }, error: 0,
        unpackAlignment: 4, unpackRowLength: 0, unpackSkipPixels: 0, unpackSkipRows: 0,
    } as unknown as C.OpenGLContext;
    const api = { ...createStateExports(ctx), ...createTextureExports(ctx) };
    const call = (name: string, ...args: number[]) => api[name](null as never, mem, args);
    const vertArena = new Float32Array(C.VERT_FLOATS * 3);
    for (const [i, x, y] of [[0, -1, -1], [1, 3, -1], [2, -1, 3]]) {
        vertArena.set([x, y, 0, 1, 1, 1, 1, 1], i * C.VERT_FLOATS);
    }
    function draw(left: number) {
        const i = commands.alloc(C.GLDrawCommandType.DRAW) * C.CMD_I32;
        const I = commands.i32;
        I[i + C.CI_MODE] = GL_TRIANGLES;
        I[i + C.CI_VERT_COUNT] = 3;
        I[i + C.CI_FLAGS] = C.DF_COLOR_MASK_R | C.DF_COLOR_MASK_G | C.DF_COLOR_MASK_B | C.DF_COLOR_MASK_A;
        I[i + C.CI_TEX_ID0] = 11;
        I[i + C.CI_TEXENV0] = GL_REPLACE;
        I[i + C.CI_VP_X] = left;
        I[i + C.CI_VP_W] = 4;
        I[i + C.CI_VP_H] = 8;
    }
    call("glBindTexture", GL_TEXTURE_2D, 11);
    commands.alloc(C.GLDrawCommandType.CLEAR);
    commands.i32[C.CI_CLEAR_MASK] = 0x4000;
    commands.f32[C.CF_CLEAR_R] = commands.f32[C.CF_CLEAR_A] = 1;
    call("glCopyTexImage2D", GL_TEXTURE_2D, 0, GL_RGBA, 0, 0, 2, 2, 0);
    const clear = commands.alloc(C.GLDrawCommandType.CLEAR);
    commands.i32[clear * C.CMD_I32 + C.CI_CLEAR_MASK] = 0x4000;
    commands.f32[clear * C.CMD_F32 + C.CF_CLEAR_B] = 1;
    commands.f32[clear * C.CMD_F32 + C.CF_CLEAR_A] = 1;
    draw(0);
    for (let i = 0; i < 4; i++) mem.set([0, 255, 0, 255], 4096 + i * 4);
    call("glTexImage2D", GL_TEXTURE_2D, 0, GL_RGBA, 2, 2, 0, GL_RGBA, GL_UNSIGNED_BYTE, 4096);
    draw(4);
    const submitted = executor.executeFrame({ commands, textures: ctx.textures, vertArena }, undefined, false);
    commands.reset();
    if (ctx.error || !await submitted) {
        throw new Error("Failed to submit copy and draws");
    }
    const pixels = await executor.readPixels(0, 0, 8, 8);
    const error = await device.popErrorScope();
    if (error || !pixels) throw new Error(error?.message ?? "No pixels");
    for (let i = 0; i < 64; i++) {
        const expected = i % 8 < 4 ? [255, 0, 0, 255] : [0, 255, 0, 255];
        const actual = pixels.slice(i * 4, i * 4 + 4);
        if (actual.some((v, k) => v !== expected[k])) throw new Error(`Pixel ${i}: ${actual} expected ${expected}`);
    }
    executor.destroy();
    return { packet, pixels: 64 };
}

export async function run() {
    return [await check(true), await check(false)];
}

Object.assign(globalThis, { run });
