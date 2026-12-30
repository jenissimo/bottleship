/** Occlusion queries of OpenGL: what the calls answer, what a batch takes along, and how the renderer lays out its counting. */

import { afterEach, describe, expect, test } from "bun:test";
import { openglIcdModule } from "../../src/worker/api/openglicd.api";
import { OpenGLPasses, type PassTarget } from "../../src/worker/backends/webgpu/opengl/opengl-passes";
import { OpenGLQueries } from "../../src/worker/backends/webgpu/opengl/opengl-queries";
import { CI_PROGRAM_COUNT, CI_PROGRAM_QUERY, CMD_I32, GLCommandStream, GLDrawCommandType } from "../../src/worker/modules/opengl32/context";
import { compileShader, countingText, linkProgram } from "../../src/worker/modules/opengl32/glsl";
import { GLQueryAnswers, createQuery, noSamples } from "../../src/worker/modules/opengl32/queries";
import { probeOfflineWgslValidator, validateWgslOffline } from "../d3d9-parity/wgsl-validator";
import { openGLRig } from "./helpers/opengl-rig";
import { useProcessTestTimeout } from "./helpers/process-test-timeout";
import { useWebGpuFlags } from "./helpers/scoped-globals";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();
useProcessTestTimeout();
useWebGpuFlags("GPUBufferUsage", "GPUTextureUsage", "GPUShaderStage", "GPUMapMode");

const validator = probeOfflineWgslValidator();
const flags = globalThis as { __gl32Contexts?: boolean };
afterEach(() => { delete flags.__gl32Contexts; });

const SAMPLES_PASSED = 0x8914, COUNTER_BITS = 0x8864, CURRENT_QUERY = 0x8865, RESULT = 0x8866, AVAILABLE = 0x8867, ANY_SAMPLES_PASSED = 0x8C2F;
const INVALID_ENUM = 0x500, INVALID_VALUE = 0x501, INVALID_OPERATION = 0x502;
const OUT = 0x300, NAMES = 0x340, ATTRIBUTES = 0x380, COMPATIBILITY = 2, CORE = 1;

function setup({ profile = COMPATIBILITY, counters = true } = {}) {
    const rig = openGLRig(openglIcdModule.functions.map(({ name }) => name)), { call, view, mem } = rig;
    flags.__gl32Contexts = true;
    rig.makeCurrent(call("wglCreateContext", 0xdc));
    mem.set(new Uint8Array(Uint32Array.of(0x2091, 3, 0x2092, 2, 0x9126, profile, 0).buffer), ATTRIBUTES);
    rig.makeCurrent(call("wglCreateContextAttribsARB", 0xdc, 0, ATTRIBUTES));
    const ctx = rig.context(), batches: (readonly number[] | undefined)[] = [];
    ctx.backend = { getDevice: () => ({ features: new Set(counters ? ["float32-blendable"] : []) }) } as never;
    ctx.executor = {
        setDrawableSize() {}, getDrawableSize: () => [40, 30], hasPendingPresentation: () => false,
        executeFrame: ({ queries }: { queries?: readonly number[] }) => { batches.push(queries); return true; },
    } as never;
    const begin = (name: number) => call("glBeginQuery", SAMPLES_PASSED, name), end = () => call("glEndQuery", SAMPLES_PASSED);
    const later = async (name: string, ...args: number[]): Promise<number> => {
        await (rig.gl.exports[name] as (...args: unknown[]) => unknown)({ esp: 0 }, mem, args);
        return view.getUint32(args.at(-1)!, true);
    };
    return { ...rig, ctx, batches, begin, end, later, error: () => call("glGetError"), value: (at = OUT) => view.getUint32(at, true), answers: ctx.objects.queryAnswers };
}

describe("the calls", () => {
    test("a name becomes a query with glBeginQuery, and a new query has an answer", () => {
        const { call, begin, end, error, value } = setup();
        call("glGenQueries", 2, NAMES);
        const [first, second] = [value(NAMES), value(NAMES + 4)];
        expect([first && second && first !== second, call("glIsQuery", first)]).toEqual([true, 0]);
        call("glGetQueryObjectuiv", first, RESULT, OUT);
        expect(error()).toBe(INVALID_OPERATION);
        begin(first);
        expect(call("glIsQuery", first)).toBe(1);
        call("glGetQueryiv", SAMPLES_PASSED, CURRENT_QUERY, OUT);
        expect(value()).toBe(first);
        call("glGetQueryObjectuiv", first, AVAILABLE, OUT);
        expect(error()).toBe(INVALID_OPERATION);
        end();
        call("glGetQueryiv", SAMPLES_PASSED, CURRENT_QUERY, OUT);
        expect(value()).toBe(0);
        call("glDeleteQueries", 2, NAMES);
        expect([call("glIsQuery", first), error()]).toEqual([0, 0]);
    });

    test("wrong arguments", () => {
        const { call, begin, end, error } = setup();
        const after = (name: string, ...args: number[]): number => { call(name, ...args); return error(); };
        expect(after("glGenQueries", -1, NAMES)).toBe(INVALID_VALUE);
        expect(after("glDeleteQueries", -1, NAMES)).toBe(INVALID_VALUE);
        expect(after("glBeginQuery", ANY_SAMPLES_PASSED, 1)).toBe(INVALID_ENUM);
        expect(after("glBeginQuery", SAMPLES_PASSED, 0)).toBe(INVALID_OPERATION);
        expect(after("glEndQuery", SAMPLES_PASSED)).toBe(INVALID_OPERATION);
        expect(after("glGetQueryiv", SAMPLES_PASSED, RESULT, OUT)).toBe(INVALID_ENUM);
        begin(1);
        expect(after("glBeginQuery", SAMPLES_PASSED, 2)).toBe(INVALID_OPERATION);
        expect(after("glEndQuery", ANY_SAMPLES_PASSED)).toBe(INVALID_ENUM);
        end();
        expect(after("glGetQueryObjectiv", 1, CURRENT_QUERY, OUT)).toBe(INVALID_ENUM);
    });

    test("a core context takes only names that it gave out", () => {
        const { call, begin, error, value } = setup({ profile: CORE });
        begin(7);
        expect(error()).toBe(INVALID_OPERATION);
        call("glGenQueries", 1, NAMES);
        begin(value(NAMES));
        expect(error()).toBe(0);
    });

    test("the active query keeps counting without its name", () => {
        const { call, begin, end, error, ctx, view } = setup();
        begin(3);
        view.setUint32(NAMES, 3, true);
        call("glDeleteQueries", 1, NAMES);
        expect([call("glIsQuery", 3), ctx.objects.activeQuery?.name]).toEqual([0, 3]);
        end();
        expect([error(), ctx.objects.activeQuery]).toEqual([0, null]);
    });

    test("without counters every pixel counts, so that nothing vanishes", () => {
        const { call, begin, end, value, batches } = setup({ counters: false });
        call("glGetQueryiv", SAMPLES_PASSED, COUNTER_BITS, OUT);
        expect(value()).toBe(0);
        begin(1);
        end();
        call("glGetQueryObjectuiv", 1, RESULT, OUT);
        expect([value(), batches]).toEqual([1200, []]);
    });

    test("a list takes the calls that count, and not those that ask", () => {
        const { call, begin, end, ctx, value } = setup();
        call("glNewList", 1, 0x1300);
        begin(4);
        end();
        call("glGenQueries", 1, NAMES);
        call("glEndList");
        expect([call("glIsQuery", 4), value(NAMES) > 0, ctx.displayLists.get(1)!.commands.map(({ fn }) => fn)]).toEqual([0, true, ["glBeginQuery", "glEndQuery"]]);
        call("glCallList", 1);
        expect(call("glIsQuery", 4)).toBe(1);
    });
});

describe("answers", () => {
    test("the first question sends the batch, and the result waits for the renderer", async () => {
        const { begin, end, later, batches, answers, ctx } = setup();
        begin(1);
        const { number } = ctx.objects.activeQuery!;
        end();
        begin(2);
        end();
        const result = later("glGetQueryObjectuiv", 1, RESULT, OUT);
        expect(batches).toEqual([[number, number + 1]]);
        answers.accept(Uint32Array.of(number + 1, 5));
        expect(await Promise.race([result, Promise.resolve("waits")])).toBe("waits");
        answers.accept(Uint32Array.of(number, 0x90000000));
        expect(await result).toBe(0x90000000);
        expect(await later("glGetQueryObjectiv", 1, RESULT, OUT)).toBe(0x7FFFFFFF);
        expect(await later("glGetQueryObjectuiv", 2, RESULT, OUT)).toBe(5);
        expect(batches).toHaveLength(1);
    });

    test("whoever asks for the answer again and again waits a little, and gets it as soon as it is there", async () => {
        const { begin, end, later, answers, ctx } = setup();
        begin(1);
        const { number } = ctx.objects.activeQuery!;
        end();
        expect(await later("glGetQueryObjectuiv", 1, AVAILABLE, OUT)).toBe(0);
        expect(await later("glGetQueryObjectuiv", 1, AVAILABLE, OUT)).toBe(0);
        const question = later("glGetQueryObjectuiv", 1, AVAILABLE, OUT);
        answers.accept(Uint32Array.of(number, 1));
        expect(await question).toBe(1);
    });

    test("an answer to an earlier use of a query is not one to the last", () => {
        const answers = new GLQueryAnswers(), query = createQuery(1);
        for (const number of [10, 11]) {
            query.number = number;
            answers.expect(query);
        }
        expect(answers.take()).toEqual([10, 11]);
        expect(answers.take()).toBeUndefined();
        answers.accept(Uint32Array.of(10, 99));
        expect(query).toMatchObject({ samples: 0, isAvailable: false });
        answers.accept(Uint32Array.of(11, 7));
        expect(query).toMatchObject({ samples: 7, isAvailable: true });
    });

    test("a renderer that is gone leaves no question open", async () => {
        const answers = new GLQueryAnswers(), query = createQuery(1);
        query.number = 5;
        answers.expect(query);
        const waiting = answers.wait(5), all = answers.all();
        answers.lose();
        await Promise.all([waiting, all]);
        expect([query.isAvailable, query.samples, answers.endedCount]).toEqual([true, 0, 0]);
        expect(noSamples([3, 4])).toEqual(Uint32Array.of(3, 0, 4, 0));
    });

    test("a batch without commands goes out for its queries", () => {
        const { begin, end, ctx, batches } = setup();
        ctx.commands.reset();
        begin(1);
        end();
        ctx.presenter!.flushForReadback();
        ctx.presenter!.flushForReadback();
        expect(batches).toHaveLength(1);
    });
});

describe("shaders that count", () => {
    const texts = (fragment: string | null) => {
        const vertex = compileShader("vertex", "#version 150\nin vec2 position; void main() { gl_Position = vec4(position, 0.0, 1.0); }").unit!;
        const units = fragment === null ? [vertex] : [vertex, compileShader("fragment", `#version 150\n${fragment}`).unit!];
        return linkProgram(units).program!.fragment.text;
    };
    const MANY = "out vec4 results[4]; void main() { results[0] = vec4(1.0); results[1] = vec4(0.5); results[2] = vec4(0.25); results[3] = vec4(0.125); }";
    const CASES = [["one colour", "out vec4 result; void main() { result = vec4(1.0); }", 1, 4], ["colours without a place", MANY, 2, 3], ["no shader", null, 1, 2],
        ["a depth", "out vec4 result; void main() { result = vec4(1.0); gl_FragDepth = 0.5; }", 1, 1]] as const;

    test("the counters take the places from the first free one on", () => {
        const text = countingText(texts(MANY), 2, 2);
        expect(text).toContain("struct BsFragmentOut { @location(0) c0: vec4f, @location(1) c1: vec4f, @location(2) samples0: f32, @location(3) samples1: f32 }");
        expect([1, 2, 3].map(output => text.includes(`bsOut.c${output} =`))).toEqual([true, false, false]);
    });

    test.skipIf(!validator.available)("they are valid", () => {
        for (const [name, fragment, location, targets] of CASES) {
            expect([name, validateWgslOffline(countingText(texts(fragment), location, targets), validator)]).toMatchObject([name, { status: "passed" }]);
        }
    });
});

describe("the renderer", () => {
    function renderer(maxColorAttachmentBytesPerSample = 32) {
        const log: string[] = [], readbacks: Uint32Array[] = [];
        const device = {
            limits: { maxColorAttachmentBytesPerSample, maxColorAttachments: 8 },
            queue: { writeBuffer() {} },
            createBuffer: ({ label, size }: { label: string; size: number }) => ({
                label, size, destroy() {}, mapAsync: async () => {}, unmap() {}, getMappedRange: () => (readbacks.shift() ?? new Uint32Array(size / 4)).buffer,
            }),
            createTexture: ({ size: [width, height] }: { size: number[] }) => ({ width, height, sampleCount: 1, createView: () => ({}), destroy() {} }),
            createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createShaderModule: () => ({}), createBindGroup: () => ({}),
            createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
        };
        const encoder = {
            clearBuffer: ({ label }: { label: string }, at: number, size: number) => { log.push(`clear ${label} ${at}+${size}`); },
            copyBufferToBuffer: (_from: unknown, at: number, _to: unknown, to: number) => { log.push(`copy ${at} to ${to}`); },
            beginComputePass: () => ({ setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() { log.push("add"); } }),
            beginRenderPass: ({ colorAttachments }: { colorAttachments: unknown[] }) => {
                log.push(`pass ${colorAttachments.length}`);
                return { setBindGroup: (group: number, _group: unknown, [offset]: number[]) => { log.push(`weights ${group}@${offset / 256}`); }, end() { log.push("end"); } };
            },
        };
        const target = (bottomUp: boolean, colors = 1): PassTarget => ({
            colors: Array.from({ length: colors }, () => ({}) as GPUTextureView), outputSet: 1, depthStencil: null, format: "rgba8unorm", components: 15, guestW: 8, guestH: 8, scale: 1,
            renderW: 8, renderH: 8, bottomUp, samples: 0, images: [], hasColor: true, hasDepthStencil: true,
        });
        const window = target(false), passes = new OpenGLPasses(encoder as never, window, () => {}), queries = new OpenGLQueries(device as never);
        const counted: number[][] = [];
        const programs = {
            primitivesOf: (I: Int32Array, c: number) => I[c * CMD_I32 + CI_PROGRAM_COUNT] / 3, countInto: (...args: unknown[]) => { counted.push(args.slice(0, 2) as number[]); },
        } as never;
        /** A record for each entry: the query of a draw with two triangles, or a type. */
        const draws = (...entries: (number | { type: GLDrawCommandType } | { query: number; vertices: number })[]): GLCommandStream => {
            const stream = new GLCommandStream();
            for (const entry of entries) {
                const draw = typeof entry === "number" ? { query: entry, vertices: 6 } : "query" in entry ? entry : null;
                const i = stream.alloc(draw ? GLDrawCommandType.PROGRAM_DRAW : (entry as { type: GLDrawCommandType }).type) * CMD_I32;
                if (!draw) continue;
                stream.i32[i + CI_PROGRAM_QUERY] = draw.query;
                stream.i32[i + CI_PROGRAM_COUNT] = draw.vertices;
            }
            return stream;
        };
        const play = (stream: GLCommandStream, on = window, only?: readonly number[]): string[] => {
            log.length = 0;
            for (let c = 0; c < stream.count; c++) {
                if (stream.typeAt(c) !== GLDrawCommandType.PROGRAM_DRAW || (only && !only.includes(c))) continue;
                queries.begin(passes, on, stream, c, programs);
                log.push(`draw ${c}`);
            }
            passes.end();
            return [...log];
        };
        return { queries, encoder: encoder as never, play, draws, target, counted, readbacks, log };
    }

    test("only passes with a query have counters, and one pass takes many queries", () => {
        const { play, draws, counted } = renderer();
        expect(play(draws(0, 1, 0, { type: GLDrawCommandType.VIEWPORT }, 2, 0, 0))).toEqual([
            "pass 1", "draw 0", "end", "clear occlusion totals 0+16", "pass 2", "weights 2@1", "draw 1", "weights 2@2", "draw 2", "weights 2@3", "draw 4", "end", "add",
            "pass 1", "draw 5", "draw 6", "end",
        ]);
        expect(counted).toEqual([[1, 1], [0, 0]]);
    });

    test("a draw that is left out does not move the weights of the next ones", () => {
        const { play, draws } = renderer();
        expect(play(draws(1, 2, 3), undefined, [0, 2]).filter(line => line.startsWith("weights"))).toEqual(["weights 2@1", "weights 2@5"]);
    });

    test("a query goes on in the next pass and in the next batch", async () => {
        const { play, draws, queries, encoder, log, readbacks } = renderer();
        const first = play(draws(1, { type: GLDrawCommandType.CLEAR }));
        expect(first).toContain("clear occlusion totals 0+8");
        queries.resolve(encoder, [], 1);
        await queries.submitted();
        expect(play(draws(1, 0)).some(line => line.startsWith("clear"))).toBe(false);
        log.length = 0;
        queries.resolve(encoder, [1, 9], 2);
        expect(log).toEqual(["clear OpenGL query results 0+16", "copy 0 to 4"]);
        // Twice the resolution has four pixels for one; an object that is seen at all has at least one.
        readbacks.push(Uint32Array.of(0, 402, 0, 0));
        expect(await queries.submitted()).toEqual(Uint32Array.of(1, 101, 9, 0));
        play(draws(2));
        queries.resolve(encoder, [2], 4);
        readbacks.push(Uint32Array.of(0, 1));
        expect(await queries.submitted()).toEqual(Uint32Array.of(2, 1));
    });

    test("samples in images and in the window add up, and only the latter have a scale", async () => {
        const { play, draws, queries, encoder, target, readbacks, log } = renderer();
        play(draws(1));
        play(draws(1), target(true, 2));
        queries.resolve(encoder, [1], 2);
        expect(log.filter(line => line.startsWith("copy"))).toEqual(["copy 8 to 0", "copy 0 to 4"]);
        readbacks.push(Uint32Array.of(10, 40));
        expect(await queries.submitted()).toEqual(Uint32Array.of(1, 20));
    });

    test("more triangles than the counters can hold go into another pass", () => {
        // Three images of eight bytes leave room for one counter of 24 bits.
        const { play, draws, target, counted } = renderer(28), large = { vertices: 3 * 4000 };
        const log = play(draws({ query: 1, ...large }, { query: 2, ...large }, { query: 3, ...large }), target(true, 3));
        expect(log.filter(line => line.startsWith("pass") || line.startsWith("draw"))).toEqual(["pass 4", "draw 0", "draw 1", "pass 4", "draw 2"]);
        expect(counted).toEqual([[1, 3], [0, 0], [1, 3], [0, 0]]);
    });

    test("a lost batch has no answer", async () => {
        const { play, draws, queries, encoder } = renderer();
        play(draws(1));
        expect(queries.submitted()).toBeNull();
        queries.resolve(encoder, [2], 1);
        expect(await queries.submitted()).toEqual(Uint32Array.of(2, 0));
    });
});
