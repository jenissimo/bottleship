/** The values of depth-pixels.ts in depth images. WebGPU copies neither of the two into the other, so draws do it. */

import { DEPTH_LAYOUT } from "../../../modules/opengl32/texel-layout";
import type { StoredImage } from "./texture-store";

const VERTEX = /* wgsl */`
struct Corner { @builtin(position) position: vec4f, @location(0) place: vec2f }

@vertex fn vertexMain(@builtin(vertex_index) corner: u32) -> Corner {
    let place = vec2f(f32(corner & 1u), f32(corner >> 1u)) * 2.0;
    return Corner(vec4f(place * 2.0 - 1.0, 0.0, 1.0), vec2f(place.x, 1.0 - place.y));
}`;

// Multiples of 1 / 2^24 give back every value: a quotient by 2^24 - 1 can be off by more than half a step.
export const DEPTH_WRITER = /* wgsl */`${VERTEX}
@group(0) @binding(0) var texels: texture_2d<u32>;
override stencilBit: u32 = 0u;

fn valueAt(place: vec2f) -> u32 { return textureLoad(texels, vec2u(place * vec2f(textureDimensions(texels))), 0).r; }

@fragment fn writeDepth(corner: Corner) -> @builtin(frag_depth) f32 {
    let depth = valueAt(corner.place) >> 8u;
    return f32(depth + (depth >> 23u)) / 16777216.0;
}

@fragment fn writeStencil(corner: Corner) {
    if (stencilBit != 0u && (valueAt(corner.place) & stencilBit) == 0u) { discard; }
}`;

export const DEPTH_READER = /* wgsl */`${VERTEX}
@group(0) @binding(0) var depths: texture_depth_2d;
@group(0) @binding(1) var stencils: texture_2d<u32>;

@fragment fn readTexel(corner: Corner) -> @location(0) vec4f {
    let texel = vec2u(corner.position.xy);
    let steps = u32(textureLoad(depths, texel, 0) * 16777216.0);
    let depth = steps - u32(steps > 8388608u);
    return unpack4x8unorm((depth << 8u) | textureLoad(stencils, texel, 0).r);
}`;

/** For the pipeline that writes depth; the others write one bit of the stencil values, or 0 into all of them. */
const DEPTH_ONLY = -1;

export class OpenGLDepthTexels {
    private readonly writer: GPUShaderModule;
    private readonly writerLayout: GPUBindGroupLayout;
    private readonly writers = new Map<number, GPURenderPipeline>();
    private reader: GPURenderPipeline | null = null;

    constructor(private readonly device: GPUDevice) {
        this.writer = device.createShaderModule({ label: "OpenGL depth texels", code: DEPTH_WRITER });
        this.writerLayout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "uint" } }] });
    }

    /** Writes a rectangle of an image. The texture that comes back has to live until the commands are submitted. */
    write(encoder: GPUCommandEncoder, { view, width: across, height: down }: StoredImage, values: Uint8Array, hasStencil: boolean, x: number, y: number, width: number, height: number): GPUTexture {
        const { device } = this, whole = width === across && height === down;
        const texels = device.createTexture({ label: "OpenGL depth texels", size: { width, height }, format: "r32uint", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
        device.queue.writeTexture({ texture: texels }, values as Uint8Array<ArrayBuffer>, { bytesPerRow: width * 4 }, { width, height });
        const pass = encoder.beginRenderPass({
            colorAttachments: [],
            depthStencilAttachment: {
                view, depthLoadOp: whole ? "clear" : "load", depthStoreOp: "store", depthClearValue: 1,
                stencilLoadOp: whole ? "clear" : "load", stencilStoreOp: "store", stencilClearValue: 0,
            },
        });
        pass.setViewport(x, y, width, height, 0, 1);
        pass.setScissorRect(x, y, width, height);
        pass.setBindGroup(0, device.createBindGroup({ layout: this.writerLayout, entries: [{ binding: 0, resource: texels.createView() }] }));
        const draw = (stencilBit: number): void => {
            pass.setPipeline(this.writerFor(stencilBit));
            pass.draw(3);
        };
        draw(DEPTH_ONLY);
        if (hasStencil) {
            let used = 0;
            for (let i = 0; i < values.length; i += 4) used |= values[i];
            pass.setStencilReference(0);
            if (!whole) draw(0);
            pass.setStencilReference(0xFF);
            for (let bit = 1; bit < 0x100; bit <<= 1) if (used & bit) draw(bit);
        }
        pass.end();
        return texels;
    }

    /** Makes a texture with the values of an image, for the caller to destroy. */
    read(encoder: GPUCommandEncoder, { texture, mipLevel, side, width, height }: StoredImage): GPUTexture {
        const { device } = this;
        const values = device.createTexture({ label: "OpenGL depth values", size: { width, height }, format: "rgba8unorm", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
        if (!this.reader) {
            const module = device.createShaderModule({ label: "OpenGL depth values", code: DEPTH_READER });
            this.reader = device.createRenderPipeline({
                label: "OpenGL depth values", layout: "auto", vertex: { module, entryPoint: "vertexMain" },
                fragment: { module, entryPoint: "readTexel", targets: [{ format: "rgba8unorm" }] },
            });
        }
        const part = (aspect: GPUTextureAspect): GPUTextureView =>
            texture.createView({ aspect, dimension: "2d", baseMipLevel: mipLevel, mipLevelCount: 1, baseArrayLayer: side, arrayLayerCount: 1 });
        const pass = encoder.beginRenderPass({ colorAttachments: [{ view: values.createView(), loadOp: "clear", storeOp: "store" }] });
        pass.setPipeline(this.reader);
        pass.setBindGroup(0, device.createBindGroup({
            layout: this.reader.getBindGroupLayout(0), entries: [{ binding: 0, resource: part("depth-only") }, { binding: 1, resource: part("stencil-only") }],
        }));
        pass.draw(3);
        pass.end();
        return values;
    }

    private writerFor(stencilBit: number): GPURenderPipeline {
        let pipeline = this.writers.get(stencilBit);
        if (!pipeline) {
            const { device, writer: module } = this, isDepth = stencilBit === DEPTH_ONLY, stencil: GPUStencilFaceState = isDepth ? {} : { compare: "always", passOp: "replace" };
            this.writers.set(stencilBit, pipeline = device.createRenderPipeline({
                label: "OpenGL depth texels", layout: device.createPipelineLayout({ bindGroupLayouts: [this.writerLayout] }),
                vertex: { module, entryPoint: "vertexMain" },
                fragment: { module, entryPoint: isDepth ? "writeDepth" : "writeStencil", constants: isDepth ? {} : { stencilBit }, targets: [] },
                depthStencil: {
                    format: DEPTH_LAYOUT, depthWriteEnabled: isDepth, depthCompare: "always",
                    stencilFront: stencil, stencilBack: stencil, stencilWriteMask: isDepth ? 0 : stencilBit || 0xFF,
                },
            }));
        }
        return pipeline;
    }
}
