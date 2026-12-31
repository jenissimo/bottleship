import { expect, test } from "bun:test";
import type { RenderSurface } from "../../src/worker/modules/ddraw/com-objects";
import { DeferredUploadManager } from "../../src/worker/modules/ddraw/deferred-upload-manager";

function fixture() {
    const bytes = new Uint8Array(4 * 72 * 8 + 4).subarray(4);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 13 + 19) & 255;
    const surface = {
        surfaceType: "render_surface", surfacePtr: 16, width: 64, height: 8, pitch: 72 * 4,
        format: { bpp: 32, rMask: 0xff0000, gMask: 0xff00, bMask: 255, aMask: 0 },
        gpuTextureFormat: "rgba8unorm",
        gpuTexture: { format: "rgba8unorm", width: 64, height: 8, sampleCount: 1, dimension: "2d" },
        dirtyRegion: { left: 57, top: 5, right: 64, bottom: 8 },
        version: 2, lastUploadVersion: 1, gpuDirty: true,
        rgbaScratch: new Uint8Array(64 * 8 * 4).fill(91),
        rgbaScratchVersion: 1,
    } as unknown as RenderSurface;
    const writes: unknown[] = [];
    const queue = {
        writeTexture(target: { origin: unknown }, data: Uint8Array, layout: { bytesPerRow: number }, size: unknown) {
            writes.push([target.origin, [...data], layout.bytesPerRow, size]);
        },
    } as unknown as GPUQueue;
    return { surface, queue, bytes, writes, manager: new DeferredUploadManager() };
}

for (const batch of [false, true]) {
    test("XRGB only decodes the transferred rectangle " + (batch ? "from committed bytes" : "immediately"), async () => {
        const { surface, queue, bytes, writes, manager } = fixture();
        const mem = new Uint8Array(bytes.length + 16);
        if (!batch) mem.set(bytes, 16);
        manager.markDirty(surface);
        if (batch) await manager.flushAll(queue, mem, { surface, bytes });
        else await manager.uploadImmediate(surface, queue, mem);
        const expected: number[] = [];
        for (let y = 5; y < 8; y++) for (let x = 57; x < 64; x++) {
            const i = (72 * y + x) * 4;
            expected.push(bytes[i + 2]!, bytes[i + 1]!, bytes[i]!, 255);
        }
        expect(writes).toEqual([[{ x: 57, y: 5, z: 0 }, expected, 28, { width: 7, height: 3 }]]);
        expect(surface.rgbaScratch!.every(x => x === 91)).toBe(true);
        expect(surface.rgbaScratchVersion).toBe(1);
        expect(surface.dirtyRegion).toBeUndefined();
        expect(surface.lastUploadVersion).toBe(2);
        expect(surface.gpuDirty).toBe(false);
        await manager.flushAll(queue, mem);
        expect(writes).toHaveLength(1);
    });
}

test("color keys and larger changes still decode the full surface", async () => {
    for (const key of [true, false]) {
        const { surface, queue, bytes, writes, manager } = fixture();
        const mem = new Uint8Array(bytes.length + 16);
        mem.set(bytes, 16);
        if (key) surface.srcColorKey = { low: 0, high: 0 };
        else surface.dirtyRegion = { left: 0, top: 1, right: 64, bottom: 7 };
        await manager.uploadImmediate(surface, queue, mem);
        expect(surface.rgbaScratchVersion).toBe(2);
        expect(writes).toHaveLength(1);
    }
});
