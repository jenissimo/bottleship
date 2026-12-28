import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { WebGPUBackend } from "../../src/worker/backends/webgpu/webgpu-backend";
import { DDrawWebGPUExecutor } from "../../src/worker/backends/webgpu/ddraw/ddraw-backend-executor";
import { GlideBackendExecutor } from "../../src/worker/backends/webgpu/glide/glide-backend-executor";
import { OpenGLBackendExecutor } from "../../src/worker/backends/webgpu/opengl/opengl-backend-executor";
import { replayRenderPacket } from "../../src/worker/render/split/render-packets";

const spies: Array<{ mockRestore(): void }> = [];
const usage = (globalThis as { GPUTextureUsage?: unknown }).GPUTextureUsage;
afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    (globalThis as { GPUTextureUsage?: unknown }).GPUTextureUsage = usage;
});

function unconfiguringCanvas(failure?: Error) {
    (globalThis as { GPUTextureUsage?: unknown }).GPUTextureUsage = { RENDER_ATTACHMENT: 16, COPY_DST: 2, COPY_SRC: 1 };
    const log = { configures: 0, transfers: 0 };
    let configured = false;
    const canvas = {
        width: 640, height: 480,
        transferToImageBitmap() {
            configured = false;
            log.transfers++;
            return { width: 640, height: 480, close() {} };
        },
    } as unknown as OffscreenCanvas;
    const context = {
        canvas,
        configure() { configured = true; log.configures++; },
        getCurrentTexture() {
            if (failure) throw failure;
            if (!configured) throw new DOMException("Canvas not configured", "InvalidStateError");
            return { width: 640, height: 480, createView: () => ({}) };
        },
    };
    const queue = { submit() {} };
    const device = { queue, createCommandEncoder: () => ({ finish: () => ({}) }) };
    const backend = new WebGPUBackend();
    Object.assign(backend, { context, device, queue, format: "bgra8unorm", drawTexture() {} });
    context.configure();
    return { backend, canvas, log };
}

const present = (backend: WebGPUBackend) => () => { backend.getContext()!.getCurrentTexture(); return true; };

function openglFrame(presents = true) {
    return { type: "frame", width: 640, height: 480, present: presents, audit: false, count: 0,
        i32: new Int32Array(), f32: new Float32Array(), vertices: new Float32Array(), changed: [], removed: [] };
}

describe("render packets on a canvas that loses its configuration with each transfer", () => {
    test("OpenGL presents every frame", async () => {
        const { backend, canvas, log } = unconfiguringCanvas();
        spies.push(spyOn(OpenGLBackendExecutor.prototype, "executeFrame").mockImplementation(present(backend)));
        for (let i = 0; i < 3; i++) {
            const { value } = await replayRenderPacket(backend, canvas, { api: "opengl", slot: 9101, command: openglFrame() } as never);
            expect(value).toMatchObject({ submitted: true, bitmap: { width: 640 } });
        }
        expect(log).toEqual({ configures: 3, transfers: 3 });
    });

    test("Glide presents every frame", async () => {
        const { backend, canvas, log } = unconfiguringCanvas();
        spies.push(spyOn(GlideBackendExecutor.prototype, "executeFrame").mockImplementation(present(backend)));
        const command = { type: "frame", frame: {}, commands: new Int32Array(), vertices: new Uint32Array(), present: true, mirror: false };
        for (let i = 0; i < 3; i++) {
            const { value } = await replayRenderPacket(backend, canvas, { api: "glide", slot: 9102, command } as never);
            expect(value).toMatchObject({ submitted: true, bitmap: { width: 640 } });
        }
        expect(log).toEqual({ configures: 3, transfers: 3 });
    });

    test("DirectDraw presents every frame", async () => {
        const { backend, canvas, log } = unconfiguringCanvas();
        spies.push(spyOn(DDrawWebGPUExecutor.prototype as never as { buildDeviceResources(): void }, "buildDeviceResources")
            .mockImplementation(() => {}));
        spies.push(spyOn(DDrawWebGPUExecutor.prototype, "prepareSurfaceReadback")
            .mockReturnValue({ width: 640, height: 480, createView: () => ({}) } as never));
        const surface = { id: 1, generation: 1 };
        const create = { type: "create", surface, description: { width: 640, height: 480, pitch: 2560, caps: 0, format: {} } };
        for (let i = 0; i < 3; i++) {
            const command = { type: "batch", commands: i ? [] : [create], finish: { type: "present", surface, background: { r: 0, g: 0, b: 0, a: 1 } } };
            const { value } = await replayRenderPacket(backend, canvas, { api: "ddraw", slot: 9103, command } as never);
            expect(value).toMatchObject({ bitmap: { width: 640 } });
        }
        expect(log).toEqual({ configures: 3, transfers: 3 });
    });

    test("a frame without a present leaves the canvas alone and other failures propagate", async () => {
        const { backend, canvas, log } = unconfiguringCanvas(new TypeError("device lost"));
        spies.push(spyOn(OpenGLBackendExecutor.prototype, "executeFrame").mockReturnValue(true));
        await replayRenderPacket(backend, canvas, { api: "opengl", slot: 9104, command: openglFrame(false) } as never);
        await expect(replayRenderPacket(backend, canvas, { api: "opengl", slot: 9104, command: openglFrame() } as never))
            .rejects.toThrow("device lost");
        expect(log).toEqual({ configures: 1, transfers: 0 });
    });
});
