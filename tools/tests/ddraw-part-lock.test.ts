import { expect, test } from "bun:test";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { DirectDrawSurfaceObject } from "../../src/worker/modules/ddraw/com-objects";
import { createSurfaceExports } from "../../src/worker/modules/ddraw/surface";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

const SIZE = 64, PIXELS = 0x8000, THIS = 0x5000, RECT = 0x6000, DESC = 0x7000;

test.each([
    ["the last pixel of the locked part", [[47, 55]], undefined, [47, 55, 48, 56]],
    ["pixels of two rows", [[33, 40], [40, 33]], undefined, [33, 33, 41, 41]],
    ["a pixel, with an earlier write not uploaded yet", [[40, 50]], [0, 0, 2, 2], [0, 0, 41, 51]],
] as const)("Unlock of a part of a texture marks %s", (_what, written, prior, expected) => {
    const mem = new Uint8Array(0x20000), view = new DataView(mem.buffer);
    Mem.bind(() => mem);
    const region = (r: readonly number[]) => ({ left: r[0], top: r[1], right: r[2], bottom: r[3] });
    const state = {
        surfaceType: "render_surface", mode: "CPU", width: SIZE, height: SIZE, pitch: SIZE * 2, caps: 0x1000, surfacePtr: PIXELS,
        format: { flags: 0x40, fourCC: 0, bpp: 16, rMask: 0xf800, gMask: 0x7e0, bMask: 0x1f, aMask: 0 },
        gpuTexture: {}, version: 1, lastUploadVersion: 1, gpuDirty: false, everLocked: true, writeGeneration: 0,
        dirtyRegion: prior && region(prior),
    };
    const surface = Object.defineProperty(Object.create(DirectDrawSurfaceObject.prototype), "getState", { value: () => state });
    const exports = createSurfaceExports({ resourceProvider: { getComObjectByAddress: (at: number) => at === THIS ? surface : null }, surfaces: {} } as never);
    [32, 32, 48, 56].forEach((side, i) => view.setInt32(RECT + i * 4, side, true));
    view.setUint32(DESC, 124, true);
    expect(exports.IDirectDrawSurface7_Lock!({ esp: 0 } as never, mem, [THIS, RECT, DESC, 0, 0])).toMatchObject({ value: 0 });
    const part = view.getUint32(DESC + 36, true);
    expect(part).toBe(PIXELS + 32 * SIZE * 2 + 32 * 2);
    for (const [x, y] of written) view.setUint16(part + (y - 32) * SIZE * 2 + (x - 32) * 2, 0xffff, true);
    expect(exports.IDirectDrawSurface7_Unlock!({ esp: 0 } as never, mem, [THIS, RECT])).toBe(0);
    expect(state.dirtyRegion as unknown).toEqual(region(expected));
});