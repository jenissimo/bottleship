import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { videoEngine } from "../../src/video/video-engine";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import {
    BFB, BINKFRAMEBUFFERS_SIZE, BinkPlane, bgraToBinkPlanes, binkFrameBuffersNeed, binkOwnFrameBuffersBytes, binkPlaneGeometry,
    planeOffset, writeBinkOwnFrameBuffers,
} from "../../src/worker/modules/bink-frame-buffers";
import {
    BINK_GET_KEY_CLOSEST, BINK_GET_KEY_NEXT, BINK_GET_KEY_NOT_EQUAL, BINK_GET_KEY_PREVIOUS, BINK_OPEN_ALPHA,
    BRT, BinkRealtimeRing, binkOpenFlags, findBinkKeyFrame, parseBinkHeader, readBinkFrameIndex, readBinkTracks,
} from "../../src/worker/modules/bink-header";
import { BINK_LAYOUT_V19 } from "../../src/worker/modules/bink-struct";
import { BinkW32 } from "../../src/worker/modules/binkw32";

const BINK = 0x100, SET = 0x1000, OUT = 0x1800, PLANES = 0x4000;
const spies: { mockRestore(): void }[] = [];
afterEach(() => { for (const s of spies.splice(0)) s.mockRestore(); });

/** A 10x6 clip with a decoder that paints every pixel of frame n in the colour picture(n). */
function clip(options: { frames?: number; openFlags?: number; picture?: (n: number) => [number, number, number, number] } = {}) {
    const mem = new Uint8Array(0x10000);
    const view = new DataView(mem.buffer);
    const module = new BinkW32();
    module.initialize({ memory: { alloc: () => BINK, free: () => {} } } as never);
    const session = {
        guestPtr: BINK, engineHandle: 1, width: 10, height: 6, frameCount: options.frames ?? 30, fps: 29.97,
        lastFrameMs: 0, paused: false, eof: false, audioCtrl: null, audioBaselineMs: -1, frameDecodeCount: 0,
        videoOn: true, destPtr: 0, explicitDdrawSurface: null, explicitGlideSurfacePtr: 0, hasBufferApiHint: false,
        frameRate: 2997, frameRateDiv: 100, openFlags: options.openFlags ?? 0,
        frameBuffers: 0, frameBuffersFault: false, frameIndex: null as Uint32Array | null, ioSuspended: 0,
        realtime: new BinkRealtimeRing(33, 30),
    };
    Object.assign(module, {
        getMemory: () => mem, layout: BINK_LAYOUT_V19, sessions: new Map([[BINK, session]]), buildFrameViews: () => ({}),
    });
    let n = 0;
    const picture = options.picture ?? ((i) => [i * 16, i * 16, i * 16, 255]);
    const bgra = new Uint8Array(10 * 6 * 4);
    spies.push(
        spyOn(Mem, "writeUint32").mockReturnValue(false),
        spyOn(videoEngine, "doFrame").mockImplementation(() => {
            n++;
            for (let i = 0; i < bgra.length; i += 4) bgra.set(picture(n), i);
            return true;
        }),
        spyOn(videoEngine, "getFrameBgra").mockImplementation(() => bgra),
    );
    const call = (name: string, ...args: number[]) => module.exports[name]({} as never, mem, args) as number;
    return { mem, module, session, call, u32: (a: number) => view.getUint32(a, true), put: (a: number, v: number) => view.setUint32(a, v, true) };
}

/** Allocates what the info struct asks for, as a title does, each pitch wider than its plane. */
function allocatePlanes(c: ReturnType<typeof clip>, set = SET): void {
    let at = PLANES;
    for (let s = 0; s < c.u32(set + BFB.TotalFrames); s++) {
        for (const p of [BinkPlane.Y, BinkPlane.cR, BinkPlane.cB, BinkPlane.A]) {
            const o = set + planeOffset(s, p);
            if (!c.u32(o)) continue;
            c.put(o + 4, at);
            c.put(o + 8, 32);
            at += 32 * 16;
        }
    }
}

const luma = (v: number) => ((220 * v + 128) >> 8) + 16;

describe("Bink frame buffers", () => {
    test("the info call asks for planes and never points at any", () => {
        const c = clip();
        c.mem.fill(0xcd, OUT, OUT + BINKFRAMEBUFFERS_SIZE);
        c.call("_BinkGetFrameBuffersInfo@8", BINK, OUT);
        expect([BFB.TotalFrames, BFB.YABufferWidth, BFB.YABufferHeight, BFB.cRcBBufferWidth, BFB.cRcBBufferHeight, BFB.FrameNum]
            .map((o) => c.u32(OUT + o))).toEqual([2, 16, 8, 8, 8, 0]);
        for (const set of [0, 1]) {
            expect([BinkPlane.Y, BinkPlane.cR, BinkPlane.cB, BinkPlane.A].map((p) => {
                const o = OUT + planeOffset(set, p);
                return [c.u32(o), c.u32(o + 4), c.u32(o + 8)];
            })).toEqual([[1, 0, 0], [1, 0, 0], [1, 0, 0], [0, 0, 0]]);
        }
    });

    test("an alpha plane is asked for when it is decoded, and a one-frame clip has one set", () => {
        const alpha = clip({ openFlags: BINK_OPEN_ALPHA });
        alpha.call("_BinkGetFrameBuffersInfo@8", BINK, OUT);
        expect([0, 1].map((s) => alpha.u32(OUT + planeOffset(s, BinkPlane.A)))).toEqual([1, 1]);
        const still = clip({ frames: 1 });
        still.put(OUT + planeOffset(1, BinkPlane.Y), 0x1234);
        still.call("_BinkGetFrameBuffersInfo@8", BINK, OUT);
        expect([still.u32(OUT + BFB.TotalFrames), still.u32(OUT + planeOffset(1, BinkPlane.Y))]).toEqual([1, 0x1234]);
    });

    test("each decode fills the other set and turns FrameNum to it", () => {
        const c = clip();
        c.call("_BinkGetFrameBuffersInfo@8", BINK, SET);
        allocatePlanes(c);
        c.call("_BinkRegisterFrameBuffers@8", BINK, SET);
        expect(c.u32(BINK + BINK_LAYOUT_V19.frameBuffers!)).toBe(SET);
        const seen: number[][] = [];
        for (let i = 0; i < 3; i++) {
            c.call("_BinkDoFrame@4", BINK);
            seen.push([c.u32(SET + BFB.FrameNum), ...[0, 1].map((s) => c.mem[c.u32(SET + planeOffset(s, BinkPlane.Y) + 4)])]);
        }
        expect(seen).toEqual([[1, 0, luma(16)], [0, luma(32), luma(16)], [1, luma(32), luma(48)]]);
    });

    test("planes the title moved between decodes are followed", () => {
        const c = clip();
        c.call("_BinkGetFrameBuffersInfo@8", BINK, SET);
        allocatePlanes(c);
        c.call("_BinkRegisterFrameBuffers@8", BINK, SET);
        c.put(SET + planeOffset(1, BinkPlane.Y) + 4, 0x9000);
        c.call("_BinkDoFrame@4", BINK);
        expect(c.mem[0x9000]).toBe(luma(16));
    });

    test("a set without a Y buffer is not switched to", () => {
        const c = clip({ frames: 1 });
        c.call("_BinkGetFrameBuffersInfo@8", BINK, SET);
        allocatePlanes(c);
        c.call("_BinkRegisterFrameBuffers@8", BINK, SET);
        c.call("_BinkDoFrame@4", BINK);
        expect([c.u32(SET + BFB.FrameNum), c.mem[c.u32(SET + planeOffset(0, BinkPlane.Y) + 4)]]).toEqual([0, luma(16)]);
    });

    test("a plane that does not fit is refused whole, with FrameNum left alone", () => {
        const c = clip();
        c.call("_BinkGetFrameBuffersInfo@8", BINK, SET);
        allocatePlanes(c);
        const y = c.u32(SET + planeOffset(1, BinkPlane.Y) + 4);
        c.put(SET + planeOffset(1, BinkPlane.cB) + 4, c.mem.length - 8);
        c.call("_BinkRegisterFrameBuffers@8", BINK, SET);
        c.call("_BinkDoFrame@4", BINK);
        expect([c.u32(SET + BFB.FrameNum), c.mem[y], c.session.frameBuffersFault]).toEqual([0, 0, true]);
    });

    test("the planes are the app's to show, so the movie is not drawn over its frame", () => {
        const c = clip();
        const module = c.module as unknown as { hasAppManagedSink(s: unknown): boolean; getRoutingTargetHint(s: unknown): object };
        expect(module.hasAppManagedSink(c.session)).toBe(false);
        c.call("_BinkRegisterFrameBuffers@8", BINK, SET);
        expect(module.hasAppManagedSink(c.session)).toBe(true);
        expect(module.getRoutingTargetHint(c.session)).toMatchObject({ kind: "app_buffer", valid: true });
    });
});

test("BGRA becomes limited-range BT.601 planes whose block padding repeats the edge", () => {
    const g = binkPlaneGeometry(3, 3);
    expect(g).toEqual({ yWidth: 8, yHeight: 8, cWidth: 8, cHeight: 8 });
    const bgra = new Uint8Array(3 * 3 * 4);
    for (let i = 0; i < 9; i++) bgra.set(i % 3 === 2 ? [0, 0, 255, 40] : [255, 255, 255, 200], i * 4);
    const dst = new Uint8Array(4 * 16 * 8).fill(1);
    const at = (n: number) => ({ ptr: n * 16 * 8, pitch: 16 });
    bgraToBinkPlanes(bgra, 3, 3, dst, { y: at(0), cR: at(1), cB: at(2), a: at(3) }, g);
    const row = (n: number, y: number) => [...dst.subarray(n * 128 + y * 16, n * 128 + y * 16 + 9)];
    for (const y of [0, 2, 7]) {
        expect(row(0, y)).toEqual([235, 235, 82, 82, 82, 82, 82, 82, 1]);
        expect(row(1, y)).toEqual([128, 240, 240, 240, 240, 240, 240, 240, 1]);
        expect(row(2, y)).toEqual([128, 90, 90, 90, 90, 90, 90, 90, 1]);
        expect(row(3, y)).toEqual([200, 200, 40, 40, 40, 40, 40, 40, 1]);
    }
});

describe("Bink's own frame buffers", () => {
    const u32 = (mem: Uint8Array, at: number) => new DataView(mem.buffer).getUint32(at, true);

    test("are one block: the struct, then the planes of both sets, all black", () => {
        // 20x12 needs a luma plane of 24x16 and chroma planes of 16x8.
        const need = binkFrameBuffersNeed(20, 12, 12, false), at = 0x40, bytes = binkOwnFrameBuffersBytes(need);
        expect(need).toEqual({ yWidth: 24, yHeight: 16, cWidth: 16, cHeight: 8, sets: 2, alpha: false });
        const y = 32 * 16, c = 16 * 8;
        expect(bytes).toBe(0x80 + 2 * (y + 2 * c));
        const mem = new Uint8Array(at + bytes + 1).fill(0xee);
        writeBinkOwnFrameBuffers(mem, at, need);
        expect([mem[at - 1], mem[at + bytes]]).toEqual([0xee, 0xee]);
        expect([0, 4, 8, 12, 16, 20].map(o => u32(mem, at + o))).toEqual([2, 24, 16, 16, 8, 0]);
        let next = at + 0x80;
        for (let set = 0; set < 2; set++) {
            for (const [plane, size, pitch, black] of [[BinkPlane.Y, y, 32, 16], [BinkPlane.cR, c, 16, 128], [BinkPlane.cB, c, 16, 128]] as const) {
                expect([0, 4, 8].map(o => u32(mem, at + planeOffset(set, plane) + o))).toEqual([1, next, pitch]);
                expect(mem.subarray(next, next + size).every(b => b === black)).toBe(true);
                next += size;
            }
            expect([0, 4, 8].map(o => u32(mem, at + planeOffset(set, BinkPlane.A) + o))).toEqual([0, 0, 0]);
        }
        expect(next).toBe(at + bytes);
    });

    test("have an alpha plane when the movie has one, and one set for a clip of one frame", () => {
        const need = binkFrameBuffersNeed(16, 16, 1, true), mem = new Uint8Array(binkOwnFrameBuffersBytes(need)).fill(0xee);
        expect(mem.length).toBe(0x80 + 2 * 16 * 16 + 2 * 16 * 8);
        writeBinkOwnFrameBuffers(mem, 0, need);
        const alpha = u32(mem, planeOffset(0, BinkPlane.A) + 4);
        expect([u32(mem, 0), mem[alpha], alpha + 256]).toEqual([1, 255, mem.length]);
        expect(mem.subarray(planeOffset(1, BinkPlane.Y), 0x78).every(b => b === 0)).toBe(true);
    });
});

describe("Bink stream header", () => {
    const stream = (() => {
        const bytes = new Uint8Array(44 + 12 + 7 * 4);
        const v = new DataView(bytes.buffer);
        bytes.set([0x42, 0x49, 0x4b, 0x69]);
        for (const [o, x] of [[8, 6], [20, 1280], [24, 720], [28, 30000], [32, 1001], [36, BINK_OPEN_ALPHA], [40, 1]]) v.setUint32(o, x, true);
        // Frames 1 and 5 are key frames.
        [101, 200, 300, 400, 501, 600, 700].forEach((x, i) => v.setUint32(56 + i * 4, x, true));
        v.setUint32(52, 7, true); // the ID of the track
        return bytes;
    })();

    test("the header fields and the frame index", () => {
        const h = parseBinkHeader(stream)!;
        expect(h).toEqual({ frames: 6, width: 1280, height: 720, frameRate: 30000, frameRateDiv: 1001, videoFlags: BINK_OPEN_ALPHA, audioTracks: 1, tracksAt: 44 });
        expect([...readBinkFrameIndex(stream, h)!]).toEqual([101, 200, 300, 400, 501, 600, 700]);
        expect(readBinkFrameIndex(stream.subarray(0, 60), h)).toBeNull();
        expect(parseBinkHeader(new Uint8Array(44))).toBeNull();
    });

    test("the track IDs, also behind the dword that revision k has before them", () => {
        const k = new Uint8Array(stream.length + 4);
        k.set(stream.subarray(0, 44));
        k.set(stream.subarray(44), 48);
        k[3] = 0x6b;
        for (const bytes of [stream, k]) {
            const h = parseBinkHeader(bytes)!;
            expect(readBinkTracks(bytes, h).map(track => track.id)).toEqual([7]);
            expect(readBinkFrameIndex(bytes, h)![6]).toBe(700);
        }
        expect(readBinkTracks(stream.subarray(0, 52), parseBinkHeader(stream)!)).toEqual([]);
    });

    test("BinkGetKeyFrame searches back, ahead and both ways", () => {
        const index = readBinkFrameIndex(stream, parseBinkHeader(stream)!)!;
        const find = (frame: number, flags: number) => findBinkKeyFrame(index, 6, frame, flags);
        expect([1, 3, 5, 6].map((f) => find(f, BINK_GET_KEY_PREVIOUS))).toEqual([1, 1, 5, 5]);
        expect([1, 2, 5, 6].map((f) => find(f, BINK_GET_KEY_NEXT))).toEqual([1, 5, 5, 0]);
        expect([2, 3, 4].map((f) => find(f, BINK_GET_KEY_CLOSEST))).toEqual([1, 1, 5]);
        expect(find(5, BINK_GET_KEY_PREVIOUS | BINK_GET_KEY_NOT_EQUAL)).toBe(1);
        expect(find(1, BINK_GET_KEY_PREVIOUS | BINK_GET_KEY_NOT_EQUAL)).toBe(0);
    });

    test("the open flags lose an alpha plane the stream does not have", () => {
        expect(binkOpenFlags(0x4104400, 0)).toBe(0x4004400);
        expect(binkOpenFlags(0x4104400, BINK_OPEN_ALPHA)).toBe(0x4104400);
        expect(binkOpenFlags(0, 0x10000000)).toBe(0x10000000);
        expect(binkOpenFlags(0x70000000, 0x10000000)).toBe(0);
    });
});

test("BinkGetRealtime answers with the file's frame rate and times that can be divided by", () => {
    const c = clip();
    c.session.frameIndex = new Uint32Array([1001, 2000, 4000, 7000]);
    c.put(BINK + BINK_LAYOUT_V19.frameNum, 3);
    c.put(BINK + BINK_LAYOUT_V19.lastFrameNum!, 2);
    c.put(BINK + BINK_LAYOUT_V19.size, 7000);
    c.mem.fill(0xcd, OUT, OUT + 60);
    c.call("_BinkGetRealtime@12", BINK, OUT, 0);
    const at = (o: number) => c.u32(OUT + o);
    expect([at(BRT.FrameNum), at(BRT.FrameRate), at(BRT.FrameRateDiv), at(BRT.Frames), at(BRT.FramesTime)]).toEqual([2, 2997, 100, 1, 1]);
    expect([at(BRT.ReadBufferSize), at(BRT.FramesDataRate), at(56)]).toEqual([7000, Math.floor(3000 * 29.97), 0xcdcdcdcd]);
});

test("the realtime ring measures the frames asked for and no more than it holds", () => {
    const ring = new BinkRealtimeRing(33, 4);
    for (let i = 0; i < 10; i++) ring.push(1000 + i * 40, 5);
    expect([ring.clamp(0), ring.clamp(2), ring.clamp(99)]).toEqual([4, 2, 4]);
    expect(ring.span(2)).toEqual({ timeMs: 80, decodeMs: 10 });
    const first = new BinkRealtimeRing(33, 4);
    first.push(1000, 5);
    expect(first.span(first.clamp(0))).toEqual({ timeMs: 33, decodeMs: 5 });
});

test("BinkControlBackgroundIO keeps the suspend state", () => {
    const c = clip();
    const control = (v: number) => c.call("_BinkControlBackgroundIO@8", BINK, v);
    expect([control(0), control(1), control(4), control(2), control(0)]).toEqual([0, 1, 1, 0, 0]);
    expect(c.call("_BinkControlBackgroundIO@8", 0x9999, 1)).toBe(0xffffffff);
});
