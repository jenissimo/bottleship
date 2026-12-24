/** Real GPU round trip of Direct3D 9 depth and stencil contents between two devices. */
import { closeHarnessConnection, harness } from "../../harness";

async function probe(devicePath: string) {
    const { D3D9Device } = await import(devicePath);
    let info: GPUAdapterInfo | null = null;
    const errors: string[] = [];

    const open = async () => {
        const adapter = await navigator.gpu?.requestAdapter();
        if (!adapter) throw new Error("No WebGPU adapter");
        info = adapter.info;
        const gpu = await adapter.requestDevice();
        gpu.addEventListener("uncapturederror", event => errors.push(event.error.message));
        const canvas = new OffscreenCanvas(640, 480);
        const context = canvas.getContext("webgpu")!;
        context.configure({ device: gpu, format: "bgra8unorm" });
        const backend = {
            kind: "webgpu", initialize: async () => undefined, getDevice: () => gpu, getQueue: () => gpu.queue,
            getFormat: () => "bgra8unorm", getContext: () => context, getScreenCanvas: () => null,
        };
        return { gpu, device: new D3D9Device(backend, null) };
    };

    const paint = (gpu: GPUDevice, { texture, view }: { texture: GPUTexture; view: GPUTextureView }) => {
        const { width, height, format } = texture;
        const hasStencil = format === "depth24plus-stencil8";
        const module = gpu.createShaderModule({ code: `
            @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
                let p = array<vec2f, 3>(vec2f(-1,-1), vec2f(3,-1), vec2f(-1,3));
                return vec4f(p[i], 0, 1);
            }
            @fragment fn fs(@builtin(position) p: vec4f) -> @builtin(frag_depth) f32 {
                let i = u32(p.y) * ${width}u + u32(p.x);
                return f32((i * 2654435769u) >> 8u) / 16777215.0;
            }` });
        const pipeline = gpu.createRenderPipeline({
            layout: "auto", vertex: { module, entryPoint: "vs" }, fragment: { module, entryPoint: "fs", targets: [] },
            depthStencil: { format, depthWriteEnabled: true, depthCompare: "always",
                ...(hasStencil ? { stencilFront: { passOp: "replace" as const }, stencilBack: { passOp: "replace" as const } } : {}) },
        });
        const encoder = gpu.createCommandEncoder();
        const pass = encoder.beginRenderPass({ colorAttachments: [], depthStencilAttachment: {
            view, depthClearValue: 1, depthLoadOp: "clear", depthStoreOp: "store",
            ...(hasStencil ? { stencilClearValue: 0, stencilLoadOp: "clear" as const, stencilStoreOp: "store" as const } : {}),
        } });
        pass.setPipeline(pipeline);
        for (let y = 0; y < height; y += 7) {
            pass.setScissorRect(0, y, width, Math.min(7, height - y));
            if (hasStencil) pass.setStencilReference((y * 5 + 3) & 0xff);
            pass.draw(3);
        }
        pass.end();
        gpu.queue.submit([encoder.finish()]);
    };

    const readBits = async (gpu: GPUDevice, texture: GPUTexture) => {
        const { width, height, format } = texture;
        const size = width * height * 4;
        const storage = gpu.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        const depthBuffer = gpu.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const bytesPerRow = Math.ceil(width / 256) * 256;
        const stencilBuffer = gpu.createBuffer({ size: bytesPerRow * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const pipeline = gpu.createComputePipeline({ layout: "auto", compute: { entryPoint: "main", module: gpu.createShaderModule({ code: `
            @group(0) @binding(0) var image: texture_depth_2d;
            @group(0) @binding(1) var<storage, read_write> bits: array<u32>;
            @compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3u) {
                bits[id.y * ${width}u + id.x] = bitcast<u32>(textureLoad(image, id.xy, 0));
            }` }) } });
        const encoder = gpu.createCommandEncoder();
        const pass = encoder.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, gpu.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
            { binding: 0, resource: texture.createView({ aspect: "depth-only" }) },
            { binding: 1, resource: { buffer: storage } },
        ] }));
        pass.dispatchWorkgroups(width, height);
        pass.end();
        encoder.copyBufferToBuffer(storage, 0, depthBuffer, 0, size);
        const hasStencil = format === "depth24plus-stencil8";
        if (hasStencil) {
            encoder.copyTextureToBuffer({ texture, aspect: "stencil-only" }, { buffer: stencilBuffer, bytesPerRow }, [width, height]);
        }
        gpu.queue.submit([encoder.finish()]);
        await Promise.all([depthBuffer.mapAsync(GPUMapMode.READ), stencilBuffer.mapAsync(GPUMapMode.READ)]);
        const depth = new Uint32Array(depthBuffer.getMappedRange()).slice();
        const rows = new Uint8Array(stencilBuffer.getMappedRange());
        const stencil = new Uint8Array(hasStencil ? width * height : 0);
        if (hasStencil) for (let y = 0; y < height; y++) stencil.set(rows.subarray(y * bytesPerRow, y * bytesPerRow + width), y * width);
        return { depth, stencil };
    };

    const differing = (a: ArrayLike<number>, b: ArrayLike<number>) => {
        if (a.length !== b.length) return -1;
        let count = 0;
        for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) count++;
        return count;
    };

    const cases: Array<{ kind: string; format: GPUTextureFormat; width: number; height: number }> = [];
    for (const format of ["depth24plus", "depth24plus-stencil8", "depth32float"] as const) {
        cases.push({ kind: "surface", format, width: 641, height: 479 }, { kind: "scratch", format, width: 257, height: 131 });
    }
    const results = [];
    for (const c of cases) {
        const source = await open();
        const texels = c.width * c.height;
        const hasStencil = c.format === "depth24plus-stencil8";
        const blank = { ...c, ptr: c.kind === "surface" ? 0x1000 : 0, imageWidth: c.width, imageHeight: c.height,
            depth: new Float32Array(texels), stencil: hasStencil ? new Uint8Array(texels) : null };
        if (!source.device.seedDepthContents(blank)) throw new Error(`${c.format}: no image was created`);
        const original = source.device.depthImageForSeed(blank, source.gpu);
        paint(source.gpu, original);
        const before = await readBits(source.gpu, original.texture);
        const images = await source.device.readSavestateDepth();
        if (images.length !== 1) throw new Error(`${c.format}: ${images.length} images were read`);

        const target = await open();
        if (!target.device.seedDepthContents(images[0])) throw new Error(`${c.format}: the image was not restored`);
        const restored = target.device.depthImageForSeed(images[0], target.gpu);
        const after = await readBits(target.gpu, restored.texture);

        const doubled = <T extends Float32Array | Uint8Array>(from: T, to: T): T => {
            for (let y = 0; y < c.height * 2; y++) for (let x = 0; x < c.width * 2; x++) {
                to[y * c.width * 2 + x] = from[(y >> 1) * c.width + (x >> 1)]!;
            }
            return to;
        };
        let scaledDiffers = 0;
        if (c.kind === "surface") {
            const { depth, stencil } = images[0];
            const scaled = { ...images[0], imageWidth: c.width * 2, imageHeight: c.height * 2,
                depth: doubled(depth, new Float32Array(texels * 4)), stencil: stencil && doubled(stencil, new Uint8Array(texels * 4)) };
            if (!target.device.seedDepthContents(scaled)) throw new Error(`${c.format}: the scaled image was not restored`);
            const resampled = await readBits(target.gpu, restored.texture);
            scaledDiffers = differing(before.depth, resampled.depth) + differing(before.stencil, resampled.stencil);
        }
        results.push({ scaledDiffers, kind: c.kind, format: c.format, texels, distinctDepths: new Set(before.depth).size,
            distinctStencils: new Set(before.stencil).size,
            depthDiffers: differing(before.depth, after.depth), stencilDiffers: differing(before.stencil, after.stencil) });
        source.gpu.destroy();
        target.gpu.destroy();
    }
    return { results, errors, adapter: { vendor: info!.vendor, architecture: info!.architecture, description: info!.description } };
}

try {
    const devicePath = "/src/worker/backends/webgpu/d3d9/d3d9-device.ts";
    const run = await harness().evalPage(`(${probe.toString()})(${JSON.stringify(devicePath)})`, 60000).run();
    if (!run.ok) throw new Error(JSON.stringify(run));
    const result = run.steps[0]!.result as Awaited<ReturnType<typeof probe>>;
    console.log(JSON.stringify(result, null, 2));
    if (result.errors.length) throw new Error("GPU rejected work: " + result.errors.join("; "));
    for (const r of result.results) {
        if (r.distinctDepths < r.texels / 4 || (r.format === "depth24plus-stencil8" && r.distinctStencils < 10)) {
            throw new Error(`${r.kind} ${r.format}: the pattern was not drawn`);
        }
        if (r.depthDiffers !== 0 || r.stencilDiffers !== 0 || r.scaledDiffers !== 0) throw new Error(`${r.kind} ${r.format}: the contents changed`);
    }
} finally {
    closeHarnessConnection();
}
