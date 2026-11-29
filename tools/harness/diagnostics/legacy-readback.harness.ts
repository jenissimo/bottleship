/**
 * Exercise reads of pending GL and Glide work inside live game contexts.
 * Set OpenGL and Glide bundle paths via OPENGL_WGB and GLIDE_WGB. Run against one
 * dedicated harness tab. The selected games must reach GL and Glide by frame 180.
 * Set LEGACY_RENDER_WORKER=1 to require frames and readbacks from the shared worker.
 */
import { closeHarnessConnection, harness } from "../../harness";

const glProbe = `
    const process = System.getInstance().process;
    const gl = process.getModule("opengl32");
    const invoke = (name, args) => gl.exports[name]({}, process.getCurrentMemory(), args);
    const ptr = process.memory.alloc(16, "HEAP", "rw", 16);
    const sample = async (r, g, b) => {
        invoke("glClearColor", [r, g, b, 0x3f800000]);
        invoke("glClear", [0x4000]);
        await invoke("glReadPixels", [0, 0, 1, 1, 0x1908, 0x1401, ptr]);
        return Array.from(process.getCurrentMemory().slice(ptr, ptr + 4));
    };
    try {
        const before = gl.getFrameSnapshot().presents;
        const executor = gl.getContext().executor;
        const transportBefore = executor.getTransportStats?.();
        invoke("glDisable", [0x0c11]);
        const first = await sample(0, 0x3f800000, 0);
        const second = await sample(0, 0, 0x3f800000);
        return { first, second, before, after: gl.getFrameSnapshot().presents, ok: true,
            transportBefore, transportAfter: executor.getTransportStats?.() };
    } finally {
        process.memory.free(ptr);
    }
`;

const glideProbe = `
    const process = System.getInstance().process;
    const glide = process.getModule("glide2x");
    const invoke = (name, args) => glide.exports[name]({}, process.getCurrentMemory(), args);
    const resume = value => typeof value === "number" ? value : value.resumeOnOwner?.({}) ?? value.value;
    const ptr = process.memory.alloc(64, "HEAP", "rw", 16);
    const bytes = (addr, size) => process.getCurrentMemory().slice(addr, addr + size);
    try {
        const before = glide.getFrameSnapshot().presents;
        const executor = glide.context.executor;
        const transportBefore = executor.getTransportStats?.();
        invoke("_grBufferClear@12", [0xffffffff, 0xff, 0xffff]);
        // Lock the backbuffer for read in RGB565 format.
        const lock = resume(await invoke("_grLfbLock@24", [0, 1, 0, 0, 0, ptr]));
        if (lock !== 1) return { ok: false, lock };
        const pixels = new DataView(bytes(ptr + 4, 4).buffer).getUint32(0, true);
        const first = Array.from(bytes(pixels, 2));
        const unlock = invoke("_grLfbUnlock@8", [0, 1]);
        invoke("_grBufferClear@12", [0, 0xff, 0xffff]);
        const region = resume(await invoke("_grLfbReadRegion@28", [1, 0, 0, 1, 1, 4, ptr + 32]));
        const second = Array.from(bytes(ptr + 32, 2));
        return { first, second, before, after: glide.getFrameSnapshot().presents,
            ok: unlock === 1 && region === 1, unlock, region,
            transportBefore, transportAfter: executor.getTransportStats?.(), metrics: executor.getMetrics() };
    } finally {
        process.memory.free(ptr);
    }
`;

type Transport = { frames: number; reads: number };
type Sample = { first: number[]; second: number[]; before: number; after: number; ok: boolean;
    transportBefore?: Transport; transportAfter?: Transport };
type Counters = Record<string, number>;

const remote = process.env.LEGACY_RENDER_WORKER === "1";
const cases = [
    { presenter: "opengl", flag: "__openglRenderWorker", path: process.env.OPENGL_WGB, counter: "openglReadPixels",
        probe: glProbe, first: "0,255,0,255", second: "0,0,255,255" },
    { presenter: "glide", flag: "__glideRenderWorker", path: process.env.GLIDE_WGB, counter: "glideLfbReadback",
        probe: glideProbe, first: "255,255", second: "0,0" },
];
if (cases.some(test => !test.path)) {
    throw new Error("Set OPENGL_WGB to Quake II and GLIDE_WGB to Carmageddon II");
}

try {
    for (const test of cases) {
        const result = await harness().reload()
            .call("setWorkerFlag", test.flag, remote)
            .call("setWorkerFlag", "__glideBackBufferReadback", test.presenter === "glide")
            .openWgb(test.path!, { reload: false }).tickFrames(180, { park: true })
            .state(["screen"]).call("legacyReadbackCensus")
            .call("evalWorker", test.probe).call("legacyReadbackCensus").pause().run();
        const before = result.steps.find(step => step.cmd === "legacyReadbackCensus")?.result as Counters | undefined;
        const after = result.named.legacyReadbackCensus as Counters | undefined;
        const state = result.named.state as { screen?: { presenter?: string } } | undefined;
        const sample = result.named.evalWorker as Sample | undefined;
        const reads = (after?.[test.counter] ?? NaN) - (before?.[test.counter] ?? NaN);
        console.log(JSON.stringify({ presenter: test.presenter, state, sample, reads,
            before, after, error: result.error }));
        if (!result.ok || state?.screen?.presenter !== test.presenter || reads !== 2 ||
            !sample?.ok || sample.first.join() !== test.first || sample.second.join() !== test.second ||
            sample.before !== sample.after || (remote && (!sample.transportBefore?.frames ||
                sample.transportAfter?.reads !== sample.transportBefore.reads + 2))) {
            throw new Error(`${test.presenter}: expected two exact readbacks without presenting`);
        }
    }
} finally {
    await harness().call("setWorkerFlag", "__glideBackBufferReadback", null)
        .call("setWorkerFlag", "__glideRenderWorker", null)
        .call("setWorkerFlag", "__openglRenderWorker", null).run();
    closeHarnessConnection();
}
