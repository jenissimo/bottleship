/// <reference types="@webgpu/types" />
import { decodeDxtToRgba, D3DFMT_DXT1, D3DFMT_DXT3, D3DFMT_DXT5 } from "./dxt";
import { gpuDeviceLifecycle } from "../../../core/gpu/gpu-device-lifecycle";

/**
 * Read one mip level of a GPUTexture back to RGBA8, via copyTextureToBuffer + mapAsync.
 * Shared by every "dump a render target that has no guest-memory backing" harness route
 * (D3D9 TextureStore RTs, D3D8 surfaces) so the row-padding and BGRA normalization live
 * in one place instead of being re-derived per backend.
 */
/** Bytes per texel of the attachment formats this reader can copy out. */
export function readbackTexelBytes(format: GPUTextureFormat): number | null {
    switch (format) {
        case "r16float": return 2;
        case "rg16float": return 4;
        case "rgba16float": return 8;
        case "rgba16unorm": return 8;
        case "r32float": return 4;
        case "rg32float": return 8;
        case "rgba32float": return 16;
        // Four-channel 8-bit only: the RGBA readers below index four bytes per texel, so
        // r8unorm/rg8unorm would be read at the wrong stride rather than refused.
        default: return /^(rgba|bgra)8unorm(-srgb)?$/.test(format) ? 4 : null;
    }
}

/** IEEE half → f32.  Subnormals and Inf/NaN included; the caller clamps for display. */
export function halfToFloat(bits: number): number {
    const sign = (bits & 0x8000) ? -1 : 1;
    const exponent = (bits >> 10) & 0x1f;
    const mantissa = bits & 0x3ff;
    if (exponent === 0) return sign * mantissa * 2 ** -24;
    if (exponent === 0x1f) return mantissa ? NaN : sign * Infinity;
    return sign * (mantissa + 1024) * 2 ** (exponent - 25);
}

export async function readGpuTextureRgba(
    device: GPUDevice,
    queue: GPUQueue,
    texture: GPUTexture,
    width: number,
    height: number,
    level = 0,
): Promise<Uint8Array> {
    const bcFormat = texture.format.replace(/-srgb$/, "");
    const dxtFormat = bcFormat === "bc1-rgba-unorm" ? D3DFMT_DXT1
        : bcFormat === "bc2-rgba-unorm" ? D3DFMT_DXT3
        : bcFormat === "bc3-rgba-unorm" ? D3DFMT_DXT5 : null;
    const texelBytes = readbackTexelBytes(texture.format);
    if (texelBytes === null && dxtFormat === null) {
        throw new Error(`readGpuTextureRgba: no readback layout for ${texture.format}`);
    }
    const blocksWide = Math.ceil(width / 4);
    const blocksHigh = Math.ceil(height / 4);
    const padded = Math.ceil((dxtFormat !== null
        ? blocksWide * (dxtFormat === D3DFMT_DXT1 ? 8 : 16)
        : width * texelBytes!) / 256) * 256;
    const readback = device.createBuffer({
        size: padded * (dxtFormat !== null ? blocksHigh : height),
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    try {
        const encoder = device.createCommandEncoder();
        encoder.copyTextureToBuffer(
            { texture, mipLevel: level },
            { buffer: readback, bytesPerRow: padded },
            { width: dxtFormat !== null ? blocksWide * 4 : width,
                height: dxtFormat !== null ? blocksHigh * 4 : height, depthOrArrayLayers: 1 },
        );
        queue.submit([encoder.finish()]);
        await readback.mapAsync(GPUMapMode.READ);
        const mapped = new Uint8Array(readback.getMappedRange());
        const rgba = new Uint8Array(width * height * 4);
        if (dxtFormat !== null) {
            // Compressed copies step in block rows, including small mip levels.
            decodeDxtToRgba(dxtFormat, mapped, padded, width, height, rgba);
            return rgba;
        }
        if (texture.format.endsWith("float") || texture.format === "rgba16unorm") {
            // A float attachment carries values outside [0,1]; this seam is the 8-bit
            // RGBA one every caller consumes, so clamp rather than wrap.
            const wide = texture.format.endsWith("32float");
            const channels = wide ? texelBytes! >> 2 : texelBytes! >> 1;
            const words = wide
                ? new Float32Array(mapped.buffer, mapped.byteOffset, mapped.byteLength >> 2)
                : new Uint16Array(mapped.buffer, mapped.byteOffset, mapped.byteLength >> 1);
            const shift = wide ? 2 : 1;
            for (let y = 0; y < height; y++) {
                const srcRow = (y * padded) >> shift;
                const dstRow = y * width * 4;
                for (let x = 0; x < width; x++) {
                    const s = srcRow + x * channels;
                    const d = dstRow + x * 4;
                    for (let c = 0; c < 4; c++) {
                        if (c >= channels) { rgba[d + c] = c === 3 ? 255 : 0; continue; }
                        const raw = words[s + c]!;
                        const value = wide ? raw : texture.format === "rgba16unorm" ? raw / 65535 : halfToFloat(raw);
                        rgba[d + c] = Math.max(0, Math.min(255, Math.round((value || 0) * 255)));
                    }
                }
            }
            return rgba;
        }
        const bgra = texture.format.startsWith("bgra");
        for (let y = 0; y < height; y++) {
            const srcRow = y * padded;
            const dstRow = y * width * 4;
            if (!bgra) {
                rgba.set(mapped.subarray(srcRow, srcRow + width * 4), dstRow);
                continue;
            }
            // A swap-chain/render-target allocated bgra8unorm reports B,G,R,A bytes from
            // copyTextureToBuffer; normalize to the canonical RGBA8 seam every caller expects.
            for (let x = 0; x < width; x++) {
                const s = srcRow + x * 4;
                const d = dstRow + x * 4;
                rgba[d] = mapped[s + 2]!;
                rgba[d + 1] = mapped[s + 1]!;
                rgba[d + 2] = mapped[s]!;
                rgba[d + 3] = mapped[s + 3]!;
            }
        }
        return rgba;
    } finally {
        readback.destroy();
    }
}

/**
 * RAW statistics for one attachment, sampled on a coarse grid, in the texture's OWN value
 * space. An 8-bit RGBA dump of an HDR target cannot tell 0.0 from 0.001 (both round to 0)
 * nor 1.0 from 40.0 (both clamp to 255) — which is exactly the question a black frame with
 * a live frame graph asks: "which stage first goes dark, and is the next one saturating?"
 */
export async function readGpuTextureStats(
    device: GPUDevice,
    queue: GPUQueue,
    texture: GPUTexture,
    width: number,
    height: number,
    gridSteps = 48,
): Promise<{
    min: number; max: number; mean: number; nonZeroPct: number; nan: number; samples: number;
    channels: Array<{ min: number; max: number; mean: number; nonZeroPct: number }>;
    uniform: boolean;
}> {
    const texelBytes = readbackTexelBytes(texture.format);
    if (texelBytes === null) throw new Error(`readGpuTextureStats: no layout for ${texture.format}`);
    const bytesPerRow = Math.ceil(width * texelBytes / 256) * 256;
    const readback = device.createBuffer({
        size: bytesPerRow * height,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    try {
        const encoder = device.createCommandEncoder();
        encoder.copyTextureToBuffer(
            { texture },
            { buffer: readback, bytesPerRow },
            { width, height, depthOrArrayLayers: 1 },
        );
        queue.submit([encoder.finish()]);
        await readback.mapAsync(GPUMapMode.READ);
        const raw = new Uint8Array(readback.getMappedRange());
        const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
        const wide = texture.format.endsWith("32float");
        const half = texture.format.endsWith("16float");
        const normalized16 = texture.format === "rgba16unorm";
        const stepY = Math.max(1, Math.floor(height / gridSteps));
        const stepX = Math.max(1, Math.floor(width / gridSteps));
        // EVERY channel, not just the first. Reading one channel and labelling the answer
        // "the texture" reports a black opaque frame as saturated (alpha) and a blue-tinted
        // one as empty (red) — a rendering verdict drawn from a number that never described
        // the image.
        const bytesPerChannel = wide ? 4 : half || normalized16 ? 2 : 1;
        const channelCount = Math.max(1, Math.min(4, Math.floor(texelBytes / bytesPerChannel)));
        const readChannel = (offset: number): number => (
            wide ? view.getFloat32(offset, true)
                : half ? halfToFloat(view.getUint16(offset, true))
                : normalized16 ? view.getUint16(offset, true) / 65535
                : raw[offset]! / 255
        );
        const chMin = new Array<number>(channelCount).fill(Infinity);
        const chMax = new Array<number>(channelCount).fill(-Infinity);
        const chSum = new Array<number>(channelCount).fill(0);
        const chNonZero = new Array<number>(channelCount).fill(0);
        let min = Infinity, max = -Infinity, sum = 0, samples = 0, nonZero = 0, nan = 0;
        let texels = 0;
        for (let y = 0; y < height; y += stepY) {
            for (let x = 0; x < width; x += stepX) {
                const texel = y * bytesPerRow + x * texelBytes;
                texels++;
                for (let c = 0; c < channelCount; c++) {
                    const value = readChannel(texel + c * bytesPerChannel);
                    if (Number.isNaN(value)) { nan++; continue; }
                    if (value < min) min = value;
                    if (value > max) max = value;
                    sum += value;
                    if (value !== 0) { nonZero++; chNonZero[c]!++; }
                    if (value < chMin[c]!) chMin[c] = value;
                    if (value > chMax[c]!) chMax[c] = value;
                    chSum[c]! += value;
                    samples++;
                }
            }
        }
        const channels = Array.from({ length: channelCount }, (_, c) => ({
            min: texels ? chMin[c]! : 0,
            max: texels ? chMax[c]! : 0,
            mean: texels ? chSum[c]! / texels : 0,
            nonZeroPct: texels ? (100 * chNonZero[c]!) / texels : 0,
        }));
        return {
            min: samples ? min : 0,
            max: samples ? max : 0,
            mean: samples ? sum / samples : 0,
            nonZeroPct: samples ? (100 * nonZero) / samples : 0,
            nan,
            samples,
            channels,
            // The one question a gallery row must answer honestly: did anything VARY across
            // the surface, or is this a clear nobody drew over?
            uniform: channels.every((ch) => ch.min === ch.max),
        };
    } finally {
        readback.destroy();
    }
}

// ── Readback service ────────────────────────────────────────────────────────────────────
// The render-side half of every guest-visible read of GPU-authored pixels: texture + region
// in, the region's rows in the texture's own format out, handed to the caller's sink inside
// the mapping window. It owns what every API's readback needs and none should re-derive —
// the staging pool, 256-byte row alignment, device loss and the stale-generation drop — and
// nothing API-specific: the guest layout, format conversion and where the bytes land are
// the sink's.

/** A rect of one mip level, in texels. */
export interface TextureRegion {
    x: number;
    y: number;
    width: number;
    height: number;
}

/**
 * Receives one readback. Row r of the region starts at `r * stride` in `rows` and holds
 * `rowBytes` bytes in `format` (with a `convert` hook: in the conversion's output layout,
 * and `format` still names the source texture). It runs after an await, which is where WASM
 * growth detaches a plain guest view, so any guest view it writes through must be derived
 * inside the call. False reports a refused landing (bounds, protection).
 */
export type ReadbackSink = (
    rows: Uint8Array, stride: number, rowBytes: number, height: number, format: GPUTextureFormat,
) => boolean;

export interface TextureReadbackRequest {
    /** Pool key: one MAP_READ staging buffer per owner, grown to its largest region. */
    owner: object;
    texture: GPUTexture;
    region: TextureRegion;
    mipLevel?: number;
    /** Array layer (cube face) to read; 0 when omitted. */
    layer?: number;
    /** Re-checked once the map resolves; false drops bytes that belong to a superseded
     *  generation of the resource (rewritten, retextured or torn down meanwhile). */
    stillCurrent?: () => boolean;
    /** Convert on the GPU before the copy out, so the sink receives the caller's pixel
     *  layout instead of the texture's. */
    convert?: ReadbackConversion;
}

/** A conversion pass's result: `size` bytes (a multiple of 4) in `buffer` (COPY_SRC), the
 *  region's rows packed `rowBytes` apart. */
export interface ReadbackConversionOutput {
    buffer: GPUBuffer;
    size: number;
    rowBytes: number;
}

/**
 * A GPU-side format conversion run inside a readback: `encode` records a pass that writes
 * `region` of `texture`, already converted, into a buffer it owns; the service then copies
 * that buffer to its staging and maps it. `release` runs once the mapping is gone, so the
 * conversion can pool its output buffer.
 */
export interface ReadbackConversion {
    encode(encoder: GPUCommandEncoder, texture: GPUTexture, region: TextureRegion): ReadbackConversionOutput | null;
    release(output: ReadbackConversionOutput): void;
}

/** Legacy guest waits counted at the API boundary, separate from the background Glide mirror. */
export const legacyReadbackCounters = {
    openglReadPixels: 0,
    glideLfbReadback: 0,
    glideMirrorPump: 0,
};

export const textureReadbackCounters = {
    /** copyTextureToBuffer + mapAsync round trips submitted. */
    roundTrips: 0,
    /** Region bytes handed to a sink that landed them (unpadded). */
    bytesLanded: 0,
    /** Staging buffers created: pool misses, growth, and throwaways for concurrent reads. */
    stagingCreated: 0,
    /** Maps that completed for a superseded generation (device or resource) and were dropped. */
    dropped: 0,
    /** Refused before submitting (no device, no layout, empty region), failed in flight, or
     *  refused by the sink. */
    failed: 0,
    /** Why the last in-flight read failed (a lost device, a failed map), until taken. */
    lastFailure: null as string | null,
    reset(): void {
        this.roundTrips = 0;
        this.bytesLanded = 0;
        this.stagingCreated = 0;
        this.dropped = 0;
        this.failed = 0;
        this.lastFailure = null;
    },
};

/** The reason the last failed read gave, once: a caller that refuses by name reports it. */
export function takeReadbackFailure(): string | null {
    const reason = textureReadbackCounters.lastFailure;
    textureReadbackCounters.lastFailure = null;
    return reason;
}

interface StagingSlot {
    buffer: GPUBuffer;
    capacity: number;
    busy: boolean;
    generation: number;
}
// @transient(host GPU staging buffers keyed by live resource objects)
const stagingPool = new WeakMap<object, StagingSlot>();

/** A staging buffer of at least `size` bytes for `owner`, and its release. A second read of
 *  the same owner while the first still holds the mapping gets a throwaway. */
function acquireStaging(
    device: GPUDevice, owner: object, size: number, generation: number,
): { buffer: GPUBuffer; release: () => void } {
    const pooled = stagingPool.get(owner);
    if (pooled && !pooled.busy && pooled.capacity >= size && pooled.generation === generation) {
        pooled.busy = true;
        return { buffer: pooled.buffer, release: () => releaseSlot(owner, pooled) };
    }
    textureReadbackCounters.stagingCreated++;
    const buffer = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    if (pooled?.busy) {
        return { buffer, release: () => { buffer.unmap(); buffer.destroy(); } };
    }
    pooled?.buffer.destroy();
    const slot: StagingSlot = { buffer, capacity: size, busy: true, generation };
    stagingPool.set(owner, slot);
    return { buffer, release: () => releaseSlot(owner, slot) };
}

function releaseSlot(owner: object, slot: StagingSlot): void {
    slot.buffer.unmap();
    slot.busy = false;
    // Released (or replaced) while this read was in flight: we are the last owner.
    if (stagingPool.get(owner) !== slot) slot.buffer.destroy();
}

/** Drop `owner`'s staging buffer (resource teardown); a busy one is freed by its reader. */
export function releaseReadbackStaging(owner: object): void {
    const slot = stagingPool.get(owner);
    if (!slot) return;
    stagingPool.delete(owner);
    if (!slot.busy) slot.buffer.destroy();
}

/**
 * Copy `region` of `texture` to the CPU and hand its rows to `sink`. True when the sink
 * landed them; false when nothing landed (refused, lost device, superseded generation).
 */
export async function readTextureRegion(
    device: GPUDevice, request: TextureReadbackRequest, sink: ReadbackSink,
): Promise<boolean> {
    const { texture, region, convert } = request;
    const texelBytes = readbackTexelBytes(texture.format);
    if (!gpuDeviceLifecycle.isUsable() || (texelBytes === null && convert === undefined) ||
        region.width <= 0 || region.height <= 0) {
        textureReadbackCounters.failed++;
        return false;
    }
    const generation = gpuDeviceLifecycle.generation();
    let converted: ReadbackConversionOutput | null = null;
    let staging: { buffer: GPUBuffer; release: () => void } | null = null;
    try {
        const encoder = device.createCommandEncoder();
        let rowBytes: number, stride: number, size: number;
        if (convert !== undefined) {
            converted = convert.encode(encoder, texture, region);
            if (converted === null) {
                textureReadbackCounters.failed++;
                return false;
            }
            rowBytes = stride = converted.rowBytes;
            size = converted.size;
            staging = acquireStaging(device, request.owner, size, generation);
            encoder.copyBufferToBuffer(converted.buffer, 0, staging.buffer, 0, size);
        } else {
            rowBytes = region.width * texelBytes!;
            stride = Math.ceil(rowBytes / 256) * 256;
            size = stride * region.height;
            staging = acquireStaging(device, request.owner, size, generation);
            encoder.copyTextureToBuffer(
                { texture, mipLevel: request.mipLevel ?? 0, origin: { x: region.x, y: region.y, z: request.layer ?? 0 } },
                { buffer: staging.buffer, bytesPerRow: stride },
                { width: region.width, height: region.height, depthOrArrayLayers: 1 },
            );
        }
        device.queue.submit([encoder.finish()]);
        textureReadbackCounters.roundTrips++;
        const buffer = staging.buffer as GPUBuffer & { consumeReadback?(size: number): Uint8Array | undefined };
        const direct = buffer.consumeReadback?.(size);
        await (direct ? undefined : buffer.mapAsync(GPUMapMode.READ, 0, size));
        if (gpuDeviceLifecycle.generation() !== generation || !gpuDeviceLifecycle.isUsable() ||
            (request.stillCurrent !== undefined && !request.stillCurrent())) {
            textureReadbackCounters.dropped++;
            return false;
        }
        const rows = direct ?? new Uint8Array(buffer.getMappedRange(0, size));
        if (!sink(rows, stride, rowBytes, region.height, texture.format)) {
            textureReadbackCounters.failed++;
            return false;
        }
        textureReadbackCounters.bytesLanded += rowBytes * region.height;
        return true;
    } catch (e) {
        textureReadbackCounters.failed++;
        textureReadbackCounters.lastFailure = e instanceof Error ? e.message : String(e);
        return false;
    } finally {
        staging?.release();
        if (converted !== null) convert!.release(converted);
    }
}
