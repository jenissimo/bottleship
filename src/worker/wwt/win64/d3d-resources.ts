import type { D3D1xDepth, D3D1xMip, D3D1xSampler, D3D1xTexture } from "../../backends/d3d1x/commands";
import { dxgiDepthFormat, dxgiTargetFormat, validSampler } from "../../backends/d3d1x/formats";
import type { Win64Call } from "./abi";
import { E_INVALIDARG } from "./com";

export const UNSUPPORTED = 0x887a0004;
export const VERTEX_BUFFER = 1, INDEX_BUFFER = 2, CONSTANT_BUFFER = 4;
const SHADER_RESOURCE = 8, DEPTH_STENCIL = 0x40;
export const DEFAULT = 0, DYNAMIC = 2;
const IMMUTABLE = 1, STAGING = 3, CPU_WRITE = 0x10000, CPU_READ = 0x20000;

interface BufferResource {
    bindFlags: number;
    usage: number;
    bytes: Uint8Array;
    descriptor: Uint8Array;
}

export function readBuffer(c: Win64Call, d11: boolean, validateOnly: boolean): BufferResource | number {
    const desc = c.memory.view(c.arg(1), d11 ? 24 : 20);
    const size = desc.getUint32(0, true), usage = desc.getUint32(4, true);
    const bindFlags = desc.getUint32(8, true);
    if (!size || !bindFlags || usage === IMMUTABLE && !c.arg(2)) return E_INVALIDARG;
    if (bindFlags & CONSTANT_BUFFER && (bindFlags !== CONSTANT_BUFFER || size % 16 || size > 65536)) return E_INVALIDARG;
    if (size > (256 << 20) || usage > (d11 ? DYNAMIC : IMMUTABLE) ||
        (bindFlags & ~(VERTEX_BUFFER | INDEX_BUFFER | CONSTANT_BUFFER)) ||
        desc.getUint32(12, true) !== (usage === DYNAMIC ? CPU_WRITE : 0) || desc.getUint32(16, true)) return UNSUPPORTED;
    const data = c.arg(2) && c.memory.view(c.arg(2), 16).getBigUint64(0, true);
    if (c.arg(2) && !data) return E_INVALIDARG;
    const src = data ? c.memory.bytes(data, size) : undefined;
    if (validateOnly) return 1;
    return { bindFlags, usage, bytes: src?.slice() ?? new Uint8Array(size),
        descriptor: c.memory.bytes(c.arg(1), desc.byteLength).slice() };
}

interface TextureResource {
    descriptor: Uint8Array;
    usage: number;
    sampled?: D3D1xTexture;
    depth?: D3D1xDepth;
    staging?: D3D1xDepth;
}

function copyRows(dest: Uint8Array, offset: number, stride: number, src: Uint8Array, pitch: number, width: number,
    height: number): void {
    if (pitch === width && stride === width) dest.set(src, offset);
    else for (let y = 0; y < height; ++y) dest.set(src.subarray(y * pitch, y * pitch + width), offset + y * stride);
}

export function readTexture(c: Win64Call, validateOnly: boolean, d11: boolean): TextureResource | number {
    const descriptor = c.memory.bytes(c.arg(1), 44).slice();
    const desc = new DataView(descriptor.buffer);
    const width = desc.getUint32(0, true), height = desc.getUint32(4, true), format = desc.getUint32(16, true);
    const usage = desc.getUint32(28, true), bindFlags = desc.getUint32(32, true);
    if (!width || !height || !desc.getUint32(12, true) || usage === IMMUTABLE && !c.arg(2)) return E_INVALIDARG;
    const maxMips = Math.floor(Math.log2(Math.max(width, height))) + 1;
    const count = desc.getUint32(8, true) || maxMips;
    if (width > 8192 || height > 8192 || count > maxMips || desc.getUint32(12, true) !== 1 ||
        desc.getUint32(20, true) !== 1 || desc.getUint32(24, true) || desc.getUint32(40, true)) return UNSUPPORTED;
    desc.setUint32(8, count, true);
    if (d11 && usage === STAGING && !bindFlags && !c.arg(2) && count === 1 && dxgiTargetFormat(format) &&
        desc.getUint32(36, true) === CPU_READ) return { descriptor, usage, staging: { width, height, format } };
    if (desc.getUint32(36, true)) return UNSUPPORTED;
    if (bindFlags === DEPTH_STENCIL) {
        if (!dxgiDepthFormat(format) || usage !== DEFAULT || c.arg(2) || count !== 1) return UNSUPPORTED;
        return { descriptor, usage, depth: { width, height, format } };
    }
    if (bindFlags !== SHADER_RESOURCE || !dxgiTargetFormat(format) || usage > IMMUTABLE) return UNSUPPORTED;
    const initial = c.arg(2) ? c.memory.view(c.arg(2), 16 * count) : undefined;
    const levels: D3D1xMip[] = [];
    for (let i = 0; i < count; ++i) {
        const rowPitch = Math.max(1, width >> i) * 4, rows = Math.max(1, height >> i);
        const ptr = initial?.getBigUint64(i * 16, true), pitch = initial?.getUint32(i * 16 + 8, true) ?? 0;
        if (initial && !ptr) return i ? UNSUPPORTED : E_INVALIDARG;
        if (initial && pitch < rowPitch) return E_INVALIDARG;
        // SysMemPitch may include padding. The final row need not include trailing padding.
        const src = ptr ? c.memory.bytes(ptr, pitch * (rows - 1) + rowPitch) : undefined;
        if (validateOnly) continue;
        const bytes = new Uint8Array(rowPitch * rows);
        if (src) copyRows(bytes, 0, rowPitch, src, pitch, rowPitch, rows);
        levels.push({ bytes, rowPitch });
    }
    if (validateOnly) return 1;
    const sampled: D3D1xTexture = { width, height, format, ...levels[0] };
    if (count > 1) sampled.mips = levels.slice(1);
    return { descriptor, usage, sampled };
}

/** Replace only the touched level. Snapshots already passed to draw must stay immutable. */
export function updateTexture(c: Win64Call, texture: D3D1xTexture): D3D1xTexture | undefined {
    const level = c.u32(2);
    const mip = level ? texture.mips?.[level - 1] : texture;
    if (!mip) return;
    const width = Math.max(1, texture.width >> level), height = Math.max(1, texture.height >> level);
    const box = c.arg(3) ? c.memory.view(c.arg(3), 24) : undefined;
    const x = box?.getUint32(0, true) ?? 0, y = box?.getUint32(4, true) ?? 0;
    const right = box?.getUint32(12, true) ?? width, bottom = box?.getUint32(16, true) ?? height;
    if (right <= x || bottom <= y || box && box.getUint32(20, true) <= box.getUint32(8, true)) return texture;
    const bytesPerRow = (right - x) * 4, rows = bottom - y, pitch = c.u32(5);
    if (right > width || bottom > height || pitch < bytesPerRow || box && box.getUint32(20, true) !== 1) return;
    const src = c.memory.bytes(c.arg(4), pitch * (rows - 1) + bytesPerRow);
    const bytes = bytesPerRow === mip.rowPitch && height === rows ? new Uint8Array(mip.bytes.length) : mip.bytes.slice();
    copyRows(bytes, y * mip.rowPitch + x * 4, mip.rowPitch, src, pitch, bytesPerRow, rows);
    if (!level) return { ...texture, bytes };
    const mips = texture.mips!.slice();
    mips[level - 1] = { rowPitch: mip.rowPitch, bytes };
    return { ...texture, mips };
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

export function viewDescriptor(c: Win64Call, d11: boolean, kind: ViewKind, format: number, mipCount = 1): Uint8Array | number {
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
            if (levels !== mipCount && levels !== 0xffffffff) return UNSUPPORTED;
        }
    }
    const result = new Uint8Array(size);
    const view = new DataView(result.buffer);
    view.setUint32(0, format, true);
    view.setUint32(4, dimension, true);
    if (kind === "sampled") view.setUint32(12, mipCount, true);
    return result;
}
