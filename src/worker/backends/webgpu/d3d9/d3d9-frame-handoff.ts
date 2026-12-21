/**
 * Threaded D3D9 frame hand-off, render side (plan/d3d9-threaded/canvas-ownership.md, option c1).
 *
 * The render side owns no screen. At Present it copies the complete backbuffer — physical
 * extent, BEFORE PostFx — into a private OffscreenCanvas and ships `transferToImageBitmap()` of
 * it; the emulator side imports the bitmap and runs the one D3D9 composite (d3d9-screen-layer.ts).
 * The boundary is a single call carrying transferable data only, so a render worker replaces
 * the call with a postMessage and nothing on either side changes.
 */

/** `__d3d9BitmapPresent`: a render twin presents through the hand-off instead of the canvas.
 *  Needs OffscreenCanvas.transferToImageBitmap; without it the flag answers false everywhere,
 *  so the front and the twin cannot disagree about which edge is whose. */
export function d3d9BitmapPresentWanted(): boolean {
    if ((globalThis as { __d3d9BitmapPresent?: boolean }).__d3d9BitmapPresent !== true) return false;
    return typeof OffscreenCanvas !== "undefined"
        && typeof OffscreenCanvas.prototype.transferToImageBitmap === "function";
}

/** Everything the emulator side needs besides the pixels. Plain data: it crosses a postMessage. */
export interface D3D9FrameMeta {
    /** The render side's hand-off count, from 1, strictly increasing per sink. */
    serial: number;
    /** The guest's backbuffer extent: the logical space the frame was drawn in. */
    guestWidth: number;
    guestHeight: number;
    /** The bitmap's extent: guest extent times the internal-scale factor. */
    physicalWidth: number;
    physicalHeight: number;
    /** Swap-chain format the frame was rendered in. The bitmap carries RGB only (opaque). */
    format: GPUTextureFormat;
    /** Draws the guest issued for this frame (D3D9Device.getLastPresentDrawCount at this
     *  present): the video policy tells a movie blit from a scene of the app's own by it.
     *  Null = unknown, never "few". */
    drawCount: number | null;
    /** `performance.timeOrigin + performance.now()` at transfer: comparable across workers. */
    sentAt: number;
}

/** Takes ownership of `bitmap` and must close it. */
export type D3D9FrameSink = (bitmap: ImageBitmap, meta: D3D9FrameMeta) => void;

/**
 * The private canvas a frame leaves the render side through. Opaque on purpose: a
 * premultiplied vehicle lets the backbuffer's alpha — which D3D9 titles routinely leave at 0 —
 * alter RGB on import (measured in canvas-ownership.md §3).
 */
/** A source the canvas cannot take by copy, drawn texel for texel into it, opaque. */
const CONVERT_WGSL = /* wgsl */ `
@group(0) @binding(0) var src: texture_2d<f32>;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
    let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
    return vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn fs(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
    return vec4<f32>(textureLoad(src, vec2<i32>(pos.xy), 0).rgb, 1.0);
}`;

export class D3D9FrameVehicle {
    private canvas: OffscreenCanvas | null = null;
    private resolveTexture: GPUTexture | null = null;
    private resolveDevice: GPUDevice | null = null;
    private convertDevice: GPUDevice | null = null;
    private readonly convertPipelines = new Map<GPUTextureFormat, GPURenderPipeline>();
    private context: GPUCanvasContext | null = null;
    private device: GPUDevice | null = null;
    private format: GPUTextureFormat | null = null;
    private encoded = false;

    constructor(
        private readonly createCanvas: (width: number, height: number) => OffscreenCanvas
            = (width, height) => new OffscreenCanvas(width, height),
    ) {}

    /** Encode a copy of `source` into the vehicle, in `format` (a canvas format). A multisampled
     *  source is resolved first; one in another format is converted by a draw. False when the
     *  vehicle has no context. */
    encode(device: GPUDevice, format: GPUTextureFormat, encoder: GPUCommandEncoder, source: GPUTexture): boolean {
        const width = source.width, height = source.height;
        const frame = (device as GPUDevice & { webglFrameContext?: GPUCanvasContext }).webglFrameContext;
        if (frame && frame !== this.context) {
            this.context = frame;
            this.canvas = frame.canvas as OffscreenCanvas;
        }
        this.canvas ??= this.createCanvas(width, height);
        const canvas = this.canvas;
        // Writing the size unconfigures the context, so every resize is followed by a configure.
        const resized = canvas.width !== width || canvas.height !== height;
        if (resized) {
            canvas.width = width;
            canvas.height = height;
        }
        if (!this.context) {
            this.context = canvas.getContext("webgpu") as GPUCanvasContext | null;
            if (!this.context) return false;
        }
        const context = this.context;
        const configure = () => context.configure({
            device,
            format,
            alphaMode: "opaque",
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST,
        });
        if (resized || this.device !== device || this.format !== format) {
            configure();
            this.device = device;
            this.format = format;
        }
        let target: GPUTexture;
        try {
            target = context.getCurrentTexture();
        } catch (error) {
            if (!(error instanceof DOMException) || error.name !== "InvalidStateError") throw error;
            configure();
            target = context.getCurrentTexture();
        }
        const single = (source.sampleCount ?? 1) > 1 ? this.resolve(device, encoder, source) : source;
        if (single.format === undefined || single.format === format) {
            encoder.copyTextureToTexture(
                { texture: single },
                { texture: target },
                { width, height, depthOrArrayLayers: 1 },
            );
        } else {
            this.convert(device, encoder, single, target, format);
        }
        this.encoded = true;
        return true;
    }

    private resolve(device: GPUDevice, encoder: GPUCommandEncoder, source: GPUTexture): GPUTexture {
        let t = this.resolveTexture;
        if (!t || this.resolveDevice !== device || t.width !== source.width || t.height !== source.height || t.format !== source.format) {
            if (t && this.resolveDevice === device) t.destroy();
            t = device.createTexture({
                size: { width: source.width, height: source.height, depthOrArrayLayers: 1 },
                format: source.format,
                usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING,
            });
            this.resolveTexture = t;
            this.resolveDevice = device;
        }
        encoder.beginRenderPass({
            colorAttachments: [{ view: source.createView(), resolveTarget: t.createView(), loadOp: "load", storeOp: "store" }],
        }).end();
        return t;
    }

    private convert(device: GPUDevice, encoder: GPUCommandEncoder, source: GPUTexture, target: GPUTexture, format: GPUTextureFormat): void {
        if (this.convertDevice !== device) {
            this.convertPipelines.clear();
            this.convertDevice = device;
        }
        let pipeline = this.convertPipelines.get(format);
        if (!pipeline) {
            const module = device.createShaderModule({ code: CONVERT_WGSL });
            pipeline = device.createRenderPipeline({
                layout: "auto",
                vertex: { module, entryPoint: "vs" },
                fragment: { module, entryPoint: "fs", targets: [{ format }] },
                primitive: { topology: "triangle-list" },
            });
            this.convertPipelines.set(format, pipeline);
        }
        const bindGroup = device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: [{ binding: 0, resource: source.createView() }],
        });
        const pass = encoder.beginRenderPass({
            colorAttachments: [{ view: target.createView(), loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 1 }, storeOp: "store" }],
        });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bindGroup);
        pass.draw(3);
        pass.end();
    }

    /** The frame encode() copied, once the encoder carrying that copy has been submitted. */
    transfer(): ImageBitmap | null {
        if (!this.encoded || !this.canvas) return null;
        this.encoded = false;
        return this.canvas.transferToImageBitmap();
    }
}
