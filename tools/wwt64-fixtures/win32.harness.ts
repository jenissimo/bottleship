/** The standalone fixtures as 32-bit programs: pixels, input, object lifetime and exit. Needs build.ps1 and pack.ps1 with -X86. */
import assert from "node:assert/strict";
import type { Direct3DStatus } from "../../src/worker/modules/direct3d10";
import { closeHarnessConnection, harness } from "../harness";
import { progress, untilProgress } from "../tests/helpers/progress-wait";
import { traceInput, variants, verifyIndexedPixels } from "./fixture";

const { PNG } = require("pngjs") as {
    PNG: { sync: { read(data: Buffer): { width: number; height: number; data: Buffer } } };
};

const root = process.env.BS_WIN64_FIXTURES || "G:/playable/astra64";
const output = "logs/" + (process.env.BS_TAB || "win32");
const selection = process.argv.slice(2);
const apis = { d3d10: 100, d3d10_1: 101, d3d11: 110 };
let reload = true;

async function checked(chain: ReturnType<typeof harness>) {
    const result = await chain.run();
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    return result.named;
}

interface Report { direct3d?: Direct3DStatus; cpu: { eip: number } | null; lastThunks: string[] }
interface Exit { exited: boolean; crashed: boolean; outcome?: { exitCode: number } }

/** The exit first: a program that has not ended then can still end before the report is made. */
async function look() {
    const { report, exitOutcome } = await checked(harness().call("exitOutcome").report());
    return { ...(report as Report), exit: exitOutcome as Exit };
}

async function waitFor(label: string, accepts: (state: Awaited<ReturnType<typeof look>>) => boolean) {
    let state = await look();
    await untilProgress(async () => {
        if (accepts(state)) return true;
        assert(!state.exit.exited, `${label}: ${JSON.stringify(state)}`);
        state = await look();
        return accepts(state);
    }, label, progress("presents, calls and exit", () => [state.direct3d?.gpu.presents, state.lastThunks.length, state.cpu?.eip, state.exit.exited]));
    return state;
}

async function run(name: string, variant: keyof typeof apis) {
    await checked(harness().openWgb(`${root}/${name}-x86.wgb`, { reload }));
    reload = false;
    const game = name.startsWith("game-"), indexed = name.startsWith("indexed-");
    const start = await waitFor("first frame", state => (state.direct3d?.gpu.presents ?? 0) >= 1);
    assert.equal(start.direct3d!.gpu.api, apis[variant]);

    const shot = (await checked(harness().shot({ source: "layer" }))).shot as { source: string; base64: string };
    assert.equal(shot.source, "layer");
    const data = Buffer.from(shot.base64, "base64"), layer = PNG.sync.read(data);
    await Bun.write(`${output}/${name}-x86.png`, data);
    assert.deepEqual([layer.width, layer.height], [64, 64]);
    if (indexed) verifyIndexedPixels(layer.data, name);
    if (!game) {
        const native = await Bun.file(`${import.meta.dir}/out/${indexed ? name : variant}.trace`).bytes();
        assert.equal(Buffer.compare(layer.data, traceInput(native, 0).pixels), 0, `${name} differs from native Windows`);
    } else {
        const before = start.direct3d!.gpu.presents;
        await checked(harness().key(39));
        await waitFor("more frames", state => state.direct3d!.gpu.presents > before + 30);
    }

    await checked(harness().key(27));
    const { direct3d, exit } = await waitFor("Escape exits", state => state.exit.exited);
    assert(!exit.crashed, JSON.stringify(exit));
    assert.equal(exit.outcome?.exitCode, 0, JSON.stringify(exit));
    const { com, gpu } = direct3d!;
    assert.deepEqual([com.liveObjects, com.created - com.released, com.invalidCalls], [0, 0, 0], JSON.stringify(com));
    assert.deepEqual([com.draws, com.presents, gpu.submittedDraws], [gpu.presents, gpu.presents, gpu.presents], JSON.stringify({ com, gpu }));
    if (!game) assert.equal(gpu.presents, 1);
    console.log(JSON.stringify({ name, com, gpu }));
}

try {
    const names = variants.flatMap(variant => ["triangle", "indexed", "game"].map(kind => [`${kind}-${variant}`, variant] as const));
    for (const filter of selection) assert(names.some(([name]) => name === filter), filter);
    for (const [name, variant] of names) if (!selection.length || selection.includes(name)) await run(name, variant);
} catch (error) {
    const report = await harness().report().run().catch(String);
    await Bun.write(`${output}/win32-failure.json`, JSON.stringify(report, null, 2));
    throw error;
} finally {
    closeHarnessConnection();
}
