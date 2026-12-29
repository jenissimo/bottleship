/**
 * A texture that stays bound and is locked and written again between two draws: UnlockRect of
 * level 0 has to reach the next draw, as the one of a mip level does.
 */
import { expect, test } from "bun:test";
import { TextureStore } from "../../src/worker/backends/webgpu/d3d9/d3d9-resources";
import { captureFixture } from "./helpers/d3d9-capture-fixture";

const TEXTURE = 0x10000, BYTES = 4 * 4 * 4;

function boundTexture() {
    const { d, frame } = captureFixture();
    const textures = new TextureStore(4);
    const index = textures.create(TEXTURE, 4, 4, 1, 0, 21, 1);
    const view = {} as GPUTextureView;
    textures.setGpuTexture(index, {} as GPUTexture, view, 0);
    textures.setDirty(index, false);
    textures.attachGuestCopy(index, 0x100);
    d.textures = textures;
    d.mipLevelLocks = new Map();
    d.stateTracker = {
        getRenderState: () => 0,
        getTexture: (stage: number) => (stage === 0 ? index : null),
    };
    let uploads = 0;
    d.resolveFragmentStageView = (stage: number) => {
        if (stage !== 0) return null;
        if (textures.isDirty(index)) { uploads++; textures.setDirty(index, false); }
        return view;
    };
    const memory = new Uint8Array(0x1000);
    const draw = () => { frame.reset(); d.captureDrawState(); return uploads; };
    return { d, draw, memory, lock: () => textures.lock(index, memory, { publish: false }) };
}

for (const [who, unlock] of [
    ["the render twin", (d: any, _memory: Uint8Array, options: object) => d.unlockTextureBytes(TEXTURE, 0, new Uint8Array(BYTES).fill(1), options)],
    ["a device without a twin", (d: any, memory: Uint8Array, options: object) => d.unlockTexture(TEXTURE, 0, memory, options)],
] as const) {
    test(`${who} uploads a bound texture that was written again`, () => {
        const { d, draw, memory, lock } = boundTexture();
        expect(draw()).toBe(0);
        lock();
        unlock(d, memory, {});
        expect(draw()).toBe(1);
        expect(draw()).toBe(1);
        lock();
        unlock(d, memory, { readOnly: true });
        expect(draw()).toBe(1);
    });
}
