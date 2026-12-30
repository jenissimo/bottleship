/** Levels that the renderer makes out of the base level: glGenerateMipmap, and the texture parameter GL_GENERATE_MIPMAP. */

import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { GL_INVALID_ENUM, GL_INVALID_OPERATION } from "./constants";
import {
    boundTextureStorageId, CI_MIPMAPS_BASE, CI_MIPMAPS_END_SIDE, CI_MIPMAPS_FIRST_SIDE, CI_MIPMAPS_ID, CI_MIPMAPS_LAST, CI_MIPMAPS_REPEATED, CI_MIPMAPS_SIDES, CI_TYPE, CMD_I32,
    GLDrawCommandType, type GLCommandStream, type OpenGLContext,
} from "./context";
import { fail } from "./objects";
import { sidesOf, TextureTarget, textureTargetOf, type GLTextureObject } from "./texture-object";

/** Makes the levels behind the base level, up to `lastLevel`, for the sides from `firstSide` to the one before `endSide`. */
function generateLevels(commands: GLCommandStream, texture: GLTextureObject, firstSide: number, endSide: number, lastLevel: number): void {
    const { textureChanges: changes } = commands, { id, baseLevel, images, target } = texture, sides = sidesOf(target), first = baseLevel * sides, base = images[first + firstSide];
    const last = base ? Math.min(lastLevel, baseLevel + Math.floor(Math.log2(Math.max(base.width, base.height, base.depth)))) : 0;
    if (!base || last <= baseLevel) return;
    changes.unpackBlocks(texture);
    for (let level = baseLevel + 1; level <= last; level++) {
        const width = Math.max(1, base.width >> level - baseLevel), height = Math.max(1, base.height >> level - baseLevel), depth = Math.max(1, base.depth >> level - baseLevel);
        for (let side = firstSide; side < endSide; side++) {
            const index = level * sides + side, image = images[index], { internalFormat, layout } = images[first + side]!;
            if (image?.width === width && image.height === height && image.depth === depth && image.internalFormat === internalFormat) changes.leaveToRenderer(texture, index);
            else changes.setImage(texture, index, { width, height, depth, internalFormat, layout, data: null });
        }
    }
    const before = changes.newestUse(id) * CMD_I32, i = commands.alloc(GLDrawCommandType.MIPMAPS) * CMD_I32, I = commands.i32;
    I[i + CI_MIPMAPS_ID] = id;
    I[i + CI_MIPMAPS_SIDES] = sides;
    I[i + CI_MIPMAPS_FIRST_SIDE] = firstSide;
    I[i + CI_MIPMAPS_END_SIDE] = endSide;
    I[i + CI_MIPMAPS_BASE] = baseLevel;
    I[i + CI_MIPMAPS_LAST] = last;
    I[i + CI_MIPMAPS_REPEATED] = 0;
    // A program can bring many rectangles one after the other: only the levels of the last one are ever read.
    if (before < 0 || I[before + CI_TYPE] !== GLDrawCommandType.MIPMAPS) return;
    for (let k = CI_MIPMAPS_ID; k <= CI_MIPMAPS_LAST; k++) if (I[before + k] !== I[i + k]) return;
    I[before + CI_MIPMAPS_REPEATED] = 1;
}

/** After a call that brought texels for an image. */
export function imageChanged({ commands }: OpenGLContext, texture: GLTextureObject, index: number): void {
    const { baseLevel, generateMipmap, target } = texture, sides = sidesOf(target), side = index - baseLevel * sides;
    // GL_TEXTURE_MAX_LEVEL holds for glGenerateMipmap only.
    if (generateMipmap && side >= 0 && side < sides) generateLevels(commands, texture, side, side + 1, Infinity);
}

/** Whether all sides have the same square image at the base level. */
function isCubeComplete({ baseLevel, images }: GLTextureObject): boolean {
    const sides = sidesOf(TextureTarget.CUBE), first = images[baseLevel * sides];
    if (!first || first.width !== first.height) return false;
    for (let side = 1; side < sides; side++) {
        const image = images[baseLevel * sides + side];
        if (image?.width !== first.width || image.height !== first.height || image.internalFormat !== first.internalFormat) return false;
    }
    return true;
}

export function createGenerateMipmapExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    return {
        glGenerateMipmap: (_c, _m, args) => {
            const target = textureTargetOf(args[0] >>> 0);
            if (target === null) return fail(ctx, GL_INVALID_ENUM);
            const texture = ctx.textures.get(boundTextureStorageId(ctx.textureUnits[ctx.activeTextureUnit], target));
            if (target === TextureTarget.CUBE && !(texture && isCubeComplete(texture))) return fail(ctx, GL_INVALID_OPERATION);
            if (texture) generateLevels(ctx.commands, texture, 0, sidesOf(target), texture.maxLevel);
            return 0;
        },
    };
}
