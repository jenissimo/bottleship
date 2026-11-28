/**
 * A Glide read lock reads the frame at the guest's logical size whatever the internal
 * render scale: the mirror (render resolution) is resolved down, not cropped.
 */
import { describe, expect, test } from "bun:test";
import { resolveMirrorToLogical } from "../../src/worker/modules/glide2x/lfb";
import { GlidePresenter } from "../../src/worker/modules/glide2x/presenter";
import type { GlideContext } from "../../src/worker/modules/glide2x/context";
import type { GlideFrameInput } from "../../src/worker/backends/webgpu/glide/glide-types";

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

describe("Glide backbuffer reads", () => {
    function fixture(submitted: boolean) {
        const calls: string[] = [];
        const pixels = { rgba: halves(4, 2), width: 4, height: 2 };
        const stream = { commandCount: 1, reset() { calls.push("reset"); this.commandCount = 0; } };
        const context = {
            winOpen: true, width: 4, height: 2, runtime: {}, lfbSurfaces: new Map(),
            stream, lfbWriteMark: 0,
            executor: {
                executeFrame(input: GlideFrameInput, present: boolean) {
                    expect(input.stream).toBe(stream as unknown as GlideFrameInput["stream"]);
                    expect(present).toBe(false);
                    calls.push("submit");
                    return submitted;
                },
                async readBackFramebuffer() { calls.push("read"); return pixels; },
            },
        } as unknown as GlideContext;
        return { calls, pixels, stream, presenter: new GlidePresenter(context) };
    }

    test("flushes once before the GPU read and keeps subsequent empty reads off the swap chain", async () => {
        const {calls, pixels, presenter} = fixture(true);
        expect(await presenter.readBackBuffer()).toBe(pixels);
        expect(await presenter.readBackBuffer()).toBe(pixels);
        expect(calls).toEqual(["submit", "reset", "read", "read"]);
    });

    test("keeps queued commands and avoids a stale read if the renderer could not submit", async () => {
        const {calls, stream, presenter} = fixture(false);
        expect(await presenter.readBackBuffer()).toBeNull();
        expect(calls).toEqual(["submit"]);
        expect(stream.commandCount).toBe(1);
    });
});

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
