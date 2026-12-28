import { recordGpuError } from "../../core/gpu-error-log";
import { vertexRangeEndBytes } from "../webgpu/shared/vertex-streams";
import type {
    D3D1xDepth, D3D1xDraw, D3D1xElement, D3D1xSampler, D3D1xSink, D3D1xTarget, D3D1xTexture,
} from "./commands";
import {
    dxgiDepthFormat, dxgiIndexFormat, dxgiTargetFormat, dxgiVertexFormat, dxgiVertexSize,
    indexedVertexCount, validSampler,
} from "./formats";
import { DxbcError, type DxbcBinding, type DxbcTranslator } from "./translator";

const topologies: Partial<Record<number, GPUPrimitiveTopology>> = {
    1: "point-list", 2: "line-list", 3: "line-strip", 4: "triangle-list", 5: "triangle-strip",
};
const DXGI_PRESENT_TEST = 1;
const DXGI_ERROR_INVALID_CALL = 0x887a0001;
const DXGI_ERROR_DEVICE_REMOVED = 0x887a0005;
const MAX_PIPELINES = 32;
const MAX_UPLOADS = 16;
const addressModes: GPUAddressMode[] = ["clamp-to-edge", "repeat", "mirror-repeat", "clamp-to-edge"];

interface Texture {
    texture: GPUTexture;
    view: GPUTextureView;
}

interface StageGroup {
    layout: GPUBindGroupLayout;
    bindings: DxbcBinding[];
    entries: GPUBindGroupEntry[];
    resources: (GPUTextureView | GPUSampler | GPUBuffer)[];
    instance?: GPUBindGroup;
}

interface Pipeline {
    raster: D3D1xDraw["raster"];
    depthState: D3D1xDraw["depthState"];
    blend: D3D1xDraw["blend"];
    sampleMask: number;
    vertexShader: Uint8Array;
    pixelShader: Uint8Array;
    elements: readonly D3D1xElement[];
    stride: number;
    topology: number;
    format: GPUTextureFormat;
    depthFormat?: GPUTextureFormat;
    stripIndexFormat?: GPUIndexFormat;
    attributeEnd: number;
    pipeline: GPURenderPipeline;
    vertex?: StageGroup;
    pixel?: StageGroup;
    driver?: StageGroup;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
    if (a === b) return true;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; ++i) if (a[i] !== b[i]) return false;
    return true;
}

function sameLayout(a: readonly D3D1xElement[], b: readonly D3D1xElement[]): boolean {
    if (a === b) return true;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; ++i) {
        const x = a[i], y = b[i];
        if (x.format !== y.format || x.offset !== y.offset || x.semanticIndex !== y.semanticIndex
            || x.semanticName !== y.semanticName) return false;
    }
    return true;
}

function uint32(n: number): boolean {
    return n === (n >>> 0);
}

function stageGroup(pipeline: GPURenderPipeline, bindings: DxbcBinding[]): StageGroup | undefined {
    if (!bindings.length) return;
    const layout = pipeline.getBindGroupLayout(bindings[0].group);
    return { layout, bindings, entries: [], resources: [] };
}

export function createD3D1xCounters() {
    return {
        draws: 0, vertices: 0, presents: 0, pipelines: 0, submittedDraws: 0, indexedDraws: 0, indices: 0,
    };
}

/** One offscreen swap chain. All commands between presents share an encoder where possible. */
export class D3D1xWebGpu implements D3D1xSink {
    get stats(): Readonly<typeof this.counters> { return this.counters; }
    get removed(): boolean { return this.disposed; }
    private readonly pipelines: Pipeline[] = [];
    private readonly uploads = new Map<Uint8Array, GPUBuffer>();
    private readonly buffers: GPUBuffer[] = [];
    private readonly resources = new Map<D3D1xDepth | D3D1xTexture, Texture>();
    private readonly samplers = new WeakMap<D3D1xSampler, GPUSampler>();
    private driver = new Uint8Array(32);
    private baseVertex = 0;
    private target?: D3D1xTarget;
    private back?: Texture;
    private other?: Texture;
    protected presented?: Texture;
    private encoder?: GPUCommandEncoder;
    private pass?: GPURenderPassEncoder;
    private passDepth?: D3D1xDepth;
    private scissored = false;
    private pendingDraws = 0;
    private pendingIndexed = 0;
    private pendingIndices = 0;
    private pendingBytes = 0;
    private disposed = false;
    private failure?: Error;
    private validating = false;
    private readonly validations = new Set<Promise<void>>();
    private readonly readbacks = new Set<GPUBuffer>();
    onFailure?: (error: Error) => void;

    constructor(private readonly device: GPUDevice, private readonly translator: DxbcTranslator,
        lifecycle: "standalone" | "shared" = "standalone", private readonly counters = createD3D1xCounters()) {
        if (lifecycle === "shared") return;
        // The worker can reuse its device for many titles. A lost promise can outlive every sink.
        const weak = new WeakRef(this);
        void device.lost?.then(info => {
            weak.deref()?.fail(new Error(`Win64 WebGPU device removed: ${info.message || info.reason}`));
        });
    }

    /**
     * Bound scopes to a synchronous guest slice, including the final canvas blit.
     * The shared device must never have our scope open across a worker yield.
     */
    withValidation<T>(run: () => T): T {
        this.checkActive();
        if (this.validating || typeof this.device.pushErrorScope !== "function") return run();
        this.validating = true;
        try {
            this.device.pushErrorScope("validation");
            try {
                return run();
            } finally {
                const scope = this.device.popErrorScope();
                const index = this.counters.presents;
                const done = scope.then(error => {
                    if (error) this.validationFailed(index, error.message);
                }, error => this.validationFailed(index, String(error)));
                this.validations.add(done);
                void done.then(() => this.validations.delete(done));
            }
        } finally {
            this.validating = false;
        }
    }

    /** Check all submitted scopes before reporting successful exit or returning captured pixels. */
    async whenValidated(): Promise<void> {
        if (this.validations.size) await Promise.all(this.validations);
        this.checkActive();
    }

    private validationFailed(present: number, message: string): void {
        if (this.disposed) return;
        recordGpuError("scope", "d3d1x.validation", message);
        this.fail(new Error(`Win64 WebGPU validation failed at present ${present}: ${message}`));
    }

    private fail(error: Error): void {
        if (this.disposed || this.failure) return;
        this.failure = error;
        const notify = this.onFailure;
        this.dispose();
        try {
            notify?.(error);
        } catch (cause) {
            recordGpuError("callback", "d3d1x.onFailure", String(cause));
        }
    }

    private checkActive(): void {
        if (this.failure) throw this.failure;
        if (this.disposed) throw new Error("D3D WebGPU sink disposed");
    }

    /** Borrow the host-visible texture until the next Present, resize or dispose. */
    get currentTexture(): GPUTexture | undefined { return (this.presented ?? this.back)?.texture; }

    beginSwapChain(target: D3D1xTarget): number {
        if (this.failure) return DXGI_ERROR_DEVICE_REMOVED;
        if (this.disposed || !this.validTarget(target)) return DXGI_ERROR_INVALID_CALL;
        // Keep the last presented frame available for host capture after Release, until the next chain takes over.
        this.ensureTarget(target, true);
        return 0;
    }

    clear(target: D3D1xTarget, color: readonly [number, number, number, number]): void {
        this.ensureTarget(target);
        this.endPass();
        this.pass = this.beginPass(color);
    }

    resizeBuffers(old: D3D1xTarget, next: D3D1xTarget): number {
        if (this.failure) return DXGI_ERROR_DEVICE_REMOVED;
        if (this.disposed || old.api !== next.api || (this.target && old !== this.target)) return DXGI_ERROR_INVALID_CALL;
        if (!this.validTarget(next)) return DXGI_ERROR_INVALID_CALL;
        // Even a same-size ResizeBuffers retires the old resource and discards its contents.
        this.ensureTarget(next, true);
        return 0;
    }

    clearDepthStencil(depth: D3D1xDepth, flags: number, value: number, stencil: number): void {
        if (!uint32(flags) || !flags || (flags & ~3) || ((flags & 2) && depth.format !== 45)
            || ((flags & 1) && !Number.isFinite(value))) throw new RangeError("Invalid depth/stencil clear");
        const attachment = this.depthAttachment(depth, flags, value, stencil);
        this.endPass();
        const encoder = this.encoder ??= this.device.createCommandEncoder();
        // ClearDepthStencilView can target an unbound DSV, even before any back buffer exists.
        encoder.beginRenderPass({ colorAttachments: [], depthStencilAttachment: attachment }).end();
    }

    releaseResource(resource: D3D1xTexture | D3D1xDepth): void {
        const stored = this.resources.get(resource);
        if (!stored) return;
        // WebGPU forbids submitting a command buffer that references a destroyed texture.
        this.submit();
        this.resources.delete(resource);
        for (const p of this.pipelines) {
            if (p.pixel?.resources.includes(stored.view)) {
                p.pixel.instance = undefined;
                p.pixel.entries.length = p.pixel.resources.length = 0;
            }
        }
        stored.texture.destroy();
    }

    draw(target: D3D1xTarget, draw: D3D1xDraw): void {
        const texture = this.ensureTarget(target);
        const { firstVertex, vertexCount, stride, offset, vertices, viewport, index, depth } = draw;
        if (!uint32(vertexCount) || !uint32(firstVertex) || !uint32(offset) || (offset & 3)
            || !uint32(stride) || (stride & 3) || stride > this.device.limits.maxVertexBufferArrayStride) {
            throw new RangeError("Invalid D3D input assembler range");
        }
        const [x, y, width, height, min, max] = viewport;
        if (!viewport.every(Number.isFinite) || x < 0 || y < 0 || width < 0 || height < 0
            || x + width > texture.width || y + height > texture.height || min < 0 || max > 1 || min > max) {
            throw new RangeError("Viewport cannot be represented by WebGPU");
        }
        if (depth && (depth.width !== texture.width || depth.height !== texture.height || !dxgiDepthFormat(depth.format))) {
            throw new RangeError("Incompatible D3D depth attachment");
        }
        const count = index ? index.indexCount : vertexCount;
        const span = index ? indexedVertexCount(index, draw.topology) : vertexCount;
        if (span < 0) throw new RangeError("Invalid D3D index buffer range or base vertex");
        if (!count || !width || !height) return;
        const state = this.pipelineFor(draw, texture.format);
        if (state.attributeEnd) {
            const end = offset + vertexRangeEndBytes(index ? 0 : firstVertex, span, stride, state.attributeEnd);
            if (end > vertices.length) throw new RangeError("D3D vertex buffer range exceeds snapshot");
        }
        // Roll over only BETWEEN draws. A draw's VB, IB and uniforms must coexist until submit.
        if (this.uploads.size >= MAX_UPLOADS
            || this.pendingBytes + vertices.length + (index?.bytes.length ?? 0) > this.device.limits.maxBufferSize) {
            this.submit();
        }
        const buffer = state.attributeEnd ? this.upload(vertices) : undefined;
        const ib = index && this.upload(index.bytes);
        const vs = state.vertex && this.bindings(state.vertex, draw);
        const ps = state.pixel && this.bindings(state.pixel, draw);
        const driver = state.driver && this.bindings(state.driver, draw);
        if (depth !== this.passDepth) this.endPass();
        const pass = this.pass ??= this.beginPass(undefined, depth);
        pass.setPipeline(state.pipeline);
        pass.setViewport(x, y, width, height, min, max);
        if (draw.raster?.scissor) {
            const rect = draw.scissor;
            const left = Math.min(texture.width, Math.max(0, rect?.[0] ?? 0));
            const top = Math.min(texture.height, Math.max(0, rect?.[1] ?? 0));
            const right = Math.min(texture.width, rect?.[2] ?? 0);
            const bottom = Math.min(texture.height, rect?.[3] ?? 0);
            pass.setScissorRect(left, top, Math.max(0, right - left), Math.max(0, bottom - top));
            this.scissored = true;
        } else if (this.scissored) {
            pass.setScissorRect(0, 0, texture.width, texture.height);
            this.scissored = false;
        }
        if (draw.blend?.usesFactor) pass.setBlendConstant(draw.blendFactor ?? [1, 1, 1, 1]);
        if (vs) pass.setBindGroup(0, vs);
        if (ps) pass.setBindGroup(1, ps);
        if (driver) pass.setBindGroup(2, driver);
        // A signed indexed base cannot be folded into a nonnegative stream offset.
        const rebase = driver && !index;
        if (buffer) pass.setVertexBuffer(0, buffer, offset + (rebase ? firstVertex * stride : 0));
        if (index && ib) {
            pass.setIndexBuffer(ib, dxgiIndexFormat(index.format)!, index.offset);
            pass.drawIndexed(count, 1, index.firstIndex, index.baseVertex, 0);
            this.pendingIndexed++;
            this.pendingIndices += count;
        } else {
            pass.draw(count, 1, rebase ? 0 : firstVertex, 0);
        }
        this.counters.draws++;
        this.counters.vertices += count;
        this.pendingDraws++;
    }

    present(target: D3D1xTarget, interval: number, flags: number): number {
        if (this.failure) return DXGI_ERROR_DEVICE_REMOVED;
        this.checkActive();
        if (!uint32(interval) || interval > 4) return DXGI_ERROR_INVALID_CALL;
        if (flags & DXGI_PRESENT_TEST) return 0;
        this.ensureTarget(target);
        this.submit();
        this.presented = this.back;
        this.counters.presents++;
        return 0;
    }

    flush(): void {
        this.checkActive();
        this.submit();
    }

    copyBackBuffer(target: D3D1xTarget): Promise<Uint8Array> {
        this.ensureTarget(target);
        return this.readPixels(false);
    }

    /** The host capture surface always returns RGBA. Guest staging textures keep native channel order. */
    readback(): Promise<Uint8Array> { return this.readPixels(true); }

    private async readPixels(rgba: boolean): Promise<Uint8Array> {
        this.checkActive();
        const front = rgba ? this.presented : undefined;
        const texture = (front ?? this.back)?.texture;
        if (!texture) throw new Error("No D3D back buffer to read");
        const { width, height, format } = texture;
        const row = width * 4, pitch = Math.ceil(row / 256) * 256;
        if (pitch * height > this.device.limits.maxBufferSize) throw new RangeError("DXGI readback buffer too large");
        let staging: GPUBuffer | undefined;
        try {
            const pending = this.withValidation(() => {
                // Inspecting a present must not flush an unfinished guest frame.
                if (!front) this.submit();
                staging = this.device.createBuffer({
                    size: pitch * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
                });
                this.readbacks.add(staging);
                const encoder = this.device.createCommandEncoder();
                encoder.copyTextureToBuffer({ texture }, { buffer: staging, bytesPerRow: pitch }, { width, height });
                this.device.queue.submit([encoder.finish()]);
                return staging.mapAsync(GPUMapMode.READ);
            });
            await Promise.all([pending, this.whenValidated()]);
            this.checkActive();
            const mapped = new Uint8Array(staging!.getMappedRange());
            const pixels = new Uint8Array(row * height);
            for (let y = 0; y < height; ++y) {
                pixels.set(mapped.subarray(y * pitch, y * pitch + row), y * row);
            }
            staging!.unmap();
            if (rgba && format.startsWith("bgra")) {
                for (let i = 0; i < pixels.length; i += 4) {
                    const blue = pixels[i];
                    pixels[i] = pixels[i + 2];
                    pixels[i + 2] = blue;
                }
            }
            return pixels;
        } catch (error) {
            throw this.failure ?? error;
        } finally {
            if (staging && this.readbacks.delete(staging)) staging.destroy();
        }
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.onFailure = undefined;
        // Drop any unfinished encoder. Ending or submitting it after device loss can fail again.
        this.pass = undefined;
        this.passDepth = undefined;
        this.encoder = undefined;
        for (const staging of this.readbacks) staging.destroy();
        this.readbacks.clear();
        this.validations.clear();
        this.back?.texture.destroy();
        this.other?.texture.destroy();
        this.target = undefined;
        this.back = this.other = this.presented = undefined;
        for (const { texture } of this.resources.values()) texture.destroy();
        this.resources.clear();
        for (const buffer of this.buffers) buffer.destroy();
        this.buffers.length = this.pipelines.length = 0;
        this.uploads.clear();
    }

    private validTarget({ width, height, format }: D3D1xTarget): boolean {
        const limit = this.device.limits.maxTextureDimension2D;
        return !!dxgiTargetFormat(format) && uint32(width) && uint32(height)
            && width > 0 && height > 0 && width <= limit && height <= limit;
    }

    private ensureTarget(target: D3D1xTarget, replace = false): GPUTexture {
        this.checkActive();
        const { width, height, format } = target;
        if (!this.validTarget(target)) {
            throw new RangeError(`Invalid DXGI back buffer ${width}x${height}, format ${format}`);
        }
        const gpuFormat = dxgiTargetFormat(format)!;
        const old = this.back?.texture;
        if (!replace && this.target === target && old && old.width === width && old.height === height && old.format === gpuFormat) {
            return old;
        }
        this.submit();
        this.back = this.createBackBuffer(width, height, gpuFormat);
        this.target = target;
        old?.destroy();
        this.other?.texture.destroy();
        this.other = this.presented = undefined;
        return this.back.texture;
    }

    private createBackBuffer(width: number, height: number, format: GPUTextureFormat): Texture {
        const texture = this.device.createTexture({
            label: "DXGI back buffer", format, size: { width, height },
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST
                | GPUTextureUsage.TEXTURE_BINDING,
        });
        try {
            return { texture, view: texture.createView() };
        } catch (error) {
            texture.destroy();
            throw error;
        }
    }

    private textureView(resource: D3D1xTexture | D3D1xDepth): GPUTextureView {
        this.checkActive();
        const cached = this.resources.get(resource);
        if (cached) return cached.view;
        const { width, height } = resource;
        const limit = this.device.limits.maxTextureDimension2D;
        const sampled = "bytes" in resource;
        const format = sampled ? dxgiTargetFormat(resource.format) : dxgiDepthFormat(resource.format);
        if (!format || !uint32(width) || !uint32(height) || !width || !height || width > limit || height > limit) {
            throw new RangeError("Invalid D3D texture dimensions or format");
        }
        const mipLevelCount = sampled ? 1 + (resource.mips?.length ?? 0) : 1;
        if (mipLevelCount > 1 + Math.floor(Math.log2(Math.max(width, height)))) throw new RangeError("Too many D3D mips");
        if (sampled) for (let i = 0; i < mipLevelCount; ++i) {
            const mip = i ? resource.mips![i - 1] : resource;
            const w = Math.max(width >> i, 1), h = Math.max(height >> i, 1);
            if (!mip || !uint32(mip.rowPitch) || mip.rowPitch < w * 4 || mip.rowPitch % 4
                || mip.rowPitch * (h - 1) + w * 4 > mip.bytes.length) {
                throw new RangeError("Invalid D3D texture pitch or data extent");
            }
        }
        const size = { width, height };
        const texture = this.device.createTexture({
            size, format, mipLevelCount, usage: sampled ? GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
                : GPUTextureUsage.RENDER_ATTACHMENT,
        });
        try {
            if (sampled) for (let mipLevel = 0; mipLevel < mipLevelCount; ++mipLevel) {
                const { bytes, rowPitch } = mipLevel ? resource.mips![mipLevel - 1] : resource;
                this.device.queue.writeTexture({ texture, mipLevel }, bytes.buffer,
                    { offset: bytes.byteOffset, bytesPerRow: rowPitch },
                    { width: Math.max(1, width >> mipLevel), height: Math.max(1, height >> mipLevel) });
            }
            const view = texture.createView();
            this.resources.set(resource, { texture, view });
            return view;
        } catch (error) {
            texture.destroy();
            throw error;
        }
    }

    private depthAttachment(depth: D3D1xDepth, flags = 0, value = 0, stencil = 0): GPURenderPassDepthStencilAttachment {
        const attachment: GPURenderPassDepthStencilAttachment = {
            view: this.textureView(depth), depthLoadOp: flags & 1 ? "clear" : "load", depthStoreOp: "store",
        };
        if (flags & 1) attachment.depthClearValue = Math.min(1, Math.max(0, value));
        if (depth.format === 45) {
            attachment.stencilLoadOp = flags & 2 ? "clear" : "load";
            attachment.stencilStoreOp = "store";
            if (flags & 2) attachment.stencilClearValue = stencil & 255;
        }
        return attachment;
    }

    private endPass(): void {
        this.pass?.end();
        this.pass = undefined;
        this.passDepth = undefined;
    }

    private beginPass(clear?: readonly [number, number, number, number], depth?: D3D1xDepth): GPURenderPassEncoder {
        const encoder = this.encoder ??= this.device.createCommandEncoder();
        // A flush or texture release can submit a partial frame. Keep the front immutable
        // until Present, preserving guest contents only when the first pass loads them.
        if (this.presented && this.presented === this.back) {
            const { texture } = this.presented;
            const { width, height, format } = texture;
            const next = this.other ?? this.createBackBuffer(width, height, format);
            if (!clear) encoder.copyTextureToTexture({ texture }, { texture: next.texture }, { width, height });
            this.other = this.presented;
            this.back = next;
        }
        const pass = encoder.beginRenderPass({
            colorAttachments: [{
                view: this.back!.view, loadOp: clear ? "clear" : "load", storeOp: "store",
                clearValue: clear && { r: clear[0], g: clear[1], b: clear[2], a: clear[3] },
            }],
            depthStencilAttachment: depth && this.depthAttachment(depth),
        });
        this.passDepth = depth;
        this.scissored = false;
        return pass;
    }

    private submit(): void {
        if (this.encoder) {
            this.endPass();
            this.device.queue.submit([this.encoder.finish()]);
            this.encoder = undefined;
            this.counters.submittedDraws += this.pendingDraws;
            this.counters.indexedDraws += this.pendingIndexed;
            this.counters.indices += this.pendingIndices;
            this.pendingDraws = this.pendingIndexed = this.pendingIndices = 0;
        }
        if (!this.uploads.size) return;
        this.pendingBytes = 0;
        while (this.buffers.length > this.uploads.size) this.buffers.pop()!.destroy();
        this.uploads.clear();
    }

    private upload(bytes: Uint8Array): GPUBuffer {
        const existing = this.uploads.get(bytes);
        if (existing) return existing;
        const size = Math.ceil(bytes.length / 4) * 4;
        const limit = this.device.limits.maxBufferSize;
        if (!size || size > limit) throw new RangeError("Invalid D3D buffer size");
        const slot = this.uploads.size;
        let buffer = this.buffers[slot];
        if (!buffer || buffer.size < size || buffer.size > 4 * size) {
            buffer?.destroy();
            buffer = this.buffers[slot] = this.device.createBuffer({
                size: Math.min(limit, 2 ** Math.ceil(Math.log2(size))),
                usage: GPUBufferUsage.VERTEX | GPUBufferUsage.INDEX | GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
            });
        }
        if (size === bytes.length) {
            this.device.queue.writeBuffer(buffer, 0, bytes.buffer, bytes.byteOffset, size);
        } else {
            const padded = new Uint8Array(size);
            padded.set(bytes);
            this.device.queue.writeBuffer(buffer, 0, padded);
        }
        this.pendingBytes += size;
        this.uploads.set(bytes, buffer);
        return buffer;
    }

    private sampler(s: D3D1xSampler): GPUSampler {
        const cached = this.samplers.get(s);
        if (cached) return cached;
        if (!validSampler(s)) throw new DxbcError("Unsupported D3D sampler");
        const sampler = this.device.createSampler({
            addressModeU: addressModes[s.addressU], addressModeV: addressModes[s.addressV],
            addressModeW: addressModes[s.addressW],
            minFilter: s.filter & 16 ? "linear" : "nearest",
            magFilter: s.filter & 4 ? "linear" : "nearest",
            mipmapFilter: s.filter & 1 ? "linear" : "nearest",
            lodMinClamp: Math.max(0, s.minLOD), lodMaxClamp: Math.max(0, s.maxLOD),
        });
        this.samplers.set(s, sampler);
        return sampler;
    }

    private uniforms(draw: D3D1xDraw, group: number, slot: number, size: number): GPUBuffer {
        if (group === 2) {
            const base = draw.index?.baseVertex ?? 0;
            if (base !== this.baseVertex) {
                this.baseVertex = base;
                this.driver = new Uint8Array(32);
                new DataView(this.driver.buffer).setInt32(20, base, true);
            }
            return this.upload(this.driver);
        }
        const bytes = (group === 0 ? draw.vsConstants : draw.psConstants)?.[slot];
        if (!bytes || (bytes.length & 15) || bytes.length < size || size > this.device.limits.maxUniformBufferBindingSize) {
            throw new DxbcError(`Missing or invalid ${group === 0 ? "VS" : "PS"} constant buffer b${slot}`);
        }
        return this.upload(bytes);
    }

    private bindings(state: StageGroup, draw: D3D1xDraw): GPUBindGroup {
        for (let i = 0; i < state.bindings.length; ++i) {
            const b = state.bindings[i];
            let resource: GPUTextureView | GPUSampler | GPUBuffer;
            if (b.kind === "constant-buffer") {
                resource = this.uniforms(draw, b.group, b.slot, b.size);
            } else if (b.group === 1 && b.kind === "texture" && b.dimension === "2d"
                && b.sampleType === "float" && !b.multisampled) {
                const texture = draw.psTextures?.[b.slot];
                if (!texture) throw new DxbcError(`Missing PS texture t${b.slot}`);
                resource = this.textureView(texture);
            } else if (b.group === 1 && b.kind === "sampler" && !b.comparison) {
                const sampler = draw.psSamplers?.[b.slot];
                if (!sampler) throw new DxbcError(`Missing PS sampler s${b.slot}`);
                resource = this.sampler(sampler);
            } else {
                throw new DxbcError(`Unsupported D3D ${b.kind} at group ${b.group}, slot ${b.slot}`);
            }
            if (state.resources[i] !== resource) {
                state.instance = undefined;
                state.resources[i] = resource;
                state.entries[i] = {
                    binding: b.binding,
                    resource: b.kind === "constant-buffer" ? { buffer: resource as GPUBuffer, size: b.size } : resource,
                };
            }
        }
        return state.instance ??= this.device.createBindGroup({ layout: state.layout, entries: state.entries });
    }

    private pipelineFor(draw: D3D1xDraw, format: GPUTextureFormat): Pipeline {
        const { stride, elements, vertexShader, pixelShader, topology, raster, depthState, blend } = draw;
        const sampleMask = draw.sampleMask ?? 0xffffffff;
        const depthFormat = draw.depth && dxgiDepthFormat(draw.depth.format);
        const stripIndexFormat = draw.index && (topology === 3 || topology === 5)
            ? dxgiIndexFormat(draw.index.format) : undefined;
        for (let i = 0; i < this.pipelines.length; ++i) {
            const p = this.pipelines[i];
            if (p.format !== format || p.stride !== stride || p.topology !== topology
                || p.raster !== raster || p.blend !== blend || p.depthState !== depthState || p.sampleMask !== sampleMask
                || p.depthFormat !== depthFormat || p.stripIndexFormat !== stripIndexFormat
                || !sameLayout(p.elements, elements) || !sameBytes(p.vertexShader, vertexShader)
                || !sameBytes(p.pixelShader, pixelShader)) continue;
            if (i) this.pipelines.unshift(this.pipelines.splice(i, 1)[0]);
            return p;
        }

        const primitive = topologies[topology];
        if (!primitive) throw new DxbcError(`Unsupported D3D primitive topology ${topology}`);
        const { inputs, vertex, pixel } = this.translator.translate(vertexShader, pixelShader);
        if (pixel.targets.length !== 1 || pixel.targets[0].location !== 0
            || pixel.targets[0].componentType !== "float") {
            throw new DxbcError("Expected one float SV_Target0 for the DXGI back buffer");
        }
        let attributeEnd = 0;
        const attributes: GPUVertexAttribute[] = inputs.map(input => {
            const { semanticName, semanticIndex, shaderLocation, componentType } = input;
            const name = semanticName.toUpperCase();
            const matches = elements.filter(e => e.semanticIndex === semanticIndex && e.semanticName.toUpperCase() === name);
            if (matches.length !== 1) throw new DxbcError(`Expected one ${name}${semanticIndex} input`);
            const { offset, format: dxgi } = matches[0];
            const format = dxgiVertexFormat(dxgi);
            const size = dxgiVertexSize(dxgi);
            if (!format || !uint32(offset) || offset % Math.min(4, size) || (stride && offset + size > stride)
                || shaderLocation >= this.device.limits.maxVertexAttributes) {
                throw new DxbcError(`Unsupported input layout for ${name}${semanticIndex}`);
            }
            const type = format.startsWith("uint") ? "uint" : format.startsWith("sint") ? "sint" : "float";
            if (type !== componentType) throw new DxbcError(`Component mismatch for ${name}${semanticIndex}`);
            attributeEnd = Math.max(attributeEnd, offset + size);
            return { format, shaderLocation, offset };
        });
        const pipeline = this.device.createRenderPipeline({
            layout: "auto",
            vertex: {
                module: this.device.createShaderModule({ code: vertex.wgsl }), entryPoint: vertex.entryPoint,
                buffers: attributes.length ? [{ arrayStride: stride, attributes }] : [],
            },
            fragment: {
                module: this.device.createShaderModule({ code: pixel.wgsl }), entryPoint: pixel.entryPoint,
                targets: [{ format, blend: blend?.blend, writeMask: blend?.writeMask ?? 15 }],
            },
            primitive: { topology: primitive, frontFace: raster?.frontFace ?? "cw",
                cullMode: raster?.cullMode ?? "back", stripIndexFormat },
            depthStencil: depthFormat ? {
                format: depthFormat, depthWriteEnabled: depthState?.depthWriteEnabled ?? true,
                depthCompare: depthState?.depthCompare ?? "less",
                depthBias: topology >= 4 ? raster?.depthBias : 0,
                depthBiasClamp: topology >= 4 ? raster?.depthBiasClamp : 0,
                depthBiasSlopeScale: topology >= 4 ? raster?.depthBiasSlopeScale : 0,
            } : undefined,
            multisample: { mask: sampleMask },
        });
        const entry: Pipeline = {
            vertexShader, pixelShader, stride, topology, elements, format, pipeline, attributeEnd,
            depthFormat, stripIndexFormat, raster, depthState, blend, sampleMask,
            vertex: stageGroup(pipeline, vertex.bindings), pixel: stageGroup(pipeline, pixel.bindings),
            driver: vertex.usesDriver || pixel.usesDriver ? stageGroup(pipeline, [
                { group: 2, binding: 0, slot: 0, kind: "constant-buffer", size: 32 },
            ]) : undefined,
        };
        this.pipelines.unshift(entry);
        if (this.pipelines.length > MAX_PIPELINES) this.pipelines.pop();
        this.counters.pipelines++;
        return entry;
    }
}
