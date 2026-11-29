import type { DDrawContext } from "./context";
import type { RenderSurface } from "./com-objects";
import { DDrawWorkerCapture, ddrawWorkerCaptures } from "./worker-capture";
import { readGpuTextureRgba } from "../../backends/webgpu/shared/gpu-readback";
import { LogCategory } from "../../core/logger";
import { acquireSplitRenderClient } from "../../render/split/render-client";
import { D3DCLEAR_TARGET, D3DFVF_DIFFUSE, D3DFVF_XYZRHW, D3DFVF_TEX1, D3DPT_TRIANGLELIST,
    D3DTOP_SELECTARG1, D3DTSS_COLOROP, D3DTSS_COLORARG1, D3DTA_DIFFUSE, D3DCULL_NONE, D3DRENDERSTATE_CULLMODE,
    D3DRENDERSTATE_ZENABLE, D3DRENDERSTATE_ZFUNC, D3DCMP_LESSEQUAL, D3DCMP_EQUAL,
    D3DRENDERSTATE_STENCILENABLE, D3DRENDERSTATE_STENCILFUNC, D3DRENDERSTATE_STENCILREF, D3DRENDERSTATE_STENCILMASK,
    D3DTSS_MINFILTER, D3DTSS_MIPFILTER, D3DTFN_POINT, D3DTFP_POINT, D3DTA_TEXTURE,
    DDSCAPS_3DDEVICE, DDSCAPS_TEXTURE, DDSCAPS_MIPMAP, DDPF_RGB, DDPF_ALPHAPIXELS } from "./constants";
import type { DDrawBackingRef, DDrawPacket } from "./render-packets";
import { EMPTY_RENDER_STATES, EMPTY_TEX_STATES } from "./d3d/types";

/** @transient(each simultaneous probe owns a separate negative slot) */
let nextProbeSlot = -1;

export async function probeDDrawRenderPacket(context: DDrawContext) {
    const client = await acquireSplitRenderClient(context.process.dispatcher,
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
    const frontGeometry = { ...geometry, bytes: bytes.slice() };
    const depthGeometry = { ...geometry, bytes: bytes.slice() };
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
        const executor = context.executor;
        const device = context.backend?.getDevice(), queue = context.backend?.getQueue();
        if (!executor || !device || !queue || ddrawWorkerCaptures.has(context)) {
            throw new Error("DirectDraw front probe needs an idle local executor");
        }
        const backing = (): RenderSurface => ({
            ...description, surfaceType: "render_surface", surfacePtr: 0, attachedSurfaceAddr: 0,
            writeGeneration: 0, mode: "GPU_ONLY", version: 0, gpuDirty: false, everLocked: false, lastUploadVersion: -1,
        });
        const front = await DDrawWorkerCapture.start(context, true);
        const source = backing(), dest = backing(), depthTarget = backing();
        const singleLevel: RenderSurface = { ...backing(), caps: DDSCAPS_TEXTURE | DDSCAPS_MIPMAP };
        let frontProbe;
        try {
            const srcTexture = executor.prepareSurfaceReadback(source);
            const dstTexture = executor.prepareSurfaceReadback(dest);
            if (!srcTexture || !dstTexture ||
                !await front.fillOnWorker(source, full, 0xff0000ff) ||
                !await front.fillOnWorker(dest, full, 0xff00ff00) ||
                !await front.fillOnWorker(source, { left: 0, top: 0, right: 2, bottom: 2 }, 0xffff0000) ||
                !await front.blitOnWorker(source, dest, full, full, { low: 0xff, high: 0xff })) {
                throw new Error("DirectDraw front fill or blit did not run on the worker");
            }
            const workerBlt = await readGpuTextureRgba(device, queue, dstTexture, width, height);
            if (!await front.copyOnWorker(source, dest)) throw new Error("DirectDraw front copy was not delegated");
            const copied = await readGpuTextureRgba(device, queue, dstTexture, width, height);
            if (!front.draw(dest, [], context.process.getCurrentMemory(), {
                primitive: D3DPT_TRIANGLELIST, fvf: D3DFVF_XYZRHW | D3DFVF_DIFFUSE,
                indexCount: 3, geometry: frontGeometry, viewport: { x: 0, y: 0, width, height, minZ: 0, maxZ: 1 },
                renderStates, textureStates,
            })) throw new Error("Could not test an in-scene DirectDraw fence");
            const fence = front.flushForInterop(dest);
            if (!fence) throw new Error("Missing DirectDraw interop fence");
            await fence;
            const scratch = dest.rgbaScratch;
            if (!scratch || dest.rgbaScratchVersion !== dest.version || front.flushForInterop(dest)) {
                throw new Error("DirectDraw interop fence did not leave current scratch pixels");
            }
            await front.endScene();
            if (!executor.prepareSurfaceReadback(depthTarget)) throw new Error("Could not allocate the depth test target");
            executor.uploadImageData(depthTarget, new ImageData(new Uint8ClampedArray(solid(width, height, [0, 0, 255, 255])),
                width, height));
            const depths = Float32Array.from({ length: width * height }, (_, i) => i % width < 4 ? 0.25 : 0.75);
            executor.restorePacketDepth(depthTarget, depths);
            const stencil = Uint8Array.from({ length: width * height }, (_, i) => i < 2 * width ? 7 : 8);
            executor.restorePacketStencil(depthTarget, stencil);
            const withDepth = renderStates.slice();
            withDepth[D3DRENDERSTATE_ZENABLE] = 1;
            withDepth[D3DRENDERSTATE_ZFUNC] = D3DCMP_LESSEQUAL;
            withDepth[D3DRENDERSTATE_STENCILENABLE] = 1;
            withDepth[D3DRENDERSTATE_STENCILFUNC] = D3DCMP_EQUAL;
            withDepth[D3DRENDERSTATE_STENCILREF] = 7;
            withDepth[D3DRENDERSTATE_STENCILMASK] = 0xff;
            if (!front.draw(depthTarget, [], context.process.getCurrentMemory(), {
                primitive: D3DPT_TRIANGLELIST, fvf: D3DFVF_XYZRHW | D3DFVF_DIFFUSE,
                indexCount: 3, geometry: depthGeometry, viewport: { x: 0, y: 0, width, height, minZ: 0, maxZ: 1 },
                renderStates: withDepth, textureStates,
            })) throw new Error("Could not delegate the depth transfer test");
            await front.flushForInterop(depthTarget);
            await front.endScene();
            const depthPixels = depthTarget.rgbaScratch;
            if (!depthPixels) throw new Error("Depth transfer test returned no color pixels");
            // A single-level video texture can still advertise MIPMAP in its guest caps.
            // Minification must sample level 0 on the worker, just as on the front.
            if (!executor.preparePacketMipChain(singleLevel, 1)) throw new Error("Could not allocate a single-level texture");
            executor.uploadImageData(singleLevel,
                new ImageData(new Uint8ClampedArray(solid(width, height, [0, 255, 0, 255])), width, height));
            const texVertices = new Uint8Array(vertexOffset + 3 * 24);
            new Float32Array(texVertices.buffer, vertexOffset).set([
                0, 0, 0.5, 1, 0, 0,
                width, 0, 0.5, 1, width, 0,
                0, height, 0.5, 1, 0, height,
            ]);
            const mipStates = textureStates.slice();
            mipStates[D3DTSS_COLORARG1] = D3DTA_TEXTURE;
            mipStates[D3DTSS_MINFILTER] = D3DTFN_POINT;
            mipStates[D3DTSS_MIPFILTER] = D3DTFP_POINT;
            if (!front.draw(dest, [singleLevel], context.process.getCurrentMemory(), {
                primitive: D3DPT_TRIANGLELIST, fvf: D3DFVF_XYZRHW | D3DFVF_TEX1, indexCount: 0,
                geometry: { bytes: texVertices, vertexOffset, vertexCount: 3, indexOffset: 0 },
                viewport: { x: 0, y: 0, width, height, minZ: 0, maxZ: 1 },
                renderStates, textureStates: mipStates,
            })) throw new Error("Could not delegate single-level texture minification");
            await front.flushForInterop(dest);
            await front.endScene();
            if (!dest.rgbaScratch) throw new Error("Single-level texture probe returned no pixels");
            const singleLevelMipPixel = sample(dest.rgbaScratch, 1, 1);
            frontProbe = { inside: sample(workerBlt, 1, 1), outside: sample(workerBlt, 7, 7),
                singleLevelMipPixel,
                copiedOutside: sample(copied, 7, 7), fencedPixel: sample(scratch, 2, 2),
                occluded: sample(depthPixels, 1, 1), passedDepth: sample(depthPixels, 4, 1),
                stencilRejected: sample(depthPixels, 4, 2), stats: front.stats() };
        } finally {
            try { await front.dispose(); }
            finally {
                executor.invalidateSurfaceCache(depthTarget);
                source.gpuTexture?.destroy();
                dest.gpuTexture?.destroy();
                depthTarget.gpuTexture?.destroy();
                executor.invalidateSurfaceCache(singleLevel);
                singleLevel.gpuTexture?.destroy();
            }
        }

        return { inside: sample(reply.rgba, 1, 1), outside: sample(reply.rgba, 7, 7), metrics: reply.metrics, frontProbe,
            keyedInside: sample(blitted.rgba, 1, 1), keyedOutside: sample(blitted.rgba, 7, 7),
            mipPixel: Array.from(mip.rgba.subarray(0, 4)),
            rejectedReleasedBacking: released.error?.includes("invalid DirectDraw backing") === true };
    } finally {
        await client.packet("ddraw", slot, { type: "drop" } satisfies DDrawPacket);
    }
}
