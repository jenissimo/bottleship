import type { WebGPUBackend } from "../../backends/webgpu/webgpu-backend";
import { OpenGLBackendExecutor } from "../../backends/webgpu/opengl/opengl-backend-executor";
import type { ReadbackRect } from "../../backends/webgpu/opengl/opengl-readback";
import { GLCommandStream } from "./context";
import type { GLTextureChange } from "./texture-changes";
import { keepTexels, type GLTextureObject } from "./texture-object";
import type { GLWorkExecutorAudit } from "./work-digest";
import type { GLFramePacket } from "./frame-data";
import type { RenderPacketReply } from "../../render/split/render-packets";
import { getPresentRect, type PublishedPresentRect } from "../../backends/webgpu/shared/present-geometry";

export type OpenGLPacket =
    | { type: "frame"; width: number; height: number; present: boolean; audit: boolean;
        count: number; i32: Int32Array; f32: Float32Array; vertices: Float32Array;
        /** The textures as they are after the batch. Images without texels are here already, or `textureChanges` has them. */
        changed: GLTextureObject[]; removed: number[]; resetTextures?: boolean;
        textureChanges?: { list: GLTextureChange[]; bases: Map<number, GLTextureObject> };
        programs?: GLFramePacket | null;
        queries?: readonly number[];
        /** Where the samples of queries go. It comes once, with the first of them. */
        queryAnswers?: MessagePort }
    | { type: "texture-read"; id: number; index: number; part?: ReadbackRect }
    | { type: "read"; x: number; y: number; width: number; height: number; depth: boolean }
    | { type: "seed"; rgba: Uint8Array; width: number; height: number }
    | { type: "drop" };

export interface OpenGLFrameReply {
    submitted: boolean;
    bitmap: ImageBitmap | null;
    audit?: GLWorkExecutorAudit;
    space: ReturnType<OpenGLBackendExecutor["getRenderSpace"]>;
    rect: PublishedPresentRect | null;
    /** Buffers or programs that the frame counted on were not there. */
    objectsLost?: boolean;
    texturesLost?: boolean;
    /** The vertices of the packet, whose memory the next frames can use. */
    vertices?: Float32Array;
}

type Renderer = { executor: OpenGLBackendExecutor; commands: GLCommandStream; textures: Map<number, GLTextureObject>; answers: MessagePort | null };
/** @transient(render-worker resources keyed by the lifetime of a front executor) */
const renderers = new Map<number, Renderer>();

export function repaintLocalOpenGLSlot(slot: number): void {
    renderers.get(slot)?.executor.repaintLastFrame();
}

export async function replayOpenGLPacket(
    backend: WebGPUBackend, canvas: OffscreenCanvas | null, slot: number, packet: OpenGLPacket,
): Promise<RenderPacketReply> {
    let renderer = renderers.get(slot);
    if (packet.type === "drop") {
        renderer?.executor.destroy();
        renderer?.answers?.close();
        renderers.delete(slot);
        return { value: true, transfer: [] };
    }
    if (!renderer) {
        const created: Renderer = { executor: new OpenGLBackendExecutor(backend, true), commands: new GLCommandStream(), textures: new Map(), answers: null };
        created.executor.onQueryResults = samples => { if (samples) created.answers?.postMessage(samples, [samples.buffer]); };
        renderers.set(slot, renderer = created);
    }
    if (packet.type === "frame" && packet.queryAnswers) renderer.answers = packet.queryAnswers;

    const { executor, commands, textures } = renderer;
    if (packet.type === "seed") {
        executor.seedColor(packet.rgba, packet.width, packet.height);
        return { value: true, transfer: [] };
    }
    if (packet.type === "read" || packet.type === "texture-read") {
        const texels = packet.type === "texture-read" ? await executor.readTexture(packet.id, packet.index, packet.part)
            : await executor[packet.depth ? "readDepth" : "readPixels"](packet.x, packet.y, packet.width, packet.height);
        return { value: texels, transfer: texels?.buffer instanceof ArrayBuffer ? [texels.buffer] : [] };
    }

    if (packet.resetTextures) textures.clear();
    const textureChanges = packet.textureChanges;
    if (textureChanges) for (const [id, base] of textureChanges.bases) keepTexels(base, textures.get(id));
    for (const id of packet.removed) textures.delete(id);
    for (const texture of packet.changed) textures.set(texture.id, keepTexels(texture, textures.get(texture.id)));
    commands.restore(packet.count, packet.i32, packet.f32);
    if (textureChanges) commands.textureChanges.restore(textureChanges.list, textureChanges.bases);
    executor.setDrawableSize(packet.width, packet.height);
    const audit: GLWorkExecutorAudit | undefined = packet.audit
        ? { encodedDraws: 0, encodedVertices: 0, submissions: 0 }
        : undefined;
    if (canvas && packet.present) backend.ensureCanvasConfigured();
    let objectsLost = false, texturesLost = false;
    executor.onObjectsLost = () => { objectsLost = true; };
    executor.onTexturesLost = () => { texturesLost = true; };
    const submitted = executor.executeFrame({ commands, vertArena: packet.vertices, textures, programs: packet.programs, queries: packet.queries }, audit, packet.present);
    const bitmap = submitted && packet.present ? canvas?.transferToImageBitmap() ?? null : null;
    const value: OpenGLFrameReply = { submitted, bitmap, audit, space: executor.getRenderSpace(), rect: bitmap ? getPresentRect() : null, objectsLost, texturesLost };
    const transfer: Transferable[] = bitmap ? [bitmap] : [];
    // Without a canvas this is the thread that sent the packet, and nothing was transferred.
    if (canvas && packet.vertices.buffer instanceof ArrayBuffer) {
        value.vertices = packet.vertices;
        transfer.push(packet.vertices.buffer);
    }
    return { value, transfer };
}
