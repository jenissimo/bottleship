import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { cpus } from "node:os";
import { closeHarnessConnection, harness } from "../harness";
import type { Win64Process } from "../../src/worker/wwt/win64/process";

type Status = ReturnType<Win64Process["status"]>;
type Sample = { timer: boolean; start: Status; end: Status; raw: number[] };

const mode = process.argv[2];
const bundle = process.argv[3];
if (!bundle || (mode !== "vsync" && mode !== "open")) {
    throw new Error("Expected vsync or open followed by the path to the unmodified test world WGB");
}
const output = "logs/" + (process.env.BS_TAB || "wwt64") + "/queue/" + mode;
const config = { warm: 240, count: mode === "vsync" ? 600 : 6000, draws: 25, indices: 3066 };
const until = config.warm + config.count;
const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

function sourceHash() {
    const hash = createHash("sha256");
    const paths = readdirSync("src", { recursive: true }).map(String).filter(x => /\.tsx?$/.test(x)).sort();
    for (const path of paths) hash.update(path).update(sha("src/" + path));
    return hash.digest("hex");
}

const runtime = {
    source: sourceHash(), wwt: sha("public/wwt-provider/wwt_abi11.wasm"), dxbc: sha("public/wwt-dxbc.wasm"),
    cpu: cpus()[0].model, config, configHash: createHash("sha256").update(JSON.stringify(config)).digest("hex"),
};

async function checked(chain: ReturnType<typeof harness>) {
    const result = await chain.run();
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    return result.named;
}

// The worker may present again before the next CDP request. Sample at exact serials
// and read the same timestamps as RenderService, including intervals outside its ring.
const collect = `
    const system = System.getInstance(), render = system.services.render, guest = system.guests.amd64;
    if (!guest || render.getPresentSerial() >= ${config.warm}) throw new Error("Missed warmup");
    const original = render.notifyPresent;
    const sample = state.sample = { timer: !!globalThis.__win64TimerYield };
    const times = new Float64Array(${config.count});
    let previous = 0;
    render.notifyPresent = function(kind) {
        original.call(this, kind);
        const i = this.getPresentSerial() - ${config.warm};
        if (i < 0) return;
        if (i === 0) sample.start = guest.status();
        else times[i-1] = this.flipLastMs - previous;
        previous = this.flipLastMs;
        if (i === times.length) {
            sample.end = guest.status();
            sample.raw = Array.from(times);
            this.notifyPresent = original;
        }
    };
    return sample.timer;
`;

function checkBoundary(s: Status, serial: number) {
    assert(s && !s.fault && !s.ended && s.memory64 && s.gpu.api === 110);
    assert.equal(s.unresolved.length, 0);
    assert.equal(s.com.invalidCalls, 0);
    // COM updates its Present counter when notifyPresent returns.
    assert.equal(s.com.presents + 1, serial);
    assert.equal(s.gpu.presents, serial);
    assert.equal(s.gpu.submittedDraws, serial * config.draws);
    assert.equal(s.com.draws, serial * config.draws);
    assert.equal(s.gpu.draws, serial * config.draws);
    assert.equal(s.gpu.indices, serial * config.indices);
}

async function windowSample(timer: boolean, index: number) {
    const key = mode + "-" + index + (timer ? "-timer" : "-post");
    const reset = await checked(harness().call("resetWorkerFlags"));
    assert((reset.resetWorkerFlags as { clearedStorage: boolean }).clearedStorage);
    await checked(harness().setWorkerFlag("__win64TimerYield", timer));
    const boot = await checked(harness().clearModals().openWgb(bundle).tickFrames(30).evalPage("navigator.userAgent"));
    assert.equal((await checked(harness().call("evalWorker", collect))).evalWorker, timer);
    const result = await checked(harness().tickFrames(until).call("evalWorker", "return state.sample").pause());
    const sample = result.evalWorker as Sample;
    await Bun.write(output + "/" + key + ".json", JSON.stringify({
        key, mode, bundle: sha(bundle), runtime, ua: boot.evalPage, ...sample,
    }, null, 2));
    checkBoundary(sample.start, config.warm);
    checkBoundary(sample.end, until);
    const { raw, start, end } = sample;
    assert.equal(raw.length, config.count);
    assert(raw.every(ms => ms > 0 && Number.isFinite(ms)));
    const sorted = raw.slice().sort((a, b) => a - b);
    const percentile = (p: number) => sorted[Math.ceil(p * sorted.length) - 1];
    const fps = raw.length * 1000 / raw.reduce((a, b) => a + b, 0);
    const row = { key, mode, timer, fps, median: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99),
        max: sorted.at(-1), slow: raw.filter(ms => ms > 1000 / 30).length,
        preempts: end.threads.preemptions - start.threads.preemptions,
        switches: end.threads.switches - start.threads.switches };
    console.log(JSON.stringify(row));
    return row;
}

try {
    const summary = [];
    for (const [i, timer] of [true, false, false, true].entries()) {
        summary.push(await windowSample(timer, i));
        await Bun.write(output + "/summary.json", JSON.stringify(summary, null, 2));
    }
    assert.equal(sourceHash(), runtime.source, "Source changed during benchmark");
} catch (error) {
    const report = await harness().report().run().catch(String);
    await Bun.write(output + "/failure.json", JSON.stringify(report, null, 2));
    throw error;
} finally {
    await harness().pause().call("resetWorkerFlags").run().catch(String);
    await closeHarnessConnection();
}
