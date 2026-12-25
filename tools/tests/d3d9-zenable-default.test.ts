import { afterEach, describe, expect, test } from "bun:test";
import { devices, resetD3D9SharedState } from "../../src/worker/modules/d3d9/shared-state";
import { resetSwapChainRegistry } from "../../src/worker/modules/d3d9/swapchain";
import { makeRig, scopeRigToFile, writePresentParams, type Rig } from "./helpers/d3d9-savestate-rig";

const D3DRS_ZENABLE = 7;
const PRESENT_PARAMS = 0x4400;
const OUT = 0x4500;

scopeRigToFile();

describe.each([["one device", false], ["split device", true]] as const)("D3DRS_ZENABLE default, %s", (_name, split) => {
    let rig: Rig | null = null;

    afterEach(() => {
        rig?.off();
        rig = null;
        resetD3D9SharedState();
        resetSwapChainRegistry();
    });

    async function zenable(r: Rig): Promise<number> {
        expect(await r.call("IDirect3DDevice9_GetRenderState", r.devicePtr, D3DRS_ZENABLE, OUT)).toBe(0);
        const twin = devices.get(r.devicePtr)!.renderTwin;
        if (split) {
            const { d3d9SplitFlush } = await import("../../src/worker/modules/d3d9/split");
            d3d9SplitFlush();
            expect(twin!.getRenderState(D3DRS_ZENABLE)).toBe(r.u32(OUT));
        }
        return r.u32(OUT);
    }

    async function reset(r: Rig, depth: boolean): Promise<void> {
        writePresentParams(r.mem, PRESENT_PARAMS, 64, 48, depth);
        expect(await r.call("IDirect3DDevice9_Reset", r.devicePtr, PRESENT_PARAMS)).toBe(0);
    }

    test.each([[false, 0], [true, 1]] as const)("CreateDevice with EnableAutoDepthStencil=%p gives %i", async (depth, expected) => {
        rig = await makeRig({ split, depth });
        expect(await zenable(rig)).toBe(expected);
    });

    test("Reset takes it from the new present parameters, not from what the app last set", async () => {
        rig = await makeRig({ split, depth: true });
        await rig.call("IDirect3DDevice9_SetRenderState", rig.devicePtr, D3DRS_ZENABLE, 1);
        await reset(rig, false);
        expect(await zenable(rig)).toBe(0);
        await reset(rig, true);
        expect(await zenable(rig)).toBe(1);
    });
});
