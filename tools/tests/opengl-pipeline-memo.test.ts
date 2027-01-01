import { expect, test } from "bun:test";
import { OpenGLBackendExecutor } from "../../src/worker/backends/webgpu/opengl/opengl-backend-executor";
import { OpenGL32 } from "../../src/worker/modules/opengl32/index";
import { emitDrawCommandFlat } from "../../src/worker/modules/opengl32/immediate";
import { VERT_FLOATS } from "../../src/worker/modules/opengl32/context";

const G = globalThis as Record<string, unknown>;
G.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 };
G.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };
G.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
G.GPUColorWrite ??= { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 };

let ids = 0, sets = 0, uniformBlocks = 0;
function fakeObj(kind: string, extra: Record<string, unknown> = {}): any {
    const id = `${kind}#${++ids}`;
    return new Proxy({ __id: id, ...extra }, {
        get(t: any, p) {
            if (p in t) return t[p];
            if (p === "then" || typeof p === "symbol") return undefined;
            return (...a: unknown[]) => fakeObj(`${kind}.${String(p)}`, a[0] && typeof a[0] === "object" ? { ...(a[0] as object) } : {});
        },
    });
}

function frame(memo: boolean, breakIt = false): string[] {
    sets = 0;
    ids = 0;
    const draws: string[] = [];
    const state: Record<string, string> = {};
    const pass = () => new Proxy({}, { get: (_t, p) => (...a: any[]) => {
        const name = String(p);
        if (name.startsWith("set")) sets++;
        const idOf = (x: any) => (x && x.__id) || JSON.stringify(x);
        if (name === "setPipeline") state.pipe = idOf(a[0]);
        else if (name === "setViewport") state.vp = JSON.stringify(a);
        else if (name === "setBindGroup") state.bg = idOf(a[1]) + "@" + e.uniformStaging.subarray(a[2][0] / 4, a[2][0] / 4 + 44);
        else if (name === "setVertexBuffer") state.vbOff = String(a[2] ?? 0);
        else if (name === "setScissorRect") state.sc = JSON.stringify(a);
        else if (name === "draw") draws.push(JSON.stringify([state.pipe, state.vp, state.bg, state.sc, "v", Number(state.vbOff) / 64 + (a[2] ?? 0), a[0]]));
        return undefined;
    } });
    const encoder = new Proxy({}, { get: (_t, p) => (...a: any[]) => String(p) === "beginRenderPass" ? pass() : fakeObj("enc." + String(p)) });
    const device = fakeObj("device", { createCommandEncoder: () => encoder, limits: { minUniformBufferOffsetAlignment: 256, maxTextureDimension2D: 8192 } });
    const queue = fakeObj("queue", { writeBuffer: () => undefined, writeTexture: () => undefined, submit: () => undefined });
    const context = fakeObj("ctx", { canvas: { width: 640, height: 480 }, getCurrentTexture: () => fakeObj("tex") });
    const backend = fakeObj("backend", { getDevice: () => device, getQueue: () => queue, getContext: () => context, getFormat: () => "bgra8unorm", drawTexture: () => undefined });
    const e = new OpenGLBackendExecutor(backend as any) as any;
    if (breakIt) { let first: any = null; const orig = e.getOrCreatePipeline.bind(e); e.getOrCreatePipeline = (d: any, c: any) => (first ??= orig(d, c)); }
    if (!memo) {
        const stateOf = e.stateOf.bind(e), stageUniforms = e.stageUniforms.bind(e);
        e.stageUniforms = () => {
            const words = e.uniformScratchU32, own = words.slice();
            words.fill(e.uniformCursor + 1);
            stageUniforms();
            words.set(own);
            return stageUniforms();
        };
        e.stateOf = (target: unknown) => { e.passState.pass = e.lastPipeline = e.lastBindGroup = null; return stateOf(target); };
    }
    const capacity = e.ensureUniformCapacity.bind(e);
    e.ensureUniformCapacity = (d: unknown, draws: number) => { capacity(d, draws * 2); };
    e.getDrawableSize = () => [640, 480];
    const mem = new Uint8Array(1 << 16);
    const disp = { registerWriteBufferFunction: () => true, registerZeroArgWriteBufferFunction: () => true, registerPtrDerefWriteBufferFunction: () => true };
    const gl = new OpenGL32();
    gl.initialize({ getCurrentMemory: () => mem, dispatcher: disp } as any);
    const ctx = gl.getContext() as any;
    ctx.renderMode = 0x1C00;
    ctx.polygonModeFront = 0x1B02;
    for (let k = 0; k < 90; k++) {
        const toggle = (cap: number, on: boolean) => { if (on) ctx.enableFlags.add(cap); else ctx.enableFlags.delete(cap); };
        toggle(0x0BE2, k % 7 < 3);
        toggle(0x0B71, k % 5 !== 0);
        toggle(0x0B44, k % 4 === 1);
        toggle(0x0B90, k % 13 === 6);
        toggle(0x0C11, k % 6 < 2);
        toggle(0x0BC0, k % 9 < 4);
        Object.assign(ctx, { scissorX: k >> 4, scissorY: 3, scissorW: 90, scissorH: 70, viewportX: (k >> 3) * 2, viewportY: 0, viewportW: 300, viewportH: 200 + (k >> 5) });
        if (k % 29 === 28) (gl as any).exports.glClear(null, mem, [0x4100]);
        const mode = k % 3 === 0 ? 0x0004 : 0x0007;
        const count = mode === 0x0004 ? 6 : 8;
        const data = new Float32Array(count * VERT_FLOATS).fill(0.25);
        for (let v = 0; v < count; v++) data[v * VERT_FLOATS + 3] = 1;
        emitDrawCommandFlat(ctx, mode, data, count, false);
    }
    e.executeFrame({ commands: ctx.commands, vertArena: ctx.vertArena.data, textures: new Map() });
    uniformBlocks = e.uniformCursor;
    return draws;
}

test("a draw tells the pass what differs from the draw before it, and nothing else", () => {
    const on = frame(true), fewer = sets, blocks = uniformBlocks;
    const off = frame(false), all = sets;
    expect(off.length).toBeGreaterThan(30);
    expect(new Set(off.map((d) => JSON.parse(d)[0])).size).toBeGreaterThan(3);
    expect(new Set(off.map((d) => JSON.parse(d)[1])).size).toBeGreaterThan(5);
    expect(on).toEqual(off);
    expect(fewer).toBeLessThan(all * 0.7);
    expect(blocks).toBeLessThan(on.length);
    expect(uniformBlocks).toBe(on.length * 2);
});

test("the draw list sees a pipeline served for the wrong state", () => {
    expect(frame(false, true)).not.toEqual(frame(false));
});
