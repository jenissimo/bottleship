/**
 * A draw finds its programmable pipeline by the previous draw, by a remembered variant, or by the
 * canonical string key. Whatever the state, the first two must name the pipeline the key names.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { CanonicalIds, NameIds, VectorMap } from "../../src/worker/backends/webgpu/d3d9/d3d9-pipeline-variants";
import { d3d9PipelineMemoStats } from "../../src/worker/backends/webgpu/d3d9/d3d9-pipeline-memo";
import { Logger } from "../../src/worker/core/logger";
import { useWebGpuFlags } from "./helpers/scoped-globals";
import { makeRig, OUT_ADDR, scopeRigToFile, type Rig } from "./helpers/d3d9-savestate-rig";
import { D3DFMT_A8R8G8B8, ok, reg, VS_TOKENS } from "./helpers/d3d9-savestate-scene";

scopeRigToFile();
useWebGpuFlags("GPUShaderStage");

const words = (map: VectorMap | CanonicalIds, ...values: number[]): number => {
    values.forEach((v, i) => { map.words[i] = v; });
    return values.length;
};

describe("VectorMap", () => {
    test("answers exactly, also when every vector has the same hash", () => {
        for (const collide of [false, true]) {
            const map = new VectorMap(8, 4096);
            if (collide) (map as unknown as { hash: () => number }).hash = () => 7;
            const known = new Map<string, number>();
            for (let i = 0; i < 700; i++) {
                const vector = Array.from({ length: 1 + i % 5 }, (_, k) => (i * 31 + k * k) % 90 - 40);
                expect(map.find(words(map, ...vector))).toBe(known.get(vector.join())!);
                map.set(words(map, ...vector), i);
                known.set(vector.join(), i);
            }
            expect(map.size).toBe(known.size);
            for (const [key, value] of known) expect(map.find(words(map, ...key.split(",").map(Number)))).toBe(value);
            map.clear();
            for (const key of known.keys()) expect(map.find(words(map, ...key.split(",").map(Number)))).toBeUndefined();
        }
    });

    test("starts over when full instead of growing without limit", () => {
        const map = new VectorMap(2, 300);
        for (let i = 0; i < 1000; i++) {
            map.set(words(map, i, 1), i);
            expect(map.size).toBeLessThanOrEqual(300);
            expect(map.find(words(map, i, 1))).toBe(i);
        }
    });
});

test("one name has one id, and a dropped id is never given to another name", () => {
    const names = new NameIds(3);
    const seen = new Map<number, string>();
    for (const name of ["a", "b", "a", "c", "d", "e", "f", "a", "g"]) {
        const id = names.id(name);
        expect(names.id(name)).toBe(id);
        expect(seen.get(id) ?? name).toBe(name);
        seen.set(id, name);
    }
    const ids = new CanonicalIds(2, 16);
    const off = ids.add(words(ids, 0, 5), "blend off");
    expect(ids.add(words(ids, 0, 6), "blend off")).toBe(off);
    expect(ids.find(words(ids, 0, 5))).toBe(off);
    expect(ids.add(words(ids, 1, 5), "blend on")).not.toBe(off);
});

const flags = globalThis as { __d3d9PipelineVariants?: boolean };
let rig: Rig | null = null;
const error = Logger.error;
afterEach(() => { rig?.off(); rig = null; delete flags.__d3d9PipelineVariants; Logger.error = error; });

const MOV = (2 << 24) | 1, ADD = (3 << 24) | 2, DCL = (2 << 24) | 31, TEXLD = (3 << 24) | 66, TEXLDL = (3 << 24) | 95;
const TEMP = 0, INPUT = 1, CONST = 2, OUTPUT = 6, COLOROUT = 8, SAMPLER = 10, SWIZZLE = 0xe4 << 16, END = 0x0000ffff;
const src = (type: number, n: number): number => reg(type, n, 0) | SWIZZLE;
const dcl2d = (n: number): number[] => [DCL, 0x90000000, reg(SAMPLER, n)];
const PS_CONST = [0xffff0200, MOV, reg(COLOROUT, 0), src(CONST, 0), END];
const psTextured = (version: number, samplers: number[]): number[] => [
    version, ...samplers.flatMap(dcl2d), MOV, reg(TEMP, 0), src(CONST, 0),
    ...samplers.flatMap(n => [TEXLD, reg(TEMP, 0), src(TEMP, 0), src(SAMPLER, n)]),
    MOV, reg(COLOROUT, 0), src(TEMP, 0), END];
const VS3 = [0xfffe0300, DCL, 0x80000000, reg(INPUT, 0), DCL, 0x80000000, reg(OUTPUT, 0),
    MOV, reg(OUTPUT, 0), src(INPUT, 0), END];
const VS3_TEXTURE = [0xfffe0300, DCL, 0x80000000, reg(INPUT, 0), DCL, 0x80000000, reg(OUTPUT, 0), ...dcl2d(0),
    MOV, reg(TEMP, 0), src(CONST, 0), TEXLDL, reg(TEMP, 0), src(TEMP, 0), src(SAMPLER, 0),
    ADD, reg(OUTPUT, 0), src(INPUT, 0), src(TEMP, 0), END];

type Args = [topology: string, forceCullNone: boolean, stride: number | undefined, slotMask: number | undefined, points: boolean];
interface Device {
    resolveProgrammablePipeline(...args: Args): number;
    resolvePipelineByKey(...args: [...Args, undefined, boolean]): number;
    activeSlotMask(): number;
    getPipelineId(slotMask: number): number;
    _lrValid: boolean;
    setRenderState(state: number, value: number): number;
    getRenderState(state: number): number;
    setSamplerState(sampler: number, type: number, value: number): number;
    getSamplerState(sampler: number, type: number): number;
    setTextureStageState(stage: number, type: number, value: number): number;
    setStreamSourceFreq(stream: number, freq: number): number;
    setFVF(fvf: number): number;
}

const D3DRS_CLIPPLANEENABLE = 152, D3DFVF_XYZ = 2, D3DFVF_XYZRHW = 4;
const DRAW: Args = ["triangle-list", false, undefined, undefined, false];

async function scene() {
    Logger.error = () => {}; // a refused state logs an error, and the tests refuse many
    const r = rig = await makeRig({ split: false });
    Object.assign(r.gpu.device, {
        createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
        createBindGroupLayout: (d: object) => d,
        createPipelineLayout: (d: object) => d,
        pushErrorScope() { },
        popErrorScope: async () => null,
        createRenderPipeline: () => ({}),
    });
    const dev = r.devicePtr, SCRATCH = 0x3000;
    const guest = new Uint32Array(r.mem.buffer);
    const made = async (name: string, ...args: number[]) => { await ok(r, `IDirect3DDevice9_${name}`, dev, ...args); return r.u32(OUT_ADDR); };
    const fromTokens = (name: string, tokens: number[]) => {
        guest.set(tokens.map(t => t >>> 0), SCRATCH / 4);
        return made(name, SCRATCH, OUT_ADDR);
    };
    const shaders: Array<[vs: number, ps: number]> = [];
    const vs2 = await fromTokens("CreateVertexShader", VS_TOKENS), vs3 = await fromTokens("CreateVertexShader", VS3);
    const vsTexture = await fromTokens("CreateVertexShader", VS3_TEXTURE);
    const ps = async (tokens: number[]) => fromTokens("CreatePixelShader", tokens);
    shaders.push([vs2, await ps(PS_CONST)], [vs2, await ps(psTextured(0xffff0200, [0]))],
        [vs3, await ps(psTextured(0xffff0300, [0, 1]))], [vsTexture, await ps(psTextured(0xffff0300, [2]))]);
    // D3DVERTEXELEMENT9: FLOAT4 POSITION on stream 0; the same plus FLOAT4 TEXCOORD on stream 1.
    const decls = [
        await fromTokens("CreateVertexDeclaration", [0, 3, 0xff, 17]),
        await fromTokens("CreateVertexDeclaration", [0, 3, 1, 3 | (5 << 16), 0xff, 17]),
    ];
    const vb = await made("CreateVertexBuffer", 256, 0, 0, 1, OUT_ADDR, 0);
    const texture = await made("CreateTexture", 4, 4, 1, 0, D3DFMT_A8R8G8B8, 1, OUT_ADDR, 0);
    const cube = await made("CreateCubeTexture", 4, 1, 0, D3DFMT_A8R8G8B8, 1, OUT_ADDR, 0);
    const volume = await made("CreateVolumeTexture", 4, 4, 2, 1, 0, D3DFMT_A8R8G8B8, 1, OUT_ADDR, 0);
    const depth = await made("CreateTexture", 64, 48, 1, 2, 75 /* D24S8 */, 0, OUT_ADDR, 0);
    const target = await made("CreateTexture", 64, 48, 1, 1, D3DFMT_A8R8G8B8, 0, OUT_ADDR, 0);
    await ok(r, "IDirect3DTexture9_GetSurfaceLevel", target, 0, OUT_ADDR);
    const targetSurface = r.u32(OUT_ADDR);
    const device = r.device as unknown as Device;
    const call = (name: string, ...args: number[]) => ok(r, `IDirect3DDevice9_${name}`, dev, ...args);
    const setShaders = async (i: number) => {
        await call("SetVertexShader", shaders[i]![0]);
        await call("SetPixelShader", shaders[i]![1]);
    };
    await setShaders(1);
    await call("SetVertexDeclaration", decls[0]!);
    await call("SetStreamSource", 0, vb, 0, 16);

    /** What the draw path answers, checked against a resolve that takes no shortcut. */
    const resolve = (args: Args = DRAW): number => {
        const answered = device.resolveProgrammablePipeline(...args);
        device._lrValid = false;
        const [topology, cull, stride, slotMask, points] = args;
        const byKey = device.resolvePipelineByKey(topology, cull, stride, slotMask ?? device.activeSlotMask(), points, undefined, false);
        expect(answered).toBe(byKey);
        return answered;
    };
    return { device, call, resolve, setShaders, shaders, decls, vb, textures: [0, texture, cube, volume, depth, target], targetSurface };
}

const D3DTSS_TEXTURETRANSFORMFLAGS = 24, D3DFVF_XYZ_DIFFUSE = 0x42;
const VALUES = [0, 1, 2, 3, 5, 0xf, 0x3f800000];

test("every render, sampler and stage state leads to the pipeline its key names", async () => {
    const { device, resolve, setShaders } = await scene();
    for (const shaders of [1, 3]) {
        await setShaders(shaders);
        const plain = resolve();
        expect(plain).toBeGreaterThanOrEqual(0);
        const check = (get: () => number, set: (value: number) => number): void => {
            const before = get();
            for (const value of VALUES) { set(value); resolve(); }
            set(before);
            expect(resolve()).toBe(plain);
        };
        for (let state = 0; state < 256; state++) {
            check(() => device.getRenderState(state), v => device.setRenderState(state, v));
        }
        for (const sampler of [0, 2, 257]) for (let type = 1; type < 12; type++) {
            check(() => device.getSamplerState(sampler, type), v => device.setSamplerState(sampler, type, v));
        }
        for (let stage = 0; stage < 8; stage++) {
            for (const flags of [0x100, 0x103, 0]) { device.setTextureStageState(stage, D3DTSS_TEXTURETRANSFORMFLAGS, flags); resolve(); }
        }
    }
});

test("every bound object and every argument leads to the pipeline its key names", async () => {
    const { device, call, resolve, setShaders, decls, vb, textures, targetSurface } = await scene();
    await setShaders(3);
    await call("SetVertexDeclaration", decls[1]!);
    await call("SetStreamSource", 1, vb, 0, 16);
    const drawsWith = (...args: Partial<Args>): Args => DRAW.map((value, i) => args[i] ?? value) as Args;
    const plain = resolve();
    const check = async (values: readonly unknown[], set: (value: never) => unknown): Promise<void> => {
        for (const value of values) { await set(value as never); resolve(); }
        await set(values[0] as never);
        expect(resolve()).toBe(plain);
    };
    for (const stage of [0, 2, 257]) await check(textures, (v: number) => call("SetTexture", stage, v));
    await check([decls[1], decls[0]], (v: number) => call("SetVertexDeclaration", v));
    for (const stream of [0, 1]) await check([16, 20, 32], (v: number) => call("SetStreamSource", stream, vb, 0, v));
    await check([1, 0x80000001], (v: number) => device.setStreamSourceFreq(1, v));
    await check([0, targetSurface], (v: number) => call("SetRenderTarget", 1, v));
    for (const args of [drawsWith("line-list"), drawsWith("triangle-strip"), drawsWith(undefined, true),
        drawsWith(undefined, undefined, 20), drawsWith(undefined, undefined, undefined, 1),
        drawsWith(undefined, undefined, undefined, 2), drawsWith(undefined, undefined, undefined, undefined, true)]) {
        expect(resolve(args)).not.toBe(plain);
        expect(resolve()).toBe(plain);
    }
    const fvfs = [D3DFVF_XYZ, D3DFVF_XYZ_DIFFUSE, D3DFVF_XYZRHW].map(fvf => { device.setFVF(fvf); return resolve(); });
    expect(new Set(fvfs).size).toBe(3);
    device.setFVF(D3DFVF_XYZ);
    expect(resolve()).toBe(fvfs[0]!);
});

test("a texture left in a stage that the shaders do not sample makes no pipeline of its own", async () => {
    for (const variants of [true, false]) {
        flags.__d3d9PipelineVariants = variants;
        const { call, resolve, setShaders, shaders, textures } = await scene();
        const everywhere = async (stages: number[], sampled: number) => {
            await call("SetTexture", sampled, 0);
            const plain = resolve();
            for (const stage of stages) {
                for (const texture of textures) { await call("SetTexture", stage, texture); expect(resolve()).toBe(plain); }
                await call("SetTexture", stage, textures[2]!);
            }
            await call("SetTexture", sampled, textures[2]!);
            expect(resolve()).not.toBe(plain);
        };
        await setShaders(1);
        await everywhere([1, 7, 15, 257], 0);
        await setShaders(3);
        await everywhere([0, 1, 3, 15], 2);
        // The fixed function samples the stages of its cascade: here the first one.
        await call("SetVertexShader", shaders[1]![0]);
        await call("SetPixelShader", 0);
        await everywhere([1, 7, 15], 0);
        rig?.off(); rig = null;
    }
});

for (const variants of [true, false]) {
    test(`random materials in random order never take another pipeline (variants ${variants ? "on" : "off"})`, async () => {
        flags.__d3d9PipelineVariants = variants;
        const { device, call, resolve, setShaders, shaders, decls, vb, textures, targetSurface } = await scene();
        let seed = 0x1234567;
        const below = (n: number): number => {
            seed = Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0;
            return (seed >>> 8) % n;
        };
        const pick = <T>(from: readonly T[]): T => from[below(from.length)]!;
        // The states a scene really moves; the other test covers each of the 256 on its own.
        const states = [7, 14, 15, 19, 20, 22, 23, 24, 25, 27, 52, 152, 168, 171, 175, 190, 194, 206];
        const defaults = new Map(states.map(state => [state, device.getRenderState(state)]));
        const material = (): Array<() => unknown> => {
            const step = <T>(value: T, set: (value: T) => unknown) => () => set(value);
            return [
                ...states.map(state => step(below(6) === 0 ? pick(VALUES) : defaults.get(state)!, v => device.setRenderState(state, v))),
                ...[0, 1, 2, 257].map(s => step([1 + below(11), pick(VALUES)], ([type, v]) => device.setSamplerState(s, type!, v!))),
                ...[0, 1, 2, 257].map(s => step(pick(textures), v => call("SetTexture", s, v))),
                step(pick([0, 0x100]), v => device.setTextureStageState(below(3), D3DTSS_TEXTURETRANSFORMFLAGS, v)),
                step(below(shaders.length), setShaders),
                below(3) === 0 ? step(pick([D3DFVF_XYZ, D3DFVF_XYZ_DIFFUSE, D3DFVF_XYZRHW]), v => device.setFVF(v))
                    : step(pick(decls), v => call("SetVertexDeclaration", v)),
                ...[0, 1].map(stream => step(pick([16, 20, 32]), v => call("SetStreamSource", stream, vb, 0, v))),
                step(pick([1, 0x80000001]), v => device.setStreamSourceFreq(1, v)),
                step(pick([0, targetSurface]), v => call("SetRenderTarget", 1, v)),
            ];
        };
        const materials = Array.from({ length: 6 }, () => ({
            steps: material(),
            args: [pick(["triangle-list", "triangle-list", "line-list", "triangle-strip"]), below(6) === 0,
                pick([undefined, undefined, 16, 20]), pick([undefined, undefined, 1]), below(10) === 0] as Args,
        }));
        d3d9PipelineMemoStats(true);
        const seen = new Set<number>();
        for (let i = 0; i < 250; i++) {
            const { steps, args } = pick(materials);
            for (const step of steps) {
                await step();
                seen.add(resolve(args));
            }
        }
        expect(seen.size).toBeGreaterThan(200);
        expect(Math.max(...seen)).toBeLessThan(1024); // more would leave the string cache and be built again
        const { variantHits } = d3d9PipelineMemoStats(true);
        if (variants) expect(variantHits).toBeGreaterThan(1000);
        else expect(variantHits).toBe(0);
    });
}

test("a state seen before needs no string key", async () => {
    const { device, setShaders } = await scene();
    const visit = async (): Promise<number[]> => {
        const ids: number[] = [];
        for (const shaders of [0, 1, 2]) {
            await setShaders(shaders);
            for (const blend of [0, 1]) {
                device.setRenderState(27, blend);
                ids.push(device.resolveProgrammablePipeline(...DRAW));
            }
        }
        return ids;
    };
    const first = await visit();
    expect(new Set(first).size).toBe(6);
    device.resolvePipelineByKey = () => { throw new Error("built the key again"); };
    expect(await visit()).toEqual(first);
});

for (const later of [false, true]) {
    test(`no shader module outlives the build of its pipeline (built ${later ? "later" : "at once"})`, async () => {
        const { device, call } = await scene();
        const modules: WeakRef<object>[] = [];
        rig!.gpu.device.createShaderModule = (() => {
            const module = { getCompilationInfo: async () => ({ messages: [] }) };
            modules.push(new WeakRef(module));
            return module;
        }) as never;
        const { backendExecutor } = rig!.device as unknown as {
            backendExecutor: { mayWaitForPipelines: boolean; pipelineBuilds: { finish(): void } };
        };
        backendExecutor.mayWaitForPipelines = later;
        const D3DRS_DESTBLEND = 20, D3DRS_ALPHABLENDENABLE = 27, BLENDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
        device.setRenderState(D3DRS_ALPHABLENDENABLE, 1);
        const ids = new Set<number>();
        for (const blend of BLENDS) {
            device.setRenderState(D3DRS_DESTBLEND, blend);
            ids.add(device.resolveProgrammablePipeline(...DRAW));
        }
        await call("SetVertexShader", 0);
        await call("SetPixelShader", 0);
        for (const blend of BLENDS) {
            device.setRenderState(D3DRS_DESTBLEND, blend);
            ids.add(device.getPipelineId(1));
        }
        expect(ids.size).toBe(2 * BLENDS.length);
        expect(ids.has(-1)).toBe(false);
        expect(modules.length).toBe(ids.size);
        backendExecutor.pipelineBuilds.finish();
        await new Promise((resolve) => setTimeout(resolve, 0));
        Bun.gc(true);
        // The collector may take a stale stack slot for a reference to the last module.
        expect(modules.filter(module => module.deref()).length).toBeLessThanOrEqual(2);
    });
}

test("the SM3 LOD bias is a uniform: its value changes no pipeline, its presence does", async () => {
    const { device, resolve, setShaders } = await scene();
    const D3DSAMP_MIPMAPLODBIAS = 8;
    for (const [shaders, uniform] of [[1, false], [2, true]] as const) {
        await setShaders(shaders);
        const [none, half, one] = [0, 0x3f000000, 0x3f800000].map(bias => {
            device.setSamplerState(0, D3DSAMP_MIPMAPLODBIAS, bias);
            return resolve();
        });
        expect(half).not.toBe(none);
        expect(one === half).toBe(uniform);
    }
});

test("a plain draw after a clipped or a point draw does not take that draw's pipeline", async () => {
    for (const variants of [true, false]) {
        flags.__d3d9PipelineVariants = variants;
        const { device, resolve } = await scene();
        device.setRenderState(D3DRS_CLIPPLANEENABLE, 1);
        const clipped = resolve();
        device.setRenderState(D3DRS_CLIPPLANEENABLE, 0);
        const points = device.resolveProgrammablePipeline("triangle-list", false, undefined, undefined, true);
        const plain = device.resolveProgrammablePipeline(...DRAW);
        expect(new Set([clipped, points, plain]).size).toBe(3);
        device.setRenderState(D3DRS_CLIPPLANEENABLE, 1);
        expect(device.resolveProgrammablePipeline(...DRAW)).toBe(clipped);
        device.setRenderState(D3DRS_CLIPPLANEENABLE, 0);
        expect(device.resolveProgrammablePipeline(...DRAW)).toBe(plain);
        rig?.off(); rig = null;
    }
});
