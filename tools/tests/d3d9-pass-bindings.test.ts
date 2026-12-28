/** The executor sends the pass only what a draw changes. A fake pass keeps the bindings the way
 *  WebGPU does, and every draw must find those its commands named. */

import { expect, test } from "bun:test";
import { D3D9BackendExecutor } from "../../src/worker/backends/webgpu/d3d9/d3d9-backend-executor";
import { RenderFrame } from "../../src/worker/backends/webgpu/render-frame";
import { useWebGpuFlags } from "./helpers/scoped-globals";

useWebGpuFlags("GPUTextureUsage", "GPUBufferUsage", "GPUShaderStage", "GPUMapMode");

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type Bound = { pipeline: string; vertices: string[]; indices: string };

const SIZE = { width: 640, height: 480 };
const STRIDE = 16;

function setup() {
    const draws: Bound[] = [];
    const calls = { setPipeline: 0, setVertexBuffer: 0, setIndexBuffer: 0 };
    const beginRenderPass = (): Any => {
        const bound: Bound = { pipeline: "", vertices: [], indices: "" };
        const draw = () => { draws.push({ ...bound, vertices: [...bound.vertices] }); };
        const pass: Any = {
            setPipeline: (p: Any) => { calls.setPipeline++; bound.pipeline = p.name; },
            setVertexBuffer: (slot: number, b: Any, offset: number, size: number) => {
                calls.setVertexBuffer++;
                bound.vertices[slot] = `${b.name}+${offset}:${size}`;
            },
            setIndexBuffer: (b: Any, format: string) => { calls.setIndexBuffer++; bound.indices = `${b.name} ${format}`; },
            draw, drawIndexed: draw,
        };
        return new Proxy(pass, { get: (target, key) => target[key] ?? (() => undefined) });
    };
    const texture = (): Any => ({ ...SIZE, sampleCount: 1, destroy() {}, createView: () => ({ ...SIZE }) });
    const queue = { submit() {}, writeBuffer() {} };
    const device: Any = {
        queue, features: new Set(), limits: { maxTextureDimension2D: 8192 },
        createTexture: texture, createBuffer: (d: Any) => ({ name: d.label ?? "own", size: d.size, usage: d.usage, destroy() {} }),
        createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createShaderModule: () => ({}), createBindGroup: () => ({}),
        pushErrorScope() {}, popErrorScope: async () => null,
        createCommandEncoder: () => ({ beginRenderPass, clearBuffer() {}, copyBufferToBuffer() {}, finish: () => ({}) }),
    };
    const executor: Any = new D3D9BackendExecutor({
        getDevice: () => device, getQueue: () => queue, getFormat: () => "bgra8unorm", getContext: () => ({ canvas: SIZE }),
    } as never);
    executor.setGuestBackbufferSize(SIZE.width, SIZE.height);
    // Two ids for one pipeline: a variant that asks for what another one already is.
    const pipelines = [{ name: "a" }, { name: "b" }];
    executor.pipelines = [pipelines[0], pipelines[1], pipelines[0]];
    executor.pipelineInfo = executor.pipelines.map(() => ({ programmable: true, hasTexture: false, strides: [STRIDE], attrEnds: [STRIDE] }));
    const run = (frame: RenderFrame) => {
        draws.length = 0;
        Object.assign(calls, { setPipeline: 0, setVertexBuffer: 0, setIndexBuffer: 0 });
        executor.execute(frame, {} as never, null, false, undefined, {
            colorViews: [texture().createView()], colorExtent: SIZE, colorFormats: ["bgra8unorm"],
            depthView: texture().createView(), backbuffer: false,
        }, false, null);
        return { draws: [...draws], calls: { ...calls } };
    };
    const buffer = (name: string): Any => ({ name, size: 65536, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.VERTEX });
    return { run, buffer, executor };
}

type Draw = { pipeline: number; vertices: [string, number, number][]; indices?: [string, "uint16" | "uint32"]; count?: number };
const NAMES = ["a", "b", "a"];

/** Records every draw with all its bindings, as the command recorder does. */
function play(s: ReturnType<typeof setup>, list: Draw[]) {
    const buffers = new Map<string, Any>();
    const buffer = (name: string) => buffers.get(name) ?? buffers.set(name, s.buffer(name)).get(name)!;
    const frame = new RenderFrame();
    for (const d of list) {
        frame.pushSetPipeline(d.pipeline);
        d.vertices.forEach(([name, offset, size], slot) => frame.pushSetVertexBuffer(buffer(name), offset, size, slot));
        if (d.indices) {
            frame.pushSetIndexBuffer(buffer(d.indices[0]), d.indices[1]);
            frame.pushDrawIndexed(3, 0, 0);
        } else {
            frame.pushDraw(d.count ?? 3, 0);
        }
    }
    return s.run(frame);
}

function expectBindings(got: Bound[], list: Draw[]): void {
    expect(got.length).toBe(list.length);
    list.forEach((d, i) => {
        expect(got[i]!.pipeline).toBe(NAMES[d.pipeline]!);
        d.vertices.forEach(([name, offset, size], slot) => {
            const short = !d.indices && slot === 0 && (d.count ?? 3) * STRIDE > size;
            if (short) expect(got[i]!.vertices[slot]).toStartWith("d3d9-vertex-pad");
            else expect(got[i]!.vertices[slot]).toBe(`${name}+${offset}:${size}`);
        });
        if (d.indices) expect(got[i]!.indices).toBe(`${d.indices[0]} ${d.indices[1]}`);
    });
}

test("draws of one mesh bind it once, also through a second id of the pipeline", () => {
    const mesh: Draw = { pipeline: 0, vertices: [["v", 0, 4096], ["w", 64, 4096]], indices: ["i", "uint16"] };
    const list: Draw[] = [mesh, { ...mesh }, { ...mesh, pipeline: 2 }];
    const { draws, calls } = play(setup(), list);
    expectBindings(draws, list);
    expect(calls).toEqual({ setPipeline: 1, setVertexBuffer: 2, setIndexBuffer: 1 });
});

test("a new pass binds everything again", () => {
    const s = setup();
    const list: Draw[] = [{ pipeline: 1, vertices: [["v", 0, 4096]], indices: ["i", "uint16"] }];
    play(s, list);
    const { draws, calls } = play(s, list);
    expectBindings(draws, list);
    expect(calls).toEqual({ setPipeline: 1, setVertexBuffer: 1, setIndexBuffer: 1 });
});

test("the draw after a padded one finds the buffer it names", () => {
    const list: Draw[] = [
        { pipeline: 0, vertices: [["v", 0, 64]], count: 3 },
        { pipeline: 0, vertices: [["v", 0, 64]], count: 9 },
        { pipeline: 0, vertices: [["v", 0, 64]], count: 3 },
    ];
    expectBindings(play(setup(), list).draws, list);
});

test("a slot that steps per instance is sized by the instances, also in an indexed draw", () => {
    const s = setup();
    Object.assign(s.executor.pipelineInfo[1], { strides: [STRIDE, STRIDE], attrEnds: [STRIDE, STRIDE], instanceSlots: 0b10 });
    const play = (indexed: boolean, vertices: number, instances: number) => {
        const frame = new RenderFrame();
        frame.pushSetPipeline(1);
        frame.pushSetVertexBuffer(s.buffer("v"), 0, 4 * STRIDE, 0);
        frame.pushSetVertexBuffer(s.buffer("w"), 0, 4 * STRIDE, 1);
        frame.pushSetIndexBuffer(s.buffer("i"), "uint16");
        if (indexed) frame.pushDrawIndexed(vertices, 0, 0, instances);
        else frame.pushDraw(vertices, 0, 0, instances);
        return s.run(frame).draws[0]!.vertices.map(name => name.split("+")[0]);
    };
    expect(play(false, 4, 4)).toEqual(["v", "w"]);
    expect(play(false, 4, 5)).toEqual(["v", "d3d9-vertex-pad"]);
    expect(play(false, 6, 1)).toEqual(["d3d9-vertex-pad", "w"]);
    expect(play(true, 6, 4)).toEqual(["v", "w"]);
    expect(play(true, 6, 5)).toEqual(["v", "d3d9-vertex-pad"]);
});

test("any order of draws finds its own bindings", () => {
    let seed = 12345;
    const pick = (n: number) => { seed = Math.imul(seed, 1103515245) + 12345 >>> 0; return (seed >>> 16) % n; };
    const s = setup();
    for (let frame = 0; frame < 40; frame++) {
        const list: Draw[] = Array.from({ length: 30 }, () => ({
            pipeline: pick(3),
            vertices: Array.from({ length: 1 + pick(2) }, (): [string, number, number] => [`v${pick(2)}`, pick(2) * 64, 64 + pick(2) * 1024]),
            indices: pick(3) === 0 ? undefined : [`i${pick(2)}`, pick(2) === 0 ? "uint16" : "uint32"],
            count: 3 + pick(2) * 6,
        }));
        expectBindings(play(s, list).draws, list);
    }
});