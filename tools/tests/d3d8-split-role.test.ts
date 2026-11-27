/**
 * D3D8DeviceAdapter carries the split engine's device contract (render/split/types.ts
 * SplitDevice): a role, the twin link and the front's answer, guest allocations the twin
 * adopts instead of making, and the level-0 shadow a front fetches. Role "both" is the
 * single device and must behave exactly as an adapter that never heard of the split.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { D3D8DeviceAdapter } from "../../src/worker/backends/webgpu/d3d8/d3d8-device-adapter";
import { RemoteGpuLifecycle } from "../../src/worker/render/split/remote-state";
import { createTextureSurface } from "../../src/worker/backends/webgpu/shared/surface-factory";

const D3DFMT_A8R8G8B8 = 21;

let mem: Uint8Array, next: number, allocs: number[], frees: number[];
let systemSpy: { mockRestore(): void } | null = null;

function stubRenderer() {
    return { setFfpFilterVocabulary() {}, clear() {}, flush() {}, setGuestRequestedMsaa() {} };
}

function makeAdapter(): D3D8DeviceAdapter {
    return new D3D8DeviceAdapter(stubRenderer() as never, 8, 8);
}

/** Private members reached the way the engine's own tests reach D3D9's. */
type Internals = {
    guestAlloc(bytes: number): number;
    guestFree(ptr: number): void;
    vbGpuBuffers: Map<number, unknown>;
};
const internals = (a: D3D8DeviceAdapter) => a as unknown as Internals;

beforeEach(() => {
    mem = new Uint8Array(0x10000); next = 0x1000; allocs = []; frees = [];
    const fakeSystem = {
        process: {
            getCurrentMemory: () => mem,
            memory: {
                alloc: (size: number) => { const p = next; next += (size + 15) & ~15; allocs.push(p); return p; },
                free: (p: number) => { frees.push(p); },
            },
        },
    };
    systemSpy = spyOn(System, "getInstance").mockReturnValue(fakeSystem as unknown as System);
});

afterEach(() => { systemSpy?.mockRestore(); });

describe("D3D8DeviceAdapter split fields", () => {
    test("a new adapter is the single device, with no twin and nothing to adopt", () => {
        const a = makeAdapter();
        expect(a.role).toBe("both");
        expect(a.renderTwin).toBeNull();
        expect(a.splitFrontResult).toBeUndefined();
        expect(a.splitFramesRemote).toBe(false);
        expect(a.splitPresentGate).toBeNull();
        expect(a.splitFetchTexture).toBeNull();
        expect(a.getSplitLossSource()).toBeNull();
        expect(typeof a.adoptSplitLossSource).toBe("function");
        expect(typeof a.copyTextureShadow).toBe("function");
    });

    test("guest allocations: both and front allocate and free; the twin adopts the front's answer", () => {
        for (const role of ["both", "front"] as const) {
            const a = makeAdapter();
            a.role = role;
            const p = internals(a).guestAlloc(64);
            expect(allocs).toContain(p);
            internals(a).guestFree(p);
            expect(frees).toContain(p);
        }
        allocs = []; frees = [];
        const twin = makeAdapter();
        twin.role = "render";
        twin.splitFrontResult = 0x4440;
        expect(internals(twin).guestAlloc(64)).toBe(0x4440);
        twin.splitFrontResult = { ptr: 0x5550, hr: 0 };
        expect(internals(twin).guestAlloc(64)).toBe(0x5550);
        twin.splitFrontResult = undefined;
        expect(() => internals(twin).guestAlloc(64)).toThrow(/no front allocation/);
        internals(twin).guestFree(0x4440);
        expect(allocs).toEqual([]);
        expect(frees).toEqual([]);
    });

    test("copyTextureShadow copies a texture's level-0 guest bytes and nothing else", () => {
        const a = makeAdapter();
        const tex = createTextureSurface(4, 2, D3DFMT_A8R8G8B8);
        tex.surfacePtr = 0x2000;
        for (let i = 0; i < 32; i++) mem[0x2000 + i] = i + 1;
        mem[0x2000 + 32] = 0xee;
        a.texSurfaces.set(0x77, tex);
        const shadow = a.copyTextureShadow(0x77)!;
        expect(Array.from(shadow)).toEqual(Array.from({ length: 32 }, (_, i) => i + 1));
        mem[0x2000] = 0x99;
        expect(shadow[0]).toBe(1);
        expect(a.copyTextureShadow(0x78)).toBeNull();
    });

    test("an adopted render-worker loss source replaces the local device observer", () => {
        const a = makeAdapter();
        const source = new RemoteGpuLifecycle();
        internals(a).vbGpuBuffers.set(1, {});
        a.adoptSplitLossSource(source);
        expect(a.getSplitLossSource()).toBe(source);
        source.apply("lost", 1);
        expect(internals(a).vbGpuBuffers.size).toBe(0);
    });
});
