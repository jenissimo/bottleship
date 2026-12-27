import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { D3D1xDraw, D3D1xTarget } from "../../src/worker/backends/d3d1x/commands";
import { dxgiTargetFormat, dxgiVertexFormat, dxgiVertexSize } from "../../src/worker/backends/d3d1x/formats";
import type { DxbcProgram, DxbcTranslator } from "../../src/worker/backends/d3d1x/translator";
import { D3D1xWebGpu } from "../../src/worker/backends/d3d1x/webgpu";

const globals = globalThis as Record<string, unknown>;
const inherited = new Map<string, unknown>();
beforeAll(() => {
    for (const [name, value] of Object.entries({
        GPUBufferUsage: { MAP_READ: 1, COPY_DST: 8, VERTEX: 32, UNIFORM: 64 },
        GPUTextureUsage: { COPY_SRC: 1, RENDER_ATTACHMENT: 16 },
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

class BufferStub {
    readonly data: Uint8Array;
    destroyed = false;
    constructor(readonly size: number) { this.data = new Uint8Array(size); }
    destroy() { this.destroyed = true; }
    async mapAsync() {}
    getMappedRange() { return this.data.buffer; }
    unmap() { this.data.fill(0); }
}

function recorder() {
    const pipelines: GPURenderPipelineDescriptor[] = [];
    const passes: GPURenderPassDescriptor[] = [];
    const buffers: BufferStub[] = [];
    const commands: number[][] = [];
    const groups: number[] = [];
    let translations = 0;
    let submissions = 0;
    const device = {
        limits: { maxTextureDimension2D: 8192, maxVertexBufferArrayStride: 2048, maxVertexAttributes: 16, maxBufferSize: 65536 },
        createShaderModule: (d: GPUShaderModuleDescriptor) => d,
        createRenderPipeline(d: GPURenderPipelineDescriptor) {
            pipelines.push(d);
            return { getBindGroupLayout: (group: number) => group };
        },
        createBindGroup: (d: GPUBindGroupDescriptor) => d,
        createTexture: ({ size, format }: { size: GPUExtent3DDict; format: string }) =>
            ({ ...size, format, createView: () => ({}), destroy() {} }),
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
                    return {
                        setPipeline() {}, setViewport() {}, end() {},
                        setBindGroup(group: number) { groups.push(group); },
                        setVertexBuffer(_slot: number, vb: BufferStub, offset: number) { binding = [vb, offset]; },
                        draw(count: number, instances: number, first: number) {
                            const [vb, offset] = binding;
                            // A GPU consumes bytes at submission, after every preceding queue write.
                            pending.push(() => commands.push([count, instances, first, offset, vb.data[offset]]));
                        },
                    };
                },
                copyTextureToBuffer(_: unknown, dst: { buffer: BufferStub; bytesPerRow: number }) {
                    pending.push(() => {
                        dst.buffer.data.fill(0xcd);
                        dst.buffer.data.set([3, 2, 1, 4], 0);
                        dst.buffer.data.set([7, 6, 5, 8], dst.bytesPerRow);
                    });
                },
                finish: () => () => pending.forEach(consume => consume()),
            };
        },
        queue: {
            writeBuffer(dst: BufferStub, at: number, src: ArrayBuffer, offset: number, size: number) {
                dst.data.set(new Uint8Array(src, offset, size), at);
            },
            submit(batch: (() => void)[]) { submissions++; batch.forEach(run => run()); },
        },
    };
    const translator = {
        translate(vs: Uint8Array): DxbcProgram {
            translations++;
            return {
                vertex: { wgsl: "vs", entryPoint: "vsEntry", bindings: [], usesDriver: vs[0] === 9, varyings: 1, targets: [] },
                pixel: { wgsl: "ps", entryPoint: "psEntry", bindings: [], usesDriver: false, varyings: 1,
                    targets: [{ location: 0, componentType: "float" }] },
                inputs: [
                    { semanticName: "Position", semanticIndex: 0, shaderLocation: 4, componentType: "float" },
                    { semanticName: "COLOR", semanticIndex: 2, shaderLocation: 1, componentType: "float" },
                ],
            };
        },
    };
    const sink = new D3D1xWebGpu(device as unknown as GPUDevice, translator as unknown as DxbcTranslator);
    return { sink, pipelines, buffers, commands, passes, groups, counts: () => ({ translations, submissions }) };
}

describe("D3D10/11 WebGPU command encoding", () => {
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
        expect(r.sink.stats).toEqual({ draws: 3, vertices: 9, submittedDraws: 3, presents: 3, pipelines: 1 });
        expect(r.pipelines[0].primitive).toEqual({ topology: "triangle-list", frontFace: "cw", cullMode: "back" });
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

    test("returns tight RGBA with alpha intact across a 256-byte row boundary", async () => {
        const r = recorder();
        r.sink.clear({ ...target, width: 1, height: 2, format: 87 }, clear);
        expect(await r.sink.readback()).toEqual(Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8));
        expect(r.buffers[0].size).toBe(512);
        expect(r.buffers[0].destroyed).toBe(true);
        expect(r.sink.stats.presents).toBe(0);
        r.sink.dispose();
    });

    test("shares DXGI format acceptance and sizes between the COM and WebGPU paths", () => {
        expect(dxgiTargetFormat(28)).toBe("rgba8unorm");
        expect(dxgiTargetFormat(91)).toBe("bgra8unorm-srgb");
        expect(dxgiTargetFormat(2)).toBeUndefined();
        expect(dxgiVertexFormat(29)).toBeUndefined();
        expect([2, 6, 10, 24, 28, 49, 0].map(dxgiVertexSize)).toEqual([16, 12, 8, 4, 4, 2, 0]);
    });
});
