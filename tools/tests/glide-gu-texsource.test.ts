/**
 * guTexSource's NULL mipmap handle.
 *
 * glide.h defines `GR_NULL_MIPMAP_HANDLE ((GrMipMapId_t) -1)`, and guTexSource does nothing for it:
 * the mipmap that was sourced last stays bound. Carmageddon 2 calls guTexSource with nothing else.
 */
import { expect, test } from "bun:test";
import { GLIDE_TEXFMT_RGB_565 } from "../../src/worker/backends/webgpu/glide/glide-texture-decoder";
import { glideRig, texel } from "./helpers/glide-rig";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

test("guTexSource(GR_NULL_MIPMAP_HANDLE) neither binds nor disables", () => {
    const { call, draw, endFrame, texInfo, view, uploads } = glideRig();
    const LOD_1 = 8, SQUARE = 3, BOTH = 3;
    // Two textures; the one downloaded last is not the one in use.
    for (const [address, colour] of [[0, 0xf800], [8, 0x001f]] as const) {
        view.setUint16(0x1000, colour, true);
        call("grTexDownloadMipMap", 0, address, BOTH, texInfo(LOD_1, LOD_1, SQUARE, GLIDE_TEXFMT_RGB_565, 0x1000));
    }
    call("grTexSource", 0, 0, BOTH, texInfo(LOD_1, LOD_1, SQUARE, GLIDE_TEXFMT_RGB_565));
    draw();
    call("guTexSource", 0xffffffff);
    draw();
    expect(endFrame().map(texture => texel(texture))).toEqual(["255,0,0,255", "255,0,0,255"]);
    expect(uploads.length).toBe(1);
});
