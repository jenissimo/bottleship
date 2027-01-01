import { shaderCompiler } from "./shaders";
import { MAX_BUFFER_SIZE, BufferResource, bytes, extent, packTexels, readbackTexels, type Region, sampler, Texture, type View, xyz } from "./resources";
import { attach, colorSetup, type Pipeline, recordPass } from "./render";
import type { ResolvedField } from "../webgpu/shared/occlusion-counters";
import { accumulateSamples } from "./occlusion";

type Commands = (() => void)[];
type Layout = GPUTexelCopyBufferLayout & { buffer: BufferResource };
type Binary = ArrayBufferLike | ArrayBufferView;

function provideConstants() {
    const enums = {
        GPUBufferUsage: {
            MAP_READ: 1,
            MAP_WRITE: 2,
            COPY_SRC: 4,
            COPY_DST: 8,
            INDEX: 16,
            VERTEX: 32,
            UNIFORM: 64,
            STORAGE: 128,
            INDIRECT: 256,
            QUERY_RESOLVE: 512,
        },
        GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
        GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
        GPUMapMode: { READ: 1, WRITE: 2 },
        GPUColorWrite: { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 },
    };
    for (const [name, value] of Object.entries(enums)) {
        if (!(name in globalThis)) Object.defineProperty(globalThis, name, { value: Object.freeze(value) });
    }
}

const RESTORE_TIMEOUT_MS = 3000;

export async function createWebGL2Device(display: OffscreenCanvas, handoff = false) {
    const canvas = handoff ? new OffscreenCanvas(1, 1) : display;
    const contextGL = canvas.getContext("webgl2", {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: true,
    });
    if (!contextGL || contextGL.isContextLost()) throw new Error("Neither WebGPU nor WebGL2 is available");
    const gl = contextGL;
    provideConstants();
    const compile = await shaderCompiler();
    let screen: Texture | undefined;
    let dirty = false;
    let indexed!: OES_draw_buffers_indexed | null;
    let scratch!: WebGLFramebuffer | null;
    let loser!: WEBGL_lose_context | null;
    let counters = false;
    let attachments = 0;
    let pixelsForCounts = new Float32Array(0);
    function prepare() {
        indexed = gl.getExtension("OES_draw_buffers_indexed");
        loser = gl.getExtension("WEBGL_lose_context");
        const floating = gl.getExtension("EXT_color_buffer_float");
        const blending = gl.getExtension("EXT_float_blend");
        attachments = Math.min(gl.getParameter(gl.MAX_COLOR_ATTACHMENTS), gl.getParameter(gl.MAX_DRAW_BUFFERS));
        counters = !!(indexed && floating && blending && attachments >= 5);
        gl.getExtension("OES_texture_float_linear");
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
        gl.disable(gl.DITHER);
        scratch = gl.createFramebuffer();
    }
    prepare();
    let lose: ((info: GPUDeviceLostInfo) => void) | undefined;
    let restored = Promise.resolve();
    let markRestored: (() => void) | undefined;
    let destroyed = false;
    canvas.addEventListener("webglcontextlost", (event) => {
        event.preventDefault();
        if (!markRestored) restored = new Promise((resolve) => (markRestored = resolve));
        screen = undefined;
        dirty = false;
        lose?.({
            reason: destroyed ? "destroyed" : "unknown",
            message: "WebGL2 context lost",
        } as GPUDeviceLostInfo);
        lose = undefined;
    });
    canvas.addEventListener("webglcontextrestored", () => {
        markRestored?.();
        markRestored = undefined;
    });
    let output: ImageBitmapRenderingContext | undefined;
    const context = {
        canvas,
        attach(target: OffscreenCanvas) {
            if (target === this.canvas) return;
            if (target === canvas) {
                output = undefined;
            } else {
                const sink = target.getContext("bitmaprenderer", { alpha: false });
                if (!sink) throw new Error("Cannot attach WebGL2 child display");
                output = sink;
            }
            this.canvas = target;
            this.configure();
        },
        configure() {
            if (canvas.width !== this.canvas.width) canvas.width = this.canvas.width;
            if (canvas.height !== this.canvas.height) canvas.height = this.canvas.height;
            if (screen && (screen.width !== canvas.width || screen.height !== canvas.height)) {
                screen.destroy();
                screen = undefined;
            }
        },
        getCurrentTexture() {
            context.configure();
            return (screen ??= new Texture(gl, {
                format: "rgba8unorm",
                usage: 19,
                size: [canvas.width, canvas.height],
            }));
        },
    };

    function read(src: Region) {
        const [x, y, z] = xyz(src.origin);
        gl.bindFramebuffer(gl.FRAMEBUFFER, scratch);
        attach(gl, gl.COLOR_ATTACHMENT0, { texture: src.texture, mipLevel: src.mipLevel ?? 0, layer: z, levels: 1, srgb: false });
        gl.disable(gl.SCISSOR_TEST);
        return [x, y];
    }
    function touched(v: View | Region) {
        if (v.texture === screen) dirty = true;
    }
    function copy(src: Region, dst: Region, size: GPUExtent3D) {
        const [w, h, d] = extent(size);
        const [x, y, z] = xyz(dst.origin);
        const [sx, sy, sz] = xyz(src.origin);
        const t = dst.texture;
        gl.bindTexture(t.target, t.handle);
        for (let layer = 0; layer < d; layer++) {
            read({ ...src, origin: [sx, sy, sz + layer] });
            if (t.target === gl.TEXTURE_3D || t.target === gl.TEXTURE_2D_ARRAY) {
                gl.copyTexSubImage3D(t.target, dst.mipLevel ?? 0, x, y, z + layer, sx, sy, w, h);
            } else gl.copyTexSubImage2D(t.face(z + layer), dst.mipLevel ?? 0, x, y, sx, sy, w, h);
        }
        touched(dst);
    }
    function pixels(src: Region, dst: Layout, size: GPUExtent3D) {
        const [x, y] = read(src);
        const [w, h] = extent(size);
        if (!src.texture.format.startsWith("depth") && (src.texture.layout[3] !== 4 || src.texture.layout[2] !== gl.UNSIGNED_BYTE)) {
            const { format, type, texels } = readbackTexels(gl, src.texture, w * h);
            gl.readPixels(x, y, w, h, format, type, texels);
            dst.buffer.takePixels(dst.offset ?? 0, packTexels(gl, src.texture, texels, w, h, dst.bytesPerRow));
            return;
        }
        const pitch = dst.bytesPerRow ?? w * 4;
        const b = new Uint8Array((h - 1) * pitch + w * 4);
        gl.pixelStorei(gl.PACK_ROW_LENGTH, pitch / 4);
        gl.readPixels(x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, b);
        gl.pixelStorei(gl.PACK_ROW_LENGTH, 0);
        if (src.texture.format.startsWith("bgra")) {
            for (let i = 0; i < b.length; i += 4) {
                const r = b[i];
                b[i] = b[i + 2];
                b[i + 2] = r;
            }
        }
        dst.buffer.takePixels(dst.offset ?? 0, b);
    }

    function encoder() {
        const commands: Commands = [];
        return {
            beginRenderPass(desc: Parameters<typeof recordPass>[2]) {
                return recordPass(gl, compile, desc, commands, touched);
            },
            reduceOcclusion(totals: BufferResource, views: View[], fields: ResolvedField[]) {
                commands.push(() => {
                    const words = new Uint32Array(totals.size / 4);
                    totals.bind(gl.COPY_READ_BUFFER);
                    gl.getBufferSubData(gl.COPY_READ_BUFFER, 0, words);
                    for (let t = 0; t < views.length; t++) {
                        const { texture } = views[t]!;
                        read({ texture });
                        const { width, height } = texture;
                        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
                            throw new Error("Incomplete occlusion framebuffer");
                        const red = gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_FORMAT) === gl.RED
                            && gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_TYPE) === gl.FLOAT;
                        const channels = red ? 1 : 4;
                        const selected = fields.filter(f => f.target === t);
                        const stride = width * channels;
                        const rows = Math.min(height, Math.max(1, Math.floor(1048576 / stride)));
                        if (pixelsForCounts.length < rows * stride) pixelsForCounts = new Float32Array(rows * stride);
                        for (let y = 0; y < height; y += rows) {
                            const n = Math.min(rows, height - y);
                            gl.readPixels(0, y, width, n, red ? gl.RED : gl.RGBA, gl.FLOAT, pixelsForCounts);
                            const error = gl.getError();
                            if (error !== gl.NO_ERROR) throw new Error("Occlusion readback failed: " + error);
                            accumulateSamples(words, selected, pixelsForCounts.subarray(0, n * stride), channels);
                        }
                    }
                    totals.write(0, new Uint8Array(words.buffer));
                });
            },
            beginComputePass() {
                throw new Error("WebGL2 cannot execute a compute pass");
            },
            copyTextureToTexture(src: Region, dst: Region, size: GPUExtent3D) {
                commands.push(() => copy(src, dst, size));
            },
            copyTextureToBuffer(src: Region, dst: Layout, size: GPUExtent3D) {
                commands.push(() => pixels(src, dst, size));
            },
            copyBufferToTexture(src: Layout, dst: Region, size: GPUExtent3D) {
                commands.push(() => {
                    const data = new Uint8Array(src.buffer.size);
                    src.buffer.bind(gl.COPY_READ_BUFFER);
                    gl.getBufferSubData(gl.COPY_READ_BUFFER, 0, data);
                    dst.texture.write(dst, data, src, size);
                    touched(dst);
                });
            },
            copyBufferToBuffer(src: BufferResource, a: number, dst: BufferResource, b: number, n: number) {
                commands.push(() => {
                    src.bind(gl.COPY_READ_BUFFER);
                    dst.bind(gl.COPY_WRITE_BUFFER);
                    gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, a, b, n);
                });
            },
            clearBuffer(b: BufferResource, offset = 0, size = b.size - offset) {
                commands.push(() => b.write(offset, new Uint8Array(size)));
            },
            finish() {
                return commands;
            },
        };
    }

    const queue = {
        submit(batches: Commands[]) {
            if (gl.isContextLost()) return;
            try {
                for (const commands of batches) for (const command of commands) command();
            } catch (error) {
                if (gl.isContextLost()) return;
                throw error;
            }
            if (dirty && screen) {
                read({ texture: screen });
                gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
                gl.blitFramebuffer(
                    0,
                    0,
                    screen.width,
                    screen.height,
                    0,
                    canvas.height,
                    canvas.width,
                    0,
                    gl.COLOR_BUFFER_BIT,
                    gl.NEAREST,
                );
                output?.transferFromImageBitmap(canvas.transferToImageBitmap());
                dirty = false;
            }
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        },
        writeBuffer(b: BufferResource, offset: number, data: Binary, start = 0, size?: number) {
            b.write(offset, bytes(data, start, size));
        },
        writeTexture(dst: Region, data: Binary, layout: GPUTexelCopyBufferLayout, size: GPUExtent3D) {
            dst.texture.write(dst, data, layout, size);
            touched(dst);
        },
        copyExternalImageToTexture(
            src: GPUCopyExternalImageSourceInfo,
            dst: Region & { premultipliedAlpha?: boolean },
            size: GPUExtent3D,
        ) {
            const [x, y] = xyz(dst.origin);
            const [sx, sy] = xyz(src.origin);
            const [w, h] = extent(size);
            gl.bindTexture(gl.TEXTURE_2D, dst.texture.handle);
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, !!dst.premultipliedAlpha);
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, !!src.flipY);
            gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, sx);
            gl.pixelStorei(gl.UNPACK_SKIP_ROWS, sy);
            gl.texSubImage2D(
                gl.TEXTURE_2D,
                dst.mipLevel ?? 0,
                x,
                y,
                w,
                h,
                gl.RGBA,
                gl.UNSIGNED_BYTE,
                src.source as TexImageSource,
            );
            gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
            gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
            touched(dst);
        },
        async onSubmittedWorkDone() {
            const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
            if (!sync) throw new Error("WebGL2 fence creation failed");
            gl.flush();
            while (gl.clientWaitSync(sync, 0, 0) === gl.TIMEOUT_EXPIRED)
                await new Promise((resolve) => setTimeout(resolve, 1));
            gl.deleteSync(sync);
        },
    };

    function pipeline(d: GPURenderPipelineDescriptor): Pipeline {
        const fragment = d.fragment && {
            ...d.fragment,
            targets: structuredClone(Array.from(d.fragment.targets)),
        };
        const vertex = {
            ...d.vertex,
            buffers: structuredClone(Array.from(d.vertex.buffers ?? [])),
        };
        const layouts =
            typeof d.layout === "string"
                ? []
                : Array.from((d.layout as unknown as GPUPipelineLayoutDescriptor).bindGroupLayouts);
        return {
            ...d,
            vertex,
            fragment,
            configureColor: colorSetup(gl, fragment?.targets ?? [], indexed),
            primitive: structuredClone(d.primitive),
            depthStencil: structuredClone(d.depthStencil),
            getBindGroupLayout(index: number) {
                return (layouts[index] as unknown as GPUBindGroupLayoutDescriptor) ?? {};
            },
        } as Pipeline;
    }
    const scopes: GPUErrorFilter[] = [];
    const createDevice = () => ({
        lost: new Promise<GPUDeviceLostInfo>((resolve) => (lose = resolve)),
        destroy() {
            destroyed = true;
            loser?.loseContext();
        },
        webglFrameContext: handoff ? context : undefined,
        queue: { ...queue },
        limits: {
            maxTextureDimension2D: gl.getParameter(gl.MAX_TEXTURE_SIZE),
            maxTextureDimension3D: gl.getParameter(gl.MAX_3D_TEXTURE_SIZE),
            minUniformBufferOffsetAlignment: gl.getParameter(gl.UNIFORM_BUFFER_OFFSET_ALIGNMENT),
            maxUniformBufferBindingSize: gl.getParameter(gl.MAX_UNIFORM_BLOCK_SIZE),
            maxStorageBuffersPerShaderStage: 0,
            maxStorageBufferBindingSize: 0,
            maxBufferSize: MAX_BUFFER_SIZE,
            maxVertexBufferArrayStride: 255,
            maxColorAttachments: attachments,
        },
        features: new Set(counters ? ["float32-blendable"] : []),
        createTexture: (d: GPUTextureDescriptor) => new Texture(gl, d),
        createSampler: (d: GPUSamplerDescriptor) => sampler(gl, d),
        createBuffer: (d: GPUBufferDescriptor) => new BufferResource(gl, d),
        createBindGroupLayout: (d: GPUBindGroupLayoutDescriptor) => ({
            entries: structuredClone(Array.from(d.entries)),
        }),
        createPipelineLayout: (d: GPUPipelineLayoutDescriptor) => d,
        createBindGroup: (d: GPUBindGroupDescriptor) => ({
            layout: d.layout,
            entries: Array.from(d.entries, ({ binding, resource }) => ({
                binding,
                resource: "buffer" in resource ? { ...resource } : resource,
            })),
        }),
        createShaderModule: (d: GPUShaderModuleDescriptor) => ({
            ...d,
            getCompilationInfo: async () => ({ messages: [] }),
        }),
        createRenderPipeline: pipeline,
        createRenderPipelineAsync: async (d: GPURenderPipelineDescriptor) => pipeline(d),
        createComputePipeline() {
            throw new Error("WebGL2 cannot execute compute shaders");
        },
        createCommandEncoder: encoder,
        pushErrorScope(filter: GPUErrorFilter) {
            scopes.push(filter);
        },
        async popErrorScope() {
            if (!scopes.pop()) throw new Error("Missing graphics error scope");
            const code = gl.getError();
            return code === gl.NO_ERROR ? null : new Error(`WebGL2 error 0x${code.toString(16)}`);
        },
    });
    const device = createDevice();
    async function renew(): Promise<GPUDevice> {
        if (destroyed) {
            destroyed = false;
            loser?.restoreContext();
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("WebGL2 context was not restored")), RESTORE_TIMEOUT_MS);
        });
        try {
            await Promise.race([restored, timeout]);
        } finally {
            clearTimeout(timer);
        }
        if (gl.isContextLost()) throw new Error("WebGL2 context lost again");
        prepare();
        return createDevice() as unknown as GPUDevice;
    }
    const surface = handoff ? { ...context, canvas: display } : context;
    return { device: device as unknown as GPUDevice, context: surface as unknown as GPUCanvasContext, renew };
}
