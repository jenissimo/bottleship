import { expect, test } from "bun:test";
import { D3D9Device } from "../../src/worker/backends/webgpu/d3d9/d3d9-device";

test("each in-place filter samples the preceding pass and reuses a distinct GPU image", () => {
    const g = globalThis as { GPUTextureUsage?: unknown };
    const old = g.GPUTextureUsage;
    g.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4 };
    try {
        const src = { width: 128, height: 96, usage: 17, sampleCount: 1, format: "bgra8unorm", pixel: 4 };
        const events: string[] = [];
        const gpu = {
            createTexture(desc: GPUTextureDescriptor) {
                events.push("allocate");
                expect(desc.size).toEqual([128, 96]);
                expect(desc.usage).toBe(6);
                return { pixel: 0, createView(opts?: GPUTextureViewDescriptor) { return { texture: this, ...opts }; } };
            },
        };
        const encoder = {
            copyTextureToTexture(a: any, b: any, size: number[]) {
                expect(a.texture).toBe(src);
                expect(b.texture).not.toBe(src);
                expect(size).toEqual([128, 96]);
                events.push("copy");
                b.texture.pixel = a.texture.pixel;
            },
        };
        const dev = Object.assign(Object.create(D3D9Device.prototype), {
            currentRtIndex: 7, feedbackViews: new WeakMap(), renderTargetIndices: [7],
            getActivePsShader: () => ({ analysis: { samplers: [0, 1] } }),
            stateTracker: { getTexture: (stage: number) => stage === 1 ? 7 : 5 },
            textures: { getGpuTexture: () => src, isCubeMap: () => false },
            samplerSpecForStage: (stage: number) => ({ srgbTexture: stage === 2 }),
            backend: { getDevice: () => gpu }, hasPendingWork: () => true,
            submitFrame() { events.push("submit"); }, invalidateLastResolve() {},
        });
        for (let i = 0; i < 2; i++) {
            dev.prepareColorFeedback();
            dev.pendingFeedback.encode(encoder);
            const v = dev.resolveFragmentStageView(1, null, 0, 0);
            expect(v.texture.pixel).toBe(i === 0 ? 4 : 8);
            expect(dev.feedbackView(2, 7).format).toBe("bgra8unorm-srgb");
            src.pixel = 2 * v.texture.pixel;
        }
        expect(src.pixel).toBe(16);
        expect(events).toEqual(["submit", "allocate", "copy", "submit", "copy"]);
        dev.getActivePsShader = () => ({ analysis: { samplers: [0] } });
        dev.prepareColorFeedback();
        expect(events.length).toBe(5);
        expect(dev.feedbackView(1, 9)).toBeNull();
    } finally {
        if (old === undefined) delete g.GPUTextureUsage;
        else g.GPUTextureUsage = old;
    }
});
