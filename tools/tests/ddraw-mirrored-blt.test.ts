import { expect, test } from "bun:test";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { DirectDrawSurfaceObject, type DirectDrawSurfaceState } from "../../src/worker/modules/ddraw/com-objects";
import {
    DDBLT_DDFX, DDBLT_KEYSRC, DDBLT_WAIT, DDBLTFX_MIRRORLEFTRIGHT,
    DDBLTFX_MIRRORUPDOWN, DDBLTFX_OFFSETS, DD_OK,
} from "../../src/worker/modules/ddraw/constants";
import type { Rect } from "../../src/worker/modules/ddraw/helpers";
import { createSurfaceBltFlipExports } from "../../src/worker/modules/ddraw/surface-blt-flip";
import { createDefaultPixelFormat } from "../../src/worker/modules/ddraw/structs";
import type { DDrawContext } from "../../src/worker/modules/ddraw/context";

const SOURCE = 0x3000;
const DESTINATION = 0x4000;
const SOURCE_PIXELS = 0x5000;
const DESTINATION_PIXELS = 0x6000;
const KEY = 0x07e0;
const UNTOUCHED = 0x1111;

function setup() {
    const mem = new Uint8Array(0xa000);
    Mem.bind(() => mem);
    const view = new DataView(mem.buffer);
    const format = createDefaultPixelFormat(16);
    const makeSurface = (ptr: number) => ({
        surfaceType: "render_surface", mode: "CPU", width: 4, height: 2, pitch: 12,
        surfacePtr: ptr, caps: 0, format, version: 1, gpuDirty: true, lastUploadVersion: -1,
        srcColorKey: { low: KEY, high: KEY },
    }) as DirectDrawSurfaceState;
    const source = makeSurface(SOURCE_PIXELS);
    const destination = makeSurface(DESTINATION_PIXELS);
    const object = (state: DirectDrawSurfaceState) =>
        Object.assign(Object.create(DirectDrawSurfaceObject.prototype), { getState: () => state });
    const objects = new Map([[SOURCE, object(source)], [DESTINATION, object(destination)]]);
    const context = {
        surfaces: {},
        resourceProvider: { getComObjectByAddress: (addr: number) => objects.get(addr) },
    } as unknown as DDrawContext;
    const blt = createSurfaceBltFlipExports(context).IDirectDrawSurface7_Blt!;
    const src = new Uint16Array(mem.buffer, SOURCE_PIXELS, 12);
    const dst = new Uint16Array(mem.buffer, DESTINATION_PIXELS, 12);
    dst.fill(UNTOUCHED);
    const fxPtr = 0x7000;
    const rectPtr = 0x7100;
    view.setUint32(fxPtr, 100, true); // Win32 dwSize
    return {
        src, dst,
        blit(flags: number, effects: number, dstRect?: Rect, dstSurface = DESTINATION) {
            view.setUint32(fxPtr + DDBLTFX_OFFSETS.effects, effects, true);
            if (dstRect) {
                [dstRect.left, dstRect.top, dstRect.right, dstRect.bottom]
                    .forEach((value, i) => view.setInt32(rectPtr + i * 4, value, true));
            }
            return blt({ esp: 0 } as never, mem, [dstSurface, dstRect ? rectPtr : 0, SOURCE, 0, flags, fxPtr]);
        },
    };
}

test("Blt mirrors RGB565 terrain tiles before applying their source colour key", () => {
    const { src, dst, blit } = setup();
    src.set([0x101, 0x202, KEY, 0x404, 0, 0, 0x505, KEY, 0x707, 0x808, 0, 0]);
    const result = blit(DDBLT_WAIT | DDBLT_KEYSRC | DDBLT_DDFX, DDBLTFX_MIRRORLEFTRIGHT,
        { left: -1, top: 0, right: 3, bottom: 2 });
    expect(result).toBe(DD_OK);
    expect([...dst]).toEqual([
        UNTOUCHED, 0x202, 0x101, UNTOUCHED, UNTOUCHED, UNTOUCHED,
        0x707, UNTOUCHED, 0x505, UNTOUCHED, UNTOUCHED, UNTOUCHED,
    ]);
});

test("mirroring both axes of a surface in place samples the original pixels", () => {
    const { src, blit } = setup();
    src.set([1, 2, 3, 4, 9, 9, 5, 6, 7, 8, 9, 9]);
    expect(blit(DDBLT_DDFX, DDBLTFX_MIRRORLEFTRIGHT | DDBLTFX_MIRRORUPDOWN, undefined, SOURCE)).toBe(DD_OK);
    expect([...src]).toEqual([8, 7, 6, 5, 9, 9, 4, 3, 2, 1, 9, 9]);
});

test("Blt ignores the mirror bits without DDBLT_DDFX", () => {
    const { src, dst, blit } = setup();
    src.set([1, 2, 3, 4, 0, 0, 5, 6, 7, 8, 0, 0]);
    expect(blit(DDBLT_WAIT, DDBLTFX_MIRRORLEFTRIGHT)).toBe(DD_OK);
    expect([...dst]).toEqual([
        1, 2, 3, 4, UNTOUCHED, UNTOUCHED,
        5, 6, 7, 8, UNTOUCHED, UNTOUCHED,
    ]);
});
