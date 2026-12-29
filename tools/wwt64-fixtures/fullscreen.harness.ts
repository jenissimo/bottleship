/** fullscreen.c for both ABIs: the picture in full screen and in the window, and the exit. Needs build.ps1 and pack.ps1 with -FullScreen. */
import assert from "node:assert/strict";
import type { Direct3DStatus } from "../../src/worker/modules/direct3d10";
import type { Win64Process } from "../../src/worker/wwt/win64/process";
import { closeHarnessConnection, harness } from "../harness";
import { progress, untilProgress } from "../tests/helpers/progress-wait";

const { PNG } = require("pngjs") as {
    PNG: { sync: { read(data: Buffer): { width: number; height: number; data: Buffer } } };
};

const root = process.env.BS_WIN64_FIXTURES || "G:/playable/astra64";
const output = "logs/" + (process.env.BS_TAB || "wwt64");
const ESCAPE = 27, F = 70, GREEN = "0,255,0", BLUE = "0,0,255";
const SCREEN = [640, 480] as const, WINDOW = [300, 200] as const;

interface Exit { exited: boolean; crashed: boolean; outcome?: { exitCode: number } }

async function checked(chain: ReturnType<typeof harness>) {
    const result = await chain.run();
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    return result.named;
}

/** The exit first: a program that has not ended then can still end before the rest is read. */
async function look() {
    const { exitOutcome, win64, report } = await checked(harness().call("exitOutcome").call("win64").report());
    const exit = exitOutcome as Exit, amd64 = win64 as ReturnType<Win64Process["status"]> | null;
    const { com, gpu } = amd64 ?? (report as { direct3d?: Direct3DStatus }).direct3d ?? {};
    return { com, gpu, presents: gpu?.presents ?? 0, ended: amd64?.ended || exit.exited, exitCode: amd64?.exitCode ?? exit.outcome?.exitCode, crashed: exit.crashed };
}

async function waitFor(label: string, accepts: (state: Awaited<ReturnType<typeof look>>) => boolean) {
    let state = await look();
    await untilProgress(async () => {
        if (accepts(state)) return true;
        assert(!state.ended, `${label}: ${JSON.stringify(state)}`);
        state = await look();
        return accepts(state);
    }, label, progress("presents and exit", () => [state.presents, state.ended]));
    return state;
}

async function picture(name: string, source: "layer" | "screen") {
    const shot = (await checked(harness().shot({ source }))).shot as { source: string; base64: string };
    assert.equal(shot.source, source);
    const data = Buffer.from(shot.base64, "base64"), { width, height, data: pixels } = PNG.sync.read(data);
    await Bun.write(`${output}/${name}-${source}.png`, data);
    const color = (x: number, y: number) => [...pixels.subarray((y * width + x) * 4, (y * width + x) * 4 + 3)].join();
    return { width, height, corners: [color(2, 2), color(width - 3, 2), color(2, height - 3), color(width - 3, height - 3)] };
}

/** One color everywhere, in the size of the back buffer and on the canvas, which shows the screen or the only window in its shape. */
async function filled(name: string, [width, height]: readonly [number, number], color: string) {
    const layer = await picture(name, "layer"), screen = await picture(name, "screen"), corners = Array(4).fill(color);
    assert.deepEqual(layer, { width, height, corners });
    assert.deepEqual(screen.corners, corners);
    assert(Math.abs(screen.width / screen.height - width / height) < 0.01, `${name}: ${screen.width}x${screen.height}`);
}

async function run(name: string, reload: boolean) {
    await checked(harness().openWgb(`${root}/${name}.wgb`, { reload }));
    await waitFor("full screen", state => state.presents >= 3);
    await filled(`${name}-full`, SCREEN, GREEN);
    // The program resizes the buffers twice on its way to full screen, and once on its way back.
    for (const [label, size, color, resizes] of [["window", WINDOW, BLUE, 3], ["again", SCREEN, GREEN, 5]] as const) {
        await checked(harness().key(F));
        const { presents } = await waitFor(label, state => state.com!.resizes === resizes);
        await waitFor(`frames in ${label}`, state => state.presents > presents + 1);
        await filled(`${name}-${label}`, size, color);
    }
    await checked(harness().key(ESCAPE));
    const end = await waitFor("Escape exits", state => state.ended);
    assert(!end.crashed, JSON.stringify(end));
    assert.equal(end.exitCode, 0, JSON.stringify(end));
    const { liveObjects, created, released, invalidCalls, presents } = end.com!;
    assert.deepEqual([liveObjects, created - released, invalidCalls, end.com!.resizes, presents], [0, 0, 0, 6, end.presents], JSON.stringify(end.com));
    console.log(JSON.stringify({ name, ...end }));
}

try {
    const names = process.argv.length > 2 ? process.argv.slice(2) : ["fullscreen-x86", "fullscreen"];
    for (const [i, name] of names.entries()) await run(name, !i);
} catch (error) {
    const report = await harness().call("win64").report().run().catch(String);
    await Bun.write(`${output}/fullscreen-failure.json`, JSON.stringify(report, null, 2));
    throw error;
} finally {
    closeHarnessConnection();
}
