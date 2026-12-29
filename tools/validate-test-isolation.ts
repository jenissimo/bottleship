#!/usr/bin/env bun
/**
 * Gate step: a test owns its OS resources, so suites from several worktrees can run at once.
 *
 * Several agents run the gate concurrently on one machine (CLAUDE.md: BS_TAB, isolated
 * worktrees). A test that binds a FIXED OS port or a FIXED temp path shares it with every
 * other copy of itself: the second sidecar fails to bind and exits, and the test then talks
 * to the first worktree's process and asserts on its state. Nothing fails alone; it fails
 * only when two suites overlap, which reads as a flaky test rather than a shared resource.
 *
 * The isolated shapes: listen on port 0 and read back the bound port (a spawned server
 * reports it — the dev sidecar prints `Server started on host:port`); create temp
 * directories with mkdtemp, or name them with the pid. Virtual LanNetwork/Winsock ports
 * are not OS resources and are not matched: the rules look only at OS-facing call shapes
 * (Bun.serve, listen, a host-qualified bind, a spawned process's *_PORT variable, tmpdir), plus
 * two host-global ones: a port number one socket got, reused for another, and the host's network
 * interfaces, which VPN and tunnel adapters change while a suite runs.
 *
 * Every remaining site is PINNED per file, exactly: the class can shrink, never grow.
 * `--print-pins` emits the map for the tree as it stands.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

const PINNED = new Map<string, number>([
    // Release probes: each rebinds the exact port the code under test just released.
    ["tools/tests/directplay8-native-host-mesh-udp.test.ts", 1],
    ["tools/tests/lan-binding-lifetime.test.ts", 1],
    ["tools/tests/lan-bound-udp-leases.test.ts", 1],
    ["tools/tests/lan-bound-udp-shutdown.test.ts", 1],
    ["tools/tests/lan-host-listener-namespace.test.ts", 1],
    ["tools/tests/lan-udp-host-control-reserve.test.ts", 1],
    ["tools/tests/lan-udp-release-reserve.test.ts", 1],
    ["tools/tests/lan-wire-host.test.ts", 1],
]);

/** Comments blanked, strings kept: several rules are about string literals. */
function stripComments(src: string): string {
    const out = src.split("");
    const blank = (from: number, to: number) => { for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " "; };
    let i = 0;
    while (i < src.length) {
        const ch = src[i], next = src[i + 1];
        if (ch === "/" && next === "/") { let j = i; while (j < src.length && src[j] !== "\n") j++; blank(i, j); i = j; }
        else if (ch === "/" && next === "*") { let j = src.indexOf("*/", i + 2); j = j < 0 ? src.length : j + 2; blank(i, j); i = j; }
        else if (ch === '"' || ch === "'" || ch === "`") {
            let j = i + 1;
            while (j < src.length && src[j] !== ch) { if (src[j] === "\\") j++; else if (ch !== "`" && src[j] === "\n") break; j++; }
            i = j + 1;
        } else i++;
    }
    return out.join("");
}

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

const UNIQUE = /process\.pid|randomUUID|Math\.random|crypto\.|Date\.now|performance\.now/;

const RULES: { name: string; pattern: RegExp; violates?: (code: string, match: RegExpMatchArray) => boolean }[] = [
    { name: "fixed port constant", pattern: /\b(?:const|let|var)\s+(?:[A-Z0-9]+_)*PORT(?:_[A-Z0-9]+)*\s*=\s*[1-9]\d{1,4}\b/g },
    { name: "fixed *_PORT for a spawned process", pattern: /\b\w*_PORT\b["']?\s*:\s*(?:["'`][1-9]\d*["'`]|String\(\s*[1-9]\d*\s*\))/g },
    // Another program may listen on the number that was drawn, and then answers for the server under test.
    { name: "guessed port", pattern: /\b\w*[pP]ort\w*\s*=[^;\n]*Math\.random\s*\(/g },
    { name: "fixed Bun.serve port", pattern: /\bserve\s*\(/g, violates: (code, m) => /\bport\s*:\s*[1-9]\d*/.test(balanced(code, m.index! + m[0].length - 1)) },
    { name: "fixed listen port", pattern: /\.listen\s*\(\s*(?:[1-9]\d*\b|\{[^}]*\bport\s*:\s*[1-9])/g },
    { name: "fixed host-qualified bind port", pattern: /\.bind\s*\(\s*[1-9]\d*\s*,\s*["'`]/g },
    // A port the OS chose for one socket is free in that family only; another process may hold it
    // in the other. helpers/host-interfaces.ts bindSameUdpPort retries instead of assuming.
    { name: "port reused across sockets", pattern: /\.bind\s*\(\s*(?!0\b)[A-Za-z_$][\w$.]*(?:\(\))?(?:\.port)?\s*,\s*["'`]/g },
    { name: "port reused across sockets", pattern: /\.bind\s*\(\s*\{[^}]*\bport\s*:\s*(?!0\b)[A-Za-z_$]/g },
    // The host's interfaces change under a suite (VPN and tunnel adapters come and go, and some never
    // loop link-local traffic back): helpers/host-interfaces.ts probes before it picks one.
    { name: "unprobed host interface", pattern: /\bnetworkInterfaces\s*\(/g },
    { name: "fixed temp path", pattern: /\b(?:path\.)?(?:join|resolve)\s*\(\s*(?:os\.)?tmpdir\s*\(\s*\)\s*,/g,
      violates: (code, m) => {
          const before = code.slice(Math.max(0, m.index! - 24), m.index!);
          return !/mkdtemp(?:Sync)?\s*\(\s*$/.test(before.replace(/(?:fs|fsp|promises)\.(?=mkdtemp)/, "")) && !UNIQUE.test(balanced(code, m.index! + m[0].indexOf("(")));
      } },
    { name: "fixed temp path", pattern: /`\$\{\s*(?:os\.)?tmpdir\s*\(\s*\)\s*\}[\\/]/g,
      violates: (code, m) => !UNIQUE.test(code.slice(m.index!, code.indexOf("`", m.index! + 1) + 1)) },
    // Each run leaves one more folder on the machine then.
    { name: "temp directory left behind", pattern: /\bmkdtemp(?:Sync)?\s*\(/g, violates: code => !/\brm(?:dir)?(?:Sync)?\s*\(/.test(code) },
];

const files = Bun.spawnSync(["git", "-C", ROOT, "ls-files", "--cached", "--others", "--exclude-standard",
    "*.test.ts", "*.test.mjs", "*.test.js", "tools/tests/**/*.ts", "packages/*/test/*.ts"])
    .stdout.toString().split("\n").map(line => line.trim()).filter(Boolean).filter((file, index, all) => all.indexOf(file) === index);

const sites = new Map<string, string[]>();
for (const rel of files) {
    if (rel === "tools/validate-test-isolation.ts" || rel === "tools/tests/helpers/host-interfaces.ts") continue;
    const code = stripComments(readFileSync(join(ROOT, rel), "utf8"));
    for (const rule of RULES) {
        for (const match of code.matchAll(rule.pattern)) {
            if (rule.violates && !rule.violates(code, match)) continue;
            const line = code.slice(0, match.index).split("\n").length;
            if (!sites.has(rel)) sites.set(rel, []);
            sites.get(rel)!.push(`${rel}:${line}  ${rule.name}: ${code.split("\n")[line - 1].trim().slice(0, 120)}`);
        }
    }
}

if (process.argv.includes("--print-sites")) { for (const list of sites.values()) for (const site of list) console.log(site); process.exit(0); }
if (process.argv.includes("--print-pins")) {
    console.log("const PINNED = new Map<string, number>([");
    for (const [rel, list] of [...sites].sort(([a], [b]) => a.localeCompare(b))) console.log(`    [${JSON.stringify(rel)}, ${list.length}],`);
    console.log("]);");
    process.exit(0);
}

const problems: string[] = [];
for (const [rel, list] of sites) {
    const pinned = PINNED.get(rel);
    if (pinned === undefined) problems.push(`  NEW: ${rel} — ${list.length} shared OS resource(s), no pin.\n` + list.slice(0, 5).map(s => "        " + s).join("\n"));
    else if (list.length !== pinned) problems.push(`  DRIFT: ${rel} — ${list.length} site(s), pinned at ${pinned}\n` + list.slice(0, 5).map(s => "        " + s).join("\n"));
}
for (const [rel, pinned] of PINNED) if (!sites.has(rel)) problems.push(`  STALE PIN: ${rel} — pinned at ${pinned}, none found; delete the entry`);

if (problems.length) {
    console.error(
        "Test isolation census CHANGED.\n\n" +
        "A test must not share an OS port or temp path with a concurrent copy of itself: listen on port 0\n" +
        "and read the bound port back; create temp directories with mkdtemp (or name them with the pid),\n" +
        "and delete them at the end;\n" +
        "pick host interfaces and dual-family ports through tools/tests/helpers/host-interfaces.ts.\n" +
        "Converted some? Lower that file's pin. Added one? Don't.\n",
    );
    for (const problem of problems) console.error(problem);
    process.exit(1);
}
const total = [...sites.values()].reduce((sum, list) => sum + list.length, 0);
console.log(`Test isolation OK — ${total} pinned shared-resource site(s), ${files.length} file(s) scanned.`);
