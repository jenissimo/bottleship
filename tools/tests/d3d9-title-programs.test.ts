/**
 * A programmable pipeline is remembered as the title's shaders and state. What the library makes of
 * that, on this machine or another, must be the descriptor the draw asks for: a difference costs the
 * player the stutter the list is there to prevent, silently.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { D3D9BackendExecutor } from "../../src/worker/backends/webgpu/d3d9/d3d9-backend-executor";
import { D3D9Device } from "../../src/worker/backends/webgpu/d3d9/d3d9-device";
import { compilePixelShader, compileVertexShader } from "../../src/worker/backends/webgpu/d3d9/shader/link";
import { pipelineLibrary } from "../../src/worker/backends/webgpu/shared/pipeline-library";
import { joinBytes, parseLibrary, serializeLibrary, type LibraryStore } from "../../src/worker/backends/webgpu/shared/pipeline-library-file";
import { mergeShaderLists } from "../internal/bundle-shaders";
import { D3DSTREAMSOURCE_INSTANCEDATA } from "../../src/worker/backends/webgpu/shared/vertex-streams";
import { useWebGpuFlags } from "./helpers/scoped-globals";

type Any = any;
useWebGpuFlags("GPUShaderStage", "GPUBufferUsage", "GPUColorWrite");

const END = 0xffff, DCL = 0x0200001f, MOV = 0x02000001, TEXLD = 0x03000042;
/** vs_2_0: position and a texture coordinate out of v0 and v1, and c200, so that its constants are worth packing. */
const VS = [0xfffe0200, DCL, 0x80000000, 0x900f0000, DCL, 0x80000005, 0x900f0001,
    MOV, 0xc00f0000, 0x90e40000, MOV, 0xe00f0000, 0x90e40001, MOV, 0xd00f0000, 0xa0e400c8, END];
/** ps_2_0: a texture, and one that writes a constant. */
const PS_TEXTURE = [0xffff0200, DCL, 0x80000000, 0xb00f0000, DCL, 0x90000000, 0xa00f0800,
    TEXLD, 0x800f0000, 0xb0e40000, 0xa0e40800, MOV, 0x800f0800, 0x80e40000, END];
const PS_CONSTANT = [0xffff0200, MOV, 0x800f0800, 0xa0e40003, END];
const DECL = [{ stream: 0, offset: 0, type: 2, usage: 0, usageIndex: 0 }, { stream: 0, offset: 12, type: 1, usage: 5, usageIndex: 0 }];
const TWO_STREAMS = [DECL[0]!, { ...DECL[1]!, stream: 1, offset: 0 }];
const SAMPLER = { min: "linear", mag: "nearest", mip: "linear", mipNone: false, addressU: "repeat", addressV: "d3d9-border", borderColor: 0x80ff0010, mipLodBias: Math.fround(-0.3) };

function memoryStore(): LibraryStore & { log: Uint8Array | null } {
    return {
        log: null,
        async read() { return this.log; },
        async append(frames) { this.log = joinBytes([this.log ?? serializeLibrary({ texts: new Map(), pipelines: new Map() }), frames]); },
        async replace(log) { this.log = log; },
    };
}

const settle = async () => { for (let i = 0; i < 200; i++) await new Promise<void>((r) => setImmediate(r)); };

/** A session of the title on a machine whose screen has `screen`'s format. */
async function session(screen: string, bundled: Uint8Array | null = null, store: LibraryStore = memoryStore()) {
    const object = (d: Any) => ({ ...d });
    const gpu: Any = {
        limits: { maxStorageBuffersInVertexStage: 8 },
        createShaderModule: object, createBindGroupLayout: object, createPipelineLayout: object, createBuffer: object,
        pushErrorScope() {}, popErrorScope: async () => null,
        createRenderPipeline: (d: Any) => ({ built: "in the frame", d }),
        createRenderPipelineAsync: async (d: Any) => ({ built: "ahead", d }),
    };
    const backend = { getDevice: () => gpu, getFormat: () => screen };
    const executor: Any = new D3D9BackendExecutor(backend as never);
    const live = { target: { format: screen, writeMask: 15 } as Any, samples: 1, rs: new Map([[162, 0xffffffff], [7, 1], [23, 4]]) };
    const device: Any = Object.create(D3D9Device.prototype);
    Object.assign(device, {
        backend, backendExecutor: executor, role: "render", streams: { freq: new Uint32Array(16).fill(1) }, renderTargetIndices: [null],
        shaderOutputOverride: null, shaderBuildFailures: 0, shaderPipelinePairs: new Map(),
        beginShaderPair: () => ({ handle: 1 }), recordShaderCensus() {}, observeShaderCompilation() {},
        activeColorTargetStates: () => [live.target], activeDepthTargetFormat: () => "depth24plus-stencil8",
        activeRenderTargetSampleCount: () => live.samples, getRS: (state: number) => live.rs.get(state) ?? 0,
    });
    pipelineLibrary.attach(gpu);
    await pipelineLibrary.open(null, "render");
    await pipelineLibrary.open("title", "render", store);
    await pipelineLibrary.bring(Promise.resolve(bundled));
    device.buildProgramsAhead();
    await settle();

    const vs = compileVertexShader(new Uint32Array(VS));
    expect(vs.analysis.packedConstants).toBeTruthy();
    const draw = (ps: number[] | null, options: Any = {}): Any => {
        const id = device.buildProgrammablePipeline(vs, ps && compilePixelShader(new Uint32Array(ps)), options.decl ?? DECL, 20,
            options.cull ?? 0, options.topology ?? "triangle-list", false, options.alphaTest ?? null, options.cube ?? 0, options.volume ?? 0, 0,
            options.comparison ?? new Map(), options.samplers ?? new Map([[0, SAMPLER]]), options.projected ?? 0, ps ? 0 : 2,
            options.strides ?? null, options.preTransformed ?? null, options.points ?? false, options.points ?? false, options.clip ?? false);
        expect(id).toBeGreaterThanOrEqual(0);
        return id;
    };
    /** The same scene, whatever the machine: every kind of thing a pipeline depends on. */
    const play = (): Any[] => {
        const ids = [
            draw(PS_TEXTURE), draw(PS_CONSTANT), draw(null),
            draw(PS_TEXTURE, { alphaTest: { func: 5, ref: 0.5 }, cull: 2 << 16 }),
            draw(PS_TEXTURE, { cube: 1 }), draw(PS_TEXTURE, { volume: 1 }),
            draw(PS_TEXTURE, { comparison: new Map([[0, { clampDref: true }]]) }),
            draw(PS_TEXTURE, { samplers: new Map([[0, { ...SAMPLER, addressV: "clamp-to-edge", borderColor: undefined }]]) }),
            draw(PS_TEXTURE, { decl: TWO_STREAMS, strides: [12, 8] }),
            draw(PS_CONSTANT, { topology: "triangle-strip", clip: true }),
            draw(PS_CONSTANT, { preTransformed: { viewportWidth: 1280, viewportHeight: 720, pixelCenterOffset: 0.25 } }),
            draw(PS_TEXTURE, { points: true }),
        ];
        device.streams.freq[1] = D3DSTREAMSOURCE_INSTANCEDATA | 1;
        ids.push(draw(PS_TEXTURE, { decl: TWO_STREAMS, strides: [12, 8] }));
        device.streams.freq[1] = 1;
        live.target = { format: `${screen}-srgb`, writeMask: 7 };
        ids.push(draw(PS_TEXTURE));
        live.target = { format: "rgba16float", writeMask: 15 };
        live.samples = 4;
        live.rs.set(7, 0);
        device.renderTargetIndices[0] = 3;
        ids.push(draw(PS_TEXTURE));
        // A texture may have the format this screen has, and keeps it on every other machine.
        live.target = { format: "bgra8unorm", writeMask: 15 };
        ids.push(draw(PS_CONSTANT));
        const pipelines = ids.map((id) => executor.getPipeline(id));
        pipelines.push(executor.megaBatchVariant(ids[0]).pipeline, executor.megaBatchVariant(ids[1]).pipeline);
        pipelines.push(executor.getPipeline(executor.countingPipeline(ids[0], 1, 2, gpu)), executor.getPipeline(executor.countingPipeline(ids[14], 1, 1, gpu)));
        return pipelines;
    };
    return { draw, play, stats: () => pipelineLibrary.getStats() };
}

const PIPELINES = 20;
const flags = globalThis as Any;
beforeEach(() => { delete flags.__d3d9MegaBatch; });
afterEach(async () => { await pipelineLibrary.open(null, "render"); });

test("the next session has every pipeline ready, as this one made it", async () => {
    const store = memoryStore(), first = await session("bgra8unorm", null, store), made = first.play();
    expect(first.stats()).toMatchObject({ fresh: PIPELINES, ready: 0 });
    expect(new Set(made.map((p) => p.built))).toEqual(new Set(["in the frame"]));
    await pipelineLibrary.flush();
    expect([...parseLibrary(store.log!).pipelines.values()].every((p) => "api" in JSON.parse(p.spec))).toBe(true);

    const second = await session("bgra8unorm", null, store);
    expect(second.stats()).toMatchObject({ known: PIPELINES, bundled: 0, built: PIPELINES, failed: 0, waiting: 0 });
    const again = second.play();
    expect(second.stats()).toMatchObject({ ready: PIPELINES, late: 0, fresh: 0 });
    expect(again.map((p) => p.built)).toEqual(made.map(() => "ahead"));
    const content = ({ d }: Any) => JSON.parse(JSON.stringify(d));
    expect(again.map(content)).toEqual(made.map(content));
});

test("a bundle brings them to a machine with another screen, and its own log takes over what was used", async () => {
    await (await session("bgra8unorm")).play();
    const list = (await pipelineLibrary.exportSources())!;
    expect(list.pipelines).toBe(PIPELINES);

    const store = memoryStore(), player = await session("rgba8unorm", list.log, store);
    expect(player.stats()).toMatchObject({ known: PIPELINES, bundled: PIPELINES, built: PIPELINES, failed: 0 });
    player.play();
    expect(player.stats()).toMatchObject({ ready: PIPELINES, late: 0, fresh: 0 });
    await pipelineLibrary.flush();
    expect((await session("rgba8unorm", list.log, store)).stats()).toMatchObject({ known: PIPELINES, bundled: 0, built: PIPELINES });
    expect((await session("rgba8unorm", null, store)).stats()).toMatchObject({ known: PIPELINES, built: PIPELINES, failed: 0 });
});

test("a list that arrives late brings what was not drawn yet", async () => {
    await (await session("bgra8unorm")).play();
    const { log } = (await pipelineLibrary.exportSources())!;
    const player = await session("bgra8unorm");
    player.draw(PS_TEXTURE);
    await pipelineLibrary.bring(Promise.resolve(log));
    await settle();
    expect(player.stats()).toMatchObject({ known: PIPELINES - 1, bundled: PIPELINES - 1, built: PIPELINES - 1, failed: 0, waiting: 0 });
    player.play();
    expect(player.stats()).toMatchObject({ ready: PIPELINES - 1, late: 0, fresh: 1 });
});

test("draws that differ in what their shaders ignore are one entry, in every session", async () => {
    const store = memoryStore(), entries = () => parseLibrary(store.log!).pipelines.size;
    // PS_CONSTANT samples nothing.
    const draws = [...["nearest", "linear"].map((min) => ({ samplers: new Map([[0, { ...SAMPLER, min }]]) })),
        { cube: 5 }, { volume: 2 }, { comparison: new Map([[3, {}]]) }].map((options) => (at: Any) => at.draw(PS_CONSTANT, options));
    for (const order of [draws, draws.toReversed(), draws]) {
        const next = await session("bgra8unorm", null, store);
        for (const draw of order) draw(next);
        await pipelineLibrary.flush();
        expect(entries()).toBe(1);
        expect((await pipelineLibrary.exportSources())!.pipelines).toBe(1);
    }
    expect(pipelineLibrary.getStats()).toMatchObject({ known: 1, built: 1, ready: 1, fresh: 0 });
});

test("a list that names one pipeline twice leaves with one source for it", async () => {
    const lists: Uint8Array[] = [];
    for (const cube of [0, 5]) {
        (await session("bgra8unorm")).draw(PS_CONSTANT, { cube });
        lists.push((await pipelineLibrary.exportSources())!.log);
    }
    const both = mergeShaderLists(lists)!;
    expect(both.pipelines).toBe(2);
    const player = await session("bgra8unorm", both.log);
    expect(player.stats()).toMatchObject({ known: 2, built: 1 });
    expect((await pipelineLibrary.exportSources())!.pipelines).toBe(1);
    player.draw(PS_CONSTANT, { cube: 5 });
    player.draw(PS_TEXTURE);
    expect(player.stats()).toMatchObject({ ready: 1, fresh: 1 });
    expect((await pipelineLibrary.exportSources())!.pipelines).toBe(2);
});

test("a library that draws nothing has no list of its own", async () => {
    (await session("bgra8unorm")).play();
    const { log } = (await pipelineLibrary.exportSources())!;
    await pipelineLibrary.open(null, "render");
    await pipelineLibrary.open("title", "main", memoryStore());
    await pipelineLibrary.bring(Promise.resolve(log));
    await settle();
    expect(pipelineLibrary.getStats()).toMatchObject({ known: PIPELINES, built: 0 });
    expect(await pipelineLibrary.exportSources()).toBeNull();
});

test("a list with a damaged end still brings what precedes it", async () => {
    await (await session("bgra8unorm")).play();
    const { log } = (await pipelineLibrary.exportSources())!;
    const player = await session("bgra8unorm", joinBytes([log, new Uint8Array([9, 9, 9])]));
    expect(player.stats()).toMatchObject({ bundled: PIPELINES, built: PIPELINES });
    expect((await session("bgra8unorm", new Uint8Array(64))).stats()).toMatchObject({ known: 0 });
});