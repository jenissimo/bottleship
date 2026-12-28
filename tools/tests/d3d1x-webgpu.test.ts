import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { D3D1xDraw, D3D1xIndex, D3D1xTarget } from "../../src/worker/backends/d3d1x/commands";
import {
    dxgiTargetFormat, dxgiVertexFormat, dxgiVertexSize, indexedVertexCount,
} from "../../src/worker/backends/d3d1x/formats";
import type { DxbcProgram, DxbcTranslator } from "../../src/worker/backends/d3d1x/translator";
import { D3D1xWebGpu } from "../../src/worker/backends/d3d1x/webgpu";

const globals = globalThis as Record<string, unknown>;
const inherited = new Map<string, unknown>();
beforeAll(() => {
    for (const [name, value] of Object.entries({
        GPUBufferUsage: { MAP_READ: 1, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64 },
        GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16 },
        GPUMapMode: { READ: 1 },
    })) {
        inherited.set(name, globals[name]);
        globals[name] = value;
    }
});
afterAll(() => {
    for (const [name, value] of inherited) {
        if (value === undefined) delete globals[name];
        else globals[name] = value;
    }
});

const target: D3D1xTarget = { api: 110, format: 28, width: 64, height: 64 };
const clear = [0.125, 0.25, 0.5, 1] as const;

function command(marker: number): D3D1xDraw {
    return {
        vertexShader: Uint8Array.of(1, 2), pixelShader: Uint8Array.of(3, 4),
        // The element order is deliberately independent of the signature's register order.
        elements: [
            { semanticName: "color", semanticIndex: 2, format: 28, offset: 12 },
            { semanticName: "POSITION", semanticIndex: 0, format: 6, offset: 0 },
        ],
        stride: 16, offset: 4, firstVertex: 1, vertexCount: 3, topology: 4,
        vertices: new Uint8Array(68).fill(marker), viewport: [0, 0, 64, 64, 0, 1],
    };
}

function indices(format = 57): D3D1xIndex {
    const words = format === 57 ? Uint16Array.of(99, 88, 1, 2, 3) : Uint32Array.of(99, 88, 0, 1, 2);
    return { bytes: new Uint8Array(words.buffer), format, offset: words.BYTES_PER_ELEMENT,
        firstIndex: 1, indexCount: 3, baseVertex: format === 57 ? -1 : 1 };
}

function textured(): D3D1xDraw {
    const bytes = new Uint8Array(24).subarray(4);
    bytes[0] = 11;
    bytes[12] = 22;
    return {
        ...command(1), firstVertex: 0, vertexCount: 0, index: indices(),
        vsConstants: [, , new Uint8Array(16).fill(10)],
        psConstants: [, , , new Uint8Array(32).fill(20)],
        psTextures: [, , , , { width: 2, height: 2, format: 28, rowPitch: 12, bytes }],
        psSamplers: [, , , , , { filter: 0x11, addressU: 1, addressV: 2, addressW: 3, minLOD: -3, maxLOD: 8 }],
    };
}

class BufferStub {
    readonly data: Uint8Array;
    destroyed = false;
    constructor(readonly size: number) { this.data = new Uint8Array(size); }
    destroy() { this.destroyed = true; }
    async mapAsync() {}
    getMappedRange() { return this.data.buffer; }
    unmap() { this.data.fill(0); }
}

interface DeviceEvents {
    lost?: Promise<{ message: string; reason: string }>;
    pushErrorScope?(filter: string): void;
    popErrorScope?(): Promise<{ message: string } | null>;
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(ok => { resolve = ok; });
    return { promise, resolve };
}

function recorder(withResources = false, monitor: DeviceEvents = {}) {
    const pipelines: GPURenderPipelineDescriptor[] = [];
    const passes: GPURenderPassDescriptor[] = [];
    const buffers: BufferStub[] = [];
    const commands: number[][] = [];
    const indexed: (number | string)[][] = [];
    const groups: number[] = [];
    const bindings: GPUBindGroupEntry[][] = [];
    const samplers: GPUSamplerDescriptor[] = [];
    const textureWrites: number[][] = [];
    const reads: GPUTexture[] = [];
    const copies: [GPUTexture, GPUTexture][] = [];
    const events: string[] = [];
    let translations = 0;
    let submissions = 0;
    const device = {
        ...monitor,
        limits: { maxTextureDimension2D: 8192, maxVertexBufferArrayStride: 2048, maxVertexAttributes: 16,
            maxBufferSize: 65536, maxUniformBufferBindingSize: 65536 },
        createShaderModule: (d: GPUShaderModuleDescriptor) => d,
        createRenderPipeline(d: GPURenderPipelineDescriptor) {
            pipelines.push(d);
            return { getBindGroupLayout: (group: number) => group };
        },
        createBindGroup(d: GPUBindGroupDescriptor) {
            bindings.push([...d.entries]);
            return d;
        },
        createSampler(d: GPUSamplerDescriptor) {
            samplers.push(d);
            return d;
        },
        createTexture: ({ size, format }: { size: GPUExtent3DDict; format: string }) =>
            ({ ...size, format, createView: () => ({}), destroy() { events.push("destroy " + format); } }),
        createBuffer: ({ size }: { size: number }) => {
            const buffer = new BufferStub(size);
            buffers.push(buffer);
            return buffer;
        },
        createCommandEncoder() {
            const pending: (() => void)[] = [];
            return {
                beginRenderPass(d: GPURenderPassDescriptor) {
                    passes.push(d);
                    let binding: [BufferStub, number];
                    let index: [BufferStub, GPUIndexFormat, number];
                    return {
                        setPipeline() {}, setViewport() {}, end() {},
                        setBindGroup(group: number) { groups.push(group); },
                        setVertexBuffer(_slot: number, vb: BufferStub, offset: number) { binding = [vb, offset]; },
                        setIndexBuffer(ib: BufferStub, format: GPUIndexFormat, offset: number) { index = [ib, format, offset]; },
                        drawIndexed(count: number, instances: number, first: number, base: number) {
                            const [ib, format, offset] = index;
                            const [, streamOffset] = binding;
                            pending.push(() => {
                                const data = format === "uint16"
                                    ? new Uint16Array(ib.data.buffer, offset) : new Uint32Array(ib.data.buffer, offset);
                                indexed.push([format, offset, count, instances, first, base, streamOffset,
                                    data[first], data[first + count - 1]]);
                            });
                        },
                        draw(count: number, instances: number, first: number) {
                            const [vb, offset] = binding;
                            // A GPU consumes bytes at submission, after every preceding queue write.
                            pending.push(() => commands.push([count, instances, first, offset, vb.data[offset]]));
                        },
                    };
                },
                copyTextureToTexture(src: { texture: GPUTexture }, dst: { texture: GPUTexture }) {
                    pending.push(() => copies.push([src.texture, dst.texture]));
                },
                copyTextureToBuffer(src: { texture: GPUTexture }, dst: { buffer: BufferStub; bytesPerRow: number }) {
                    pending.push(() => {
                        reads.push(src.texture);
                        dst.buffer.data.fill(0xcd);
                        dst.buffer.data.set([3, 2, 1, 4], 0);
                        dst.buffer.data.set([7, 6, 5, 8], dst.bytesPerRow);
                    });
                },
                finish: () => () => pending.forEach(consume => consume()),
            };
        },
        queue: {
            writeTexture(_: unknown, src: ArrayBuffer, layout: { offset: number; bytesPerRow: number }) {
                const row = new Uint8Array(src, layout.offset);
                textureWrites.push([row[0], row[layout.bytesPerRow]]);
            },
            writeBuffer(dst: BufferStub, at: number, src: ArrayBuffer, offset: number, size: number) {
                dst.data.set(new Uint8Array(src, offset, size), at);
            },
            submit(batch: (() => void)[]) { submissions++; events.push("submit"); batch.forEach(run => run()); },
        },
    };
    const translator = {
        translate(vs: Uint8Array): DxbcProgram {
            translations++;
            return {
                vertex: { wgsl: "vs", entryPoint: "vsEntry", usesDriver: vs[0] === 9, varyings: 1, targets: [],
                    bindings: withResources ? [{ group: 0, binding: 2, slot: 2, kind: "constant-buffer", size: 16 }] : [] },
                pixel: { wgsl: "ps", entryPoint: "psEntry", usesDriver: false, varyings: 1,
                    bindings: withResources ? [
                        { group: 1, binding: 3, slot: 3, kind: "constant-buffer", size: 32 },
                        { group: 1, binding: 20, slot: 4, kind: "texture", dimension: "2d", sampleType: "float", multisampled: false },
                        { group: 1, binding: 149, slot: 5, kind: "sampler", comparison: false },
                    ] : [],
                    targets: [{ location: 0, componentType: "float" }] },
                inputs: [
                    { semanticName: "Position", semanticIndex: 0, shaderLocation: 4, componentType: "float" },
                    { semanticName: "COLOR", semanticIndex: 2, shaderLocation: 1, componentType: "float" },
                ],
            };
        },
    };
    const sink = new D3D1xWebGpu(device as unknown as GPUDevice, translator as unknown as DxbcTranslator);
    return { sink, pipelines, buffers, commands, indexed, passes, groups, bindings, samplers, textureWrites, events, reads, copies,
        counts: () => ({ translations, submissions }) };
}

describe("D3D10/11 WebGPU command encoding", () => {
    test("device loss aborts an unfinished pass, releases textures and reports removal once", async () => {
        const lost = deferred<{ message: string; reason: string }>();
        const r = recorder(true, { lost: lost.promise });
        const failures: string[] = [];
        r.sink.onFailure = e => failures.push(e.message);
        r.sink.draw(target, { ...textured(), depth: { width: 64, height: 64, format: 40 } });
        lost.resolve({ reason: "unknown", message: "adapter reset" });
        await lost.promise;
        expect(failures).toHaveLength(1);
        expect(failures[0]).toContain("adapter reset");
        expect(r.sink.currentTexture).toBeUndefined();
        expect(r.buffers.every(b => b.destroyed)).toBe(true);
        expect(r.sink.stats).toMatchObject({ draws: 1, submittedDraws: 0, presents: 0 });
        expect(r.sink.present(target, 0, 1)).toBe(0x887a0005);
        expect(r.sink.resizeBuffers(target, { ...target })).toBe(0x887a0005);
        expect(() => r.sink.clear(target, clear)).toThrow(/adapter reset/);
        await expect(r.sink.readback()).rejects.toThrow(/adapter reset/);
        r.sink.dispose();
        expect(r.events.sort()).toEqual(["destroy depth32float", "destroy rgba8unorm", "destroy rgba8unorm"]);
    });

    test("balances a synchronous nested scope and rejects an exit fence on delayed GPU validation", async () => {
        const validation = deferred<{ message: string } | null>();
        const scope: string[] = [];
        const r = recorder(false, {
            pushErrorScope(filter) { scope.push(filter); },
            popErrorScope() { scope.push("pop"); return validation.promise; },
        });
        const failures: string[] = [];
        r.sink.onFailure = e => failures.push(e.message);
        const value = r.sink.withValidation(() => {
            r.sink.draw(target, command(10));
            return r.sink.withValidation(() => r.sink.present(target, 0, 0));
        });
        expect(value).toBe(0);
        expect(scope).toEqual(["validation", "pop"]);
        const completion = r.sink.whenValidated();
        validation.resolve({ message: "incompatible vertex layout" });
        await expect(completion).rejects.toThrow(/incompatible vertex layout/);
        expect(failures).toHaveLength(1);
        expect(r.sink.present(target, 0, 0)).toBe(0x887a0005);
        expect(r.sink.currentTexture).toBeUndefined();
        expect(r.sink.stats).toMatchObject({ submittedDraws: 1, presents: 1 });
    });

    test("rejects a mapped readback when the copy fails validation and cleans the staging buffer", async () => {
        const r = recorder(false, {
            pushErrorScope() {},
            popErrorScope: () => Promise.reject(new Error("device validation unavailable")),
        });
        r.sink.clear(target, clear);
        await expect(r.sink.readback()).rejects.toThrow(/device validation unavailable/);
        expect(r.buffers).toHaveLength(1);
        expect(r.buffers[0].destroyed).toBe(true);
        expect(r.sink.currentTexture).toBeUndefined();
    });

    test("guest exceptions close scopes and a disposed title ignores late errors", async () => {
        const lost = deferred<{ message: string; reason: string }>();
        const validation = deferred<{ message: string } | null>();
        let balance = 0, failures = 0;
        const r = recorder(false, {
            lost: lost.promise,
            pushErrorScope() { ++balance; },
            popErrorScope() { --balance; return validation.promise; },
        });
        r.sink.onFailure = () => { ++failures; };
        expect(() => r.sink.withValidation(() => { throw new Error("guest fault"); })).toThrow(/guest fault/);
        expect(balance).toBe(0);
        r.sink.dispose();
        lost.resolve({ reason: "destroyed", message: "old device" });
        validation.resolve({ message: "late result" });
        await Promise.all([lost.promise, validation.promise]);
        expect(failures).toBe(0);
    });

    test("reflects input locations and reuses a pipeline across fresh COM resources", () => {
        const r = recorder();
        for (let frame = 1; frame <= 3; ++frame) {
            r.sink.clear(target, clear);
            r.sink.draw(target, command(frame));
            expect(r.sink.present(target, 0, 0)).toBe(0);
        }
        expect(r.counts()).toEqual({ translations: 1, submissions: 3 });
        expect(r.buffers.length).toBe(1);
        expect(r.commands).toEqual([[3, 1, 1, 4, 1], [3, 1, 1, 4, 2], [3, 1, 1, 4, 3]]);
        expect(r.sink.stats).toEqual({
            draws: 3, vertices: 9, submittedDraws: 3, presents: 3, pipelines: 1, indexedDraws: 0, indices: 0,
        });
        expect(r.pipelines[0].primitive).toMatchObject({ topology: "triangle-list", frontFace: "cw", cullMode: "back" });
        expect(r.pipelines[0].vertex.buffers).toEqual([{ arrayStride: 16, attributes: [
            { shaderLocation: 4, format: "float32x3", offset: 0 },
            { shaderLocation: 1, format: "unorm8x4", offset: 12 },
        ] }]);
        expect(r.passes[0].colorAttachments).toMatchObject([{
            loadOp: "clear", clearValue: { r: 0.125, g: 0.25, b: 0.5, a: 1 },
        }]);
        r.sink.dispose();
        expect(r.buffers.every(b => b.destroyed)).toBe(true);
        expect(() => r.sink.draw(target, command(0))).toThrow(/disposed/);
    });

    test("separates queued writes, rebinds after a clear and counts only real presents", () => {
        const r = recorder();
        r.sink.draw(target, command(7));
        r.sink.clear(target, clear);
        r.sink.draw(target, command(8));
        expect(r.sink.present(target, 0, 1)).toBe(0);
        expect(r.sink.present(target, 5, 0)).toBe(0x887a0001);
        expect(r.commands).toEqual([]);
        expect(r.sink.stats).toMatchObject({ draws: 2, submittedDraws: 0, presents: 0 });
        r.sink.present(target, 0, 0);
        expect(r.commands).toEqual([[3, 1, 1, 4, 7], [3, 1, 1, 4, 8]]);
        expect(r.sink.stats).toMatchObject({ submittedDraws: 2, presents: 1 });
        expect(r.passes.length).toBe(2);
        r.sink.dispose();
    });

    test("rolls over upload slots without losing or duplicating any draw", () => {
        const r = recorder();
        for (let i = 0; i < 37; ++i) r.sink.draw(target, command(i));
        r.sink.present(target, 0, 0);
        expect(r.commands.map(c => c[4])).toEqual(Array.from({ length: 37 }, (_, i) => i));
        expect(r.sink.stats).toMatchObject({ draws: 37, submittedDraws: 37, vertices: 111, presents: 1 });
        expect(r.buffers.filter(b => !b.destroyed).length).toBeLessThan(37);
        r.sink.dispose();
    });

    test("separates pipeline variants, rebasing SV_VertexID together with the input stream", () => {
        const r = recorder();
        r.sink.draw(target, command(1));
        const draw = command(2);
        draw.vertexShader[0] = 9;
        r.sink.draw(target, draw);
        r.sink.draw(target, { ...draw, topology: 5 });
        r.sink.present(target, 0, 0);
        expect(r.groups).toEqual([2, 2]);
        expect(r.sink.stats.pipelines).toBe(3);
        expect(r.commands).toEqual([[3, 1, 1, 4, 1], [3, 1, 0, 20, 2], [3, 1, 0, 20, 2]]);
        r.sink.dispose();
    });

    test("rejects unsupported layouts and truncated buffers before encoding", () => {
        const { sink } = recorder();
        const draw = command(1);
        expect(() => sink.draw(target, { ...draw, elements: draw.elements.slice(1) })).toThrow(/COLOR2/);
        expect(() => sink.draw(target, { ...draw, vertices: draw.vertices.subarray(1) })).toThrow(/buffer range/);
        expect(() => sink.draw(target, { ...draw, offset: 2 })).toThrow(/assembler range/);
        expect(() => sink.draw(target, { ...draw, topology: 6 })).toThrow(/topology/);
        expect(() => sink.draw(target, { ...draw, viewport: [0, 0, 64, 65, 0, 1] })).toThrow(/Viewport/);
        expect(sink.stats.draws).toBe(0);
        sink.dispose();
    });

    test("host capture sees the last Present across a partial flush while guest copies see the back buffer", async () => {
        const { sink, reads, copies, commands, events } = recorder();
        sink.clear(target, clear);
        sink.draw(target, command(1));
        sink.present(target, 0, 0);
        const first = sink.currentTexture!;
        sink.clear(target, [1, 0, 0, 1]);
        sink.flush();
        sink.draw(target, command(2));
        sink.present(target, 0, 1); // DXGI_PRESENT_TEST
        await sink.readback();
        expect(reads[0]).toBe(first);
        expect(sink.stats).toMatchObject({ presents: 1, draws: 2, submittedDraws: 1 });
        await sink.copyBackBuffer(target);
        expect(reads[1]).not.toBe(first);
        expect(copies).toHaveLength(0);
        sink.present(target, 0, 0);
        expect(sink.currentTexture).toBe(reads[1]);
        sink.draw(target, command(3));
        sink.present(target, 0, 0);
        expect(copies).toHaveLength(1);
        expect(copies[0][0]).toBe(reads[1]);
        expect(copies[0][1]).toBe(first);
        expect(sink.currentTexture).toBe(first);
        expect(commands.map(c => c[4])).toEqual([1, 2, 3]);
        expect(sink.stats).toMatchObject({ presents: 3, draws: 3, submittedDraws: 3 });
        sink.dispose();
        expect(events.filter(e => e.startsWith("destroy"))).toEqual(["destroy rgba8unorm", "destroy rgba8unorm"]);
    });

    test("returns tight RGBA with alpha intact across a 256-byte row boundary", async () => {
        const r = recorder();
        r.sink.clear({ ...target, width: 1, height: 2, format: 87 }, clear);
        expect(await r.sink.readback()).toEqual(Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8));
        expect(r.buffers[0].size).toBe(512);
        expect(r.buffers[0].destroyed).toBe(true);
        expect(r.sink.stats.presents).toBe(0);
        r.sink.dispose();
    });

    test("ResizeBuffers discards a pending clear, including an equal-sized replacement, without presenting", () => {
        const r = recorder();
        r.sink.clear(target, clear);
        const first = r.sink.currentTexture;
        expect(r.sink.resizeBuffers(target, { ...target, width: 0 })).toBe(0x887a0001);
        expect(r.sink.currentTexture).toBe(first);
        expect(r.events).toEqual([]);
        const replacement = { ...target };
        expect(r.sink.resizeBuffers(target, replacement)).toBe(0);
        const second = r.sink.currentTexture;
        expect(second).not.toBe(first);
        expect(r.events).toEqual(["submit", "destroy rgba8unorm"]);
        expect(r.sink.stats.presents).toBe(0);
        expect(r.sink.resizeBuffers(target, replacement)).toBe(0x887a0001);
        const next = { ...target, width: 128, height: 96, format: 87 };
        expect(r.sink.resizeBuffers(replacement, next)).toBe(0);
        expect(r.sink.currentTexture).toMatchObject({ width: 128, height: 96, format: "bgra8unorm" });
        r.sink.draw(next, command(5));
        r.sink.present(next, 0, 0);
        expect(r.sink.stats).toMatchObject({ presents: 1, draws: 1, submittedDraws: 1 });
        r.sink.dispose();
    });

    test("shares DXGI format acceptance and sizes between the COM and WebGPU paths", () => {
        expect(dxgiTargetFormat(28)).toBe("rgba8unorm");
        expect(dxgiTargetFormat(91)).toBe("bgra8unorm-srgb");
        expect(dxgiTargetFormat(2)).toBeUndefined();
        expect(dxgiVertexFormat(29)).toBeUndefined();
        expect([2, 6, 10, 24, 28, 49, 0].map(dxgiVertexSize)).toEqual([16, 12, 8, 4, 4, 2, 0]);
    });

    test("preserves signed base vertex, byte offset and start index for both index widths", () => {
        const r = recorder();
        const draw = { ...command(0), firstVertex: 0, vertexCount: 0 };
        draw.vertexShader[0] = 9;
        r.sink.draw(target, { ...draw, index: indices() });
        r.sink.draw(target, { ...draw, index: indices(42) });
        expect(r.sink.stats).toMatchObject({ indexedDraws: 0, indices: 0, draws: 2, vertices: 6 });
        r.sink.present(target, 0, 0);
        expect(r.indexed).toEqual([
            ["uint16", 2, 3, 1, 1, -1, 4, 1, 3],
            ["uint32", 4, 3, 1, 1, 1, 4, 0, 2],
        ]);
        const bases = r.bindings.map(([entry]) => {
            const { buffer } = entry.resource as unknown as { buffer: BufferStub };
            return new DataView(buffer.data.buffer).getInt32(20, true);
        });
        expect(bases).toEqual([-1, 1]);
        expect(r.sink.stats).toMatchObject({ indexedDraws: 2, indices: 6, submittedDraws: 2, pipelines: 1 });
        r.sink.dispose();
    });

    test("validates index bounds and strip cut values, including a shared buffer with distinct bases", () => {
        const index = indices();
        expect(indexedVertexCount(index, 4)).toBe(3);
        expect(indexedVertexCount({ ...index, baseVertex: 4 }, 4)).toBe(8);
        expect(indexedVertexCount({ ...index, baseVertex: -2 }, 4)).toBe(-1);
        expect(indexedVertexCount({ ...index, offset: 1 }, 4)).toBe(-1);
        expect(indexedVertexCount({ ...index, indexCount: 4 }, 4)).toBe(-1);
        const cuts = { ...index, bytes: new Uint8Array(Uint16Array.of(0, 0, 1, 65535, 3).buffer) };
        expect(indexedVertexCount(cuts, 5)).toBe(3);
        expect(indexedVertexCount(cuts, 4)).toBe(65535);
        const r = recorder();
        expect(() => r.sink.draw(target, { ...command(1), index: cuts })).toThrow(/vertex buffer range/);
        r.sink.draw(target, { ...command(1), index: cuts, topology: 5 });
        r.sink.draw(target, { ...command(1), index: indices(42), topology: 5 });
        expect(r.pipelines.slice(-2).map(p => p.primitive?.stripIndexFormat)).toEqual(["uint16", "uint32"]);
        r.sink.dispose();
    });

    test("binds sparse VS/PS slots and uploads a pitched texture only once until release", () => {
        const r = recorder(true);
        const draw = textured();
        r.sink.draw(target, draw);
        r.sink.draw(target, draw);
        r.sink.draw(target, { ...draw, psConstants: [, , , new Uint8Array(32).fill(30)] });
        expect(r.textureWrites).toEqual([[11, 22]]);
        expect(r.samplers).toEqual([{
            addressModeU: "repeat", addressModeV: "mirror-repeat", addressModeW: "clamp-to-edge",
            minFilter: "linear", magFilter: "nearest", mipmapFilter: "linear", lodMinClamp: 0, lodMaxClamp: 8,
        }]);
        expect(r.groups).toEqual([0, 1, 0, 1, 0, 1]);
        expect(r.bindings.map(entries => entries.map(e => e.binding))).toEqual([[2], [3, 20, 149], [3, 20, 149]]);
        expect(r.bindings.map(([cb]) => (cb.resource as unknown as { buffer: BufferStub }).buffer.data[0]))
            .toEqual([10, 20, 30]);
        const resource = draw.psTextures![4]!;
        r.sink.releaseResource(resource);
        r.sink.releaseResource(resource);
        expect(r.events).toEqual(["submit", "destroy rgba8unorm"]);
        expect(r.sink.stats).toMatchObject({ submittedDraws: 3, indexedDraws: 3, indices: 9 });
        r.sink.dispose();
    });

    test("declines incomplete and malformed material bindings before encoding", () => {
        const r = recorder(true);
        const draw = textured();
        expect(() => r.sink.draw(target, { ...draw, vsConstants: [] })).toThrow(/VS constant buffer b2/);
        expect(() => r.sink.draw(target, { ...draw, psConstants: [] })).toThrow(/PS constant buffer b3/);
        expect(() => r.sink.draw(target, { ...draw, psTextures: [] })).toThrow(/texture t4/);
        const texture = { ...draw.psTextures![4]!, rowPitch: 4 };
        expect(() => r.sink.draw(target, { ...draw, psTextures: [, , , , texture] })).toThrow(/pitch/);
        expect(() => r.sink.draw(target, { ...draw, psSamplers: [] })).toThrow(/sampler s5/);
        expect(r.sink.stats.draws).toBe(0);
        r.sink.dispose();
    });

    test("clears depth and stencil independently and closes a pass when its DSV changes", () => {
        const r = recorder();
        const depth = { width: 64, height: 64, format: 45 };
        const d32 = { ...depth, format: 40 };
        r.sink.clearDepthStencil(depth, 1, 1, 0);
        expect(r.sink.currentTexture).toBeUndefined();
        r.sink.draw(target, { ...command(1), depth });
        r.sink.clearDepthStencil(depth, 2, 0, 37);
        r.sink.draw(target, { ...command(2), depth });
        r.sink.draw(target, { ...command(3), depth: { ...depth } });
        r.sink.draw(target, { ...command(4), depth: d32 });
        r.sink.draw(target, command(5));
        const attachments = r.passes.map(p => p.depthStencilAttachment);
        expect(attachments).toHaveLength(7);
        expect(attachments[0]).toMatchObject({ depthLoadOp: "clear", depthClearValue: 1, stencilLoadOp: "load" });
        expect(attachments[2]).toMatchObject({ depthLoadOp: "load", stencilLoadOp: "clear", stencilClearValue: 37 });
        expect(attachments[3]!.view).toBe(attachments[0]!.view);
        expect(attachments[4]!.view).not.toBe(attachments[3]!.view);
        expect(attachments[5]!.stencilLoadOp).toBeUndefined();
        expect(attachments[6]).toBeUndefined();
        expect(r.pipelines.map(p => p.depthStencil?.format)).toEqual(["depth24plus-stencil8", "depth32float", undefined]);
        expect(r.pipelines[0].depthStencil).toMatchObject({ depthCompare: "less", depthWriteEnabled: true });
        expect(() => r.sink.clearDepthStencil(d32, 2, 1, 0)).toThrow(/depth\/stencil/);
        r.sink.present(target, 0, 0);
        const presented = r.sink.currentTexture;
        expect(presented).toBeDefined();
        r.sink.clear(target, clear);
        expect(r.sink.currentTexture).toBe(presented);
        r.sink.clear({ ...target, width: 128 }, clear);
        expect(r.sink.currentTexture).not.toBe(presented);
        r.sink.dispose();
        expect(r.sink.currentTexture).toBeUndefined();
    });
});
