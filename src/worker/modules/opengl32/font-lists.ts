/** wglUseFontBitmaps: the glyphs of the font of a device context as display lists with one glBitmap each. */

import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { System } from "../../core/system";
import { decodeAnsiCharCode, fontCodePage } from "../gdi32/font-charset";
import type { GlyphOutlineResult } from "../gdi32/gdi-text";
import { dcFontScale } from "../gdi32/painting-dc-state";
import { f32ToBits } from "./by-value";
import { GL_INVALID_OPERATION, GL_INVALID_VALUE } from "./constants";
import type { GLListCommand, OpenGLContext } from "./context";
import { reserveListName } from "./lists";
import { fail } from "./objects";

const GGO_BITMAP = 1;

/** The bits of a glyph as a list keeps them: rows from the bottom up without gaps. GDI begins at the top and fills up each row to four bytes. */
function packedGlyph({ bitmap, blackBoxX, blackBoxY }: GlyphOutlineResult): Uint8Array | null {
    if (!bitmap?.length) return null;
    const pitch = Math.ceil(blackBoxX / 32) * 4, packed = Math.ceil(blackBoxX / 8), bits = new Uint8Array(packed * blackBoxY);
    for (let y = 0; y < blackBoxY; y++) {
        const from = (blackBoxY - 1 - y) * pitch;
        bits.set(bitmap.subarray(from, from + packed), y * packed);
    }
    return bits;
}

/** The place of the origin counts from the lower left pixel of the glyph. A glyph without pixels only moves the raster position. */
function glyphCommand(glyph: GlyphOutlineResult | null): GLListCommand {
    const data = glyph && packedGlyph(glyph);
    if (!data) return { fn: "glBitmap", args: [0, 0, 0, 0, f32ToBits(glyph?.cellIncX ?? 0), 0, 0] };
    const { blackBoxX, blackBoxY, originX, originY, cellIncX } = glyph;
    return {
        fn: "glBitmap", args: [blackBoxX, blackBoxY, f32ToBits(-originX), f32ToBits(blackBoxY - originY), f32ToBits(cellIncX), 0, 0],
        data, pointers: [6, 0], packed: true,
    };
}

export function createFontListExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    const makeLists = (wide: boolean): ThunkImplementation => (_c, _m, args) => {
        const hdc = args[0] >>> 0, first = args[1] >>> 0, count = args[2] >>> 0, listBase = args[3] >>> 0, gdi = System.getInstance().gdiContext;
        if (!count || !gdi.hdcStates.has(hdc)) return 0;
        if (ctx.immediateMode || ctx.compilingList !== null) {
            fail(ctx, GL_INVALID_OPERATION);
            return 1;
        }
        const codePage = fontCodePage(gdi.getSelectedFontCharset(hdc) ?? 0), scale = dcFontScale(hdc);
        for (let i = 0; i < count; i++) {
            const list = (listBase + i) >>> 0, code = (first + i) >>> 0;
            if (!list) {
                fail(ctx, GL_INVALID_VALUE);
                continue;
            }
            reserveListName(ctx, list);
            const char = wide ? String.fromCharCode(code & 0xFFFF) : decodeAnsiCharCode(code, codePage);
            const command = glyphCommand(char === null ? null : gdi.getGlyphOutline(hdc, char, GGO_BITMAP, scale));
            ctx.displayLists.set(list, { commands: [command], prebaked: [{ kind: "cmd", ...command }] });
        }
        return 1;
    };
    return { wglUseFontBitmapsA: makeLists(false), wglUseFontBitmapsW: makeLists(true) };
}
