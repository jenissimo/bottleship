/**
 * D3DRS_ZENABLE is the one Direct3D 8 render state whose default the present parameters
 * decide: D3DZB_TRUE with an automatic depth-stencil buffer, D3DZB_FALSE without.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { resetComMemory } from "../../src/worker/core/com/com-memory";
import { forgetLossTrackedDevice } from "../../src/worker/core/gpu/gpu-device-loss-contract";
import { D3D8DeviceAdapter } from "../../src/worker/backends/webgpu/d3d8/d3d8-device-adapter";
import { D3D8TwinArena } from "../../src/worker/backends/webgpu/d3d8/d3d8-twin-arena";
import { attachD3D8Split, d3d8SplitAudit, splitFrontExecutor } from "../../src/worker/modules/d3d8/split";
import { resetSplitStreamForTests } from "../../src/worker/render/split/stream";
import { bindAutoDepthStencil } from "../../src/worker/modules/d3d8/device-lifecycle";
import { createFactoryExports } from "../../src/worker/modules/d3d8/factory";
import { createStateExports } from "../../src/worker/modules/d3d8/state";
import {
    createComObject, deviceBoundDepthStencil, devices, resetD3D8SharedState,
} from "../../src/worker/modules/d3d8/shared-state";
import { FakeGpu, fakeSplitDispatcher, installProcess, scopeRigToFile } from "./helpers/d3d9-savestate-rig";
import { preserveGlobals } from "./helpers/scoped-globals";

const D3DRS_ZENABLE = 7;
const PP = 0x200, OUT = 0x300;

scopeRigToFile();
preserveGlobals("__noComTrap", "d3d8DiagDraws", "d3d8LogCheckFormat");

let mem: Uint8Array;
let view: DataView;

/** The shared DirectDraw executor, which a Direct3D 8 device without a twin draws through. */
const executor = () => ({
    setFfpFilterVocabulary() {}, setWaitingDraws() {}, setGuestRequestedMsaa() {}, setBytesSource() {}, flush() {}, invalidateSurfaceCache() {},
});

beforeEach(() => {
    (globalThis as { __noComTrap?: boolean }).__noComTrap = true;
    resetSplitStreamForTests();
    resetComMemory();
    mem = new Uint8Array(0x40000);
    view = new DataView(mem.buffer);
    const arena = { next: 0x1000 };
    installProcess(mem, arena, new FakeGpu());
    const bump = (size: number): number => { const at = arena.next; arena.next += (size + 15) & ~15; return at; };
    const ddraw = { context: { executor: executor() } };
    Object.assign(System.getInstance().process!, {
        getModule: (name: string) => (name === "ddraw" ? ddraw : undefined),
        thunkGenerator: {
            generateStubDll: (_dll: string, methods: Array<{ name: string }>) => ({
                baseAddress: bump(16), stubCode: new Uint8Array(0),
                exportTable: new Map(methods.map((m) => [m.name.toLowerCase(), 0x100])),
            }),
            allocateVTableMemory: bump,
        },
    });
});

afterEach(() => {
    for (const ptr of devices.keys()) forgetLossTrackedDevice(ptr);
    resetD3D8SharedState();
    resetSplitStreamForTests();
});

function presentParams(depth: boolean): void {
    mem.fill(0, PP, PP + 52);
    view.setUint32(PP + 0, 64, true);
    view.setUint32(PP + 4, 48, true);
    view.setUint32(PP + 8, 22, true);
    view.setUint32(PP + 20, 1, true);
    view.setUint32(PP + 28, 1, true);
    view.setUint32(PP + 32, depth ? 1 : 0, true);
    view.setUint32(PP + 36, depth ? 75 : 0, true);
}

const state = createStateExports();
const call = (name: string, ...args: number[]) => state[name]!({} as never, mem, args as never);

function reset(devicePtr: number, depth: boolean): void {
    presentParams(depth);
    expect(call("IDirect3DDevice8_Reset", devicePtr, PP)).toBe(0);
    expect(deviceBoundDepthStencil.has(devicePtr)).toBe(depth);
}

function zenable(devicePtr: number): number {
    expect(call("IDirect3DDevice8_GetRenderState", devicePtr, D3DRS_ZENABLE, OUT)).toBe(0);
    return view.getUint32(OUT, true);
}

test.each([[false, 0], [true, 1]] as const)("CreateDevice with EnableAutoDepthStencil=%p gives %i", async (depth, expected) => {
    presentParams(depth);
    expect(await createFactoryExports().IDirect3D8_CreateDevice!({} as never, mem, [0, 0, 1, 0, 0x20, PP, OUT])).toBe(0);
    const devicePtr = view.getUint32(OUT, true);
    expect(deviceBoundDepthStencil.has(devicePtr)).toBe(depth);
    expect(zenable(devicePtr)).toBe(expected);
});

describe.each([["one device", false], ["split device", true]] as const)("D3DRS_ZENABLE default, %s", (_name, split) => {
    /** What CreateDevice leaves behind, with the executors stubbed. */
    function newDevice(depth: boolean): number {
        const device = new D3D8DeviceAdapter(
            split ? splitFrontExecutor() : executor() as never, 64, 48, undefined, split ? "front" : "both");
        if (split) {
            const twin = new D3D8DeviceAdapter(executor() as never, 64, 48, undefined, "render");
            twin.useTwinArena(new D3D8TwinArena());
            expect(attachD3D8Split(device, twin, fakeSplitDispatcher().dispatcher as never)).toBe(true);
        }
        const devicePtr = createComObject(0x100);
        devices.set(devicePtr, device);
        presentParams(depth);
        bindAutoDepthStencil(devicePtr, mem, PP);
        return devicePtr;
    }

    /** The guest's answer, which the render twin must share. */
    function settled(devicePtr: number): number {
        const value = zenable(devicePtr);
        const device = devices.get(devicePtr)!;
        if (split) {
            expect(d3d8SplitAudit([device])).toMatchObject({ devices: 1, differences: [] });
            expect(device.renderTwin!.getRenderState(D3DRS_ZENABLE)).toBe(value);
        }
        return value;
    }

    test.each([[false, 0], [true, 1]] as const)("a new device with EnableAutoDepthStencil=%p starts at %i", (depth, expected) => {
        expect(settled(newDevice(depth))).toBe(expected);
    });

    test("Reset takes it from the new present parameters, not from what the app last set", () => {
        const devicePtr = newDevice(true);
        call("IDirect3DDevice8_SetRenderState", devicePtr, D3DRS_ZENABLE, 1);
        reset(devicePtr, false);
        expect(settled(devicePtr)).toBe(0);
        reset(devicePtr, true);
        expect(settled(devicePtr)).toBe(1);
    });
});
