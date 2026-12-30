/** MIPMAPS records: every level is drawn from the one above it with a box filter. */

import {
    CI_MIPMAPS_BASE, CI_MIPMAPS_END_SIDE, CI_MIPMAPS_FIRST_SIDE, CI_MIPMAPS_ID, CI_MIPMAPS_LAST, CI_MIPMAPS_REPEATED, CI_MIPMAPS_SIDES,
} from "../../../modules/opengl32/context";
import { DEPTH_LAYOUT } from "../../../modules/opengl32/texel-layout";
import type { StoredImage, TextureStore } from "./texture-store";

/** The same filter as scaleTexels. A linear sampler would leave out a part of the texels where their number is odd. */
export const mipmapShader = (isDepth: boolean): string => /* wgsl */`
@group(0) @binding(0) var larger: ${isDepth ? "texture_depth_2d" : "texture_2d<f32>"};

@vertex fn vertexMain(@builtin(vertex_index) corner: u32) -> @builtin(position) vec4f {
    return vec4f(f32(corner & 1u) * 4.0 - 1.0, f32(corner >> 1u) * 4.0 - 1.0, 0.0, 1.0);
}

// The parts of three texels, from twice the place on.
fn parts(place: u32, size: u32) -> vec3f {
    if (size == 1u) { return vec3f(1.0, 0.0, 0.0); }
    let count = f32(size / 2u);
    let rest = f32(size & 1u) / count;
    return vec3f(1.0 - f32(place) * rest, 1.0, f32(place + 1u) * rest) * count / f32(size);
}

@fragment fn fragmentMain(@builtin(position) position: vec4f) -> ${isDepth ? "@builtin(frag_depth) f32" : "@location(0) vec4f"} {
    let place = vec2u(position.xy);
    let size = textureDimensions(larger);
    let across = parts(place.x, size.x);
    let up = parts(place.y, size.y);
    var sum = ${isDepth ? "0.0" : "vec4f(0.0)"};
    for (var y = 0u; y < 3u; y++) {
        for (var x = 0u; x < 3u; x++) {
            let part = across[x] * up[y];
            if (part > 0.0) { sum += part * textureLoad(larger, place * 2u + vec2u(x, y), 0); }
        }
    }
    return sum;
}`;

export class OpenGLMipmaps {
    private colorPipeline: GPURenderPipeline | null = null;
    private depthPipeline: GPURenderPipeline | null = null;
    private readonly groups = new WeakMap<GPUTextureView, GPUBindGroup>();

    constructor(readonly device: GPUDevice) {}

    private createPipeline(isDepth: boolean): GPURenderPipeline {
        const module = this.device.createShaderModule({ label: "OpenGL mipmaps", code: mipmapShader(isDepth) });
        return this.device.createRenderPipeline({
            label: "OpenGL mipmaps", layout: "auto", vertex: { module, entryPoint: "vertexMain" },
            fragment: { module, entryPoint: "fragmentMain", targets: isDepth ? [] : [{ format: "rgba8unorm" }] },
            ...(isDepth && { depthStencil: { format: DEPTH_LAYOUT, depthWriteEnabled: true, depthCompare: "always" as const } }),
        });
    }

    /** Runs the record at `i`. */
    make(textures: TextureStore, open: () => GPUCommandEncoder, I: Int32Array, i: number): void {
        const id = I[i + CI_MIPMAPS_ID], sides = I[i + CI_MIPMAPS_SIDES], firstSide = I[i + CI_MIPMAPS_FIRST_SIDE], endSide = I[i + CI_MIPMAPS_END_SIDE], base = I[i + CI_MIPMAPS_BASE];
        const indexes: number[] = [];
        for (let level = base + 1; level <= I[i + CI_MIPMAPS_LAST]; level++) for (let side = firstSide; side < endSide; side++) indexes.push(level * sides + side);
        // The images are there from here on, whatever they show.
        const made = textures.targets(id, indexes, true, open);
        if (!made || I[i + CI_MIPMAPS_REPEATED]) return;
        const encoder = open(), images: StoredImage[] = [];
        for (let side = firstSide; side < endSide; side++) {
            const image = textures.source(id, base * sides + side, open);
            if (!image) return;
            images.push(image);
        }
        images.push(...made);
        const isDepth = images[0].texture.format === DEPTH_LAYOUT;
        const pipeline = isDepth ? this.depthPipeline ??= this.createPipeline(true) : this.colorPipeline ??= this.createPipeline(false);
        for (let k = 0; k < made.length; k++) {
            const { view } = made[k];
            const pass = encoder.beginRenderPass(isDepth ? {
                colorAttachments: [],
                depthStencilAttachment: { view, depthLoadOp: "clear", depthStoreOp: "store", depthClearValue: 1, stencilLoadOp: "clear", stencilStoreOp: "store" },
            } : { colorAttachments: [{ view, loadOp: "clear", storeOp: "store" }] });
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, this.groupOf(pipeline, images[k], isDepth));
            pass.draw(3);
            pass.end();
        }
    }

    private groupOf(pipeline: GPURenderPipeline, { view, texture, mipLevel, side }: StoredImage, isDepth: boolean): GPUBindGroup {
        let group = this.groups.get(view);
        if (!group) {
            const resource = isDepth ? texture.createView({
                aspect: "depth-only", dimension: "2d", baseMipLevel: mipLevel, mipLevelCount: 1, baseArrayLayer: side, arrayLayerCount: 1,
            }) : view;
            this.groups.set(view, group = this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource }] }));
        }
        return group;
    }
}
