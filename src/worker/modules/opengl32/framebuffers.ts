/**
 * Frame buffer objects: images of textures and renderbuffers that take the place of the window. A renderbuffer is a
 * texture object with an id below zero, so the renderer knows one kind of image only.
 */

import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { Mem } from "../../core/memory/mem-accessor";
import { capabilitiesOf, maxTextureSize } from "./capabilities";
import {
    GL_COLOR_ATTACHMENT0, GL_INVALID_ENUM, GL_INVALID_FRAMEBUFFER_OPERATION, GL_INVALID_OPERATION, GL_INVALID_VALUE,
    GL_LINEAR, GL_NONE, GL_TEXTURE, GL_TEXTURE_1D, GL_TEXTURE_3D, GL_TEXTURE_CUBE_MAP_POSITIVE_X, MAX_COLOR_ATTACHMENTS, MAX_SAMPLES,
} from "./constants";
import {
    CI_COPY_TEX_DST_X, CI_COPY_TEX_DST_Y, CI_COPY_TEX_DST_Z, CI_COPY_TEX_FLAGS, CI_COPY_TEX_FORMAT, CI_COPY_TEX_H, CI_COPY_TEX_ID, CI_COPY_TEX_IMAGE, CI_COPY_TEX_SOURCE_ID,
    CI_COPY_TEX_SOURCE_IMAGE, CI_COPY_TEX_W, CI_COPY_TEX_X, CI_COPY_TEX_Y, CI_TARGET_COMPONENTS, CI_TARGET_DEPTH_ID, CI_TARGET_DEPTH_IMAGE, CI_TARGET_HEIGHT,
    CI_TARGET_OUTPUTS, CI_TARGET_OUTPUT_COUNT, CI_TARGET_WIDTH, CMD_I32, COPY_DEPTH, COPY_FROM_IMAGE, COPY_REPLACING, GLDrawCommandType, type OpenGLContext,
} from "./context";
import { DEPTH, depthStencilOf, STENCIL } from "./depth-pixels";
import { ColorFormat, DepthFormat, OUTPUT_BITS, windowTarget, type GLAttachment, type GLDrawTarget } from "./draw-target";
import { guestDrawableSize } from "./drawable";
import { createFramebuffer, fail, writeInts, type GLFramebuffer } from "./objects";
import { DEPTH_LAYOUT } from "./texel-layout";
import { applyInternalFormatComponents, baseInternalFormat, isNormalizedColorFormat } from "./texture";
import { createTexture, dimensionsOf, imageTargetOf, mipChainOf, placeInChain, sidesOf, TextureTarget, type GLTextureImage, type GLTextureObject } from "./texture-object";

const GL_FRAMEBUFFER = 0x8D40, GL_READ_FRAMEBUFFER = 0x8CA8, GL_DRAW_FRAMEBUFFER = 0x8CA9, GL_RENDERBUFFER = 0x8D41;
const GL_DEPTH_ATTACHMENT = 0x8D00, GL_STENCIL_ATTACHMENT = 0x8D20, GL_DEPTH_STENCIL_ATTACHMENT = 0x821A;
/** Names of attachment points, those that this context does not have as well. */
const COLOR_ATTACHMENT_NAMES = 16;

const COMPLETE = 0x8CD5, INCOMPLETE_ATTACHMENT = 0x8CD6, INCOMPLETE_MISSING_ATTACHMENT = 0x8CD7, INCOMPLETE_DRAW_BUFFER = 0x8CDB,
    INCOMPLETE_READ_BUFFER = 0x8CDC, UNSUPPORTED = 0x8CDD, INCOMPLETE_MULTISAMPLE = 0x8D56;


/** The components that draws write to an image, by BaseFormat: red 1, green 2, blue 4, alpha 8. Luminance and intensity cannot be drawn to. */
const COMPONENTS: readonly number[] = [15, 7, 8, 0, 0, 0, 1, 3];
const colorComponents = (format: number): number => isNormalizedColorFormat(format, 30) ? COMPONENTS[baseInternalFormat(format)] : 0;

/** Floats, integers and sRGB, first and last of each run of names. They can be drawn to in OpenGL, but not with this renderer yet. */
const OTHER_COLOR_FORMATS: readonly (readonly [number, number])[] = [[0x822D, 0x823C], [0x8814, 0x8815], [0x881A, 0x881B], [0x8C3A, 0x8C3A], [0x8C40, 0x8C43], [0x8D70, 0x8D8F]];
const isOtherColorFormat = (format: number): boolean => OTHER_COLOR_FORMATS.some(([first, last]) => format >= first && format <= last);

// ---- What a frame buffer object makes of its attachments

const everyAttachment = ({ color, depth, stencil }: GLFramebuffer): GLAttachment[] => [...color, depth, stencil].filter(attachment => attachment !== null);
const sameImage = (a: GLAttachment, b: GLAttachment): boolean => a.texture === b.texture && a.index === b.index;
const imageOf = ({ textures }: OpenGLContext, { texture, index }: GLAttachment): GLTextureImage | null =>
    textures.get(texture.id) === texture ? texture.images[index] ?? null : null;

/** What keeps an image from being an attachment, 0 for nothing. `parts` is what it has to have, 0 for colours. */
function faultOf(ctx: OpenGLContext, attachment: GLAttachment, parts: number): number {
    const image = imageOf(ctx, attachment);
    if (!image) return INCOMPLETE_ATTACHMENT;
    const { internalFormat, layout } = image, components = colorComponents(internalFormat);
    if (parts ? (depthStencilOf(internalFormat) & parts) !== parts : !components && !isOtherColorFormat(internalFormat)) return INCOMPLETE_ATTACHMENT;
    const chain = mipChainOf(attachment.texture, true);
    const canDraw = (parts ? layout === DEPTH_LAYOUT : components > 0 && layout === "rgba8unorm") && chain && placeInChain(chain, attachment.index, image) >= 0;
    return canDraw ? 0 : UNSUPPORTED;
}

/** The target of the draws, or the status of a frame buffer that is not complete. */
function examine(ctx: OpenGLContext, framebuffer: GLFramebuffer): GLDrawTarget | number {
    const { color, depth, stencil, drawBuffers, readBuffer } = framebuffer, attachments = everyAttachment(framebuffer);
    if (!attachments.length) return INCOMPLETE_MISSING_ATTACHMENT;
    for (const attachment of color) {
        const fault = attachment && faultOf(ctx, attachment, 0);
        if (fault) return fault;
    }
    const fault = (depth && faultOf(ctx, depth, DEPTH)) || (stencil && faultOf(ctx, stencil, STENCIL));
    if (fault) return fault;
    const outputs: (GLAttachment | null)[] = [];
    let outputSet = 0, colorFormats = 0, components = 0;
    for (let k = 0; k < drawBuffers.length; k++) {
        if (drawBuffers[k] === GL_NONE) continue;
        const output = color[drawBuffers[k] - GL_COLOR_ATTACHMENT0], shift = k * OUTPUT_BITS;
        if (!output) return INCOMPLETE_DRAW_BUFFER;
        while (outputs.length < k) outputs.push(null);
        outputs.push(output);
        outputSet |= 1 << k;
        colorFormats |= ColorFormat.RGBA8 << shift;
        components |= colorComponents(imageOf(ctx, output)!.internalFormat) << shift;
    }
    if (readBuffer !== GL_NONE && !color[readBuffer - GL_COLOR_ATTACHMENT0]) return INCOMPLETE_READ_BUFFER;
    const images = attachments.map(attachment => imageOf(ctx, attachment)!), [{ width, height, samples }] = images;
    if (images.some(image => image.samples !== samples)) return INCOMPLETE_MULTISAMPLE;
    // A pass has flat images of one size, each of them once, and one for depth and stencil.
    if (attachments.some(({ texture }) => texture.target === TextureTarget.D3)) return UNSUPPORTED;
    if (images.some(image => image.width !== width || image.height !== height)) return UNSUPPORTED;
    if (outputs.some((a, k) => a && outputs.some((b, l) => b && k < l && sameImage(a, b)))) return UNSUPPORTED;
    if (depth && stencil && !sameImage(depth, stencil)) return UNSUPPORTED;
    const depthStencil = depth ?? stencil;
    return {
        width, height, outputs, outputSet, depthStencil, hasDepth: depth !== null, hasStencil: stencil !== null, colorFormats, components,
        depthFormat: depthStencil ? DepthFormat.DEPTH24_STENCIL8 : DepthFormat.NONE, samples,
        attachments, versions: attachments.map(({ texture }) => texture.version),
    };
}

function isCurrent({ textures }: OpenGLContext, { attachments, versions }: GLDrawTarget): boolean {
    for (let i = 0; i < attachments.length; i++) {
        const { texture } = attachments[i];
        if (texture.version !== versions[i] || textures.get(texture.id) !== texture) return false;
    }
    return true;
}

/** What a frame buffer is for draws, or the status of one that is not complete. */
export function targetOf(ctx: OpenGLContext, framebuffer: GLFramebuffer): GLDrawTarget | number {
    if (framebuffer.target && isCurrent(ctx, framebuffer.target)) return framebuffer.target;
    const target = examine(ctx, framebuffer);
    framebuffer.target = typeof target === "number" ? null : target;
    return target;
}

function recordTarget({ commands }: OpenGLContext, { width, height, outputs, depthStencil, components }: GLDrawTarget): void {
    const i = commands.alloc(GLDrawCommandType.TARGET) * CMD_I32, I = commands.i32;
    I[i + CI_TARGET_WIDTH] = width;
    I[i + CI_TARGET_HEIGHT] = height;
    I[i + CI_TARGET_DEPTH_ID] = depthStencil?.texture.id ?? 0;
    I[i + CI_TARGET_DEPTH_IMAGE] = depthStencil?.index ?? 0;
    I[i + CI_TARGET_COMPONENTS] = components;
    I[i + CI_TARGET_OUTPUT_COUNT] = outputs.length;
    for (let k = 0; k < outputs.length; k++) {
        I[i + CI_TARGET_OUTPUTS + k * 2] = outputs[k]?.texture.id ?? 0;
        I[i + CI_TARGET_OUTPUTS + k * 2 + 1] = outputs[k]?.index ?? 0;
    }
}

/** What the draw or clear that is about to be recorded writes to; null after an error, for a frame buffer that is not complete. */
export function useDrawTarget(ctx: OpenGLContext): GLDrawTarget | null {
    const target = targetOf(ctx, ctx.objects.drawFramebuffer), { commands } = ctx;
    if (typeof target === "number") {
        fail(ctx, GL_INVALID_FRAMEBUFFER_OPERATION);
        return null;
    }
    if (commands.target !== target) {
        commands.target = target;
        recordTarget(ctx, target);
    }
    for (let k = 0; k < target.outputs.length; k++) {
        const output = target.outputs[k];
        if (output) commands.textureChanges.leaveToRenderer(output.texture, output.index);
    }
    if (target.depthStencil) commands.textureChanges.leaveToRenderer(target.depthStencil.texture, target.depthStencil.index);
    return target;
}

/** The size of what draws write to, in pixels of the program. */
export function drawSize(ctx: OpenGLContext): { readonly width: number; readonly height: number } {
    const { drawFramebuffer } = ctx.objects, target = drawFramebuffer.name ? targetOf(ctx, drawFramebuffer) : 0;
    return typeof target === "number" ? guestDrawableSize(ctx.drawableDC) : target;
}

/** Where pixels are read from: an image, or null for the window; undefined after an error, as without a read buffer. Only glBlitFramebuffer reads an image with samples. */
export function readSource(ctx: OpenGLContext): GLAttachment | null | undefined {
    const { readFramebuffer } = ctx.objects;
    if (!readFramebuffer.name && readFramebuffer.readBuffer !== GL_NONE) return null;
    const target = targetOf(ctx, readFramebuffer), source = readFramebuffer.color[readFramebuffer.readBuffer - GL_COLOR_ATTACHMENT0], isComplete = typeof target !== "number";
    if (isComplete && !target.samples && source) return source;
    fail(ctx, isComplete ? GL_INVALID_OPERATION : GL_INVALID_FRAMEBUFFER_OPERATION);
    return undefined;
}

/** The same for depth values, `parts` telling whether stencil values are wanted as well. */
export function readDepthSource(ctx: OpenGLContext, parts: number): GLAttachment | null | undefined {
    const { readFramebuffer } = ctx.objects;
    if (!readFramebuffer.name) return null;
    const target = targetOf(ctx, readFramebuffer), isComplete = typeof target !== "number";
    if (isComplete && !target.samples && (target.hasDepth || !(parts & DEPTH)) && (target.hasStencil || !(parts & STENCIL))) return target.depthStencil;
    fail(ctx, isComplete ? GL_INVALID_OPERATION : GL_INVALID_FRAMEBUFFER_OPERATION);
    return undefined;
}

/** Records that the renderer copies pixels of `source` into an image; `replacing` when nothing else of the image stays. */
export function recordCopy(
    { commands }: OpenGLContext, source: GLAttachment | null, { id, images }: GLTextureObject, index: number, replacing: boolean,
    x: number, y: number, width: number, height: number, toX = 0, toY = 0, toZ = 0,
): void {
    const i = commands.alloc(GLDrawCommandType.COPY_TEX_IMAGE) * CMD_I32, I = commands.i32;
    I[i + CI_COPY_TEX_ID] = id;
    I[i + CI_COPY_TEX_IMAGE] = index;
    I[i + CI_COPY_TEX_FLAGS] = (replacing ? COPY_REPLACING : 0) | (source ? COPY_FROM_IMAGE : 0) | (images[index]!.layout === DEPTH_LAYOUT ? COPY_DEPTH : 0);
    I[i + CI_COPY_TEX_SOURCE_ID] = source?.texture.id ?? 0;
    I[i + CI_COPY_TEX_SOURCE_IMAGE] = source?.index ?? 0;
    I[i + CI_COPY_TEX_FORMAT] = images[index]!.internalFormat;
    I[i + CI_COPY_TEX_X] = x;
    I[i + CI_COPY_TEX_Y] = y;
    I[i + CI_COPY_TEX_W] = width;
    I[i + CI_COPY_TEX_H] = height;
    I[i + CI_COPY_TEX_DST_X] = toX;
    I[i + CI_COPY_TEX_DST_Y] = toY;
    I[i + CI_COPY_TEX_DST_Z] = toZ;
}

/** The renderer answers so many questions about the same depth values one by one. A program with more of them, as for each of its lens flares, waits once for all values. */
const DEPTHS_READ_ALONE = 2;

/** All depth values of the window, or null while single ones are cheaper. */
async function wholeWindowDepth({ frame, commands, executor }: OpenGLContext, width: number, height: number): Promise<Uint8Array | null> {
    const reads = Math.max(++frame.depthReads, frame.lastDepthReads);
    if (frame.windowDepth?.length === width * height * 4) return frame.windowDepth;
    if (reads <= DEPTHS_READ_ALONE) return null;
    const { batch } = frame, values = await executor!.readDepth(0, 0, width, height) as Uint8Array | null;
    if (frame.batch === batch && !commands.count) frame.windowDepth = values;
    return values;
}

/**
 * The texels of a rectangle of an image, or of the window for null: RGBA8, or the values of depth-pixels.ts. They are 0
 * outside of it. Null when the renderer has nothing.
 */
export async function readImage(
    ctx: OpenGLContext, source: GLAttachment | null, isDepth: boolean, x: number, y: number, width: number, height: number,
): Promise<Uint8Array | null> {
    const image = source && source.texture.images[source.index]!, size = image ?? guestDrawableSize(ctx.drawableDC), result = new Uint8Array(width * height * 4);
    const left = Math.max(0, x), bottom = Math.max(0, y), wide = Math.min(size.width, x + width) - left, high = Math.min(size.height, y + height) - bottom;
    if (wide <= 0 || high <= 0) return result;
    if (!image?.data) ctx.presenter?.flushForReadback();
    const executor = ctx.executor!, whole = image ? image.data : isDepth ? await wholeWindowDepth(ctx, size.width, size.height) : null;
    const texels: Uint8Array | null = whole ?? await (source ? executor.readTexture(source.texture.id, source.index, { x: left, y: bottom, width: wide, height: high })
        : isDepth ? executor.readDepth(left, bottom, wide, high) : executor.readPixels(left, bottom, wide, high));
    if (!texels) return null;
    const pitch = (whole ? size.width : wide) * 4, first = whole ? bottom * pitch + left * 4 : 0;
    for (let row = 0; row < high; row++) result.set(texels.subarray(first + row * pitch, first + row * pitch + wide * 4), ((bottom - y + row) * width + left - x) * 4);
    return result;
}

// ---- Buffers to draw to and to read from

/** Of a window with a back buffer and without a right side: GL_NONE, GL_FRONT_LEFT, GL_BACK_LEFT, GL_FRONT, GL_BACK, GL_LEFT, GL_FRONT_AND_BACK. */
const WINDOW_BUFFERS: readonly number[] = [GL_NONE, 0x0400, 0x0402, 0x0404, 0x0405, 0x0406, 0x0408];
/** GL_FRONT_RIGHT, GL_BACK_RIGHT, GL_RIGHT and four auxiliary buffers. */
const MISSING_BUFFERS: readonly number[] = [0x0401, 0x0403, 0x0407, 0x0409, 0x040A, 0x040B, 0x040C];
const GL_FRONT_AND_BACK = 0x0408;

/** The error of a buffer that a frame buffer does not have, 0 for one that it has. */
function bufferError({ offer }: OpenGLContext, { name }: GLFramebuffer, buffer: number, reads: boolean): number {
    // It names two buffers, and pixels are read from one.
    if (reads && buffer === GL_FRONT_AND_BACK) return GL_INVALID_ENUM;
    const ofWindow = WINDOW_BUFFERS.includes(buffer), attachment = buffer - GL_COLOR_ATTACHMENT0;
    if (name ? buffer === GL_NONE || (attachment >= 0 && attachment < MAX_COLOR_ATTACHMENTS) : ofWindow) return 0;
    const isKnown = ofWindow || MISSING_BUFFERS.includes(buffer) || (capabilitiesOf(offer).version >= 30 && attachment >= 0 && attachment < COLOR_ATTACHMENT_NAMES);
    return isKnown ? GL_INVALID_OPERATION : GL_INVALID_ENUM;
}

/** Gives the outputs their buffers, and none to those behind the last one. The buffers belong to the bound object, and the context shows them. */
export function setDrawBuffers(ctx: OpenGLContext, buffers: Int32Array): number {
    const { drawFramebuffer } = ctx.objects, { name, drawBuffers } = drawFramebuffer;
    for (let k = 0; k < buffers.length; k++) {
        const error = bufferError(ctx, drawFramebuffer, buffers[k], false);
        if (error) return error;
    }
    drawBuffers.fill(GL_NONE);
    drawBuffers.set(buffers);
    ctx.drawBuffers.set(drawBuffers);
    drawFramebuffer.target = name ? null : windowTarget(drawBuffers[0]);
    return 0;
}

export function setReadBuffer(ctx: OpenGLContext, buffer: number): number {
    const { readFramebuffer } = ctx.objects, error = bufferError(ctx, readFramebuffer, buffer, true);
    if (error) return error;
    ctx.readBuffer = readFramebuffer.readBuffer = buffer;
    if (readFramebuffer.name) readFramebuffer.target = null;
    return 0;
}

/** Gives the bound objects the buffers that glPopAttrib brought back. They may be those of another object: then the bound one keeps its own. */
export function restoreBuffers(ctx: OpenGLContext): void {
    const { drawFramebuffer, readFramebuffer } = ctx.objects, { drawBuffers } = drawFramebuffer;
    if (ctx.drawBuffers.some((buffer, output) => buffer !== drawBuffers[output]) && setDrawBuffers(ctx, ctx.drawBuffers)) ctx.drawBuffers.set(drawBuffers);
    if (ctx.readBuffer !== readFramebuffer.readBuffer && setReadBuffer(ctx, ctx.readBuffer)) ctx.readBuffer = readFramebuffer.readBuffer;
}

// ---- Queries

/** Bits of the components that an image has, red to stencil. */
function componentBits({ internalFormat }: GLTextureImage): number[] {
    const parts = depthStencilOf(internalFormat), components = parts ? 0 : colorComponents(internalFormat) || 15;
    return [components & 1, components & 2, components & 4, components & 8, 0, 0].map((has, i) => i === 4 ? (parts & DEPTH ? 24 : 0) : i === 5 ? (parts & STENCIL ? 8 : 0) : has ? 8 : 0);
}

/** glGetIntegerv for what is bound and for the bits of its images; null for a name that is not about them. */
export function framebufferState(ctx: OpenGLContext, pname: number): number | null {
    const { drawFramebuffer, readFramebuffer, renderbuffer } = ctx.objects;
    if (capabilitiesOf(ctx.offer).version < 30) return null;
    switch (pname) {
        case 0x8CA6: return drawFramebuffer.name; // GL_DRAW_FRAMEBUFFER_BINDING
        case 0x8CAA: return readFramebuffer.name; // GL_READ_FRAMEBUFFER_BINDING
        case 0x8CA7: return renderbuffer ? -renderbuffer.id : 0; // GL_RENDERBUFFER_BINDING
        // GL_SAMPLE_BUFFERS, GL_SAMPLES
        case 0x80A8: case 0x80A9: {
            const target = targetOf(ctx, drawFramebuffer), samples = typeof target === "number" ? 0 : target.samples;
            return pname === 0x80A9 ? samples : Math.min(1, samples);
        }
    }
    // GL_RED_BITS to GL_STENCIL_BITS
    const component = pname - 0x0D52;
    if (component < 0 || component > 5 || !drawFramebuffer.name) return null;
    const { color, depth, stencil, drawBuffers } = drawFramebuffer;
    const attachment = component < 4 ? color[drawBuffers[0] - GL_COLOR_ATTACHMENT0] : component === 4 ? depth : stencil, image = attachment && imageOf(ctx, attachment);
    return image ? componentBits(image)[component] : 0;
}

// ---- Entry points

export function createFramebufferExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    const renderbufferNamed = (name: number): GLTextureObject | null => ctx.objects.renderbuffers.get(name);

    /** Frees the storage of a deleted renderbuffer once no frame buffer object has it any more. */
    function letGoOf({ texture }: GLAttachment): void {
        const { renderbuffers, framebuffers } = ctx.objects;
        if (texture.id > 0 || renderbuffers.get(-texture.id) === texture || ctx.textures.get(texture.id) !== texture) return;
        for (const framebuffer of framebuffers) if (everyAttachment(framebuffer).some(attachment => attachment.texture === texture)) return;
        ctx.commands.textureChanges.remove(texture);
        ctx.textures.delete(texture.id);
    }

    function attach(framebuffer: GLFramebuffer, point: number, attachment: GLAttachment | null): number {
        const color = point - GL_COLOR_ATTACHMENT0, before = everyAttachment(framebuffer);
        const both = point === GL_DEPTH_STENCIL_ATTACHMENT;
        if (color >= 0 && color < COLOR_ATTACHMENT_NAMES) {
            if (color >= MAX_COLOR_ATTACHMENTS) return fail(ctx, GL_INVALID_OPERATION);
            framebuffer.color[color] = attachment;
        } else if (both || point === GL_DEPTH_ATTACHMENT || point === GL_STENCIL_ATTACHMENT) {
            if (point !== GL_STENCIL_ATTACHMENT) framebuffer.depth = attachment;
            if (point !== GL_DEPTH_ATTACHMENT) framebuffer.stencil = attachment;
        } else return fail(ctx, GL_INVALID_ENUM);
        framebuffer.target = null;
        before.forEach(letGoOf);
        return 0;
    }

    /** The object bound to a target; null after an error. */
    function boundTo(target: number): GLFramebuffer | null {
        const { drawFramebuffer, readFramebuffer } = ctx.objects;
        if (target === GL_FRAMEBUFFER || target === GL_DRAW_FRAMEBUFFER) return drawFramebuffer;
        if (target === GL_READ_FRAMEBUFFER) return readFramebuffer;
        fail(ctx, GL_INVALID_ENUM);
        return null;
    }

    /** The same for a call that changes it: the window has no attachments. */
    function changeable(target: number): GLFramebuffer | null {
        const framebuffer = boundTo(target);
        if (!framebuffer || framebuffer.name) return framebuffer;
        fail(ctx, GL_INVALID_OPERATION);
        return null;
    }

    function bind(target: number, framebuffer: GLFramebuffer): void {
        const { objects } = ctx;
        if (target !== GL_READ_FRAMEBUFFER) {
            objects.drawFramebuffer = framebuffer;
            ctx.drawBuffers.set(framebuffer.drawBuffers);
        }
        if (target !== GL_DRAW_FRAMEBUFFER) {
            objects.readFramebuffer = framebuffer;
            ctx.readBuffer = framebuffer.readBuffer;
        }
    }

    /** Attaches an image of the texture with this name, or nothing for name 0. */
    function attachTexture(framebuffer: GLFramebuffer, point: number, name: number, target: TextureTarget, side: number, level: number): number {
        const texture = ctx.textures.get(name);
        if (!texture || texture.target !== target) return fail(ctx, GL_INVALID_OPERATION);
        if (level < 0 || 2 ** level > maxTextureSize(ctx)) return fail(ctx, GL_INVALID_VALUE);
        return attach(framebuffer, point, { texture, index: level * sidesOf(target) + side });
    }

    /** Before the functions of the extension any number could name an object, later only a generated one. */
    function bindFramebuffer(target: number, name: number, takesAnyName: boolean): number {
        const { framebuffers, defaultFramebuffer } = ctx.objects;
        if (!boundTo(target)) return 0;
        let framebuffer = name ? framebuffers.get(name) : defaultFramebuffer;
        if (!framebuffer) {
            if (!takesAnyName && !framebuffers.isTaken(name)) return fail(ctx, GL_INVALID_OPERATION);
            framebuffers.set(name, framebuffer = createFramebuffer(name));
        }
        bind(target, framebuffer);
        return 0;
    }

    function bindRenderbuffer(target: number, name: number, takesAnyName: boolean): number {
        const { objects } = ctx, { renderbuffers } = objects;
        if (target !== GL_RENDERBUFFER) return fail(ctx, GL_INVALID_ENUM);
        let renderbuffer = name ? renderbuffers.get(name) : null;
        if (name && !renderbuffer) {
            // A frame buffer object can still have the storage of a deleted renderbuffer with this name.
            if (!renderbuffers.isTaken(name) && (!takesAnyName || ctx.textures.has(-name))) return fail(ctx, GL_INVALID_OPERATION);
            renderbuffers.set(name, renderbuffer = createTexture(-name, TextureTarget.D2));
            ctx.textures.set(-name, renderbuffer);
        }
        objects.renderbuffer = renderbuffer;
        return 0;
    }

    /** Gives the bound renderbuffer a new image. */
    function setStorage(target: number, samples: number, internalFormat: number, width: number, height: number): number {
        const { renderbuffer } = ctx.objects, { textureChanges } = ctx.commands, isDepth = depthStencilOf(internalFormat) !== 0;
        if (target !== GL_RENDERBUFFER) return fail(ctx, GL_INVALID_ENUM);
        if (samples < 0 || samples > MAX_SAMPLES || width < 0 || height < 0 || Math.max(width, height) > maxTextureSize(ctx)) return fail(ctx, GL_INVALID_VALUE);
        // A number of components is a format for textures only.
        if (!isDepth && !(internalFormat > 4 && colorComponents(internalFormat)) && !isOtherColorFormat(internalFormat)) return fail(ctx, GL_INVALID_ENUM);
        if (!renderbuffer) return fail(ctx, GL_INVALID_OPERATION);
        if (samples) samples = MAX_SAMPLES;
        const old = renderbuffer.images[0];
        if (old?.width === width && old.height === height && old.internalFormat === internalFormat && old.samples === samples) return 0;
        if (!width || !height) textureChanges.setImage(renderbuffer, 0, null);
        else if (isDepth) textureChanges.setImage(renderbuffer, 0, { width, height, internalFormat, layout: DEPTH_LAYOUT, samples, data: null });
        else if (samples) textureChanges.setImage(renderbuffer, 0, { width, height, internalFormat, samples, data: null });
        else {
            const data = new Uint8Array(width * height * 4);
            applyInternalFormatComponents(data, internalFormat);
            textureChanges.setImage(renderbuffer, 0, { width, height, internalFormat, data });
        }
        return 0;
    }

    const eachName = (args: readonly number[], use: (name: number) => void): number => {
        if ((args[0] | 0) < 0) return fail(ctx, GL_INVALID_VALUE);
        for (let i = 0; i < args[0]; i++) use(Mem.readUint32((args[1] >>> 0) + i * 4) ?? 0);
        return 0;
    };
    const generate = (args: readonly number[], next: () => number): number => {
        if ((args[0] | 0) < 0) return fail(ctx, GL_INVALID_VALUE);
        writeInts(args[1] >>> 0, Array.from({ length: args[0] }, next));
        return 0;
    };

    return {
        glGenFramebuffers: (_c, _m, args) => generate(args, () => ctx.objects.framebuffers.generate()),
        glIsFramebuffer: (_c, _m, args) => ctx.objects.framebuffers.get(args[0] >>> 0) ? 1 : 0,
        glBindFramebuffer: (_c, _m, args) => bindFramebuffer(args[0] >>> 0, args[1] >>> 0, false),
        glBindFramebufferEXT: (_c, _m, args) => bindFramebuffer(args[0] >>> 0, args[1] >>> 0, true),
        glDeleteFramebuffers: (_c, _m, args) => eachName(args, name => {
            const { objects } = ctx, framebuffer = name ? objects.framebuffers.delete(name) : null;
            if (!framebuffer) return;
            if (objects.drawFramebuffer === framebuffer) bind(GL_DRAW_FRAMEBUFFER, objects.defaultFramebuffer);
            if (objects.readFramebuffer === framebuffer) bind(GL_READ_FRAMEBUFFER, objects.defaultFramebuffer);
            everyAttachment(framebuffer).forEach(letGoOf);
        }),
        glCheckFramebufferStatus: (_c, _m, args) => {
            const framebuffer = boundTo(args[0] >>> 0), target = framebuffer && targetOf(ctx, framebuffer);
            return typeof target === "number" ? target : framebuffer ? COMPLETE : 0;
        },

        glGenRenderbuffers: (_c, _m, args) => generate(args, () => {
            const { renderbuffers } = ctx.objects;
            for (;;) {
                const name = renderbuffers.generate();
                // A frame buffer object can still have the storage of a deleted renderbuffer with this name.
                if (!ctx.textures.has(-name)) return name;
                renderbuffers.delete(name);
            }
        }),
        glIsRenderbuffer: (_c, _m, args) => renderbufferNamed(args[0] >>> 0) ? 1 : 0,
        glBindRenderbuffer: (_c, _m, args) => bindRenderbuffer(args[0] >>> 0, args[1] >>> 0, false),
        glBindRenderbufferEXT: (_c, _m, args) => bindRenderbuffer(args[0] >>> 0, args[1] >>> 0, true),
        glDeleteRenderbuffers: (_c, _m, args) => eachName(args, name => {
            const { objects } = ctx, { drawFramebuffer, readFramebuffer } = objects, texture = name ? objects.renderbuffers.delete(name) : null;
            if (!texture) return;
            if (objects.renderbuffer === texture) objects.renderbuffer = null;
            detachFrom(drawFramebuffer, texture);
            detachFrom(readFramebuffer, texture);
            letGoOf({ texture, index: 0 });
        }),
        glRenderbufferStorage: (_c, _m, args) => setStorage(args[0] >>> 0, 0, args[1] >>> 0, args[2] | 0, args[3] | 0),
        glRenderbufferStorageMultisample: (_c, _m, args) => setStorage(args[0] >>> 0, args[1] | 0, args[2] >>> 0, args[3] | 0, args[4] | 0),
        glGetRenderbufferParameteriv: (_c, _m, args) => {
            const pname = args[1] >>> 0, { renderbuffer } = ctx.objects, size = pname - 0x8D50; // GL_RENDERBUFFER_RED_SIZE, then those up to the stencil
            const isSize = size >= 0 && size < 6;
            // GL_RENDERBUFFER_SAMPLES, WIDTH, HEIGHT, INTERNAL_FORMAT
            if (args[0] !== GL_RENDERBUFFER || !(isSize || pname === 0x8CAB || (pname >= 0x8D42 && pname <= 0x8D44))) return fail(ctx, GL_INVALID_ENUM);
            if (!renderbuffer) return fail(ctx, GL_INVALID_OPERATION);
            const image = renderbuffer.images[0] ?? null;
            const value = isSize ? image && componentBits(image)[size] : pname === 0x8CAB ? image?.samples
                : pname === 0x8D42 ? image?.width : pname === 0x8D43 ? image?.height : image?.internalFormat ?? 0x1908;
            writeInts(args[2] >>> 0, [value ?? 0]);
            return 0;
        },

        glFramebufferTexture1D: (_c, _m, args) => {
            const framebuffer = changeable(args[0] >>> 0), point = args[1] >>> 0, name = args[3] >>> 0;
            if (!framebuffer) return 0;
            if (!name) return attach(framebuffer, point, null);
            return args[2] === GL_TEXTURE_1D ? attachTexture(framebuffer, point, name, TextureTarget.D1, 0, args[4] | 0) : fail(ctx, GL_INVALID_ENUM);
        },
        glFramebufferTexture2D: (_c, _m, args) => {
            const framebuffer = changeable(args[0] >>> 0), point = args[1] >>> 0, name = args[3] >>> 0, named = imageTargetOf(args[2] >>> 0);
            if (!framebuffer) return 0;
            if (!name) return attach(framebuffer, point, null);
            return named && dimensionsOf(named.target) === 2 ? attachTexture(framebuffer, point, name, named.target, named.side, args[4] | 0) : fail(ctx, GL_INVALID_ENUM);
        },
        // The layer is not kept: a frame buffer with a volume is unsupported.
        glFramebufferTexture3D: (_c, _m, args) => {
            const framebuffer = changeable(args[0] >>> 0), point = args[1] >>> 0, name = args[3] >>> 0;
            if (!framebuffer) return 0;
            if (!name) return attach(framebuffer, point, null);
            if (args[2] !== GL_TEXTURE_3D) return fail(ctx, GL_INVALID_ENUM);
            return (args[5] | 0) < 0 ? fail(ctx, GL_INVALID_VALUE) : attachTexture(framebuffer, point, name, TextureTarget.D3, 0, args[4] | 0);
        },
        glFramebufferTextureLayer: (_c, _m, args) => {
            const framebuffer = changeable(args[0] >>> 0), point = args[1] >>> 0, name = args[2] >>> 0;
            if (!framebuffer) return 0;
            if (!name) return attach(framebuffer, point, null);
            return (args[4] | 0) < 0 ? fail(ctx, GL_INVALID_VALUE) : attachTexture(framebuffer, point, name, TextureTarget.D3, 0, args[3] | 0);
        },
        glFramebufferRenderbuffer: (_c, _m, args) => {
            const framebuffer = changeable(args[0] >>> 0), name = args[3] >>> 0, texture = renderbufferNamed(name);
            if (!framebuffer) return 0;
            if (args[2] !== GL_RENDERBUFFER) return fail(ctx, GL_INVALID_ENUM);
            if (name && !texture) return fail(ctx, GL_INVALID_OPERATION);
            return attach(framebuffer, args[1] >>> 0, texture && { texture, index: 0 });
        },
        glGetFramebufferAttachmentParameteriv: (_c, _m, args) => {
            const framebuffer = boundTo(args[0] >>> 0);
            const value = framebuffer && attachmentParameter(ctx, framebuffer, args[1] >>> 0, args[2] >>> 0);
            if (typeof value === "number") writeInts(args[3] >>> 0, [value]);
            return 0;
        },
    };
}

/** What deleting a texture or a renderbuffer does to a bound frame buffer object. */
export function detachFrom(framebuffer: GLFramebuffer, texture: GLTextureObject): void {
    if (!everyAttachment(framebuffer).some(attachment => attachment.texture === texture)) return;
    const { color } = framebuffer;
    for (let i = 0; i < color.length; i++) if (color[i]?.texture === texture) color[i] = null;
    if (framebuffer.depth?.texture === texture) framebuffer.depth = null;
    if (framebuffer.stencil?.texture === texture) framebuffer.stencil = null;
    framebuffer.target = null;
}

/** GL_FRONT_LEFT, GL_FRONT_RIGHT, GL_BACK_LEFT, GL_BACK_RIGHT, GL_DEPTH, GL_STENCIL: what a window calls its attachments. */
const WINDOW_ATTACHMENTS: readonly number[] = [0x0400, 0x0401, 0x0402, 0x0403, 0x1801, 0x1802];

/** glGetFramebufferAttachmentParameteriv; null after an error. */
function attachmentParameter(ctx: OpenGLContext, framebuffer: GLFramebuffer, point: number, pname: number): number | null {
    const { name, depth, stencil } = framebuffer, color = point - GL_COLOR_ATTACHMENT0;
    const refuse = (error: number): null => { fail(ctx, error); return null; };
    let type = GL_NONE as number, attachment: GLAttachment | null = null, image: GLTextureImage | null = null;
    if (name) {
        if (point === GL_DEPTH_STENCIL_ATTACHMENT && (depth && stencil ? !sameImage(depth, stencil) : depth !== stencil)) return refuse(GL_INVALID_OPERATION);
        if (color >= 0 && color < MAX_COLOR_ATTACHMENTS) attachment = framebuffer.color[color];
        else if (point === GL_STENCIL_ATTACHMENT) attachment = stencil;
        else if (point === GL_DEPTH_ATTACHMENT || point === GL_DEPTH_STENCIL_ATTACHMENT) attachment = depth;
        else return refuse(GL_INVALID_ENUM);
        if (attachment) {
            type = attachment.texture.id < 0 ? GL_RENDERBUFFER : GL_TEXTURE;
            image = imageOf(ctx, attachment);
        }
    } else {
        const at = WINDOW_ATTACHMENTS.indexOf(point);
        if (at < 0) return refuse(GL_INVALID_ENUM);
        if (at !== 1 && at !== 3) type = 0x8218; // GL_FRAMEBUFFER_DEFAULT
    }
    const isColor = name ? color >= 0 : point < 0x0404;
    if (pname === 0x8CD0) return type; // GL_FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE
    if (type === GL_NONE) return pname === 0x8CD1 ? 0 : refuse(GL_INVALID_OPERATION);
    // GL_FRAMEBUFFER_ATTACHMENT_RED_SIZE to STENCIL_SIZE
    if (pname >= 0x8212 && pname <= 0x8217) {
        const part = pname - 0x8212;
        if (!name) return isColor ? (part < 4 ? 8 : 0) : point === 0x1801 ? (part === 4 ? 24 : 0) : part === 5 ? 8 : 0;
        return image ? componentBits(image)[part] : 0;
    }
    switch (pname) {
        case 0x8210: return GL_LINEAR; // GL_FRAMEBUFFER_ATTACHMENT_COLOR_ENCODING
        // GL_FRAMEBUFFER_ATTACHMENT_COMPONENT_TYPE: GL_UNSIGNED_NORMALIZED, and GL_UNSIGNED_INT for a stencil value
        case 0x8211: return point === GL_DEPTH_STENCIL_ATTACHMENT ? refuse(GL_INVALID_OPERATION) : point === GL_STENCIL_ATTACHMENT || point === 0x1802 ? 0x1405 : 0x8C17;
        case 0x8CD1: if (attachment) return Math.abs(attachment.texture.id); break; // GL_FRAMEBUFFER_ATTACHMENT_OBJECT_NAME
    }
    if (type === GL_TEXTURE && attachment) {
        const { texture: { target }, index } = attachment, sides = sidesOf(target);
        switch (pname) {
            case 0x8CD2: return Math.floor(index / sides); // GL_FRAMEBUFFER_ATTACHMENT_TEXTURE_LEVEL
            case 0x8CD3: return target === TextureTarget.CUBE ? GL_TEXTURE_CUBE_MAP_POSITIVE_X + index % sides : 0; // ..._CUBE_MAP_FACE
            case 0x8CD4: case 0x8DA7: return 0; // ..._TEXTURE_LAYER, GL_FRAMEBUFFER_ATTACHMENT_LAYERED
        }
    }
    return refuse(GL_INVALID_ENUM);
}
