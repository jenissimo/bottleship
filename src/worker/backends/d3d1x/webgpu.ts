import { vertexRangeEndBytes } from "../webgpu/shared/vertex-streams";
import type { D3D1xDraw, D3D1xElement, D3D1xSink, D3D1xTarget } from "./commands";
import { dxgiTargetFormat, dxgiVertexFormat, dxgiVertexSize } from "./formats";
import { DxbcError, type DxbcTranslator } from "./translator";

const topologies: Partial<Record<number, GPUPrimitiveTopology>> = {
    1: "point-list", 2: "line-list", 3: "line-strip", 4: "triangle-list", 5: "triangle-strip",
};
const DXGI_PRESENT_TEST = 1;
const DXGI_ERROR_INVALID_CALL = 0x887a0001;
const MAX_PIPELINES = 32;
const MAX_UPLOADS = 16;

interface Pipeline {
    vertexShader: Uint8Array;
    pixelShader: Uint8Array;
    elements: readonly D3D1xElement[];
    stride: number;
    topology: number;
    format: GPUTextureFormat;
    attributeEnd: number;
    pipeline: GPURenderPipeline;
    driver?: GPUBindGroup;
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

/** One offscreen swap chain. All commands between presents share an encoder where possible. */
export class D3D1xWebGpu implements D3D1xSink {
    private readonly counters = { draws: 0, vertices: 0, presents: 0, pipelines: 0, submittedDraws: 0 };
    readonly stats: Readonly<typeof this.counters> = this.counters;
    private readonly pipelines: Pipeline[] = [];
    private readonly uploads = new Map<Uint8Array, GPUBuffer>();
    private readonly buffers: GPUBuffer[] = [];
    private driver?: GPUBuffer;
    private texture?: GPUTexture;
    private view?: GPUTextureView;
    private encoder?: GPUCommandEncoder;
    private pass?: GPURenderPassEncoder;
    private pendingDraws = 0;
    private pendingBytes = 0;
    private disposed = false;

    constructor(private readonly device: GPUDevice, private readonly translator: DxbcTranslator) {}

    clear(target: D3D1xTarget, color: readonly [number, number, number, number]): void {
        this.ensureTarget(target);
        this.pass?.end();
        this.pass = this.beginPass(color);
    }

    draw(target: D3D1xTarget, draw: D3D1xDraw): void {
        const texture = this.ensureTarget(target);
        const { firstVertex, vertexCount, stride, offset, vertices, viewport } = draw;
        if (!uint32(vertexCount) || !uint32(firstVertex) || !uint32(offset) || (offset & 3)
            || !uint32(stride) || (stride & 3) || stride > this.device.limits.maxVertexBufferArrayStride) {
            throw new RangeError("Invalid D3D input assembler range");
        }
        const [x, y, width, height, min, max] = viewport;
        if (!viewport.every(Number.isFinite) || x < 0 || y < 0 || width < 0 || height < 0
            || x + width > texture.width || y + height > texture.height || min < 0 || max > 1 || min > max) {
            throw new RangeError("Viewport cannot be represented by WebGPU");
        }
        if (!vertexCount || !width || !height) return;
        const state = this.pipelineFor(draw, texture.format);
        let buffer: GPUBuffer | undefined;
        if (state.attributeEnd) {
            const end = offset + vertexRangeEndBytes(firstVertex, vertexCount, stride, state.attributeEnd);
            if (end > vertices.length) throw new RangeError("D3D vertex buffer range exceeds snapshot");
            buffer = this.upload(vertices);
        }

        const pass = this.pass ??= this.beginPass();
        pass.setPipeline(state.pipeline);
        pass.setViewport(x, y, width, height, min, max);
        // SV_VertexID is relative to the draw. Rebase the stream for a zero driver base.
        const first = state.driver ? 0 : firstVertex;
        if (buffer) pass.setVertexBuffer(0, buffer, offset + (firstVertex - first) * stride);
        if (state.driver) pass.setBindGroup(2, state.driver);
        pass.draw(vertexCount, 1, first, 0);
        this.counters.draws++;
        this.counters.vertices += vertexCount;
        this.pendingDraws++;
    }

    present(target: D3D1xTarget, interval: number, flags: number): number {
        if (!uint32(interval) || interval > 4) return DXGI_ERROR_INVALID_CALL;
        if (flags & DXGI_PRESENT_TEST) return 0;
        this.ensureTarget(target);
        this.submit();
        this.counters.presents++;
        return 0;
    }

    /** Capture before a subsequent discard/resize. Padding and native BGRA order never escape. */
    async readback(): Promise<Uint8Array> {
        const texture = this.texture;
        if (!texture) throw new Error("No D3D back buffer to read");
        this.submit();
        const { width, height, format } = texture;
        const row = width * 4, pitch = Math.ceil(row / 256) * 256;
        if (pitch * height > this.device.limits.maxBufferSize) throw new RangeError("DXGI readback buffer too large");
        const staging = this.device.createBuffer({
            size: pitch * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });
        try {
            const encoder = this.device.createCommandEncoder();
            encoder.copyTextureToBuffer({ texture }, { buffer: staging, bytesPerRow: pitch }, { width, height });
            this.device.queue.submit([encoder.finish()]);
            await staging.mapAsync(GPUMapMode.READ);
            const mapped = new Uint8Array(staging.getMappedRange());
            const pixels = new Uint8Array(row * height);
            for (let y = 0; y < height; ++y) {
                pixels.set(mapped.subarray(y * pitch, y * pitch + row), y * row);
            }
            staging.unmap();
            if (format.startsWith("bgra")) {
                for (let i = 0; i < pixels.length; i += 4) {
                    const blue = pixels[i];
                    pixels[i] = pixels[i + 2];
                    pixels[i + 2] = blue;
                }
            }
            return pixels;
        } finally {
            staging.destroy();
        }
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.pass?.end();
        this.pass = this.encoder = undefined;
        this.texture?.destroy();
        this.texture = this.view = undefined;
        this.driver?.destroy();
        this.driver = undefined;
        for (const buffer of this.buffers) buffer.destroy();
        this.buffers.length = this.pipelines.length = 0;
        this.uploads.clear();
    }

    private ensureTarget({ width, height, format }: D3D1xTarget): GPUTexture {
        if (this.disposed) throw new Error("D3D WebGPU sink disposed");
        const gpuFormat = dxgiTargetFormat(format);
        const limit = this.device.limits.maxTextureDimension2D;
        if (!gpuFormat || !uint32(width) || !uint32(height) || !width || !height || width > limit || height > limit) {
            throw new RangeError(`Invalid DXGI back buffer ${width}x${height}, format ${format}`);
        }
        const old = this.texture;
        if (old && old.width === width && old.height === height && old.format === gpuFormat) return old;
        this.submit();
        old?.destroy();
        this.texture = this.device.createTexture({
            label: "DXGI back buffer", format: gpuFormat, size: { width, height },
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
        });
        this.view = this.texture.createView();
        return this.texture;
    }

    private beginPass(clear?: readonly [number, number, number, number]): GPURenderPassEncoder {
        const encoder = this.encoder ??= this.device.createCommandEncoder();
        return encoder.beginRenderPass({ colorAttachments: [{
            view: this.view!, loadOp: clear ? "clear" : "load", storeOp: "store",
            clearValue: clear && { r: clear[0], g: clear[1], b: clear[2], a: clear[3] },
        }] });
    }

    private submit(): void {
        if (!this.encoder) return;
        this.pass?.end();
        this.pass = undefined;
        this.device.queue.submit([this.encoder.finish()]);
        this.encoder = undefined;
        this.counters.submittedDraws += this.pendingDraws;
        this.pendingDraws = 0;
        this.pendingBytes = 0;
        while (this.buffers.length > this.uploads.size) this.buffers.pop()!.destroy();
        this.uploads.clear();
    }

    private upload(bytes: Uint8Array): GPUBuffer {
        const existing = this.uploads.get(bytes);
        if (existing) return existing;
        const size = Math.ceil(bytes.length / 4) * 4;
        const limit = this.device.limits.maxBufferSize;
        if (size > limit) throw new RangeError("D3D vertex buffer too large");
        // writeBuffer precedes the entire submission. Never overwrite an earlier draw's data.
        if (this.uploads.size === MAX_UPLOADS || this.pendingBytes + size > limit) this.submit();
        const slot = this.uploads.size;
        let buffer = this.buffers[slot];
        if (!buffer || buffer.size < size || buffer.size > 4 * size) {
            buffer?.destroy();
            buffer = this.buffers[slot] = this.device.createBuffer({
                size: Math.min(limit, 2 ** Math.ceil(Math.log2(size))),
                usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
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

    private pipelineFor(draw: D3D1xDraw, format: GPUTextureFormat): Pipeline {
        const { stride, elements, vertexShader, pixelShader, topology } = draw;
        for (let i = 0; i < this.pipelines.length; ++i) {
            const p = this.pipelines[i];
            if (p.format !== format || p.stride !== stride || p.topology !== topology
                || !sameLayout(p.elements, elements) || !sameBytes(p.vertexShader, vertexShader)
                || !sameBytes(p.pixelShader, pixelShader)) continue;
            if (i) this.pipelines.unshift(this.pipelines.splice(i, 1)[0]);
            return p;
        }

        const primitive = topologies[topology];
        if (!primitive) throw new DxbcError(`Unsupported D3D primitive topology ${topology}`);
        const { inputs, vertex, pixel } = this.translator.translate(vertexShader, pixelShader);
        if (vertex.bindings.length || pixel.bindings.length) {
            throw new DxbcError("Draw requires shader resources absent from the command");
        }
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
                targets: [{ format }],
            },
            primitive: { topology: primitive, frontFace: "cw", cullMode: "back" },
        });
        let driver: GPUBindGroup | undefined;
        if (vertex.usesDriver || pixel.usesDriver) {
            const buffer = this.driver ??= this.device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM });
            driver = this.device.createBindGroup({
                layout: pipeline.getBindGroupLayout(2), entries: [{ binding: 0, resource: { buffer } }],
            });
        }
        const entry = { vertexShader, pixelShader, stride, topology, elements, format, pipeline, attributeEnd, driver };
        this.pipelines.unshift(entry);
        if (this.pipelines.length > MAX_PIPELINES) this.pipelines.pop();
        this.counters.pipelines++;
        return entry;
    }
}
