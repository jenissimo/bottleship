import { afterAll, beforeAll, expect, test } from "bun:test";
import { probeOfflineWgslValidator, validateWgslOffline } from "../d3d9-parity/wgsl-validator";
import { blitShader, OpenGLBlitter, BlitPart, texelPlace, type BlitSource } from "../../src/worker/backends/webgpu/opengl/opengl-blit";
import { OpenGLPasses, type PassTarget } from "../../src/worker/backends/webgpu/opengl/opengl-passes";
import {
    BLIT_LINEAR, BLIT_SCISSOR, CI_BLIT_FLAGS, CI_BLIT_FROM, CI_BLIT_MASK, CI_SCISSOR_X, CMD_I32,
} from "../../src/worker/modules/opengl32/context";

const COLOR = 0x4000, DEPTH = 0x0100, STENCIL = 0x0400;

const FLAGS = {
    GPUTextureUsage: { COPY_DST: 2, TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16 }, GPUBufferUsage: { COPY_DST: 8, UNIFORM: 64 }, GPUShaderStage: { FRAGMENT: 2 },
};
const shared = globalThis as Record<string, unknown>, before = Object.keys(FLAGS).map(name => [name, shared[name]] as const);
beforeAll(() => { Object.assign(shared, FLAGS); });
afterAll(() => { for (const [name, value] of before) if (value === undefined) delete shared[name]; else shared[name] = value; });

type Command = [name: string, ...values: unknown[]];

/** A device that writes down what is asked of it. */
function recorder() {
    const log: Command[] = [], destroyed: unknown[] = [], places: number[][] = [];
    let made = 0;
    const named = <T extends object>(kind: string, given: T) => { const thing = { ...given, name: `${kind}${made++}`, destroy() { destroyed.push(thing); } }; return thing; };
    const pass = new Proxy({}, { get: (_, name: string) => (...values: unknown[]) => { log.push([name, ...values]); } });
    const encoder = {
        beginRenderPass: () => { log.push(["pass"]); return pass; },
        copyTextureToTexture: (from: unknown, to: unknown, size: unknown) => { log.push(["copy", from, to, size]); },
    };
    const device = {
        createSampler: () => ({}), createBindGroupLayout: (given: object) => given, createPipelineLayout: (given: object) => given, createShaderModule: (given: object) => given,
        createBindGroup: (given: object) => named("group", given), createRenderPipeline: (given: object) => named("pipeline", given),
        createBuffer: (given: { size: number }) => named("buffer", given),
        createTexture: ({ size: [width, height], format, sampleCount = 1 }: { size: [number, number]; format: string; sampleCount?: number }) => texture(width, height, format, sampleCount),
        queue: { writeBuffer: (_: unknown, at: number, values: Float32Array) => { places[at / 256] = [...values]; } },
    };
    const texture = (width: number, height: number, format = "rgba8unorm", sampleCount = 1) => {
        const thing = named("texture", { width, height, format, sampleCount, createView: (view: object) => ({ of: thing, ...view }) });
        return thing;
    };
    const passes = new OpenGLPasses(encoder as never, null, () => {});
    const values = (name: string) => log.filter(([first]) => first === name).map(([, ...rest]) => rest);
    return { log, device, passes, destroyed, places, texture, values, blitter: new OpenGLBlitter(device as never) };
}
const target = (given: Partial<PassTarget> = {}): PassTarget => ({
    colors: [{} as GPUTextureView], outputSet: 1, depthStencil: {} as GPUTextureView, format: "rgba8unorm", components: 15, guestW: 16, guestH: 16, scale: 1, renderW: 16, renderH: 16,
    bottomUp: true, samples: 0, images: [], hasColor: true, hasDepthStencil: true, ...given,
});
const source = (texture: object, given: Partial<BlitSource> = {}): BlitSource =>
    ({ texture: texture as GPUTexture, mipLevel: 0, side: 0, width: 16, height: 16, scale: 1, samples: 0, bottomUp: true, mustCopy: false, ...given });
function record(mask: number, from: readonly number[], to: readonly number[], flags = 0, scissor: readonly number[] = [0, 0, 0, 0]): Int32Array {
    const I = new Int32Array(CMD_I32);
    I[CI_BLIT_MASK] = mask;
    I[CI_BLIT_FLAGS] = flags;
    I.set([...from, ...to], CI_BLIT_FROM);
    I.set(scissor, CI_SCISSOR_X);
    return I;
}

test("the place of a texel follows sizes, directions and scales on both sides", () => {
    const image = (size: number) => ({ size, scale: 1, reversed: false }), window = (size: number, scale = 1) => ({ size, scale, reversed: true });
    const at = ([factor, offset]: [number, number], position: number): number => position * factor + offset;
    const same = texelPlace(image(16), image(16), 2, 6, 10, 14), half = texelPlace(image(16), image(16), 0, 16, 8, 0);
    expect([at(same, 10.5), at(same, 13.5)]).toEqual([2.5, 5.5]);
    expect([at(half, 0.5), at(half, 7.5)]).toEqual([15, 1]);
    // The lowest row of the window is its last, and row 0 of an image.
    const out = texelPlace(image(16), window(64), 0, 16, 0, 16), into = texelPlace(window(64, 2), image(16), 0, 16, 0, 16);
    expect([at(out, 0.5), at(into, 127.5)]).toEqual([63.5, 0.25]);
});

test("one draw brings the colours, one the depth, and nine the stencil values", () => {
    const { passes, blitter, texture, values, log } = recorder(), into = target({ components: 5 }), color = texture(16, 16), depth = texture(16, 16, "depth24plus-stencil8");
    const asked: BlitPart[] = [];
    blitter.blit(passes, into, record(COLOR | DEPTH | STENCIL, [0, 0, 16, 16], [0, 0, 16, 16]), 0, part => { asked.push(part); return source(part === BlitPart.COLOR ? color : depth); });
    expect(asked).toEqual([BlitPart.COLOR, BlitPart.DEPTH]);
    expect([values("pass").length, values("draw").length]).toEqual([1, 11]);
    const pipelines = values("setPipeline").map(([pipeline]) => pipeline as unknown as GPURenderPipelineDescriptor);
    const writes = pipelines.map(({ fragment, depthStencil }) => [[...fragment!.targets][0]!.writeMask, depthStencil!.depthWriteEnabled, depthStencil!.stencilWriteMask]);
    // The components of the image, then depth alone, then all bits of the stencil value and one after the other.
    expect(writes).toEqual([[5, false, 0], [0, true, 0], [0, false, 255], ...[1, 2, 4, 8, 16, 32, 64, 128].map(bit => [0, false, bit])]);
    expect(values("setStencilReference")).toEqual([[0], [255]]);
    // The second time nothing is made again.
    const before = log.length;
    blitter.blit(passes, into, record(COLOR | DEPTH | STENCIL, [0, 0, 16, 16], [0, 0, 16, 16]), 0, part => source(part === BlitPart.COLOR ? color : depth));
    expect(values("setPipeline").slice(11)).toEqual(values("setPipeline").slice(0, 11));
    expect(new Set(values("setBindGroup").map(([, group]) => group)).size).toBe(3);
    expect(log.slice(before).some(([name]) => name === "pass" || name === "copy")).toBe(false);
});

test("a blit touches its rectangle inside the target and the scissor box, and has uniforms of its own", () => {
    const { passes, blitter, texture, values, places } = recorder(), color = texture(16, 16);
    const blit = (into: PassTarget, ...given: Parameters<typeof record>): void => blitter.blit(passes, into, record(...given), 0, () => source(color));
    blit(target(), COLOR, [0, 0, 16, 16], [12, 4, -4, 12]);
    blit(target(), COLOR, [0, 0, 16, 16], [0, 0, 16, 16], BLIT_SCISSOR, [3, 2, 40, 5]);
    // In the window the lowest row is the last one.
    blit(target({ bottomUp: false, scale: 2, renderW: 32, renderH: 32 }), COLOR, [0, 0, 4, 4], [1, 1, 5, 5], BLIT_LINEAR);
    blit(target(), COLOR, [0, 0, 16, 16], [16, 0, 32, 16]);
    blit(target(), COLOR, [0, 0, 16, 16], [0, 0, 16, 16], BLIT_SCISSOR, [16, 0, 4, 4]);
    expect(values("setScissorRect")).toEqual([[0, 4, 12, 8], [3, 2, 13, 5], [2, 22, 8, 8]]);
    expect(values("setBindGroup").map(([, , offsets]) => offsets)).toEqual([[0], [256], [512]]);
    expect(places.map(place => [...place].slice(0, 6))).toEqual([[-1, 2, 12, -8, 16, 16], [1, 1, 0, 0, 16, 16], [0.5, -0.5, -1, 15, 16, 16]]);
});

test("an image of glPixelZoom gives its pixels no texel from beside it", () => {
    const { passes, blitter, texture, places } = recorder(), window = target({ bottomUp: false, scale: 2, renderW: 32, renderH: 32 }), covered = [3, 5, 7, 9];
    const blit = (from: BlitSource, corners: number[], zoomed?: number[]): void => blitter.blit(passes, window, record(COLOR, corners, covered), 0, () => from, zoomed);
    blit(source(texture(4, 4), { width: 4, height: 4 }), [0, 0, 4, 4], [3, 5.25, 7, 9.25]);
    blit(source(texture(32, 32), { scale: 2, bottomUp: false }), [2, 3, 6, 5], [3, 5.25, 7, 9.25]);
    blit(source(texture(4, 4), { width: 4, height: 4 }), [0, 0, 4, 4]);
    expect(places.map(place => [...place].slice(6))).toEqual([[0.25, 0.25, 3.75, 3.75], [4.25, 22.25, 11.75, 25.75], [-1e6, -1e6, 1e6, 1e6]]);
});

test("what the pass writes to is copied first, and the copy is kept for the next one of its size", () => {
    const { passes, blitter, texture, values, log, destroyed } = recorder(), color = texture(32, 32), small = texture(8, 8);
    const blit = (from: BlitSource): void => blitter.blit(passes, target(), record(COLOR, [0, 0, 8, 8], [8, 8, 16, 16]), 0, () => from);
    blit(source(color, { mipLevel: 1, side: 2, mustCopy: true }));
    blit(source(color, { mipLevel: 1, side: 2, mustCopy: true }));
    const copies = values("copy") as unknown as [{ mipLevel: number; origin: object }, { texture: object }, number[]][];
    expect(copies.map(([{ mipLevel, origin }, , size]) => [mipLevel, origin, size])).toEqual(Array(2).fill([1, { x: 0, y: 0, z: 2 }, [16, 16]]));
    expect(copies[0][1].texture).toBe(copies[1][1].texture);
    expect(log.filter(([name]) => ["pass", "copy", "draw", "end"].includes(name)).map(([name]) => name)).toEqual(["copy", "pass", "draw", "end", "copy", "pass", "draw"]);
    // One of another size takes its place, and the old one stays until the batch is over.
    blit(source(small, { width: 8, height: 8, mustCopy: true }));
    expect(destroyed).toEqual([]);
    blitter.begin();
    expect(destroyed).toEqual([copies[0][1].texture]);
});

test("more blits than there is room for go into another buffer, and the old one stays for the batch", () => {
    const { passes, blitter, texture, values, destroyed } = recorder(), color = texture(16, 16);
    for (let k = 0; k < 17; k++) blitter.blit(passes, target(), record(COLOR, [0, 0, 1, 1], [0, 0, 1, 1]), 0, () => source(color));
    const groups = (values("setBindGroup") as [unknown, unknown, number[]][]).map(([, group, [at]]) => [(group as { entries: { resource: { buffer?: { size: number } } }[] }).entries[0].resource.buffer!.size, at]);
    expect([groups[0], groups[15], groups[16]]).toEqual([[4096, 0], [4096, 15 * 256], [8192, 0]]);
    expect(destroyed).toEqual([]);
    blitter.begin();
    expect(destroyed.map(buffer => (buffer as { size: number }).size)).toEqual([4096]);
});

const validator = probeOfflineWgslValidator();
test.skipIf(!validator.available)("every shader is valid", () => {
    for (const part of [BlitPart.COLOR, BlitPart.DEPTH, BlitPart.STENCIL]) for (const from of [0, 4]) for (const to of [0, 4]) {
        for (const linear of part === BlitPart.COLOR && !from ? [false, true] : [false]) {
            const shape = { part, linear, from, to, outputs: 2 };
            expect({ shape, ...validateWgslOffline(blitShader(shape), validator) }).toMatchObject({ shape, status: "passed" });
        }
    }
});

test("samples are averaged for one, given to each other between two, and a target has as many as its pipeline", () => {
    const { passes, blitter, texture, values } = recorder(), several = source(texture(16, 16, "rgba8unorm", 4), { samples: 4 }), one = source(texture(16, 16));
    const blit = (from: BlitSource, samples: number): void => blitter.blit(passes, target({ samples }), record(COLOR, [0, 0, 16, 16], [0, 0, 16, 16], BLIT_LINEAR), 0, () => from);
    blit(several, 0);
    blit(several, 4);
    blit(one, 4);
    const made = values("setPipeline").map(([pipeline]) => pipeline as unknown as { multisample: GPUMultisampleState; fragment: { module: { code: string } } });
    expect(made.map(({ multisample }) => multisample.count)).toEqual([1, 4, 4]);
    expect(made.map(({ fragment: { module: { code } } }) => [code.match(/textureLoad/g)?.length ?? 0, code.includes("sample_index"), code.includes("textureSampleLevel")]))
        .toEqual([[4, false, false], [1, true, false], [0, false, true]]);
});
