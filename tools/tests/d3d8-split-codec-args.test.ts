/**
 * Every D3D8DeviceAdapter method a split stream records (D3D8-PROFILE-DRAFT.md section 6's
 * RECORDED list, under the names R2/R3 gave them) takes arguments the split codec carries:
 * numbers, plain objects, small typed arrays, COM ids — never a surface object, a device or
 * a view of guest memory. A method that grew such a parameter could not be replayed on a
 * render twin, so the codec is the judge here, fed the shapes the modules actually pass.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { D3D8DeviceAdapter } from "../../src/worker/backends/webgpu/d3d8/d3d8-device-adapter";
import { SplitEncoder, SPLIT_MAX_TYPED_BYTES } from "../../src/worker/render/split/codec";
import { createPresentRegion } from "../../src/worker/backends/webgpu/shared/present-region";
import { createDefaultMaterial } from "../../src/worker/modules/ddraw/d3d/types";
import { blankD3DLight } from "../../src/worker/modules/d3d8/state";
import { readD3D8ResetParams } from "../../src/worker/modules/d3d8/device-lifecycle";
import { createTextureSurface } from "../../src/worker/backends/webgpu/shared/surface-factory";

const TEX = 0x9000, SURF = 0x9100, VB = 0x9200;
const surfaceDesc = { width: 64, height: 32, format: 21, renderTarget: false };

/** Arguments in the shapes the D3D8 modules pass them, per recorded method. */
function recordedSamples(): Record<string, unknown[]> {
    const mem = new Uint8Array(256);
    new DataView(mem.buffer).setUint32(16, 640, true);
    const region = createPresentRegion();
    region.hasSrc = true;
    return {
        setWindowed: [true],
        beginScene: [],
        endScene: [],
        setViewportValues: [{ x: 0, y: 0, width: 640, height: 480, minZ: 0, maxZ: 1 }],
        setRenderState: [27, 1],
        setTextureStageState: [0, 1, 4],
        setTransform: [256, new Float32Array(16)],
        multiplyTransform: [256, new Float32Array(16)],
        setTextureByPtr: [0, TEX],
        invalidateTextureComPtr: [TEX],
        clearTextureBindings: [],
        setStreamSource: [0, VB, 32],
        setIndices: [0, 0],
        setFVF: [0x142],
        setVertexShaderHandle: [3],
        setPixelShader: [0],
        setMaterial: [createDefaultMaterial()],
        setLight: [0, blankD3DLight()],
        lightEnable: [0, true],
        setClipPlane: [0, new Float32Array(4)],
        setPaletteEntries: [0, new Uint32Array(256)],
        setCurrentTexturePalette: [0],
        setRenderTargetOverride: [SURF],
        setDepthStencilSurfacePtr: [SURF],
        setPresentWindow: [0x10010],
        applyPresentMultiSampleType: [0],
        setPresentationInterval: [1],
        reset: [readD3D8ResetParams(mem, 0x10)],
        recordStateBlock: [{ op: "transform", state: 2, matrix: new Float32Array(16) }],
        beginStateBlock: [],
        endStateBlock: [],
        applyStateBlock: [1],
        captureStateBlock: [1],
        createStateBlock: [1],
        deleteStateBlock: [1],
        clearBufferReferences: [],
        createVertexShader: [Uint32Array.of(0x20000000, 0x40020000, 0xffffffff), null],
        createPixelShader: [Uint32Array.of(0xffff0101, 0x0000ffff)],
        deleteVertexShader: [3],
        deletePixelShader: [5],
        setVertexShaderConstant: [0, 2, new Uint32Array(8)],
        setPixelShaderConstant: [0, 2, new Uint32Array(8)],
        allocateResourceStorage: [256],
        registerVertexBuffer: [VB, 0x4000, 256, 0x142, 8, 0],
        registerIndexBuffer: [VB + 4, 0x5000, 128, 101, 8, 0],
        addBufferInternalRef: ["vb", VB],
        dropBufferInternalRef: ["vb", VB],
        destroyBuffer: ["vb", VB],
        registerTexture: [TEX, surfaceDesc, 0x6000],
        attachTextureLevel: [TEX, 1, SURF],
        setTextureLod: [TEX, 1],
        releaseTexture: [TEX],
        registerSurface: [SURF, surfaceDesc, 0x7000],
        registerSurfaceAlias: [SURF + 4, D3D8DeviceAdapter.BACK_BUFFER_ID],
        releaseSurface: [SURF],
        ensureSurfaceGuestStorage: [SURF],
        markBufferDirty: ["vb", VB, 0, 64, 256, 0x2000],
        unlockGeometryBuffer: ["vb", VB],
        noteTextureCpuWrite: [SURF],
        noteRenderSurfaceCpuWrite: [SURF],
        markSurfaceWritten: [SURF],
        drawPrimitive: [4, 0, 1],
        drawPrimitiveUP: [4, 1, 0x8000, 32],
        drawIndexedPrimitive: [4, 0, 3, 0, 1],
        drawIndexedPrimitiveUP: [4, 0, 3, 1, 0x8100, false, 0x8000, 32],
        clear: [1, 0xff000000, 1, 0, [{ x1: 0, y1: 0, x2: 8, y2: 8 }]],
        present: [region],
        getFrontBuffer: [SURF, 0, 0],
        readbackSurface: [SURF, { left: 0, top: 0, right: 8, bottom: 8 },
            { ptr: 0x7000, pitch: 256, format: createTextureSurface(8, 8, 21).format, opaque: true }],
    };
}

let systemSpy: { mockRestore(): void } | null = null;
beforeEach(() => {
    const mem = new Uint8Array(0x1000);
    systemSpy = spyOn(System, "getInstance").mockReturnValue({
        process: { getCurrentMemory: () => mem, memory: { alloc: () => 0x100, free() {} } },
    } as unknown as System);
});
afterEach(() => { systemSpy?.mockRestore(); });

/** A surface state is a plain object the codec would copy whole while it holds no GPU
 *  object yet; it is refused by shape, not by class. */
function holdsSurfaceState(value: unknown, depth = 0): boolean {
    if (value === null || typeof value !== "object" || ArrayBuffer.isView(value) || depth > 4) return false;
    if ("surfaceType" in value) return true;
    return Object.values(value).some((v) => holdsSurfaceState(v, depth + 1));
}

/** The parameter names in a method's source: a guest-memory view is spelled `mem`. */
function parameterNames(fn: Function): string[] {
    const src = fn.toString();
    const open = src.indexOf("("), close = src.indexOf(")", open);
    return src.slice(open + 1, close).split(",").map((p) => p.split("=")[0]!.trim()).filter(Boolean);
}

describe("D3D8 recorded methods carry codec-encodable arguments", () => {
    const samples = recordedSamples();
    const adapter = (() => {
        const s = spyOn(System, "getInstance").mockReturnValue({ process: null } as unknown as System);
        try { return new D3D8DeviceAdapter({ setFfpFilterVocabulary() {} } as never, 8, 8); } finally { s.mockRestore(); }
    })();
    const methods = adapter as unknown as Record<string, Function>;

    for (const [name, args] of Object.entries(samples)) {
        test(name, () => {
            expect(typeof methods[name]).toBe("function");
            const params = parameterNames(methods[name]!);
            expect(params.filter((p) => /^mem$|memory/i.test(p))).toEqual([]);
            expect(args.length).toBeGreaterThanOrEqual(methods[name]!.length);
            expect(args.length).toBeLessThanOrEqual(params.length);
            expect(holdsSurfaceState(args)).toBe(false);
            const enc = new SplitEncoder({ idOf: () => undefined, twinOf: () => undefined });
            expect(() => enc.value(args)).not.toThrow();
        });
    }

    test("what the checks refuse: a surface (by shape, or by its GPU texture) and a guest-memory view", () => {
        const enc = new SplitEncoder({ idOf: () => undefined, twinOf: () => undefined });
        expect(holdsSurfaceState([0, adapter.renderTarget])).toBe(true);
        class FakeGpuTexture {}
        adapter.renderTarget.gpuTexture = new FakeGpuTexture() as unknown as GPUTexture;
        expect(() => enc.value([0, adapter.renderTarget])).toThrow(/instance/);
        const guest = { byteLength: SPLIT_MAX_TYPED_BYTES + 1 };
        expect(() => enc.value([new Uint8Array(new ArrayBuffer(guest.byteLength))])).toThrow(/guest memory/);
    });
});
