import { afterEach, expect, spyOn, test } from "bun:test";
import { GLCommandStream, GLVertexArena, VERT_FLOATS } from "../../src/worker/modules/opengl32/context";
import { OpenGLRemoteExecutor } from "../../src/worker/modules/opengl32/remote-executor";
import { replayOpenGLPacket, type OpenGLPacket } from "../../src/worker/modules/opengl32/render-packets";
import { OpenGLBackendExecutor } from "../../src/worker/backends/webgpu/opengl/opengl-backend-executor";
import { System } from "../../src/worker/core/system";
import type { WebGPUBackend } from "../../src/worker/backends/webgpu/webgpu-backend";

const spies: { mockRestore(): void }[] = [];
afterEach(() => { for (const spy of spies.splice(0)) spy.mockRestore(); });

test("frames of any size arrive as they were drawn, in memory that the renderer gave back", async () => {
    const seen: number[][] = [], sizes: number[] = [];
    spies.push(spyOn(System, "getInstance").mockReturnValue({ services: { render: {} } } as never));
    spies.push(spyOn(OpenGLBackendExecutor.prototype, "executeFrame").mockImplementation((({ vertArena }: { vertArena: Float32Array }) => { seen.push([...vertArena]); return true; }) as never));
    const backend = { kind: "webgpu", getCanvasSize: () => ({ width: 4, height: 4 }), ensureCanvasConfigured() {} } as unknown as WebGPUBackend;
    const canvas = { transferToImageBitmap: () => null } as unknown as OffscreenCanvas;
    const client = {
        async packet(_api: string, at: number, packet: OpenGLPacket, transfer: Transferable[]) {
            if (packet.type === "frame") sizes.push(packet.vertices.buffer.byteLength);
            const { value, transfer: back } = await replayOpenGLPacket(backend, canvas, at, structuredClone(packet, { transfer }));
            return structuredClone(value, { transfer: back });
        },
    };
    const executor = new OpenGLRemoteExecutor(backend, Promise.resolve(client as never), () => true);
    executor.setDrawableSize(4, 4);
    const commands = new GLCommandStream(), arena = new GLVertexArena(), sent: number[][] = [];
    for (const vertices of [40, 44, 3, 0, 48, 200, 180, 7]) {
        arena.reset(); arena.reserve(vertices);
        for (let i = 0; i < vertices * VERT_FLOATS; i++) arena.data[i] = sent.length * 10000 + i;
        arena.used = vertices * VERT_FLOATS;
        sent.push([...arena.data.subarray(0, arena.used)]);
        const done = executor.executeFrame({ commands, vertArena: arena.data, usedVertices: arena.used, textures: new Map() }, undefined, false);
        arena.data.fill(-1);
        await done;
    }
    expect(seen).toEqual(sent);
    expect(sizes[1]).toBe(sizes[0]);
    expect(sizes[4]).toBe(sizes[0]);
    expect(sizes[6]).toBe(sizes[5]);
});
