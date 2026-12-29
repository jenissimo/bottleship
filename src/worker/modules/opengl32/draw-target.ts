/**
 * What draws write to: the window, or images of textures and renderbuffers. The renderer makes passes and pipelines
 * from the numbers.
 */

import { GL_CULL_FACE, GL_FRONT_AND_BACK, GL_MULTISAMPLE, GL_NONE, GL_SAMPLE_ALPHA_TO_COVERAGE, GL_SAMPLE_COVERAGE, GL_TRIANGLES } from "./constants";
import type { OpenGLContext } from "./context";
import type { GLTextureObject } from "./texture-object";

/** An image of a texture, or of a renderbuffer, which is a texture with an id below zero. */
export interface GLAttachment { readonly texture: GLTextureObject; readonly index: number }

export const enum ColorFormat { NONE = 0, WINDOW, RGBA8 }
export const enum DepthFormat { NONE = 0, DEPTH24_STENCIL8 }

/** What each output takes of `colorFormats` and `components`, the first one the lowest bits. */
export const OUTPUT_BITS = 4;
/** The same components for every output. */
export const ofEveryOutput = (components: number): number => Math.imul(components, 0x11111111);
/** A bit for each output. */
export const EVERY_OUTPUT = 0xFF;

export interface GLDrawTarget {
    /** 0 for the window, whose size the presenter knows. */
    readonly width: number;
    readonly height: number;
    /** By the number of the output, null for one without a buffer. The window has none here. */
    readonly outputs: readonly (GLAttachment | null)[];
    /** A bit for every output that takes colours. */
    readonly outputSet: number;
    readonly depthStencil: GLAttachment | null;
    readonly hasDepth: boolean;
    readonly hasStencil: boolean;
    /** ColorFormat of every output. */
    readonly colorFormats: number;
    /** The components that the image of every output has, red in the lowest bit. */
    readonly components: number;
    readonly depthFormat: DepthFormat;
    /** Samples of a pixel in every image, 0 for one. */
    readonly samples: number;
    /** All images of the frame buffer, and the version that their texture had when it was found complete. */
    readonly attachments: readonly GLAttachment[];
    readonly versions: readonly number[];
}

export const WINDOW_TARGET: GLDrawTarget = {
    width: 0, height: 0, outputs: [], outputSet: 1, depthStencil: null, hasDepth: true, hasStencil: true,
    colorFormats: ColorFormat.WINDOW, components: 15, depthFormat: DepthFormat.DEPTH24_STENCIL8, samples: 0, attachments: [], versions: [],
};
const WINDOW_WITHOUT_COLOR: GLDrawTarget = { ...WINDOW_TARGET, outputSet: 0, components: 0 };

/** The window for draws whose first output goes to `buffer`. It takes the colours of that output only. */
export const windowTarget = (buffer: number): GLDrawTarget => buffer === GL_NONE ? WINDOW_WITHOUT_COLOR : WINDOW_TARGET;

/** Whether nothing that is drawn stays anywhere. */
export const isNowhere = ({ colorFormats, depthFormat }: GLDrawTarget): boolean => !colorFormats && !depthFormat;

/** Whether culling leaves nothing of a primitive. Points and lines have no faces. */
export const isCulled = ({ cullFace, enableFlags }: OpenGLContext, mode: number): boolean =>
    mode >= GL_TRIANGLES && cullFace === GL_FRONT_AND_BACK && enableFlags.has(GL_CULL_FACE);

/** What becomes of the samples that a fragment covers: bit 0 takes some away by its alpha, and each bit above it a certain one. */
export function coverageOf({ enableFlags, sampleCoverage, sampleCoverageInvert }: OpenGLContext, { samples, outputs }: GLDrawTarget): number {
    if (!samples || !enableFlags.has(GL_MULTISAMPLE)) return 0;
    let without = 0;
    if (enableFlags.has(GL_SAMPLE_COVERAGE)) {
        const kept = (1 << Math.round(sampleCoverage * samples)) - 1;
        without = sampleCoverageInvert ? kept : (1 << samples) - 1 & ~kept;
    }
    return (outputs[0] && enableFlags.has(GL_SAMPLE_ALPHA_TO_COVERAGE) ? 1 : 0) | without << 1;
}

/** What the colour masks let through of the components, for every output. */
export const writtenComponents = ({ colorMasks }: Pick<OpenGLContext, "colorMasks">, { components }: GLDrawTarget): number => colorMasks & components;
