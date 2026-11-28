/**
 * A Glide read lock reads the frame at the guest's logical size whatever the internal
 * render scale: the mirror (render resolution) is resolved down, not cropped.
 */
import { describe, expect, test } from "bun:test";
import { resolveMirrorToLogical } from "../../src/worker/modules/glide2x/lfb";

/** A `w x h` RGBA frame whose left half is red and right half blue. */
function halves(w: number, h: number): Uint8Array {
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const d = (y * w + x) * 4;
            if (x < w / 2) rgba[d] = 255; else rgba[d + 2] = 255;
            rgba[d + 3] = 255;
        }
    }
    return rgba;
}

describe("glide LFB mirror at internal scale", () => {
    test("scale 2: the logical frame keeps both halves, not the top-left quadrant", () => {
        const out = resolveMirrorToLogical(halves(8, 4), 8, 4, 4, 2);
        expect(out.width).toBe(4);
        expect(out.height).toBe(2);
        for (let y = 0; y < 2; y++) {
            for (let x = 0; x < 4; x++) {
                const d = (y * 4 + x) * 4;
                expect([out.rgba[d], out.rgba[d + 1], out.rgba[d + 2], out.rgba[d + 3]])
                    .toEqual(x < 2 ? [255, 0, 0, 255] : [0, 0, 255, 255]);
            }
        }
    });

    test("scale 2: each logical pixel averages its 2x2 footprint", () => {
        const src = new Uint8Array(2 * 2 * 4);
        [0, 100, 200, 60].forEach((v, i) => { src[i * 4] = v; src[i * 4 + 3] = 255; });
        const out = resolveMirrorToLogical(src, 2, 2, 1, 1);
        expect(out.rgba[0]).toBe(90);
        expect(out.rgba[3]).toBe(255);
    });

    test("scale 1 is the identity", () => {
        const src = halves(4, 2);
        expect(resolveMirrorToLogical(src, 4, 2, 4, 2).rgba).toBe(src);
    });
});
