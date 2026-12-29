/** The render passes of a batch: what they write to, and where one ends and the next begins. */

import { GL_COLOR_BUFFER_BIT, GL_DEPTH_BUFFER_BIT, GL_STENCIL_BUFFER_BIT } from "../../../modules/opengl32/constants";
import { OUTPUT_BITS } from "../../../modules/opengl32/draw-target";
import type { DrawTexture } from "./texture-store";

/** What passes write to: the window, or images of textures. */
export interface PassTarget {
    /** By output, null for one that goes nowhere; and a bit for every other one. */
    readonly colors: readonly (GPUTextureView | null)[];
    readonly outputSet: number;
    readonly depthStencil: GPUTextureView | null;
    readonly format: GPUTextureFormat;
    /** The components that each output has, see GLDrawTarget. */
    readonly components: number;
    /** The size for the program, how many rendered pixels one of its pixels is, and the size in those. */
    readonly guestW: number;
    readonly guestH: number;
    readonly scale: number;
    readonly renderW: number;
    readonly renderH: number;
    /** Images have their lowest row first, the window its highest. */
    readonly bottomUp: boolean;
    /** Of a pixel, 0 for one. */
    readonly samples: number;
    /** Pairs: texture and image. */
    readonly images: readonly number[];
    /** Whether there is something to keep; without it a pass begins with black and with the farthest depth. */
    hasColor: boolean;
    hasDepthStencil: boolean;
}

/** Whether a pass writes to one of these images of a texture. */
export function writesTo({ images }: PassTarget, id: number, from: number, to: number): boolean {
    for (let k = 0; k < images.length; k += 2) if (images[k] === id && images[k + 1] >= from && images[k + 1] < to) return true;
    return false;
}

/** Whether draws to `target` can read the texture: WebGPU refuses an image that a pass writes to, and GL leaves the result open. */
export const canSample = (target: PassTarget, id: number, { from, to }: DrawTexture): boolean => !writesTo(target, id, from, to);

const clamp = (value: number): number => Math.min(1, Math.max(0, value));

export class OpenGLPasses {
    private pass: GPURenderPassEncoder | null = null;

    /** `target` is null while images are missing: nothing can be drawn then. */
    constructor(readonly encoder: GPUCommandEncoder, public target: PassTarget | null, private readonly onBegin: () => void) {}

    /** The encoder for commands between the draws. */
    readonly open = (): GPUCommandEncoder => {
        this.end();
        return this.encoder;
    };

    use(target: PassTarget | null): void {
        this.end();
        this.target = target;
    }

    end(): void {
        this.pass?.end();
        this.pass = null;
    }

    /** The pass for the next draw to `target`, which is the present one. */
    begin(target: PassTarget): GPURenderPassEncoder {
        if (!this.pass) {
            this.pass = this.encode(target, 0, 0, 0, 0, 1, 1, 0);
            this.onBegin();
        }
        return this.pass;
    }

    /** Gives a target that has nothing to keep what a pass begins with, for a command that reads it. */
    fill(target: PassTarget): void {
        if (target.hasColor && target.hasDepthStencil) return;
        this.end();
        this.encode(target, 0, 0, 0, 0, 1, 1, 0).end();
    }

    /** Clears the buffers of a GL mask, all of each. */
    clear(mask: number, r: number, g: number, b: number, a: number, depth: number, stencil: number): void {
        const { target } = this;
        if (!target || !(mask & (GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT | GL_STENCIL_BUFFER_BIT))) return;
        this.end();
        this.encode(target, mask, r, g, b, a, depth, stencil).end();
    }

    private encode(target: PassTarget, mask: number, r: number, g: number, b: number, a: number, depth: number, stencil: number): GPURenderPassEncoder {
        const { colors, depthStencil, components, hasColor, hasDepthStencil } = target;
        const clearsColor = (mask & GL_COLOR_BUFFER_BIT) !== 0, clearsDepth = (mask & GL_DEPTH_BUFFER_BIT) !== 0, clearsStencil = (mask & GL_STENCIL_BUFFER_BIT) !== 0;
        target.hasColor = target.hasDepthStencil = true;
        return this.encoder.beginRenderPass({
            colorAttachments: colors.map((view, output): GPURenderPassColorAttachment | null => {
                if (!view) return null;
                const has = (component: number): boolean => clearsColor && (components >>> output * OUTPUT_BITS & component) !== 0;
                return {
                    view, loadOp: clearsColor || !hasColor ? "clear" : "load", storeOp: "store",
                    // What an image does not store reads as black and opaque.
                    clearValue: { r: has(1) ? clamp(r) : 0, g: has(2) ? clamp(g) : 0, b: has(4) ? clamp(b) : 0, a: has(8) ? clamp(a) : 1 },
                };
            }),
            ...(depthStencil && {
                depthStencilAttachment: {
                    view: depthStencil,
                    depthLoadOp: clearsDepth || !hasDepthStencil ? "clear" : "load", depthStoreOp: "store", depthClearValue: clearsDepth ? clamp(depth) : 1,
                    stencilLoadOp: clearsStencil || !hasDepthStencil ? "clear" : "load", stencilStoreOp: "store", stencilClearValue: clearsStencil ? stencil >>> 0 : 0,
                },
            }),
        });
    }
}
