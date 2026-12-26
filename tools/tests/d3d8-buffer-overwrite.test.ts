/**
 * A Direct3D 8 draw reads its vertex and index buffers as they were when it was called.
 *
 * Programmable draws bind the GPU copy of a buffer in place and wait in a batch, while an upload
 * reaches the queue at once, so an upload into bytes a waiting draw reads has to go to another
 * buffer: after DISCARD, and after a plain Lock, which keeps the rest of the contents. The fake
 * GPU here orders writes and submits the way the queue does and reports what each draw fetched.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { D3D8DeviceAdapter } from "../../src/worker/backends/webgpu/d3d8/d3d8-device-adapter";
import { D3D8TwinArena } from "../../src/worker/backends/webgpu/d3d8/d3d8-twin-arena";
import { createResourcesExports } from "../../src/worker/modules/d3d8/resources";
import { registerFastPathD3D8Functions } from "../../src/worker/modules/d3d8/fast-path";
import { resourceToDevice } from "../../src/worker/modules/d3d8/shared-state";
import { attachD3D8Split, splitFrontExecutor } from "../../src/worker/modules/d3d8/split";
import { resetSplitStreamForTests } from "../../src/worker/render/split/stream";
import { useWebGpuFlags } from "./helpers/scoped-globals";

useWebGpuFlags("GPUBufferUsage");

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type FakeBuffer = { size: number; usage: number; bytes: Uint8Array; destroyed: boolean };
type Stream = { buffer: FakeBuffer; offset: number };

const VB = 0x900, VB2 = 0x910, IB = 0x920;
const STRIDE = 16, STRIDE2 = 8, VERTICES = 256, INDICES = 256;
const TRIANGLES = 4, D3DFMT_INDEX16 = 101, DYNAMIC = 0x200;
const PLAIN = 0, NOOVERWRITE = 0x1000, DISCARD = 0x2000;
const ROUTES = ["thunk", "fast path", "guest ring"] as const;

const api = createResourcesExports();
const fast = new Map<string, Function>(), ring = new Map<string, Function>();
registerFastPathD3D8Functions({
    registerFastPath: (_dll: string, name: string, fn: Function) => fast.set(name, fn),
    registerWriteBufferFunction: (_dll: string, name: string, _argc: number, fn: Function) => ring.set(name, fn),
    registerMappedLockWriteBufferFunction: (_dll: string, name: string, fn: Function) => ring.set(name, fn),
} as never);

let mem: Uint8Array, next: number, created: FakeBuffer[], uploads: number[], oldMem: unknown;
let systemSpy: { mockRestore(): void };

beforeEach(() => {
    resetSplitStreamForTests();
    mem = new Uint8Array(16 * 1024 * 1024); next = 0x1000; created = []; uploads = [];
    oldMem = (Mem as Any).memoryGetter;
    Mem.bind(() => mem);
    const queue = {
        writeBuffer(buffer: FakeBuffer, offset: number, data: ArrayBuffer | Uint8Array, from = 0, size?: number) {
            expect(buffer.destroyed).toBe(false);
            const all = data instanceof Uint8Array ? data : new Uint8Array(data);
            const bytes = all.subarray(from, size === undefined ? undefined : from + size);
            buffer.bytes.set(bytes, offset);
            uploads.push(bytes.length);
        },
    };
    const device = {
        queue,
        createBuffer: ({ size, usage }: { size: number; usage: number }) => {
            const buffer = { size, usage, bytes: new Uint8Array(size), destroyed: false, destroy() { this.destroyed = true; } };
            created.push(buffer);
            return buffer;
        },
    };
    const backend = { kind: "webgpu", getDevice: () => device, getQueue: () => queue };
    systemSpy = spyOn(System, "getInstance").mockReturnValue({
        process: {
            getCurrentMemory: () => mem,
            memory: { alloc: (n: number) => { const p = next; next += (n + 15) & ~15; return p; }, free() {} },
        },
        services: { render: { getBackend: () => backend } },
    } as unknown as System);
});
afterEach(() => {
    for (const ptr of [VB, VB2, IB]) resourceToDevice.delete(ptr);
    systemSpy.mockRestore();
    Mem.bind(oldMem as never);
    resetSplitStreamForTests();
});

/** A dispatcher whose split queue is replayed on demand. */
function splitQueue() {
    let handler: Any = null, client: Any = null;
    const queue: Uint8Array[] = [];
    return {
        registerQueuePayloadHandler: (h: Any) => { handler = h; return 1; },
        setWbufSplitClient: (c: Any) => { client = c; },
        enqueuePayloadById: (_id: number, h0: number, h1: number, h2: number, h3: number,
            src: Uint8Array, off: number, len: number, tail: Uint8Array | null = null) => {
            const bytes = len + (tail?.length ?? 0);
            const rec = new Uint8Array(20 + ((bytes + 3) & ~3));
            new Uint32Array(rec.buffer).set([h0, h1, h2, h3, bytes]);
            rec.set(src.subarray(off, off + len), 20);
            if (tail) rec.set(tail, 20 + len);
            queue.push(rec);
            return true;
        },
        executeWbufQueue: () => {
            const batch = queue.splice(0);
            client.replayBegin();
            try { for (const rec of batch) { handler(rec, new Uint32Array(rec.buffer), 0); rec.fill(0xee); } } finally { client.replayEnd(); }
        },
    };
}

/** The device's programmable renderer: draws wait here until the batch is submitted. */
function fakeRenderer(results: number[][]) {
    let draws: (() => void)[] = [];
    let fetched: number[] = [];
    const vertex = (streams: Stream[], index: number): void => {
        streams.forEach(({ buffer, offset }, slot) => {
            expect(buffer.destroyed).toBe(false);
            const stride = slot === 0 ? STRIDE : STRIDE2;
            fetched.push(...buffer.bytes.subarray(offset + index * stride, offset + (index + 1) * stride));
        });
    };
    const streamsOf = (first: Stream, extra?: Stream[]): Stream[] => [first, ...(extra ?? [])].map((s) => ({ ...s }));
    const recorder = {
        registerPooledBuffer() {},
        recordDraw(c: Any) {
            const streams = streamsOf({ buffer: c.gpuBuffer, offset: c.bufferOffset }, c.extraStreams);
            draws.push(() => { for (let i = 0; i < c.vertexCount; i++) vertex(streams, c.startVertex + i); });
        },
        recordDrawIndexed(c: Any) {
            const streams = streamsOf({ buffer: c.vbGpuBuffer, offset: c.vbOffset }, c.extraStreams);
            draws.push(() => {
                expect(c.ibGpuBuffer.destroyed).toBe(false);
                const list = new Uint16Array(c.ibGpuBuffer.bytes.buffer).subarray(c.startIndex, c.startIndex + c.indexCount);
                for (const index of list) vertex(streams, c.baseVertex + index);
            });
        },
    };
    return {
        onDeviceLost() { draws = []; },
        hasPendingWork: () => draws.length > 0,
        pipeline: 0,
        resolveProgrammablePipeline() { return this.pipeline; },
        syncTextures() {}, captureDrawState: () => 0, drawViewport: () => undefined,
        getCommandRecorder: () => recorder,
        flush() {
            for (const run of draws) { fetched = []; run(); results.push(fetched); }
            draws = [];
        },
    };
}

function setup(options: { split?: boolean; usage?: number; route?: typeof ROUTES[number]; vertices?: number } = {}) {
    const { split = false, usage = DYNAMIC, route = "thunk", vertices = VERTICES } = options;
    const results: number[][] = [];
    const executor = { setFfpFilterVocabulary() {}, setBytesSource() {}, flush() {}, scrubDraw: () => false };
    const link = (device: Any, renderer: Any): Any => {
        const vs = { decl: [{ stream: 0 }, { stream: 1 }], streamStrides: [STRIDE, STRIDE2] };
        Object.assign(device.shaders, { isProgrammable: () => true, isDeclOnly: () => false, getActiveVs: () => vs });
        return Object.assign(device, { programmableLinkAvailable: true, programmable: renderer });
    };
    const queue = splitQueue();
    const drawing = link(new D3D8DeviceAdapter(executor as never, 32, 32, undefined, split ? "render" : "both"), fakeRenderer(results));
    let device = drawing;
    if (split) {
        drawing.useTwinArena(new D3D8TwinArena());
        device = link(new D3D8DeviceAdapter(splitFrontExecutor(), 32, 32, undefined, "front"), null);
        attachD3D8Split(device, drawing, queue as never);
    }
    const call = (iface: string, method: string, args: number[]): void => {
        const name = `${iface}_${method}`;
        if (route === "thunk") { expect(api[name]!({} as never, mem, args)).toBe(0); return; }
        args.forEach((a, i) => Mem.writeUint32(0x200 + i * 4, a));
        if (route === "fast path") expect(fast.get(name)!(0x1fc, new DataView(mem.buffer), mem)).toBe(0);
        else ring.get(name)!(mem, new Uint32Array(mem.buffer), 0x200);
    };
    const fill = (ptr: number, offset: number, bytes: Uint8Array, flags: number): void => {
        const iface = ptr === IB ? "IDirect3DIndexBuffer8" : "IDirect3DVertexBuffer8";
        const storage = (ptr === IB ? device.ibData : device.vbData).get(ptr).guestPtr;
        call(iface, "Lock", [ptr, offset, bytes.length, 0x300, flags]);
        mem.set(bytes, storage + offset);
        call(iface, "Unlock", [ptr]);
    };
    const create = (kind: "Vertex" | "Index", ptr: number, bytes: number, format: number): void => {
        resourceToDevice.set(ptr, device);
        device[`register${kind}Buffer`](ptr, device.allocateResourceStorage(bytes), bytes, format, usage, 0);
    };
    create("Vertex", VB, vertices * STRIDE, 0);
    create("Vertex", VB2, vertices * STRIDE2, 0);
    create("Index", IB, INDICES * 2, D3DFMT_INDEX16);
    device.setStreamSource(0, VB, STRIDE);
    device.setStreamSource(1, VB2, STRIDE2);
    device.setIndices(IB, 0);
    return {
        device,
        writeVertices: (first: number, count: number, value: number, flags: number) =>
            fill(VB, first * STRIDE, new Uint8Array(count * STRIDE).fill(value), flags),
        writeStream1: (first: number, count: number, value: number, flags: number) =>
            fill(VB2, first * STRIDE2, new Uint8Array(count * STRIDE2).fill(value), flags),
        writeIndices: (first: number, list: number[], flags: number) =>
            fill(IB, first * 2, new Uint8Array(new Uint16Array(list).buffer), flags),
        draw: (first: number, triangles = 1) => expect(device.drawPrimitive(TRIANGLES, first, triangles)).toBe(0),
        drawIndexed: (min: number, count: number, start: number, triangles = 1) =>
            expect(device.drawIndexedPrimitive(TRIANGLES, min, count, start, triangles)).toBe(0),
        /** Submit the batch; what each draw since the last call fetched. */
        submit: (): number[][] => {
            if (split) queue.executeWbufQueue();
            drawing.submitProgrammablePending();
            return results.splice(0);
        },
    };
}

/** The distinct stream-0 bytes of each draw, then its distinct stream-1 bytes. */
const slot0 = (draw: number[]): number[] => [...new Set(draw.filter((_, i) => i % (STRIDE + STRIDE2) < STRIDE))];
const slot1 = (draw: number[]): number[] => [...new Set(draw.filter((_, i) => i % (STRIDE + STRIDE2) >= STRIDE))];

describe("a Direct3D 8 draw reads its buffers as they were when it was called", () => {
    for (const route of ROUTES) {
        test(`DISCARD before every draw, locked through the ${route}`, () => {
            const s = setup({ route });
            for (const value of [1, 2, 3]) { s.writeVertices(0, 3, value, DISCARD); s.draw(0); }
            expect(s.submit().map(slot0)).toEqual([[1], [2], [3]]);
            // The first fill of each stream is whole; after DISCARD only what was written goes up.
            expect(uploads).toEqual([VERTICES * STRIDE, VERTICES * STRIDE2, 3 * STRIDE, 3 * STRIDE]);
        });
    }

    test("the same through a split device's render twin", () => {
        const s = setup({ split: true });
        for (const value of [1, 2, 3]) { s.writeVertices(0, 3, value, DISCARD); s.draw(0); }
        expect(s.submit().map(slot0)).toEqual([[1], [2], [3]]);
        s.draw(0);
        s.writeVertices(0, 3, 4, PLAIN);
        s.draw(0);
        expect(s.submit().map(slot0)).toEqual([[3], [4]]);
    });

    test("a plain Lock over a mesh drawn earlier leaves that draw its vertices and keeps the rest", () => {
        const s = setup();
        s.writeVertices(0, VERTICES, 1, PLAIN);
        s.draw(8);
        s.writeVertices(8, 3, 2, PLAIN);
        s.draw(8);
        s.draw(100);
        expect(s.submit().map(slot0)).toEqual([[1], [2], [1]]);
    });

    test("indices and the second stream", () => {
        const s = setup();
        s.writeVertices(0, 128, 1, PLAIN);
        s.writeVertices(128, 128, 2, PLAIN);
        s.writeStream1(0, VERTICES, 5, PLAIN);
        s.writeIndices(0, [0, 1, 2], PLAIN);
        s.drawIndexed(0, 3, 0);
        s.writeIndices(0, [200, 201, 202], PLAIN);
        s.writeStream1(200, 3, 6, PLAIN);
        s.drawIndexed(200, 3, 0);
        s.writeStream1(0, 3, 7, DISCARD);
        s.draw(0);
        const draws = s.submit();
        expect(draws.map(slot0)).toEqual([[1], [2], [1]]);
        expect(draws.map(slot1)).toEqual([[5], [6], [7]]);
    });

    test("DISCARD on a static buffer is a plain Lock: the rest of the contents stays", () => {
        const s = setup({ usage: 0 });
        s.writeVertices(0, VERTICES, 1, PLAIN);
        s.draw(0);
        s.writeVertices(0, 3, 2, DISCARD);
        s.draw(0);
        s.draw(100);
        expect(s.submit().map(slot0)).toEqual([[1], [2], [1]]);
    });

    test("a buffer that outgrows its GPU copy leaves that copy to the draws before", () => {
        const s = setup();
        s.writeVertices(0, 3, 1, PLAIN);
        s.draw(0);
        const bytes = 2 * VERTICES * STRIDE;
        s.device.registerVertexBuffer(VB, s.device.allocateResourceStorage(bytes), bytes, 0, DYNAMIC, 0);
        s.writeVertices(0, 3, 2, PLAIN);
        s.draw(0);
        expect(s.submit().map(slot0)).toEqual([[1], [2]]);
    });

    for (const [name, flags] of [["NOOVERWRITE", NOOVERWRITE], ["a plain Lock", PLAIN]] as const) {
        test(`${name} right behind the last draw writes in place`, () => {
            const s = setup();
            s.writeVertices(0, 3, 1, DISCARD);
            s.draw(0);
            const buffers = created.length;
            for (let i = 1; i < 20; i++) { s.writeVertices(i * 3, 3, i + 1, flags); s.draw(i * 3); }
            expect(s.submit().map(slot0)).toEqual(Array.from({ length: 20 }, (_, i) => [i + 1]));
            expect(created.length).toBe(buffers);
        });
    }

    test("a Lock after the submit writes in place", () => {
        const s = setup();
        s.writeVertices(0, 3, 1, PLAIN);
        s.draw(0);
        s.submit();
        const buffers = created.length;
        s.writeVertices(0, 3, 2, DISCARD);
        s.draw(0);
        s.submit();
        s.writeVertices(0, 3, 3, PLAIN);
        s.draw(0);
        expect(s.submit().map(slot0)).toEqual([[3]]);
        expect(created.length).toBe(buffers);
    });

    test("a guest that streams through a large buffer settles on a fixed set, however long the batch", () => {
        const vertices = 4 * 1024 * 1024 / STRIDE;
        const s = setup({ vertices });
        const frame = (locks: number): void => {
            const values = Array.from({ length: locks }, (_, i) => 10 + i);
            for (const value of values) { s.writeVertices(0, 3, value, DISCARD); s.draw(0); }
            expect(s.submit().map(slot0)).toEqual(values.map((v) => [v]));
        };
        frame(6);
        const buffers = created.length;
        for (let i = 0; i < 4; i++) frame(6);
        expect(created.length).toBe(buffers);
        // A batch does not hold a copy per draw without end: it is submitted first.
        frame(40);
        expect(created.filter((b) => !b.destroyed && b.size === vertices * STRIDE).length).toBeLessThanOrEqual(9);
        // Nor when no draw was recorded, so that there is no batch to submit.
        s.device.programmable.pipeline = -1;
        for (let i = 0; i < 40; i++) { s.writeVertices(0, 3, 1, DISCARD); s.draw(0); }
        expect(s.submit()).toEqual([]);
        expect(created.filter((b) => !b.destroyed && b.size === vertices * STRIDE).length).toBeLessThanOrEqual(9);
    });

    test("any order of locks, draws and submits", () => {
        let seed = 1;
        const rnd = (n: number): number => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
        const s = setup();
        const model = new Uint8Array(VERTICES), defined = new Uint8Array(VERTICES).fill(1), read = new Uint8Array(VERTICES);
        let expected: number[][] = [];
        const check = (): void => {
            expect(s.submit().map((d) => d.filter((_, i) => i % (STRIDE + STRIDE2) === 0))).toEqual(expected);
            expected = [];
            read.fill(0);
        };
        s.writeVertices(0, VERTICES, 0, PLAIN);
        for (let step = 0; step < 4000; step++) {
            const op = rnd(12), first = rnd(VERTICES - 32), count = 3 * (1 + rnd(8)), value = rnd(256);
            const span = (a: Uint8Array): Uint8Array => a.subarray(first, first + count);
            if (op < 6) {
                if (span(defined).includes(0)) continue;
                expected.push([...span(model)]);
                span(read).fill(1);
                s.draw(first, count / 3);
            } else if (op < 11) {
                const flags = op === 6 ? DISCARD : op === 7 ? NOOVERWRITE : PLAIN;
                if (flags === NOOVERWRITE && span(read).includes(1)) continue; // the promise it makes
                if (flags === DISCARD) defined.fill(0);
                s.writeVertices(first, count, value, flags);
                span(model).fill(value);
                span(defined).fill(1);
            } else {
                check();
            }
        }
        check();
    });
});
