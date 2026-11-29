import type { Process } from "../../core/process";
import { LogCategory } from "../../core/logger";
import { acquireSplitRenderClient } from "../../render/split/render-client";
import { D3DCLEAR_TARGET, D3DFVF_DIFFUSE, D3DFVF_XYZRHW, D3DPT_TRIANGLELIST,
    D3DTOP_SELECTARG1, D3DTSS_COLOROP, D3DTSS_COLORARG1, D3DTA_DIFFUSE, D3DCULL_NONE, D3DRENDERSTATE_CULLMODE,
    DDSCAPS_3DDEVICE, DDSCAPS_TEXTURE, DDPF_RGB, DDPF_ALPHAPIXELS } from "./constants";
import type { DDrawBackingRef, DDrawPacket } from "./render-packets";
import { EMPTY_RENDER_STATES, EMPTY_TEX_STATES } from "./d3d/types";

/** @transient(each simultaneous probe owns a separate negative slot) */
let nextProbeSlot = -1;

export async function probeDDrawRenderPacket(process: Process) {
    const client = await acquireSplitRenderClient(process.dispatcher,
        { kind: "ddraw", label: "DirectDraw", logCategory: LogCategory.DDRAW, packetOnly: true });
    if (!client) throw new Error("DirectDraw render worker unavailable");

    const slot = nextProbeSlot--;
    const target: DDrawBackingRef = { id: 1, generation: 1 };
    const copy: DDrawBackingRef = { id: 2, generation: 1 };
    const colorKeyTarget: DDrawBackingRef = { id: 3, generation: 1 };
    const mipTexture: DDrawBackingRef = { id: 4, generation: 1 };
    const width = 8, height = 8;
    const description = { width, height, pitch: width * 4, caps: DDSCAPS_3DDEVICE,
        format: { flags: DDPF_RGB | DDPF_ALPHAPIXELS, bpp: 32, rMask: 0x00ff0000, gMask: 0x0000ff00, bMask: 0x000000ff, aMask: 0xff000000 } };
    const renderStates = EMPTY_RENDER_STATES.slice(), textureStates = EMPTY_TEX_STATES.slice();
    renderStates[D3DRENDERSTATE_CULLMODE] = D3DCULL_NONE;
    textureStates[D3DTSS_COLOROP] = D3DTOP_SELECTARG1;
    textureStates[D3DTSS_COLORARG1] = D3DTA_DIFFUSE;
    const vertexOffset = 4, indexOffset = vertexOffset + 3 * 20;
    const bytes = new Uint8Array(indexOffset + 6), geometry = { bytes, vertexOffset, vertexCount: 3, indexOffset };
    const view = new DataView(bytes.buffer);
    for (const [i, [x, y]] of [[0, 0], [8, 0], [0, 8]].entries()) {
        const off = vertexOffset + i * 20;
        view.setFloat32(off, x!, true); view.setFloat32(off + 4, y!, true);
        view.setFloat32(off + 8, 0.5, true); view.setFloat32(off + 12, 1, true);
        view.setUint32(off + 16, 0xffff0000, true);
        view.setUint16(indexOffset + i * 2, i, true);
    }

    const packet: DDrawPacket = { type: "batch", commands: [
        { type: "create", surface: target, description },
        { type: "create", surface: copy, description: { ...description, caps: DDSCAPS_TEXTURE } },
        { type: "create", surface: colorKeyTarget, description },
        { type: "clear", surface: target, flags: D3DCLEAR_TARGET, color: 0xff0000ff, depth: 1 },
        { type: "draw", surface: target, primitive: D3DPT_TRIANGLELIST, fvf: D3DFVF_XYZRHW | D3DFVF_DIFFUSE,
            indexCount: 3, geometry, viewport: { x: 0, y: 0, width, height, minZ: 0, maxZ: 1 },
            stages: [], renderStates, textureStates },
        { type: "copy", from: target, to: copy },
    ], finish: { type: "read", surface: copy } };
    try {
        const reply = await client.packet("ddraw", slot, packet, [bytes.buffer]) as {
            error?: string; rgba?: Uint8Array;
            metrics?: { drawReq: number; drawIndexedReq: number; skipBadRange: number; skipNoRT: number };
        };
        if (!reply.rgba || !reply.metrics) throw new Error(reply.error ?? "DirectDraw render worker returned no pixels");
        const sample = (rgba: Uint8Array, x: number, y: number) => {
            const offset = (y * width + x) * 4;
            return Array.from(rgba.subarray(offset, offset + 4));
        };
        const full = { left: 0, top: 0, right: width, bottom: height };
        const blitted = await client.packet("ddraw", slot, {
            type: "batch", commands: [
                { type: "clear", surface: colorKeyTarget, flags: D3DCLEAR_TARGET, color: 0xff00ff00, depth: 1 },
                { type: "blit", from: copy, to: colorKeyTarget, src: full, dst: full, colorKey: { low: 0xff, high: 0xff } },
            ], finish: { type: "read", surface: colorKeyTarget },
        } satisfies DDrawPacket) as { rgba?: Uint8Array; error?: string };
        if (!blitted.rgba) throw new Error(blitted.error ?? "DirectDraw color-key blit returned no pixels");
        const solid = (width: number, height: number, rgba: number[]) => {
            const pixels = new Uint8Array(width * height * 4);
            for (let i = 0; i < pixels.length; i += 4) pixels.set(rgba, i);
            return pixels;
        };
        const rgba = solid(width, height, [0, 0, 0, 255]);
        const mips = [solid(4, 4, [0, 255, 255, 255]), solid(2, 2, [255, 255, 0, 255])];
        const mip = await client.packet("ddraw", slot, {
            type: "batch", commands: [
                { type: "create", surface: mipTexture, description: { ...description, caps: DDSCAPS_TEXTURE,
                    gpuTextureFormat: "rgba8unorm" }, mipCount: 3 },
                { type: "upload", surface: mipTexture, rgba, mips },
            ], finish: { type: "read", surface: mipTexture, level: 2 },
        } satisfies DDrawPacket, [rgba.buffer, ...mips.map(level => level.buffer)]) as { rgba?: Uint8Array; error?: string };
        if (mip.rgba?.length !== 16) throw new Error(mip.error ?? "Missing 2x2 DirectDraw mip");
        const released = await client.packet("ddraw", slot, { type: "batch",
            commands: [{ type: "release", surface: copy }], finish: { type: "read", surface: copy } } satisfies DDrawPacket) as { error?: string };
        return { inside: sample(reply.rgba, 1, 1), outside: sample(reply.rgba, 7, 7), metrics: reply.metrics,
            keyedInside: sample(blitted.rgba, 1, 1), keyedOutside: sample(blitted.rgba, 7, 7),
            mipPixel: Array.from(mip.rgba.subarray(0, 4)),
            rejectedReleasedBacking: released.error?.includes("invalid DirectDraw backing") === true };
    } finally {
        await client.packet("ddraw", slot, { type: "drop" } satisfies DDrawPacket);
    }
}
