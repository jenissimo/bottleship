#!/usr/bin/env bun
/**
 * Gate step: tests wait on PROGRESS and pool their relay connections.
 *
 * Two shapes made tests fail only on a loaded machine, and both regrow by copy-paste:
 *
 *  - A local `until`/`waitFor` helper with a wall-clock deadline (`Date.now() + N`). It
 *    measures host speed, not the code under test: work that is advancing normally overruns
 *    it under load. tools/tests/helpers/progress-wait.ts is the owner: its deadline is an
 *    idle window over a named progress signal, with an absolute cap for livelocks. A local
 *    wrapper that delegates there (and reads no clock) is fine.
 *
 *  - A LAN test relay client without a keep-alive agent (`new RelayLink(…)` or a
 *    socket.io-client `io(…)` with no `agent`). Node's polling shim then opens one loopback
 *    connection per request, and one refused connect drops the relay session mid-test.
 *    packages/lan/test/relay-client-agent.ts supplies the agent. A root namespace or
 *    configureNetplay in a file that starts a relay server builds its link internally:
 *    it needs the `relayAgent` argument, or a pin here.
 *
 * Every remaining site is PINNED per file, exactly: the class can shrink, never grow.
 * `--print-pins` emits the maps for the tree as it stands.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const OWNER = "tools/tests/helpers/progress-wait.ts";

const CLOCK_WAITS = new Map<string, number>([
]);
const FRESH_RELAY_CLIENTS = new Map<string, number>([
    // The process-global root namespace builds its link inside configureNetplay.
    ["src/worker/net/configure-netplay.test.ts", 5],
]);

function stripNonCode(src: string): string {
    const out = src.split("");
    const blank = (from: number, to: number) => { for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " "; };
    let i = 0;
    while (i < src.length) {
        const ch = src[i], next = src[i + 1];
        if (ch === "/" && next === "/") { let j = i; while (j < src.length && src[j] !== "\n") j++; blank(i, j); i = j; }
        else if (ch === "/" && next === "*") { let j = src.indexOf("*/", i + 2); j = j < 0 ? src.length : j + 2; blank(i, j); i = j; }
        else if (ch === '"' || ch === "'" || ch === "`") {
            let j = i + 1;
            while (j < src.length) {
                if (src[j] === "\\") { j += 2; continue; }
                if (src[j] === ch) { j++; break; }
                if (ch !== "`" && src[j] === "\n") break;
                j++;
            }
            blank(i + 1, Math.max(i + 1, j - 1)); i = j;
        } else i++;
    }
    return out.join("");
}

/** Text from `open` (an opening bracket) to its matching close, in comment/string-free code. */
function balanced(code: string, open: number): string {
    const pairs: Record<string, string> = { "(": ")", "{": "}", "[": "]" };
    const stack: string[] = [];
    for (let i = open; i < code.length; i++) {
        const ch = code[i];
        if (pairs[ch]) stack.push(pairs[ch]);
        else if (ch === stack[stack.length - 1]) { stack.pop(); if (!stack.length) return code.slice(open, i + 1); }
    }
    return code.slice(open);
}

const lineOf = (code: string, index: number) => code.slice(0, index).split("\n").length;

const files = Bun.spawnSync(["git", "-C", ROOT, "ls-files", "--cached", "--others", "--exclude-standard", "*.test.ts", "*.test.mjs", "*.test.js", "tools/tests/helpers/*.ts", "tools/tests/fixtures/*.ts", "packages/*/test/*.ts"])
    .stdout.toString().split("\n").map(line => line.trim()).filter(Boolean).filter((file, index, all) => all.indexOf(file) === index);

const clockSites = new Map<string, string[]>(), relaySites = new Map<string, string[]>();
const record = (map: Map<string, string[]>, rel: string, where: string) => { if (!map.has(rel)) map.set(rel, []); map.get(rel)!.push(where); };

const NAME = String.raw`(?:until|waitFor|waitUntil|eventually)\w*`;
/** A declaration, a const/let arrow, or a method named like a wait helper (a call matches too; helperBody rejects it). */
const WAIT_DEF = new RegExp(String.raw`(?:\bfunction\s+(${NAME})\s*\(|\b(?:const|let|var)\s+(${NAME})\s*=\s*(?:async\s*)?\(|(?:^|[{};,\s])(?:async\s+)?(${NAME})\s*\()`, "gm");
const CLOCK = /\b(?:Date|performance)\.now\s*\(/;

/** The body of the helper whose parameter list opens at `paren`, or null if it is not a definition. */
function helperBody(code: string, paren: number, arrow: boolean): string | null {
    const params = balanced(code, paren);
    let i = paren + params.length;
    const rest = code.slice(i);
    if (arrow) {
        const head = rest.match(/^\s*(?::[^=;{]*)?=>\s*/);
        if (!head) return null;
        i += head[0].length;
        if (code[i] === "{") return balanced(code, i);
        const end = code.slice(i).search(/;|\n\s*\n/);
        return code.slice(i, end < 0 ? code.length : i + end);
    }
    const head = rest.match(/^\s*(?::[^{;]*)?\{/);
    return head ? balanced(code, i + head[0].length - 1) : null;
}

for (const rel of files) {
    if (rel === OWNER) continue;
    const raw = readFileSync(join(ROOT, rel), "utf8"), code = stripNonCode(raw);

    for (const match of code.matchAll(WAIT_DEF)) {
        const name = match[1] ?? match[2] ?? match[3];
        const body = helperBody(code, match.index! + match[0].length - 1, match[2] !== undefined);
        if (body !== null && CLOCK.test(body)) record(clockSites, rel, `${rel}:${lineOf(code, match.index!)}  ${name}`);
    }

    const startsRelay = /\bcreate(?:Public)?LanServer\s*\(/.test(code);
    const usesSocketIo = /from\s+["']socket\.io-client["']/.test(raw);
    const calls: [RegExp, (args: string) => boolean][] = [
        [/\bnew\s+RelayLink\s*\(/g, args => /\bagent\b/.test(args)],
        ...(usesSocketIo ? [[/(?<![\w.$])io\s*\(/g, (args: string) => /\bagent\b/.test(args)] as [RegExp, (args: string) => boolean]] : []),
        ...(startsRelay ? [
            [/\bnew\s+RootNetworkNamespace\s*\(/g, (args: string) => topLevelArgs(args) >= 4] as [RegExp, (args: string) => boolean],
            [/\bconfigureNetplay\s*\(/g, () => false] as [RegExp, (args: string) => boolean],
        ] : []),
    ];
    for (const [pattern, pooled] of calls) {
        for (const match of code.matchAll(pattern)) {
            const args = balanced(code, match.index! + match[0].length - 1);
            if (!pooled(args)) record(relaySites, rel, `${rel}:${lineOf(code, match.index!)}  ${match[0].replace(/\s+/g, " ").trim()}…`);
        }
    }
}

function topLevelArgs(args: string): number {
    const inner = args.slice(1, -1);
    if (!inner.trim()) return 0;
    let depth = 0, count = 1;
    for (const ch of inner) {
        if ("([{".includes(ch)) depth++;
        else if (")]}".includes(ch)) depth--;
        else if (ch === "," && depth === 0) count++;
    }
    return count;
}

if (process.argv.includes("--print-sites")) { for (const map of [clockSites, relaySites]) for (const sites of map.values()) for (const site of sites) console.log(site); process.exit(0); }
if (process.argv.includes("--print-pins")) {
    for (const [title, map] of [["CLOCK_WAITS", clockSites], ["FRESH_RELAY_CLIENTS", relaySites]] as const) {
        console.log(`const ${title} = new Map<string, number>([`);
        for (const [rel, sites] of [...map].sort(([a], [b]) => a.localeCompare(b))) console.log(`    [${JSON.stringify(rel)}, ${sites.length}],`);
        console.log("]);");
    }
    process.exit(0);
}

const problems: string[] = [];
function compare(title: string, pins: Map<string, number>, found: Map<string, string[]>) {
    for (const [rel, sites] of found) {
        const pinned = pins.get(rel);
        if (pinned === undefined) problems.push(`  NEW ${title}: ${rel} — ${sites.length} site(s), no pin.\n` + sites.slice(0, 5).map(s => "        " + s).join("\n"));
        else if (sites.length !== pinned) problems.push(`  DRIFT ${title}: ${rel} — ${sites.length} site(s), pinned at ${pinned}\n` + sites.slice(0, 5).map(s => "        " + s).join("\n"));
    }
    for (const [rel, pinned] of pins) if (!found.has(rel)) problems.push(`  STALE PIN ${title}: ${rel} — pinned at ${pinned}, none found; delete the entry`);
}
compare("clock-deadline wait", CLOCK_WAITS, clockSites);
compare("fresh-connection relay client", FRESH_RELAY_CLIENTS, relaySites);

if (problems.length) {
    console.error(
        "Test wait / relay-client census CHANGED.\n\n" +
        "Wait on a progress signal with tools/tests/helpers/progress-wait.ts (waitOn / untilProgress), not a\n" +
        "Date.now() deadline; give a LAN test's relay client relayClientAgent() from\n" +
        "packages/lan/test/relay-client-agent.ts. Converted some? Lower that file's pin. Added one? Don't.\n",
    );
    for (const problem of problems) console.error(problem);
    process.exit(1);
}
const total = (map: Map<string, string[]>) => [...map.values()].reduce((sum, sites) => sum + sites.length, 0);
console.log(`Test waits OK — ${total(clockSites)} pinned clock-deadline wait(s), ${total(relaySites)} pinned fresh-connection relay client(s), ${files.length} file(s) scanned.`);
