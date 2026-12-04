/**
 * readbackDiff — a byte-exact check of the DirectDraw GPU→guest readback (the Lock path:
 * DDrawWebGPUExecutor.syncSurfaceToMemory → surface sync → readback service).
 *
 * Every case uploads one fixed texel pattern to a fresh texture behind a fresh render-surface
 * state over freshly allocated guest memory (pitch padded, prefilled with 0xCD), runs the
 * readback, and compares the WHOLE allocation with a reference computed here: the compute
 * convert path against the reverse shader's own arithmetic, the copy path against
 * convertRGBAToSurface. So one run judges itself on any build, and its `digest` (a hash of
 * every landed allocation) compares two builds with one number.
 *
 *   bun tools/harness.ts readbackDiff                   any DDraw/D3D title loaded
 *   readbackDiff({ only: "565", expectDigest: "…" })    a subset; fail on another digest
 *
 * Cases: 565/555/1555/X888/A888 surfaces × rgba8unorm/bgra8unorm textures × whole surface
 * or a Lock box × converter on/off (1555 has no GPU conversion and always copies).
 */
import type { HarnessService } from "../service";
import { HarnessError, HarnessErrorCode } from "../rpc";
import { getModule, sys } from "../serialize";
import {
    PixelFormat, convertRGBAToSurface, detectPixelFormat, type FormatInfo,
} from "../../modules/ddraw/gpu-texture-utils";
import { clipLockRect, regionOfBox, type LockRect } from "../../modules/ddraw/readback-region";
import type { RenderSurface } from "../../modules/ddraw/com-objects";
import { ledgerCensus, readbackCounters, setAuthorityGpu } from "../../modules/ddraw/surface-sync";
import { textureReadbackCounters } from "../../backends/webgpu/shared/gpu-readback";

export const READBACK_DIFF_WIDTH = 301;
export const READBACK_DIFF_HEIGHT = 203;
/** Bytes of padding after each row, so a landing that ignores the pitch shows. */
const ROW_PADDING = 36;
const FILL = 0xcd;

export interface ReadbackDiffCase {
    name: string;
    format: FormatInfo;
    texture: "rgba8unorm" | "bgra8unorm";
    box: LockRect | null;
    converter: boolean;
}

export function readbackDiffCases(): ReadbackDiffCase[] {
    const formats: Array<[string, FormatInfo]> = [
        ["565", { flags: 0x40, bpp: 16, rMask: 0xf800, gMask: 0x07e0, bMask: 0x001f, aMask: 0 }],
        ["555", { flags: 0x40, bpp: 16, rMask: 0x7c00, gMask: 0x03e0, bMask: 0x001f, aMask: 0 }],
        ["1555", { flags: 0x41, bpp: 16, rMask: 0x7c00, gMask: 0x03e0, bMask: 0x001f, aMask: 0x8000 }],
        ["x888", { flags: 0x40, bpp: 32, rMask: 0xff0000, gMask: 0xff00, bMask: 0xff, aMask: 0 }],
        ["a888", { flags: 0x41, bpp: 32, rMask: 0xff0000, gMask: 0xff00, bMask: 0xff, aMask: 0xff000000 }],
    ];
    const cases: ReadbackDiffCase[] = [];
    for (const [name, format] of formats) {
        for (const texture of ["rgba8unorm", "bgra8unorm"] as const) {
            for (const box of [null, { left: 13, top: 7, right: 211, bottom: 150 }]) {
                for (const converter of [true, false]) {
                    cases.push({
                        name: `${name}/${texture}/${box ? "box" : "whole"}/${converter ? "cvt" : "copy"}`,
                        format, texture, box, converter,
                    });
                }
            }
        }
    }
    return cases;
}

/** The texture's bytes, in its own channel order. */
export function readbackDiffTexels(width = READBACK_DIFF_WIDTH, height = READBACK_DIFF_HEIGHT): Uint8Array {
    const texels = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            for (let c = 0; c < 4; c++) texels[(y * width + x) * 4 + c] = (x * 7 + y * 13 + c * 29 + ((x * y) >> 3)) & 255;
        }
    }
    return texels;
}

export function readbackDiffPitch(format: FormatInfo, width = READBACK_DIFF_WIDTH): number {
    return width * (format.bpp >> 3) + ROW_PADDING;
}

/** Converted on the GPU: what the executor's sync manager sends through the reverse pass. */
function usesConversion(c: ReadbackDiffCase): boolean {
    const pf = detectPixelFormat(c.format);
    return c.converter && (pf === PixelFormat.RGB565 || pf === PixelFormat.RGB555 ||
        pf === PixelFormat.ARGB8888 || pf === PixelFormat.XRGB8888);
}

/** The guest allocation a correct readback leaves behind. */
export function expectedReadbackLanding(
    c: ReadbackDiffCase, texels: Uint8Array, width = READBACK_DIFF_WIDTH, height = READBACK_DIFF_HEIGHT,
): Uint8Array {
    const pitch = readbackDiffPitch(c.format, width);
    const bpp = c.format.bpp >> 3;
    const out = new Uint8Array(pitch * height).fill(FILL);
    const region = regionOfBox(clipLockRect(c.box, width, height), width, height);
    const bgra = c.texture === "bgra8unorm";
    // Logical RGBA of the region: what a shader samples, and what the copy path swizzles to.
    const rgba = new Uint8ClampedArray(region.width * region.height * 4);
    for (let y = 0; y < region.height; y++) {
        for (let x = 0; x < region.width; x++) {
            const s = ((region.y + y) * width + region.x + x) * 4;
            const d = (y * region.width + x) * 4;
            rgba[d] = texels[s + (bgra ? 2 : 0)]!;
            rgba[d + 1] = texels[s + 1]!;
            rgba[d + 2] = texels[s + (bgra ? 0 : 2)]!;
            rgba[d + 3] = texels[s + 3]!;
        }
    }
    const origin = region.y * pitch + region.x * bpp;
    const pf = detectPixelFormat(c.format);
    if (usesConversion(c)) {
        // The reverse shader: unorm → u32(v * max + 0.5). v*max/255 is never within f32 error
        // of a .5 boundary, so the f64 mirror rounds identically.
        const q = (v: number, max: number) => Math.floor((v / 255) * max + 0.5);
        for (let y = 0; y < region.height; y++) {
            for (let x = 0; x < region.width; x++) {
                const s = (y * region.width + x) * 4;
                const r = rgba[s]!, g = rgba[s + 1]!, b = rgba[s + 2]!, a = rgba[s + 3]!;
                const d = origin + y * pitch + x * bpp;
                if (bpp === 2) {
                    const px = pf === PixelFormat.RGB565
                        ? (q(r, 31) << 11) | (q(g, 63) << 5) | q(b, 31)
                        : (q(r, 31) << 10) | (q(g, 31) << 5) | q(b, 31);
                    out[d] = px & 0xff;
                    out[d + 1] = px >> 8;
                } else {
                    out[d] = b; out[d + 1] = g; out[d + 2] = r; out[d + 3] = a;
                }
            }
        }
        return out;
    }
    if (bgra && (pf === PixelFormat.ARGB8888 || pf === PixelFormat.XRGB8888)) {
        // BGRA texels are already the surface's byte order: copied as read.
        for (let y = 0; y < region.height; y++) {
            const s = ((region.y + y) * width + region.x) * 4;
            out.set(texels.subarray(s, s + region.width * 4), origin + y * pitch);
        }
        return out;
    }
    convertRGBAToSurface(rgba, out, origin, region.width, region.height, pitch, c.format);
    return out;
}

function fnv1a(bytes: Uint8Array, offset: number, length: number, seed = 0x811c9dc5): number {
    let h = seed;
    for (let i = 0; i < length; i++) {
        h ^= bytes[offset + i]!;
        h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
}

const hex = (n: number) => n.toString(16).padStart(8, "0");

/** What the differential needs from a live emulator; a unit test supplies its own. */
export interface ReadbackDiffHost {
    /** A texture of `format` holding `texels`, for the duration of one case. */
    createTexture(format: GPUTextureFormat, width: number, height: number, texels: Uint8Array): { texture: GPUTexture; view: GPUTextureView; destroy(): void };
    alloc(size: number): number;
    free(ptr: number): void;
    /** A guest view for this turn. */
    memory(): Uint8Array;
    /** The Lock readback of `state` (`box` = the Lock rect), with the compute converter on or off. */
    readback(state: RenderSurface, box: LockRect | null, converter: boolean): Promise<void>;
}

export interface ReadbackDiffRow {
    case: string;
    ok: boolean;
    hash: string;
    expected: string;
    /** Offset of the first wrong byte in the allocation (row, column), or null. */
    firstMismatch: { offset: number; row: number; col: number; got: number; want: number } | null;
    mismatchedBytes: number;
}

export interface ReadbackDiffResult {
    pass: boolean;
    cases: number;
    failed: number;
    /** Hash over every landed allocation, in case order: equal digests = byte-identical runs. */
    digest: string;
    rows: ReadbackDiffRow[];
}

export async function runReadbackDifferential(host: ReadbackDiffHost, only?: string): Promise<ReadbackDiffResult> {
    const width = READBACK_DIFF_WIDTH, height = READBACK_DIFF_HEIGHT;
    const texels = readbackDiffTexels(width, height);
    const rows: ReadbackDiffRow[] = [];
    let digest = 0x811c9dc5;
    for (const c of readbackDiffCases()) {
        if (only && !c.name.includes(only)) continue;
        const pitch = readbackDiffPitch(c.format, width);
        const size = pitch * height;
        const ptr = host.alloc(size);
        const tex = host.createTexture(c.texture, width, height, texels);
        try {
            host.memory().fill(FILL, ptr, ptr + size);
            const state = {
                surfaceType: "render_surface", width, height, pitch, caps: 0, surfacePtr: ptr,
                surfacePtrAllocated: false, attachedSurfaceAddr: 0, format: c.format,
                gpuTexture: tex.texture, gpuTextureView: tex.view, gpuTextureFormat: c.texture,
                mode: "GPU_ONLY", version: 0, gpuDirty: false, everLocked: false,
                lastUploadVersion: -1, writeGeneration: 0,
            } as unknown as RenderSurface;
            // The pixels were written on the GPU: say so the way every GPU write does.
            setAuthorityGpu(state);
            await host.readback(state, c.box, c.converter);
            // Re-derived after the await: the readback is where guest memory can grow.
            const mem = host.memory();
            const want = expectedReadbackLanding(c, texels, width, height);
            let first: ReadbackDiffRow["firstMismatch"] = null, mismatched = 0;
            for (let i = 0; i < size; i++) {
                const got = mem[ptr + i]!;
                if (got === want[i]) continue;
                mismatched++;
                if (!first) first = { offset: i, row: Math.floor(i / pitch), col: i % pitch, got, want: want[i]! };
            }
            const hash = fnv1a(mem, ptr, size);
            digest = fnv1a(mem, ptr, size, digest);
            rows.push({ case: c.name, ok: mismatched === 0, hash: hex(hash), expected: hex(fnv1a(want, 0, size)),
                firstMismatch: first, mismatchedBytes: mismatched });
        } finally {
            tex.destroy();
            host.free(ptr);
        }
    }
    const failed = rows.filter((r) => !r.ok).length;
    return { pass: rows.length > 0 && failed === 0, cases: rows.length, failed, digest: hex(digest), rows };
}

interface DiffExecutor {
    syncSurfaceToMemory(state: RenderSurface, box?: LockRect | null): Promise<void>;
}

export function registerReadbackDiffCommands(svc: HarnessService): void {
    svc.register("readbackDiff", async (args) => {
        const opts = (args[0] ?? {}) as { only?: string; expectDigest?: string };
        const process = sys().process;
        const executor = (getModule("ddraw") as { context?: { executor?: DiffExecutor } } | null)?.context?.executor;
        if (!process || !executor) {
            throw new HarnessError("readbackDiff: no DirectDraw executor — load a DDraw/D3D title first", HarnessErrorCode.NOT_FOUND);
        }
        // The converter and device are the executor's own: the check runs what a Lock runs.
        const internals = executor as unknown as { device?: GPUDevice; textureConverter?: unknown };
        const device = internals.device;
        if (!device) throw new HarnessError("readbackDiff: the executor has no GPU device", HarnessErrorCode.UNSUPPORTED);
        const host: ReadbackDiffHost = {
            createTexture(format, width, height, texels) {
                const texture = device.createTexture({
                    size: [width, height, 1], format,
                    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST,
                });
                device.queue.writeTexture({ texture }, texels as unknown as GPUAllowSharedBufferSource, { bytesPerRow: width * 4 },
                    { width, height, depthOrArrayLayers: 1 });
                return { texture, view: texture.createView(), destroy: () => texture.destroy() };
            },
            alloc: (size) => process.memory.alloc(size),
            free: (ptr) => process.memory.free(ptr),
            memory: () => process.getCurrentMemory(),
            async readback(state, box, converter) {
                const saved = internals.textureConverter;
                if (!converter) internals.textureConverter = undefined;
                try {
                    await executor.syncSurfaceToMemory(state, box);
                } finally {
                    internals.textureConverter = saved;
                }
            },
        };
        // A check, not a workload: the title's readback accounting reads as if it never ran.
        const counters = [readbackCounters, ledgerCensus, textureReadbackCounters];
        const saved = counters.map((c) => ({ ...c }));
        let result: ReadbackDiffResult;
        try {
            result = await runReadbackDifferential(host, opts.only);
        } finally {
            counters.forEach((c, i) => Object.assign(c, saved[i]));
        }
        if (opts.expectDigest === undefined) return result;
        return { ...result, digestMatches: result.digest === opts.expectDigest, pass: result.pass && result.digest === opts.expectDigest };
    });
}
