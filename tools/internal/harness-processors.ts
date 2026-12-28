import { resolve } from "node:path";
import type { HarnessChain } from "../../src/harness/dsl";
import { processorVerdict, type ProcessorRun } from "../../src/harness/processor-verdict";
import { sessionArtifactPath } from "../../src/harness/session";
import { cdpSession } from "../cdp-core";
import { usualProcessors } from "./processor-advice";

const USAGE = `usage: bun tools/harness.ts processors <bundle.wgb> [--args "<command line>"] [--play <script.ts>] [--warmup <sec>] [--window <sec>] [--pairs <n>]
  --args    command line that takes the game straight into a scene
  --play    module whose default export gets the chain after the load and brings the game into a scene: (chain) => chain.click("Play")
  --warmup  time from the load to the measurement: the game has to be in the scene by then (default 60)
  --window  length of the measurement (default 15)
  --pairs   runs with each number of processors (default 2)`;

interface Measured { usable: boolean; reason?: string; sceneAfter: unknown; report: { tail?: { meanMs?: number } } }

function parse(args: string[]) {
    const options = new Map<string, string>();
    let bundle = "";
    for (let i = 0; i < args.length; i++) {
        if (args[i].startsWith("--")) options.set(args[i].slice(2), args[++i] ?? "");
        else bundle = args[i];
    }
    const number = (name: string, preset: number) => {
        const value = options.has(name) ? Number(options.get(name)) : preset;
        if (!(value > 0)) throw new Error(`--${name} needs a number above 0`);
        return value;
    };
    return {
        bundle, args: options.get("args"), play: options.get("play"),
        warmup: number("warmup", 60) * 1000, window: number("window", 15) * 1000, pairs: Math.ceil(number("pairs", 2)),
    };
}

/** Runs a bundle with one and with two guest processors in turns, and says whether it has to ask for a number. */
export async function compareProcessors(argv: string[], harness: () => HarnessChain): Promise<void> {
    const options = parse(argv);
    if (!options.bundle) throw new Error(USAGE);
    const play = options.play ? (await import(resolve(options.play))).default as (chain: HarnessChain) => HarnessChain : (chain: HarnessChain) => chain;
    // The other one first in every second pair: what grows from run to run then falls on both alike.
    const order = Array.from({ length: options.pairs }, (_, pair) => pair % 2 === 0 ? [1, 2] as const : [2, 1] as const).flat();
    const runs: ProcessorRun[] = [], scenes: unknown[] = [];
    let sceneHeld = true;
    try {
        for (const processors of order) {
            const chain = play(harness().setWorkerFlag("__guestProcessors", processors).reload().networkConsent("offline")
                .openWgb(options.bundle, { args: options.args, reload: false }));
            const result = await chain.sleep(options.warmup).guestProcessors().measureWindow({ ms: options.window }).shot().report().run();
            const guest = result.named.guestProcessors as { count: number; secondRuns: number[] } | undefined;
            const measured = result.named.measureWindow as Measured | undefined;
            const crash = (result.named.report as { crash?: { reason: string } | null } | undefined)?.crash;
            const failed = crash?.reason ?? result.error?.message ?? (result.guestExited && `it ended with code ${result.guestExited.exitCode}`);
            const run: ProcessorRun = { processors, frameMs: measured?.report.tail?.meanMs ?? null, failed: failed || undefined };
            if (processors === 2 && guest) run.second = guest.count < 2 ? "off" : guest.secondRuns.length ? "used" : "unused";
            runs.push(run);
            if (measured?.sceneAfter) scenes.push(measured.sceneAfter);
            if (measured && !measured.usable) { sceneHeld = false; console.log(`  ${measured.reason}`); }
            console.log(`  ${processors} processor${processors === 1 ? " " : "s"}: ${run.failed ?? `${run.frameMs?.toFixed(1) ?? "-"} ms per frame`}${run.second && run.second !== "used" ? ` (second processor ${run.second})` : ""}`);
            const picture = (result.named.shot as { base64?: string } | undefined)?.base64;
            if (picture) {
                const file = sessionArtifactPath(`logs/processors/${runs.length}-with-${processors}.png`, cdpSession());
                await Bun.write(file, Buffer.from(picture, "base64"));
                console.log(`    ${file}`);
            }
            if (run.failed) break;
        }
        for (const scene of scenes.slice(1)) {
            const compared = (await harness().call("sceneCompare", scenes[0], scene).run()).named.sceneCompare as { verdict: string } | undefined;
            if (compared?.verdict === "different-scene") sceneHeld = false;
        }
    } finally {
        await harness().setWorkerFlag("__guestProcessors", null).run();
    }
    const { ask, text } = processorVerdict(runs, sceneHeld, await usualProcessors(options.bundle));
    console.log(text);
    if (ask) console.log(`  bun tools/wgb.ts patch-manifest "${options.bundle}" emulator.processors ${ask}`);
}
