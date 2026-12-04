import type { WebGPUBackend } from "../../backends/webgpu/webgpu-backend";
import type { RenderRequest } from "./render-twin";
import { replayOpenGLPacket, type OpenGLPacket } from "../../modules/opengl32/render-packets";
import { replayGlidePacket, type GlidePacket } from "../../modules/glide2x/render-packets";
import { replayDDrawPacket, type DDrawPacket } from "../../modules/ddraw/render-packets";

export interface RenderPacketReply {
    value: unknown;
    transfer: Transferable[];
}

export async function replayRenderPacket(
    backend: WebGPUBackend, canvas: OffscreenCanvas, msg: RenderRequest,
): Promise<RenderPacketReply> {
    if (msg.api === "opengl" && typeof msg.slot === "number") {
        return replayOpenGLPacket(backend, canvas, msg.slot, msg.command as OpenGLPacket);
    }
    if (msg.api === "glide" && typeof msg.slot === "number") {
        return replayGlidePacket(backend, canvas, msg.slot, msg.command as GlidePacket);
    }
    if (msg.api === "ddraw" && typeof msg.slot === "number") {
        return replayDDrawPacket(backend, canvas, msg.slot, msg.command as DDrawPacket);
    }
    throw new Error(`unknown render packet target ${String(msg.api)}`);
}
