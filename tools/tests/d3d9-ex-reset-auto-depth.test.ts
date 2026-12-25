/**
 * Reset and ResetEx of a Direct3D 9Ex device redeclare the implicit swap chain, and the
 * automatic depth-stencil surface with it, but lose no state: D3DRS_ZENABLE stays what the
 * application set, where a plain Direct3D 9 Reset takes it from the present parameters.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { devices, resetD3D9SharedState } from "../../src/worker/modules/d3d9/shared-state";
import { deviceBoundDepthStencil } from "../../src/worker/modules/d3d9/resource-registry";
import { resetSwapChainRegistry } from "../../src/worker/modules/d3d9/swapchain";
import { d3d9SplitFlush } from "../../src/worker/modules/d3d9/split";
import { getD3D9MsaaCapabilityContract, setD3D9MsaaCapabilityContract } from "../../src/worker/backends/webgpu/d3d9/multisample";
import type { D3D9Device } from "../../src/worker/backends/webgpu/d3d9/d3d9-device";
import { makeRig, scopeRigToFile, writePresentParams, type Rig } from "./helpers/d3d9-savestate-rig";

const D3DERR_NOTFOUND = 0x88760866;
const D3DERR_NOTAVAILABLE = 0x8876086a;
const D3DRS_ZENABLE = 7;
const D3DRS_ZFUNC = 23;
const PP = 0x4400, OUT = 0x4500, DESC = 0x4600;

scopeRigToFile();

describe.each([
    ["ResetEx", "one device", false], ["ResetEx", "split device", true],
    ["Reset", "one device", false], ["Reset", "split device", true],
] as const)("IDirect3DDevice9Ex::%s, %s", (method, _name, split) => {
    let rig: Rig;
    const msaa = getD3D9MsaaCapabilityContract();

    afterEach(() => {
        rig.off();
        setD3D9MsaaCapabilityContract(msaa);
        resetD3D9SharedState();
        resetSwapChainRegistry();
    });

    function presentParams(depth: boolean, width = 64, height = 48, multiSampleType = 0): void {
        writePresentParams(rig.mem, PP, width, height, depth);
        new DataView(rig.mem.buffer).setUint32(PP + 16, multiSampleType, true);
    }

    async function createExDevice(depth: boolean): Promise<void> {
        rig = await makeRig({ split, device: false });
        expect(await rig.call("Direct3DCreate9Ex", 32, OUT)).toBe(0);
        presentParams(depth);
        expect(await rig.call("IDirect3D9Ex_CreateDeviceEx", rig.u32(OUT), 0, 1, 0x5000, 0x40, PP, 0, OUT)).toBe(0);
        rig.devicePtr = rig.u32(OUT);
        rig.device = devices.get(rig.devicePtr)!;
        if (split) expect(rig.device.renderTwin).not.toBeNull();
    }

    const reset = (): number | Promise<number> => rig.call(`IDirect3DDevice9Ex_${method}`, rig.devicePtr, PP, 0);

    /** Both halves of a split device after the queue drained; the device itself otherwise. */
    function instances(): D3D9Device[] {
        if (!split) return [rig.device];
        d3d9SplitFlush();
        return [rig.device, rig.device.renderTwin!];
    }

    async function renderState(state: number): Promise<number> {
        expect(await rig.call("IDirect3DDevice9Ex_GetRenderState", rig.devicePtr, state, OUT)).toBe(0);
        for (const device of instances()) expect(device.getRenderState(state)).toBe(rig.u32(OUT));
        return rig.u32(OUT);
    }

    /** The bound surface as the guest sees it, checked against the backend's attachment. */
    async function depthStencil(): Promise<{ ptr: number; width: number; height: number; multiSampleType: number }> {
        expect(await rig.call("IDirect3DDevice9Ex_GetDepthStencilSurface", rig.devicePtr, OUT)).toBe(0);
        const ptr = rig.u32(OUT);
        await rig.call("IDirect3DSurface9_Release", ptr);
        expect(await rig.call("IDirect3DSurface9_GetDesc", ptr, DESC)).toBe(0);
        for (const device of instances()) {
            expect((device as unknown as { activeStandaloneDepthSurface: number | null }).activeStandaloneDepthSurface).toBe(ptr);
        }
        return { ptr, width: rig.u32(DESC + 24), height: rig.u32(DESC + 28), multiSampleType: rig.u32(DESC + 16) };
    }

    test("recreates and binds the automatic depth-stencil at the new size", async () => {
        await createExDevice(true);
        expect(await depthStencil()).toMatchObject({ width: 64, height: 48 });
        presentParams(true, 128, 96);
        expect(await reset()).toBe(0);
        expect(await depthStencil()).toMatchObject({ width: 128, height: 96 });
    });

    test("binds one for a device that had none, and drops it when the parameters no longer ask", async () => {
        await createExDevice(false);
        presentParams(true);
        expect(await reset()).toBe(0);
        await depthStencil();
        presentParams(false);
        expect(await reset()).toBe(0);
        expect(await rig.call("IDirect3DDevice9Ex_GetDepthStencilSurface", rig.devicePtr, OUT)).toBe(D3DERR_NOTFOUND);
    });

    test("keeps the render states the application set, D3DRS_ZENABLE included", async () => {
        await createExDevice(true);
        await rig.call("IDirect3DDevice9Ex_SetRenderState", rig.devicePtr, D3DRS_ZENABLE, 0);
        await rig.call("IDirect3DDevice9Ex_SetRenderState", rig.devicePtr, D3DRS_ZFUNC, 5);
        presentParams(true);
        expect(await reset()).toBe(0);
        expect([await renderState(D3DRS_ZENABLE), await renderState(D3DRS_ZFUNC)]).toEqual([0, 5]);

        await rig.call("IDirect3DDevice9Ex_SetRenderState", rig.devicePtr, D3DRS_ZENABLE, 1);
        presentParams(false);
        expect(await reset()).toBe(0);
        expect([await renderState(D3DRS_ZENABLE), await renderState(D3DRS_ZFUNC)]).toEqual([1, 5]);
    });

    test("the back buffer and the depth-stencil take the new sample count together", async () => {
        setD3D9MsaaCapabilityContract({ supportsSampleCount: (count) => count === 4 });
        await createExDevice(true);
        presentParams(true, 64, 48, 4);
        expect(await reset()).toBe(0);
        expect((await depthStencil()).multiSampleType).toBe(4);
        for (const device of instances()) expect(device.getD3D9MultisampleSampleCount()).toBe(4);
    });

    test("an unsupported sample count is refused before anything is unbound", async () => {
        await createExDevice(true);
        const before = await depthStencil();
        presentParams(true, 128, 96, 4);
        expect(await reset()).toBe(D3DERR_NOTAVAILABLE);
        expect(await depthStencil()).toEqual(before);
        expect(deviceBoundDepthStencil.get(rig.devicePtr)).toBe(before.ptr);
    });
});
