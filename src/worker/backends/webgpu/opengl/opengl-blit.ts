/**
 * glBlitFramebuffer, and glDrawPixels and glCopyPixels of depth and stencil values. A copy of WebGPU knows no
 * scissor, no other size, format, row order or number of samples, so draws do it: one for the colours, one for the
 * depth, and nine for the stencil values, which no shader can write.
 */

import { GL_COLOR_BUFFER_BIT, GL_DEPTH_BUFFER_BIT, GL_STENCIL_BUFFER_BIT } from "../../../modules/opengl32/constants";
import {
    BLIT_LINEAR, BLIT_SCISSOR, CI_BLIT_DEPTH_FUNC, CI_BLIT_FLAGS, CI_BLIT_FROM, CI_BLIT_KEPT_STENCIL, CI_BLIT_MASK, CI_BLIT_TO, CI_SCISSOR_H, CI_SCISSOR_W, CI_SCISSOR_X, CI_SCISSOR_Y,
} from "../../../modules/opengl32/context";
import { OUTPUT_BITS } from "../../../modules/opengl32/draw-target";
import { DEPTH_LAYOUT } from "../../../modules/opengl32/texel-layout";
import { mapCompareFunc } from "./gl-state-map";
import type { OpenGLPasses, PassTarget } from "./opengl-passes";
import { scissorRect, type RenderRect } from "./opengl-render-space";

export const enum BlitPart { COLOR = 0, DEPTH, STENCIL }

/** An image to read. */
export interface BlitSource {
    readonly texture: GPUTexture;
    readonly mipLevel: number;
    readonly side: number;
    /** In pixels of the program, and how many texels one of them is. */
    readonly width: number;
    readonly height: number;
    readonly scale: number;
    /** 0 for one. */
    readonly samples: number;
    readonly bottomUp: boolean;
    /** No shader can read it as it is: the pass writes to it, or it was not made for that. */
    readonly mustCopy: boolean;
}

/** One direction of a frame buffer: its size and scale, and whether the last pixel comes first. */
interface Axis { readonly size: number; readonly scale: number; readonly reversed: boolean }

/** Factor and offset that make the place of a texel from the position of a fragment. */
export function texelPlace(target: Axis, source: Axis, from0: number, from1: number, to0: number, to1: number): [factor: number, offset: number] {
    const stretch = (from1 - from0) / (to1 - to0);
    const [a, b] = target.reversed ? [-1 / target.scale, target.size] : [1 / target.scale, 0];
    const [c, d] = source.reversed ? [-source.scale, source.size * source.scale] : [source.scale, 0];
    return [a * stretch * c, ((b - to0) * stretch + from0) * c + d];
}

/** The first and the last place between two edges that belongs to a texel there. */
function texelsOf({ size, scale, reversed }: Axis, from0: number, from1: number): [first: number, last: number] {
    const [a, b] = reversed ? [size - from0, size - from1] : [from0, from1];
    return [Math.min(a, b) * scale + 0.25, Math.max(a, b) * scale - 0.25];
}

const between = (a: RenderRect, b: RenderRect): RenderRect | null => {
    const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y), w = Math.min(a.x + a.w, b.x + b.w) - x, h = Math.min(a.y + a.h, b.y + b.h) - y;
    return w > 0 && h > 0 ? { x, y, w, h } : null;
};

/** The pixels of the target that a BLIT record can change. */
function areaOf({ guestW, guestH, scale, renderW, renderH, bottomUp }: PassTarget, I: Int32Array, i: number): RenderRect | null {
    const rect = (x: number, y: number, w: number, h: number): RenderRect | null => scissorRect(x, y, w, h, guestW, guestH, scale, renderW, renderH, bottomUp);
    const [x0, y0, x1, y1] = I.subarray(i + CI_BLIT_TO, i + CI_BLIT_TO + 4);
    const area = rect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
    if (!area || !(I[i + CI_BLIT_FLAGS] & BLIT_SCISSOR)) return area;
    const box = rect(I[i + CI_SCISSOR_X], I[i + CI_SCISSOR_Y], I[i + CI_SCISSOR_W], I[i + CI_SCISSOR_H]);
    return box && between(area, box);
}

/** What makes one pipeline differ from another. */
export interface BlitShape {
    readonly part: BlitPart;
    readonly linear: boolean;
    /** Samples of the source and of the target, 0 for one. */
    readonly from: number;
    readonly to: number;
    readonly outputs: number;
}

export function blitShader({ part, linear, from, to, outputs }: BlitShape): string {
    const isColor = part === BlitPart.COLOR, bySample = from > 0 && to > 0, dimension = from ? "multisampled_2d" : "2d";
    const load = (sample: string | number): string => `textureLoad(source, vec2i(texel), ${sample})`, texel = load(bySample ? "sampleIndex" : 0);
    const color = from && !bySample ? `(${Array.from({ length: from }, (_, sample) => load(sample)).join(" + ")}) / ${from}.0`
        : linear ? "textureSampleLevel(source, linearSampler, texel / place.size, 0.0)" : texel;
    const colors = Array.from({ length: outputs }, (_, output) => output);
    return /* wgsl */`
struct Place { factor: vec2f, offset: vec2f, size: vec2f, low: vec2f, high: vec2f }
@group(0) @binding(0) var<uniform> place: Place;
@group(0) @binding(1) var source: ${part === BlitPart.DEPTH ? `texture_depth_${dimension}` : `texture_${dimension}<${isColor ? "f32" : "u32"}>`};
${isColor && !from ? "@group(0) @binding(2) var linearSampler: sampler;" : ""}
${isColor ? `struct Colors { ${colors.map(output => `@location(${output}) color${output}: vec4f`).join(", ")} }` : ""}
${part === BlitPart.STENCIL ? "override stencilBit: u32;" : ""}

@vertex fn vertexMain(@builtin(vertex_index) corner: u32) -> @builtin(position) vec4f {
    return vec4f(f32(corner & 1u) * 4.0 - 1.0, f32(corner >> 1u) * 4.0 - 1.0, 0.0, 1.0);
}

@fragment fn fragmentMain(@builtin(position) position: vec4f${bySample ? ", @builtin(sample_index) sampleIndex: u32" : ""})${isColor ? " -> Colors" : part === BlitPart.DEPTH ? " -> @builtin(frag_depth) f32" : ""} {
    let texel = clamp(position.xy * place.factor + place.offset, place.low, place.high);
    if (any(texel < vec2f(0.0)) || any(texel >= place.size)) { discard; }
    ${isColor ? `let color = ${color}; return Colors(${colors.map(() => "color").join(", ")});`
        : part === BlitPart.DEPTH ? `return ${texel};` : `if (stencilBit != 0u && (${texel}.r & stencilBit) == 0u) { discard; }`}
}`;
}

/** Bytes between the uniforms of two blits, and those of one. */
const SLOT = 256, PLACE_BYTES = 40;
/** No image is as large. */
const FAR = 1e6;
const FIRST_SLOTS = 16;

export class OpenGLBlitter {
    private readonly pipelines = new Map<string, GPURenderPipeline>();
    private readonly layouts = new Map<string, GPUBindGroupLayout>();
    private groups = new WeakMap<GPUTexture, Map<string, GPUBindGroup>>();
    private readonly linearSampler: GPUSampler;
    /** The last copy of each format. */
    private readonly copies = new Map<GPUTextureFormat, GPUTexture>();
    /** Alive until the batch that still reads them is submitted. */
    private readonly replaced: { destroy(): void }[] = [];
    private places: GPUBuffer | null = null;
    private used = 0;
    private readonly place = new Float32Array(PLACE_BYTES / 4);

    constructor(readonly device: GPUDevice) {
        this.linearSampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    }

    /** At the start of a batch. */
    begin(): void {
        for (const resource of this.replaced.splice(0)) resource.destroy();
        this.used = 0;
    }

    destroy(): void {
        this.begin();
        for (const copy of this.copies.values()) copy.destroy();
        this.copies.clear();
        this.places?.destroy();
        this.places = null;
    }

    /** Draws the BLIT record at `i` into the target, whose pass may end first. `sourceOf` gives the image of the colours, or that of depth and stencil, `zoomed` the corners of an image that glPixelZoom made larger or smaller. */
    blit(
        passes: OpenGLPasses, target: PassTarget, I: Int32Array, i: number, sourceOf: (part: BlitPart) => BlitSource | null, zoomed?: ArrayLike<number>,
    ): void {
        const mask = I[i + CI_BLIT_MASK], area = areaOf(target, I, i);
        if (!area) return;
        const readable = (part: BlitPart): BlitSource | null => {
            const source = sourceOf(part);
            return source?.mustCopy ? this.copyOf(source, passes.open()) : source;
        };
        const color = mask & GL_COLOR_BUFFER_BIT ? readable(BlitPart.COLOR) : null;
        const depthStencil = mask & (GL_DEPTH_BUFFER_BIT | GL_STENCIL_BUFFER_BIT) ? readable(BlitPart.DEPTH) : null;
        const source = color ?? depthStencil;
        if (!source) return;

        const at = this.keepPlace(target, source, I.subarray(i + CI_BLIT_FROM, i + CI_BLIT_FROM + 4), zoomed ?? I.subarray(i + CI_BLIT_TO, i + CI_BLIT_TO + 4), !!zoomed), pass = passes.begin(target);
        pass.setViewport(0, 0, target.renderW, target.renderH, 0, 1);
        pass.setScissorRect(area.x, area.y, area.w, area.h);
        const draw = (from: BlitSource, part: BlitPart, linear: boolean, rule: number, stencilBit = 0): void => {
            pass.setPipeline(this.pipelineFor(target, { part, linear, from: from.samples, to: target.samples, outputs: target.colors.length }, rule, stencilBit));
            pass.setBindGroup(0, this.groupOf(from, part), [at]);
            pass.draw(3);
        };
        // The window has more texels than pixels when it is drawn in a higher resolution.
        if (color) draw(color, BlitPart.COLOR, !color.samples && ((I[i + CI_BLIT_FLAGS] & BLIT_LINEAR) !== 0 || color.scale !== 1), 0);
        if (!depthStencil) return;
        if (mask & GL_DEPTH_BUFFER_BIT) draw(depthStencil, BlitPart.DEPTH, false, I[i + CI_BLIT_DEPTH_FUNC]);
        const written = ~I[i + CI_BLIT_KEPT_STENCIL] & 0xFF;
        if (mask & GL_STENCIL_BUFFER_BIT && written) {
            pass.setStencilReference(0);
            draw(depthStencil, BlitPart.STENCIL, false, written);
            pass.setStencilReference(0xFF);
            for (let bit = 1; bit < 0x100; bit <<= 1) if (written & bit) draw(depthStencil, BlitPart.STENCIL, false, bit, bit);
        }
    }

    private copyOf(source: BlitSource, encoder: GPUCommandEncoder): BlitSource {
        const { texture, mipLevel, side } = source, { format, sampleCount } = texture, size = texelSize(source);
        let copy = this.copies.get(format);
        if (!copy || copy.width !== size[0] || copy.height !== size[1] || copy.sampleCount !== sampleCount) {
            if (copy) this.replaced.push(copy);
            copy = this.device.createTexture({
                label: "OpenGL blit", size, format, sampleCount, usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING | (sampleCount > 1 ? GPUTextureUsage.RENDER_ATTACHMENT : 0),
            });
            this.copies.set(format, copy);
        }
        encoder.copyTextureToTexture({ texture, mipLevel, origin: { x: 0, y: 0, z: side } }, { texture: copy }, size);
        return { ...source, texture: copy, mipLevel: 0, side: 0 };
    }

    /**
     * Writes the uniforms of a blit, which hold for all of its draws, and tells where they are. `inside`: a pixel at the
     * edge has more than one texel in a higher resolution, and those beside the image take what is next to them in it.
     */
    private keepPlace(target: PassTarget, source: BlitSource, from: ArrayLike<number>, to: ArrayLike<number>, inside: boolean): number {
        const { device, place } = this;
        const columns: Axis = { size: source.width, scale: source.scale, reversed: false }, rows: Axis = { size: source.height, scale: source.scale, reversed: !source.bottomUp };
        const across = texelPlace({ size: target.guestW, scale: target.scale, reversed: false }, columns, from[0], from[2], to[0], to[2]);
        const up = texelPlace({ size: target.guestH, scale: target.scale, reversed: !target.bottomUp }, rows, from[1], from[3], to[1], to[3]);
        const [left, right] = inside ? texelsOf(columns, from[0], from[2]) : [-FAR, FAR], [top, bottom] = inside ? texelsOf(rows, from[1], from[3]) : [-FAR, FAR];
        place.set([across[0], up[0], across[1], up[1], ...texelSize(source), left, top, right, bottom]);
        if (!this.places || this.used === this.places.size) {
            if (this.places) this.replaced.push(this.places);
            this.places = device.createBuffer({ label: "OpenGL blits", size: this.places ? this.places.size * 2 : FIRST_SLOTS * SLOT, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
            this.groups = new WeakMap();
            this.used = 0;
        }
        const at = this.used;
        this.used += SLOT;
        device.queue.writeBuffer(this.places, at, place);
        return at;
    }

    private groupOf({ texture, mipLevel, side, samples }: BlitSource, part: BlitPart): GPUBindGroup {
        let known = this.groups.get(texture);
        if (!known) this.groups.set(texture, known = new Map());
        const name = `${part}|${mipLevel}|${side}`;
        let group = known.get(name);
        if (!group) {
            const view = texture.createView({
                dimension: "2d", aspect: part === BlitPart.DEPTH ? "depth-only" : part === BlitPart.STENCIL ? "stencil-only" : "all",
                baseMipLevel: mipLevel, mipLevelCount: 1, baseArrayLayer: side, arrayLayerCount: 1,
            });
            known.set(name, group = this.device.createBindGroup({
                layout: this.layoutOf(part, samples),
                entries: [
                    { binding: 0, resource: { buffer: this.places!, size: PLACE_BYTES } }, { binding: 1, resource: view },
                    ...(part === BlitPart.COLOR && !samples ? [{ binding: 2, resource: this.linearSampler }] : []),
                ],
            }));
        }
        return group;
    }

    private layoutOf(part: BlitPart, samples: number): GPUBindGroupLayout {
        const name = `${part}|${samples}`, multisampled = samples > 0, visibility = GPUShaderStage.FRAGMENT, isColor = part === BlitPart.COLOR;
        let layout = this.layouts.get(name);
        if (!layout) {
            this.layouts.set(name, layout = this.device.createBindGroupLayout({
                entries: [
                    { binding: 0, visibility, buffer: { hasDynamicOffset: true, minBindingSize: PLACE_BYTES } },
                    { binding: 1, visibility, texture: { multisampled, sampleType: part === BlitPart.DEPTH ? "depth" : part === BlitPart.STENCIL ? "uint" : multisampled ? "unfilterable-float" : "float" } },
                    ...(isColor && !multisampled ? [{ binding: 2, visibility, sampler: {} }] : []),
                ],
            }));
        }
        return layout;
    }

    /** `rule`: the comparison of depth values, the bits of stencil values that are written. */
    private pipelineFor({ format, components, depthStencil, colors, outputSet }: PassTarget, shape: BlitShape, rule: number, stencilBit: number): GPURenderPipeline {
        const { part, linear, from, to } = shape, isColor = part === BlitPart.COLOR;
        const name = [part, +linear, from, to, format, outputSet, isColor ? components : 0, +!!depthStencil, rule, stencilBit].join("|");
        let pipeline = this.pipelines.get(name);
        if (!pipeline) {
            const { device } = this, module = device.createShaderModule({ label: "OpenGL blit", code: blitShader(shape) });
            const last = (1 << OUTPUT_BITS) - 1, stencil: GPUStencilFaceState = part === BlitPart.STENCIL ? { compare: "always", passOp: "replace" } : {};
            this.pipelines.set(name, pipeline = device.createRenderPipeline({
                label: "OpenGL blit", layout: device.createPipelineLayout({ bindGroupLayouts: [this.layoutOf(part, from)] }),
                vertex: { module, entryPoint: "vertexMain" },
                fragment: {
                    module, entryPoint: "fragmentMain", constants: part === BlitPart.STENCIL ? { stencilBit } : {},
                    targets: colors.map((view, output) => view && ({ format, writeMask: isColor ? components >>> output * OUTPUT_BITS & last : 0 })),
                },
                multisample: { count: to || 1 },
                depthStencil: depthStencil ? {
                    format: DEPTH_LAYOUT, depthWriteEnabled: part === BlitPart.DEPTH, depthCompare: part === BlitPart.DEPTH ? mapCompareFunc(rule) : "always",
                    stencilFront: stencil, stencilBack: stencil, stencilWriteMask: part === BlitPart.STENCIL ? rule : 0,
                } : undefined,
            }));
        }
        return pipeline;
    }
}

const texelSize = ({ texture, mipLevel }: BlitSource): [width: number, height: number] =>
    [Math.max(1, texture.width >> mipLevel), Math.max(1, texture.height >> mipLevel)];
