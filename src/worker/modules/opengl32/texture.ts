import { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { Mem } from "../../core/memory/mem-accessor";
import { isValidAddress } from "../../core/memory/address-guard";
import {
    OpenGLContext, GLTextureObject, boundTextureStorageId,
    GLDrawCommandType, CMD_I32,
    CI_COPY_TEX_ID, CI_COPY_TEX_REPLACING, CI_COPY_TEX_FORMAT, CI_COPY_TEX_X, CI_COPY_TEX_Y,
    CI_COPY_TEX_W, CI_COPY_TEX_H, CI_COPY_TEX_DST_X, CI_COPY_TEX_DST_Y, CI_COPY_TEX_TEX_W, CI_COPY_TEX_TEX_H,
} from "./context";
import {
    GL_TEXTURE_1D, GL_TEXTURE_2D, GL_TEXTURE_3D, GL_RGBA, GL_RGBA4, GL_RGB5_A1, GL_RGBA8,
    GL_PROXY_TEXTURE_2D, GL_IMPL_MAX_TEXTURE_SIZE,
    GL_TEXTURE_WRAP_S, GL_TEXTURE_WRAP_T, GL_TEXTURE_MAG_FILTER, GL_TEXTURE_MIN_FILTER,
    GL_INVALID_ENUM, GL_INVALID_VALUE, GL_INVALID_OPERATION,
    GL_BGR, GL_BGRA, GL_RED, GL_GREEN, GL_BLUE, GL_UNSIGNED_BYTE,
    GL_REPEAT, GL_NEAREST,
    GL_RGB, GL_R3_G3_B2, GL_RGB4, GL_RGB5, GL_RGB8, GL_RGB10, GL_RGB12, GL_RGB16,
    GL_LUMINANCE, GL_LUMINANCE4, GL_LUMINANCE8, GL_LUMINANCE12, GL_LUMINANCE16,
    GL_ALPHA, GL_ALPHA4, GL_ALPHA8, GL_ALPHA12, GL_ALPHA16,
    GL_LUMINANCE_ALPHA, GL_LUMINANCE4_ALPHA4, GL_LUMINANCE6_ALPHA2, GL_LUMINANCE8_ALPHA8,
    GL_LUMINANCE12_ALPHA4, GL_LUMINANCE12_ALPHA12, GL_LUMINANCE16_ALPHA16,
    GL_INTENSITY, GL_INTENSITY4, GL_INTENSITY8, GL_INTENSITY12, GL_INTENSITY16,
    GL_COMPRESSED_RGB_S3TC_DXT1_EXT, GL_COMPRESSED_RGBA_S3TC_DXT1_EXT,
    GL_COMPRESSED_RGBA_S3TC_DXT3_EXT, GL_COMPRESSED_RGBA_S3TC_DXT5_EXT,
} from "./constants";
import { capabilitiesOf } from "./capabilities";
import { GL_MAX_TEXTURE_MAX_ANISOTROPY, GL_TEXTURE_MAX_ANISOTROPY } from "./extensions";
import { fail } from "./objects";
import { Logger, LogCategory } from "../../core/logger";
import {
    decodeOpenGLCompressedTextureToRgba8,
    decodeOpenGLPixelsToRgba8,
    isOpenGLCompressedTextureFormat,
} from "../../backends/webgpu/shared/texture-formats";

/** @transient(float bit-conversion scratch, written before every read) */
const _f32ab = new ArrayBuffer(4);
/** @transient(view over the float bit-conversion scratch) */
const _f32dv = new DataView(_f32ab);
function bitsToF32(bits: number): number {
    _f32dv.setUint32(0, bits >>> 0, true);
    return _f32dv.getFloat32(0, true);
}

export function convertPixelsToRGBA8(
    mem: Uint8Array,
    srcPtr: number, width: number, height: number,
    format: number, type: number, unpackAlignment: number,
    unpackRowLength: number, unpackSkipPixels: number, unpackSkipRows: number
): Uint8Array {
    return decodeOpenGLPixelsToRgba8(
        mem,
        srcPtr,
        width,
        height,
        format,
        type,
        unpackAlignment,
        unpackRowLength,
        unpackSkipPixels,
        unpackSkipRows,
    );
}

/**
 * Base internal format a sized/legacy internal format resolves to (GL 1.x table 3.15).
 * The values are also the texel-format code the GL fragment shader receives; RGBA is 0 so
 * an unwritten uniform means "every component present".
 */
export const BaseFormat = {
    RGBA: 0, RGB: 1, ALPHA: 2, LUMINANCE: 3, LUMINANCE_ALPHA: 4, INTENSITY: 5,
} as const;
export type BaseFormat = (typeof BaseFormat)[keyof typeof BaseFormat];

/**
 * The internal format — not the client format — decides which components the texture
 * STORES; every component it does not store is substituted at sample time (GL 1.x
 * §3.8.7 table 3.21): missing RGB reads 0, missing A reads 1, and LUMINANCE/INTENSITY
 * replicate their single stored value.
 *
 * GL 1.0 also allows a bare component COUNT (1/2/3/4) in place of an enum.
 */
export function baseInternalFormat(internalFormat: number): BaseFormat {
    switch (internalFormat >>> 0) {
        case 1: case GL_LUMINANCE: case GL_LUMINANCE4: case GL_LUMINANCE8:
        case GL_LUMINANCE12: case GL_LUMINANCE16:
            return BaseFormat.LUMINANCE;
        case 2: case GL_LUMINANCE_ALPHA: case GL_LUMINANCE4_ALPHA4:
        case GL_LUMINANCE6_ALPHA2: case GL_LUMINANCE8_ALPHA8:
        case GL_LUMINANCE12_ALPHA4: case GL_LUMINANCE12_ALPHA12: case GL_LUMINANCE16_ALPHA16:
            return BaseFormat.LUMINANCE_ALPHA;
        case GL_ALPHA: case GL_ALPHA4: case GL_ALPHA8: case GL_ALPHA12: case GL_ALPHA16:
            return BaseFormat.ALPHA;
        case GL_INTENSITY: case GL_INTENSITY4: case GL_INTENSITY8:
        case GL_INTENSITY12: case GL_INTENSITY16:
            return BaseFormat.INTENSITY;
        case 3: case GL_RGB: case GL_R3_G3_B2: case GL_RGB4: case GL_RGB5:
        case GL_RGB8: case GL_RGB10: case GL_RGB12: case GL_RGB16: case GL_COMPRESSED_RGB_S3TC_DXT1_EXT:
            return BaseFormat.RGB;
        default:
            return BaseFormat.RGBA;
    }
}

function isCopyTexImageInternalFormat(format: number): boolean {
    return [
        1, 2, 3, 4,
        GL_ALPHA, GL_ALPHA4, GL_ALPHA8, GL_ALPHA12, GL_ALPHA16,
        GL_LUMINANCE, GL_LUMINANCE4, GL_LUMINANCE8, GL_LUMINANCE12, GL_LUMINANCE16,
        GL_LUMINANCE_ALPHA, GL_LUMINANCE4_ALPHA4, GL_LUMINANCE6_ALPHA2, GL_LUMINANCE8_ALPHA8,
        GL_LUMINANCE12_ALPHA4, GL_LUMINANCE12_ALPHA12, GL_LUMINANCE16_ALPHA16,
        GL_INTENSITY, GL_INTENSITY4, GL_INTENSITY8, GL_INTENSITY12, GL_INTENSITY16,
        GL_RGB, GL_R3_G3_B2, GL_RGB4, GL_RGB5, GL_RGB8, GL_RGB10, GL_RGB12, GL_RGB16,
        GL_RGBA, 0x8055, GL_RGBA4, GL_RGB5_A1, GL_RGBA8, 0x8059, 0x805A, 0x805B,
    ].includes(format);
}

export function resolveTexImage2DInternalFormat(requestedFormat: number): number {
    switch (requestedFormat) {
        case GL_COMPRESSED_RGB_S3TC_DXT1_EXT: return GL_RGB;
        case GL_COMPRESSED_RGBA_S3TC_DXT1_EXT:
        case GL_COMPRESSED_RGBA_S3TC_DXT3_EXT:
        case GL_COMPRESSED_RGBA_S3TC_DXT5_EXT: return GL_RGBA;
        default: return requestedFormat;
    }
}

/**
 * Does this internal format keep an alpha component?
 *
 * Uploading GL_RGBA client pixels into a GL_RGB texture discards their alpha and
 * sampling then yields A = 1.0. Engines rely on this to hand the driver a padded
 * 4-byte-per-texel buffer whose 4th byte is meaningless: id Tech 3's RE_StretchRaw
 * uploads every cinematic frame as `internalFormat = 3` (GL_RGB) with
 * `format = GL_RGBA` and A = 0. Keeping that alpha renders the whole video invisible.
 */
export function internalFormatHasAlpha(internalFormat: number): boolean {
    const base = baseInternalFormat(internalFormat);
    return base !== BaseFormat.LUMINANCE && base !== BaseFormat.RGB;
}

/**
 * Reduce decoded RGBA texels in place to the component set the internal format stores,
 * substituting what GL substitutes for the rest. We sample the stored texture directly,
 * so the substitution has to happen at upload or the client's spare components leak
 * through (a GL_ALPHA mask uploaded from a GL_RGBA image would render in full colour).
 */
export function applyInternalFormatComponents(data: Uint8Array, internalFormat: number): void {
    switch (baseInternalFormat(internalFormat)) {
        case BaseFormat.RGBA:
            return;
        case BaseFormat.RGB:
            for (let i = 3; i < data.length; i += 4) data[i] = 255;
            return;
        case BaseFormat.ALPHA:
            for (let i = 0; i + 3 < data.length; i += 4) data[i] = data[i + 1] = data[i + 2] = 0;
            return;
        case BaseFormat.LUMINANCE:
            for (let i = 0; i + 3 < data.length; i += 4) {
                data[i + 1] = data[i + 2] = data[i];
                data[i + 3] = 255;
            }
            return;
        case BaseFormat.LUMINANCE_ALPHA:
            for (let i = 0; i + 3 < data.length; i += 4) data[i + 1] = data[i + 2] = data[i];
            return;
        case BaseFormat.INTENSITY:
            // One stored value feeds all four components; the client's red is it.
            for (let i = 0; i + 3 < data.length; i += 4) {
                data[i + 1] = data[i + 2] = data[i + 3] = data[i];
            }
            return;
    }
}

export function createTextureExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    const exports: Record<string, ThunkImplementation> = {};
    /** @transient(diagnostic counter that limits log output) */
    let texUploadDiagCount = 0;

    function ensureTexture(id: number): GLTextureObject {
        let tex = ctx.textures.get(id);
        if (!tex) {
            tex = {
                id, width: 0, height: 0, internalFormat: GL_RGBA,
                data: null, wrapS: GL_REPEAT, wrapT: GL_REPEAT,
                minFilter: GL_NEAREST, magFilter: GL_NEAREST, maxAnisotropy: 1,
                dirty: false, gpuVersion: 0,
            };
            ctx.textures.set(id, tex);
        }
        return tex;
    }

    function replaceStorage(tex: GLTextureObject, fromFramebuffer = false): void {
        const copied = ctx.executor?.gpuCopies?.delete(tex);
        if (ctx.commands?.count && (copied || (fromFramebuffer && tex.data) || ctx.commands.redefinitions.some(r => r.previous.id === tex.id))) {
            ctx.commands.redefinitions.push({ at: ctx.commands.count, previous: { ...tex } });
        }
    }

    function isSupportedTextureTarget(target: number): boolean {
        return target === GL_TEXTURE_1D || target === GL_TEXTURE_2D || target === GL_TEXTURE_3D;
    }

    function uploadCompressedTexture(
        target: number,
        level: number,
        internalFormat: number,
        width: number,
        height: number,
        depth: number,
        border: number,
        imageSize: number,
        data: number,
    ): number {
        if (!isSupportedTextureTarget(target) || level !== 0) return 0;
        const texHeight = target === GL_TEXTURE_1D ? 1 : height;
        const texDepth = target === GL_TEXTURE_3D ? Math.max(1, depth | 0) : 1;
        if (border !== 0 || width <= 0 || texHeight <= 0 || texDepth <= 0) {
            ctx.error = GL_INVALID_VALUE;
            return 0;
        }
        if (!isOpenGLCompressedTextureFormat(internalFormat)) {
            ctx.error = GL_INVALID_ENUM;
            return 0;
        }

        const texId = boundTextureStorageId(ctx.textureUnits[ctx.activeTextureUnit]);
        const tex = ensureTexture(texId);
        replaceStorage(tex);
        tex.width = width;
        tex.height = texHeight;
        tex.internalFormat = internalFormat;

        if (data !== 0 && imageSize > 0) {
            const mem = ctx.process.getCurrentMemory();
            const end = Math.min(mem.length, data + imageSize);
            const compressed = mem.subarray(data, end);
            tex.data = decodeOpenGLCompressedTextureToRgba8(compressed, 0, width, texHeight, internalFormat);
        } else {
            tex.data = new Uint8Array(width * texHeight * 4);
        }

        tex.dirty = true;
        tex.gpuVersion++;
        ctx.frameSnapshot.texUploads++;
        return 0;
    }

    function uploadCompressedTextureSubImage(
        target: number,
        level: number,
        xoffset: number,
        yoffset: number,
        zoffset: number,
        width: number,
        height: number,
        depth: number,
        format: number,
        imageSize: number,
        data: number,
    ): number {
        if (!isSupportedTextureTarget(target) || level !== 0) return 0;
        const subHeight = target === GL_TEXTURE_1D ? 1 : height;
        const subDepth = target === GL_TEXTURE_3D ? Math.max(1, depth | 0) : 1;
        if (zoffset !== 0 && target === GL_TEXTURE_3D) return 0;
        if (width <= 0 || subHeight <= 0 || subDepth <= 0) return 0;
        if (!isOpenGLCompressedTextureFormat(format)) {
            ctx.error = GL_INVALID_ENUM;
            return 0;
        }

        const texId = boundTextureStorageId(ctx.textureUnits[ctx.activeTextureUnit]);
        if (data === 0 || imageSize <= 0) return 0;
        const tex = ctx.textures.get(texId);
        if (!tex || !tex.data) return 0;

        const mem = ctx.process.getCurrentMemory();
        const end = Math.min(mem.length, data + imageSize);
        const compressed = mem.subarray(data, end);
        const sub = decodeOpenGLCompressedTextureToRgba8(compressed, 0, width, subHeight, format);

        for (let y = 0; y < subHeight; y++) {
            const dstY = yoffset + y;
            if (dstY < 0 || dstY >= tex.height) continue;
            for (let x = 0; x < width; x++) {
                const dstX = xoffset + x;
                if (dstX < 0 || dstX >= tex.width) continue;
                const si = (y * width + x) * 4;
                const di = (dstY * tex.width + dstX) * 4;
                tex.data[di] = sub[si];
                tex.data[di + 1] = sub[si + 1];
                tex.data[di + 2] = sub[si + 2];
                tex.data[di + 3] = sub[si + 3];
            }
        }

        tex.dirty = true;
        tex.gpuVersion++;
        ctx.frameSnapshot.texUploads++;
        return 0;
    }

    exports['glGenTextures'] = (_c, _m, args): number => {
        const n = args[0] | 0;
        const ptr = args[1] >>> 0;
        for (let j = 0; j < n; j++) {
            const id = ctx.nextTextureId++;
            Mem.writeUint32(ptr + j * 4, id);
            ensureTexture(id);
        }
        return 0;
    };

    exports['glDeleteTextures'] = (_c, _m, args): number => {
        const n = args[0] | 0;
        const ptr = args[1] >>> 0;
        for (let j = 0; j < n; j++) {
            const id = Mem.readUint32(ptr + j * 4)! >>> 0;
            if (id === 0) continue; // the default object is not deletable
            ctx.textures.delete(id);
            for (const unit of ctx.textureUnits) {
                if (unit.boundTexture === id) unit.boundTexture = 0;
            }
        }
        return 0;
    };

    exports['glBindTexture'] = (_c, _m, args): number => {
        const target = args[0] >>> 0;
        const texture = args[1] >>> 0;
        if (!isSupportedTextureTarget(target)) return 0;
        const unit = ctx.textureUnits[ctx.activeTextureUnit];
        unit.boundTexture = texture;
        ensureTexture(boundTextureStorageId(unit));
        return 0;
    };

    exports['glTexImage2D'] = (_c, _m, args): number => {
        const target = args[0] >>> 0;
        const level = args[1] | 0;
        const internalformat = resolveTexImage2DInternalFormat(args[2] | 0);
        const width = args[3] | 0;
        const height = args[4] | 0;
        const _border = args[5] | 0;
        const format = args[6] >>> 0;
        const type = args[7] >>> 0;
        const pixels = args[8] >>> 0;

        // GL_PROXY_TEXTURE_2D allocates nothing: it asks "would this image fit, in this
        // format?" and the answer is READ BACK with glGetTexLevelParameter. Ignoring the
        // call left that answer as whatever was in the caller's variable, so the same
        // probe could pass or fail run to run.
        if (target === GL_PROXY_TEXTURE_2D) {
            const fits = level >= 0
                && width > 0 && height > 0
                && width <= GL_IMPL_MAX_TEXTURE_SIZE && height <= GL_IMPL_MAX_TEXTURE_SIZE;
            ctx.proxyTextureWidth = fits ? width : 0;
            ctx.proxyTextureHeight = fits ? height : 0;
            ctx.proxyTextureInternalFormat = fits ? internalformat : 0;
            return 0;
        }

        if (target !== GL_TEXTURE_2D || level !== 0) return 0;

        const texId = boundTextureStorageId(ctx.textureUnits[ctx.activeTextureUnit]);
        const tex = ensureTexture(texId);

        replaceStorage(tex);
        tex.width = width;
        tex.height = height;
        tex.internalFormat = internalformat;

        if (pixels !== 0 && width > 0 && height > 0) {
            const mem = ctx.process.getCurrentMemory();
            tex.data = convertPixelsToRGBA8(
                mem, pixels, width, height, format, type,
                ctx.unpackAlignment, ctx.unpackRowLength, ctx.unpackSkipPixels, ctx.unpackSkipRows
            );
            applyInternalFormatComponents(tex.data, internalformat);
            ctx.frameSnapshot.texUploads++;
            if (texUploadDiagCount < 8) {
                const cX = Math.max(0, (width >> 1) - 1);
                const cY = Math.max(0, (height >> 1) - 1);
                const p0 = 0;
                const pc = (cY * width + cX) * 4;
                Logger.log(
                    LogCategory.SYSTEM,
                    `glTexImage2D tex=${texId} ${width}x${height} fmt=0x${format.toString(16)} type=0x${type.toString(16)} ` +
                    `ptr=0x${pixels.toString(16)} unpack(al=${ctx.unpackAlignment},row=${ctx.unpackRowLength},sx=${ctx.unpackSkipPixels},sy=${ctx.unpackSkipRows}) ` +
                    `rgba0=[${tex.data[p0]},${tex.data[p0 + 1]},${tex.data[p0 + 2]},${tex.data[p0 + 3]}] ` +
                    `center=[${tex.data[pc]},${tex.data[pc + 1]},${tex.data[pc + 2]},${tex.data[pc + 3]}]`
                );
                texUploadDiagCount++;
            }
        } else {
            tex.data = new Uint8Array(width * height * 4);
            applyInternalFormatComponents(tex.data, internalformat);
        }
        tex.dirty = true;
        tex.gpuVersion++;
        return 0;
    };

    exports['glTexSubImage2D'] = (_c, _m, args): number => {
        const target = args[0] >>> 0;
        const level = args[1] | 0;
        const xoffset = args[2] | 0;
        const yoffset = args[3] | 0;
        const width = args[4] | 0;
        const height = args[5] | 0;
        const format = args[6] >>> 0;
        const type = args[7] >>> 0;
        const pixels = args[8] >>> 0;

        if (target !== GL_TEXTURE_2D || level !== 0) return 0;
        const texId = boundTextureStorageId(ctx.textureUnits[ctx.activeTextureUnit]);
        const tex = ctx.textures.get(texId);
        if (!tex || !tex.data || pixels === 0) return 0;

        const mem = ctx.process.getCurrentMemory();
        const sub = convertPixelsToRGBA8(
            mem, pixels, width, height, format, type,
            ctx.unpackAlignment, ctx.unpackRowLength, ctx.unpackSkipPixels, ctx.unpackSkipRows
        );
        applyInternalFormatComponents(sub, tex.internalFormat);

        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                const si = (y * width + x) * 4;
                const di = ((yoffset + y) * tex.width + (xoffset + x)) * 4;
                tex.data[di] = sub[si];
                tex.data[di + 1] = sub[si + 1];
                tex.data[di + 2] = sub[si + 2];
                tex.data[di + 3] = sub[si + 3];
            }
        }
        tex.dirty = true;
        tex.gpuVersion++;
        if (texUploadDiagCount < 8) {
            const cX = Math.max(0, (width >> 1) - 1);
            const cY = Math.max(0, (height >> 1) - 1);
            const p0 = 0;
            const pc = (cY * width + cX) * 4;
            // Log raw bytes at ptr for format diagnosis: is the source BGRA or RGBA?
            const rawBytes = `raw=[${mem[pixels]},${mem[pixels+1]},${mem[pixels+2]},${mem[pixels+3]}]`;
            Logger.log(
                LogCategory.SYSTEM,
                `glTexSubImage2D tex=${texId} off=(${xoffset},${yoffset}) ${width}x${height} fmt=0x${format.toString(16)} type=0x${type.toString(16)} ` +
                `ptr=0x${pixels.toString(16)} ${rawBytes} unpack(al=${ctx.unpackAlignment},row=${ctx.unpackRowLength},sx=${ctx.unpackSkipPixels},sy=${ctx.unpackSkipRows}) ` +
                `rgba0=[${sub[p0]},${sub[p0 + 1]},${sub[p0 + 2]},${sub[p0 + 3]}] center=[${sub[pc]},${sub[pc + 1]},${sub[pc + 2]},${sub[pc + 3]}]`
            );
            texUploadDiagCount++;
        }
        return 0;
    };

    /** Read the stored image, not the framebuffer or a guest upload pointer. Engines
     * use this to preserve an atlas before replacing a small region in it.
     * GL 2.1 GetTexImage uses PACK state and performs no pixel transfer operations:
     * https://registry.khronos.org/OpenGL-Refpages/gl2.1/xhtml/glGetTexImage.xml
     */
    exports['glGetTexImage'] = (_c, _m, args): number => {
        const target = args[0] >>> 0, level = args[1] | 0;
        const format = args[2] >>> 0, type = args[3] >>> 0, dst = args[4] >>> 0;
        if (ctx.immediateMode) { ctx.error = GL_INVALID_OPERATION; return 0; }
        const components = format === GL_RGB || format === GL_BGR ? 3
            : format === GL_RGBA || format === GL_BGRA ? 4
            : format === GL_LUMINANCE_ALPHA ? 2
            : format === GL_RED || format === GL_GREEN || format === GL_BLUE
                || format === GL_ALPHA || format === GL_LUMINANCE ? 1 : 0;
        if (target !== GL_TEXTURE_2D || components === 0 || type !== GL_UNSIGNED_BYTE) {
            ctx.error = GL_INVALID_ENUM;
            return 0;
        }
        if (level < 0 || level > Math.floor(Math.log2(GL_IMPL_MAX_TEXTURE_SIZE))) {
            ctx.error = GL_INVALID_VALUE;
            return 0;
        }
        // Only level zero is currently defined by the texture upload path. Undefined
        // levels have width/height zero, so a read leaves the destination untouched.
        const tex = ctx.textures.get(boundTextureStorageId(ctx.textureUnits[ctx.activeTextureUnit]));
        if (level !== 0 || !tex?.data || tex.width <= 0 || tex.height <= 0) return 0;
        const rowLength = ctx.packRowLength || tex.width;
        const skipPixels = ctx.packSkipPixels || 0, skipRows = ctx.packSkipRows || 0;
        const alignment = ctx.packAlignment || 4;
        const stride = Math.ceil(rowLength * components / alignment) * alignment;
        const start = skipRows * stride + skipPixels * components;
        const extent = start + (tex.height - 1) * stride + tex.width * components;
        const mem = ctx.process.getCurrentMemory();
        if (!dst || !Number.isSafeInteger(extent) || extent < 0 || dst + extent > mem.length
            || !isValidAddress(mem, dst, extent, "rw")) {
            ctx.error = GL_INVALID_OPERATION;
            return 0;
        }
        // One validated per-turn view; row padding and skipped bytes are not written.
        const base = baseInternalFormat(tex.internalFormat);
        const rgba = tex.data;
        const swapRb = format === GL_BGR || format === GL_BGRA;
        for (let y = 0; y < tex.height; y++) {
            const source = y * tex.width * 4, output = dst + start + y * stride;
            if (format === GL_RGBA && base === BaseFormat.RGBA) {
                mem.set(rgba.subarray(source, source + tex.width * 4), output);
                continue;
            }
            for (let x = 0; x < tex.width; x++) {
                const s = source + x * 4, d = output + x * components;
                const r = base === BaseFormat.ALPHA ? rgba[s + 3] : rgba[s];
                const single = base === BaseFormat.ALPHA || base === BaseFormat.LUMINANCE || base === BaseFormat.INTENSITY;
                const g = single || base === BaseFormat.LUMINANCE_ALPHA ? 0 : rgba[s + 1];
                const b = single || base === BaseFormat.LUMINANCE_ALPHA ? 0 : rgba[s + 2];
                const a = single || base === BaseFormat.RGB ? 255 : rgba[s + 3];
                if (components >= 3) {
                    mem[d] = swapRb ? b : r; mem[d + 1] = g; mem[d + 2] = swapRb ? r : b;
                    if (components === 4) mem[d + 3] = a;
                } else if (format === GL_LUMINANCE || format === GL_LUMINANCE_ALPHA) {
                    mem[d] = Math.min(255, r + g + b);
                    if (components === 2) mem[d + 1] = a;
                } else {
                    mem[d] = format === GL_GREEN ? g : format === GL_BLUE ? b : format === GL_ALPHA ? a : r;
                }
            }
        }
        return 0;
    };

    /** Every parameter we have is one value, whichever call brings it; null for memory that cannot be read. */
    function setTextureParameter(target: number, pname: number, value: number | null): 0 {
        if (!isSupportedTextureTarget(target) || value === null) return 0;
        const tex = ensureTexture(boundTextureStorageId(ctx.textureUnits[ctx.activeTextureUnit]));
        switch (pname) {
            case GL_TEXTURE_WRAP_S: tex.wrapS = value | 0; break;
            case GL_TEXTURE_WRAP_T: tex.wrapT = value | 0; break;
            case GL_TEXTURE_MAG_FILTER: tex.magFilter = value | 0; break;
            case GL_TEXTURE_MIN_FILTER: tex.minFilter = value | 0; break;
            case GL_TEXTURE_MAX_ANISOTROPY:
                if (!(GL_MAX_TEXTURE_MAX_ANISOTROPY in capabilitiesOf(ctx.offer).limits)) break;
                if (!(value >= 1)) return fail(ctx, GL_INVALID_VALUE);
                tex.maxAnisotropy = value;
                break;
        }
        return 0;
    }

    exports['glTexParameteri'] = (_c, _m, args): number => setTextureParameter(args[0] >>> 0, args[1] >>> 0, args[2] | 0);
    exports['glTexParameterf'] = (_c, _m, args): number => setTextureParameter(args[0] >>> 0, args[1] >>> 0, bitsToF32(args[2]));
    exports['glTexParameteriv'] = (_c, _m, args): number =>
        setTextureParameter(args[0] >>> 0, args[1] >>> 0, Mem.readInt32(args[2] >>> 0));
    exports['glTexParameterfv'] = (_c, _m, args): number =>
        setTextureParameter(args[0] >>> 0, args[1] >>> 0, Mem.readFloat32(args[2] >>> 0));

    exports['glTexImage1D'] = (): number => 0;
    exports['glTexSubImage1D'] = (): number => 0;
    exports['glCopyTexImage1D'] = (): number => 0;
    exports['glCopyTexSubImage1D'] = (): number => 0;

    function copyFramebuffer(
        target: number,
        level: number,
        x: number,
        y: number,
        width: number,
        height: number,
        copyTo: { format: number; border: number } | { x: number; y: number },
    ): number | Promise<number> {
        if (ctx.immediateMode) {
            ctx.error = GL_INVALID_OPERATION;
            return 0;
        }
        if (target !== GL_TEXTURE_2D) {
            ctx.error = GL_INVALID_ENUM;
            return 0;
        }
        if (level !== 0 || width < 0 || height < 0 ||
            width > GL_IMPL_MAX_TEXTURE_SIZE || height > GL_IMPL_MAX_TEXTURE_SIZE ||
            ("border" in copyTo && copyTo.border !== 0)) {
            ctx.error = GL_INVALID_VALUE;
            return 0;
        }
        const replacing = "format" in copyTo;
        if (replacing && !isCopyTexImageInternalFormat(copyTo.format)) {
            ctx.error = GL_INVALID_ENUM;
            return 0;
        }
        const id = boundTextureStorageId(ctx.textureUnits[ctx.activeTextureUnit]);
        const texture = replacing ? ensureTexture(id) : ctx.textures.get(id);
        if (!texture || (!replacing && !texture.data && !(texture.width > 0 && texture.height > 0))) {
            ctx.error = GL_INVALID_OPERATION;
            return 0;
        }
        if (!replacing && (copyTo.x < 0 || copyTo.y < 0 ||
            copyTo.x + width > texture.width || copyTo.y + height > texture.height)) {
            ctx.error = GL_INVALID_VALUE;
            return 0;
        }
        const internalFormat = replacing ? copyTo.format : texture.internalFormat;
        const executor = ctx.executor;
        const define = (rgba: Uint8Array, dx: number, dy: number, cw: number, ch: number): void => {
            const data = new Uint8Array(width * height * 4);
            for (let row = 0; row < ch; row++) {
                data.set(rgba.subarray(row * cw * 4, (row + 1) * cw * 4), ((row + dy) * width + dx) * 4);
            }
            applyInternalFormatComponents(data, internalFormat);
            texture.width = width;
            texture.height = height;
            texture.internalFormat = internalFormat;
            texture.data = data;
            texture.dirty = true;
            texture.gpuVersion++;
        };
        if (replacing && (width === 0 || height === 0)) {
            replaceStorage(texture);
            texture.width = width;
            texture.height = height;
            texture.internalFormat = internalFormat;
            texture.data = new Uint8Array(0);
            texture.dirty = true;
            texture.gpuVersion++;
            return 0;
        }
        if (width === 0 || height === 0) return 0;
        if (executor?.gpuCopies && ctx.commands) {
            if (replacing) {
                if (texture.data || texture.width !== width || texture.height !== height) replaceStorage(texture, true);
                texture.width = width;
                texture.height = height;
                texture.internalFormat = internalFormat;
                texture.data = null;
                texture.dirty = false;
                texture.gpuVersion++;
            }
            executor.gpuCopies.add(texture);
            const cmdIdx = ctx.commands.alloc(GLDrawCommandType.COPY_TEX_IMAGE);
            const i = cmdIdx * CMD_I32;
            const I = ctx.commands.i32;
            I[i + CI_COPY_TEX_ID] = id;
            I[i + CI_COPY_TEX_REPLACING] = replacing ? 1 : 0;
            I[i + CI_COPY_TEX_FORMAT] = internalFormat;
            I[i + CI_COPY_TEX_X] = x;
            I[i + CI_COPY_TEX_Y] = y;
            I[i + CI_COPY_TEX_W] = width;
            I[i + CI_COPY_TEX_H] = height;
            I[i + CI_COPY_TEX_DST_X] = replacing ? 0 : copyTo.x;
            I[i + CI_COPY_TEX_DST_Y] = replacing ? 0 : copyTo.y;
            I[i + CI_COPY_TEX_TEX_W] = texture.width;
            I[i + CI_COPY_TEX_TEX_H] = texture.height;
            return 0;
        }

        if (!executor) {
            if (replacing) define(new Uint8Array(0), 0, 0, 0, 0);
            return 0;
        }

        ctx.presenter?.flushForReadback();
        const [drawableWidth, drawableHeight] = executor.getDrawableSize() as [number, number];
        const left = Math.max(x, 0);
        const bottom = Math.max(y, 0);
        const clippedWidth = Math.min(x + width, drawableWidth) - left;
        const clippedHeight = Math.min(y + height, drawableHeight) - bottom;
        const read: Promise<Uint8Array | null> = clippedWidth > 0 && clippedHeight > 0
            ? executor.readPixels(left, bottom, clippedWidth, clippedHeight)
            : Promise.resolve(null);
        return read.then((rgba: Uint8Array | null) => {
            const dx = left - x;
            const dy = bottom - y;
            if (replacing) {
                if (rgba) define(rgba, dx, dy, clippedWidth, clippedHeight);
                else define(new Uint8Array(0), 0, 0, 0, 0);
                return 0;
            }
            if (!rgba) return 0;
            applyInternalFormatComponents(rgba, internalFormat);
            const data = texture.data!;
            for (let row = 0; row < clippedHeight; row++) {
                const start = row * clippedWidth * 4;
                const destination = ((row + dy + copyTo.y) * texture.width + dx + copyTo.x) * 4;
                data.set(rgba.subarray(start, start + clippedWidth * 4), destination);
            }
            texture.dirty = true;
            texture.gpuVersion++;
            return 0;
        });
    }

    exports['glCopyTexImage2D'] = (_c, _m, args) => copyFramebuffer(
        args[0] >>> 0, args[1] | 0, args[3] | 0, args[4] | 0, args[5] | 0, args[6] | 0,
        { format: args[2] >>> 0, border: args[7] | 0 },
    );
    exports['glCopyTexSubImage2D'] = (_c, _m, args) => copyFramebuffer(
        args[0] >>> 0, args[1] | 0, args[4] | 0, args[5] | 0, args[6] | 0, args[7] | 0,
        { x: args[2] | 0, y: args[3] | 0 },
    );

    // GL 1.2
    exports['glTexImage3D'] = (): number => 0;
    exports['glTexSubImage3D'] = (): number => 0;
    exports['glCopyTexSubImage3D'] = (): number => 0;

    // GL 1.3 compressed
    exports['glCompressedTexImage3D'] = (_c, _m, args): number => uploadCompressedTexture(
        args[0] >>> 0,
        args[1] | 0,
        args[2] >>> 0,
        args[3] | 0,
        args[4] | 0,
        args[5] | 0,
        args[6] | 0,
        args[7] | 0,
        args[8] >>> 0,
    );
    exports['glCompressedTexImage2D'] = (_c, _m, args): number => uploadCompressedTexture(
        args[0] >>> 0,
        args[1] | 0,
        args[2] >>> 0,
        args[3] | 0,
        args[4] | 0,
        1,
        args[5] | 0,
        args[6] | 0,
        args[7] >>> 0,
    );
    exports['glCompressedTexImage1D'] = (_c, _m, args): number => uploadCompressedTexture(
        args[0] >>> 0,
        args[1] | 0,
        args[2] >>> 0,
        args[3] | 0,
        1,
        1,
        args[4] | 0,
        args[5] | 0,
        args[6] >>> 0,
    );
    exports['glCompressedTexSubImage3D'] = (_c, _m, args): number => uploadCompressedTextureSubImage(
        args[0] >>> 0,
        args[1] | 0,
        args[2] | 0,
        args[3] | 0,
        args[4] | 0,
        args[5] | 0,
        args[6] | 0,
        args[7] | 0,
        args[8] >>> 0,
        args[9] | 0,
        args[10] >>> 0,
    );
    exports['glCompressedTexSubImage2D'] = (_c, _m, args): number => uploadCompressedTextureSubImage(
        args[0] >>> 0,
        args[1] | 0,
        args[2] | 0,
        args[3] | 0,
        0,
        args[4] | 0,
        args[5] | 0,
        1,
        args[6] >>> 0,
        args[7] | 0,
        args[8] >>> 0,
    );
    exports['glCompressedTexSubImage1D'] = (_c, _m, args): number => uploadCompressedTextureSubImage(
        args[0] >>> 0,
        args[1] | 0,
        args[2] | 0,
        0,
        0,
        args[3] | 0,
        1,
        1,
        args[4] >>> 0,
        args[5] | 0,
        args[6] >>> 0,
    );
    exports['glGetCompressedTexImage'] = (): number => 0;

    exports['glPrioritizeTextures'] = (): number => 0;

    for (const name of ["glGetTexImage", "glTexSubImage2D", "glCompressedTexSubImage2D"]) {
        const access = exports[name];
        exports[name] = (cpu, memory, args) => {
            const id = boundTextureStorageId(ctx.textureUnits[ctx.activeTextureUnit]);
            const tex = ctx.textures.get(id);
            if (args[0] !== GL_TEXTURE_2D || args[1] !== 0 || !tex || !ctx.executor?.gpuCopies?.has(tex) || !ctx.executor?.readTexture) {
                return access(cpu, memory, args);
            }
            ctx.presenter?.flushForReadback();
            const version = tex.gpuVersion;
            return ctx.executor.readTexture(id).then((data: Uint8Array | null) => {
                if (!data || data.length !== tex.width * tex.height * 4 || ctx.textures.get(id) !== tex ||
                    tex.gpuVersion !== version || boundTextureStorageId(ctx.textureUnits[ctx.activeTextureUnit]) !== id) {
                    ctx.error = GL_INVALID_OPERATION;
                    return 0;
                }
                tex.data = data;
                ctx.executor?.gpuCopies?.delete(tex);
                return access(cpu, ctx.process.getCurrentMemory(), args);
            });
        };
    }

    return exports;
}
