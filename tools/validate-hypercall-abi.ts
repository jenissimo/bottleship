/**
 * Gate step: the HYPERCALL_PAGE ABI is declared TWICE — once in Rust
 * (the owned WWT sidecar layout, or v86 with --legacy) and once in TS
 * (src/worker/core/cpu/hypercall-data.ts) — and the only thing holding the two
 * copies together is a comment saying "must match hypercall.rs".
 *
 * A drift here is silent and vicious: JS publishes a value at one offset, WASM reads
 * another, and the guest gets a plausible-looking wrong answer with no fault, no log
 * and no crash. (This validator exists because a stale `OFF_HC_FALLBACK_COUNTS = 0x0C0`
 * sat in the TS file pointing at 68 bytes nothing ever wrote — overlapping the dispatch
 * table — and was read back as if it were data.)
 *
 * Four rules:
 *   1. Every OFF_HC_* name declared on BOTH sides must carry the same value.
 *   2. Every handler id TS can write into the dispatch table must have a Rust dispatch
 *      arm. A missing arm is not a crash — the match falls through to `_ => false` and
 *      the call quietly takes the slow JS path forever.
 *   3. No offset may point past the end of HYPERCALL_PAGE.
 *   4. No two slots may OVERLAP. Rules 1–3 could not see the very drift this header
 *      describes: a TS-only offset is skipped by rule 1 (no Rust counterpart to disagree
 *      with) and passes rule 3 (it is inside the page) while its 68 bytes sit on top of
 *      the dispatch table. An offset is only meaningful against its neighbours, so the
 *      check has to be about EXTENTS.
 *
 * Extents come from the Rust layout table at the top of hypercall.rs — which is why that
 * comment is parsed rather than trusted: it is the one place the array lengths are
 * written down ([u8; 4096], [u32; 256], …). A slot the table does not document is sized
 * from its `HC_*_SLOTS`/`_COUNT` companion (× 4) if it has one, else as a bare u32.
 *
 * Names declared on only one side are listed, not failed: some slots are legitimately
 * one-sided (JS-only bookkeeping, Rust-internal relative offsets).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const REPO = resolve(import.meta.dir, "..");
const LEGACY = process.argv.includes("--legacy");
const WWT_DIR = "tools/build-wwt-hypercall/";
const RUST = LEGACY ? "vendor/v86/src/rust/cpu/hypercall.rs" : WWT_DIR + "hypercall-layout.rs";
const TS = "src/worker/core/cpu/hypercall-data.ts";

const read = (file: string) => readFileSync(resolve(REPO, file), "utf8");
const rust = read(RUST);
const dispatchRust = LEGACY ? rust : read(WWT_DIR + "hypercall.rs");
const ts = read(TS) + "\n" + read("src/worker/core/cpu/inner-loop-handler-ids.ts") + (LEGACY ? "" : "\n" + read("src/worker/core/cpu/hypercall-event-mirror.ts"));

const num = (raw: string) => Number(raw.replaceAll("_", ""));

/** `const OFF_HC_FOO: usize = 0x123;` (optionally pub / pub(crate)) */
function rustOffsets(src: string): Map<string, number> {
    const out = new Map<string, number>();
    const re = /^\s*(?:pub(?:\([a-z]+\))?\s+)?const\s+(OFF_HC_[A-Z0-9_]+)\s*:\s*(?:usize|u32)\s*=\s*(0[xX][0-9a-fA-F_]+|\d[\d_]*)\s*;/gm;
    for (const m of src.matchAll(re)) out.set(m[1]!, num(m[2]!));
    return out;
}

/** `const OFF_HC_FOO = 0x123;` (optionally export) */
function tsOffsets(src: string): Map<string, number> {
    const out = new Map<string, number>();
    const re = /^\s*(?:export\s+)?const\s+(OFF_HC_[A-Z0-9_]+)\s*=\s*(0[xX][0-9a-fA-F_]+|\d[\d_]*)\s*;/gm;
    for (const m of src.matchAll(re)) out.set(m[1]!, num(m[2]!));
    return out;
}

/**
 * The `//!   0x1100: hc_fls_allocated [u8; 129] — …` layout table. Offset -> byte extent.
 * `u32`/`i32` are 4; `[uN; C]` is C * N/8.
 */
function docExtents(src: string): Map<number, { name: string; size: number }> {
    const out = new Map<number, { name: string; size: number }>();
    const re = /^\/\/!\s+(0[xX][0-9a-fA-F_]+):\s+(\S+)\s+(\[\s*[iu](\d+)\s*;\s*(\d[\d_]*)\s*\]|[iu](?:8|16|32|64))/gm;
    for (const m of src.matchAll(re)) {
        const offset = num(m[1]!);
        const size = m[4]
            ? (num(m[5]!) * Number(m[4]) / 8)
            : Number(m[3]!.slice(1)) / 8;
        out.set(offset, { name: m[2]!, size });
    }
    return out;
}

/** `const HC_HANDLER_SLOTS = 256;` / `: usize = 256;`, either side. */
function slotCounts(...sources: string[]): Map<string, number> {
    const out = new Map<string, number>();
    const re = /^\s*(?:pub(?:\([a-z]+\))?\s+|export\s+)?const\s+([A-Z0-9_]+(?:_SLOTS|_COUNT|_SLOT_COUNT))\s*(?::\s*\w+\s*)?=\s*(0[xX][0-9a-fA-F_]+|\d[\d_]*)\s*;/gm;
    for (const src of sources) for (const m of src.matchAll(re)) out.set(m[1]!, num(m[2]!));
    return out;
}

const pageSizeMatch = LEGACY
    ? rust.match(/static\s+mut\s+HYPERCALL_PAGE\s*:\s*\[u8;\s*(\d[\d_]*)\s*\]/)
    : rust.match(/const\s+HYPERCALL_PAGE_SIZE\s*:\s*u32\s*=\s*(\d[\d_]*)\s*;/);
if (!pageSizeMatch) {
    console.error(`Could not find the HYPERCALL_PAGE declaration in ${RUST}.`);
    console.error("This validator cannot check an ABI it cannot locate — fix the parser, do not delete the step.");
    process.exit(1);
}
const PAGE_SIZE = num(pageSizeMatch[1]!);

const rOff = rustOffsets(rust);
const tOff = tsOffsets(ts);

// Rust dispatch arms: `82 => handle_get_capture(),` plus the `128..=255 =>` band.
const dispatched = new Set<number>();
let bandLo = -1, bandHi = -1;
for (const m of rust.matchAll(/^\s*(\d+)\s*=>\s*\w+\(/gm)) dispatched.add(Number(m[1]!));
const band = rust.match(/^\s*(\d+)\s*\.\.=\s*(\d+)\s*=>/m);
if (band) { bandLo = Number(band[1]!); bandHi = Number(band[2]!); }
const isDispatched = (id: number) => dispatched.has(id) || (id >= bandLo && id <= bandHi && bandLo >= 0);

// TS handler ids: `const HANDLER_FOO = 82;` (exported or not).
const tsHandlers = new Map<string, number>();
for (const m of ts.matchAll(/^\s*(?:export\s+)?const\s+(HANDLER_[A-Z0-9_]+)\s*=\s*(\d+)\s*;/gm)) {
    tsHandlers.set(m[1]!, Number(m[2]!));
}

const errors: string[] = [];

// Rule 1 — shared names must agree.
const shared: string[] = [];
for (const [name, rv] of rOff) {
    const tv = tOff.get(name);
    if (tv === undefined) continue;
    shared.push(name);
    if (tv !== rv) {
        errors.push(
            `${name}: Rust 0x${rv.toString(16)} vs TS 0x${tv.toString(16)}\n` +
            `      ${RUST} and ${TS} disagree — JS would write where WASM does not read.`,
        );
    }
}

// The backends have independent native capabilities. The legacy contract still requires
// every TS handler. The WWT dispatcher exposes its own list and explicitly falls back on
// other IDs, so validate that list against both the source dispatch and the actual Wasm.
let checkedHandlers = tsHandlers.size;
if (LEGACY) {
    // registerFunction keeps these from a backend that does not report its handlers.
    const wwtOnly = /const WWT_ONLY_HANDLERS = new Set\(\[([\s\S]*?)\]\)/.exec(ts)?.[1]?.match(/HANDLER_\w+/g) ?? [];
    for (const [name, id] of tsHandlers) {
        if (!isDispatched(id) && !wwtOnly.includes(name)) errors.push(`${name} = ${id}: no dispatch arm in ${RUST}`);
    }
} else {
    const insertIds = (target: Set<number>, text: string) => {
        for (const arm of text.trim().split(/\s*\|\s*/)) {
            const range = /^(\d+)(?:\s*\.\.=\s*(\d+))?$/.exec(arm);
            if (!range) throw new Error(`Unrecognized WWT hypercall arm: ${arm}`);
            const first = Number(range[1]);
            const last = Number(range[2] ?? range[1]);
            if (first < 1 || last >= 256 || first > last) throw new Error(`Invalid WWT hypercall interval: ${arm}`);
            for (let id = first; id <= last; id++) target.add(id);
        }
    };
    const published = /fn supports_handler\([^)]*\)[^{]*\{\s*matches!\(id,\s*([0-9 |.=]+)\)/.exec(dispatchRust)?.[1];
    if (published === undefined) throw new Error("Cannot parse WWT supports_handler source");
    const supported = new Set<number>();
    insertIds(supported, published);
    const handle = dispatchRust.slice(dispatchRust.indexOf("unsafe fn handle("), dispatchRust.indexOf("pub extern \"C\" fn supports_handler"));
    const arms = new Set<number>();
    for (const [, arm] of handle.matchAll(/^ {8}([0-9 |.=]+) =>/gm)) insertIds(arms, arm!);
    if (supported.size === 0 || arms.size === 0) throw new Error("WWT handler parser matched no IDs");
    // Clock leaves may be inlined in both public entry points ahead of the shared match.
    const ownDispatch = dispatchRust.slice(dispatchRust.indexOf('pub unsafe extern "C" fn dispatch('),
        dispatchRust.indexOf("unsafe fn lookup_handler("));
    const specialized = new Map<number, number>();
    for (const [, arm] of ownDispatch.matchAll(/^ {4}if handler == (\d+) \{\s*record_success\([\s\S]*?return 1;\s*}/gm)) {
        const id = Number(arm);
        specialized.set(id, (specialized.get(id) ?? 0) + 1);
    }
    for (const [id, entries] of specialized) {
        if (entries !== 2) errors.push(`WWT handler ${id}: specialization must appear in both entry points`);
        arms.add(id);
    }
    checkedHandlers = supported.size;

    const bridge = read("src/worker/wwt/hypercall.ts");
    const pageSize = /\bconst PAGE_SIZE = (\w+);/.exec(bridge)?.[1];
    const abiVersion = /\bconst ABI_VERSION = (\d+);/.exec(bridge)?.[1];
    if (pageSize === undefined || num(pageSize) !== PAGE_SIZE) {
        errors.push("WWT Rust page extent differs from the native memory allocated by the TS bridge");
    }
    const mod = new WebAssembly.Module(readFileSync(resolve(REPO, "public/wwt-hypercall.wasm")));
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 65536, shared: true });
    const { exports } = new WebAssembly.Instance(mod, { env: { memory, ...Object.fromEntries(
        WebAssembly.Module.imports(mod).filter(entry => entry.kind === "function").map(entry => [entry.name, () => 0])) } });
    if (abiVersion === undefined || typeof exports.abi_version !== "function" || exports.abi_version() !== Number(abiVersion)) {
        errors.push("WWT hypercall ABI version does not match the shipped module");
    }
    if (typeof exports.supports_handler !== "function") throw new Error("Shipped WWT hypercall has no capability export");
    const supports = exports.supports_handler as (id: number) => number;
    for (let id = 0; id <= 256; id++) {
        if (supported.has(id) !== arms.has(id) || supports(id) !== Number(supported.has(id))) {
            errors.push(`WWT handler ${id}: source dispatch, capability declaration and Wasm disagree`);
        }
    }
    for (const name of tOff.keys()) {
        if (!rOff.has(name)) errors.push(`TS slot ${name} is missing from the owned WWT layout`);
    }
}

// Rule 3 — nothing may point past the page.
for (const [name, v] of [...rOff, ...tOff]) {
    if (v >= PAGE_SIZE) {
        errors.push(`${name} = 0x${v.toString(16)} is at/past the end of HYPERCALL_PAGE (${PAGE_SIZE} bytes).`);
    }
}

// Rule 4 — no two slots may overlap.
const doc = docExtents(rust);
const counts = slotCounts(rust, ts);

/** `OFF_HC_A_B_C` -> the widest `HC_A_B_C_SLOTS` / `HC_A_B_SLOTS` / … that is declared. */
function slotCountFor(name: string): number | undefined {
    const words = name.replace(/^OFF_(HC_)?/, "").split("_");
    for (let take = words.length; take > 0; take--) {
        const stem = `HC_${words.slice(0, take).join("_")}`;
        for (const suffix of ["_SLOTS", "_COUNT", "_SLOT_COUNT"]) {
            const n = counts.get(stem + suffix);
            if (n !== undefined) return n;
        }
    }
    return undefined;
}

const slots: { name: string; start: number; end: number; sized: string }[] = [];
for (const name of new Set([...rOff.keys(), ...tOff.keys()])) {
    const start = rOff.get(name) ?? tOff.get(name)!;
    const documented = doc.get(start);
    const declared = documented ? undefined : slotCountFor(name);
    const size = documented?.size ?? (declared !== undefined ? declared * 4 : 4);
    const sized = documented ? "layout table" : declared !== undefined ? `${declared} slots x u32` : "u32";
    if (start + size > PAGE_SIZE) errors.push(`${name}: extent exceeds the hypercall page`);
    slots.push({ name, start, end: start + size, sized });
}
slots.sort((a, b) => a.start - b.start || a.end - b.end);
for (let i = 1; i < slots.length; i++) {
    const prev = slots[i - 1]!, cur = slots[i]!;
    if (cur.start < prev.end) {
        errors.push(
            `${cur.name} (0x${cur.start.toString(16)}..0x${cur.end.toString(16)}, ${cur.sized}) OVERLAPS ` +
            `${prev.name} (0x${prev.start.toString(16)}..0x${prev.end.toString(16)}, ${prev.sized})\n` +
            `      One of them is writing over the other's bytes — silently, with no fault and no log.`,
        );
    }
}

if (doc.size === 0) {
    console.error(`Parsed 0 entries from the layout table at the top of ${RUST} — the overlap rule would`);
    console.error("size every slot as a bare u32 and stop seeing array collisions. Fix the regex.");
    process.exit(1);
}

if (shared.length === 0) {
    console.error("Parsed 0 shared OFF_HC_* names — the parser has drifted from the source and this");
    console.error("step would pass no matter what the two files said. Fix the regexes.");
    process.exit(1);
}

if (errors.length > 0) {
    console.error("HYPERCALL_PAGE ABI drift between Rust and TS:\n");
    for (const e of errors) console.error(`  ${e}\n`);
    console.error(`${errors.length} violation(s).`);
    process.exit(1);
}

// Rule 5: the slab free-list link lives in the block's HEADER ZONE, at one offset below
// the user pointer, and four writers must agree on it — the Rust hypercall, the two inline
// x86 stubs (encoded as a disp8 in `[EAX-8]`), and the TS free-list walkers. A drift
// here is not a crash: one tier links through user data again, and a title that reads a
// freed object's first word (an idle widget still on its parent's list) gets our link —
// zero, for an empty bin — where a real heap left its vtable.
{
    const slabRust = LEGACY ? rust : read(WWT_DIR + "heap_slab.rs");
    const rustLink = slabRust.match(/const\s+SLAB_LINK\s*:\s*u32\s*=\s*(\d+)\s*;/);
    const memTs = readFileSync(resolve(REPO, "src/worker/modules/kernel32/memory.ts"), "utf8");
    const tsLink = memTs.match(/const\s+SLAB_LINK\s*=\s*(\d+)\s*;/);
    if (!rustLink || !tsLink) {
        console.error("SLAB_LINK not declared on both sides (hypercall.rs / kernel32/memory.ts) — the free-list link offset is unpinned.");
        process.exit(1);
    }
    if (rustLink[1] !== tsLink[1]) {
        console.error(`SLAB_LINK drift: Rust ${rustLink[1]} vs TS ${tsLink[1]} — the walkers follow a different word than the allocator writes.`);
        process.exit(1);
    }
    const disp8 = (0x100 - Number(rustLink[1])).toString(16).toUpperCase();
    for (const stub of ["src/worker/modules/kernel32/heap-slab-stubs.ts", "src/worker/modules/crt-slab-stubs.ts"]) {
        const src = readFileSync(resolve(REPO, stub), "utf8");
        const pop = src.includes(`w8(0x8B); w8(0x50); w8(0x${disp8});`);
        const push = src.includes(`w8(0x89); w8(0x50); w8(0x${disp8});`);
        if (!pop || !push) {
            console.error(`${stub}: inline free-list ${!pop ? "pop" : "push"} does not address [EAX-${rustLink[1]}] (SLAB_LINK) — the stub links through a different word than hypercall.rs.`);
            process.exit(1);
        }
    }
}

const rustOnly = [...rOff.keys()].filter(n => !tOff.has(n));
const tsOnly = [...tOff.keys()].filter(n => !rOff.has(n));
console.log(
    `Hypercall ABI OK — ${shared.length} shared offset(s) agree, ` +
    `${checkedHandlers} backend handler id(s) all dispatched, ${slots.length} slot(s) sized from ` +
    `${doc.size} layout-table entries with no overlap, page ${PAGE_SIZE} bytes ` +
    `(${rustOnly.length} Rust-only, ${tsOnly.length} TS-only slot(s)).`,
);
