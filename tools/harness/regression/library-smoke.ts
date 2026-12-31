/**
 * Runs bundles one after another, records what each game really played and names what it
 * lost against earlier runs. Each game gets a new browser profile, the same key presses and
 * the same time after its first frame, so that two runs reach about the same scenes. What ends
 * before its time leaves a picture and a record, because a rare crash may not come back.
 * A message box leaves its text and a picture, and Enter answers it. So does a file dialog, but
 * Escape cancels it. A licence or a launcher gets the button that goes on.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, resolve } from "node:path";
import { parseArgs } from "node:util";
import { SOUND_APIS, type SoundRecord } from "../../../src/audio/sound-ledger";
import { sessionUrl } from "../../../src/harness/session";
import { CdpSession, DEFAULT_CDP_PORT, QUIET_SMOKE_RUNS, cdpSession, launchOrAttachChrome, listTargets, pageEval, screenshot } from "../../cdp-core";
import { hostKey } from "../../cdp-keyboard";
import { hostClick } from "../../cdp-mouse";
import { describeSound, reportSound, soundFile, type SoundRun } from "../sound-check";

const USAGE = `Usage: bun tools/harness/regression/library-smoke.ts DEV_URL OUTPUT_DIR <bundle.wgb> [...]
  --before <dir>    an earlier OUTPUT_DIR to compare with; repeat it for several runs
  --seconds <n>     how long each game runs after its first frame (default 75)
  --processors <n>  processors of the guest (1 or 2) instead of what the bundle says
  --dll <name=copy,...>  which copy of a DLL the games get, own or ours, whatever the bundle says
  --chaos           with two: random waits and moves, so that a rare race shows up sooner
  --mute-api <api>  drop every sound of this API, to see that the check reports it
BS_CDP_PORT picks the browser's debugging port. BS_AUDIBLE=1 lets the games be heard; they
can take the mouse then.`;
const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
        before: { type: "string", multiple: true, default: [] },
        seconds: { type: "string", default: "75" },
        "mute-api": { type: "string" },
        processors: { type: "string" },
        dll: { type: "string" },
        chaos: { type: "boolean", default: false },
    },
});
const [originArg, out, ...bundles] = positionals;
const seconds = Number(values.seconds), muteApi = values["mute-api"];
if (!originArg || !out || bundles.length === 0 || !(seconds > 0)) throw Error(USAGE);
const processors = values.processors === undefined ? undefined : Number(values.processors);
if ((processors !== undefined && processors !== 1 && processors !== 2) || (values.chaos && processors !== 2)) throw Error(USAGE);
if (muteApi && !(SOUND_APIS as readonly string[]).includes(muteApi)) throw Error(`--mute-api takes one of: ${SOUND_APIS.join(", ")}`);
/** A tab with a session name is quiet, see src/harness/quiet-tab.ts. */
const url = sessionUrl(new URL(originArg).origin + "/?game=dev", QUIET_SMOKE_RUNS ? cdpSession() || "library-smoke" : "");
const FIRST_FRAME_MS = 240_000;
const STEP_MS = 5000;
/** Every second step a click in the corner, where no menu has a button but a film ends, and
 *  one of these keys. */
const KEYS = ["Enter", "Enter", "Escape"];
/** What a launcher or a licence calls the button that goes on. */
const GOES_ON = /^(i (agree|accept)|agree|accept|ok|yes|play|start|run|launch|continue|next)\b/i;
mkdirSync(out, { recursive: true });

const startLedger = `(async () => {
    if (!window.__BS__?.harness || !window.__BS__.audioEngine || typeof window.loadApp !== "function") return false;
    await window.__BS__.harness.soundLedger("start");
    return true;
})()`;

/** A quiet tab renders to a sink without a device. A timer drives that sink, and whatever it is
 *  late for is lost: the audio clock ran at two thirds of real time. --mute-audio is silent too
 *  and keeps the clock of the device. */
const keepDeviceClock = "AudioContext.prototype.setSinkId = async () => {};";

/** The engine drops the API's sounds, so every counter behind it sees what a broken path would. */
const muteApiInPage = `(() => {
    const engine = window.__BS__.audioEngine, muted = ${JSON.stringify(muteApi)};
    const { registerBuffer, playEncoded } = engine;
    engine.registerBuffer = function (id, sab, origin) { return origin?.api === muted ? Promise.resolve() : registerBuffer.call(this, id, sab, origin); };
    engine.playEncoded = function (payload) { return payload.origin?.api === muted ? Promise.resolve() : playEncoded.call(this, payload); };
})()`;

const readState = `(async () => {
    [...document.querySelectorAll("button")].find(b => b.textContent.trim() === "Not now")?.click();
    const h = window.__BS__?.harness;
    if (!h) return null;
    const event = name => { const e = h.lastEvent(name); return e ? (name + " " + (e.fault?.reason ?? JSON.stringify(e))).slice(0, 300) : undefined; };
    const state = await h.rpc("state", [["screen"]], { timeoutMs: 3000 }).catch(() => null);
    const guest = await h.rpc("guestProcessors", [], { timeoutMs: 3000 }).catch(() => null);
    return { at: performance.now(), message: h.lastEvent("modalShown"), ended: event("process_exit") ?? event("error"), frames: state?.screen?.presentSerial ?? 0, guest, sound: await h.soundLedger("read") };
})()`;

/** The buttons of the windows in front of which the program waits for its user. */
const readButtons = `window.__BS__.harness.rpc("report", [{}], { timeoutMs: 10000 }).then(r => r.awaitingInput?.windows.flatMap(w => w.controls) ?? [], () => [])`;

interface SmokeRun extends SoundRun {
    firstFrameMs: number | null;
    /** Frames shown so far, at every step after the first one. */
    frames: number[];
    /** What the guest had, and its threads that ran on the second processor at some step. */
    processors: number | null;
    movedThreads: number[];
    /** The message boxes that the program or a DLL of it opened. */
    messages: { caption: string; text: string; ms: number }[];
    /** The buttons of launchers and licences that the run pressed. */
    pressed: string[];
    /** The key pressed last before an early end: a menu can take it for "quit". */
    lastKey?: string;
}

const LOG_LINES = 60_000;
/** What explains an early end, by the name of the harness command. */
const END_RECORD: [name: string, args: unknown[]][] = [
    ["report", [{}]], ["faults", [30]], ["backtrace", []], ["guestProcessors", []], ["wwtJitStats", [{}]],
    ["logStats", [LOG_LINES, 60]], ["logsSince", ["start", { count: LOG_LINES }]],
];

async function play(bundle: string, game: string): Promise<SmokeRun> {
    const profile = mkdtempSync(join(tmpdir(), "bs-library-smoke-"));
    const version = await launchOrAttachChrome({ profile, mute: QUIET_SMOKE_RUNS });
    const browser = await CdpSession.connect(version.webSocketDebuggerUrl, { timeoutMs: 8000 });
    let page: CdpSession | undefined;
    const run: SmokeRun = { game, bundle, seconds, muteApi, firstFrameMs: null, frames: [], processors: null, movedThreads: [], messages: [], pressed: [], sound: null };
    try {
        page = await CdpSession.connect((await listTargets()).find(target => target.type === "page")!.webSocketDebuggerUrl, { timeoutMs: 8000 });
        if (QUIET_SMOKE_RUNS) {
            await page.send("Page.enable");
            await page.send("Page.addScriptToEvaluateOnNewDocument", { source: keepDeviceClock });
        }
        await page.send("Page.navigate", { url }, undefined, { timeoutMs: 15_000 });
        // The dev server may reload the page while it still bundles, which fails the call.
        for (let left = 120; !await pageEval(page, startLedger, { timeoutMs: 5000 }).catch(() => false); left--) {
            if (left === 0) throw Error("the page did not come up");
            await Bun.sleep(500);
        }
        if (muteApi) await pageEval(page, muteApiInPage);
        if (processors !== undefined) await pageEval(page, `window.__BS__.harness.setWorkerFlag("__guestProcessors", ${processors})`);
        if (values.dll) await pageEval(page, `window.__BS__.harness.setWorkerFlag("__dlls", ${JSON.stringify(Object.fromEntries(values.dll.split(",").map(entry => entry.split("="))))})`);
        if (values.chaos) await pageEval(page, `window.__BS__.harness.setWorkerFlag("__processorChaos", true)`);
        await pageEval(page, call("logRing", [LOG_LINES]));
        await pageEval(page, call("markLog", ["start"]));
        await pageEval(page, `void window.loadApp(${JSON.stringify("/__wgb/?path=" + encodeURIComponent(bundle))}, {})`);
        const start = Date.now();
        let steps = 0, answered = "", clock: { at: number; audio: number } | null = null;
        const lastStep = Math.ceil(seconds * 1000 / STEP_MS);
        while (steps < lastStep && !run.ended) {
            await Bun.sleep(run.firstFrameMs === null ? 1000 : STEP_MS);
            const state = await pageEval(page, readState, { timeoutMs: 20_000 });
            if (!state) continue; // the page reloads when a launcher starts the game itself
            run.sound = state.sound ?? run.sound;
            run.ended = state.ended;
            run.processors = state.guest?.count ?? run.processors;
            run.movedThreads = [...new Set([...run.movedThreads, ...(state.guest?.secondRuns ?? [])])];
            if (state.message && JSON.stringify(state.message) !== answered) {
                answered = JSON.stringify(state.message);
                const { caption, text, fileDialog } = state.message;
                run.messages.push({ caption, text, ms: Date.now() - start });
                await savePicture(page, join(out!, `${game}-message${run.messages.length}.png`));
                await hostKey(page, fileDialog ? "Escape" : "Enter", 120);
            }
            if (run.firstFrameMs === null) {
                if (state.frames > 0) run.firstFrameMs = Date.now() - start;
                else if (Date.now() - start > FIRST_FRAME_MS) run.ended ??= "no frame was drawn";
                continue;
            }
            run.frames.push(state.frames);
            const audio = state.sound?.measuredMs ?? 0;
            if (!clock || audio < clock.audio) clock = audio > 0 ? { at: state.at, audio } : null; // a reload starts a new clock
            else run.audioClock = (audio - clock.audio) / (state.at - clock.at);
            steps++;
            if (steps % Math.ceil(lastStep / 3) === 0 || steps === lastStep) await savePicture(page, join(out!, `${game}-${steps * STEP_MS / 1000}s.png`));
            if (steps % 2 !== 0) continue;
            // A picture that hardly changes can be a dialog. One that wants several buttons, such as
            // "I accept" and "Next", gets them in turn.
            if (state.frames - (run.frames.at(-2) ?? 0) < 5) {
                const buttons = (await pageEval(page, readButtons, { timeoutMs: 20_000 }) as string[]).filter(label => GOES_ON.test(label));
                const button = buttons.find(label => !run.pressed.includes(label)) ?? buttons.at(-1);
                if (button && await pageEval(page, `${call("click", [button])}.then(() => true, () => false)`)) {
                    run.pressed.push(button);
                    continue;
                }
            }
            await hostClick(page, { x: 2, y: 2 });
            run.lastKey = KEYS[(steps / 2 - 1) % KEYS.length]!;
            await hostKey(page, run.lastKey, 120);
        }
        if (run.ended) await saveEnd(page, join(out!, game));
    } catch (error) {
        run.ended ??= String(error).slice(0, 300);
    } finally {
        page?.close();
        await browser.send("Browser.close", {}, undefined, { timeoutMs: 8000 }).catch(() => {});
        browser.close();
        await removeProfile(profile);
    }
    return run;
}

function call(name: string, args: unknown[]): string {
    return `window.__BS__.harness.rpc(${JSON.stringify(name)}, ${JSON.stringify(args)}, { timeoutMs: 40000 })`;
}

/** The worker still answers after the program has ended. */
async function saveEnd(page: CdpSession, file: string): Promise<void> {
    await savePicture(page, `${file}-end.png`);
    const record: Record<string, unknown> = {};
    for (const [name, args] of END_RECORD) {
        record[name] = await pageEval(page, call(name, args), { timeoutMs: 45_000 }).catch(error => `not available: ${error}`);
    }
    writeFileSync(`${file}.end.json`, JSON.stringify(record, null, 1));
}

async function savePicture(page: CdpSession, file: string): Promise<void> {
    await screenshot(page, { timeoutMs: 10_000 }).then(data => writeFileSync(file, Buffer.from(data, "base64")), error => console.log(`     no picture: ${error}`));
}

/** Chrome lets go of its files a little after it has closed the connection. */
async function removeProfile(profile: string): Promise<void> {
    for (let left = 10; ; left--) {
        try { return rmSync(profile, { recursive: true, force: true }); }
        catch (error) { if (left === 0) return console.log(`     profile left behind: ${error}`); }
        await Bun.sleep(1000);
    }
}

const busy = await fetch(`http://localhost:${DEFAULT_CDP_PORT}/json/version`).then(() => true, () => false);
if (busy) throw Error(`port ${DEFAULT_CDP_PORT} already belongs to a browser; set BS_CDP_PORT to a free one`);
for (const bundle of bundles) {
    const game = parse(bundle).name;
    const run = await play(resolve(bundle), game);
    writeFileSync(soundFile(out, game), JSON.stringify(run, null, 2));
    console.log(`\n${game}: ${run.ended ? `ended: ${run.ended}` : `ran ${seconds} s`}, first frame after ${run.firstFrameMs} ms, audio clock at ${Math.round((run.audioClock ?? 0) * 100)}%`);
    const still = run.frames.length - run.frames.indexOf(run.frames.at(-1)!) - 1;
    console.log(`     ${run.frames.at(-1) ?? 0} frames${still > 0 ? `, none in the last ${still * STEP_MS / 1000} s` : ""}; processors: ${run.processors}${run.movedThreads.length > 0 ? `, threads on the second one: ${run.movedThreads.length}` : ""}`);
    for (const { caption, text, ms } of run.messages) console.log(`     message box after ${Math.round(ms / 1000)} s, ${`"${caption.trim()}": ${text}`.replace(/\s+/g, " ")}`);
    if (run.pressed.length > 0) console.log(`     buttons pressed: ${run.pressed.map(label => `"${label}"`).join(", ")}`);
    if (run.ended) console.log(`     ${game}.end.json and ${game}-end.png say more${run.lastKey ? `; the last key was ${run.lastKey}` : ""}`);
    for (const line of describeSound(run.sound)) console.log(`     ${line}`);
    if (values.before.length > 0 && !reportSound(run, values.before)) process.exitCode = 1;
}
console.log(`\nRecords and pictures: ${resolve(out)}`);
