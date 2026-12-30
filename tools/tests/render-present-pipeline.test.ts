/**
 * GL and Glide presents on the shared render worker keep one frame in flight: a swap
 * returns once its frame is submitted, and the next swap waits for that frame only.
 * The ledgers (guest/canvas presents, the GL work digest) must match the local path.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { PresentPipeline } from "../../src/worker/render/split/present-pipeline";
import { CMD_I32, GLCommandStream, GLDrawCommandType, GLVertexArena, VERT_FLOATS,
    CI_MODE, CI_VERT_COUNT, CI_VERT_OFFSET, CI_VP_H, CI_VP_W, type OpenGLContext } from "../../src/worker/modules/opengl32/context";
import { GLFrameData } from "../../src/worker/modules/opengl32/frame-data";
import { GL_TRIANGLES } from "../../src/worker/modules/opengl32/constants";
import { createGLObjects } from "../../src/worker/modules/opengl32/objects";
import { OpenGLPresenter } from "../../src/worker/modules/opengl32/presenter";
import { OpenGLRemoteExecutor } from "../../src/worker/modules/opengl32/remote-executor";
import { createTexture, nextTextureVersion, TextureTarget } from "../../src/worker/modules/opengl32/texture-object";
import { armGLWorkDigest, offGLWorkDigest, readGLWorkDigest, type GLWorkExecutorAudit } from "../../src/worker/modules/opengl32/work-digest";
import { GlidePresenter } from "../../src/worker/modules/glide2x/presenter";
import type { GlideContext } from "../../src/worker/modules/glide2x/context";
import { replayGlidePacket, type GlidePacket, type GlideFrameReply } from "../../src/worker/modules/glide2x/render-packets";
import { GlideBackendExecutor } from "../../src/worker/backends/webgpu/glide/glide-backend-executor";
import type { SplitRenderClient } from "../../src/worker/render/split/render-client";
import type { WebGPUBackend } from "../../src/worker/backends/webgpu/webgpu-backend";
import { System } from "../../src/worker/core/system";

const originalSystem = System.getInstance;
afterEach(() => { System.getInstance = originalSystem; offGLWorkDigest(); });

function deferred<T>() {
    let resolve!: (value: T) => void, reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}
const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

/** Render services whose present serial advances on guest presents only, as runtime-services does. */
function renderServices(active: () => unknown) {
    const counts = { guest: 0, canvas: 0, serial: 20 };
    const render = {
        setActive() {}, getActive: active, getPresentSerial: () => counts.serial,
        notifyGuestPresent() { counts.guest++; counts.serial++; },
        notifyCanvasPresent() { counts.canvas++; },
        notifyPresent() { counts.guest++; counts.serial++; counts.canvas++; },
    };
    return { counts, render };
}

describe("PresentPipeline", () => {
    test("nothing outstanding until a frame is tracked, cleared when it settles either way", async () => {
        const pipeline = new PresentPipeline();
        expect(pipeline.previous()).toBeUndefined();
        const ok = deferred<void>();
        pipeline.track(ok.promise);
        expect(pipeline.previous()).toBeInstanceOf(Promise);
        ok.resolve();
        await settle();
        expect(pipeline.previous()).toBeUndefined();
        const failed = deferred<void>();
        pipeline.track(failed.promise);
        failed.reject(new Error("lost"));
        await pipeline.previous();
        expect(pipeline.previous()).toBeUndefined();
    });
});

function glContext(): OpenGLContext {
    const ctx = { frameId: 10, commands: new GLCommandStream(), vertArena: new GLVertexArena(16), frame: new GLFrameData(),
        objects: createGLObjects(), textures: new Map(), drawableDC: 0,
        frameSnapshot: { presents: 0, drawCalls: 1, clearCalls: 0, texUploads: 0, vertexCount: 3 } } as unknown as OpenGLContext;
    return ctx;
}
function recordTriangle(ctx: OpenGLContext): void {
    const c = ctx.commands.alloc(GLDrawCommandType.DRAW), i = c * CMD_I32;
    ctx.commands.i32[i + CI_MODE] = GL_TRIANGLES;
    ctx.commands.i32[i + CI_VERT_OFFSET] = 0;
    ctx.commands.i32[i + CI_VERT_COUNT] = 3;
    ctx.commands.i32[i + CI_VP_W] = 640; ctx.commands.i32[i + CI_VP_H] = 480;
    ctx.vertArena.used = 3 * VERT_FLOATS;
}
function encode(audit?: GLWorkExecutorAudit) {
    if (!audit) return;
    audit.encodedDraws++; audit.encodedVertices += 3; audit.submissions++;
}

/** An executor that answers either at once (local) or when the test releases the frame (remote). */
function glExecutor(remote: boolean) {
    const frames: Array<{ resolve: (ok: boolean) => void; audit?: GLWorkExecutorAudit }> = [];
    let submitted = 0;
    const executor = {
        setDrawableSize() {}, getDrawableSize: () => [640, 480], hasPendingPresentation: () => false,
        executeFrame(_input: unknown, audit?: GLWorkExecutorAudit): boolean | Promise<boolean> {
            submitted++;
            if (!remote) { encode(audit); return true; }
            const frame = deferred<boolean>();
            frames.push({ resolve: ok => { encode(audit); frame.resolve(ok); }, audit });
            return frame.promise;
        },
    };
    return { executor, frames, submitted: () => submitted };
}

describe("OpenGL presenter", () => {
    test("swap returns after submission, the next swap waits for the previous frame only", async () => {
        const ctx = glContext();
        let presenter!: OpenGLPresenter;
        const { counts, render } = renderServices(() => presenter);
        System.getInstance = () => ({ services: { render } }) as unknown as System;
        const fake = glExecutor(true);
        ctx.executor = fake.executor as unknown as OpenGLContext["executor"];
        presenter = new OpenGLPresenter(ctx);

        recordTriangle(ctx);
        expect(presenter.present()).toBeUndefined();
        expect(fake.submitted()).toBe(1);
        expect(ctx.commands.count).toBe(0);

        recordTriangle(ctx);
        const second = presenter.present();
        expect(second).toBeInstanceOf(Promise);
        await settle();
        expect(fake.submitted()).toBe(1);
        expect(ctx.commands.count).toBe(1);

        fake.frames[0]!.resolve(true);
        await second;
        expect(fake.submitted()).toBe(2);
        expect(counts.canvas).toBe(1);

        fake.frames[1]!.resolve(true);
        await settle();
        expect(counts).toEqual({ guest: 2, canvas: 2, serial: 22 });
    });

    test("the work digest and present ledgers match the local executor", async () => {
        const runs: unknown[] = [];
        for (const remote of [false, true]) {
            const ctx = glContext();
            let presenter!: OpenGLPresenter;
            const { counts, render } = renderServices(() => presenter);
            System.getInstance = () => ({ services: { render } }) as unknown as System;
            const fake = glExecutor(remote);
            ctx.executor = fake.executor as unknown as OpenGLContext["executor"];
            presenter = new OpenGLPresenter(ctx);
            armGLWorkDigest(ctx, { frames: 3 });
            for (let f = 0; f < 3; f++) {
                recordTriangle(ctx);
                const pending = presenter.present();
                if (remote && f > 0) fake.frames[f - 1]!.resolve(true);
                await pending;
            }
            if (remote) fake.frames[2]!.resolve(true);
            await settle();
            const report = readGLWorkDigest(ctx);
            expect(report.status).toBe("complete");
            runs.push({ counts: { ...counts }, frames: report.frames.map(row => [row.commands, row.vertices, row.encodedDraws,
                row.submissions, row.returned, row.hostSerialBefore, row.hostSerialAfter, row.digest]) });
            offGLWorkDigest();
        }
        expect(runs[1]).toEqual(runs[0]);
    });
});

/** A render client whose replies the test releases one at a time, in order. */
function heldClient() {
    const sent: Array<{ command: { type: string; resetTextures?: boolean; changed?: unknown[] }; reply: ReturnType<typeof deferred<unknown>> }> = [];
    const client = {
        packet(_api: string, _slot: number, command: { type: string }) {
            const reply = deferred<unknown>();
            sent.push({ command, reply });
            return reply.promise;
        },
    } as unknown as SplitRenderClient;
    return { client, sent };
}
const fakeBackend = { getCanvasSize: () => ({ width: 640, height: 480 }) } as unknown as WebGPUBackend;
const frameReply = { submitted: true, bitmap: null, space: { guestW: 640, guestH: 480, renderW: 640, renderH: 480, scale: 1 }, rect: null };

describe("OpenGL remote executor", () => {
    test("a read issued after a swap is sent only once that frame was answered", async () => {
        const { client, sent } = heldClient();
        const executor = new OpenGLRemoteExecutor(fakeBackend, Promise.resolve(client), () => true);
        const ctx = glContext();
        recordTriangle(ctx);
        const frame = executor.executeFrame({ commands: ctx.commands, vertArena: ctx.vertArena.data,
            usedVertices: ctx.vertArena.used, textures: ctx.textures });
        const read = executor.readPixels(0, 0, 4, 4);
        await settle();
        expect(sent.map(s => s.command.type)).toEqual(["frame"]);
        sent[0]!.reply.resolve(frameReply);
        await settle();
        expect(sent.map(s => s.command.type)).toEqual(["frame", "read"]);
        const pixels = new Uint8Array(64);
        sent[1]!.reply.resolve(pixels);
        expect(await frame).toBe(true);
        expect(await read).toBe(pixels);
    });

    test("a failed frame makes the next one replace the worker's whole texture set", async () => {
        const { client, sent } = heldClient();
        const executor = new OpenGLRemoteExecutor(fakeBackend, Promise.resolve(client), () => true);
        const ctx = glContext();
        const texture = createTexture(5, TextureTarget.D2);
        texture.images = [{ width: 1, height: 1, internalFormat: 4, layout: "rgba8unorm", samples: 0, data: new Uint8Array(4), dirty: true, version: nextTextureVersion() }];
        ctx.textures.set(5, texture);
        const input = () => ({ commands: ctx.commands, vertArena: ctx.vertArena.data, usedVertices: 0, textures: ctx.textures });
        const first = executor.executeFrame(input());
        await settle();
        sent[0]!.reply.resolve({ error: "worker lost the frame" });
        await expect(first).rejects.toThrow("worker lost the frame");
        const second = executor.executeFrame(input());
        await settle();
        expect(sent[1]!.command.resetTextures).toBe(true);
        expect(sent[1]!.command.changed).toHaveLength(1);
        sent[1]!.reply.resolve(frameReply);
        await second;
        void executor.executeFrame(input());
        await settle();
        expect(sent[2]!.command.resetTextures).toBe(false);
        expect(sent[2]!.command.changed).toHaveLength(0);
        sent[2]!.reply.resolve(frameReply);
        await settle();
        ctx.commands.textureChanges.define(texture, () => { texture.maxAnisotropy = 8; });
        void executor.executeFrame(input());
        await settle();
        expect(sent[3]!.command.changed).toHaveLength(1);
    });
});

function glideContext(executor: unknown): GlideContext {
    const stream = {
        commandCount: 0, getVertexCount() { return this.commandCount * 3; }, onlyClears: () => false,
        reset() { this.commandCount = 0; },
    };
    return {
        winOpen: true, width: 4, height: 2, lfbSurfaces: new Map(), stream, lfbWriteMark: -1, lfbReadThisFrame: false,
        runtime: { fogTable: new Uint8Array(64) }, executor, diagnostics: { push() {}, getRecent: () => [] },
        frameSnapshot: { frameId: 1, presents: 0, drawCalls: 0, lastSwap: null, frameCounters: {} },
    } as unknown as GlideContext;
}

describe("Glide presenter", () => {
    test("grBufferSwap returns after submission and the next swap waits for the previous frame", async () => {
        const frames: Array<(ok: boolean) => void> = [];
        const executor = {
            hasPendingPresentation: () => false, getPipelineCacheStats: () => ({ hits: 0, misses: 0, size: 0 }),
            executeFrame() { const d = deferred<boolean>(); frames.push(d.resolve); return d.promise; },
        };
        const context = glideContext(executor);
        let presenter!: GlidePresenter;
        const { counts, render } = renderServices(() => presenter);
        const gdiContext = { hasOverlayContent: () => false, isOverlayDirty: () => false, clearOverlayDirty() {} };
        const videoRouting = { resolvePlanePlan: () => ({ onScreen: false, canvas: null }) };
        System.getInstance = () => ({ services: { render }, gdiContext, videoRouting }) as unknown as System;
        presenter = new GlidePresenter(context);
        const stream = context.stream as unknown as { commandCount: number };

        stream.commandCount = 1;
        expect(presenter.presentFrame(0)).toBe(true);
        expect(frames).toHaveLength(1);
        stream.commandCount = 1;
        const second = presenter.presentFrame(0);
        expect(second).toBeInstanceOf(Promise);
        await settle();
        expect(frames).toHaveLength(1);
        frames[0]!(true);
        expect(await second).toBe(true);
        expect(frames).toHaveLength(2);
        frames[1]!(true);
        await settle();
        expect(counts).toEqual({ guest: 2, canvas: 2, serial: 22 });
    });
});

describe("Glide render packets", () => {
    test("the framebuffer mirror crosses the worker boundary only when a readback replaced it", async () => {
        const proto = GlideBackendExecutor.prototype as unknown as Record<string, unknown>;
        const saved = Object.fromEntries(["executeFrame", "getFramebufferMirror", "getFramebufferMirrorSerial",
            "enableFramebufferMirror", "getMetrics", "getPipelineCacheStats", "destroy"].map(k => [k, proto[k]]));
        let serial = 0;
        Object.assign(proto, {
            executeFrame: () => true, enableFramebufferMirror() {}, destroy() {},
            getFramebufferMirror: () => ({ rgba: new Uint8Array(32), width: 4, height: 2 }),
            getFramebufferMirrorSerial: () => serial,
            getMetrics: () => ({}), getPipelineCacheStats: () => ({ hits: 0, misses: 0, size: 0 }),
        });
        try {
            const backend = {} as WebGPUBackend;
            const frame = (): GlidePacket => ({ type: "frame", frame: {} as never, commands: new Int32Array(0),
                vertices: new Uint32Array(0), present: false, mirror: true });
            const mirrors: boolean[] = [];
            for (const bump of [true, false, true]) {
                if (bump) serial++;
                const reply = (await replayGlidePacket(backend, null, -77, frame())).value as GlideFrameReply;
                mirrors.push(reply.mirror !== null);
            }
            expect(mirrors).toEqual([true, false, true]);
            await replayGlidePacket(backend, null, -77, { type: "drop" });
        } finally {
            Object.assign(proto, saved);
        }
    });
});
