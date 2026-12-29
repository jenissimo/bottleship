/**
 * HBINK ABI table — pinned against real binkw32.dll builds.
 *
 * The offsets below were read out of shipped DLLs (BinkNextFrame's frame-wrap
 * compare, BinkGetSummary's field copies, BinkGetRects' rect/count accesses):
 *   Bink 0.5a — HoMM3            Frames@0x08 FrameNum@0x0C rects@0x30 num@0xB0
 *   Bink 0.8i — TLJ              Frames@0x10 FrameNum@0x14 rects@0x3C num@0xBC
 *   Bink 1.0f — Diablo II        Frames@0x08 FrameNum@0x0C rects@0x34 num@0xB4
 *   Bink 1.5a — Morrowind        as 1.0f, and so are 1.6g (Painkiller) and 1.8i (Assassin's Creed)
 *   Bink 1.9i — Batman: AA       rects@0x38 num@0xB8 FrameBuffers@0xBC and 0x398
 *   Bink 1.99r — Half-Life 2     num@0x3C rects@0x40 FrameBuffers@0xD0 and 0x4E4
 * A game reads these at the offsets its own bink.h declared, so one fixed layout
 * cannot serve all of them: on 0.8x a "video finished" test (FrameNum==Frames-1)
 * reads FrameRate vs LastFrameNum and never fires — the playback loop spins forever.
 */

import { describe, expect, test } from "bun:test";
import {
    BINK_LAYOUT_V05,
    BINK_LAYOUT_V08,
    BINK_LAYOUT_V1,
    BINK_LAYOUT_V18,
    BINK_LAYOUT_V19,
    BINK_LAYOUT_V199,
    BINK_LAYOUT_DEFAULT,
    binkLayoutFor,
    selectBinkLayout,
} from "../../src/worker/modules/bink-struct";

describe("HBINK layouts match the shipped DLLs", () => {
    test("0.5x (HoMM3)", () => {
        expect(BINK_LAYOUT_V05).toMatchObject({
            width: 0x00, height: 0x04, frames: 0x08, frameNum: 0x0c,
            lastFrameNum: null, frameRate: 0x10, frameRateDiv: 0x14,
            frameRects: 0x30, numRects: 0xb0,
        });
    });

    test("0.8x (The Longest Journey) — Width/Height duplicated at 0x08/0x0C", () => {
        expect(BINK_LAYOUT_V08).toMatchObject({
            width: 0x00, height: 0x04, widthAlt: 0x08, heightAlt: 0x0c,
            frames: 0x10, frameNum: 0x14, lastFrameNum: 0x18,
            frameRate: 0x1c, frameRateDiv: 0x20,
            frameRects: 0x3c, numRects: 0xbc,
        });
    });

    test("1.x (Diablo II, Morrowind)", () => {
        expect(BINK_LAYOUT_V1).toMatchObject({
            width: 0x00, height: 0x04, frames: 0x08, frameNum: 0x0c,
            lastFrameNum: 0x10, frameRate: 0x14, frameRateDiv: 0x18,
            frameRects: 0x34, numRects: 0xb4, numTracks: 0xf0, frameBuffers: null, ownFrameBuffers: null,
        });
    });

    test("1.8 (Assassin's Creed) — the same, and it has frame buffers", () => {
        expect(BINK_LAYOUT_V18).toEqual({ ...BINK_LAYOUT_V1, id: "1.8", numTracks: 0xd0, frameBuffers: 0xb8, ownFrameBuffers: 0x384 });
    });

    test("1.9 (Batman: Arkham Asylum) — FrameChangePercent pushes the rects by 4", () => {
        expect(BINK_LAYOUT_V19).toMatchObject({
            frames: 0x08, frameNum: 0x0c, lastFrameNum: 0x10, frameRate: 0x14, openFlags: 0x20, sndSize: 0x30,
            frameChangePercent: 0x34, frameRects: 0x38, numRects: 0xb8, numTracks: 0xe0, frameBuffers: 0xbc, ownFrameBuffers: 0x398,
        });
    });

    test("1.99 (Half-Life 2) — the count stands before the rects", () => {
        expect(BINK_LAYOUT_V199).toMatchObject({
            frames: 0x08, frameNum: 0x0c, lastFrameNum: 0x10, frameRate: 0x14, openFlags: 0x20,
            frameChangePercent: 0x34, numRects: 0x3c, frameRects: 0x40, numTracks: 0x38, frameBuffers: 0xd0, ownFrameBuffers: 0x4e4,
        });
    });

    test("FrameRects is 8 BINKRECTs of 16 bytes wherever the count follows it", () => {
        for (const l of [BINK_LAYOUT_V05, BINK_LAYOUT_V08, BINK_LAYOUT_V1, BINK_LAYOUT_V19]) {
            expect(l.numRects - l.frameRects).toBe(8 * 16);
        }
    });
});

describe("selectBinkLayout keys off the DLL's FileVersion", () => {
    test("real FileVersion strings", () => {
        expect(selectBinkLayout("0.5a")?.id).toBe("0.5x");
        expect(selectBinkLayout("0.8i")?.id).toBe("0.8x");
        expect(selectBinkLayout("1.0f")?.id).toBe("1.x");
        expect(selectBinkLayout("1.5a")?.id).toBe("1.x");
        expect(selectBinkLayout("1.6g")?.id).toBe("1.x");
        expect(selectBinkLayout("1.8i")?.id).toBe("1.8");
        expect(selectBinkLayout("1.9x")?.id).toBe("1.9");
        expect(selectBinkLayout("1.99r")?.id).toBe("1.99");
    });

    // RAD-era resource scripts write FileVersion as "0, 8, 0, 0". A dotted-only pattern
    // drops that onto the 1.x default — the exact 8-byte Frames/FrameNum misplacement
    // this table exists to prevent, and it fails with one log line.
    test("comma-separated resource-script versions resolve, not fall through", () => {
        expect(selectBinkLayout("0, 8, 0, 0")?.id).toBe("0.8x");
        expect(selectBinkLayout("0,5,0,0")?.id).toBe("0.5x");
        expect(selectBinkLayout("1, 9, 0, 0")?.id).toBe("1.9");
    });

    // An unresolvable version must not look like a resolution: the caller has to know it
    // is guessing, so this returns null rather than the default.
    test("unreadable version resolves to nothing", () => {
        expect(selectBinkLayout(null)).toBeNull();
        expect(selectBinkLayout("")).toBeNull();
        expect(selectBinkLayout("Bink")).toBeNull();
        expect(BINK_LAYOUT_DEFAULT).toBe(BINK_LAYOUT_V1);
    });

    test("binkLayoutFor takes the major/minor pair from any source (VS_FIXEDFILEINFO)", () => {
        expect(binkLayoutFor(0, 5).id).toBe("0.5x");
        expect(binkLayoutFor(0, 8).id).toBe("0.8x");
        expect(binkLayoutFor(1, 0).id).toBe("1.x");
        expect(binkLayoutFor(2, 7).id).toBe("1.x");
    });
});
