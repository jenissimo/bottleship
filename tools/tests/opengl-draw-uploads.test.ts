import { expect, spyOn, test } from "bun:test";
import { OpenGLBackendExecutor } from "../../src/worker/backends/webgpu/opengl/opengl-backend-executor";
import { System } from "../../src/worker/core/system";
import { openGLRig } from "./helpers/opengl-rig";

const G = globalThis as Record<string, unknown>;
G.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 };
G.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };
G.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
G.GPUColorWrite ??= { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 };

/** Answers every call with another one of its kind. */
function anything(own: object = {}): any {
    return new Proxy(own, { get: (target: any, name) => name in target ? target[name] : name === "then" || typeof name === "symbol" ? undefined : () => anything() });
}

type Bytes = { bytes: Uint8Array };
const STRIDE = 64, BLOCK = 256;

/** A GPU whose buffers hold bytes. A draw reads its vertices and uniforms at the submit. */
function gpu() {
    const draws: { positions: number[][]; uniforms: number[] }[] = [], open: (() => void)[] = [];
    let writes = 0;
    const pass = () => {
        let vertices: Bytes, at = 0, uniforms: Bytes, block = 0;
        return anything({
            setVertexBuffer(_slot: number, buffer: Bytes, offset = 0) { vertices = buffer; at = offset; },
            setBindGroup(_slot: number, { entries }: { entries: { resource: { buffer?: Bytes } }[] }, [offset]: number[]) {
                uniforms = entries.find(({ resource }) => resource.buffer)!.resource.buffer!; block = offset;
            },
            draw(count: number, _instances: number, firstVertex = 0) {
                const [from, start, values, place] = [vertices.bytes, at + firstVertex * STRIDE, uniforms.bytes, block];
                open.push(() => draws.push({
                    positions: Array.from({ length: count }, (_, i) => [...new Float32Array(from.buffer, start + i * STRIDE, 3)]),
                    uniforms: [...new Float32Array(values.buffer, place, BLOCK / 4)],
                }));
            },
        });
    };
    const device = anything({
        limits: { minUniformBufferOffsetAlignment: 256, maxTextureDimension2D: 8192 },
        createBuffer: ({ size }: { size: number }) => anything({ size, bytes: new Uint8Array(size) }),
        createBindGroup: ({ entries }: { entries: unknown }) => ({ entries }),
        createCommandEncoder: () => anything({ beginRenderPass: pass }),
    });
    const queue = anything({
        writeBuffer({ bytes }: Bytes, at: number, data: ArrayBuffer, from: number, size: number) { writes++; bytes.set(new Uint8Array(data, from, size), at); },
        submit() { for (const draw of open.splice(0)) draw(); },
    });
    const context = anything({ canvas: { width: 640, height: 480 } });
    const backend = anything({ kind: "webgpu", getDevice: () => device, getQueue: () => queue, getContext: () => context, getFormat: () => "bgra8unorm", getCanvasSize: () => ({ width: 640, height: 480 }) });
    return { backend, draws, writes: () => writes };
}

test("the draws of a frame go to the GPU in two writes, and each finds its own vertices and uniforms", () => {
    const system = spyOn(System, "getInstance").mockReturnValue({ services: { render: {} } } as never);
    try {
        const { backend, draws, writes } = gpu(), executor = new OpenGLBackendExecutor(backend);
        executor.setDrawableSize(640, 480);
        const r = openGLRig(), ctx = r.context(), bits = (value: number): number => new Uint32Array(Float32Array.of(value).buffer)[0];
        r.call("glEnable", 0x0BC0);
        // The second frame is larger than the buffers of the first, and the third is smaller.
        for (const primitives of [5, 600, 3]) {
            ctx.commands.reset(); ctx.vertArena.reset(); draws.length = 0;
            for (let n = 0; n < primitives; n++) {
                r.call("glAlphaFunc", 0x204, bits((n + 1) / 1024));
                r.call("glBegin", 4);
                for (let v = 0; v < 3; v++) r.call("glVertex3f", bits(n), bits(v), bits(primitives));
                r.call("glEnd");
            }
            const before = writes();
            executor.executeFrame({ commands: ctx.commands, vertArena: ctx.vertArena.data, usedVertices: ctx.vertArena.used, textures: new Map() }, undefined, false);
            expect(writes() - before).toBe(2);
            expect(draws.map(({ positions }) => positions)).toEqual(Array.from({ length: primitives }, (_, n) => [0, 1, 2].map(v => [n, v, primitives])));
            expect(draws.every(({ uniforms }, n) => uniforms.includes((n + 1) / 1024))).toBe(true);
        }
    } finally { system.mockRestore(); }
});
