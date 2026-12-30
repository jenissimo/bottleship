import { Mem } from "../../core/memory/mem-accessor";
import { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { Logger, LogCategory } from "../../core/logger";
import {
    computeTextureDimensions,
    glideIncludesMipLevel,
    glideMipLevelPlan,
    GR_MIPMAPLEVELMASK_BOTH,
    GR_MIPMAPLEVELMASK_EVEN,
    GR_MIPMAPLEVELMASK_ODD,
    parseNccTable,
    GLIDE_TEXFMT_AP_88,
    GLIDE_TEXFMT_AYIQ_8422,
    GLIDE_TEXFMT_P_8,
    GLIDE_TEXFMT_YIQ_422,
} from "../../backends/webgpu/glide/glide-texture-decoder";
import {
    decodeGlideTextureToRgba8 as decodeGlideTexture,
    estimateGlideTextureSizeBytes as estimateTextureSizeBytes,
} from "../../backends/webgpu/shared/texture-formats";
import { FXFALSE, FXTRUE, GLIDE_TMU_MEMORY_BYTES } from "./constants";
import { GlideContext, GlideTextureRecord, GlideTMUState } from "./context";
import { setGlideError } from "./hardware";
import { GrTexInfoView, ParsedGrTexInfo } from "./structs";

function shouldLogTexEntry(context: GlideContext): boolean {
    const fid = context.frameSnapshot.frameId;
    return fid < 30 || (fid & 63) === 0;
}

const texInfoView = new GrTexInfoView();

const texFloatBitsBuffer = new ArrayBuffer(4);
const texFloatBitsView = new DataView(texFloatBitsBuffer);
// grTexLodBiasValue/grTexDetailControl receive float args by value; read the bits.
function dwordToFloat(value: number): number {
    texFloatBitsView.setUint32(0, value >>> 0, true);
    return texFloatBitsView.getFloat32(0, true);
}

// glide.h: `#define GR_NULL_MIPMAP_HANDLE ((GrMipMapId_t) -1)`. GrMipMapId_t is an
// index, so 0 is a valid mipmap and the sentinel lies outside.
const GR_NULL_MIPMAP_HANDLE = 0xffffffff;

// GrTexTable_t (grTexDownloadTable / grTexNCCTable)
const GR_TEXTABLE_NCC0 = 0x0;
const GR_TEXTABLE_NCC1 = 0x1;
const GR_TEXTABLE_PALETTE = 0x2;
const GU_NCC_TABLE_BYTES = 112; // sizeof(GuNccTable)

/** GR_LOD_1: Glide numbers the levels from 256 texels (0) down to one (8). */
const GR_LOD_1 = 8;

/** How many readings of one mipmap stay. A title that cycles its palette makes one with every step. */
const MOST_READINGS = 8;

function getTmu(context: GlideContext, chip: number): GlideTMUState | null {
    const idx = chip | 0;
    if (idx < 0 || idx >= context.tmus.length) {
        setGlideError(context, 0x3001, `Invalid TMU index ${idx}`);
        return null;
    }
    return context.tmus[idx];
}

function clampLod(lod: number): number {
    return Math.max(0, Math.min(GR_LOD_1, lod | 0));
}

/** Bytes of the levels from `first` (the larger picture, the smaller number) to `last` that the mask selects. */
function levelBytes(first: number, last: number, aspectRatio: number, format: number, evenOdd: number): number {
    let total = 0;
    for (let lod = first; lod <= last; lod++) {
        if (!glideIncludesMipLevel(evenOdd, lod)) continue;
        const dims = computeTextureDimensions(lod, aspectRatio);
        total += estimateTextureSizeBytes(dims.width, dims.height, format);
    }
    return total;
}

function textureMemRequired(
    context: GlideContext, name: string,
    smallLod: number, largeLod: number, aspectRatio: number, format: number, evenOdd: number,
): number {
    if (evenOdd !== GR_MIPMAPLEVELMASK_EVEN &&
        evenOdd !== GR_MIPMAPLEVELMASK_ODD &&
        evenOdd !== GR_MIPMAPLEVELMASK_BOTH) {
        setGlideError(context, 0x3007, `${name}: invalid evenOdd mask (${evenOdd})`);
        return 0;
    }
    const a = clampLod(smallLod), b = clampLod(largeLod);
    // A start address has to be a multiple of 8, so the size is one too.
    return (levelBytes(Math.min(a, b), Math.max(a, b), aspectRatio, format, evenOdd) + 7) & ~7;
}

/**
 * Copies guest bytes into texture memory. Nothing is decoded here: what a download means depends on
 * the grTexSource, the palette and the NCC table that are in force when a triangle samples it.
 */
function store(
    context: GlideContext, name: string, tmuIndex: number, tmu: GlideTMUState,
    address: number, dataPtr: number, length: number,
): boolean {
    if (address + length > GLIDE_TMU_MEMORY_BYTES) {
        setGlideError(context, 0x3009, `${name}: 0x${address.toString(16)} + ${length} is past the end of texture memory`);
        return false;
    }
    const bytes = Mem.readBytes(dataPtr, length);
    if (!bytes) {
        setGlideError(context, 0x3004, `${name}: invalid data pointer 0x${dataPtr.toString(16)}`);
        return false;
    }
    (tmu.memory ??= new Uint8Array(GLIDE_TMU_MEMORY_BYTES)).set(bytes, address);
    const end = address + length;
    for (const readings of tmu.texturesByAddress.values()) {
        for (const texture of readings) {
            if (texture.startAddress < end && texture.startAddress + texture.bytes > address) texture.stale = true;
        }
    }
    context.textureChanged = true;
    context.frameSnapshot.texDownloads++;
    context.diagnostics.push("texdownload", `${name} tmu=${tmuIndex} addr=0x${address.toString(16)} ${length} bytes`);
    return true;
}

/** Rows `start` to `end` of one level; `dataPtr` is the first of these rows, not of the level. */
function downloadRows(
    context: GlideContext, name: string, args: ArrayLike<number>, start: number, end: number,
): void {
    const tmuIndex = args[0]! | 0;
    const tmu = getTmu(context, tmuIndex);
    if (!tmu) return;
    const lod = clampLod(args[2]!), largeLod = clampLod(args[3]!);
    const aspectRatio = args[4]! | 0, format = args[5]! | 0, evenOdd = args[6]! | 0;
    // The two halves of a mipmap split over two TMUs are downloaded with the same calls.
    if (!glideIncludesMipLevel(evenOdd, lod)) return;
    const dims = computeTextureDimensions(lod, aspectRatio);
    const last = Math.min(end, dims.height - 1);
    if (start < 0 || start > last) {
        setGlideError(context, 0x300a, `${name}: no rows ${start} to ${end} in a level of ${dims.width}x${dims.height}`);
        return;
    }
    const rowBytes = estimateTextureSizeBytes(dims.width, 1, format);
    const address = (args[1]! >>> 0) + levelBytes(largeLod, lod - 1, aspectRatio, format, evenOdd) + start * rowBytes;
    store(context, name, tmuIndex, tmu, address, args[7]! >>> 0, (last - start + 1) * rowBytes);
}

/** Tells the contents of two tables apart, in 53 bits. */
function contentKey(words: Uint32Array): number {
    let a = 0x811c9dc5, b = 0x9e3779b9;
    for (let i = 0; i < words.length; i++) {
        a = Math.imul(a ^ words[i]!, 0x01000193); a ^= a >>> 15;
        b = Math.imul((b + words[i]!) | 0, 0x85ebca6b); b ^= b >>> 13;
    }
    return (a >>> 0) * 0x200000 + (b >>> 11);
}

function downloadTable(
    context: GlideContext, tmuIndex: number, type: number, dataPtr: number, start: number, end: number,
): void {
    const tmu = getTmu(context, tmuIndex);
    if (!tmu || !dataPtr) return;
    if (type === GR_TEXTABLE_NCC0 || type === GR_TEXTABLE_NCC1) {
        const raw = Mem.readBytes(dataPtr, GU_NCC_TABLE_BYTES)?.slice();
        if (!raw) return;
        tmu.nccTables[type] = parseNccTable(raw);
        tmu.nccKeys[type] = contentKey(new Uint32Array(raw.buffer));
    } else if (type === GR_TEXTABLE_PALETTE) {
        if (start < 0 || end > 255 || start > end) {
            setGlideError(context, 0x300b, `grTexDownloadTable: no palette entries ${start} to ${end}`);
            return;
        }
        // The pointer is that of the whole table, also when only a part of it is downloaded.
        const raw = Mem.readBytes(dataPtr + start * 4, (end - start + 1) * 4);
        if (!raw) return;
        const palette = tmu.palette ??= new Uint32Array(256).fill(0xff000000);
        const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
        // An entry is 0x00RRGGBB; the texel is opaque whatever the top byte holds.
        for (let i = start; i <= end; i++) palette[i] = (view.getUint32((i - start) * 4, true) | 0xff000000) >>> 0;
        tmu.paletteKey = contentKey(palette);
    }
    context.textureChanged = true;
}

function usesPalette(format: number): boolean {
    return format === GLIDE_TEXFMT_P_8 || format === GLIDE_TEXFMT_AP_88;
}

function usesNcc(format: number): boolean {
    return format === GLIDE_TEXFMT_YIQ_422 || format === GLIDE_TEXFMT_AYIQ_8422;
}

function decodeLevel(tmu: GlideTMUState, address: number, width: number, height: number, format: number): Uint8Array {
    return decodeGlideTexture(tmu.memory ??= new Uint8Array(GLIDE_TMU_MEMORY_BYTES), address, width, height, format,
        usesPalette(format) ? tmu.palette : null, usesNcc(format) ? tmu.nccTables[tmu.activeNcc & 1] ?? null : null);
}

/** The draws of a frame run after all its uploads, so a texture that the frame has drawn with stays until the next one. */
function retire(context: GlideContext, texture: GlideTextureRecord): void {
    if (texture.uploadedAt) context.retiredTextures.push({ handle: texture.handle, frame: texture.lastUsedFrame });
}

function deleteRetired(context: GlideContext): void {
    const retired = context.retiredTextures, frameId = context.frameSnapshot.frameId;
    let kept = 0;
    for (const texture of retired) {
        if (texture.frame === frameId) retired[kept++] = texture;
        else context.executor?.deleteTexture(texture.handle);
    }
    retired.length = kept;
}

/** Reads the mipmap out of texture memory and gives it to the renderer. */
function upload(context: GlideContext, tmu: GlideTMUState, texture: GlideTextureRecord): void {
    if (texture.uploadedAt && texture.lastUsedFrame === context.frameSnapshot.frameId) {
        retire(context, texture);
        texture.handle = context.nextTextureHandle++;
    }
    deleteRetired(context);
    const { format, startAddress } = texture;
    const plan = glideMipLevelPlan(texture.largeLod, texture.smallLod, texture.evenOdd, texture.aspectRatio,
        (w, h) => estimateTextureSizeBytes(w, h, format));
    const levels = plan.map(level => decodeLevel(tmu, startAddress + level.byteOffset, level.width, level.height, format));
    // With a mask the largest level that is here may be a smaller one than the declaration names.
    texture.width = plan[0]?.width ?? 0;
    texture.height = plan[0]?.height ?? 0;
    texture.stale = false;
    if (!context.executor || levels.length === 0) return;
    context.executor.uploadTexture(texture.handle, texture.width, texture.height, format, levels);
    texture.uploadedAt = performance.now();
    context.frameSnapshot.frameCounters.uploads++;
    context.frameSnapshot.frameCounters.textureBytes += texture.bytes;
}

/** What the TMU samples with its present source, palette and NCC table. */
function sampledTexture(context: GlideContext, tmuIndex: number, tmu: GlideTMUState): GlideTextureRecord | null {
    const source = tmu.source;
    if (!source) return null;
    const { startAddress, smallLod, largeLod, aspectRatio, format, evenOdd } = source;
    const tables = usesPalette(format) ? tmu.paletteKey : usesNcc(format) ? tmu.nccKeys[tmu.activeNcc & 1]! : 0;
    let readings = tmu.texturesByAddress.get(startAddress);
    let texture: GlideTextureRecord | null = null, oldest: GlideTextureRecord | null = null;
    if (readings) {
        for (const reading of readings) {
            if (reading.tables === tables && reading.format === format && reading.largeLod === largeLod &&
                reading.smallLod === smallLod && reading.aspectRatio === aspectRatio && reading.evenOdd === evenOdd) {
                texture = reading;
                break;
            }
            if (!oldest || reading.lastUsedFrame < oldest.lastUsedFrame) oldest = reading;
        }
    }
    if (texture && texture.uploadedAt && !texture.stale) return texture;

    if (!texture) {
        const bytes = levelBytes(largeLod, smallLod, aspectRatio, format, evenOdd);
        // A new declaration over overwritten memory: what was here before does not come back.
        for (const [address, others] of tmu.texturesByAddress) {
            for (let i = others.length - 1; i >= 0; i--) {
                const other = others[i]!;
                if (!other.stale || address >= startAddress + bytes || address + other.bytes <= startAddress) continue;
                retire(context, other);
                others.splice(i, 1);
                if (other === oldest) oldest = null;
            }
            if (others.length === 0) tmu.texturesByAddress.delete(address);
        }
        readings = tmu.texturesByAddress.get(startAddress);
        if (!readings) tmu.texturesByAddress.set(startAddress, readings = []);
        const reused = readings.length >= MOST_READINGS ? oldest : null;
        texture = Object.assign(reused ?? {
            handle: context.nextTextureHandle++, tmu: tmuIndex, startAddress, width: 0, height: 0,
            uploadedAt: 0, lastUsedFrame: -1, stale: true,
        }, { format, smallLod, largeLod, aspectRatio, evenOdd, tables, bytes });
        if (!reused) readings.push(texture);
    }
    upload(context, tmu, texture);
    return texture.width > 0 ? texture : null;
}

/** Binds what the current source reads. A draw calls it when texture memory, a table or the source has changed. */
export function bindTexture(context: GlideContext): void {
    context.textureChanged = false;
    context.textureFrame = context.frameSnapshot.frameId;
    const tmu = context.tmus[context.sampledTmu];
    const texture = tmu ? sampledTexture(context, context.sampledTmu, tmu) : null;
    context.ffpState.setTexture(!!texture, texture?.handle ?? 0);
    if (!texture) return;
    texture.lastUsedFrame = context.frameSnapshot.frameId;
    context.frameSnapshot.frameCounters.textureBinds++;
}

/**
 * The WHOLE of grTexSource, shared verbatim by the OUT-trap handler and the WBUF drain
 * handler. Two copies of this would drift silently — the ring path only runs under load,
 * on whichever half someone edited once.
 *
 * `capturedInfo` is the GrTexInfo the WBUF trampoline copied into the ring at CALL time;
 * `infoPtr` is the guest pointer, read only when there is no capture. As the real
 * grTexSource (gtex.c), this never touches `info->data`: the texels reached the TMU with a
 * download, and an address without one samples what the memory happens to hold.
 */
export function applyGrTexSource(
    context: GlideContext,
    tmuIndex: number,
    startAddress: number,
    evenOdd: number,
    infoPtr: number,
    capturedInfo: ParsedGrTexInfo | null,
): number {
    if (shouldLogTexEntry(context)) {
        Logger.log(
            LogCategory.SYSTEM,
            `[Glide] grTexSource tmu=${tmuIndex} addr=0x${startAddress.toString(16)} ` +
            `evenOdd=${evenOdd} infoPtr=0x${infoPtr.toString(16)}`,
        );
    }
    const tmu = getTmu(context, tmuIndex);
    if (!tmu) return 0;
    const info = capturedInfo ?? (infoPtr ? texInfoView.setPtr(infoPtr >>> 0).read() : null);
    if (!info) {
        setGlideError(context, 0x3002, "grTexSource: invalid GrTexInfo pointer");
        return 0;
    }
    const a = clampLod(info.smallLod), b = clampLod(info.largeLod);
    const source = tmu.source ??= { startAddress: 0, smallLod: 0, largeLod: 0, aspectRatio: 0, format: 0, evenOdd: 0 };
    source.startAddress = startAddress >>> 0;
    source.smallLod = Math.max(a, b);
    source.largeLod = Math.min(a, b);
    source.aspectRatio = info.aspectRatio;
    source.format = info.format;
    source.evenOdd = evenOdd;
    context.sampledTmu = tmuIndex;
    context.textureChanged = true;
    context.diagnostics.push("texsource", "texture memory at ", source.startAddress);
    return 0;
}

export function createTextureExports(context: GlideContext): Record<string, ThunkImplementation> {
    return {
        "_grTexMinAddress@4": (_ctx, _mem, args) => {
            const tmuIndex = args[0] | 0;
            const tmu = getTmu(context, tmuIndex);
            const result = tmu ? tmu.minAddress >>> 0 : 0;
            if (shouldLogTexEntry(context)) {
                Logger.log(LogCategory.SYSTEM, `[Glide] grTexMinAddress tmu=${tmuIndex} -> 0x${result.toString(16)}`);
            }
            return result;
        },

        "_grTexMaxAddress@4": (_ctx, _mem, args) => {
            const tmuIndex = args[0] | 0;
            const tmu = getTmu(context, tmuIndex);
            if (!tmu) return 0;
            tmu.maxAddress = GLIDE_TMU_MEMORY_BYTES - 8;
            if (shouldLogTexEntry(context)) {
                Logger.log(LogCategory.SYSTEM, `[Glide] grTexMaxAddress tmu=${tmuIndex} -> 0x${tmu.maxAddress.toString(16)}`);
            }
            return tmu.maxAddress >>> 0;
        },

        "_grTexTextureMemRequired@8": (_ctx, _mem, args) => {
            const evenOdd = args[0] | 0;
            const infoPtr = args[1] >>> 0;
            if (shouldLogTexEntry(context)) {
                Logger.log(
                    LogCategory.SYSTEM,
                    `[Glide] grTexTextureMemRequired evenOdd=${evenOdd} infoPtr=0x${infoPtr.toString(16)}`,
                );
            }
            if (!infoPtr) return 0;
            const info = texInfoView.setPtr(infoPtr).read();
            if (!info) {
                setGlideError(context, 0x3005, "grTexTextureMemRequired: invalid GrTexInfo");
                return 0;
            }
            return textureMemRequired(context, "grTexTextureMemRequired",
                info.smallLod, info.largeLod, info.aspectRatio, info.format, evenOdd);
        },

        // grTexCalcMemRequired(smallLod, largeLod, aspect, format): both halves of the mipmap.
        "_grTexCalcMemRequired@16": (_ctx, _mem, args) => textureMemRequired(context, "grTexCalcMemRequired",
            args[0] | 0, args[1] | 0, args[2] | 0, args[3] | 0, GR_MIPMAPLEVELMASK_BOTH),

        "_grTexSource@16": (_ctx, _mem, args) =>
            applyGrTexSource(context, args[0] | 0, args[1] >>> 0, args[2] | 0, args[3] >>> 0, null),

        "_guTexSource@4": (_ctx, _mem, args) => {
            const mmid = args[0] >>> 0;
            // gutex.c: a null handle leaves the previously sourced mipmap bound. It is neither a bind
            // nor a texture-disable. Carmageddon 2 calls this function with nothing else.
            if (mmid === GR_NULL_MIPMAP_HANDLE) return 0;
            // Ids come from guTexAllocateMemory, which glide2x does not export here.
            setGlideError(context, 0x3008, `guTexSource: unknown mmid ${mmid}`);
            return 0;
        },

        "_grTexDownloadMipMap@16": (_ctx, _mem, args) => {
            const tmuIndex = args[0] | 0;
            const startAddress = args[1] >>> 0;
            const infoPtr = args[3] >>> 0;
            if (shouldLogTexEntry(context)) {
                Logger.log(
                    LogCategory.SYSTEM,
                    `[Glide] grTexDownloadMipMap tmu=${tmuIndex} addr=0x${startAddress.toString(16)} ` +
                    `evenOdd=${args[2] | 0} infoPtr=0x${infoPtr.toString(16)}`,
                );
            }
            const info = texInfoView.setPtr(infoPtr).read();
            if (!info) {
                setGlideError(context, 0x3003, "grTexDownloadMipMap: invalid GrTexInfo");
                if (shouldLogTexEntry(context)) {
                    Logger.warn(LogCategory.SYSTEM, `[Glide] grTexDownloadMipMap: invalid GrTexInfo ptr=0x${infoPtr.toString(16)}`);
                }
                return FXFALSE;
            }
            if (shouldLogTexEntry(context)) {
                Logger.log(
                    LogCategory.SYSTEM,
                    `[Glide] grTexDownloadMipMap info: smallLod=${info.smallLod} largeLod=${info.largeLod} ` +
                    `aspect=${info.aspectRatio} format=${info.format} dataPtr=0x${info.data.toString(16)}`,
                );
            }
            const tmu = getTmu(context, tmuIndex);
            if (!tmu) return FXFALSE;
            const a = clampLod(info.smallLod), b = clampLod(info.largeLod);
            // The caller's buffer holds the selected levels one after the other, as texture memory does.
            const bytes = levelBytes(Math.min(a, b), Math.max(a, b), info.aspectRatio, info.format, args[2] | 0);
            return store(context, "grTexDownloadMipMap", tmuIndex, tmu, startAddress, info.data, bytes) ? FXTRUE : FXFALSE;
        },

        // (tmu, startAddress, thisLod, largeLod, aspectRatio, format, evenOdd, data)
        "_grTexDownloadMipMapLevel@32": (_ctx, _mem, args) => {
            downloadRows(context, "grTexDownloadMipMapLevel", args, 0, Infinity);
            return 0;
        },

        // (..., data, start, end)
        "_grTexDownloadMipMapLevelPartial@40": (_ctx, _mem, args) => {
            downloadRows(context, "grTexDownloadMipMapLevelPartial", args, args[8] | 0, args[9] | 0);
            return 0;
        },

        "_grTexDownloadTable@12": (_ctx, _mem, args) => {
            if (shouldLogTexEntry(context)) {
                Logger.log(
                    LogCategory.SYSTEM,
                    `[Glide] grTexDownloadTable tmu=${args[0] | 0} type=${args[1] | 0} dataPtr=0x${(args[2] >>> 0).toString(16)}`,
                );
            }
            downloadTable(context, args[0] | 0, args[1] | 0, args[2] >>> 0, 0, 255);
            return 0;
        },

        // (tmu, type, data, start, end)
        "_grTexDownloadTablePartial@20": (_ctx, _mem, args) => {
            downloadTable(context, args[0] | 0, args[1] | 0, args[2] >>> 0, args[3] | 0, args[4] | 0);
            return 0;
        },

        "_grTexClampMode@12": (_ctx, _mem, args) => {
            if (shouldLogTexEntry(context)) {
                Logger.log(
                    LogCategory.SYSTEM,
                    `[Glide] grTexClampMode tmu=${args[0] | 0} clampS=${args[1] | 0} clampT=${args[2] | 0}`,
                );
            }
            const tmu = getTmu(context, args[0] | 0);
            if (!tmu) return 0;
            tmu.clampS = args[1] | 0;
            tmu.clampT = args[2] | 0;
            return 0;
        },

        "_grTexFilterMode@12": (_ctx, _mem, args) => {
            if (shouldLogTexEntry(context)) {
                Logger.log(
                    LogCategory.SYSTEM,
                    `[Glide] grTexFilterMode tmu=${args[0] | 0} minFilter=${args[1] | 0} magFilter=${args[2] | 0}`,
                );
            }
            const tmu = getTmu(context, args[0] | 0);
            if (!tmu) return 0;
            tmu.minFilter = args[1] | 0;
            tmu.magFilter = args[2] | 0;
            return 0;
        },

        "_grTexMipMapMode@12": (_ctx, _mem, args) => {
            const tmu = getTmu(context, args[0] | 0);
            if (!tmu) return 0;
            tmu.mipMapMode = args[1] | 0;
            // lodBlend ignored for now, but captured in API state blob.
            context.apiState.glideStateVersion = (context.apiState.glideStateVersion + (args[2] | 0)) >>> 0;
            return 0;
        },

        "_grTexLodBiasValue@8": (_ctx, _mem, args) => {
            const tmu = getTmu(context, args[0] | 0);
            if (!tmu) return 0;
            // bias is a float (e.g. GR_LODBIAS_BILINEAR = 0.5), not an integer.
            tmu.lodBias = dwordToFloat(args[1] >>> 0);
            return 0;
        },

        "_grTexNCCTable@8": (_ctx, _mem, args) => {
            // grTexNCCTable(tmu, GrNCCTable_t table) selects NCC0/NCC1 for YIQ sampling.
            const tmu = getTmu(context, args[0] | 0);
            if (!tmu) return 0;
            tmu.activeNcc = (args[1] | 0) === GR_TEXTABLE_NCC1 ? 1 : 0;
            context.textureChanged = true;
            return 0;
        },

        "_grTexMultibase@8": (_ctx, _mem, args) => {
            const tmu = getTmu(context, args[0] | 0);
            if (!tmu) return 0;
            tmu.multibaseEnabled = (args[1] | 0) !== 0;
            return 0;
        },

        "_grTexBaseAddress@8": (_ctx, _mem, args) => {
            const tmu = getTmu(context, args[0] | 0);
            if (!tmu) return 0;
            tmu.baseAddress = args[1] >>> 0;
            return 0;
        },

        "_grTexCombineFunction@8": (_ctx, _mem, args) => {
            const tmu = getTmu(context, args[0] | 0);
            if (!tmu) return 0;
            tmu.combineFunction = args[1] | 0;
            return 0;
        },

        // gu* convenience alias for the simple per-TMU combine function.
        "_guTexCombineFunction@8": (_ctx, _mem, args) => {
            const tmu = getTmu(context, args[0] | 0);
            if (!tmu) return 0;
            tmu.combineFunction = args[1] | 0;
            return 0;
        },

        // grTexCombine: full multi-TMU combine (rgb/alpha function+factor+invert).
        // Multi-TMU compositing is not yet applied (single texture sampled), so we
        // record the rgb function as the active TMU combine; the rest is stored for
        // when dual-TMU support lands. Exported so multitexture games still bind.
        "_grTexCombine@28": (_ctx, _mem, args) => {
            const tmu = getTmu(context, args[0] | 0);
            if (!tmu) return 0;
            tmu.combineFunction = args[1] | 0; // rgb_function
            return 0;
        },

        "_grTexDetailControl@16": (_ctx, _mem, args) => {
            // grTexDetailControl(tmu, int lod_bias, FxU8 detail_scale, float detail_max)
            const tmu = getTmu(context, args[0] | 0);
            if (!tmu) return 0;
            tmu.detailBias = args[1] | 0;
            tmu.detailScale = args[2] & 0xff;
            tmu.detailMax = dwordToFloat(args[3] >>> 0);
            return 0;
        },
    };
}

/** The bytes of a texture's largest level as they are in texture memory now. Diagnostic only (glideTextureBytes). */
export function textureMemoryOf(context: GlideContext, texture: GlideTextureRecord): Uint8Array | null {
    const memory = context.tmus[texture.tmu]?.memory;
    return memory ? memory.slice(texture.startAddress,
        texture.startAddress + estimateTextureSizeBytes(texture.width, texture.height, texture.format)) : null;
}

/** The same level as a draw would see it with the present tables. Diagnostic only (glideDumpTexture). */
export function decodeTextureRecordToRgba(context: GlideContext, texture: GlideTextureRecord): Uint8Array | null {
    const tmu = context.tmus[texture.tmu];
    return tmu ? decodeLevel(tmu, texture.startAddress, texture.width, texture.height, texture.format) : null;
}
