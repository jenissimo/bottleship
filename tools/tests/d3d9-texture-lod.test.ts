/**
 * IDirect3DBaseTexture9::SetLOD names the most detailed level the managed pool keeps in video
 * memory, and only those levels can be sampled. A game that streams textures creates the full
 * chain, fills the small levels first and sets the LOD to the largest one it has filled: a
 * backend that ignores the LOD samples the empty levels above it, and the object turns black.
 */

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { D3D9Device } from '../../src/worker/backends/webgpu/d3d9/d3d9-device';
import { TextureStore } from '../../src/worker/backends/webgpu/d3d9/d3d9-resources';
import { D3DFMT_A16B16G16R16F, D3DFMT_A8R8G8B8, D3DFMT_DXT1 } from '../../src/worker/backends/webgpu/shared/texture-formats';
import { D3DSAMP_MAXMIPLEVEL } from '../../src/worker/backends/webgpu/d3d9/d3d9-sampler';
import { attachD3D9Split, resetD3D9SplitStreamForTests } from '../../src/worker/modules/d3d9/split';
import { createResourcesExports } from '../../src/worker/modules/d3d9/resources';
import { textureMeta } from '../../src/worker/modules/d3d9/resource-registry';
import { resourceToDevice } from '../../src/worker/modules/d3d9/shared-state';

const globals = globalThis as { GPUTextureUsage?: unknown };
const originalUsage = globals.GPUTextureUsage;
beforeAll(() => { globals.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4 }; });
afterAll(() => { globals.GPUTextureUsage = originalUsage; });

const D3DPOOL_MANAGED = 1;
const TEX = 0x7000;

function fixture() {
    const writes: Array<{ image: any; mip: number; face: number; first: number }> = [];
    const retired: unknown[] = [];
    const frame = { recorded: false };
    const gpu = {
        features: new Set(['float32-filterable']),
        createTexture: (d: any) => {
            const image: any = {
                width: d.size.width, height: d.size.height, depth: d.size.depthOrArrayLayers,
                format: d.format, mipLevelCount: d.mipLevelCount, destroyed: false,
                createView: () => ({ image }), destroy: () => { image.destroyed = true; },
            };
            return image;
        },
    };
    const queue = {
        writeTexture: (to: any, data: Uint8Array, layout: any, size: any) => {
            for (let z = 0; z < (size.depthOrArrayLayers ?? 1); z++) {
                writes.push({
                    image: to.texture, mip: to.mipLevel ?? 0, face: (to.origin?.z ?? 0) + z,
                    first: data[z === 0 ? 0 : z * layout.bytesPerRow * layout.rowsPerImage]!,
                });
            }
        },
    };
    const dev: any = Object.assign(Object.create(D3D9Device.prototype), {
        role: 'render', textures: new TextureStore(4), mipLevelData: new Map(), cubeFaceData: new Map(),
        volumeByIndex: new Map(), volumeByPointer: new Map(), nextVolumeIndex: -1,
        gpuResourceGeneration: 0, arenaSamplerBankGeneration: 0, frameSnapshot: { frameCounters: null },
        renderTargetGpuFormats: new Map(),
        commandRecorder: { hasWork: () => frame.recorded, registerTemporaryTexture: (t: unknown) => retired.push(t) },
        backend: { getDevice: () => gpu, getQueue: () => queue, supportsBC: () => true },
    });
    const take = () => writes.splice(0).map(w => ({ mip: w.mip, face: w.face, first: w.first }));
    return { dev, take, retired, frame };
}

const shape = (image: any) => ({ width: image.width, height: image.height, mips: image.mipLevelCount, format: image.format });
/** Every byte of the level holds its number, so an upload names the level it came from. */
const fill = (dev: any, level: number, edge: number, bytesPerTexel = 4) =>
    dev.setTextureLevelPixels(TEX, level, new Uint8Array(edge * edge * bytesPerTexel).fill(0x10 + level), edge * bytesPerTexel);

test('the image starts at the LOD: empty levels above it are neither uploaded nor sampled', () => {
    const { dev, take } = fixture();
    const index = dev.textures.create(TEX, 8, 8, 4, D3DFMT_A8R8G8B8, 0, D3DPOOL_MANAGED);
    fill(dev, 2, 2);
    fill(dev, 3, 1);
    dev.setTextureLod(TEX, 2);
    dev.ensureTexture(index);
    expect(shape(dev.textures.getGpuTexture(index))).toEqual({ width: 2, height: 2, mips: 2, format: 'rgba8unorm' });
    expect(take()).toEqual([{ mip: 0, face: 0, first: 0x12 }, { mip: 1, face: 0, first: 0x13 }]);
});

test('a lower LOD brings the larger level in, and the old image outlives the draws recorded with it', () => {
    const { dev, take, retired, frame } = fixture();
    const index = dev.textures.create(TEX, 8, 8, 4, D3DFMT_A8R8G8B8, 0, D3DPOOL_MANAGED);
    for (const [level, edge] of [[2, 2], [3, 1]] as const) fill(dev, level, edge);
    dev.setTextureLod(TEX, 2);
    dev.ensureTexture(index);
    const small = dev.textures.getGpuTexture(index);
    take();

    // The level above the LOD is not in video memory: filling it uploads nothing yet.
    fill(dev, 1, 4);
    expect(dev.textures.isDirty(index)).toBe(false);

    frame.recorded = true;
    const generation = dev.arenaSamplerBankGeneration;
    dev.setTextureLod(TEX, 1);
    expect(dev.arenaSamplerBankGeneration).toBeGreaterThan(generation);
    dev.ensureTexture(index);
    expect(shape(dev.textures.getGpuTexture(index))).toEqual({ width: 4, height: 4, mips: 3, format: 'rgba8unorm' });
    expect(take().map(w => w.first)).toEqual([0x11, 0x12, 0x13]);
    expect(retired).toEqual([small]);
    expect(small.destroyed).toBe(false);

    // Setting the same LOD again costs nothing.
    dev.setTextureLod(TEX, 1);
    expect(dev.textures.isDirty(index)).toBe(false);

    // With nothing recorded the old image goes at once.
    frame.recorded = false;
    const middle = dev.textures.getGpuTexture(index);
    dev.setTextureLod(TEX, 3);
    dev.ensureTexture(index);
    expect(middle.destroyed).toBe(true);
    expect(take().map(w => w.first)).toEqual([0x13]);
});

test('a LOD change leaves the guest copy of level 0 in agreement', () => {
    const { dev } = fixture();
    const index = dev.textures.create(TEX, 8, 8, 4, D3DFMT_A8R8G8B8, 0, D3DPOOL_MANAGED);
    const stale = dev.textures.guestCopyIsStale(index);
    dev.setTextureLod(TEX, 2);
    expect(dev.textures.guestCopyIsStale(index)).toBe(stale);
    expect(dev.textures.isDirty(index)).toBe(true);
});

test('a recycled slot starts at LOD 0', () => {
    const { dev } = fixture();
    const index = dev.textures.create(TEX, 8, 8, 4, D3DFMT_A8R8G8B8, 0, D3DPOOL_MANAGED);
    dev.setTextureLod(TEX, 2);
    dev.textures.release(TEX);
    expect(dev.textures.create(TEX + 8, 8, 8, 4, D3DFMT_A8R8G8B8, 0, D3DPOOL_MANAGED)).toBe(index);
    expect(dev.textures.getLod(index)).toBe(0);
});

test('a compressed image keeps its blocks while the LOD level is whole blocks, and is decoded below that', () => {
    const { dev, take } = fixture();
    const index = dev.textures.create(TEX, 16, 16, 5, D3DFMT_DXT1, 0, D3DPOOL_MANAGED);
    const blocks = (edge: number) => Math.max(1, edge >> 2);
    for (const [level, edge] of [[1, 8], [2, 4], [3, 2], [4, 1]] as const) {
        dev.setTextureLevelPixels(TEX, level, new Uint8Array(blocks(edge) ** 2 * 8).fill(0x10 + level), blocks(edge) * 8);
    }
    dev.setTextureLod(TEX, 1);
    dev.ensureTexture(index);
    expect(shape(dev.textures.getGpuTexture(index))).toEqual({ width: 8, height: 8, mips: 4, format: 'bc1-rgba-unorm' });
    expect(take()).toEqual([1, 2, 3, 4].map(level => ({ mip: level - 1, face: 0, first: 0x10 + level })));
    expect(dev.textureGpuFormat(index)).toBe('bc1-rgba-unorm');

    // WebGPU has no 2x2 block-compressed texture.
    dev.setTextureLod(TEX, 3);
    dev.ensureTexture(index);
    expect(shape(dev.textures.getGpuTexture(index))).toEqual({ width: 2, height: 2, mips: 2, format: 'rgba8unorm' });
    expect(dev.textureGpuFormat(index)).toBe('rgba8unorm');
});

test('float textures and cubes follow the LOD', () => {
    const { dev, take } = fixture();
    const index = dev.textures.create(TEX, 4, 4, 3, D3DFMT_A16B16G16R16F, 0, D3DPOOL_MANAGED);
    fill(dev, 1, 2, 8);
    fill(dev, 2, 1, 8);
    dev.setTextureLod(TEX, 1);
    dev.ensureTexture(index);
    const image = dev.textures.getGpuTexture(index);
    if (image) { // null where the format is not offered without a probed device
        expect([image.width, image.height, image.mipLevelCount]).toEqual([2, 2, 2]);
        expect(take().map(w => w.mip)).toEqual([0, 1]);
    }

    const cube = dev.textures.create(TEX + 8, 4, 4, 3, D3DFMT_A8R8G8B8, 0, D3DPOOL_MANAGED);
    dev.textures.markCube(cube);
    for (let face = 0; face < 6; face++) {
        for (const [level, edge] of [[1, 2], [2, 1]] as const) {
            dev.setCubeFacePixels(TEX + 8, face, level, new Uint8Array(edge * edge * 4).fill(0x20 + level), edge * 4);
        }
    }
    dev.setTextureLod(TEX + 8, 1);
    dev.ensureTexture(cube);
    expect(shape(dev.textures.getGpuTexture(cube))).toEqual({ width: 2, height: 2, mips: 2, format: 'rgba8unorm' });
    expect(take()).toEqual(Array.from({ length: 6 }, (_u, face) =>
        [{ mip: 0, face, first: 0x21 }, { mip: 1, face, first: 0x22 }]).flat());
});

test('a volume texture follows the LOD', () => {
    const { dev, take, retired, frame } = fixture();
    const mips = [4, 2, 1].map(edge => ({
        width: edge, height: edge, depth: edge, pitch: edge * 4, slicePitch: edge * edge * 4, bytes: edge ** 3 * 4,
    }));
    dev.registerVolumeTexture(TEX, {
        width: 4, height: 4, depth: 4, levels: 3, format: D3DFMT_A8R8G8B8, pool: D3DPOOL_MANAGED, levelData: mips,
    });
    const index = dev.volumeByPointer.get(TEX);
    mips.forEach((mip, level) => dev.setVolumeTextureLevelBytes(TEX, level, 0, new Uint8Array(mip.bytes).fill(0x30 + level)));
    dev.setTextureLod(TEX, 1);
    dev.ensureVolumeTexture(index);
    const image = dev.volumeByIndex.get(index).texture;
    expect([image.width, image.height, image.depth, image.mipLevelCount]).toEqual([2, 2, 2, 2]);
    expect(take()).toEqual([{ mip: 0, face: 0, first: 0x31 }, { mip: 0, face: 1, first: 0x31 }, { mip: 1, face: 0, first: 0x32 }]);

    frame.recorded = true;
    dev.setTextureLod(TEX, 0);
    expect(retired).toEqual([image]);
    dev.ensureVolumeTexture(index);
    expect(dev.volumeByIndex.get(index).texture.mipLevelCount).toBe(3);
});

test('D3DSAMP_MAXMIPLEVEL counts from the full-size level, whatever level the image starts at', () => {
    const { dev } = fixture();
    dev.textures.create(TEX, 16, 16, 5, D3DFMT_A8R8G8B8, 0, D3DPOOL_MANAGED);
    dev.stateTracker = { getTexture: () => dev.textures.getIndex(TEX) };
    const acquired: number[] = [];
    dev.samplerCache = { tryAcquire: (spec: { maxMipLevel?: number }) => { acquired.push(spec.maxMipLevel ?? 0); return {}; } };
    dev.stageSamplerDevice = dev.backend.getDevice();
    dev.stageSamplers = [];
    dev.stageSamplersValid = 0;
    dev.stageSamplerQualityToken = undefined;
    let limit = 3;
    dev.samplerSpecForStage = () => ({ maxMipLevel: limit });
    dev.resolveStageSampler(0);
    dev.setTextureLod(TEX, 1);
    dev.resolveStageSampler(0);
    dev.setTextureLod(TEX, 4);
    dev.resolveStageSampler(0);
    expect(acquired).toEqual([3, 2, 0]);

    // Without a limit of its own the sampler belongs to the stage and is kept.
    limit = 0;
    dev.resolveStageSampler(0);
    dev.resolveStageSampler(0);
    expect(acquired).toEqual([3, 2, 0, 0]);
    expect(D3DSAMP_MAXMIPLEVEL).toBe(9);
});

test('SetLOD reaches the device, and the split sends it and AddDirtyRect to the render worker', () => {
    const calls: Array<[string, unknown[]]> = [];
    class Front {
        role = 'both';
        isExtended = false;
        setTextureLod(...args: unknown[]) { calls.push(['setTextureLod', args]); }
        markTextureDirty(...args: unknown[]) { calls.push(['markTextureDirty', args]); }
    }
    const front = new Front();
    const records: number[] = [];
    resetD3D9SplitStreamForTests();
    attachD3D9Split(front as never, null, {
        registerQueuePayloadHandler: () => -2,
        enqueuePayloadById: (_id: number, method: number) => { records.push(method); return true; },
        executeWbufQueue: () => {},
        setWbufSplitClient: () => {},
    } as never, null);
    textureMeta.set(TEX, { width: 16, height: 16, levels: 5, usage: 0, pool: D3DPOOL_MANAGED, format: D3DFMT_A8R8G8B8 } as never);
    resourceToDevice.set(TEX, front as never);
    try {
        const exports = createResourcesExports();
        const call = (name: string, ...args: number[]) => exports[`IDirect3DTexture9_${name}`]!({ esp: 0 } as never, new Uint8Array(0), args);
        expect(call('SetLOD', TEX, 3)).toBe(0);
        expect(call('SetLOD', TEX, 3)).toBe(3);
        expect(call('SetLOD', TEX, 99)).toBe(3);
        expect(call('AddDirtyRect', TEX, 0)).toBe(0);
        expect(calls).toEqual([['setTextureLod', [TEX, 3]], ['setTextureLod', [TEX, 4]], ['markTextureDirty', [TEX]]]);
        expect(records).toHaveLength(3);
        expect(new Set(records).size).toBe(2);
    } finally {
        textureMeta.delete(TEX);
        resourceToDevice.delete(TEX);
        resetD3D9SplitStreamForTests();
    }
});