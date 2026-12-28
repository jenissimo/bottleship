import { vertexFormatSize } from "../webgpu/shared/vertex-streams";
import type { D3D1xIndex, D3D1xSampler } from "./commands";

// Only DXGI formats whose byte layout and conversion match a native WebGPU fetch.
const attributes: Partial<Record<number, GPUVertexFormat>> = {
    2: "float32x4", 3: "uint32x4", 4: "sint32x4",
    6: "float32x3", 7: "uint32x3", 8: "sint32x3",
    10: "float16x4", 11: "unorm16x4", 12: "uint16x4", 13: "snorm16x4", 14: "sint16x4",
    16: "float32x2", 17: "uint32x2", 18: "sint32x2",
    24: "unorm10-10-10-2",
    28: "unorm8x4", 30: "uint8x4", 31: "snorm8x4", 32: "sint8x4",
    34: "float16x2", 35: "unorm16x2", 36: "uint16x2", 37: "snorm16x2", 38: "sint16x2",
    41: "float32", 42: "uint32", 43: "sint32",
    49: "unorm8x2", 50: "uint8x2", 51: "snorm8x2", 52: "sint8x2",
};

export function dxgiVertexFormat(format: number): GPUVertexFormat | undefined {
    return attributes[format];
}

export function dxgiVertexSize(format: number): number {
    const attribute = dxgiVertexFormat(format);
    return attribute ? vertexFormatSize(attribute) : 0;
}

export function dxgiTargetFormat(format: number): GPUTextureFormat | undefined {
    switch (format) {
        case 28: return "rgba8unorm";
        case 29: return "rgba8unorm-srgb";
        case 87: return "bgra8unorm";
        case 91: return "bgra8unorm-srgb";
    }
}

export function dxgiDepthFormat(format: number): GPUTextureFormat | undefined {
    if (format === 40) return "depth32float";
    if (format === 45) return "depth24plus-stencil8";
}

export function dxgiIndexFormat(format: number): GPUIndexFormat | undefined {
    if (format === 57) return "uint16";
    if (format === 42) return "uint32";
}

export function dxgiIndexSize(format: number): number {
    return format === 57 ? 2 : format === 42 ? 4 : 0;
}

interface IndexSpan {
    start: number;
    size: number;
    count: number;
    cut: number;
    min: number;
    max: number;
}

/** @transient(Index extrema are derived from immutable buffer snapshots and disappear with their weak keys) */
const spans = new WeakMap<Uint8Array, IndexSpan>();

/** Highest fetched vertex plus one, zero for no fetches, or -1 for an invalid draw. */
export function indexedVertexCount(index: D3D1xIndex, topology: number): number {
    const { bytes, format, offset, firstIndex, indexCount, baseVertex } = index;
    const size = dxgiIndexSize(format);
    const start = offset + firstIndex * size;
    if (!size || offset !== (offset >>> 0) || offset % size || firstIndex !== (firstIndex >>> 0)
        || indexCount !== (indexCount >>> 0) || baseVertex !== (baseVertex | 0)
        || start + indexCount * size > bytes.length) return -1;
    const cut = topology === 3 || topology === 5 ? (size === 2 ? 0xffff : 0xffffffff) : -1;
    let span = spans.get(bytes);
    if (!span || span.start !== start || span.size !== size || span.count !== indexCount || span.cut !== cut) {
        const view = new DataView(bytes.buffer, bytes.byteOffset + start, indexCount * size);
        let min = 0xffffffff, max = -1;
        for (let i = 0; i < view.byteLength; i += size) {
            const value = size === 2 ? view.getUint16(i, true) : view.getUint32(i, true);
            if (value === cut) continue;
            if (value < min) min = value;
            if (value > max) max = value;
        }
        span = { start, size, count: indexCount, cut, min, max };
        spans.set(bytes, span);
    }
    if (span.max < 0) return 0;
    if (span.min + baseVertex < 0 || span.max + baseVertex > 0xffffffff) return -1;
    return span.max + baseVertex + 1;
}

function validAddress(mode: number): boolean {
    return mode === 1 || mode === 2 || mode === 3;
}

export function validSampler(s: D3D1xSampler): boolean {
    // Bits 4, 2 and 0 select linear minification, magnification and mip filtering.
    return (s.filter & 0x15) === s.filter
        && validAddress(s.addressU) && validAddress(s.addressV) && validAddress(s.addressW)
        && Number.isFinite(s.minLOD) && Number.isFinite(s.maxLOD) && s.minLOD <= s.maxLOD;
}
