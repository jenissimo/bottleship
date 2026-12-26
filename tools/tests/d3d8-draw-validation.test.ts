/**
 * A D3D8 draw's HRESULT is decided by its CPU validation step alone — bindings, strides,
 * ranges, the FFP-vs-programmable path choice — and its GPU tail answers nothing. That is
 * what lets a split front answer a draw without a GPU: the matrix below is the set of
 * refusals the adapter gave before the hoist (pinned against the pre-hoist adapter), and a
 * GPU-side failure after validation (no device, no pipeline) must answer D3D_OK and simply
 * draw nothing, as a WBUF-drained draw already did.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { D3D8DeviceAdapter } from "../../src/worker/backends/webgpu/d3d8/d3d8-device-adapter";
import { d3d8Census, resetD3D8Census } from "../../src/worker/modules/d3d8/census";

const D3D_OK = 0;
const INVALIDCALL = 0x8876086c;
const TRILIST = 4, TRIFAN = 6;
const FVF_XYZ_DIFFUSE = 0x042; // XYZ | DIFFUSE: 16 bytes
const D3DFMT_INDEX16 = 101;

const g = globalThis as Record<string, unknown>;
g.GPUBufferUsage ??= { MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32 };

let mem: Uint8Array, next: number;
let device: { createBuffer(d: { size: number }): unknown; queue: { writeBuffer(): void } } | null;
let ffpDraws: number, progDraws: number, pipelineId: number;
let systemSpy: { mockRestore(): void } | null = null;

beforeEach(() => {
    resetD3D8Census();
    mem = new Uint8Array(0x20000); next = 0x1000;
    ffpDraws = 0; progDraws = 0; pipelineId = 1;
    device = { createBuffer: ({ size }) => ({ size, destroy() {} }), queue: { writeBuffer() {} } };
    const backend = { kind: "webgpu", getDevice: () => device };
    systemSpy = spyOn(System, "getInstance").mockReturnValue({
        process: {
            getCurrentMemory: () => mem,
            memory: { alloc: (n: number) => { const p = next; next += (n + 15) & ~15; return p; }, free() {} },
        },
        services: { render: { getBackend: () => backend } },
    } as unknown as System);
});
afterEach(() => { systemSpy?.mockRestore(); });

function adapter(): D3D8DeviceAdapter {
    const executor = {
        setFfpFilterVocabulary() {}, flush() {}, scrubDraw: () => false,
        canUseDirectVertexInput: () => false,
        drawPrimitive() { ffpDraws++; }, drawIndexedPrimitive() { ffpDraws++; },
    };
    return new D3D8DeviceAdapter(executor as never, 64, 64);
}

/** The programmable link, with the recorder and pipeline cache it would hand draws to. */
function withProgrammableLink(a: D3D8DeviceAdapter): D3D8DeviceAdapter {
    Object.assign(a, {
        programmableLinkAvailable: true,
        programmable: {
            hasPendingWork: () => false, flush() {},
            resolveProgrammablePipeline: () => pipelineId,
            syncTextures() {},
            captureDrawState: () => 0,
            drawViewport: () => ({ x: 0, y: 0, width: 64, height: 64, minZ: 0, maxZ: 1 }),
            getCommandRecorder: () => ({ recordDraw() { progDraws++; }, recordDrawIndexed() { progDraws++; }, registerPooledBuffer() {} }),
        },
    });
    return a;
}

function vb(a: D3D8DeviceAdapter, ptr: number, size: number, fvf = FVF_XYZ_DIFFUSE, guestPtr = a.allocateResourceStorage(size)): number {
    a.registerVertexBuffer(ptr, guestPtr, size, fvf, 0, 0);
    return ptr;
}

function ib(a: D3D8DeviceAdapter, ptr: number, size: number, guestPtr = a.allocateResourceStorage(size)): number {
    a.registerIndexBuffer(ptr, guestPtr, size, D3DFMT_INDEX16, 0, 0);
    return ptr;
}

/** STREAM(0) position FLOAT3, STREAM(1) diffuse D3DCOLOR. */
const TWO_STREAM_DECL = Uint32Array.of(0x20000000, 0x40020000, 0x20000001, 0x40040005, 0xffffffff);
/** vs_1_1: mov r0, v0. */
const VS11 = Uint32Array.of(0xfffe0101, 0x00000001, 0x800f0000, 0x90e40000, 0x0000ffff);

function declOnly(a: D3D8DeviceAdapter): D3D8DeviceAdapter {
    const { handle } = a.createVertexShader(TWO_STREAM_DECL, null);
    expect(a.setVertexShaderHandle(handle)).toBe(D3D_OK);
    return a;
}

function programmableTwoStream(a: D3D8DeviceAdapter): D3D8DeviceAdapter {
    withProgrammableLink(a);
    const { hr, handle } = a.createVertexShader(TWO_STREAM_DECL, VS11);
    expect(hr).toBe(D3D_OK);
    expect(a.setVertexShaderHandle(handle)).toBe(D3D_OK);
    return a;
}

type Case = [name: string, expected: number, run: () => number];

/** Pinned against the pre-hoist adapter: every refusal it gave, and controls it accepted. */
const MATRIX: Case[] = [
    ["FFP DrawPrimitive with no stream 0", INVALIDCALL, () => {
        const a = adapter(); a.setFVF(FVF_XYZ_DIFFUSE);
        return a.drawPrimitive(TRILIST, 0, 1);
    }],
    ["FFP DrawPrimitive with no stride and no FVF", INVALIDCALL, () => {
        const a = adapter(); a.setFVF(0);
        a.setStreamSource(0, vb(a, 0x100, 256, 0), 0);
        return a.drawPrimitive(TRILIST, 0, 1);
    }],
    ["FFP DrawPrimitive past the end of the VB", INVALIDCALL, () => {
        const a = adapter(); a.setFVF(FVF_XYZ_DIFFUSE);
        a.setStreamSource(0, vb(a, 0x100, 16 * 3), 16);
        return a.drawPrimitive(TRILIST, 1, 1);
    }],
    ["FFP DrawPrimitive in range", D3D_OK, () => {
        const a = adapter(); a.setFVF(FVF_XYZ_DIFFUSE);
        a.setStreamSource(0, vb(a, 0x100, 16 * 3), 16);
        return a.drawPrimitive(TRILIST, 0, 1);
    }],
    ["FFP DrawIndexedPrimitive with no IB", INVALIDCALL, () => {
        const a = adapter(); a.setFVF(FVF_XYZ_DIFFUSE);
        a.setStreamSource(0, vb(a, 0x100, 16 * 8), 16);
        return a.drawIndexedPrimitive(TRILIST, 0, 3, 0, 1);
    }],
    ["FFP DrawIndexedPrimitive, vertex range past the VB", INVALIDCALL, () => {
        const a = adapter(); a.setFVF(FVF_XYZ_DIFFUSE);
        a.setStreamSource(0, vb(a, 0x100, 16 * 3), 16);
        a.setIndices(ib(a, 0x200, 64), 0);
        return a.drawIndexedPrimitive(TRILIST, 1, 3, 0, 1);
    }],
    ["FFP DrawIndexedPrimitive, index range past the IB", INVALIDCALL, () => {
        const a = adapter(); a.setFVF(FVF_XYZ_DIFFUSE);
        a.setStreamSource(0, vb(a, 0x100, 16 * 8), 16);
        a.setIndices(ib(a, 0x200, 6), 0);
        return a.drawIndexedPrimitive(TRILIST, 0, 3, 1, 1);
    }],
    ["FFP DrawIndexedPrimitive in range", D3D_OK, () => {
        const a = adapter(); a.setFVF(FVF_XYZ_DIFFUSE);
        a.setStreamSource(0, vb(a, 0x100, 16 * 8), 16);
        a.setIndices(ib(a, 0x200, 64), 0);
        return a.drawIndexedPrimitive(TRILIST, 0, 3, 0, 1);
    }],
    ["FFP DrawPrimitiveUP with no FVF", INVALIDCALL, () => {
        const a = adapter(); a.setFVF(0);
        return a.drawPrimitiveUP(TRILIST, 1, 0x8000, 16);
    }],
    ["FFP DrawIndexedPrimitiveUP with stride 0", INVALIDCALL, () => {
        const a = adapter(); a.setFVF(FVF_XYZ_DIFFUSE);
        return a.drawIndexedPrimitiveUP(TRILIST, 0, 3, 1, 0x9000, false, 0x8000, 0);
    }],
    ["FFP DrawIndexedPrimitiveUP", D3D_OK, () => {
        const a = adapter(); a.setFVF(FVF_XYZ_DIFFUSE);
        return a.drawIndexedPrimitiveUP(TRILIST, 0, 3, 1, 0x9000, false, 0x8000, 16);
    }],
    ["decl-only DrawPrimitive with stream 1 unbound", INVALIDCALL, () => {
        const a = declOnly(adapter());
        a.setStreamSource(0, vb(a, 0x100, 12 * 8), 12);
        return a.drawPrimitive(TRILIST, 0, 1);
    }],
    ["decl-only DrawPrimitive past the end of stream 1", INVALIDCALL, () => {
        const a = declOnly(adapter());
        a.setStreamSource(0, vb(a, 0x100, 12 * 8), 12);
        a.setStreamSource(1, vb(a, 0x110, 4 * 2), 4);
        return a.drawPrimitive(TRILIST, 0, 1);
    }],
    ["decl-only DrawPrimitive whose stream leaves guest memory", INVALIDCALL, () => {
        const a = declOnly(adapter());
        a.setStreamSource(0, vb(a, 0x100, 12 * 8, 0, mem.length - 12), 12);
        a.setStreamSource(1, vb(a, 0x110, 4 * 8), 4);
        return a.drawPrimitive(TRILIST, 0, 1);
    }],
    ["decl-only DrawPrimitive", D3D_OK, () => {
        const a = declOnly(adapter());
        a.setStreamSource(0, vb(a, 0x100, 12 * 8), 12);
        a.setStreamSource(1, vb(a, 0x110, 4 * 8), 4);
        return a.drawPrimitive(TRILIST, 0, 1);
    }],
    ["decl-only DrawIndexedPrimitive with no IB", INVALIDCALL, () => {
        const a = declOnly(adapter());
        a.setStreamSource(0, vb(a, 0x100, 12 * 8), 12);
        a.setStreamSource(1, vb(a, 0x110, 4 * 8), 4);
        return a.drawIndexedPrimitive(TRILIST, 0, 3, 0, 1);
    }],
    ["decl-only DrawIndexedPrimitive, IB storage outside guest memory", INVALIDCALL, () => {
        const a = declOnly(adapter());
        a.setStreamSource(0, vb(a, 0x100, 12 * 8), 12);
        a.setStreamSource(1, vb(a, 0x110, 4 * 8), 4);
        a.setIndices(ib(a, 0x200, 64, mem.length - 2), 0);
        return a.drawIndexedPrimitive(TRILIST, 0, 3, 0, 1);
    }],
    ["decl-only DrawIndexedPrimitive", D3D_OK, () => {
        const a = declOnly(adapter());
        a.setStreamSource(0, vb(a, 0x100, 12 * 8), 12);
        a.setStreamSource(1, vb(a, 0x110, 4 * 8), 4);
        a.setIndices(ib(a, 0x200, 64), 0);
        return a.drawIndexedPrimitive(TRILIST, 0, 3, 0, 1);
    }],
    ["decl-only DrawPrimitiveUP with stream 1 unbound", INVALIDCALL, () => {
        const a = declOnly(adapter());
        return a.drawPrimitiveUP(TRILIST, 1, 0x8000, 12);
    }],
    ["programmable DrawPrimitive with stream 1 unbound", INVALIDCALL, () => {
        const a = programmableTwoStream(adapter());
        a.setStreamSource(0, vb(a, 0x100, 12 * 8), 12);
        return a.drawPrimitive(TRILIST, 0, 1);
    }],
    ["programmable DrawPrimitive starting past the end of stream 1", INVALIDCALL, () => {
        const a = programmableTwoStream(adapter());
        a.setStreamSource(0, vb(a, 0x100, 12 * 8), 12);
        a.setStreamSource(1, vb(a, 0x110, 4 * 2), 4);
        return a.drawPrimitive(TRILIST, 2, 1);
    }],
    ["programmable DrawPrimitive", D3D_OK, () => {
        const a = programmableTwoStream(adapter());
        a.setStreamSource(0, vb(a, 0x100, 12 * 8), 12);
        a.setStreamSource(1, vb(a, 0x110, 4 * 8), 4);
        return a.drawPrimitive(TRILIST, 0, 1);
    }],
    ["programmable fan over an IB whose indices leave guest memory", INVALIDCALL, () => {
        const a = programmableTwoStream(adapter());
        a.setStreamSource(0, vb(a, 0x100, 12 * 8), 12);
        a.setStreamSource(1, vb(a, 0x110, 4 * 8), 4);
        a.setIndices(ib(a, 0x200, 64, mem.length - 4), 0);
        return a.drawIndexedPrimitive(TRIFAN, 0, 4, 0, 2);
    }],
    ["programmable fan over an IB", D3D_OK, () => {
        const a = programmableTwoStream(adapter());
        a.setStreamSource(0, vb(a, 0x100, 12 * 8), 12);
        a.setStreamSource(1, vb(a, 0x110, 4 * 8), 4);
        a.setIndices(ib(a, 0x200, 64), 0);
        return a.drawIndexedPrimitive(TRIFAN, 0, 4, 0, 2);
    }],
    ["programmable DrawIndexedPrimitiveUP fan whose indices leave guest memory", INVALIDCALL, () => {
        const a = programmableTwoStream(adapter());
        a.setStreamSource(1, vb(a, 0x110, 4 * 8), 4);
        return a.drawIndexedPrimitiveUP(TRIFAN, 0, 4, 2, mem.length - 2, false, 0x8000, 12);
    }],
];

describe("D3D8 draw answers come from CPU validation", () => {
    for (const [name, expected, run] of MATRIX) {
        test(name, () => {
            expect(run() >>> 0).toBe(expected);
        });
    }

    test("every refused draw still counts as a draw the guest issued", () => {
        const a = adapter(); a.setFVF(FVF_XYZ_DIFFUSE);
        expect(a.drawPrimitive(TRILIST, 0, 1) >>> 0).toBe(INVALIDCALL);
        expect(d3d8Census.drawPrimitive).toBe(1);
        expect(ffpDraws).toBe(0);
    });
});

describe("UP draws through a vertex shader take stream 0's layout from its declaration", () => {
    test("DrawPrimitiveUP and DrawIndexedPrimitiveUP with a shader handle bound draw", () => {
        const a = programmableTwoStream(adapter());
        a.setStreamSource(1, vb(a, 0x110, 4 * 8), 4);
        expect(a.getActiveVertexToken() & 1).toBe(1);
        expect(a.drawPrimitiveUP(TRILIST, 1, 0x8000, 12)).toBe(D3D_OK);
        expect(a.drawIndexedPrimitiveUP(TRILIST, 0, 3, 1, 0x9000, false, 0x8000, 12)).toBe(D3D_OK);
        expect(progDraws).toBe(2);
        expect(ffpDraws).toBe(0);
    });

    test("without the programmable link a shader handle still has no fixed-function layout", () => {
        const a = adapter();
        const { handle } = a.createVertexShader(TWO_STREAM_DECL, VS11);
        expect(a.setVertexShaderHandle(handle)).toBe(D3D_OK);
        expect(a.drawPrimitiveUP(TRILIST, 1, 0x8000, 12) >>> 0).toBe(INVALIDCALL);
        expect(a.drawIndexedPrimitiveUP(TRILIST, 0, 3, 1, 0x9000, false, 0x8000, 12) >>> 0).toBe(INVALIDCALL);
    });
});

describe("a GPU-side failure after validation answers D3D_OK and draws nothing", () => {
    test("no GPU device for the programmable upload", () => {
        const a = programmableTwoStream(adapter());
        a.setStreamSource(0, vb(a, 0x100, 12 * 8), 12);
        a.setStreamSource(1, vb(a, 0x110, 4 * 8), 4);
        a.setIndices(ib(a, 0x200, 64), 0);
        device = null;
        expect(a.drawPrimitive(TRILIST, 0, 1)).toBe(D3D_OK);
        expect(a.drawIndexedPrimitive(TRILIST, 0, 3, 0, 1)).toBe(D3D_OK);
        expect(a.drawIndexedPrimitive(TRIFAN, 0, 4, 0, 2)).toBe(D3D_OK);
        expect(progDraws).toBe(0);
        expect(d3d8Census.drawPrimitive + d3d8Census.drawIndexedPrimitive).toBe(3);
    });

    test("no pipeline for the programmable draw", () => {
        const a = programmableTwoStream(adapter());
        a.setStreamSource(0, vb(a, 0x100, 12 * 8), 12);
        a.setStreamSource(1, vb(a, 0x110, 4 * 8), 4);
        a.setIndices(ib(a, 0x200, 64), 0);
        pipelineId = -1;
        expect(a.drawPrimitive(TRILIST, 0, 1)).toBe(D3D_OK);
        expect(a.drawIndexedPrimitive(TRIFAN, 0, 4, 0, 2)).toBe(D3D_OK);
        expect(a.drawPrimitiveUP(TRILIST, 1, 0x8000, 12)).toBe(D3D_OK);
        expect(progDraws).toBe(0);
    });
});

test("rebinding a declaration matches a fresh mapping and preserves prior draw snapshots", () => {
    function run(reuse: boolean) {
        resetD3D8Census();
        const start = ffpDraws;
        const a = declOnly(adapter());
        const vs = a.shaders.getActiveVs()!;
        const mapping = vs.ffpMapping;
        expect(mapping?.interleave?.length).toBe(2);
        a.setFVF(FVF_XYZ_DIFFUSE);
        a.setStreamSource(0, vb(a, 0x910, 16 * 12), 16);
        expect(a.drawPrimitive(TRILIST, 0, 1)).toBe(D3D_OK);
        const before = a.getFrameSnapshot();
        if (!reuse) delete vs.ffpMapping;
        expect(a.setVertexShaderHandle(vs.guestHandle)).toBe(D3D_OK);
        expect(a.shaders.getActiveVs()!.ffpMapping === mapping).toBe(reuse);
        expect(a.drawPrimitive(TRILIST, 0, 2) >>> 0).toBe(INVALIDCALL);
        expect(before.lastDraw?.numVerts).toBe(3);
        expect(a.getFrameSnapshot().lastDraw?.numVerts).toBe(6);
        a.setStreamSource(1, vb(a, 0x920, 4 * 6), 4);
        expect(a.drawPrimitive(TRILIST, 0, 2)).toBe(D3D_OK);
        expect(a.getFrameSnapshot().drawCalls).toBe(3);
        expect(a.drawOutcomes).toEqual({ refused: 1, rendered: 2 });
        expect(ffpDraws - start).toBe(2);
        return { ...d3d8Census, ...a.drawOutcomes, encodedByStub: ffpDraws - start };
    }
    expect(run(true)).toEqual(run(false));
});
