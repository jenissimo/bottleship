/** A point list through a vertex shader is one instance per point: the streams stay where the title put them. */

import { expect, test } from "bun:test";
import { D3D9Device } from "../../src/worker/backends/webgpu/d3d9/d3d9-device";
import { programVertexBuffers } from "../../src/worker/backends/webgpu/d3d9/title-programs";
import {
    D3DSTREAMSOURCE_INDEXEDDATA, D3DSTREAMSOURCE_INSTANCEDATA, StreamBindingPlan, StreamBindingTable,
} from "../../src/worker/backends/webgpu/shared/vertex-streams";
import { useWebGpuFlags } from "./helpers/scoped-globals";

useWebGpuFlags("GPUBufferUsage");

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const POINTLIST = 1, STRIDE = 16, SECOND_STRIDE = 8, INDEX16 = 101;
/** Vertex `v` of a stream is the words v*16+0, v*16+1 and so on. */
const stream = (vertices: number, stride: number) =>
    new Uint8Array(Uint32Array.from({ length: vertices * stride / 4 }, (_, i) => Math.floor(i / (stride / 4)) * 16 + i % (stride / 4)).buffer);
const vertexNumbers = (bytes: Uint8Array, stride: number) =>
    [...new Uint32Array(bytes.slice().buffer)].filter((_, i) => i % (stride / 4) === 0).map(word => word / 16);

function setup(slotMask = 3) {
    const uploads: { buffer: Any; bytes: Uint8Array }[] = [], draws: Any[] = [], reads: number[][] = [];
    const gpu: Any = {
        limits: { maxBufferSize: 1 << 28 }, createBuffer: (d: Any) => ({ name: "own", ...d, destroy() {} }),
        queue: {
            writeBuffer: (buffer: Any, _at: number, bytes: Uint8Array, from = 0, size = bytes.byteLength - from) =>
                uploads.push({ buffer, bytes: bytes.slice(from, from + size) }),
        },
    };
    const streams = new StreamBindingTable();
    streams.set(0, 0x100, 0, 32, STRIDE);
    streams.set(1, 0x200, 1, 0, SECOND_STRIDE);
    const data = [stream(42, STRIDE), stream(40, SECOND_STRIDE)], indices = new Uint8Array(new Uint16Array([9, 9, 7, 3, 12]).buffer);
    const device: Any = Object.create(D3D9Device.prototype);
    Object.assign(device, {
        backend: { getDevice: () => gpu }, role: "render", streams, streamPlan: new StreamBindingPlan(), npatchMode: 0, occlusionRun: null,
        drawCount: 0, frameSnapshot: { drawCalls: 0 }, currentRtIndex: null, rewindOrder: new Uint32Array(0), extraStreamScratch: new Uint8Array(0),
        vertexBuffers: { getData: (i: number) => data[i], getSize: (i: number) => data[i]!.byteLength },
        indexBuffers: { getData: () => indices, getFormat: () => INDEX16 },
        stateTracker: {
            getStreamSource: () => ({ index: 0, offset: 32, stride: STRIDE }), getIndexSource: () => 0, getFVF: () => 0, getVertexDecl: () => 1,
        },
        vbPassReads: { note: (index: number, from: number, to: number) => reads.push([index, from, to]) },
        commandRecorder: {
            registerPooledBuffer() {},
            recordDraw: ({ streams: plan, ...draw }: Any) =>
                draws.push({ ...draw, bound: Array.from({ length: plan.count }, (_, i) => ({ ...plan.at(i) })) }),
        },
        scrubbedOut: () => false, isProgrammable: () => true, activeDeclIsPreTransformed: () => false, activeSlotMask: () => slotMask,
        tryDrawPointSprites: () => false, tryDrawIndexedPointSprites: () => false,
        resolveProgrammablePipeline: (_t: string, _c: boolean, _s: unknown, _m: number, points: boolean) => (points ? 7 : 1),
        captureDrawState: () => 5, resolveDrawRects: () => ({}), getRS: () => 0,
        uploadBufferVersion: (index: number) => ({ name: `title ${index}` }),
    });
    return { device, draws, uploads, reads, streams, data };
}

test("points out of vertex buffers bind those buffers and copy nothing", () => {
    const { device, draws, uploads, reads } = setup();
    expect(device.drawPrimitive(POINTLIST, 3, 20)).toBe(0);
    expect(uploads).toEqual([]);
    expect(draws).toMatchObject([{ pipelineId: 7, vertexCount: 6, startVertex: 0, instanceCount: 20, bindStateIndex: 5 }]);
    // firstInstance would need a feature of the device, so the first point is in the offsets.
    expect(draws[0].bound).toEqual([
        { slot: 0, buffer: { name: "title 0" }, offset: 32 + 3 * STRIDE, size: 42 * STRIDE - 32 - 3 * STRIDE },
        { slot: 1, buffer: { name: "title 1" }, offset: 3 * SECOND_STRIDE, size: 37 * SECOND_STRIDE },
    ]);
    expect(reads).toEqual([[0, 32 + 3 * STRIDE, 32 + 23 * STRIDE], [1, 3 * SECOND_STRIDE, 23 * SECOND_STRIDE]]);
});

test("a range outside of the buffer and instanced streams draw nothing", () => {
    const { device, draws, streams } = setup();
    device.drawPrimitive(POINTLIST, 30, 11);
    streams.freq[0] = D3DSTREAMSOURCE_INDEXEDDATA | 2;
    streams.freq[1] = D3DSTREAMSOURCE_INSTANCEDATA | 1;
    device.drawPrimitive(POINTLIST, 0, 2);
    expect(draws).toEqual([]);
});

test("points out of app memory are uploaded once each", () => {
    const { device, draws, uploads, data } = setup(1);
    expect(device.tryDrawPointsUP(data[0]!.subarray(STRIDE, 6 * STRIDE), 5, STRIDE)).toBe(true);
    expect(uploads.map(({ bytes }) => vertexNumbers(bytes, STRIDE))).toEqual([[1, 2, 3, 4, 5]]);
    expect(draws).toMatchObject([{ pipelineId: 7, vertexCount: 6, instanceCount: 5, bound: [{ slot: 0, offset: 0, size: 5 * STRIDE }] }]);
});

test("indexed points are gathered in the order of the indices, out of every stream", () => {
    const { device, draws, uploads } = setup();
    expect(device.drawIndexedPrimitive(POINTLIST, 2, 0, 20, 1, 4)).toBe(0);
    // Stream 0 starts two vertices into its buffer.
    expect(uploads.map(({ bytes }) => bytes.byteLength)).toEqual([4 * SECOND_STRIDE, 4 * STRIDE]);
    expect(vertexNumbers(uploads[0]!.bytes, SECOND_STRIDE)).toEqual([11, 9, 5, 14]);
    expect(vertexNumbers(uploads[1]!.bytes, STRIDE)).toEqual([13, 11, 7, 16]);
    expect(draws).toMatchObject([{ pipelineId: 7, vertexCount: 6, instanceCount: 4 }]);
    expect(draws[0].bound.map((b: Any) => b.slot).sort()).toEqual([0, 1]);
});

test("every stream of the pipeline steps from point to point, whatever its frequency says", () => {
    const layout = { arrayStride: STRIDE, attributes: [] };
    const link: Any = { vertexBuffers: [layout, null, layout], arrayStride: STRIDE, vertexAttributes: [] };
    const frequencies = [1, 1, D3DSTREAMSOURCE_INSTANCEDATA | 1];
    const modes = (program: Any) => programVertexBuffers(program, link, frequencies).map(buffer => buffer && (buffer.stepMode ?? "vertex"));
    expect(modes({ streamStrides: [STRIDE, 0, STRIDE], pointExpansion: true })).toEqual(["instance", null, "instance"]);
    expect(modes({ streamStride: STRIDE, pointExpansion: true })).toEqual(["instance"]);
    expect(modes({ streamStrides: [STRIDE, 0, STRIDE] })).toEqual(["vertex", null, "instance"]);
});