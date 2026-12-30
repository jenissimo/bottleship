import { expect, test } from "bun:test";
import { canSample, OpenGLPasses, unit, type PassClear, type PassTarget } from "../../src/worker/backends/webgpu/opengl/opengl-passes";

const clearing = (given: Partial<PassClear>): PassClear => ({ components: 0, color: { r: 0.25, g: 1, b: 0.75, a: 0.5 }, depth: null, stencil: null, ...given });

function recorder() {
    const log: (GPURenderPassDescriptor | string)[] = [];
    const encoder = { beginRenderPass: (descriptor: GPURenderPassDescriptor) => { log.push(descriptor); return { end: () => { log.push("end"); } }; } };
    let begun = 0;
    const passes = new OpenGLPasses(encoder as never, null, () => { begun++; });
    /** What a pass did with colour, depth and stencil at its beginning. */
    const loads = () => log.filter(entry => typeof entry !== "string").map(({ colorAttachments, depthStencilAttachment: other }) =>
        [...[...colorAttachments].map(color => color!.loadOp), other?.depthLoadOp, other?.stencilLoadOp]);
    return { log, passes, loads, begun: () => begun };
}
const image = (given: Partial<PassTarget> = {}): PassTarget => ({
    colors: [{} as GPUTextureView], outputSet: 1, depthStencil: {} as GPUTextureView, format: "rgba8unorm", components: 15, guestW: 4, guestH: 4, scale: 1, renderW: 4, renderH: 4,
    bottomUp: true, samples: 0, images: [], hasColor: true, hasDepthStencil: true, ...given,
});

test("draws to one target share a pass, which ends for commands in between and for another target", () => {
    const { log, passes, begun } = recorder(), first = image(), second = image();
    passes.use(first);
    expect(passes.begin(first)).toBe(passes.begin(first));
    passes.open();
    passes.open();
    passes.begin(first);
    passes.use(second);
    passes.begin(second);
    passes.end();
    expect(log.map(entry => typeof entry === "string" ? entry : "begin")).toEqual(["begin", "end", "begin", "end", "begin", "end"]);
    expect(begun()).toBe(3);
});

test("the first pass of a target that has nothing begins with black and the farthest depth, the next one keeps what is there", () => {
    const { log, passes, loads } = recorder(), window = image({ hasColor: false, hasDepthStencil: false });
    passes.use(window);
    passes.begin(window);
    passes.open();
    passes.begin(window);
    expect(loads()).toEqual([["clear", "clear", "clear"], ["load", "load", "load"]]);
    const [{ colorAttachments: [color], depthStencilAttachment }] = log as [{ colorAttachments: GPURenderPassColorAttachment[]; depthStencilAttachment: GPURenderPassDepthStencilAttachment }];
    expect([color.clearValue, depthStencilAttachment.depthClearValue, depthStencilAttachment.stencilClearValue]).toEqual([{ r: 0, g: 0, b: 0, a: 1 }, 1, 0]);
});

test("a target gets what a pass begins with when a command reads it before any draw, and only then", () => {
    const { log, passes, loads, begun } = recorder(), window = image({ hasColor: false, hasDepthStencil: false }), other = image();
    passes.use(other);
    passes.begin(other);
    passes.fill(window);
    passes.fill(window);
    passes.begin(other);
    expect(loads()).toEqual([["load", "load", "load"], ["clear", "clear", "clear"], ["load", "load", "load"]]);
    expect(log.filter(entry => entry === "end").length).toBe(2);
    expect([passes.target, window.hasColor, window.hasDepthStencil, begun()]).toEqual([other, true, true, 2]);
});

test("a clear touches the buffers and outputs it names, and components that the image has", () => {
    const { log, passes, loads } = recorder();
    // Two outputs: red and green, then alpha alone.
    passes.use(image({ colors: [{}, {}] as GPUTextureView[], components: 3 | 8 << 4 }));
    passes.clear(clearing({ components: 3 | 8 << 4 }));
    passes.clear(clearing({ depth: 0.5 }));
    passes.clear(clearing({ stencil: 7 }));
    passes.clear(clearing({ components: 8 << 4 }));
    expect(loads()).toEqual([["clear", "clear", "load", "load"], ["load", "load", "clear", "load"], ["load", "load", "load", "clear"], ["load", "clear", "load", "load"]]);
    const [colors, , depth, , stencil] = log as GPURenderPassDescriptor[];
    expect([...colors.colorAttachments].map(color => color!.clearValue)).toEqual([{ r: 0.25, g: 1, b: 0, a: 1 }, { r: 0, g: 0, b: 0, a: 0.5 }]);
    expect([depth.depthStencilAttachment!.depthClearValue, stencil.depthStencilAttachment!.stencilClearValue]).toEqual([0.5, 7]);
});

test("a target without colours or without depth has a pass without them, and no target has none", () => {
    const { log, passes, loads } = recorder();
    passes.clear(clearing({ components: 15 }));
    expect(log).toEqual([]);
    passes.use(image({ colors: [] }));
    passes.clear(clearing({ components: 15, depth: 0 }));
    passes.use(image({ depthStencil: null }));
    passes.clear(clearing({ components: 15, depth: 0 }));
    expect(loads()).toEqual([["clear", "load"], ["clear", undefined, undefined]]);
});

test("the draws after a clear are in the pass that it began", () => {
    const { log, passes, begun } = recorder(), target = image();
    passes.use(target);
    passes.begin(target);
    passes.clear(clearing({ components: 15 }));
    passes.begin(target);
    passes.end();
    expect(log.map(entry => typeof entry === "string" ? entry : "begin")).toEqual(["begin", "end", "begin", "end"]);
    expect(begun()).toBe(2);
});

test("images are looked for when a command needs them, and again after their texture has moved", () => {
    const { log, passes } = recorder(), images = image({ images: [5, 0] });
    let looked = 0;
    passes.use(() => { looked++; return images; });
    passes.moved(5);
    passes.open();
    expect(looked).toBe(0);
    passes.clear(clearing({ components: 15 }));
    passes.moved(6);
    expect([passes.target, looked, log.length]).toEqual([images, 1, 1]);
    passes.moved(5);
    expect([looked, log.at(-1)]).toEqual([1, "end"]);
    expect([passes.target, passes.target, looked]).toEqual([images, images, 2]);
    // What was not there can be there now.
    passes.use(() => { looked++; return null; });
    expect(passes.target).toBeNull();
    passes.moved(6);
    expect([passes.target, looked]).toEqual([null, 4]);
    // The window does not move.
    passes.use(images);
    passes.begin(images);
    passes.moved(5);
    expect([passes.target, looked, log.at(-1)]).toEqual([images, 4, log[2]]);
});

test("a buffer of numbers from 0 to 1 takes others at its ends, and 0 for what is no number", () => {
    expect([-1, -0, 0, 0.25, 1, 7, Infinity, -Infinity, NaN].map(unit)).toEqual([0, 0, 0, 0.25, 1, 1, 1, 0, 0]);
});

test("a texture can be sampled unless one of the images in its view is drawn to", () => {
    // Level 1 of texture 5, and side 3 of texture 6.
    const target = image({ images: [5, 1, 6, 3] }), view = (from: number, to: number) => ({ from, to }) as never;
    expect([canSample(target, 5, view(0, 1)), canSample(target, 5, view(0, 2)), canSample(target, 5, view(2, 4))]).toEqual([true, false, true]);
    expect([canSample(target, 6, view(0, 6)), canSample(target, 7, view(0, 6)), canSample(image(), 5, view(0, 9))]).toEqual([false, true, true]);
});
