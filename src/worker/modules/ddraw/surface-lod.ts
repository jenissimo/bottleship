/**
 * IDirectDrawSurface7 SetLOD / GetLOD: the most detailed level a managed mipmapped texture keeps
 * in video memory, which is the first one a draw can sample. A game that streams textures fills
 * the small levels first and names the largest one it has filled.
 */
import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { isValidAddress } from "../../core/memory/address-guard";
import { DD_OK, DDERR_INVALIDOBJECT, DDERR_INVALIDPARAMS } from "./constants";
import type { DirectDrawSurfaceObject, DirectDrawSurfaceState } from "./com-objects";
import type { DDrawContext } from "./context";

const DDSCAPS2_TEXTUREMANAGE = 0x10;
const DDSCAPS2_D3DTEXTUREMANAGE = 0x20;

export function createSurfaceLodExports(context: DDrawContext): Record<string, ThunkImplementation> {
    const exports: Record<string, ThunkImplementation> = {};
    /** The state of a texture DirectDraw or Direct3D manages; the LOD means nothing on any other. */
    const managed = (address: number): DirectDrawSurfaceState | null => {
        const obj = context.resourceProvider.getComObjectByAddress(address) as DirectDrawSurfaceObject | null;
        const state = obj?.getState();
        return state && ((state.caps2 ?? 0) & (DDSCAPS2_TEXTUREMANAGE | DDSCAPS2_D3DTEXTUREMANAGE)) !== 0 ? state : null;
    };

    exports["IDirectDrawSurface7_SetLOD"] = (_ctx, _mem, args) => {
        const state = managed(args[0]!);
        if (!state) return DDERR_INVALIDOBJECT;
        const lod = Math.min(args[1]! >>> 0, state.mipSublevels?.length ?? 0);
        if (lod === (state.lod ?? 0)) return DD_OK;
        state.lod = lod;
        // Only a write to the full-size level uploads the chain, and the game may have filled
        // the level this LOD brings in since then.
        state.mipsNeedUpload = true;
        return DD_OK;
    };

    exports["IDirectDrawSurface7_GetLOD"] = (_ctx, mem, args) => {
        const lpdwMaxLOD = args[1]! >>> 0;
        if (!lpdwMaxLOD || !isValidAddress(mem, lpdwMaxLOD, 4)) return DDERR_INVALIDPARAMS;
        const state = managed(args[0]!);
        if (!state) return DDERR_INVALIDOBJECT;
        new DataView(mem.buffer, mem.byteOffset, mem.byteLength).setUint32(lpdwMaxLOD, state.lod ?? 0, true);
        return DD_OK;
    };

    return exports;
}
