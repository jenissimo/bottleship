import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { OpenGLRemoteExecutor } from "../../src/worker/modules/opengl32/remote-executor";
import { OpenGLBackendExecutor } from "../../src/worker/backends/webgpu/opengl/opengl-backend-executor";
import * as C from "../../src/worker/modules/opengl32/context";
import { createTextureExports } from "../../src/worker/modules/opengl32/texture";
import { createStateExports } from "../../src/worker/modules/opengl32/state";
import {
    GL_CLAMP_TO_EDGE, GL_COLOR_BUFFER_BIT, GL_NEAREST, GL_REPLACE, GL_RGBA, GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_TEXTURE_MIN_FILTER,
    GL_TEXTURE_WRAP_S, GL_TRIANGLES, GL_UNSIGNED_BYTE,
} from "../../src/worker/modules/opengl32/constants";

const SIZE = 8, COLUMN = 2, POINTER = 4096, TEXTURE = 11;
const RED = [255, 0, 0, 255], GREEN = [0, 255, 0, 255], BLUE = [0, 0, 255, 255], YELLOW = [255, 255, 0, 255], WHITE = [255, 255, 255, 255];

/** Every draw fills the next column with the texel at 1.25, 0.25 of the texture: with GL_REPEAT its first one. */
interface Scene {
    call(name: string, ...args: number[]): void;
    image(width: number, height: number, ...texels: number[][]): void;
    patch(x: number, y: number, width: number, height: number, ...texels: number[][]): void;
    clear(color: number[]): void;
    draw(): void;
    /** Deletes the texture; the draws after it name one that is not there. */
    remove(): void;
    /** Ends the frame; what it drew has these columns. */
    shows(...columns: number[][]): Promise<void>;
}

const SCENES: Record<string, (scene: Scene) => Promise<void>> = {
    async "a copy, then an image"({ call, clear, draw, image, shows }) {
        clear(RED);
        call("glCopyTexImage2D", GL_TEXTURE_2D, 0, GL_RGBA, 0, 0, 2, 2, 0);
        clear(BLUE);
        draw();
        image(2, 2, GREEN, GREEN, GREEN, GREEN);
        draw();
        await shows(RED, GREEN, BLUE, BLUE);
    },
    async "an image, then a copy"({ call, clear, draw, image, shows }) {
        clear(RED);
        image(2, 2, GREEN, GREEN, GREEN, GREEN);
        draw();
        call("glCopyTexImage2D", GL_TEXTURE_2D, 0, GL_RGBA, 6, 0, 2, 2, 0);
        draw();
        await shows(GREEN, RED, RED, RED);
    },
    async "images of the same size"({ draw, image, shows }) {
        for (const color of [RED, GREEN, BLUE, YELLOW]) {
            image(1, 1, color);
            draw();
        }
        await shows(RED, GREEN, BLUE, YELLOW);
    },
    async "a rectangle, a parameter and another size"({ call, draw, image, patch, shows }) {
        image(2, 2, RED, BLUE, RED, BLUE);
        draw();
        patch(0, 0, 1, 1, GREEN);
        draw();
        call("glTexParameteri", GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
        draw();
        image(4, 1, YELLOW, YELLOW, YELLOW, YELLOW);
        draw();
        await shows(RED, GREEN, BLUE, YELLOW);
    },
    async "rectangles of a texture from an earlier frame"({ draw, image, patch, shows }) {
        image(2, 2, RED, BLUE, RED, BLUE);
        draw();
        await shows(RED);
        draw();
        patch(0, 0, 1, 2, GREEN, GREEN);
        draw();
        patch(0, 0, 1, 1, YELLOW);
        patch(1, 0, 1, 1, RED);
        draw();
        await shows(RED, GREEN, YELLOW);
        draw();
        await shows(YELLOW);
    },
    async "a parameter of a texture from an earlier frame"({ call, draw, image, shows }) {
        image(2, 1, RED, BLUE);
        draw();
        await shows(RED);
        draw();
        call("glTexParameteri", GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
        draw();
        await shows(RED, BLUE);
        draw();
        await shows(BLUE);
    },
    async "a texture that is deleted before the frame ends"({ draw, image, remove, shows }) {
        image(1, 1, GREEN);
        draw();
        remove();
        draw();
        await shows(GREEN, WHITE);
    },
};

async function play(packet: boolean, scene: (scene: Scene) => Promise<void>): Promise<void> {
    const device = await (await navigator.gpu.requestAdapter())!.requestDevice();
    device.pushErrorScope("validation");
    const context = new OffscreenCanvas(SIZE, SIZE).getContext("webgpu")!;
    context.configure({ device, format: "rgba8unorm" });
    const backend = {
        getDevice: () => device, getContext: () => context, getQueue: () => device.queue, getFormat: () => "rgba8unorm",
    } as never;
    const executor = packet
        ? new OpenGLRemoteExecutor(backend, Promise.resolve(null), () => true)
        : new OpenGLBackendExecutor(backend);
    executor.setDrawableSize(SIZE, SIZE);
    const commands = new C.GLCommandStream(), mem = new Uint8Array(8192);
    Mem.bind(() => mem);
    const ctx = {
        commands, executor, textures: new Map(), process: { getCurrentMemory: () => mem },
        textureUnits: [C.createTextureUnit()], activeTextureUnit: 0, frameSnapshot: { texUploads: 0 }, error: 0,
        unpackAlignment: 4, unpackRowLength: 0, unpackSkipPixels: 0, unpackSkipRows: 0,
    } as unknown as C.OpenGLContext;
    const api = { ...createStateExports(ctx), ...createTextureExports(ctx) };
    const vertArena = new Float32Array(C.VERT_FLOATS * 3);
    for (const [i, x, y] of [[0, -1, -1], [1, 3, -1], [2, -1, 3]]) vertArena.set([x, y, 0, 1, 1, 1, 1, 1, 0, 0, 1, 1.25, 0.25], i * C.VERT_FLOATS);
    let column = 0;
    const call = (name: string, ...args: number[]): void => { api[name](null as never, mem, args); };
    const bind = (): void => {
        call("glBindTexture", GL_TEXTURE_2D, TEXTURE);
        call("glTexParameteri", GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
        call("glTexParameteri", GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
    };
    const clear = (color: number[]): void => {
        const c = commands.alloc(C.GLDrawCommandType.CLEAR);
        commands.i32[c * C.CMD_I32 + C.CI_CLEAR_MASK] = GL_COLOR_BUFFER_BIT;
        [C.CF_CLEAR_R, C.CF_CLEAR_G, C.CF_CLEAR_B, C.CF_CLEAR_A].forEach((at, i) => { commands.f32[c * C.CMD_F32 + at] = color[i] / 255; });
    };
    bind();
    await scene({
        call, clear,
        image(width, height, ...texels) {
            mem.set(texels.flat(), POINTER);
            call("glTexImage2D", GL_TEXTURE_2D, 0, GL_RGBA, width, height, 0, GL_RGBA, GL_UNSIGNED_BYTE, POINTER);
        },
        patch(x, y, width, height, ...texels) {
            mem.set(texels.flat(), POINTER);
            call("glTexSubImage2D", GL_TEXTURE_2D, 0, x, y, width, height, GL_RGBA, GL_UNSIGNED_BYTE, POINTER);
        },
        remove() {
            mem.set([TEXTURE, 0, 0, 0], POINTER);
            call("glDeleteTextures", 1, POINTER);
        },
        draw() {
            const i = commands.alloc(C.GLDrawCommandType.DRAW) * C.CMD_I32, I = commands.i32;
            I[i + C.CI_MODE] = GL_TRIANGLES;
            I[i + C.CI_VERT_COUNT] = 3;
            I[i + C.CI_FLAGS] = C.DF_COLOR_MASK_R | C.DF_COLOR_MASK_G | C.DF_COLOR_MASK_B | C.DF_COLOR_MASK_A;
            I[i + C.CI_TEX_ID0] = TEXTURE;
            I[i + C.CI_TEXENV0] = GL_REPLACE;
            I[i + C.CI_VP_X] = column++ * COLUMN;
            I[i + C.CI_VP_W] = COLUMN;
            I[i + C.CI_VP_H] = SIZE;
        },
        async shows(...columns) {
            const submitted = executor.executeFrame({ commands, textures: ctx.textures, vertArena }, undefined, false);
            commands.reset();
            column = 0;
            if (ctx.error || !await submitted) throw new Error(`not drawn, GL error ${ctx.error}`);
            const pixels = await executor.readPixels(0, 0, SIZE, SIZE);
            if (!pixels) throw new Error("no pixels");
            for (const [i, expected] of columns.entries()) {
                const at = (SIZE * 3 + i * COLUMN) * 4, actual = pixels.slice(at, at + 4);
                if (actual.some((value, k) => value !== expected[k])) throw new Error(`draw ${i} shows ${actual} instead of ${expected}`);
            }
        },
    });
    const error = await device.popErrorScope();
    if (error) throw new Error(error.message);
    executor.destroy();
}

const problems: string[] = [];
let checked = 0;
for (const packet of [false, true]) {
    for (const [name, scene] of Object.entries(SCENES)) {
        checked++;
        await play(packet, scene).catch(error => problems.push(`${name} (${packet ? "packets" : "same thread"}): ${error.message}`));
    }
}
await fetch("/result", { method: "POST", body: JSON.stringify({ problems, checked }) });