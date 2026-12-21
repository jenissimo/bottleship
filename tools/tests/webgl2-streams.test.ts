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
    expect(calls.vertexAttribDivisor).toEqual([[0, 0], [1, 1], [0, 0], [1, 1]]);
    for (const command of commands) command();
    expect(calls.vertexAttribPointer.length).toBe(10);
});
