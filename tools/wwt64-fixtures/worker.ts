import { WwtCompiler } from "../../src/worker/wwt/translator";
import { DxbcTranslator } from "../../src/worker/backends/d3d1x/translator";
import { D3D1xWebGpu } from "../../src/worker/backends/d3d1x/webgpu";
import {
    boot, isIndexed, pixelBytes, recordBytes, traceInput, variants, verifyIndexedPixels, verifyIndexedWork, verifyTranscript,
} from "./fixture";

async function read(path: string) {
    const result = await fetch(path, { cache: "no-store" });
    if (!result.ok || result.headers.get("content-type")?.includes("text/html")) {
        throw new Error(`Cannot load ${path}. Run the Win64 fixture build first.`);
    }
    return new Uint8Array(await result.arrayBuffer());
}

async function start(name: string, memory64?: boolean, high = false) {
    if (!variants.some(api => name === api || name === "game-" + api || name === "indexed-" + api || name === "resize-" + api)) {
        throw new Error("Unknown D3D variant");
    }
    const adapter = await navigator.gpu?.requestAdapter();
    if (!adapter) throw new Error("WebGPU adapter unavailable");
    const [compiler, shader, exe] = await Promise.all([
        WwtCompiler.load("/wwt-provider/wwt_abi11.wasm", "fast"),
        read("/wwt-dxbc.wasm"), read(`/tools/wwt64-fixtures/out/${name}.exe`),
    ]);
    const device = await adapter.requestDevice();
    const sink = new D3D1xWebGpu(device, new DxbcTranslator(new WebAssembly.Module(shader)));
    const run = boot(compiler, sink, exe, { memory64, guestMiB: high ? 4128 : 32 }, high ? 0x100400000n : undefined);
    const clearsPerFrame = name.startsWith("resize-") ? 2 : 1;
    if (high && (run.entry <= 0xffffffffn || run.machine.memory.thunkBase <= 0xffffffff)) {
        throw new Error("Expected code and host callbacks above 4 GiB");
    }
    let serial = 0;
    let error = "";
    device.onuncapturederror = e => { error = e.error.message; };
    device.lost.then(lost => { error = lost.message || "WebGPU device lost"; });
    async function render(keys: number) {
        device.pushErrorScope("validation");
        try {
            const state = run.frame(keys, clearsPerFrame);
            const pixels = await sink.readback();
            if (++serial !== sink.stats.presents || serial !== sink.stats.draws ||
                serial !== sink.stats.submittedDraws || pixels.length !== pixelBytes) {
                throw new Error(`Frame ${serial}, unexpected GPU work ${JSON.stringify(sink.stats)}`);
            }
            return { state, pixels };
        } finally {
            const validation = await device.popErrorScope();
            if (validation || error) throw new Error(validation?.message || error);
        }
    }
    return { ...run, device, sink, render };
}

let active: Awaited<ReturnType<typeof start>> | undefined;
async function verifyLoss() {
    // This worker owns a private device. Never destroy the emulator's shared WebGPU device.
    const { device, sink, render } = await start("indexed-d3d11");
    try {
        const { pixels } = await render(0);
        verifyIndexedPixels(pixels, "pre-loss");
        let notifications = 0;
        sink.onFailure = () => { ++notifications; };
        device.destroy();
        const info = await device.lost;
        const hr = sink.present({ api: 110, width: 64, height: 64, format: 28 }, 0, 0);
        const failed = await sink.whenValidated().then(() => false, () => true);
        if (!failed || notifications !== 1 || sink.currentTexture || sink.stats.presents !== 1 || hr !== 0x887a0005) {
            throw new Error("Lost WebGPU device reported a successful or repeated presentation");
        }
        return { reason: info.reason, hr: "0x" + hr.toString(16), notifications, presents: sink.stats.presents };
    } finally {
        sink.dispose();
        device.destroy();
    }
}
async function verify(name: string, memory64?: boolean, high = false) {
    const trace = await read(`/tools/wwt64-fixtures/out/${name}.trace`);
    const frames = trace.length / recordBytes;
    if (!Number.isInteger(frames) || !frames) throw new Error("Incomplete native reference");
    const run = await start(name, memory64, high);
    const indexed = isIndexed(name);
    let indexedPixelsPerFrame: ReturnType<typeof verifyIndexedPixels> | undefined;
    let changedChannels = 0, maxError = 0, vertices = 0;
    try {
        for (let index = 0; index < frames; ++index) {
            const reference = traceInput(trace, index);
            const { state, pixels } = await run.render(reference.keys);
            reference.check(state);
            vertices += indexed ? 12 : name.startsWith("game-") ? state[6] : 3;
            if (indexed) {
                verifyIndexedWork(name, index + 1, run.com, run.sink.stats.indexedDraws, run.sink.stats.indices);
                indexedPixelsPerFrame = verifyIndexedPixels(pixels, `${name} WebGPU frame ${index}`);
            }
            for (let i = 0; i < pixels.length; ++i) {
                const delta = Math.abs(pixels[i] - reference.pixels[i]);
                if (!delta) continue;
                ++changedChannels;
                maxError = Math.max(maxError, delta);
                if (delta > 1) {
                    throw new Error(`${name} frame ${index}, byte ${i}: WebGPU ${pixels[i]}, Windows ${reference.pixels[i]}`);
                }
            }
        }
        if (run.sink.stats.vertices !== vertices || run.sink.stats.pipelines !== 1) {
            throw new Error(`Unexpected pipeline work ${JSON.stringify(run.sink.stats)}`);
        }
        verifyTranscript(name, trace, run.sink.stats.vertices);
        return { name, memory64: run.machine.memory64, entry: "0x" + run.entry.toString(16), frames, changedChannels, maxError,
            ...(indexed && { clears: run.com.clears, depthClears: run.com.depthClears, indexedPixelsPerFrame }),
            ...(name.startsWith("resize-") && { resizes: run.com.resizes, resizeFailures: run.com.resizeFailures }),
            ...run.machine.stats, ...run.sink.stats, releases: run.com.released };
    } finally {
        run.sink.dispose();
        run.device.destroy();
    }
}

self.onmessage = async ({ data }) => {
    try {
        if (data.cmd === "loss") {
            self.postMessage({ result: await verifyLoss() });
        } else if (data.cmd === "verify") {
            self.postMessage({ result: await verify(data.name, data.memory64, data.high) });
        } else if (data.cmd === "open") {
            active = await start(data.name);
            self.postMessage({ result: true });
        } else if (data.cmd === "frame" && active) {
            const result = await active.render(data.keys);
            self.postMessage({ result }, { transfer: [result.pixels.buffer] });
        } else {
            throw new Error("No running guest");
        }
    } catch (error) {
        self.postMessage({ error: error instanceof Error ? error.stack ?? error.message : String(error) });
    }
};
