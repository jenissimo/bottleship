/**
 * First divergence between two WinAPI transcripts (harness `apiTranscript("dump")`, saved as
 * JSON: the dump object or its `entries` array) of the same input on two CPU engines.
 *
 *   bun tools/api-transcript-diff.ts a.json b.json [--thread N] [--ignore REGEX] [--context N]
 *       [--fields call,caller,args,result,after] [--match REGEX]
 *
 * Message pumps and media polling interleave differently on engines of different speed;
 * `--match` narrows the comparison to calls the guest's own data decides (file I/O,
 * allocation sizes), and `--fields call,caller` compares control flow alone.
 *
 * Calls whose results depend on time or on input polling are skipped (`--ignore` replaces
 * that list). For the rest, both guests must make the same call from the same return address
 * with the same arguments, get the same result and find the same dwords behind their pointer
 * arguments afterwards; the first call where they do not is where their states diverged.
 */
import { readFileSync } from "node:fs";

interface Entry {
    i: number;
    thread: number;
    name: string;
    caller: number;
    args: Array<number | null>;
    ret: number | null;
    after: Array<number | null>;
}

const DEFAULT_IGNORE = [
    "GetTickCount", "timeGetTime", "QueryPerformance", "GetSystemTime", "GetLocalTime", "GetProcessTimes",
    "Sleep", "WaitFor", "MsgWaitFor", "PeekMessage", "GetMessage", "DispatchMessage", "TranslateMessage",
    "WaitMessage", "GetQueueStatus", "SwitchToThread", "GetAsyncKeyState", "GetKeyState", "GetCursorPos",
    "^d3d", "^ddraw", "^dsound", "^dinput", "AIL_.*(status|position)", "AIL_serve",
].join("|");

function load(path: string): Entry[] {
    const json = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(json) ? json : json.entries;
}

function option(name: string): string | undefined {
    const at = process.argv.indexOf(name);
    return at > 0 ? process.argv[at + 1] : undefined;
}

const [aPath, bPath] = process.argv.slice(2).filter((arg, k, all) => !arg.startsWith("--") && !all[k - 1]?.startsWith("--"));
if (!aPath || !bPath) {
    console.error("usage: bun tools/api-transcript-diff.ts a.json b.json [--thread N] [--ignore REGEX] [--context N]");
    process.exit(2);
}
const thread = option("--thread") === undefined ? undefined : Number(option("--thread"));
const ignore = new RegExp(option("--ignore") ?? DEFAULT_IGNORE, "i");
const context = Number(option("--context") ?? 6);
const fields = new Set((option("--fields") ?? "call,caller,args,result,after").split(","));
const match = option("--match") === undefined ? null : new RegExp(option("--match")!, "i");
const keep = (e: Entry) => (thread === undefined || e.thread === thread) && !ignore.test(e.name)
    && (!match || match.test(e.name));
const a = load(aPath).filter(keep);
const b = load(bPath).filter(keep);

const hex = (v: number | null) => (v === null ? "-" : "0x" + (v >>> 0).toString(16));
const line = (e: Entry | undefined) => e
    ? `#${e.i} T${e.thread} ${e.name} caller=${hex(e.caller)} args=[${e.args.map(hex).join(" ")}]`
        + ` -> ${hex(e.ret)} after=[${e.after.map(hex).join(" ")}]`
    : "(end)";

function differences(x: Entry, y: Entry): string[] {
    const out: string[] = [];
    if (x.name !== y.name) out.push("call");
    if (fields.has("caller") && x.caller !== y.caller) out.push("caller");
    if (fields.has("args")) x.args.forEach((v, k) => { if (v !== y.args[k]) out.push(`arg${k}`); });
    if (fields.has("result") && x.ret !== y.ret) out.push("result");
    if (fields.has("after")) x.after.forEach((v, k) => { if (v !== y.after[k]) out.push(`[arg${k}] after`); });
    return out;
}

const n = Math.min(a.length, b.length);
for (let k = 0; k < n; k++) {
    const diff = differences(a[k], b[k]);
    if (diff.length === 0) continue;
    console.log(`first divergence at compared call ${k} (${diff.join(", ")})`);
    for (let j = Math.max(0, k - context); j <= Math.min(n - 1, k + context); j++) {
        console.log(`${j === k ? ">" : " "} A ${line(a[j])}`);
        console.log(`${j === k ? ">" : " "} B ${line(b[j])}`);
    }
    process.exit(1);
}
console.log(a.length === b.length
    ? `no divergence in ${n} compared calls`
    : `no divergence in the first ${n} compared calls; A has ${a.length}, B has ${b.length}`);
