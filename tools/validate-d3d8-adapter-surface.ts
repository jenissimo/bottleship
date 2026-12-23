#!/usr/bin/env bun
/**
 * Gate step: the D3D8 device adapter is reached ONLY through its methods.
 *
 * The split engine (render/split/) records a device's API surface at the method boundary and
 * replays it on a render twin in another worker. A module that writes an adapter field
 * (`device.viewport = vp`), mutates one of its collections (`device.texSurfaces.set(...)`),
 * drives its executor (`device.renderer.x(...)`), mutates its shader registry
 * (`device.shaders.createVertexShader(...)`) or flags a texture for upload behind its back
 * (`surface.gpuNeedsUpload = true`) changes state no recorder sees: the twin silently
 * renders something else. backends/webgpu/d3d8/ owns the adapter and may do all of it;
 * everything else may READ fields and CALL methods.
 *
 * WHAT IT MATCHES, and what that misses: a receiver NAMED like a D3D8 device
 * (`device`, `adapter`, `d`, `dev`, `srcDevice`, …) in a file that is D3D8 code
 * (modules/d3d8/) or imports it. Aliasing the adapter or one of its records first
 * (`const vb = device.vbData.get(p); vb.size = 0`) walks past this; no grep can close that
 * without dataflow. Sites that remain are PINNED per file and rule, exactly, so the class can
 * shrink but never grow.
 *
 * The matcher is checked against planted bypasses on every run (SELF_TEST below): a gate
 * that cannot fail is worse than none.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

const ROOT = join(import.meta.dir, "..", "src", "worker");
const OWNER_DIR = "backends/webgpu/d3d8/";

const RECV = String.raw`(?<![\w$.])(?:device|adapter|dev|d|d3d8Device|srcDevice|dstDevice|srcAdapter|dstAdapter|owner)[!?]?`;
const DOT = String.raw`\s*\??\.\s*`;
/** A member chain after the receiver: `.a`, `.a.b`, `.a[i].b`. */
const CHAIN = String.raw`(?:${DOT}[\w$]+(?:\s*!)?|\s*\[[^\]\n]*\])+`;
const ASSIGN_OP = String.raw`(?:[-+*/%&|^]|<<|>>>?|\*\*|\?\?|&&|\|\|)?=(?!=)`;
const MUTATORS = String.raw`(?:set\w*|delete\w*|clear\w*|add|push|pop|shift|unshift|splice|fill|copyWithin|sort|reverse|note\w*|complete\w*|create\w*|destroy|invalidate\w*)`;

type Rule = "field-write" | "member-mutation" | "renderer" | "upload-flag";

const RULES: ReadonlyArray<{ rule: Rule; re: RegExp; what: string }> = [
    {
        rule: "field-write",
        re: new RegExp(String.raw`${RECV}${CHAIN}\s*${ASSIGN_OP}|(?:\+\+|--)\s*${RECV}${CHAIN}|${RECV}${CHAIN}\s*(?:\+\+|--)`, "g"),
        what: "assigns an adapter field or a member of one",
    },
    {
        rule: "member-mutation",
        re: new RegExp(String.raw`${RECV}${DOT}(?!renderer\b)[\w$]+(?:\s*!)?${DOT}${MUTATORS}\s*\(`, "g"),
        what: "mutates a collection or sub-object the adapter owns (maps, the shader registry, the write ledger)",
    },
    {
        rule: "renderer",
        re: new RegExp(String.raw`${RECV}${DOT}renderer\b`, "g"),
        what: "reaches the adapter's executor directly",
    },
    {
        rule: "upload-flag",
        re: new RegExp(String.raw`\.\s*(?:gpuNeedsUpload|contentVersion)\s*${ASSIGN_OP}`, "g"),
        what: "marks a texture for upload outside its device",
    },
];

/** One planted bypass per rule shape; each must be found by exactly the named rule. */
const SELF_TEST: ReadonlyArray<[Rule, string]> = [
    ["field-write", "device.viewport = vp;"],
    ["field-write", "adapter.depthStencilSurfacePtr = 0;"],
    ["field-write", "device.textures[i] = null;"],
    ["field-write", "d.streamSources[0].vb = 0;"],
    ["field-write", "device.shaders.activeVsHandle = 3;"],
    ["field-write", "device!.presentWindow ??= 1;"],
    ["field-write", "dev.fvf++;"],
    ["member-mutation", "device.texSurfaces.set(ptr, surface);"],
    ["member-mutation", "dstDevice?.vbData.delete(ptr);"],
    ["member-mutation", "device.shaders.createVertexShader(a, b, mem);"],
    ["member-mutation", "device.shaders.setPixelShaderConstant(a, b, c, mem);"],
    ["member-mutation", "adapter?.gpuWrites.noteCpuWrite(surface);"],
    ["renderer", "d3d8Device.renderer.setDebugToggle(t, e, v);"],
    ["renderer", "const exec = adapter?.renderer;"],
    ["upload-flag", "if (destSurface) destSurface.gpuNeedsUpload = true;"],
    ["upload-flag", "surface.contentVersion = (surface.contentVersion ?? 0) + 1;"],
];
/** Spellings that must NOT match: reads and sanctioned method calls. */
const SELF_TEST_CLEAN: readonly string[] = [
    "if (device.viewport.width === 0) return;",
    "device.setViewportValues(vp);",
    "const vb = device.vbData.get(ptr);",
    "device.registerTexture(texPtr, surface);",
    "if (device.recordingStateBlock) device.recordStateBlock(entry);",
    "const ok = device.shaders.getVsObject(token) !== undefined;",
    "x = device.fvf === 0;",
    "surface.gpuNeedsUpload === true;",
];

/** Sites that predate the rule, pinned EXACTLY per file and rule. */
const PINNED = new Map<string, number>([
    // A Bink copy into a DirectDraw surface: DDraw surfaces have no device to route through.
    ["modules/binkw32.ts|upload-flag", 1],
]);

function walk(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p, out);
        else if (name.endsWith(".ts")) out.push(p);
    }
    return out;
}

/** Comments and string/template literals blanked, line structure kept. */
function stripNonCode(src: string): string {
    const out = src.split("");
    let i = 0;
    const blank = (from: number, to: number) => {
        for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
    };
    while (i < src.length) {
        const ch = src[i]!, next = src[i + 1];
        if (ch === "/" && next === "/") {
            let j = i; while (j < src.length && src[j] !== "\n") j++;
            blank(i, j); i = j;
        } else if (ch === "/" && next === "*") {
            let j = src.indexOf("*/", i + 2); j = j < 0 ? src.length : j + 2;
            blank(i, j); i = j;
        } else if (ch === '"' || ch === "'" || ch === "`") {
            let j = i + 1;
            while (j < src.length) {
                if (src[j] === "\\") { j += 2; continue; }
                if (src[j] === ch) { j++; break; }
                if (ch !== "`" && src[j] === "\n") break;
                j++;
            }
            blank(i + 1, j - 1 > i ? j - 1 : i + 1); i = j;
        } else {
            i++;
        }
    }
    return out.join("");
}

function matches(code: string): { rule: Rule; line: number }[] {
    const found: { rule: Rule; line: number }[] = [];
    code.split(/\r?\n/).forEach((text, i) => {
        for (const { rule, re } of RULES) {
            re.lastIndex = 0;
            while (re.exec(text) !== null) found.push({ rule, line: i + 1 });
        }
    });
    return found;
}

const problems: string[] = [];

for (const [rule, snippet] of SELF_TEST) {
    const got = matches(snippet).map((m) => m.rule);
    if (!got.includes(rule)) problems.push(`  SELF-TEST: \`${snippet}\` is a ${rule} bypass the matcher does not see`);
}
for (const snippet of SELF_TEST_CLEAN) {
    const got = matches(snippet);
    if (got.length > 0) problems.push(`  SELF-TEST: \`${snippet}\` is sanctioned but matched ${got.map((m) => m.rule).join(",")}`);
}

/** D3D8 code: the module itself, or a file that imports it or the adapter. */
const D3D8_IMPORT = /from\s+["'][^"']*(?:modules\/d3d8\/|\/d3d8\/shared-state|\.\/d3d8\/|d3d8-device-adapter)[^"']*["']/;

const seen = new Map<string, number>();
const sites = new Map<string, string[]>();
let scanned = 0;
for (const file of walk(ROOT)) {
    const rel = relative(ROOT, file).split(sep).join("/");
    if (rel.startsWith(OWNER_DIR)) continue;
    const raw = readFileSync(file, "utf8");
    if (!rel.startsWith("modules/d3d8/") && !D3D8_IMPORT.test(raw)) continue;
    scanned++;
    const lines = raw.split(/\r?\n/);
    for (const { rule, line } of matches(stripNonCode(raw))) {
        const key = `${rel}|${rule}`;
        seen.set(key, (seen.get(key) ?? 0) + 1);
        if (!sites.has(key)) sites.set(key, []);
        sites.get(key)!.push(`        ${rel}:${line}  ${(lines[line - 1] ?? "").trim()}`);
    }
}

if (process.argv.includes("--print-pins")) {
    console.log("const PINNED = new Map<string, number>([");
    for (const [key, n] of [...seen.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        console.log(`    [${JSON.stringify(key)}, ${n}],`);
    }
    console.log("]);");
    process.exit(0);
}

const what = new Map(RULES.map((r) => [r.rule, r.what]));
for (const [key, found] of seen) {
    const pinned = PINNED.get(key);
    const rule = key.slice(key.indexOf("|") + 1) as Rule;
    if (pinned === undefined) {
        problems.push(`  NEW: ${key} — ${found} site(s) that ${what.get(rule)}:\n${(sites.get(key) ?? []).slice(0, 5).join("\n")}`);
    } else if (found !== pinned) {
        problems.push(`  DRIFT: ${key} — ${found} site(s), pinned at ${pinned}\n${(sites.get(key) ?? []).slice(0, 5).join("\n")}`);
    }
}
for (const [key, pinned] of PINNED) {
    if (!seen.has(key)) problems.push(`  STALE PIN: ${key} — pinned at ${pinned}, none found; delete the entry`);
}

if (problems.length > 0) {
    console.error(
        "D3D8 adapter surface CHANGED.\n\n" +
        "Code outside backends/webgpu/d3d8/ changed D3D8 device state without a method call, so a\n" +
        "split render twin would never see it. Add (or use) an adapter method that does it.\n" +
        "Removed one? Lower that pin. Added one? Don't.\n",
    );
    for (const p of problems) console.error(p);
    process.exit(1);
}

const total = [...seen.values()].reduce((a, b) => a + b, 0);
console.log(
    `D3D8 adapter surface OK — ${scanned} D3D8 file(s) outside ${OWNER_DIR}, ${total} pinned site(s), ` +
    `matcher self-test ${SELF_TEST.length}+${SELF_TEST_CLEAN.length}.`,
);
