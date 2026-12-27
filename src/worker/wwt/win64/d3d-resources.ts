import type { D3D1xDepth, D3D1xSampler, D3D1xTexture } from "../../backends/d3d1x/commands";
import { dxgiDepthFormat, dxgiTargetFormat, validSampler } from "../../backends/d3d1x/formats";
import type { Win64Call } from "./abi";
import { E_INVALIDARG } from "./com";

export const UNSUPPORTED = 0x887a0004;
export const VERTEX_BUFFER = 1, INDEX_BUFFER = 2, CONSTANT_BUFFER = 4;
const SHADER_RESOURCE = 8, DEPTH_STENCIL = 0x40;
const DEFAULT = 0, IMMUTABLE = 1;

interface BufferResource {
    bindFlags: number;
    bytes: Uint8Array;
    descriptor: Uint8Array;
}

export function readBuffer(c: Win64Call, d11: boolean, validateOnly: boolean): BufferResource | number {
    const desc = c.memory.view(c.arg(1), d11 ? 24 : 20);
    const size = desc.getUint32(0, true), usage = desc.getUint32(4, true);
    const bindFlags = desc.getUint32(8, true);
    if (!size || !bindFlags || usage === IMMUTABLE && !c.arg(2)) return E_INVALIDARG;
    if (bindFlags & CONSTANT_BUFFER && (bindFlags !== CONSTANT_BUFFER || size % 16 || size > 65536)) return E_INVALIDARG;
    if (usage > IMMUTABLE || (bindFlags & ~(VERTEX_BUFFER | INDEX_BUFFER | CONSTANT_BUFFER)) ||
        desc.getUint32(12, true) || desc.getUint32(16, true) || !c.arg(2)) return UNSUPPORTED;
    const data = c.memory.view(c.arg(2), 16).getBigUint64(0, true);
    if (!data) return E_INVALIDARG;
    const bytes = c.memory.bytes(data, size);
    if (validateOnly) return 1;
    return { bindFlags, bytes: bytes.slice(), descriptor: c.memory.bytes(c.arg(1), desc.byteLength).slice() };
}

interface TextureResource {
    descriptor: Uint8Array;
    sampled?: D3D1xTexture;
    depth?: D3D1xDepth;
}

export function readTexture(c: Win64Call, validateOnly: boolean): TextureResource | number {
    const descriptor = c.memory.bytes(c.arg(1), 44).slice();
    const desc = new DataView(descriptor.buffer);
    const width = desc.getUint32(0, true), height = desc.getUint32(4, true), format = desc.getUint32(16, true);
    const usage = desc.getUint32(28, true), bindFlags = desc.getUint32(32, true);
    if (!width || !height || !desc.getUint32(12, true) || usage === IMMUTABLE && !c.arg(2)) return E_INVALIDARG;
    if (width > 8192 || height > 8192 || desc.getUint32(8, true) !== 1 || desc.getUint32(12, true) !== 1 ||
        desc.getUint32(20, true) !== 1 || desc.getUint32(24, true) || desc.getUint32(36, true) ||
        desc.getUint32(40, true)) return UNSUPPORTED;
    if (bindFlags === DEPTH_STENCIL) {
        if (!dxgiDepthFormat(format) || usage !== DEFAULT || c.arg(2)) return UNSUPPORTED;
        return { descriptor, depth: { width, height, format } };
    }
    if (bindFlags !== SHADER_RESOURCE || !dxgiTargetFormat(format) || usage > IMMUTABLE || !c.arg(2)) return UNSUPPORTED;
    const initial = c.memory.view(c.arg(2), 16);
    const ptr = initial.getBigUint64(0, true), pitch = initial.getUint32(8, true);
    const rowPitch = width * 4;
    if (!ptr || pitch < rowPitch) return E_INVALIDARG;
    // SysMemPitch may include padding. The final row has no requirement for trailing padding.
    const src = c.memory.bytes(ptr, pitch * (height - 1) + rowPitch);
    if (validateOnly) return 1;
    const bytes = new Uint8Array(rowPitch * height);
    if (pitch === rowPitch) bytes.set(src);
    else for (let y = 0; y < height; ++y) bytes.set(src.subarray(y * pitch, y * pitch + rowPitch), y * rowPitch);
    return { descriptor, sampled: { width, height, format, bytes, rowPitch } };
}

export function readSampler(c: Win64Call): { sampler: D3D1xSampler; descriptor: Uint8Array; samplerKey: string } | number {
    const descriptor = c.memory.bytes(c.arg(1), 52).slice();
    const desc = new DataView(descriptor.buffer);
    const sampler = {
        filter: desc.getUint32(0, true), addressU: desc.getUint32(4, true), addressV: desc.getUint32(8, true),
        addressW: desc.getUint32(12, true), minLOD: desc.getFloat32(44, true), maxLOD: desc.getFloat32(48, true),
    };
    if (sampler.minLOD > sampler.maxLOD) return E_INVALIDARG;
    if (!validSampler(sampler) || desc.getFloat32(16, true) !== 0) return UNSUPPORTED;
    return { sampler, descriptor, samplerKey: String.fromCharCode(...descriptor) };
}

export type ViewKind = "target" | "sampled" | "depth";

export function viewDescriptor(c: Win64Call, d11: boolean, kind: ViewKind, format: number): Uint8Array | number {
    const dimension = kind === "depth" ? 3 : 4;
    const size = kind === "sampled" || kind === "depth" && d11 ? 24 : 20;
    if (c.arg(2)) {
        const src = c.memory.view(c.arg(2), size);
        const requested = src.getUint32(0, true);
        if (requested && requested !== format || src.getUint32(4, true) !== dimension) return E_INVALIDARG;
        // D3D11 inserts Flags before the DSV union. Read-only depth/stencil views need different pass state.
        if (kind === "depth" && d11 && src.getUint32(8, true)) return UNSUPPORTED;
        if (src.getUint32(kind === "depth" && d11 ? 12 : 8, true)) return E_INVALIDARG;
        if (kind === "sampled") {
            const levels = src.getUint32(12, true);
            if (levels !== 1 && levels !== 0xffffffff) return E_INVALIDARG;
        }
    }
    const result = new Uint8Array(size);
    const view = new DataView(result.buffer);
    view.setUint32(0, format, true);
    view.setUint32(4, dimension, true);
    if (kind === "sampled") view.setUint32(12, 1, true);
    return result;
}
