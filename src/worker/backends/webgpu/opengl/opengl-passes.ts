/** The render passes of a batch: what they write to, and where one ends and the next begins. */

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

/** What a pass clears at its start, with values from 0 to 1. */
export interface PassClear {
    /** By output, see GLDrawTarget; one without any here stays. */
    readonly components: number;
    readonly color: GPUColorDict;
    /** Null for what stays. */
    readonly depth: number | null;
    readonly stencil: number | null;
}
const NOTHING: PassClear = { components: 0, color: { r: 0, g: 0, b: 0, a: 1 }, depth: null, stencil: null };

/** A value for a buffer of numbers from 0 to 1; WebGPU refuses one that is no number. */
export const unit = (value: number): number => value > 0 ? Math.min(1, value) : 0;

export class OpenGLPasses {
    private pass: GPURenderPassEncoder | null = null;
    /** Finds the target, null for one that is always the same. */
    private find: (() => PassTarget | null) | null = null;
    private isFound = true;
    private onEnd: (() => void) | null = null;

    constructor(readonly encoder: GPUCommandEncoder, private found: PassTarget | null, private readonly onBegin: () => void) {}

    /** Null while images are missing: nothing can be drawn then. */
    get target(): PassTarget | null {
        if (!this.isFound) {
            this.isFound = true;
            this.found = this.find!();
        }
        return this.found;
    }

    /** The encoder for commands between the draws. */
    readonly open = (): GPUCommandEncoder => {
        this.end();
        return this.encoder;
    };

    /** A function finds images when a command needs them: until then other commands can still make them. */
    use(target: PassTarget | null | (() => PassTarget | null)): void {
        this.end();
        this.find = typeof target === "function" ? target : null;
        this.isFound = !this.find;
        if (typeof target !== "function") this.found = target;
    }

    /** The images of a texture can be in another GPU texture from here on. */
    moved(id: number): void {
        if (!this.find || !this.isFound || this.found?.images.includes(id) === false) return;
        this.end();
        this.isFound = false;
    }

    end(): void {
        const { pass, onEnd } = this;
        this.pass = this.onEnd = null;
        pass?.end();
        onEnd?.();
    }

    /** Begins a pass that has more attachments than those of the target, from `location` on, and tells when it is over. */
    beginWith(target: PassTarget, location: number, attachments: readonly GPURenderPassColorAttachment[], onEnd: () => void): void {
        this.end();
        this.start(target, NOTHING, [...Array.from({ length: location - target.colors.length }, () => null), ...attachments]);
        this.onEnd = onEnd;
    }

    /** The pass for the next draw to `target`, which is the present one. */
    begin(target: PassTarget): GPURenderPassEncoder {
        return this.pass ?? this.start(target, NOTHING);
    }

    /** Gives a target that has nothing to keep what a pass begins with, for a command that reads it. */
    fill(target: PassTarget): void {
        if (target.hasColor && target.hasDepthStencil) return;
        this.end();
        this.encode(target, NOTHING).end();
    }

    /** Clears whole images of the present target. The draws after it go into the same pass. */
    clear(values: PassClear): void {
        this.end();
        if (this.target) this.start(this.target, values);
    }

    private start(target: PassTarget, values: PassClear, others?: readonly (GPURenderPassColorAttachment | null)[]): GPURenderPassEncoder {
        this.pass = this.encode(target, values, others);
        this.onBegin();
        return this.pass;
    }

    private encode(target: PassTarget, { components, color, depth, stencil }: PassClear, others: readonly (GPURenderPassColorAttachment | null)[] = []): GPURenderPassEncoder {
        const { colors, depthStencil, hasColor, hasDepthStencil } = target, last = (1 << OUTPUT_BITS) - 1;
        target.hasColor = target.hasDepthStencil = true;
        return this.encoder.beginRenderPass({
            colorAttachments: [...colors.map((view, output): GPURenderPassColorAttachment | null => {
                const cleared = components >>> output * OUTPUT_BITS & last;
                return view && {
                    view, loadOp: cleared || !hasColor ? "clear" : "load", storeOp: "store",
                    // What an image does not store reads as black and opaque.
                    clearValue: { r: cleared & 1 ? color.r : 0, g: cleared & 2 ? color.g : 0, b: cleared & 4 ? color.b : 0, a: cleared & 8 ? color.a : 1 },
                };
            }), ...others],
            ...(depthStencil && {
                depthStencilAttachment: {
                    view: depthStencil,
                    depthLoadOp: depth !== null || !hasDepthStencil ? "clear" : "load", depthStoreOp: "store", depthClearValue: depth ?? 1,
                    stencilLoadOp: stencil !== null || !hasDepthStencil ? "clear" : "load", stencilStoreOp: "store", stencilClearValue: stencil ?? 0,
                },
            }),
        });
    }
}
