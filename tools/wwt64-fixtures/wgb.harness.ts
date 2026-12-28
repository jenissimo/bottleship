import assert from "node:assert/strict";
import { closeHarnessConnection, harness } from "../harness";
import { progress, untilProgress } from "../tests/helpers/progress-wait";
import type { Win64Process } from "../../src/worker/wwt/win64/process";
import { traceInput, variants, verifyIndexedPixels } from "./fixture";

const { PNG } = require("pngjs") as {
    PNG: { sync: { read(data: Buffer): { width: number; height: number; data: Buffer } } };
};

type Status = ReturnType<Win64Process["status"]>;
type Run = ReturnType<typeof harness>;
const root = process.env.BS_WIN64_FIXTURES || "G:/playable/astra64";
const output = "logs/" + (process.env.BS_TAB || "wwt64");
const selection = process.argv.slice(2);
const apis = { d3d10: 100, d3d10_1: 101, d3d11: 110 };
let reload = true;

async function checked(chain: Run) {
    const result = await chain.run();
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    return result.named;
}
async function status() {
    const state = (await checked(harness().call("win64"))).win64 as Status;
    assert.equal(state?.architecture, "amd64", "Expected the worker's Win64 process");
    assert.equal(state.fault, null, JSON.stringify(state));
    return state;
}
async function waitFor(label: string, accepts: (s: Status) => boolean) {
    let state = await status();
    await untilProgress(async () => {
        if (accepts(state)) return true;
        assert(!state.ended, JSON.stringify(state));
        state = await status();
        return accepts(state);
    }, label, progress("presents, input and exit", () => [state.gpu.presents, state.desktop.keyDowns, state.ended]));
    return state;
}
async function open(name: string) {
    await checked(harness().openWgb(`${root}/${name}.wgb`, { reload }));
    reload = false;
}

async function switchI386() {
    await open("i386");
    let slices = 0;
    await untilProgress(async () => {
        const state = await checked(harness().call("win64").call("exitOutcome"));
        assert(state.win64 == null, "Win64 timer survived a PE32 launch");
        const exit = state.exitOutcome as { exited: boolean; crashed: boolean; outcome?: { exitCode: number } };
        if (!exit.exited) {
            const snapshot = (await checked(harness().report())).report as { cpu?: { eip: number } };
            slices = snapshot.cpu?.eip ?? 0;
            return false;
        }
        assert(!exit.crashed, JSON.stringify(exit));
        assert.equal(exit.outcome?.exitCode, 0, JSON.stringify(exit));
        console.log(JSON.stringify({ name: "i386", exitCode: exit.outcome.exitCode }));
        return true;
    }, "PE32 exit", progress("i386 guest EIP", () => slices));
}

async function run(name: string, variant: keyof typeof apis) {
    await open(name);
    const game = name.startsWith("game-"), indexed = name.startsWith("indexed-");
    const start = await waitFor("first Win64 frame", s => s.gpu.presents >= 1);
    assert.equal(start.gpu.api, apis[variant]);
    assert.equal(start.desktop.windowsCreated, 1);
    const paused = (await checked(harness().pause().call("win64"))).win64 as Status;
    assert(paused.paused);
    const snap = async (source: "layer" | "screen") => {
        const shot = (await checked(harness().shot({ source }))).shot as { source: string; base64: string };
        assert.equal(shot.source, source);
        const data = Buffer.from(shot.base64, "base64");
        await Bun.write(`${output}/${name}-${source}.png`, data);
        return PNG.sync.read(data);
    };
    const layer = await snap("layer");
    assert.deepEqual([layer.width, layer.height], [64, 64]);
    if (indexed) verifyIndexedPixels(layer.data, name);
    if (!game) {
        const file = indexed ? name : variant;
        const native = await Bun.file(import.meta.dir + "/out/" + file + ".trace").bytes();
        const expected = traceInput(native, 0).pixels;
        assert.equal(Buffer.compare(layer.data, expected), 0, `${name} differs from native Windows`);
    }
    const screen = await snap("screen");
    const colors = new Set(new Uint32Array(screen.data.buffer, screen.data.byteOffset, screen.width * screen.height));
    assert(colors.size > 2, "Empty composite");
    if (indexed) {
        const resize = async (width: number, height: number) => {
            // Queue the capture immediately after the resize on the same port.
            // Between CDP calls the host ResizeObserver can restore the layout size.
            const result = await checked(harness().evalPage(`(() => {
                window.worker.postMessage({type:'resize',width:${width},height:${height}});
                return window.__BS__.harness.shot({source:'screen'});
            })()`));
            const shot = result.evalPage as { base64: string; source: string };
            assert.equal(shot.source, "screen");
            const image = PNG.sync.read(Buffer.from(shot.base64, "base64"));
            assert.deepEqual([image.width, image.height], [width, height]);
            return image;
        };
        try {
            const resized = await resize(320, 256);
            assert(new Set(new Uint32Array(resized.data.buffer, resized.data.byteOffset, 320 * 256)).size > 2);
        } finally {
            const restored = await resize(screen.width, screen.height);
            assert.equal(Buffer.compare(restored.data, screen.data), 0);
        }
    }
    const parked = await status();
    const report = (await checked(harness().report())).report as { win64: Status; cpu: unknown };
    assert.equal(report.cpu, null, "An i386 register file was reported for AMD64");
    assert.equal(report.win64.rsp, parked.rsp);
    assert(report.win64.lastThunks.length > 0);
    assert.equal(parked.slices, paused.slices, "Guest ran while paused");
    assert.equal(parked.gpu.presents, paused.gpu.presents);
    assert.equal(parked.rsp, paused.rsp);
    await checked(harness().resume().key(39));
    const moved = await waitFor("keyboard down/up and resumed frame", s =>
        s.desktop.keyDowns > parked.desktop.keyDowns && s.desktop.keyUps > parked.desktop.keyUps &&
        (!game || s.gpu.presents > parked.gpu.presents));
    assert(moved.slices > parked.slices);
    await checked(harness().key(27));
    const end = await waitFor("Escape exits", s => s.ended);
    assert.equal(end.exitCode, 0, JSON.stringify(end));
    assert.equal(end.com.liveObjects, 0);
    assert.equal(end.com.created, end.com.released);
    assert.equal(end.com.invalidCalls, 0);
    assert.equal(end.com.draws, end.gpu.submittedDraws);
    assert.equal(end.com.draws, end.gpu.presents);
    assert.equal(end.com.presents, end.gpu.presents);
    if (!game) assert.equal(end.gpu.presents, 1);
    if (indexed) {
        assert.equal(end.gpu.indices, 12);
        assert.equal(end.gpu.indexedDraws, 1);
        assert.equal(end.com.depthClears, 1);
    }
    console.log(JSON.stringify({ name, screen: [screen.width, screen.height], ...end }));
}

try {
    const names = variants.flatMap(v => ["triangle", "indexed", "game"].map(type => [type + "-" + v, v] as const));
    for (const filter of selection) assert(["callbacks", "switch"].includes(filter) || names.some(([n]) => n === filter), filter);
    for (const [name, api] of names) if (!selection.length || selection.includes(name)) await run(name, api);
    if (selection.includes("switch")) {
        await run("indexed-d3d11", "d3d11");
        await switchI386();
        await run("game-d3d10", "d3d10");
    }
    if (selection.includes("callbacks")) {
        await open("callbacks");
        const end = await waitFor("callback test exits", s => s.ended);
        assert.equal(end.exitCode, 0, JSON.stringify(end));
        assert.equal(end.desktop.sleeps, 2);
        assert.equal(end.desktop.callbacks, 5);
        assert(!end.modules.some(m => m.name === "d3d10_1.dll"), "FreeLibrary left an active module");
        console.log(JSON.stringify({ name: "callbacks", ...end }));
    }
} catch (error) {
    const report = await harness().report().call("win64").run().catch(String);
    await Bun.write(output + "/win64-failure.json", JSON.stringify(report, null, 2));
    await harness().pause().run().catch(() => {});
    throw error;
} finally {
    closeHarnessConnection();
}
