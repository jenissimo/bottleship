/**
 * A draw reads its vertex and index buffers as they were when it was called.
 *
 * The backend runs every upload of a pass before the pass's first draw, so an upload into bytes a
 * recorded draw reads has to go to another buffer: after DISCARD, and after a plain lock, which
 * keeps the rest of the contents. The fake GPU here executes a pass the way the executor does and
 * reports what each draw really fetched.
 */

import { describe, expect, test } from "bun:test";
import { D3D9Device } from "../../src/worker/backends/webgpu/d3d9/d3d9-device";
import { IndexBufferStore, VertexBufferStore } from "../../src/worker/backends/webgpu/d3d9/d3d9-resources";
import { PassBufferReads, SpareBuffers } from "../../src/worker/backends/webgpu/pass-buffer-reads";
import { StreamBindingPlan, StreamBindingTable } from "../../src/worker/backends/webgpu/shared/vertex-streams";
import { useWebGpuFlags } from "./helpers/scoped-globals";

useWebGpuFlags("GPUBufferUsage");

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type FakeBuffer = { size: number; usage: number; bytes: Uint8Array; destroyed: boolean };

const VB = 0x1000, IB = 0x2000;
const STRIDE = 16, SIZE = 4096, INDICES = 256;
const TRIANGLES = 4, D3DFMT_INDEX16 = 101;
const PLAIN = 0, NOOVERWRITE = 0x1000, DISCARD = 0x2000;

function setup() {
    const created: FakeBuffer[] = [];
    let uploads: { buffer: FakeBuffer; data: Uint8Array; offset: number }[] = [];
    let draws: (() => void)[] = [];
    let doomed: FakeBuffer[] = [];
    const gpu: Any = {
        limits: {},
        createBuffer: (d: { size: number; usage: number }) => {
            const buffer = {
                size: d.size, usage: d.usage, bytes: new Uint8Array(d.size), destroyed: false,
                destroy() { this.destroyed = true; },
            };
            created.push(buffer);
            return buffer;
        },
    };
    const vertexBuffers = new VertexBufferStore(), indexBuffers = new IndexBufferStore();
    const vb = vertexBuffers.create(VB, SIZE, 0, 0x10000);
    const ib = indexBuffers.create(IB, INDICES * 2, D3DFMT_INDEX16, 0x20000);
    const streams = new StreamBindingTable();
    streams.bufferIndex[0] = vb;
    streams.strideBytes[0] = STRIDE;
    const device: Any = Object.create(D3D9Device.prototype);
    Object.assign(device, {
        role: "render", npatchMode: 0, occlusionRun: null, currentRtIndex: null,
        vertexBuffers, indexBuffers, streams, streamPlan: new StreamBindingPlan(),
        vbVersions: new Map(), ibVersions: new Map(), vbSlotThisFrame: new Map(), ibSlotThisFrame: new Map(),
        vbUploadedThisFrame: new Set(), ibUploadedThisFrame: new Set(),
        vbUploadCountThisFrame: new Map(), ibUploadCountThisFrame: new Map(),
        vbLastLockFlags: new Map(), ibLastLockFlags: new Map(), discardedVb: new Set(), discardedIb: new Set(),
        plainLockedVb: new Set(), plainLockedIb: new Set(),
        vbPassReads: new PassBufferReads(), ibPassReads: new PassBufferReads(), spareBuffers: new SpareBuffers(),
        bufferFrameSerial: -1, presentBoundarySerial: 0, fetchAuditFramesLeft: 0, frameIdCounter: 0, drawCount: 0,
        frameSnapshot: { drawCalls: 0, frameCounters: null },
        stateTracker: { getStreamSource: () => ({ index: vb, offset: 0, stride: STRIDE }), getIndexSource: () => ib },
        backend: { getDevice: () => gpu },
        scrubbedOut: () => false, activeSlotMask: () => 1, isProgrammable: () => false,
        getPipelineId: () => 0, getPipelineIdForTopology: () => 0, captureFfpDrawState: () => 0,
        resolveDrawRects: () => ({}), getRS: () => 0, linkArenaDraw() {}, noteLastDraw() {},
        commandRecorder: {
            queueUpload: (buffer: FakeBuffer, data: Uint8Array, offset = 0) => {
                uploads.push({ buffer, data: data.slice(), offset });
            },
            registerTemporaryBuffer: (buffer: FakeBuffer) => { doomed.push(buffer); },
            recordDraw: (cmd: Any) => {
                const slot = { ...cmd.streams.find(0) };
                const { startVertex, vertexCount } = cmd;
                draws.push(() => vertices(slot.buffer, slot.offset, startVertex, vertexCount));
            },
            recordDrawIndexed: (cmd: Any) => {
                const slot = { ...cmd.streams.find(0) };
                const { ibGpuBuffer, indexCount, startIndex, baseVertex } = cmd;
                draws.push(() => {
                    expect(ibGpuBuffer.destroyed).toBe(false);
                    const list = new Uint16Array(ibGpuBuffer.bytes.buffer).slice(startIndex, startIndex + indexCount);
                    for (const index of list) vertices(slot.buffer, slot.offset, baseVertex + index, 1);
                });
            },
        },
    });

    let fetched: number[] = [];
    const vertices = (buffer: FakeBuffer, offset: number, first: number, count: number): void => {
        expect(buffer.destroyed).toBe(false);
        const start = offset + first * STRIDE;
        fetched.push(...buffer.bytes.subarray(start, start + count * STRIDE));
    };

    /** The executor's order: every upload, then every draw. Returns what each draw fetched. */
    const submit = (): number[][] => {
        device.closeBufferPass({ registerTemporaryBuffer: (b: FakeBuffer) => { doomed.push(b); } });
        for (const u of uploads) u.buffer.bytes.set(u.data, u.offset);
        const results = draws.map((run) => { fetched = []; run(); return fetched; });
        for (const b of doomed) b.destroyed = true;
        uploads = []; draws = []; doomed = [];
        return results;
    };
    const fill = (lock: string, unlock: string, ptr: number, offset: number, bytes: Uint8Array, flags: number): void => {
        device[lock](ptr, offset, bytes.length, flags);
        // The first unlock takes the whole buffer; hand it what the guest's copy holds.
        const store = ptr === VB ? vertexBuffers : indexBuffers;
        const range = store.lockedRange(ptr === VB ? vb : ib)!;
        const whole = range.size === bytes.length ? bytes : store.getData(ptr === VB ? vb : ib)!.slice();
        if (whole !== bytes) whole.set(bytes, offset);
        device[unlock](ptr, whole);
    };
    return {
        device, created, submit, vertexBuffers, vb,
        writeVertices: (first: number, count: number, value: number, flags: number) =>
            fill("lockVertexBuffer", "unlockVertexBufferBytes", VB, first * STRIDE, new Uint8Array(count * STRIDE).fill(value), flags),
        writeIndices: (first: number, list: number[], flags: number) =>
            fill("lockIndexBuffer", "unlockIndexBufferBytes", IB, first * 2, new Uint8Array(new Uint16Array(list).buffer), flags),
        draw: (first: number, triangles = 1) => device.drawPrimitive(TRIANGLES, first, triangles),
        drawIndexed: (base: number, min: number, count: number, start: number, triangles = 1) =>
            device.drawIndexedPrimitiveImpl(TRIANGLES, base, min, count, start, triangles),
        present: (): number[][] => { const r = submit(); device.presentBoundarySerial++; return r; },
    };
}

const values = (fetched: number[]): number[] => [...new Set(fetched)];

describe("a draw reads its buffers as they were when it was called", () => {
    test("a plain lock over a mesh drawn earlier in the pass leaves that draw its own vertices", () => {
        const s = setup();
        s.writeVertices(0, 256, 1, PLAIN);
        s.draw(8);
        expect(s.present().map(values)).toEqual([[1]]);

        // Nothing was uploaded this frame before the first draw: it reads last frame's bytes.
        s.draw(8);
        s.writeVertices(8, 3, 2, PLAIN);
        s.draw(8);
        s.draw(100); // untouched by the lock, so still there in the new buffer
        expect(s.present().map(values)).toEqual([[1], [2], [1]]);
    });

    test("a plain lock over indices drawn earlier in the pass leaves that draw its own indices", () => {
        const s = setup();
        s.writeVertices(0, 128, 1, PLAIN);
        s.writeVertices(128, 128, 2, PLAIN);
        s.writeIndices(0, [0, 1, 2], PLAIN);
        s.drawIndexed(0, 0, 3, 0);
        s.writeIndices(0, [200, 201, 202], PLAIN);
        s.drawIndexed(0, 200, 3, 0);
        expect(s.submit().map(values)).toEqual([[1], [2]]);
    });

    test("DISCARD takes another buffer when the pass only drew from it", () => {
        const s = setup();
        s.writeVertices(0, 256, 1, DISCARD);
        s.draw(0);
        s.present();
        s.draw(0);
        s.writeVertices(0, 3, 2, DISCARD);
        s.draw(0);
        expect(s.present().map(values)).toEqual([[1], [2]]);
    });

    test("a plain lock beside what the pass reads, or after its submit, writes in place", () => {
        const s = setup();
        s.writeVertices(0, 256, 1, PLAIN);
        s.draw(0);
        const buffers = s.created.length;
        s.writeVertices(128, 3, 2, PLAIN);
        s.draw(128);
        expect(s.submit().map(values)).toEqual([[1], [2]]);
        s.writeVertices(0, 3, 3, PLAIN);
        s.draw(0);
        expect(s.submit().map(values)).toEqual([[3]]);
        expect(s.created.length).toBe(buffers);
    });

    test("a guest that rewrites the same bytes every draw settles on a fixed set of buffers", () => {
        const s = setup();
        const frame = (): void => {
            for (let i = 0; i < 6; i++) { s.writeVertices(0, 3, 10 + i, PLAIN); s.draw(0); }
            expect(s.present().map(values)).toEqual([[10], [11], [12], [13], [14], [15]]);
        };
        s.writeVertices(0, 256, 1, PLAIN);
        frame();
        const buffers = s.created.length;
        for (let i = 0; i < 20; i++) frame();
        expect(s.created.length).toBe(buffers);
    });

    test("any order of locks, draws and submits", () => {
        let seed = 1;
        const rnd = (n: number): number => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
        const s = setup();
        const vertexCount = SIZE / STRIDE;
        const model = new Uint8Array(vertexCount), defined = new Uint8Array(vertexCount).fill(1);
        const read = new Uint8Array(vertexCount);
        let expected: number[][] = [];
        const check = (got: number[][]): void => {
            expect(got.map((d) => d.filter((_, i) => i % STRIDE === 0))).toEqual(expected);
            expected = [];
            read.fill(0);
        };
        s.writeVertices(0, vertexCount, 0, PLAIN);
        for (let step = 0; step < 4000; step++) {
            const op = rnd(10), first = rnd(vertexCount - 32), count = 3 * (1 + rnd(8)), value = rnd(256);
            const span = (a: Uint8Array): Uint8Array => a.subarray(first, first + count);
            if (op < 5) {
                if (span(defined).includes(0)) continue;
                expected.push([...span(model)]);
                span(read).fill(1);
                s.draw(first, count / 3);
            } else if (op < 9) {
                const flags = op === 5 ? DISCARD : op === 6 ? NOOVERWRITE : PLAIN;
                if (flags === NOOVERWRITE && span(read).includes(1)) continue; // the promise it makes
                if (flags === DISCARD) defined.fill(0);
                s.writeVertices(first, count, value, flags);
                span(model).fill(value);
                span(defined).fill(1);
            } else {
                check(rnd(2) ? s.submit() : s.present());
            }
        }
        check(s.present());
    });
});

describe("PassBufferReads", () => {
    test("covers a range, its ends and nothing of the next pass", () => {
        const reads = new PassBufferReads();
        reads.note(70, 1024, 2048, 4096);
        expect(reads.overlaps(70, 2047, 2048, 4096)).toBe(true);
        expect(reads.overlaps(70, 2048, 4096, 4096)).toBe(false);
        expect(reads.overlaps(70, 0, 1024, 4096)).toBe(false);
        expect(reads.overlaps(69, 0, 4096, 4096)).toBe(false);
        reads.note(3, -64, Infinity, 100);
        expect(reads.overlaps(3, 0, 1, 100) && reads.overlaps(3, 99, 100, 100)).toBe(true);
        reads.note(4, 50, 50, 100);
        expect(reads.any(4)).toBe(false);
        reads.nextPass();
        expect(reads.any(70)).toBe(false);
    });

    test("bytes right behind the last read are free, bytes between two reads of one block are not", () => {
        const reads = new PassBufferReads();
        reads.note(0, 100, 148, 65536);
        expect(reads.overlaps(0, 148, 196, 65536)).toBe(false);
        expect(reads.overlaps(0, 52, 100, 65536)).toBe(false);
        reads.note(0, 300, 348, 65536);
        expect(reads.overlaps(0, 200, 248, 65536)).toBe(true);
        expect(reads.overlaps(0, 348, 396, 65536)).toBe(false);
    });

    test("a released row comes back empty", () => {
        const reads = new PassBufferReads();
        const first = reads.claim(), second = reads.claim();
        expect(second).not.toBe(first);
        reads.note(first, 0, 100, 100);
        reads.release(first);
        expect(reads.claim()).toBe(first);
        expect(reads.any(first)).toBe(false);
    });
});
