import { expect, test } from "bun:test";
import { openglIcdModule } from "../../src/worker/api/openglicd.api";
import { ProgramRenderer, type BoundTexture } from "../../src/worker/backends/webgpu/opengl/program-renderer";
import { CMD_I32, CI_TYPE, GLDrawCommandType } from "../../src/worker/modules/opengl32/context";
import { DEPTH_LAYOUT } from "../../src/worker/modules/opengl32/texel-layout";
import { createTexture, TextureTarget } from "../../src/worker/modules/opengl32/texture-object";
import { openGLRig } from "./helpers/opengl-rig";
import { preserveMemBinding } from "./helpers/scoped-process-state";
import { useWebGpuFlags } from "./helpers/scoped-globals";

preserveMemBinding();
useWebGpuFlags("GPUBufferUsage", "GPUShaderStage", "GPUTextureUsage");

const ARRAY = 0x8892, STATIC_DRAW = 0x88E4, FLOAT = 0x1406, TRIANGLES = 4, BLEND = 0xBE2;
const SCRATCH = 0x1000;
const bits = (value: number): number => new Uint32Array(Float32Array.of(value).buffer)[0];

interface FakeBuffer { label: string; size: number; destroyed: boolean; destroy(): void }

/** A device that notes what is made, and a pass that notes what is set. */
function makeRenderer() {
    const made = { buffers: [] as FakeBuffer[], pipelines: [] as GPURenderPipelineDescriptor[], groups: 0, modules: 0, layouts: [] as GPUBindGroupLayoutEntry[][], bound: [] as GPUBindGroupEntry[][] };
    const calls: [string, ...unknown[]][] = [];
    const device = {
        createBuffer: ({ label, size }: GPUBufferDescriptor) => { const buffer: FakeBuffer = { label: label!, size, destroyed: false, destroy() { this.destroyed = true; } }; made.buffers.push(buffer); return buffer; },
        createRenderPipeline: (descriptor: GPURenderPipelineDescriptor) => { made.pipelines.push(descriptor); return { number: made.pipelines.length }; },
        createBindGroup: ({ entries }: { entries: GPUBindGroupEntry[] }) => { made.bound.push(entries); return { number: ++made.groups }; }, createShaderModule: () => { made.modules++; return {}; },
        createBindGroupLayout: ({ entries }: { entries: GPUBindGroupLayoutEntry[] }) => { made.layouts.push(entries); return {}; }, createPipelineLayout: () => ({}), createSampler: () => ({}), createTexture: () => ({ createView: () => ({}) }),
        queue: { writeBuffer: () => {}, writeTexture: () => {} },
    } as unknown as GPUDevice;
    const pass = new Proxy({}, { get: (_, name: string) => (...args: unknown[]) => { calls.push([name, ...args.map(arg => arg instanceof Uint32Array ? [...arg] : arg)]); } }) as GPURenderPassEncoder;

    const r = openGLRig(openglIcdModule.functions.map(({ name }) => name));
    const ctx = r.context();
    const renderer = new ProgramRenderer(device);
    const textures = new Map<number, BoundTexture>();
    const put = (data: ArrayBufferView): number => { r.mem.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), SCRATCH); return SCRATCH; };
    const program = (fragment: string): number => {
        const name = r.call("glCreateProgram");
        for (const [type, text] of [[0x8B31, "in vec2 position; void main() { gl_Position = vec4(position, 0.0, 1.0); }"], [0x8B30, fragment]] as const) {
            const shader = r.call("glCreateShader", type);
            r.writeText(`#version 150\n${text}`, SCRATCH + 16);
            r.view.setUint32(SCRATCH, SCRATCH + 16, true);
            r.call("glShaderSource", shader, 1, SCRATCH, 0);
            r.call("glCompileShader", shader);
            r.call("glAttachShader", name, shader);
        }
        r.call("glLinkProgram", name);
        r.call("glUseProgram", name);
        return name;
    };
    program("uniform sampler2D picture; uniform vec4 shade; out vec4 result; void main() { result = texture(picture, vec2(0.5)) * shade; }");
    r.call("glGenBuffers", 1, SCRATCH);
    r.call("glBindBuffer", ARRAY, r.view.getUint32(SCRATCH, true));
    r.call("glBufferData", ARRAY, 24, put(Float32Array.of(0, 0, 1, 0, 0, 1)), STATIC_DRAW);
    r.call("glVertexAttribPointer", 0, 2, FLOAT, 0, 0, 0);
    r.call("glEnableVertexAttribArray", 0);
    const target = { format: "bgra8unorm", depthFormat: "depth24plus-stencil8", scale: 1, guestHeight: 480 } as const;

    /** Sends the batch and returns the calls on the pass, with those of `names` only. */
    const frame = (names?: readonly string[], given: Partial<typeof target> | { scale: number } = {}): typeof calls => {
        calls.length = 0;
        renderer.begin(ctx.frame.packet()!, { ...target, ...given });
        for (let c = 0; c < ctx.commands.count; c++) {
            if (ctx.commands.i32[c * CMD_I32 + CI_TYPE] === GLDrawCommandType.PROGRAM_DRAW) renderer.draw(pass, ctx.commands, c, id => textures.get(id) ?? null);
        }
        return calls.filter(([name]) => !names || names.includes(name));
    };
    const next = (): void => { renderer.end(); ctx.commands.reset(); ctx.frame.next(); };
    const draw = (): void => { r.call("glDrawArrays", TRIANGLES, 0, 3); };
    return { ...r, ctx, renderer, made, textures, put, program, frame, next, draw };
}

const names = (calls: readonly [string, ...unknown[]][]): string[] => calls.map(([name]) => name);

test("the second of two equal draws sets nothing again", () => {
    const g = makeRenderer();
    g.draw(); g.draw();
    expect(names(g.frame())).toEqual(["setVertexBuffer", "setBindGroup", "setBindGroup", "setPipeline", "draw", "draw"]);
    g.next();
    const { pipelines, groups, modules } = { ...g.made, pipelines: g.made.pipelines.length };
    expect([pipelines, groups, modules]).toEqual([1, 2, 2]);
    g.draw(); g.draw();
    g.frame();
    expect([g.made.pipelines.length, g.made.groups, g.made.modules]).toEqual([1, 2, 2]);
});

test("one buffer can hold indices of both sizes", () => {
    const g = makeRenderer();
    g.call("glGenBuffers", 1, SCRATCH);
    g.call("glBindBuffer", 0x8893, g.view.getUint32(SCRATCH, true));
    g.call("glBufferData", 0x8893, 12, g.put(Uint32Array.of(0, 1, 2)), STATIC_DRAW);
    for (const type of [0x1403, 0x1405, 0x1405]) g.call("glDrawElements", TRIANGLES, 3, type, 0);
    expect(g.frame(["setIndexBuffer"]).map(call => call[2])).toEqual(["uint16", "uint32"]);
});

test("new uniforms are another offset, not another bind group", () => {
    const g = makeRenderer();
    const shade = g.call("glGetUniformLocation", g.ctx.objects.program!.name, g.writeText("shade")) | 0;
    for (const value of [1, 2, 3]) { g.call("glUniform4f", shade, bits(value), 0, 0, 0); g.draw(); }
    const offsets = g.frame(["setBindGroup"]).filter(([, group]) => group === 0).map(call => (call[3] as number[])[1]);
    expect(offsets.map(offset => offset - offsets[0])).toEqual([0, 512, 768]);
    expect(g.made.groups).toBe(2);
});

test("the renderer completes the driver blocks for its target", () => {
    const g = makeRenderer();
    g.call("glEnable", 0x0BC0);
    for (const reference of [0.25, 0.25, 0.75]) { g.call("glAlphaFunc", 0x0204, bits(reference)); g.draw(); }
    const { driverBlocks, bytes } = g.ctx.frame.packet()!;
    const offsets = g.frame(["setBindGroup"], { scale: 2 }).filter(([, group]) => group === 0).map(call => (call[3] as number[])[0]);
    expect([driverBlocks.length, offsets]).toEqual([2, [...driverBlocks]]);
    expect(driverBlocks.map(at => [...new Float32Array(bytes.buffer, bytes.byteOffset + at, 6)])).toEqual([[0.5, -0.5, 0, 480, 0.25, 480], [0.5, -0.5, 0, 480, 0.75, 480]]);
});

test("textures have a group for every combination, until one gets another view", () => {
    const g = makeRenderer();
    const picture = (): BoundTexture => ({ view: {} as GPUTextureView, sampler: {} as GPUSampler, compare: null });
    g.textures.set(5, picture()).set(6, picture());
    const use = (id: number): void => { g.call("glBindTexture", 0xDE1, id); g.draw(); };
    use(5); use(6); use(5); use(6);
    expect(g.frame(["setBindGroup"]).filter(([, group]) => group === 1)).toHaveLength(4);
    const before = g.made.groups;
    g.next();
    use(5); use(6);
    g.frame();
    expect(g.made.groups).toBe(before);
    g.next();
    g.textures.set(5, picture());
    g.renderer.texturesChanged();
    use(5);
    g.frame();
    expect(g.made.groups).toBe(before + 1);
});

test("depth values are read through a layout that does not filter, and what does not fit a sampler is left out", () => {
    const g = makeRenderer(), picture = (compare: GPUSampler | null): BoundTexture => ({ view: {} as GPUTextureView, sampler: {} as GPUSampler, compare }), color = picture(null), depth = picture({} as GPUSampler);
    const image = (id: number, layout: typeof DEPTH_LAYOUT | "rgba8unorm"): void => {
        const texture = createTexture(id, TextureTarget.D2);
        texture.images = [{ width: 1, height: 1, internalFormat: 4, layout, samples: 0, data: null, dirty: false, version: 1 }];
        g.ctx.textures.set(id, texture);
    };
    image(5, "rgba8unorm");
    image(6, DEPTH_LAYOUT);
    g.textures.set(5, color).set(6, depth);
    /** Kinds of the layouts and what is bound for each draw. */
    const drawn = (...ids: number[]) => {
        g.made.layouts.length = g.made.bound.length = 0;
        for (const id of ids) { g.call("glBindTexture", 0xDE1, id); g.draw(); }
        g.frame();
        g.next();
        const textureLayouts = g.made.layouts.filter(([first]) => first.texture), resources = g.made.bound.filter(entries => entries.every(({ resource }) => !("buffer" in resource)));
        return [textureLayouts.map(([texture, sampler]) => `${texture.texture!.sampleType} ${sampler.sampler!.type}`), resources.map(entries => entries.map(({ resource }) => resource))];
    };
    expect(drawn(5, 6, 5)).toEqual([["float filtering", "unfilterable-float non-filtering"], [[color.view, color.sampler], [depth.view, depth.sampler]]]);
    g.program("uniform sampler2DShadow picture; out vec4 result; void main() { result = vec4(texture(picture, vec3(0.5))); }");
    const [layouts, [compared, placeholder]] = drawn(6, 5) as [string[], object[][]];
    expect(layouts).toEqual(["depth comparison"]);
    expect([compared[0] === depth.view, compared[1] === depth.compare, placeholder[0] === color.view]).toEqual([true, true, false]);
});

test("a new pass starts from nothing", () => {
    const g = makeRenderer();
    g.draw();
    g.frame();
    g.renderer.newPass();
    const pass: string[] = [];
    g.renderer.draw(new Proxy({}, { get: (_, name: string) => () => { pass.push(name); } }) as GPURenderPassEncoder, g.ctx.commands, 0, () => null);
    expect(pass).toEqual(["setVertexBuffer", "setBindGroup", "setBindGroup", "setPipeline", "draw"]);
});

test("a deleted buffer is destroyed after the batch that still draws from it", () => {
    const g = makeRenderer();
    g.draw();
    g.view.setUint32(SCRATCH, g.ctx.objects.boundBuffers[0]!.name, true);
    g.call("glDeleteBuffers", 1, SCRATCH);
    g.frame();
    const [copy] = g.made.buffers.filter(({ label }) => label === "OpenGL buffer");
    expect([g.renderer.missing, copy.destroyed]).toEqual([0, false]);
    g.next();
    expect(copy.destroyed).toBe(true);
});

test("a renderer without the objects says so and leaves the draws out", () => {
    const g = makeRenderer();
    g.draw();
    g.next();
    g.draw();
    expect(g.frame(["draw"])).toEqual([]);
    expect(g.renderer.missing).toBe(1);
    g.ctx.frame.forget();
    g.next();
    g.draw();
    expect(g.frame(["draw"])).toHaveLength(1);
    expect(g.renderer.missing).toBe(0);
    g.next();
    g.ctx.frame.forget();
    g.draw();
    g.frame();
    // What it had before goes, or every loss would leave a set of buffers behind.
    expect(g.made.buffers.filter(({ label }) => label === "OpenGL buffer").map(({ destroyed }) => destroyed)).toEqual([true, false]);
});

test("a constant blend colour is set where a pipeline reads it, a stencil reference where the test is on", () => {
    const g = makeRenderer();
    g.call("glBlendColor", bits(0.25), bits(0.5), bits(0.75), bits(1));
    g.call("glEnable", BLEND);
    g.call("glBlendFunc", 0x302, 0x303);
    g.call("glStencilFunc", 0x207, 77, 0xFF);
    g.draw();
    g.call("glBlendFunc", 0x8001, 0x8002);
    g.draw();
    g.call("glBlendFunc", 0x8003, 0x8004);
    g.call("glEnable", 0xB90);
    g.draw();
    const calls = g.frame(["setBlendConstant", "setStencilReference", "draw"]);
    expect(names(calls)).toEqual(["draw", "setBlendConstant", "draw", "setStencilReference", "setBlendConstant", "draw"]);
    const color = calls[1][1] as GPUColorDict | number[], alpha = calls[4][1] as GPUColorDict | number[];
    const list = (value: GPUColorDict | number[]): number[] => Array.isArray(value) ? value : [value.r, value.g, value.b, value.a];
    expect([list(color), list(alpha)]).toEqual([[0.25, 0.5, 0.75, 1], [1, 1, 1, 1]]);
    expect(calls[3][1]).toBe(77);
});

test("the slope of a polygon offset follows the resolution, other pipelines do not", () => {
    const g = makeRenderer();
    g.call("glEnable", 0xB71);
    g.draw();
    g.call("glEnable", 0x8037);
    g.call("glPolygonOffset", bits(2), bits(3));
    g.draw();
    g.frame();
    g.next();
    g.draw();
    g.call("glDisable", 0x8037);
    g.draw();
    g.frame(undefined, { scale: 2 });
    expect(g.made.pipelines.map(({ depthStencil }) => depthStencil!.depthBiasSlopeScale)).toEqual([0, 2, 4]);
});

test("a pipeline is made for the images that a frame buffer object has", () => {
    const g = makeRenderer(), RENDERBUFFER = 0x8D41, FRAMEBUFFER = 0x8D40;
    const generate = (kind: string): number => { g.call(`glGen${kind}`, 1, SCRATCH); return g.view.getUint32(SCRATCH, true); };
    const last = (): GPURenderPipelineDescriptor => { g.draw(); g.frame(); g.next(); return g.made.pipelines.at(-1)!; };
    g.call("glEnable", 0x0B44);
    const window = last();
    expect([window.primitive!.frontFace, window.depthStencil!.format, [...window.fragment!.targets].map(target => target!.format)]).toEqual(["ccw", "depth24plus-stencil8", ["bgra8unorm"]]);

    g.call("glBindFramebuffer", FRAMEBUFFER, generate("Framebuffers"));
    g.call("glBindRenderbuffer", RENDERBUFFER, generate("Renderbuffers"));
    g.call("glRenderbufferStorage", RENDERBUFFER, 0x8051, 8, 8);
    g.call("glFramebufferRenderbuffer", FRAMEBUFFER, 0x8CE0, RENDERBUFFER, 1);
    const image = last();
    // Its lowest row comes first, so everything is upside down, and it has no alpha.
    expect([image.primitive!.frontFace, image.depthStencil, image.vertex.constants]).toEqual(["cw", undefined, { ...window.vertex.constants, bsYFlip: -1 }]);
    expect([...image.fragment!.targets].map(target => [target!.format, target!.writeMask])).toEqual([["rgba8unorm", 7]]);

    g.call("glBindRenderbuffer", RENDERBUFFER, generate("Renderbuffers"));
    g.call("glRenderbufferStorage", RENDERBUFFER, 0x81A6, 8, 8);
    g.call("glFramebufferRenderbuffer", FRAMEBUFFER, 0x8D00, RENDERBUFFER, 2);
    g.call("glDrawBuffer", 0);
    const depth = last();
    expect([depth.depthStencil!.format, [...depth.fragment?.targets ?? []]]).toEqual(["depth24plus-stencil8", []]);
    expect(g.call("glGetError")).toBe(0);
});

test("draws that count samples have pipelines of their own, and those without a query keep theirs", () => {
    const g = makeRenderer(), layout = {} as GPUBindGroupLayout, targetsOf = ({ fragment }: GPURenderPipelineDescriptor): (string | undefined)[] => [...fragment!.targets].map(target => target?.format);
    const made = (counters: number, location = 1): (string | undefined)[][] => {
        g.made.pipelines.length = 0;
        g.renderer.countInto(counters, location, counters ? layout : null);
        g.draw();
        g.frame();
        g.next();
        return g.made.pipelines.map(targetsOf);
    };
    expect([made(0), made(2), made(0), made(2), made(1)]).toEqual([[["bgra8unorm"]], [["bgra8unorm", "r32float", "r32float"]], [], [], [["bgra8unorm", "r32float"]]]);
    expect(made(1, 3)).toEqual([["bgra8unorm", undefined, undefined, "r32float"]]);
});

test("a draw adds at most as much to a sample as it has primitives", () => {
    const g = makeRenderer(), LINES = 1, LINE_STRIP = 3, TRIANGLE_STRIP = 5;
    // Vertices behind the end of a buffer are not drawn.
    g.call("glBufferData", ARRAY, 72, g.put(new Float32Array(18)), STATIC_DRAW);
    for (const [mode, count] of [[TRIANGLES, 9], [TRIANGLES, 2], [TRIANGLE_STRIP, 9], [LINES, 9], [LINE_STRIP, 9], [0, 9]]) g.call("glDrawArrays", mode, 0, count);
    g.call("glDrawArraysInstanced", TRIANGLES, 0, 9, 5);
    g.frame();
    const { commands } = g.ctx, draws = Array.from({ length: commands.count }, (_, c) => c).filter(c => commands.i32[c * CMD_I32 + CI_TYPE] === GLDrawCommandType.PROGRAM_DRAW);
    expect(draws.map(c => g.renderer.primitivesOf(commands.i32, c))).toEqual([3, 0, 7, 4, 8, 9, 15]);
});
