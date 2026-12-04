import { expect, test } from "bun:test";
import { computeFvfStride, VertexConverter } from "../../src/worker/backends/webgpu/ddraw/compute/vertex-converter";
import { DDrawWebGPUExecutor } from "../../src/worker/backends/webgpu/ddraw/ddraw-backend-executor";
import { fvfLayout } from "../../src/worker/modules/ddraw/d3d/process-vertices";

test.each([
    [0x0006, 16],
    [0x0008, 20],
    [0x000a, 24],
    [0x000c, 28],
    [0x000e, 32],
])("legacy FVF position %# retains room for blend weights", (position, positionBytes) => {
    const fvf = position | 0x0110; // NORMAL, TEX1
    expect(computeFvfStride(fvf)).toBe(positionBytes + 20);
    const layout = fvfLayout(fvf);
    expect(layout?.normalOffset).toBe(positionBytes);
    expect(layout?.texOffsets).toEqual([positionBytes + 12]);
    expect(layout?.stride).toBe(positionBytes + 20);
});

test("legacy FVF keeps the distinct homogeneous XYZW encoding", () => {
    expect(computeFvfStride(0x4002)).toBe(16);
    expect(fvfLayout(0x4002)?.stride).toBe(16);
});
test("indexed CPU draws bake the fixed-function world palette into positions", () => {
    const stride = 44;
    const memory = new Uint8Array(stride * 3 + 6);
    const vertices = new Float32Array(memory.buffer, 0, stride * 3 / 4);
    for (let i = 0; i < 3; i++) {
        vertices.set([i + 1, 2, 3, 0.25, 0.25, 0.25], i * stride / 4);
    }
    new Uint16Array(memory.buffer, stride * 3).set([0, 1, 2]);

    const palette = [0, 4, 8, 12].map(x => Float32Array.of(
        1, 0, 0, 0,
        0, 1, 0, 0,
        0, 0, 1, 0,
        x, 0, 0, 1,
    ));
    const converter: VertexConverter = Object.assign(Object.create(VertexConverter.prototype), {
        formatCache: new Map(),
        isLittleEndian: true,
    });
    let uploaded: number[] = [];
    const viewport = { x: 0, y: 0, width: 64, height: 64, minZ: 0, maxZ: 1 };
    const executor: DDrawWebGPUExecutor = Object.assign(Object.create(DDrawWebGPUExecutor.prototype), {
        lastDrawDiagnostics: {},
        renderStats: { drawReq: 0, drawIndexedReq: 0, skipRingOverflow: 0 },
        debugFlags: { disableMegaBatch: true },
        safeVpScratchIndexed: { ...viewport },
        vertexConverter: converter,
        ensureScratchBuffer: (size: number) => new Uint8Array(size),
        countNanVerts: () => {},
        prepareDraw: () => ({}),
        scrubbedOut: () => false,
        resolveTexXformFlags: () => false,
        ringBufferManager: {
            getUniformAlignment: () => 256,
            ensureSpaceForDraw: () => {},
            allocateVertexData(data: Uint8Array) {
                const output = new Float32Array(data.buffer, data.byteOffset, data.byteLength / 4);
                uploaded = [output[0]!, output[16]!, output[32]!];
                return { overflow: true };
            },
        },
    });
    executor.setBytesSource({ isGuestMemory: false, view: () => memory });
    executor.drawIndexedPrimitive(
        { width: 64, height: 64, gpuTextureView: {} } as Parameters<DDrawWebGPUExecutor["drawIndexedPrimitive"]>[0],
        4, 0x011a, 0, 3, stride * 3, 3, memory, viewport, null,
        new Int32Array(256), new Int32Array(256), undefined, undefined, undefined,
        0, undefined, stride, false, { palette, count: 4 },
    );
    expect(uploaded).toEqual([7, 8, 9]);
});
