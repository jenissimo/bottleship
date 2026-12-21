/**
 * Which engine ran the guest on a profiled thread, and what every frame of its call tree is.
 *
 * v86 and WWT both name a compiled guest block after its entry address, but nothing around the
 * blocks matches: WWT's dispatcher is an anonymous `wasm-function[N]` (which on v86 IS guest
 * code), and its HLE boundary is JavaScript instead of `io_port_write32`. A frame's name alone
 * therefore does not say what it is on WWT; its position in the call tree does.
 */

import { MEM_THUNK_CODE_BASE, MEM_THUNK_CODE_SIZE } from "../src/worker/core/cpu/emulator-config";

export interface CallFrame {
  functionName: string;
  url: string;
  lineNumber: number;
  columnNumber: number;
}

export interface RawNode {
  id: number;
  callFrame: CallFrame;
  children?: number[];
  parent?: number;
}

export type Category = "wasm" | "js" | "idle" | "native";
export type GuestEngine = "wwt" | "v86";

export type OptBucket =
  | "GAME CODE (translated x86)"
  | "GAME CODE (jit blocks)"
  | "our guest-side stubs (x86)"
  | "HLE crossing (guest <-> JS)"
  | "OUT trap (our HLE boundary)"
  | "our HLE (wasm hypercalls)"
  | "dispatch (WWT kernel loop)"
  | "helpers (flags, trampolines)"
  | "translator (on demand)"
  | "dispatch (main_loop)"
  | "indirect-jump (jit cache)"
  | "interpreter (non-JIT)"
  | "fpu primitives"
  | "sse primitives"
  | "mmu / decode / irq"
  | "other v86 core"
  | "JS HLE + glue"
  | "garbage collector"
  | "idle";

export const GAME_BUCKETS = new Set<OptBucket>([
  "GAME CODE (translated x86)",
  "GAME CODE (jit blocks)",
]);

/** Ours, wherever it runs. Kept apart from the engine's tax because the LEVER is different: our
 *  code is removable by us, the emulator's tax is not. */
export const OPT_OURS_BUCKETS = new Set<OptBucket>([
  "our guest-side stubs (x86)",
  "HLE crossing (guest <-> JS)",
  "OUT trap (our HLE boundary)",
  "our HLE (wasm hypercalls)",
  "JS HLE + glue",
  "garbage collector",
]);

export const OPT_TAX_BUCKETS = new Set<OptBucket>([
  "dispatch (WWT kernel loop)",
  "helpers (flags, trampolines)",
  "translator (on demand)",
  "dispatch (main_loop)",
  "indirect-jump (jit cache)",
  "interpreter (non-JIT)",
  "fpu primitives",
  "sse primitives",
  "mmu / decode / irq",
  "other v86 core",
]);

/** v86's named JIT block: `g<entry addr, 8 hex>@t<wasm table index>` (jit.rs, emitted when
 *  JIT_FUNCTION_NAMES is on). The ADDRESS is authoritative — table slots get recycled. */
export const NAMED_JIT_BLOCK = /^g([0-9a-f]{8})@t(\d+)$/;

/** A WWT-translated function: `x86_<entry>`, or `<symbol>@<entry>` when the image has a name for
 *  it. Same spellings as src/worker/wwt/traps.ts. */
const WWT_BLOCK = /(?:^x86_|@)([0-9a-f]+)$/i;

/** The WWT compiler running inside the worker: its export, or anything in its Rust crate. */
const WWT_TRANSLATOR = /^wwt_translate|_3wwt/;

const PORT_WRITE = /^(?:handlePortWrite|_handlePortWriteSlow)$/;
/** Host timers served in place at a slice deadline. They run under the guest, but are not a call
 *  the guest made. */
const TIMER_CALLBACK = /(?:^|\.)onTimerDeadline$/;

/** True for a compiled v86 guest block under EITHER naming — anonymous `wasm-function[N]` from an
 *  artifact built without JIT_FUNCTION_NAMES, or the named form above. */
export function isJitBlockName(name: string): boolean {
  return /^wasm-function\[\d+\]$/.test(name) || NAMED_JIT_BLOCK.test(name);
}

export function classifyFrame(frame: CallFrame): Category {
  const url = frame.url ?? "";
  const name = frame.functionName ?? "";
  // A SOURCE file whose name merely contains "wasm" is not wasm. `d3d9-wasm-arena.ts` is
  // TypeScript that writes into a wasm arena, and calling it wasm moved its whole cost out
  // of the JS bucket and into the emulator's — the roll-up then blamed v86 for our own
  // recorder. Only a real wasm module (no source extension, or an actual .wasm url) counts.
  const isSourceFile = /\.(ts|tsx|js|mjs|cjs|jsx)(\?|$)/.test(url);
  if (!isSourceFile && url.includes("wasm")) return "wasm";
  if (!name && !url) return "native";
  if (name === "(idle)" || name === "(root)" || name === "(program)") return "idle";
  return "js";
}

function isThunkCode(address: number): boolean {
  return address >= MEM_THUNK_CODE_BASE && address < MEM_THUNK_CODE_BASE + MEM_THUNK_CODE_SIZE;
}

function wwtBlockAddress(frame: CallFrame): number | null {
  if (classifyFrame(frame) !== "wasm") return null;
  const hex = WWT_BLOCK.exec(frame.functionName ?? "")?.[1];
  return hex ? parseInt(hex, 16) : null;
}

function isTranslator(frame: CallFrame): boolean {
  return classifyFrame(frame) === "wasm" && WWT_TRANSLATOR.test(frame.functionName ?? "");
}

export function detectEngine(nodes: Iterable<RawNode>): GuestEngine | null {
  let v86 = false;
  for (const { callFrame } of nodes) {
    if (wwtBlockAddress(callFrame) !== null || isTranslator(callFrame)) return "wwt";
    v86 ||= NAMED_JIT_BLOCK.test(callFrame.functionName ?? "")
      || (classifyFrame(callFrame) === "wasm" && /v86|jit_find_cache_entry|^main_loop$/.test(`${callFrame.url} ${callFrame.functionName}`));
  }
  return v86 ? "v86" : null;
}

/** Bucket of a v86 (or engine-less) frame. Names are enough there. */
function v86Bucket(frame: CallFrame): OptBucket {
  const name = frame.functionName ?? "";
  if (name === "(idle)" || name === "(program)" || name === "(root)") return "idle";
  if (name === "(garbage collector)") return "garbage collector";
  // v86 WASM sub-buckets keyed by name (robust even when the JIT-block url
  // lacks a "wasm" substring, which classifyFrame relies on).
  if (name === "main_loop") return "dispatch (main_loop)";
  if (name.includes("jit_find_cache_entry")) return "indirect-jump (jit cache)";
  if (name.includes("interpreter")) return "interpreter (non-JIT)";
  if (/^(fpu_|f80_|f64_|f32_)/.test(name)) return "fpu primitives";
  // v86 names its vector helpers after the OPCODE, never "sse_": instr_660FED (paddsw),
  // instr_0F59 (mulps), instr_F30F10 (movss). A 66/F2/F3-prefixed 0F helper is always a vector
  // op; for the unprefixed form only the vector opcode ranges count (plain 0F is mostly
  // Jcc/imul/bit ops).
  if (/^sse_/.test(name)) return "sse primitives";
  const vec = /^instr_(66|F2|F3)?0F([0-9A-F]{2})(_reg|_mem)?$/.exec(name);
  if (vec) {
    if (vec[1]) return "sse primitives";
    const op = parseInt(vec[2]!, 16);
    const isVector = (op >= 0x10 && op <= 0x17) || (op >= 0x28 && op <= 0x2f)
      || (op >= 0x50 && op <= 0x77) || (op >= 0x7e && op <= 0x7f)
      || (op >= 0xc2 && op <= 0xc6) || (op >= 0xd0 && op <= 0xff);
    if (isVector) return "sse primitives";
  }
  // OUR OWN WinAPI boundary, not the emulator's cost. Every guest call into an HLE module
  // leaves the JIT through `OUT dx,eax`. Bucketed apart because the lever is ours (a guest-side
  // stub removes the crossing entirely).
  if (name === "instr32_EF" || name === "instr16_EF"
    || name.includes("io_port_write") || name.includes("io_port_read")
    || name.includes("test_privileges_for_io")) {
    return "OUT trap (our HLE boundary)";
  }
  // OUR HLE running inside the engine: the hypercall tiers (CLAUDE.md 3.7) and the EAGL
  // token layer. These are v86-hosted but they are our code and our lever.
  if (name.includes("hypercall")) return "our HLE (wasm hypercalls)";

  // Rust name mangling: v0 (`_RNvNt…`) length-prefixes each path segment, so a helper reads
  // as `…12safe_write32` and only a substring test matches it.
  if (
    name.includes("tlb_") ||
    name.includes("safe_read") ||
    name.includes("safe_write") ||
    name.includes("write32_no_mmap") ||
    name.includes("read32s") ||
    name.includes("do_task_switch") ||
    name.includes("call_interrupt") ||
    name.includes("modrm_resolve") ||
    name.includes("translate_address")
  )
    return "mmu / decode / irq";
  const named = NAMED_JIT_BLOCK.exec(name);
  if (named && isThunkCode(parseInt(named[1]!, 16))) return "our guest-side stubs (x86)";
  if (isJitBlockName(name)) return "GAME CODE (jit blocks)";
  // Both manglings: v0 (`_RNvNt…`, current rustc) and the legacy v86 `_ZN3v86…`.
  if (name.startsWith("_ZN3v86") || name.startsWith("_RNv")) return "other v86 core";
  // Everything else: lean on classifyFrame for the js / idle / native split.
  const cat = classifyFrame(frame);
  if (cat === "wasm") return "other v86 core";
  if (cat === "idle") return "idle";
  return "JS HLE + glue"; // js or native
}

/** Where a sample of our own JS sits relative to the guest's call into the HLE. */
export type BoundaryZone = "drain" | "handler" | "crossing" | "outside";

interface Context {
  /** Nearest enclosing marker, self included. A guest frame starts a fresh context. */
  guest: boolean;
  port: boolean;
  drain: boolean;
  translate: boolean;
  timer: boolean;
}

export interface FrameModel {
  readonly engine: GuestEngine | null;
  bucket(id: number): OptBucket;
  zone(id: number): BoundaryZone;
  /** Entry address of the compiled guest block this frame is, or null. */
  guestAddress(id: number): number | null;
  /** The number of guest frames on the stack above and including this one. */
  guestDepth(id: number): number;
}

export function buildFrameModel(nodes: Map<number, RawNode>, parents: Map<number, number>): FrameModel {
  const engine = detectEngine(nodes.values());
  const wwt = engine === "wwt";
  const frameKey = (f: CallFrame) => `${f.url}|${f.functionName}`;
  const addresses = new Map<number, number>();
  const translatorUrls = new Set<string>();
  for (const node of nodes.values()) {
    const named = NAMED_JIT_BLOCK.exec(node.callFrame.functionName ?? "");
    const address = wwt ? wwtBlockAddress(node.callFrame) : named ? parseInt(named[1]!, 16) : null;
    if (address !== null) addresses.set(node.id, address);
    if (wwt && isTranslator(node.callFrame)) translatorUrls.add(node.callFrame.url);
  }

  // The kernel loop is the wasm function JS enters to run the guest: it calls translated code
  // directly and nothing in wasm calls it. Identified by function, so a sample whose tree node
  // happens to have no guest child is still recognised.
  const kernel = new Set<string>();
  if (wwt) {
    for (const id of addresses.keys()) {
      const parentId = parents.get(id);
      const parent = parentId === undefined ? undefined : nodes.get(parentId);
      if (!parent || addresses.has(parent.id) || classifyFrame(parent.callFrame) !== "wasm") continue;
      const grandId = parents.get(parent.id);
      const grand = grandId === undefined ? undefined : nodes.get(grandId);
      if (!grand || classifyFrame(grand.callFrame) !== "wasm") kernel.add(frameKey(parent.callFrame));
    }
  }

  const contexts = new Map<number, Context>();
  const NONE: Context = { guest: false, port: false, drain: false, translate: false, timer: false };
  const contextOf = (id: number): Context => {
    const chain: number[] = [];
    const seen = new Set<number>();
    let cur: number | undefined = id;
    while (cur !== undefined && !contexts.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      chain.push(cur);
      cur = parents.get(cur);
    }
    let above = (cur !== undefined ? contexts.get(cur) : undefined) ?? NONE;
    for (let i = chain.length - 1; i >= 0; i--) {
      const at = chain[i]!;
      const frame = nodes.get(at)?.callFrame;
      const name = frame?.functionName ?? "";
      above = addresses.has(at)
        ? { ...NONE, guest: true }
        : {
          guest: above.guest,
          port: above.port || PORT_WRITE.test(name),
          drain: above.drain || name === "drainWriteBuffer",
          translate: above.translate || name === "translateAt" || (!!frame && translatorUrls.has(frame.url)),
          timer: above.timer || TIMER_CALLBACK.test(name),
        };
      contexts.set(at, above);
    }
    return contexts.get(id) ?? NONE;
  };

  const wwtBucket = (id: number, frame: CallFrame): OptBucket => {
    const name = frame.functionName ?? "";
    if (name === "(idle)" || name === "(program)" || name === "(root)") return "idle";
    if (name === "(garbage collector)") return "garbage collector";
    const address = addresses.get(id);
    if (address !== undefined) return isThunkCode(address) ? "our guest-side stubs (x86)" : "GAME CODE (translated x86)";
    const ctx = contextOf(id);
    if (ctx.translate) return "translator (on demand)";
    if (classifyFrame(frame) === "wasm") {
      if (kernel.has(frameKey(frame))) return "dispatch (WWT kernel loop)";
      if (/^(?:wasm-to-js|js-to-wasm)/.test(name)) return "HLE crossing (guest <-> JS)";
      // `helper_*` is emitted into every translated module; an anonymous wasm function that
      // itself calls guest code is a trampoline around a translated entry.
      if (name.startsWith("helper_") || trampolines().has(id)) return "helpers (flags, trampolines)";
      return "our HLE (wasm hypercalls)";
    }
    if (ctx.guest && !ctx.port && !ctx.timer) return "HLE crossing (guest <-> JS)";
    return "JS HLE + glue";
  };

  let trampolineIds: Set<number> | null = null;
  const trampolines = (): Set<number> => {
    if (trampolineIds) return trampolineIds;
    trampolineIds = new Set();
    for (const id of addresses.keys()) {
      const parentId = parents.get(id);
      if (parentId !== undefined && !addresses.has(parentId)) trampolineIds.add(parentId);
    }
    return trampolineIds;
  };

  const buckets = new Map<number, OptBucket>();
  return {
    engine,
    guestAddress: id => addresses.get(id) ?? null,
    bucket(id) {
      let b = buckets.get(id);
      if (b === undefined) {
        const node = nodes.get(id);
        b = !node ? "idle" : wwt ? wwtBucket(id, node.callFrame) : v86Bucket(node.callFrame);
        buckets.set(id, b);
      }
      return b;
    },
    zone(id) {
      const ctx = contextOf(id);
      if (ctx.drain) return "drain";
      if (ctx.port) return "handler";
      return ctx.guest && !ctx.timer ? "crossing" : "outside";
    },
    guestDepth(id) {
      let depth = 0;
      const seen = new Set<number>();
      for (let cur: number | undefined = id; cur !== undefined && !seen.has(cur); cur = parents.get(cur)) {
        seen.add(cur);
        if (addresses.has(cur)) depth++;
      }
      return depth;
    },
  };
}

// ─── Guest symbols ────────────────────────────────────────────────────────────

export interface ModuleRange { name: string; base: number; end: number }

/**
 * Loaded PE modules, from the `bottleship.modules` mark the harness emits with `threadMarks`.
 * Translated functions carry their address in the name, so a module list is all it takes to turn
 * them into `module+rva` — unlike v86's anonymous blocks, nothing has to be sampled.
 */
export function extractModules(events: Iterable<{ name?: string; args?: unknown }>): ModuleRange[] {
  let ranges: ModuleRange[] = [];
  for (const ev of events) {
    if (ev.name !== "bottleship.modules") continue;
    const args = ev.args as { data?: { detail?: unknown }; detail?: unknown } | undefined;
    let detail: unknown = args?.data?.detail ?? args?.detail;
    // performance.mark's detail reaches the trace JSON-encoded, on top of our own encoding.
    for (let i = 0; i < 2 && typeof detail === "string"; i++) {
      try { detail = JSON.parse(detail); } catch { break; }
    }
    if (!Array.isArray(detail)) continue;
    const rows = detail.filter((r): r is [string, number, number] =>
      Array.isArray(r) && typeof r[0] === "string" && Number.isFinite(r[1]) && r[2] > 0);
    if (rows.length > ranges.length) ranges = rows.map(([name, base, size]) => ({ name, base, end: base + size }));
  }
  return ranges;
}

export function guestLabel(address: number, modules: readonly ModuleRange[]): string {
  const hex = (v: number) => `0x${v.toString(16)}`;
  const m = modules.find(r => r.base <= address && address < r.end);
  if (m) return `${m.name}+${hex(address - m.base)}`;
  if (isThunkCode(address)) return `THUNK_CODE+${hex(address - MEM_THUNK_CODE_BASE)}`;
  return "";
}
