import { expect, test } from "bun:test";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { DirectDrawSurfaceObject } from "../../src/worker/modules/ddraw/com-objects";
import { DeferredUploadManager } from "../../src/worker/modules/ddraw/deferred-upload-manager";
import { createSurfaceExports } from "../../src/worker/modules/ddraw/surface";

const SIZE = 64;
const DXT1 = 0x31545844;

function surface(ptr: number) {
    const state: any = {
        surfaceType: "render_surface", mode: "CPU", width: SIZE, height: SIZE,
        pitch: (SIZE / 4) * 8, caps: 0x1000, surfacePtr: ptr,
        format: { flags: 4, fourCC: DXT1, bpp: 0, rMask: 0, gMask: 0, bMask: 0, aMask: 0 },
        gpuTexture: {}, version: 1, lastUploadVersion: -1, gpuDirty: true, everLocked: true, writeGeneration: 0,
    };
    const obj = Object.create(DirectDrawSurfaceObject.prototype);
    Object.defineProperty(obj, "getState", { value: () => state });
    return { state, obj };
}

function fillDxt1(mem: Uint8Array, ptr: number, color: number, from = 0, to = (SIZE / 4) ** 2): void {
    const view = new DataView(mem.buffer);
    for (let block = from; block < to; block++) {
        view.setUint16(ptr + block * 8, color, true);
        view.setUint16(ptr + block * 8 + 2, color, true);
        view.setUint32(ptr + block * 8 + 4, 0, true);
    }
}

const RED = [255, 0, 0, 255], GREEN = [0, 255, 0, 255];

test("a Lock that rewrites the last block row uploads those pixels", async () => {
    const mem = new Uint8Array(0x20000);
    Mem.bind(() => mem);
    const THIS = 0x5000, DESC = 0x7000;
    const tex = surface(0x8000);
    fillDxt1(mem, 0x8000, 0xf800);
    const manager = new DeferredUploadManager();
    const context: any = {
        resourceProvider: { getComObjectByAddress: (a: number) => (a === THIS ? tex.obj : null) },
        surfaces: {}, deferredUploadManager: manager,
    };
    const texels = new Uint8Array(SIZE * SIZE * 4);
    const queue = {
        writeTexture: (dest: any, data: Uint8Array, layout: any, extent: any) => {
            const { x = 0, y = 0 } = dest.origin ?? {};
            for (let row = 0; row < extent.height; row++) {
                const from = (layout.offset ?? 0) + row * layout.bytesPerRow;
                texels.set(data.subarray(from, from + extent.width * 4), ((y + row) * SIZE + x) * 4);
            }
        },
    } as unknown as GPUQueue;
    await manager.uploadImmediate(tex.state, queue, mem);
    expect([...texels.slice(-4)]).toEqual(RED);

    const surf = createSurfaceExports(context);
    new DataView(mem.buffer).setUint32(DESC, 124, true);
    expect(surf.IDirectDrawSurface7_Lock!({ esp: 0 } as never, mem, [THIS, 0, DESC, 0, 0])).toMatchObject({ value: 0 });
    fillDxt1(mem, 0x8000, 0x07e0, 15 * 16);
    expect(surf.IDirectDrawSurface7_Unlock!({ esp: 0 } as never, mem, [THIS, 0])).toBe(0);
    manager.markDirty(tex.state);
    await manager.flushAll(queue, mem);
    expect([...texels.slice(0, 4)]).toEqual(RED);
    expect([...texels.slice(60 * SIZE * 4, 60 * SIZE * 4 + 4)]).toEqual(GREEN);
    expect([...texels.slice(-4)]).toEqual(GREEN);
});
