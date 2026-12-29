/**
 * IDirect3DTexture2::Load skips the copy when the source has not changed since the last one.
 * A source that something else than Lock and Unlock wrote to has changed too.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { DDSCAPS_SYSTEMMEMORY, DDSCAPS_TEXTURE } from "../../src/worker/modules/ddraw/constants";
import type { DirectDrawSurfaceState } from "../../src/worker/modules/ddraw/com-objects";
import { createDeviceExports } from "../../src/worker/modules/ddraw/d3d/device-impl";
import { createTextureExports } from "../../src/worker/modules/ddraw/d3d/texture-impl";
import { setAuthorityCpu, setAuthorityGpu } from "../../src/worker/modules/ddraw/surface-sync";

const BYTES = 16, DEVICE = 0x2000;
const system = System.getInstance() as unknown as Record<string, unknown>;
let saved: Record<string, unknown>;
beforeEach(() => { saved = { process: system.process, gdiContext: system.gdiContext }; });
afterEach(() => { Object.assign(system, saved); });

function scene() {
    const mem = new Uint8Array(0x4000), objects = new Map<number, unknown>([[DEVICE, { getState: () => ({}) }]]);
    system.process = { getCurrentMemory: () => mem };
    system.gdiContext = { getHDCBySurface: () => 0, isDirty: () => false, clearDirty: () => undefined };
    const texture = (address: number, value: number) => {
        const state = {
            surfaceType: "render_surface", mode: "CPU", width: 2, height: 2, pitch: 8, surfacePtr: address,
            caps: DDSCAPS_TEXTURE | DDSCAPS_SYSTEMMEMORY, version: 1, lastUploadVersion: 1, writeGeneration: 0, gpuDirty: false,
            format: { flags: 0, bpp: 32, rMask: 0xff0000, gMask: 0xff00, bMask: 0xff, aMask: 0xff000000 },
        } as unknown as DirectDrawSurfaceState;
        mem.fill(value, address, address + BYTES);
        objects.set(address, { getState: () => state, getSurfaceAddr: () => address });
        return state;
    };
    const context = {
        resourceProvider: { getComObjectByAddress: (address: number) => objects.get(address) ?? null },
        executor: null, deferredUploadManager: null, textureHandles: new Map(), textures: new Map(), surfaces: [],
    } as never;
    const manager = { registerPersistent: () => undefined, resolveToSurface: (address: number) => objects.get(address) ?? null } as never;
    const table = { ...createTextureExports(context, manager), ...createDeviceExports(context, manager, {} as never) };
    return { mem, texture, call: (name: string, ...args: number[]) => table[name]!({} as never, mem, args) };
}

const [TARGET, SOURCE, OTHER] = [0x1000, 0x1100, 0x1200];
const writers: Array<[string, (s: ReturnType<typeof scene>, source: DirectDrawSurfaceState) => void]> = [
    ["IDirect3DDevice7::Load", s => { s.call("IDirect3DDevice7_Load", DEVICE, SOURCE, 0, OTHER, 0, 0); }],
    ["Blt or ReleaseDC, on the CPU", (s, source) => { s.mem.fill(0x22, SOURCE, SOURCE + BYTES); setAuthorityCpu(source); }],
    ["Blt or ReleaseDC, on the GPU", (s, source) => { s.mem.fill(0x22, SOURCE, SOURCE + BYTES); setAuthorityGpu(source); }],
];
for (const [name, write] of writers) {
    test(`a source written by ${name} is copied again`, () => {
        const s = scene(), source = s.texture(SOURCE, 0x11);
        s.texture(TARGET, 0);
        s.texture(OTHER, 0x22);
        s.call("IDirect3DTexture2_Load", TARGET, SOURCE);
        expect(s.mem[TARGET]).toBe(0x11);
        write(s, source);
        s.call("IDirect3DTexture2_Load", TARGET, SOURCE);
        expect(s.mem[TARGET]).toBe(0x22);
    });
}

test("an unchanged source is not", () => {
    const s = scene();
    s.texture(SOURCE, 0x11);
    s.texture(TARGET, 0);
    s.call("IDirect3DTexture2_Load", TARGET, SOURCE);
    s.mem[TARGET] = 0x33;
    s.call("IDirect3DTexture2_Load", TARGET, SOURCE);
    expect(s.mem[TARGET]).toBe(0x33);
});
