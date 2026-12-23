const readDepthShader = /* wgsl */ `
@group(0) @binding(0) var depth: texture_depth_2d;
@group(0) @binding(1) var<storage, read_write> pixels: array<f32>;

@compute @workgroup_size(8, 8)
fn readDepth(@builtin(global_invocation_id) pos: vec3<u32>) {
    let size = textureDimensions(depth);
    if (pos.x < size.x && pos.y < size.y) {
        pixels[pos.y * size.x + pos.x] = textureLoad(depth, vec2<i32>(pos.xy), 0);
    }
}
`;

const restoreDepthShader = /* wgsl */ `
struct Pixels {
    width: u32,
    values: array<f32>,
}
@group(0) @binding(0) var<storage, read> pixels: Pixels;

@vertex
fn triangle(@builtin(vertex_index) index: u32) -> @builtin(position) vec4<f32> {
    let vertices = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
    return vec4<f32>(vertices[index], 0.0, 1.0);
}

@fragment
fn restoreDepth(@builtin(position) pos: vec4<f32>) -> @builtin(frag_depth) f32 {
    return pixels.values[u32(pos.y) * pixels.width + u32(pos.x)];
}
`;

class DepthTransfer {
    private reader: GPUComputePipeline | undefined;
    private readonly restorers = new Map<GPUTextureFormat, GPURenderPipeline>();

    constructor(private readonly device: GPUDevice) {}

    async read(texture: GPUTexture): Promise<Float32Array<ArrayBuffer>> {
        const { width, height } = texture;
        const size = width * height * 4;
        this.reader ??= this.device.createComputePipeline({
            layout: "auto",
            compute: { module: this.device.createShaderModule({ code: readDepthShader }), entryPoint: "readDepth" },
        });
        const storage = this.device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        const result = this.device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
        try {
            const binding = this.device.createBindGroup({
                layout: this.reader.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: texture.createView({ aspect: "depth-only" }) },
                    { binding: 1, resource: { buffer: storage } },
                ],
            });
            const encoder = this.device.createCommandEncoder();
            const pass = encoder.beginComputePass();
            pass.setPipeline(this.reader);
            pass.setBindGroup(0, binding);
            pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
            pass.end();
            encoder.copyBufferToBuffer(storage, 0, result, 0, size);
            this.device.queue.submit([encoder.finish()]);
            await result.mapAsync(GPUMapMode.READ);
            return new Float32Array(result.getMappedRange()).slice();
        } finally {
            result.destroy();
            storage.destroy();
        }
    }

    async readStencil(texture: GPUTexture): Promise<Uint8Array<ArrayBuffer>> {
        const { width, height } = texture;
        const bytesPerRow = Math.ceil(width / 256) * 256;
        const buffer = this.device.createBuffer({
            size: bytesPerRow * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });
        try {
            const encoder = this.device.createCommandEncoder();
            encoder.copyTextureToBuffer({ texture, aspect: "stencil-only" }, { buffer, bytesPerRow }, [width, height]);
            this.device.queue.submit([encoder.finish()]);
            await buffer.mapAsync(GPUMapMode.READ);
            const mapped = new Uint8Array(buffer.getMappedRange());
            const pixels = new Uint8Array(width * height);
            for (let y = 0; y < height; y++) {
                pixels.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + width), y * width);
            }
            return pixels;
        } finally {
            buffer.destroy();
        }
    }

    restoreStencil(texture: GPUTexture, values: Uint8Array): void {
        const { width, height } = texture;
        const bytesPerRow = Math.ceil(width / 256) * 256;
        const buffer = this.device.createBuffer({
            size: bytesPerRow * height, usage: GPUBufferUsage.COPY_SRC, mappedAtCreation: true,
        });
        try {
            const mapped = new Uint8Array(buffer.getMappedRange());
            for (let y = 0; y < height; y++) {
                mapped.set(values.subarray(y * width, (y + 1) * width), y * bytesPerRow);
            }
            buffer.unmap();
            const encoder = this.device.createCommandEncoder();
            encoder.copyBufferToTexture({ buffer, bytesPerRow }, { texture, aspect: "stencil-only" }, [width, height]);
            this.device.queue.submit([encoder.finish()]);
        } finally {
            buffer.destroy();
        }
    }

    restore(attachment: GPURenderPassDepthStencilAttachment, format: GPUTextureFormat, width: number,
        values: Float32Array): void {
        let pipeline = this.restorers.get(format);
        if (!pipeline) {
            const module = this.device.createShaderModule({ code: restoreDepthShader });
            pipeline = this.device.createRenderPipeline({
                layout: "auto",
                vertex: { module, entryPoint: "triangle" },
                fragment: { module, entryPoint: "restoreDepth", targets: [] },
                depthStencil: { format, depthWriteEnabled: true, depthCompare: "always" },
            });
            this.restorers.set(format, pipeline);
        }

        const data = this.device.createBuffer({
            size: values.byteLength + 4, usage: GPUBufferUsage.STORAGE, mappedAtCreation: true,
        });
        try {
            const mapped = data.getMappedRange();
            new Uint32Array(mapped, 0, 1)[0] = width;
            new Float32Array(mapped, 4).set(values);
            data.unmap();
            const binding = this.device.createBindGroup({
                layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: data } }],
            });
            const encoder = this.device.createCommandEncoder();
            const pass = encoder.beginRenderPass({ colorAttachments: [], depthStencilAttachment: attachment });
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, binding);
            pass.draw(3);
            pass.end();
            this.device.queue.submit([encoder.finish()]);
        } finally {
            data.destroy();
        }
    }
}

/** @transient(pipelines belong to the device that created the depth attachment) */
const transfers = new WeakMap<GPUDevice, DepthTransfer>();

export function getDepthTransfer(device: GPUDevice): DepthTransfer {
    let transfer = transfers.get(device);
    if (!transfer) {
        transfer = new DepthTransfer(device);
        transfers.set(device, transfer);
    }
    return transfer;
}
