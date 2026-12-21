import { expect, test } from "bun:test";
import { recordPass, type Pipeline } from "../../src/worker/backends/webgl2/render";
import type { BufferResource } from "../../src/worker/backends/webgl2/resources";

test("reuse only identical streams on the same vertex array and refresh dynamic state", () => {
    const calls: Record<string, unknown[][]> = {};
    const gl = new Proxy({} as WebGL2RenderingContext, {
        get: (_, key: string) => (...args: unknown[]) => (calls[key] ??= []).push(args),
    });
    const pipeline = {
        linked: { program: {}, blocks: [], images: [] },
        configureColor: () => gl.colorMask(true, true, true, true),
        vertex: {
            buffers: [
                { arrayStride: 8, attributes: [{ shaderLocation: 0, format: "float32x2", offset: 0 }] },
                null,
                { arrayStride: 4, stepMode: "instance", attributes: [{ shaderLocation: 1, format: "uint16", offset: 2 }] },
            ],
        },
    } as unknown as Pipeline;
    const desc = { colorAttachments: [{ view: { texture: { width: 10, height: 10, face: () => 0 }, mipLevel: 0 } }] };
    const buffer = { bind: () => {} } as unknown as BufferResource;
    const commands: (() => void)[] = [];
    const pass = recordPass(gl, () => { throw Error(); }, desc as Parameters<typeof recordPass>[2], commands, () => {});
    pass.setPipeline(pipeline);
    pass.setVertexBuffer(0, buffer);
    pass.setVertexBuffer(2, buffer);
    pass.setIndexBuffer(buffer, "uint16");
    pass.draw(3);
    pass.setPipeline(pipeline);
    pass.setVertexBuffer(0, buffer);
    pass.draw(3, 1, 3);
    pass.setStencilReference(1);
    pass.drawIndexed(3, 1, 0, 2, 4);
    pass.setVertexBuffer(0, buffer, 8);
    pass.drawIndexed(3, 1, 0, 2, 4);
    pass.setVertexBuffer(0, Object.create(buffer), 8);
    pass.drawIndexed(3, 1, 0, 2, 4);
    pass.setPipeline({ ...pipeline });
    pass.draw(3);
    pass.end();
    for (const command of commands) command();
    expect(calls.vertexAttribPointer.map((c) => c.at(-1))).toEqual([0, 16, 24, 24, 8]);
    expect(calls.vertexAttribIPointer.map((c) => c.at(-1))).toEqual([2, 18, 2]);
    expect(calls.useProgram.length).toBe(2);
    expect(calls.colorMask.length).toBe(4);
    expect(calls.vertexAttribDivisor).toEqual([[0, 0], [1, 1]]);
    for (const command of commands) command();
    expect(calls.vertexAttribPointer.length).toBe(10);
});

test("bind only changed ranges, texture levels and samplers, snapshotting ordered dynamic offsets", () => {
    const calls: Record<string, unknown[][]> = {};
    const gl = new Proxy({} as WebGL2RenderingContext, {
        get: (_, key: string) => (...args: unknown[]) => (calls[key] ??= []).push(args),
    });
    const pipeline = {
        linked: {
            program: {}, blocks: [{ key: [0, 3], size: 32 }],
            images: [{ key: [0, 4], sampler: [0, 5], location: {} }],
        },
        configureColor() {}, vertex: {},
    } as unknown as Pipeline;
    const texture = { width: 10, height: 10, face: () => 0, mipLevelCount: 3, baseLevel: 0, maxLevel: 2 };
    const desc = { colorAttachments: [{ view: { texture, mipLevel: 0 } }] };
    const commands: (() => void)[] = [];
    const pass = recordPass(gl, () => { throw Error(); }, desc as Parameters<typeof recordPass>[2], commands, () => {});
    const layout = { entries: [3, 1].map(binding => ({ binding, buffer: { hasDynamicOffset: true } })) };
    const buffer = { ensureBuffer: () => 7 };
    function group(mipLevel: number, sampler: object) {
        return { layout, entries: [
            { binding: 3, resource: { buffer, offset: 256 } },
            { binding: 4, resource: { texture, mipLevel, levels: 1 } },
            { binding: 5, resource: sampler },
        ] } as unknown as Parameters<typeof pass.setBindGroup>[1];
    }
    const sampler = {};
    const offsets = new Uint32Array([0, 256, 512, 0]);
    const g = group(0, sampler);
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, g, offsets, 1, 2);
    pass.draw(3);
    pass.draw(3);
    offsets[2] = 768;
    pass.setBindGroup(0, g, offsets, 1, 2);
    pass.draw(3);
    pass.setBindGroup(0, group(1, {}), [256, 768]);
    pass.draw(3);
    pass.setPipeline({ ...pipeline, linked: { ...pipeline.linked!, blocks: [{ index: 0, key: [0, 3], size: 16 }] } });
    pass.draw(3);
    pass.end();
    for (const command of commands) command();
    expect(calls.bindBufferRange.map(c => c.slice(2))).toEqual([[7, 768, 32], [7, 1024, 32], [7, 1024, 16]]);
    expect(calls.bindTexture).toHaveLength(1);
    expect(calls.bindSampler).toHaveLength(2);
    expect(calls.uniform1i).toHaveLength(2);
    expect(calls.texParameteri.map(c => c[2])).toEqual([0, 1, 1]);
    for (const command of commands) command();
    expect(calls.bindTexture).toHaveLength(2);
    expect(calls.bindBufferRange).toHaveLength(6);
    expect(calls.uniform1i).toHaveLength(2);
});

test("offset array draws only for vertex-independent shaders and reuse layouts across switches", () => {
    const calls: Record<string, unknown[][]> = {};
    const gl = new Proxy({} as WebGL2RenderingContext, {
        get: (_, key: string) => (...args: unknown[]) => (calls[key] ??= []).push(args),
    });
    function pipeline(arrayStride: number, readsVertexId = false) {
        return {
            linked: { program: {}, blocks: [], images: [], readsVertexId },
            configureColor() {},
            vertex: { buffers: [{ arrayStride, attributes: [{ shaderLocation: 0, format: "float32", offset: 0 }] }] },
        } as unknown as Pipeline;
    }
    const desc = { colorAttachments: [{ view: { texture: { width: 10, height: 10, face: () => 0 }, mipLevel: 0 } }] };
    const commands: (() => void)[] = [];
    const pass = recordPass(gl, () => { throw Error(); }, desc as Parameters<typeof recordPass>[2], commands, () => {});
    const buffer = { bind: () => {} } as unknown as BufferResource;
    pass.setPipeline(pipeline(8));
    pass.setVertexBuffer(0, buffer, 12);
    pass.draw(3, 1, 2);
    pass.setVertexBuffer(0, buffer, 28);
    pass.draw(3);
    pass.setPipeline(pipeline(12));
    pass.draw(3);
    pass.setPipeline(pipeline(8));
    pass.draw(3);
    pass.setPipeline(pipeline(8, true));
    pass.draw(3);
    pass.setIndexBuffer(buffer, "uint16");
    pass.drawIndexed(3, 1, 1, 2);
    pass.drawIndexed(3, 1, 2, 2);
    pass.end();
    for (const command of commands) command();
    expect(calls.drawArraysInstanced.map(c => c[1])).toEqual([3, 3, 2, 3, 0]);
    expect(calls.drawElementsInstanced.map(c => c[3])).toEqual([2, 4]);
    expect(calls.vertexAttribPointer.map(c => c.at(-1))).toEqual([4, 4, 28, 44]);
    expect(calls.createVertexArray).toHaveLength(2);
    expect(calls.deleteVertexArray).toHaveLength(2);
});

test("join contiguous complete triangle lists only while draw state and source remain unchanged", () => {
    const calls: Record<string, unknown[][]> = {};
    const gl = new Proxy({} as WebGL2RenderingContext, {
        get: (_, key: string) => (...args: unknown[]) => (calls[key] ??= []).push(args),
    });
    const pipeline = {
        linked: { program: {}, blocks: [], images: [], readsVertexId: false },
        configureColor() {},
        vertex: { buffers: [{ arrayStride: 8, attributes: [{ shaderLocation: 0, format: "float32", offset: 0 }] }] },
    } as unknown as Pipeline;
    const desc = { colorAttachments: [{ view: { texture: { width: 10, height: 10, face: () => 0 }, mipLevel: 0 } }] };
    const commands: (() => void)[] = [];
    const pass = recordPass(gl, () => { throw Error(); }, desc as Parameters<typeof recordPass>[2], commands, () => {});
    const b = { bind: () => {} } as unknown as BufferResource;
    pass.setPipeline(pipeline);
    pass.setVertexBuffer(0, b);
    pass.draw(3);
    pass.setVertexBuffer(0, b, 24);
    pass.draw(6);
    pass.setScissorRect(0, 0, 5, 5);
    pass.draw(3, 1, 6);
    pass.draw(3, 1, 10);
    pass.setVertexBuffer(0, Object.create(b), 128);
    pass.draw(3);
    pass.draw(2, 1, 3);
    pass.draw(3, 2, 5);
    pass.draw(3, 1, 8);
    pass.setBindGroup(0, { layout: {}, entries: [] });
    pass.draw(3, 1, 11);
    pass.end();
    for (const command of commands) command();
    expect(calls.drawArraysInstanced.map(c => c.slice(1))).toEqual([
        [0, 9, 1], [9, 3, 1], [13, 3, 1], [16, 3, 1],
        [19, 2, 1], [21, 3, 2], [24, 3, 1], [27, 3, 1],
    ]);
});
