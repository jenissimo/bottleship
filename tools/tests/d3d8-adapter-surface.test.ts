/**
 * The adapter methods that replaced module writes into D3D8DeviceAdapter state
 * (tools/validate-d3d8-adapter-surface.ts) do what the writes did: buffer registration and
 * retirement, the shader facade over captured tokens and constant bits, scene brackets.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { D3D8DeviceAdapter } from "../../src/worker/backends/webgpu/d3d8/d3d8-device-adapter";
import { createStateExports } from "../../src/worker/modules/d3d8/state";
import { devices } from "../../src/worker/modules/d3d8/shared-state";

const DEVICE = 0xd8a0;
let mem: Uint8Array, next: number, frees: number[], oldMem: unknown;
let systemSpy: { mockRestore(): void } | null = null;
let adapter: D3D8DeviceAdapter;
const api = createStateExports();

beforeEach(() => {
    mem = new Uint8Array(0x10000); next = 0x4000; frees = [];
    oldMem = (Mem as unknown as { memoryGetter: unknown }).memoryGetter;
    Mem.bind(() => mem);
    const fakeSystem = {
        process: {
            getCurrentMemory: () => mem,
            memory: {
                alloc: (size: number) => { const p = next; next += (size + 15) & ~15; return p; },
                free: (p: number) => { frees.push(p); },
            },
        },
    };
    systemSpy = spyOn(System, "getInstance").mockReturnValue(fakeSystem as unknown as System);
    adapter = new D3D8DeviceAdapter({ setFfpFilterVocabulary() {}, flush() {} } as never, 64, 32);
    devices.set(DEVICE, adapter);
});

afterEach(() => {
    devices.delete(DEVICE);
    systemSpy?.mockRestore();
    Mem.bind(oldMem as never);
});

test("a registered buffer is whole-dirty, and its final retirement frees its guest storage", () => {
    const guestPtr = adapter.allocateResourceStorage(256);
    expect(guestPtr).toBeGreaterThan(0);
    adapter.registerVertexBuffer(0x900, guestPtr, 256, 0x142, 8, 0);
    expect(adapter.vbData.get(0x900)).toMatchObject({ guestPtr, size: 256, fvf: 0x142, usage: 8, pool: 0 });
    expect((adapter as unknown as { vbDirty: Map<number, unknown> }).vbDirty.get(0x900)).toEqual({ start: 0, end: 256 });

    adapter.addBufferInternalRef("vb", 0x900);
    expect(adapter.bufferUnreferenced("vb", 0x900)).toBe(false);
    expect(adapter.dropBufferInternalRef("vb", 0x900)).toBe(true);
    expect(adapter.bufferUnreferenced("vb", 0x900)).toBe(true);
    expect(adapter.dropBufferInternalRef("vb", 0x901)).toBe(false);

    adapter.streamSources[0].vb = 0x900;
    adapter.destroyBuffer("vb", 0x900);
    expect(adapter.vbData.has(0x900)).toBe(false);
    expect(adapter.streamSources[0].vb).toBe(0);
    expect(frees).toEqual([guestPtr]);
});

test("SetVertexShaderConstant lands the guest's bits exactly, NaN payloads included", () => {
    const view = new DataView(mem.buffer);
    const bits = [0x7fc00001, 0x3f800000, 0xffa00000, 0x00000001, 0x40000000, 0, 0x80000000, 0x7f800000];
    bits.forEach((b, i) => view.setUint32(0x200 + i * 4, b, true));
    expect(api.IDirect3DDevice8_SetVertexShaderConstant!({} as never, mem, [DEVICE, 3, 0x200, 2])).toBe(0);
    const bank = new Uint32Array(adapter.shaders.vsConstants.buffer);
    expect(Array.from(bank.subarray(12, 20))).toEqual(bits);
    // Out of the register file, or out of guest memory: refused, nothing written.
    expect(api.IDirect3DDevice8_SetVertexShaderConstant!({} as never, mem, [DEVICE, 95, 0x200, 2])).toBe(0x8876086c);
    expect(api.IDirect3DDevice8_SetVertexShaderConstant!({} as never, mem, [DEVICE, 0, 0xfff8, 2])).toBe(0x8876086c);
});

test("CreateVertexShader / CreatePixelShader compile from tokens captured at the call", () => {
    const view = new DataView(mem.buffer);
    const decl = [0x20000000, 0x40020000, 0xffffffff];       // STREAM(0), REG(0, FLOAT3), END
    decl.forEach((t, i) => view.setUint32(0x300 + i * 4, t >>> 0, true));
    expect(api.IDirect3DDevice8_CreateVertexShader!({} as never, mem, [DEVICE, 0x300, 0, 0x380, 0])).toBe(0);
    const handle = view.getUint32(0x380, true);
    expect(handle & 1).toBe(1);
    expect(adapter.shaders.getVsObject(handle)?.declStride).toBe(12);
    expect(api.IDirect3DDevice8_CreateVertexShader!({} as never, mem, [DEVICE, 0, 0, 0x384, 0])).toBe(0x8876086c);
    expect(api.IDirect3DDevice8_CreatePixelShader!({} as never, mem, [DEVICE, 0, 0x388])).toBe(0x8876086c);
});

test("surfaces are named by COM id: aliases follow a texture and the live back buffer", () => {
    const tex = adapter.registerTexture(0x500, { width: 16, height: 16, format: 21, renderTarget: true }, 0);
    adapter.registerSurfaceAlias(0x510, 0x500);
    adapter.registerSurfaceAlias(0x520, D3D8DeviceAdapter.BACK_BUFFER_ID);
    const image = adapter.registerSurface(0x530, { width: 4, height: 4, format: 21, renderTarget: false }, 0x6000);
    expect(adapter.surfaceById(0x510)).toBe(tex);
    expect(adapter.surfaceById(0x500)).toBe(tex);
    expect(adapter.surfaceById(0x530)).toBe(image);
    expect(image.surfacePtr).toBe(0x6000);
    const before = adapter.renderTarget;
    expect(adapter.surfaceById(0x520)).toBe(before);

    adapter.setRenderTargetOverride(0x510);
    expect(adapter.activeRenderTarget).toBe(tex);
    expect(adapter.viewport).toMatchObject({ width: 16, height: 16 });
    adapter.setRenderTargetOverride(0x530);                    // not a render target: back buffer
    expect(adapter.activeRenderTarget).toBe(before);
    adapter.setRenderTargetOverride(0x510);
    adapter.setRenderTargetOverride(0x520);
    expect(adapter.activeRenderTarget).toBe(before);

    adapter.releaseSurface(0x530);
    expect(adapter.surfaceById(0x530)).toBeNull();
    adapter.releaseTexture(0x500);
    expect(adapter.surfaceById(0x510)).toBeNull();
});

test("BeginScene forces the viewport valid for the back buffer; SetViewport goes through the adapter", () => {
    adapter.setViewportValues({ x: 0, y: 0, width: 4096, height: 4096, minZ: 0, maxZ: 1 });
    adapter.beginScene();
    expect(adapter.viewport.width).toBeLessThanOrEqual(64);
    expect(adapter.viewport.height).toBeLessThanOrEqual(32);
    adapter.setDepthStencilSurfacePtr(0x1234);
    expect(adapter.depthStencilSurfacePtr).toBe(0x1234);
    adapter.setPresentWindow(0x10010);
    expect(adapter.presentWindow).toBe(0x10010);
});
