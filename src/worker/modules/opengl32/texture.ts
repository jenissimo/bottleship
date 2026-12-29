import { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { Mem } from "../../core/memory/mem-accessor";
import { isValidAddress } from "../../core/memory/address-guard";
import {
    OpenGLContext, boundTextureStorageId,
    GLDrawCommandType, CMD_I32,
    CI_COPY_TEX_ID, CI_COPY_TEX_REPLACING, CI_COPY_TEX_FORMAT, CI_COPY_TEX_X, CI_COPY_TEX_Y,
    CI_COPY_TEX_W, CI_COPY_TEX_H, CI_COPY_TEX_DST_X, CI_COPY_TEX_DST_Y, CI_COPY_TEX_LEVEL,
} from "./context";
import {
    GL_TEXTURE_1D, GL_TEXTURE_2D, GL_TEXTURE_3D, GL_RGBA, GL_RGBA4, GL_RGB5_A1, GL_RGBA8,
    GL_PROXY_TEXTURE_2D,
    GL_TEXTURE_WRAP_S, GL_TEXTURE_WRAP_T, GL_TEXTURE_MAG_FILTER, GL_TEXTURE_MIN_FILTER,
    GL_TEXTURE_BASE_LEVEL, GL_TEXTURE_MAX_LEVEL, GL_TEXTURE_MIN_LOD, GL_TEXTURE_MAX_LOD,
    GL_INVALID_ENUM, GL_INVALID_VALUE, GL_INVALID_OPERATION,
    GL_BGR, GL_BGRA, GL_RED, GL_GREEN, GL_BLUE, GL_UNSIGNED_BYTE,
    GL_RGB, GL_R3_G3_B2, GL_RGB4, GL_RGB5, GL_RGB8, GL_RGB10, GL_RGB12, GL_RGB16,
    GL_LUMINANCE, GL_LUMINANCE4, GL_LUMINANCE8, GL_LUMINANCE12, GL_LUMINANCE16,
    GL_ALPHA, GL_ALPHA4, GL_ALPHA8, GL_ALPHA12, GL_ALPHA16,
    GL_LUMINANCE_ALPHA, GL_LUMINANCE4_ALPHA4, GL_LUMINANCE6_ALPHA2, GL_LUMINANCE8_ALPHA8,
    GL_LUMINANCE12_ALPHA4, GL_LUMINANCE12_ALPHA12, GL_LUMINANCE16_ALPHA16,
    GL_INTENSITY, GL_INTENSITY4, GL_INTENSITY8, GL_INTENSITY12, GL_INTENSITY16,
    GL_COMPRESSED_RGB_S3TC_DXT1_EXT, GL_COMPRESSED_RGBA_S3TC_DXT1_EXT,
    GL_COMPRESSED_RGBA_S3TC_DXT3_EXT, GL_COMPRESSED_RGBA_S3TC_DXT5_EXT,
} from "./constants";
import { bitsToF32 } from "./by-value";
import { capabilitiesOf, maxTextureSize } from "./capabilities";
import { GL_MAX_TEXTURE_MAX_ANISOTROPY, GL_TEXTURE_MAX_ANISOTROPY } from "./extensions";
import { fail } from "./objects";
import { createTexture, type GLTextureObject, type GLTextureParameters } from "./texture-object";
import { Logger, LogCategory } from "../../core/logger";
import {
    decodeOpenGLCompressedTextureToRgba8,
    decodeOpenGLPixelsToRgba8,
    isOpenGLCompressedTextureFormat,
} from "../../backends/webgpu/shared/texture-formats";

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

/** The object behind a storage id, made with the first use of the name. */
export function textureObject(ctx: OpenGLContext, id: number): GLTextureObject {
    let texture = ctx.textures.get(id);
    if (!texture) ctx.textures.set(id, texture = createTexture(id));
    return texture;
}

export function createTextureExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    const exports: Record<string, ThunkImplementation> = {};
    /** @transient(diagnostic counter that limits log output) */
    let texUploadDiagCount = 0;

    const boundId = (): number => boundTextureStorageId(ctx.textureUnits[ctx.activeTextureUnit]);

    const isLevel = (level: number): boolean => level >= 0 && 2 ** level <= maxTextureSize(ctx);
    const isTooLarge = (width: number, height: number): boolean => Math.max(width, height) > maxTextureSize(ctx);

    function levelExists(level: number): boolean {
        if (isLevel(level)) return true;
        fail(ctx, GL_INVALID_VALUE);
        return false;
    }

    /** The bound texture, if the rectangle has texels and all of them are inside the image of the level. */
    function textureAround(level: number, x: number, y: number, width: number, height: number): GLTextureObject | null {
        if (!levelExists(level)) return null;
        const texture = ctx.textures.get(boundId()), image = texture?.images[level];
        if (!image) fail(ctx, GL_INVALID_OPERATION);
        else if (width < 0 || height < 0 || x < 0 || y < 0 || x + width > image.width || y + height > image.height) fail(ctx, GL_INVALID_VALUE);
        else if (width && height) return texture!;
        return null;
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
        if (!isSupportedTextureTarget(target) || !levelExists(level)) return 0;
        const texHeight = target === GL_TEXTURE_1D ? 1 : height;
        const texDepth = target === GL_TEXTURE_3D ? Math.max(1, depth | 0) : 1;
        if (border !== 0 || width <= 0 || texHeight <= 0 || texDepth <= 0 || isTooLarge(width, texHeight)) {
            ctx.error = GL_INVALID_VALUE;
            return 0;
        }
        if (!isOpenGLCompressedTextureFormat(internalFormat)) {
            ctx.error = GL_INVALID_ENUM;
            return 0;
        }

        let rgba: Uint8Array;
        if (data !== 0 && imageSize > 0) {
            const mem = ctx.process.getCurrentMemory();
            const end = Math.min(mem.length, data + imageSize);
            const compressed = mem.subarray(data, end);
            rgba = decodeOpenGLCompressedTextureToRgba8(compressed, 0, width, texHeight, internalFormat);
        } else {
            rgba = new Uint8Array(width * texHeight * 4);
        }
        ctx.commands.textureChanges.setImage(textureObject(ctx, boundId()), level, { width, height: texHeight, internalFormat, data: rgba });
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
        if (!isSupportedTextureTarget(target)) return 0;
        const subHeight = target === GL_TEXTURE_1D ? 1 : height;
        const subDepth = target === GL_TEXTURE_3D ? Math.max(1, depth | 0) : 1;
        if (zoffset !== 0 && target === GL_TEXTURE_3D) return 0;
        if (subDepth <= 0) return 0;
        if (!isOpenGLCompressedTextureFormat(format)) {
            ctx.error = GL_INVALID_ENUM;
            return 0;
        }

        if (data === 0 || imageSize <= 0) return 0;
        const texture = textureAround(level, xoffset, yoffset, width, subHeight);
        if (!texture) return 0;

        const mem = ctx.process.getCurrentMemory();
        const end = Math.min(mem.length, data + imageSize);
        const compressed = mem.subarray(data, end);
        ctx.commands.textureChanges.patch(texture, level, xoffset, yoffset, width, subHeight,
            decodeOpenGLCompressedTextureToRgba8(compressed, 0, width, subHeight, format));
        ctx.frameSnapshot.texUploads++;
        return 0;
    }

    exports['glGenTextures'] = (_c, _m, args): number => {
        const n = args[0] | 0;
        const ptr = args[1] >>> 0;
        for (let j = 0; j < n; j++) {
            const id = ctx.nextTextureId++;
            Mem.writeUint32(ptr + j * 4, id);
            textureObject(ctx, id);
        }
        return 0;
    };

    exports['glDeleteTextures'] = (_c, _m, args): number => {
        const n = args[0] | 0;
        const ptr = args[1] >>> 0;
        for (let j = 0; j < n; j++) {
            const id = Mem.readUint32(ptr + j * 4)! >>> 0;
            if (id === 0) continue; // the default object is not deletable
            const tex = ctx.textures.get(id);
            if (tex) ctx.commands.textureChanges.remove(tex);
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
        textureObject(ctx, boundTextureStorageId(unit));
        return 0;
    };

    exports['glTexImage2D'] = (_c, _m, args): number => {
        const target = args[0] >>> 0;
        const level = args[1] | 0;
        const internalformat = resolveTexImage2DInternalFormat(args[2] | 0);
        const border = args[5] | 0;
        const width = (args[3] | 0) - border * 2;
        const height = (args[4] | 0) - border * 2;
        const format = args[6] >>> 0;
        const type = args[7] >>> 0;
        const pixels = args[8] >>> 0;

        // GL_PROXY_TEXTURE_2D allocates nothing: it asks "would this image fit, in this
        // format?" and the answer is READ BACK with glGetTexLevelParameter. Ignoring the
        // call left that answer as whatever was in the caller's variable, so the same
        // probe could pass or fail run to run.
        if (target === GL_PROXY_TEXTURE_2D) {
            const fits = level >= 0
                && width > 0 && height > 0 && !isTooLarge(width, height);
            ctx.proxyTextureWidth = fits ? width : 0;
            ctx.proxyTextureHeight = fits ? height : 0;
            ctx.proxyTextureInternalFormat = fits ? internalformat : 0;
            return 0;
        }

        if (target !== GL_TEXTURE_2D || !levelExists(level)) return 0;
        if (border < 0 || border > 1 || (args[3] | 0) < 0 || (args[4] | 0) < 0 || isTooLarge(width, height)) {
            return fail(ctx, GL_INVALID_VALUE);
        }
        const texId = boundId();
        const tex = textureObject(ctx, texId);
        if (width <= 0 || height <= 0) {
            ctx.commands.textureChanges.setImage(tex, level, null);
            return 0;
        }
        let rgba: Uint8Array;
        if (pixels !== 0) {
            const mem = ctx.process.getCurrentMemory();
            // The border is left out: no sampler here reads it.
            rgba = convertPixelsToRGBA8(
                mem, pixels, width, height, format, type, ctx.unpackAlignment,
                ctx.unpackRowLength || width + border * 2, ctx.unpackSkipPixels + border, ctx.unpackSkipRows + border
            );
            applyInternalFormatComponents(rgba, internalformat);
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
                    `rgba0=[${rgba[p0]},${rgba[p0 + 1]},${rgba[p0 + 2]},${rgba[p0 + 3]}] ` +
                    `center=[${rgba[pc]},${rgba[pc + 1]},${rgba[pc + 2]},${rgba[pc + 3]}]`
                );
                texUploadDiagCount++;
            }
        } else {
            rgba = new Uint8Array(width * height * 4);
            applyInternalFormatComponents(rgba, internalformat);
        }
        ctx.commands.textureChanges.setImage(tex, level, { width, height, internalFormat: internalformat, data: rgba });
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

        if (target !== GL_TEXTURE_2D) return 0;
        const texId = boundId();
        const tex = pixels === 0 ? null : textureAround(level, xoffset, yoffset, width, height);
        if (!tex) return 0;
        const mem = ctx.process.getCurrentMemory();
        const sub = convertPixelsToRGBA8(
            mem, pixels, width, height, format, type,
            ctx.unpackAlignment, ctx.unpackRowLength, ctx.unpackSkipPixels, ctx.unpackSkipRows
        );
        applyInternalFormatComponents(sub, tex.images[level]!.internalFormat);
        ctx.commands.textureChanges.patch(tex, level, xoffset, yoffset, width, height, sub);
        ctx.frameSnapshot.texUploads++;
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
    exports['glGetTexImage'] = (_c, _m, args): number | Promise<number> => {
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
        if (!levelExists(level)) return 0;
        // An undefined level has no texels, so the destination stays as it is.
        const id = boundId(), tex = ctx.textures.get(id), image = tex?.images[level];
        if (!tex || !image) return 0;
        const { width, height, version, internalFormat } = image;
        if (!image.data) {
            if (!ctx.executor?.readTexture) return fail(ctx, GL_INVALID_OPERATION);
            ctx.presenter?.flushForReadback();
            return ctx.executor.readTexture(id, level).then((data: Uint8Array | null) => {
                if (data?.length !== width * height * 4 || ctx.textures.get(boundId()) !== tex || tex.images[level] !== image || image.version !== version) {
                    return fail(ctx, GL_INVALID_OPERATION);
                }
                image.data = data;
                return pack(data);
            });
        }
        return pack(image.data);

        function pack(rgba: Uint8Array): number {
            const rowLength = ctx.packRowLength || width;
            const skipPixels = ctx.packSkipPixels || 0, skipRows = ctx.packSkipRows || 0;
            const alignment = ctx.packAlignment || 4;
            const stride = Math.ceil(rowLength * components / alignment) * alignment;
            const start = skipRows * stride + skipPixels * components;
            const extent = start + (height - 1) * stride + width * components;
            const mem = ctx.process.getCurrentMemory();
            if (!dst || !Number.isSafeInteger(extent) || extent < 0 || dst + extent > mem.length
                || !isValidAddress(mem, dst, extent, "rw")) {
                ctx.error = GL_INVALID_OPERATION;
                return 0;
            }
            // One validated per-turn view; row padding and skipped bytes are not written.
            const base = baseInternalFormat(internalFormat);
            const swapRb = format === GL_BGR || format === GL_BGRA;
            for (let y = 0; y < height; y++) {
                const source = y * width * 4, output = dst + start + y * stride;
                if (format === GL_RGBA && base === BaseFormat.RGBA) {
                    mem.set(rgba.subarray(source, source + width * 4), output);
                    continue;
                }
                for (let x = 0; x < width; x++) {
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
        }
    };

    /** Every parameter we have is one value, whichever call brings it; null for memory that cannot be read. */
    function setTextureParameter(target: number, pname: number, value: number | null): 0 {
        if (!isSupportedTextureTarget(target) || value === null) return 0;
        const texture = textureObject(ctx, boundId());
        const set = (key: keyof GLTextureParameters, value: number): void => {
            if (texture[key] !== value) ctx.commands.textureChanges.define(texture, () => { texture[key] = value; });
        };
        const setLevel = (key: "baseLevel" | "maxLevel", value: number): void => {
            if (value < 0) fail(ctx, GL_INVALID_VALUE);
            else set(key, value);
        };
        switch (pname) {
            case GL_TEXTURE_WRAP_S: set("wrapS", value | 0); break;
            case GL_TEXTURE_WRAP_T: set("wrapT", value | 0); break;
            case GL_TEXTURE_MAG_FILTER: set("magFilter", value | 0); break;
            case GL_TEXTURE_MIN_FILTER: set("minFilter", value | 0); break;
            case GL_TEXTURE_BASE_LEVEL: setLevel("baseLevel", value | 0); break;
            case GL_TEXTURE_MAX_LEVEL: setLevel("maxLevel", value | 0); break;
            case GL_TEXTURE_MIN_LOD: set("minLod", value); break;
            case GL_TEXTURE_MAX_LOD: set("maxLod", value); break;
            case GL_TEXTURE_MAX_ANISOTROPY:
                if (!(GL_MAX_TEXTURE_MAX_ANISOTROPY in capabilitiesOf(ctx.offer).limits)) break;
                if (!(value >= 1)) return fail(ctx, GL_INVALID_VALUE);
                set("maxAnisotropy", value);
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
    ): number {
        if (ctx.immediateMode) {
            ctx.error = GL_INVALID_OPERATION;
            return 0;
        }
        if (target !== GL_TEXTURE_2D) {
            ctx.error = GL_INVALID_ENUM;
            return 0;
        }
        if (!isLevel(level) || width < 0 || height < 0 || isTooLarge(width, height) ||
            ("border" in copyTo && copyTo.border !== 0)) {
            ctx.error = GL_INVALID_VALUE;
            return 0;
        }
        const replacing = "format" in copyTo;
        if (replacing && !isCopyTexImageInternalFormat(copyTo.format)) {
            ctx.error = GL_INVALID_ENUM;
            return 0;
        }
        const id = boundId(), changes = ctx.commands.textureChanges;
        if (replacing) {
            const texture = textureObject(ctx, id), image = texture.images[level], internalFormat = copyTo.format;
            if (width === 0 || height === 0) {
                changes.setImage(texture, level, null);
                return 0;
            }
            if (!ctx.executor) {
                const data = new Uint8Array(width * height * 4);
                applyInternalFormatComponents(data, internalFormat);
                changes.setImage(texture, level, { width, height, internalFormat, data });
                return 0;
            }
            // The copy has its own place in the command stream and can go into the same storage.
            if (image?.width === width && image.height === height && image.internalFormat === internalFormat) changes.leaveToRenderer(texture, level);
            else changes.setImage(texture, level, { width, height, internalFormat, data: null });
        } else {
            const texture = textureAround(level, copyTo.x, copyTo.y, width, height);
            if (!texture || !ctx.executor) return 0;
            changes.leaveToRenderer(texture, level);
        }
        const i = ctx.commands.alloc(GLDrawCommandType.COPY_TEX_IMAGE) * CMD_I32, I = ctx.commands.i32;
        I[i + CI_COPY_TEX_ID] = id;
        I[i + CI_COPY_TEX_LEVEL] = level;
        I[i + CI_COPY_TEX_REPLACING] = replacing ? 1 : 0;
        I[i + CI_COPY_TEX_FORMAT] = ctx.textures.get(id)!.images[level]!.internalFormat;
        I[i + CI_COPY_TEX_X] = x;
        I[i + CI_COPY_TEX_Y] = y;
        I[i + CI_COPY_TEX_W] = width;
        I[i + CI_COPY_TEX_H] = height;
        I[i + CI_COPY_TEX_DST_X] = replacing ? 0 : copyTo.x;
        I[i + CI_COPY_TEX_DST_Y] = replacing ? 0 : copyTo.y;
        return 0;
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

    return exports;
}
