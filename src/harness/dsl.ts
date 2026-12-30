/**
 * Fluent harness DSL. A chainable async builder: each verb enqueues a
 * step; `.run()` executes them in order via the injected executor and returns one
 * accumulated POJO. A thrown assertion (an expect* step the worker rejects)
 * aborts the chain and the executor auto-captures a fault snapshot.
 *
 * The builder is pure sugar over the step list — the SAME builder works in the
 * browser console (executor = facade.__runSteps) and in the CLI (executor ships
 * the steps to the page over CDP). Predicate functions (waitUntil) are serialized
 * to source so they can be evaluated inside the worker.
 */

import type { HarnessStep, HarnessRunResult } from "./types";
import { stepsToScript } from "./journal";

export type StepExecutor = (steps: HarnessStep[]) => Promise<HarnessRunResult>;

/** Replace function args with {__fn:source} markers so they survive transport
 *  and are reconstructed/evaluated in the worker. */
function ser(args: unknown[]): unknown[] {
    return args.map((a) => (typeof a === "function" ? { __fn: a.toString() } : a));
}

/** What a breakpoint should read at the moment it fires (see `breakOnExport`). */
export interface BreakCaptureSpec {
    args?: number;
    ebp?: boolean;
    follow?: Array<{ arg: number; offset?: number; len: number; label?: string }>;
    /** Register-relative reads settled at the hit: `{reg:'esi', offset:12, size:4}` reads 4 bytes
     *  at ESI+0xc; `deref:true` reads at *(ESI+0xc). */
    reads?: Array<{ reg: string; offset?: number; size?: number; deref?: boolean; label?: string }>;
    /** Snapshot the x87 stack top at the hit. Arm it at a RETURN site to capture
     *  what a float-returning guest function returned: the value comes back in
     *  ST(0), which register-relative `reads` cannot see. */
    fpu?: boolean;
    /** Backtrace frames (default 12); `false` opts out for a very hot continuous bp. */
    backtrace?: boolean | number;
    /** Raw dwords from [ESP] up (default 8). */
    stack?: number;
}

export class HarnessChain {
    private steps: HarnessStep[] = [];
    /** Last absolute pointer target this chain set — the origin `sweepTo` interpolates from. */
    private lastPointer: [number, number] | null = null;
    constructor(private readonly exec: StepExecutor) {}

    /** Generic escape hatch: enqueue any worker command. */
    call(cmd: string, ...args: unknown[]): this {
        this.steps.push({ cmd, args: ser(args) });
        return this;
    }
    /** Address the source-owning parent even after a launcher promotes its child. */
    callRoot(cmd: string, ...args: unknown[]): this {
        return this.pushWithOpts(cmd, args, { target: "root" });
    }
    private push(cmd: string, args: unknown[], label?: string): this {
        this.steps.push({ cmd, args: ser(args), label });
        return this;
    }
    /** Push a step with explicit RPC options (e.g. `target:'root'` to address the parent
     *  worker rather than a promoted child). */
    private pushWithOpts(cmd: string, args: unknown[], opts?: HarnessStep["opts"]): this {
        this.steps.push({ cmd, args: ser(args), opts });
        return this;
    }
    /** Push a step with an explicit RPC timeout (long/unbounded waits — so the
     *  default 60s RPC envelope doesn't pre-empt the verb's own deadline). */
    private pushTimed(cmd: string, args: unknown[], timeoutMs: number): this {
        this.steps.push({ cmd, args: ser(args), opts: { timeoutMs } });
        return this;
    }

    // ── lifecycle / loading (browser-only handled by the facade) ──
    /** Hard-reload ?game=dev before subsequent steps (CDP-side; safe in .run() chains). */
    reload(): this { return this.push("reload", []); }
    /** Evaluate an expression in the PAGE and return its value (CDP-side). For assertions that
     *  need the composited canvas itself — `shot` hands back a PNG, not pixels. */
    evalPage(expr: string, timeoutMs?: number): this { return this.push("evalPage", [expr, timeoutMs]); }
    /** Load a WGB. By default reloads the page first (fresh worker + code); pass `{ reload: false }` to skip.
     *  `layers` are the ids of the content layers to use instead of the default ones. */
    openWgb(idOrUrl: string, opts?: { hle?: boolean; logOnly?: boolean; reload?: boolean; args?: string; layers?: string[]; preload?: boolean; io?: import("@bottleship/formats/wgb/io-profile").WgbIoPolicy }): this {
        const reload = opts?.reload !== false;
        if (reload) this.push("reload", []);
        return this.push("openWgb", [idOrUrl, { ...opts, reload: false }]);
    }
    /** Set a worker flag for this tab, also over a reload; null removes it. */
    setWorkerFlag(key: string, value: unknown): this { return this.push("setWorkerFlag", [key, value]); }
    loadPe(url: string): this { return this.push("loadPe", [url]); }
    audioGesture(): this { return this.push("audioGesture", []); }

    // ── logging ──
    streamLogs(categories?: string[]): this { return this.push("streamLogs", [categories]); }
    /** Stop shipping log batches to the sidecar. **Bracket every measured window with this**:
     *  streaming costs real time on the WORKER thread — the exact thread a perf window is
     *  measuring — and its volume varies with what the guest happens to log, so it adds bias
     *  as well as noise. The in-memory ring keeps filling, so `logs`/`logsSince`/`report`
     *  still work; only the postMessage + WS shipping stops. Re-arm with `streamLogs()`. */
    stopLogs(): this { return this.push("stopLogs", []); }
    logs(count?: number, filter?: string): this { return this.push("logs", [count, filter]); }
    /** Widen the in-memory log ring (default 50) BEFORE a repro so the tail that led to a
     *  fault is still there when `logs`/`report` run. Resizing clears the ring. */
    logRing(size: number): this { return this.push("logRing", [size]); }
    logStats(count?: number, top?: number): this { return this.push("logStats", [count, top]); }
    markLog(label: string): this { return this.push("markLog", [label]); }
    logsSince(label: string, opts?: { filter?: string; count?: number }): this { return this.push("logsSince", [label, opts]); }
    watchLog(pattern: string, opts?: { once?: boolean }): this { return this.push("watchLog", [pattern, opts]); }
    logAgg(on = true): this { return this.push("logAgg", [on]); }
    logAggStats(top?: number): this { return this.push("logAggStats", [top]); }

    // ── waits / determinism ──
    waitForEvent(name: string, opts?: { timeoutMs?: number }): this { return this.push("waitForEvent", [name, opts]); }
    /** onModal(pattern?, reply?) — auto-answer MessageBox prompts (default: any → "ok")
     *  so unattended runs don't wedge on a modal that parks the guest thread. Armed
     *  answers survive openWgb()'s reload — and therefore later runs in the same tab. */
    onModal(pattern?: string, reply?: number | string): this { return this.push("onModal", [pattern ?? ".*", reply ?? "ok"]); }
    /** Disarm every auto-answer, so prompts reach the modal (or the assertion) again. */
    clearModals(): this { return this.push("clearModals", []); }
    /** Answer the MessageBox already on screen (onModal only pre-arms). */
    dismissModal(button: number | string = "ok", required = true): this { return this.push("dismissModal", [button, required]); }
    /** Give the file dialog on screen a name, as the user types it. onModal and dismissModal cancel it. */
    chooseFile(name: string, options?: { filter?: number; replace?: boolean }): this { return this.push("chooseFile", [name, options]); }
    /** The network permission: "state" reads it; "create" / "join" (room, server) connect, with
     *  or without an open prompt; "offline" is "Not now" for every prompt of this tab.
     *  `?lanConsent=auto` answers it unattended. */
    networkConsent(choice: "state" | "create" | "join" | "offline" = "state", room?: string, serverUrl?: string): this { return this.push("networkConsent", [choice, room, serverUrl]); }
    // These can run >60s; give the RPC envelope a deadline derived from the verb's
    // own (so the default 60s timeout doesn't spuriously abort long bring-up waits).
    waitUntil(predicate: () => boolean, opts?: { timeoutMs?: number; pollMs?: number }): this { return this.pushTimed("waitUntil", [predicate, opts], (opts?.timeoutMs ?? 30_000) + 5_000); }
    tickFrames(n: number, opts?: { timeoutMs?: number; park?: boolean }): this { return this.pushTimed("tickFrames", [n, { park: opts?.park }], opts?.timeoutMs ?? 120_000); }
    watchFrames(on = true): this { return this.push("watchFrames", [on]); }
    /** Advance a PARKED guest by exactly n presents and park again, in one RPC — the
     *  frame-by-frame stepper for inspecting a scene. `capture` arms the per-draw capture
     *  before the resume, so the frame you inspect is the frame you stepped. */
    stepFrames(n = 1, opts?: { capture?: boolean; backend?: "ddraw" | "d3d8" | "d3d9"; timeoutMs?: number }): this {
        return this.pushTimed("stepFrames", [n, opts], (opts?.timeoutMs ?? 30_000) + 5_000);
    }
    sleep(ms: number): this { return this.pushTimed("sleep", [ms], ms + 5_000); }

    // ── input ──
    click(target: string | number): this { return this.push("click", [target]); }
    /** Block until a control exists and is visible, then describe it. THE gate for a Win32
     *  front-end: its dialogs run before the render device presents, so tickFrames there
     *  waits on presents that never come and reads exactly like a hang. */
    waitForControl(target: string | number, opts?: { timeoutMs?: number; pollMs?: number; visible?: boolean }): this {
        return this.pushTimed("waitForControl", [target, opts], (opts?.timeoutMs ?? 120_000) + 10_000);
    }
    /** Click at guest-pixel coordinates (DDraw/D3D-composed UIs with no Win32 controls to target by label). */
    clickAt(x: number, y: number, button?: number): this {
        this.lastPointer = [x, y];
        return this.push("clickAt", [x, y, button]);
    }
    /** Host-side snapshot of the published input record (the other half of state(["input"])). */
    inputSab(): this { return this.push("inputSab", []); }
    /** Per audio API and per file: what was started, what was really heard and how loud, and
     *  what failed to open or decode. Arm with "start" before openWgb; it survives the reload. */
    soundLedger(action: "start" | "read" | "stop" = "read"): this { return this.push("soundLedger", [action]); }
    /** Press + hold at guest coords, release on a timer — for low-fps state-polling guests that miss a synchronous click. */
    clickHold(x: number, y: number, holdMs?: number, button?: number): this { return this.push("clickHold", [x, y, holdMs, button]); }
    key(vk: number | string, opts?: { down?: boolean; up?: boolean }): this { return this.push("key", [vk, opts]); }
    /** Press + hold a key across real frames, release on a timer — the keyboard twin of
     *  clickHold. A synchronous key tap is invisible to low-fps state-polling guests
     *  (DirectInput/GetAsyncKeyState) — use this for game menus (e.g. NFSU). */
    keyHold(vk: number | string, holdMs = 350): this { return this.push("keyHold", [vk, holdMs]); }
    type(text: string): this { return this.push("type", [text]); }
    move(x: number, y: number): this {
        this.lastPointer = [x, y];
        return this.push("move", [x, y]);
    }
    /**
     * Aim at (x,y) the way a HAND does — a run of small steps with guest frames between
     * them — instead of teleporting there.
     *
     * `move` is one jump. A title that draws its own cursor by following the pointer per
     * frame cannot follow a jump: it sees a single enormous delta, clamps, and its cursor
     * ends up pinned in a corner while every readout here still says the pointer is on the
     * item. The click that follows then lands on nothing, and NOTHING in the run reports a
     * failure — the frame renders, the messages arrive, the events are delivered and
     * counted. Sweeping is what makes such a title's cursor arrive where we aimed.
     *
     * Starts from the last absolute pointer position this chain set. A chain that has not
     * moved the pointer yet has no way to ask the guest where it is, so the sweep starts
     * from a fixed (960,540); `move()` first when that is not near the real cursor.
     */
    sweepTo(x: number, y: number, opts?: { steps?: number; framesPerStep?: number }): this {
        const steps = Math.max(1, opts?.steps ?? 16);
        const frames = Math.max(1, opts?.framesPerStep ?? 2);
        const [x0, y0] = this.lastPointer ?? [960, 540];
        for (let i = 1; i <= steps; i++) {
            this.push("move", [
                Math.round(x0 + (x - x0) * i / steps),
                Math.round(y0 + (y - y0) * i / steps),
            ]);
            this.push("tickFrames", [frames]);
        }
        this.lastPointer = [x, y];
        return this;
    }
    /**
     * Relative pointer motion, leaving the ABSOLUTE pointer where it is — the worker-side
     * twin of the host's Pointer Lock delta path, and the only way to steer a guest that
     * owns its own cursor (Quake3/DirectInput menus, mouse-look). `move`/`clickAt` say
     * nothing about where such a cursor sits, so a click there is a silent no-op; check
     * `relativeMouse` in any pointer verb's result to know you are in that world. Read the
     * cursor back off a `shot` — its position is the guest's, not ours.
     */
    moveRelative(dx: number, dy: number): this { return this.push("moveRelative", [dx, dy]); }
    /** Press WITHOUT moving, at the pointer's published position — the click half of
     *  driving a relative cursor (clickAt would inject a delta and move it off the item). */
    clickHere(holdMs = 200, button = 0): this { return this.push("clickHere", [holdMs, button]); }
    /** Sniff what the GUEST reads from the input layer: DInput drains, wheel consumption,
     *  button transitions, pressed-VK changes. Answers WHICH mechanism a title samples. */
    inputTrace(action: "start" | "stop" | "read" | "clear" = "read"): this { return this.push("inputTrace", [action]); }
    drag(x0: number, y0: number, x1: number, y1: number, button?: number): this { return this.push("drag", [x0, y0, x1, y1, button]); }
    wheel(x: number, y: number, delta: number): this { return this.push("wheel", [x, y, delta]); }
    /** Plug (true) or unplug (false) the gamepad: drives the SAB presence slot through the
     *  normal poll, so the guest gets the real WM_DEVICECHANGE / DIERR_INPUTLOST sequence. */
    padPlug(connected = true): this { return this.push("padPlug", [connected]); }
    /** Engage/release Pointer Lock (CDP-side: needs user activation + a focused tab, which
     *  no page-side verb can grant). The gate for every relative-mouse behaviour: honored
     *  SetCursorPos warps, DirectInput deltas, and the host-drawn cursor. */
    pointerLock(engage = true): this { return this.push("pointerLock", [engage]); }
    /** A click through the BROWSER's input stack (CDP-side): canvas PointerEvent →
     *  App.tsx → virtual device → SAB, user activation included, so the Pointer Lock
     *  engagement a first click triggers is exercised. `clickAt`/`clickHere` write the
     *  SAB from inside the worker and skip all of it. Coordinates are guest px. */
    hostClick(opts?: { x?: number; y?: number; holdMs?: number; button?: "left" | "right" | "middle"; move?: boolean }): this {
        return this.push("hostClick", [opts ?? {}]);
    }
    /** Relative motion through the browser stack — under Pointer Lock the page reads
     *  movementX/Y, which only a dispatched move produces. */
    hostMove(dx: number, dy: number, steps?: number): this { return this.push("hostMove", [dx, dy, steps]); }
    /** A key held through the BROWSER's input stack (CDP-side, DOM `code`: 'ArrowUp',
     *  'KeyW', 'Space'): KeyboardEvent → App.tsx → virtual device → SAB — the physical
     *  keyboard baseline an on-screen control is compared against. `keyHold` skips all of it. */
    hostKey(code: string, holdMs?: number): this { return this.pushTimed("hostKey", [code, holdMs], (holdMs ?? 300) + 15_000); }
    /** Record the pointer/keyboard WM_* the input layer posts — the ring expectMessages asserts over. */
    wmTrace(action: "start" | "stop" | "read" | "clear" = "read"): this { return this.push("wmTrace", [action]); }
    /** THE instrument for a BLANK control / an unpainted dialog: records every link of the
     *  paint chain (posted → pump filter → dispatched → BeginPaint/EndPaint → owner-draw
     *  chain + its task counts) with the REASON each link bailed, so "never posted",
     *  "filtered out", "flushed nothing" and "chain ran with 0 tasks" stop looking alike.
     *  Optional `hwnds` also admits non-paint messages for those windows. */
    paintTrace(action: "start" | "stop" | "read" | "clear" = "read", hwnds?: number[]): this {
        return this.push("paintTrace", [action, hwnds]);
    }

    // ── touch (CDP-side: device emulation + synthetic contacts; coords are GUEST px) ──
    /** Emulate a device profile — 'phone-landscape' | 'tablet-landscape' | 'desktop' (clears the override) — before the touch verbs. */
    device(profile: string): this { return this.push("device", [profile]); }
    tap(x: number, y: number): this { return this.push("tap", [x, y]); }
    /** One contact along a line over `ms`, with interpolated moves so a recognizer sees a real motion trail. */
    touchDrag(x0: number, y0: number, x1: number, y1: number, ms?: number): this { return this.push("touchDrag", [x0, y0, x1, y1, ms]); }
    /** Contact held for `ms` of REAL time — the RMB gesture. */
    longPress(x: number, y: number, ms?: number): this { return this.push("longPress", [x, y, ms]); }
    twoFingerTap(x: number, y: number, spread?: number): this { return this.push("twoFingerTap", [x, y, spread]); }
    /** Two contacts straddling (x,y) moving symmetrically to `scale`× their span (<1 in, >1 out). */
    pinch(x: number, y: number, scale: number, ms?: number): this { return this.push("pinch", [x, y, scale, ms]); }
    /** Several fingers on one clock, in VIEWPORT CSS px (on-screen controls sit outside the
     *  guest picture): each `{x, y, x1?, y1?, downMs?, upMs}` lives downMs..upMs and moves
     *  linearly to (x1,y1). The multi-touch case — hold the stick, tap Fire. A negative
     *  upMs leaves that finger down (screenshot mid-gesture); `touchTimeline([])` lifts all. */
    touchTimeline(fingers: Array<{ x: number; y: number; x1?: number; y1?: number; downMs?: number; upMs: number }>): this {
        const end = Math.max(0, ...fingers.map((f) => Math.abs(f.upMs)));
        return this.pushTimed("touchTimeline", [fingers], end + 15_000);
    }
    /** Screenshot the whole emulated VIEWPORT (shell chrome + on-screen controls + canvas),
     *  which `shot` — a capture of the guest screen — deliberately excludes. */
    pageShot(file?: string): this { return this.push("pageShot", [file]); }

    // ── observe ──
    state(sections?: string[]): this { return this.push("state", [sections]); }
    /** On-demand guest call-stack (module-labelled). Pair with breakOnApi('kernel32:ExitProcess') to see who called exit. */
    backtrace(esp?: number): this { return this.push("backtrace", [esp]); }
    /** Deduplicated registry of UNIMPLEMENTED thunks the guest called (id + count + caller). Firehose-immune stub finder. */
    stubs(): this { return this.push("stubs", []); }
    /** Guest restart requests (image + command line + caller). Pair with setWorkerFlag('__noReExec', true) to stop a relaunch loop on its first iteration. */
    reExecs(): this { return this.push("reExecs", []); }
    /**
     * Child image, command line, completion and exit code.
     *
     * `{ parent: true }` asks the ROOT worker rather than whichever realm currently holds
     * the foreground. After a launcher hands off (its child opens a MessageBox) the
     * channel points at the CHILD's realm, whose own history is empty — the record of the
     * hand-off lives in the parent, which is still running as the child's VFS broker.
     */
    childProcesses(opts?: { parent?: boolean }): this {
        return this.pushWithOpts("childProcesses", [], opts?.parent ? { target: "root" } : undefined);
    }
    /** Host DOM dialogs on screen (storage manager, wizard, manifest editor) — the half of
     *  "is something blocking?" the worker cannot see. Also folded into report().pendingModals. */
    hostModals(): this { return this.push("hostModals", []); }
    fsHash(path: string, options?: { chunkBytes?: number }): this { return this.push("fsHash", [path, options]); }
    runChildProcess(image: string, args = '', cwd?: string): this {
        return this.push("runChildProcess", [image, args, cwd]);
    }
    /** Runtime API coverage: GetProcAddress resolutions (and what each ACTUALLY resolved to),
     *  COM/vtable calls, silent stubs — the half `bun tools/api-census.ts` cannot see statically. */
    apiCoverage(limit?: number): this { return this.push("apiCoverage", [limit]); }
    /** One-shot incident report: cpu + backtrace + last thunks + stubs + faults + threads. The go-to for ANY anomaly (freeze/crash/exit/black frame). */
    report(esp?: number): this { return this.push("report", [esp]); }
    /** How many processors the guest has, and the threads that take turns on the second one. */
    guestProcessors(): this { return this.push("guestProcessors", []); }
    /** Guest-code invalidation COVERAGE (the gate only checks ownership): pages of
     *  executable memory whose bytes changed without a covering invalidateGuestCode since
     *  the previous sweep. First call arms + baselines; call it between tickFrames batches
     *  to bracket a suspect write in time. Positive control: `setWorkerFlag('__noCodeInvalidate', true)`
     *  must make it light up. */
    codeAudit(opts?: { dump?: boolean; kinds?: string[]; wholeImage?: boolean }): this { return this.push("codeAudit", [opts]); }
    /** Recent guest page faults (EIP / fault addr / thread / last thunk / regs). */
    faults(n?: number): this { return this.push("faults", [n]); }
    /** Is every thunked import bound to the address GetProcAddress hands out for that
     *  export? Wrappers (ASI/mod loaders, ddraw and d3d shims) hook by scanning an IAT
     *  for that value, so a second address makes them install nothing, silently.
     *  `diverged` is that bug class only; guest hooks and our inline fast paths are
     *  counted apart. Positive control: setWorkerFlag('__noImageIatBinding', true). */
    importAudit(limit?: number): this { return this.push("importAudit", [limit]); }
    /** Raw guest memory as hex — read a struct, a stack frame, or unpacked code. */
    readBytes(addr: number | string, len?: number): this { return this.push("readBytes", [addr, len]); }
    /** PNG of the SCREEN (canvas, overlays composited). `source:'layer'` asks for the
     *  presenter's pre-composite game layer instead — labelled `composited:false`. */
    shot(opts?: { save?: string; source?: "screen" | "layer" }): this { return this.push("shot", [opts]); }
    /** The audio worklet's eye view of every registered ring: its own read head, the last
     *  block's contribution peak, starve count, and the sample under the head. Only the
     *  worklet knows these (the SAB cursor block is shared with the producer's synthesized
     *  cursors), and "producer writes data, head reads zeros" is otherwise
     *  indistinguishable from "the mix is genuinely silent". */
    ringDump(): this {
        const expr = `(async () => {
  const ae = window.__BS__ && window.__BS__.audioEngine;
  if (!ae || !ae.node) return { error: "no audioEngine node" };
  return await new Promise((resolve) => {
    const prev = ae.node.port.onmessage;
    ae.node.port.onmessage = (e) => {
      if (e.data && e.data.type === "ringDump") { ae.node.port.onmessage = prev; resolve(e.data); return; }
      if (typeof prev === "function") prev(e);
    };
    ae.node.port.postMessage({ type: "ringDump" });
    setTimeout(() => resolve({ error: "ringDump timeout (stale worklet module? bump AUDIO_WORKLET_VERSION)" }), 3000);
  });
})()`;
        return this.push("evalPage", [expr, 10000]);
    }
    /** Our screen vs a NATIVE Windows capture, per pixel, over named regions. The reference
     *  is palette-remapped first (the demos are the classic CODE path but not the classic
     *  colour scheme); unmapped reference pixels are counted, not silently skipped. Reports
     *  a diff count and bounding box per region — WHERE, not just whether. */
    compareReference(opts: {
        url: string;
        at: { x: number; y: number };
        palette: [string, string][];
        regions?: { name: string; x: number; y: number; w: number; h: number }[];
        ignore?: { x: number; y: number; w: number; h: number }[];
        save?: string;
    }): this { return this.push("compareReference", [opts]); }
    /** Stable digest of a screen rect — the A -> B -> A identity check needs no reference. */
    screenRegionHash(rect: { x: number; y: number; w: number; h: number }): this {
        return this.push("screenRegionHash", [rect]);
    }
    /** A screen rect as one string per row, colours quantised to `legend`. Everything
     *  outside the legend reads '?' and is tallied, so a chrome-geometry assertion
     *  cannot pass on a region it failed to recognise. */
    screenPixels(opts: {
        x: number; y: number; w: number; h: number;
        legend?: Record<string, string>;
    }): this { return this.push("screenPixels", [opts]); }
    /** Snapshot the screen for a later screenChangeSince() per-pixel compare. */
    screenMark(): this { return this.push("screenMark", []); }
    counterRate(address: number, opts?: { sampleMs?: number; intervalMs?: number; bits?: 16 | 32 }): this {
        return this.pushTimed("counterRate", [address, opts], (opts?.sampleMs ?? 3000) + 5_000);
    }
    /** WHICH pixels changed since screenMark(). `allow` names the rects that were
     *  SUPPOSED to repaint: `outside.changed` is the scope finding, and each allow
     *  rect's own count is the positive control that the transition happened at all. */
    screenChangeSince(opts?: {
        allow?: { name?: string; x: number; y: number; w: number; h: number }[];
        within?: { x: number; y: number; w: number; h: number };
    }): this { return this.push("screenChangeSince", [opts]); }
    /** One-frame per-draw capture. `backend` ("ddraw"|"d3d8"|"d3d9") pins WHICH render path's
     *  frame boundary ends it — without it, a title where two paths present returns the other
     *  path's empty frame and that reads exactly like "no draws happened". `dumpTargets` adds
     *  the distinct render attachments the frame drew into. */
    captureFrame(opts?: { dumpTargets?: boolean; backend?: "ddraw" | "d3d8" | "d3d9"; timeoutMs?: number; maxVerts?: number; maxIndexedVerts?: number; minDraws?: number; minRenderTargets?: number }): this {
        const deadline = opts?.timeoutMs ?? 5_000;
        return this.pushTimed("captureFrame", [opts], deadline > 0 ? deadline + 5_000 : 0);
    }
    /** Flip one render-backend DebugFlag (alpha test/blend, z test, texture resync, converter
     *  debug colours...). The first toggle that makes an invisible draw appear names the stage
     *  that was dropping it. Omit `name` to read the currently-armed flags. Sticky — clear them. */
    gpuToggle(name?: string, enabled?: boolean, value?: number): this { return this.push("gpuToggle", [name, enabled, value]); }
    textures(): this { return this.push("textures", []); }
    dumpTexture(sel: string | { stage: number }): this { return this.push("dumpTexture", [sel]); }
    dumpSurface(sel: string|number, opts?: {save?: string;from?: "auto"|"gpu"|"scratch";level?: number}): this {
        return this.push("dumpSurface", opts ? [sel,opts] : [sel]);
    }
    /** WHICH GDI surface holds what: every live DC, every retained window-client image and
     *  the overlay, each with an opaque/non-black/luma summary. An all-black surface is then
     *  a measurement rather than a deduction about DC topology. */
    gdiDcs(opts?: { pixels?: boolean }): this { return this.push("gdiDcs", [opts]); }
    /** Check the font Canvas actually uses against the DC's cached selection. */
    gdiFonts(opts?: { hdc?: number; text?: string; assert?: boolean }): this { return this.push("gdiFonts", [opts]); }
    /** Arm before loading to see which matching textures received CPU pixel bytes. */
    textureWrites(opts?: { arm?: boolean; width?: number; height?: number; format?: number; limit?: number }): this { return this.push("textureWrites", [opts]); }
    /** One GDI surface as a PNG: "dc:<hdc>" | "client:<hwnd>" | "bitmap:<hbitmap>" | "overlay". */
    gdiDump(sel: string, save?: string): this { return this.push("gdiDump", [sel, save]); }
    /** DDraw composition-op ring: `{arm:N}` to record the next N Blt/BltFast/Flip/Load/fill ops,
     *  then call again with no argument to take them. `alpha:true` adds a per-op ARGB1555
     *  alpha-bit census of source and destination — that pair is what names the op that
     *  dropped a masked texture's transparency. `alphaLostOnly` returns just those ops. */
    surfaceOps(opts?: { arm?: number; alpha?: boolean; alphaLostOnly?: boolean }): this { return this.push("surfaceOps", [opts]); }
    /** One COMPLETED GL frame, decoded per draw: drawable size (guest) and render extent
     *  (drawable x internalScale), the viewport/scissor that were active, and each draw's
     *  NDC + resulting screen box. Separates "wrong quad" from "wrong viewport/render
     *  target" — and a guest-space quantity from a render-space one — without guessing. */
    /** drawState opts into bounded per-emission lighting/material + pre-fog normals. */
    glFrame(opts?: { timeoutMs?: number; drawState?: boolean; maxDrawStates?: number }): this { return this.push("glFrame", [opts]); }
    glTextures(): this { return this.push("glTextures", []); }
    glDumpTexture(id: number, level = 0): this { return this.push("glDumpTexture", [id, level]); }

    // ── Glide (3dfx) ──
    /** Live Glide render state: the combine units, the resident TMU textures and the
     *  frame counters, i.e. what the next draw would be issued with. */
    glideState(opts?: { onlyActive?: boolean }): this { return this.push("glideState", [opts]); }
    /** One COMPLETED Glide frame, decoded per draw — the Glide twin of `glFrame()`. */
    glideFrame(opts?: { timeoutMs?: number; maxDraws?: number; vertices?: boolean }): this { return this.push("glideFrame", [opts]); }
    /** Every texture resident in a TMU, with its handle, address, size and format. */
    glideTextures(opts?: { onlyActive?: boolean }): this { return this.push("glideTextures", [opts]); }
    /** The bytes of a texture in the format the guest downloaded, out of texture memory. */
    glideTextureBytes(handle: number, count?: number): this { return this.push("glideTextureBytes", [handle, count]); }
    /** The linear frame buffer as a PNG. `syncFromFrame` runs the guest read-lock path,
     *  which is the positive control for LFB read-back: it goes black when the mirror
     *  is not reaching the LFB. */
    glideDumpLfb(opts?: { syncFromFrame?: boolean }): this { return this.push("glideDumpLfb", [opts]); }
    /** One resident texture as a PNG, re-decoded exactly the way the upload path decodes it. */
    glideDumpTexture(handle: number): this { return this.push("glideDumpTexture", [handle]); }

    // ── x87 ──
    /** Control/status words and the eight x87 registers in stack order — the answer of a
     *  float-returning guest function lives in ST(0), which register reads cannot see. */
    fpuState(): this { return this.push("fpuState", []); }
    /** Read or set the x87 precision-control field (`single`|`double`|`extended`). Per-thread,
     *  so it lands on the RUNNING thread only. */
    fpuPrecision(mode?: "single" | "double" | "extended"): this { return this.push("fpuPrecision", [mode]); }

    // ── GPU device loss ──
    /** Destroy the live GPUDevice on purpose — the same path a real `deviceLost` takes.
     *  Waits for recovery and returns before/during/after state (`during` is sampled inside
     *  the invalidation fan-out, the one instant the guest is told the device is lost). */
    gpuLoseDevice(): this { return this.pushTimed("gpuLoseDevice", [], 30_000); }
    /** Device status/generation plus what TestCooperativeLevel and IsLost would answer now. */
    gpuDeviceState(): this { return this.push("gpuDeviceState", []); }
    /** Pipelines remembered from earlier sessions, and how many requests found theirs built. */
    pipelineLibrary(): this { return this.push("pipelineLibrary", []); }
    /** The title's shaders and state, as `harness.ts shaders` puts them into a bundle. */
    pipelineSources(): this { return this.push("pipelineSources", []); }
    /** What the running program spends its time in, as `harness.ts hot-code` puts it into a bundle. */
    hotCode(): this { return this.push("hotCode", []); }

    // ── perf (frame profiler / worst-frames, POJO equivalent of the System Profiler) ──
    /** Arm (default) / disarm + optionally reset the worker frame profiler. */
    perfProfile(opts?: { enable?: boolean; reset?: boolean }): this { return this.push("perfProfile", [opts]); }
    /** Worst frames (frameMs desc) with category + hottest-thunk breakdown — names the cause of a stall. */
    perfSpikes(opts?: { top?: number; minMs?: number }): this { return this.push("perfSpikes", [opts]); }
    /** Latest + average frame sample, spike counts, and the frame-time tail summary. */
    perfStats(): this { return this.push("perfStats", []); }
    /** Per-region allocator occupancy (HEAP/THUNK/SURFACE/ROM). Sample it across a load to
     *  tell real demand (bumpMB and liveMB climbing together) from a reuse failure
     *  (bumpMB climbing while liveMB is flat) behind an "HEAP exhausted" bad_alloc. */
    heapBuckets(): this { return this.push("heapBuckets", []); }
    /** THE frame instrument: distribution tail (p50/p95/p99 + frames over BUDGET, never a
     *  hardcoded 16.7) + budget-missing frames coalesced into ranked classes with one
     *  representative each + window counter deltas (scheduler / fastmem-JIT / hypercalls) +
     *  a cross-check against the independent flip-cadence instrument + the trace join seam.
     *  A window that was not really measured returns a STATE, never percentiles.
     *  Flow: frameReport({reset:true, budgetMs:33.34}) -> play -> frameReport(). */
    frameReport(opts?: { budgetMs?: number; refreshMs?: number; top?: number; reset?: boolean; maxBuckets?: number }): this {
        return this.push("frameReport", [opts]);
    }
    /** A frameReport window with a look at the scene before and after it: usable is false if the scene changed. */
    measureWindow(opts?: { ms?: number; budgetMs?: number }): this {
        return this.pushTimed("measureWindow", [opts], (opts?.ms ?? 15_000) + 60_000);
    }
    /** WHICH GUEST CODE is hot, by two independent channels: sampled EIPs (time-weighted,
     *  resolved to module+rva) and trace2 block census (count-weighted, exec x instructions).
     *  A disagreement between them is reported, not reconciled. The counted channel zeroes and
     *  arms the recorder itself and publishes the window it covers, or refuses — it never ranks
     *  counters of unknown age. Arming SLOWS the guest, so take timings from a clean window.
     *  Split the window by hand with {phase:'arm'} ... {phase:'read'}. */
    guestBlocks(opts?: {
        ms?: number; intervalMs?: number; top?: number;
        phase?: "arm" | "read"; maxPages?: number; keepArmed?: boolean;
        pages?: Array<number | string>;
        /** Roll the counted census into named guest spans (`from`/`to` accept `mod+0xRVA`).
         *  A top-N ranking cannot size a function whose body is a dozen sub-cut blocks;
         *  this sums them, arms their pages first, and reports the unattributed remainder. */
        ranges?: Array<{ name: string; from: number | string; to: number | string }>;
    }): this {
        return this.pushTimed("guestBlocks", [opts], (opts?.phase ? 0 : (opts?.ms ?? 2000)) + 30_000);
    }
    /** Emit the `bottleship.hotblocks` mark inside an active trace so analyze-trace can resolve
     *  wasm frames to module:rva. `harness trace` does this for you. */
    hotBlocksMark(opts?: { ms?: number; intervalMs?: number }): this {
        return this.pushTimed("hotBlocksMark", [opts], (opts?.ms ?? 3000) + 30_000);
    }
    /** Session-wide per-thunk cost (totalMs / avgUs / msPerFrame / share of the thunk slice).
     *  Use this — not FPS — to A/B one thunk's cost; per-call figures tolerate CPU contention. */
    perfThunks(opts?: { top?: number; filter?: string }): this { return this.push("perfThunks", [opts]); }
    /** Invoke a `dbg.*` command and return its value as the step result (rstats, fstats, …). */
    dbgCall(name: string, ...args: unknown[]): this { return this.push("dbgCall", [name, ...args]); }
    /** Per-draw CPU breakdown inside the ddraw draw path (resolve / prepare / vconvert /
     *  ringup / submit / tail) — the phase attribution behind a fat DrawPrimitive thunk.
     *  Off by default and zero-cost while off; measurement itself costs ~0.1-0.2ms/frame.
     *  Flow: drawCost({enable:true, reset:true}) -> play/tickFrames -> drawCost(). */
    drawCost(opts?: { enable?: boolean; reset?: boolean }): this { return this.push("drawCost", [opts]); }
    /** Per-Lock/Unlock CPU breakdown inside the ddraw surface path (setup / gdi / decide /
     *  scratch / readback / convert / validate / desc / lease / snap + the Unlock phases) —
     *  the phase attribution behind a fat IDirectDrawSurface7_Lock thunk. Rows are split by
     *  lock class (write / read / other) so a WRITEONLY and a READONLY lock are never
     *  averaged together, and every phase reports its own `calls` so a never-wired phase is
     *  distinguishable from a free one. Off by default and zero-cost while off.
     *  Flow: lockCost({enable:true, reset:true}) -> play/tickFrames -> lockCost(). */
    lockCost(opts?: { enable?: boolean; reset?: boolean }): this { return this.push("lockCost", [opts]); }
    /** Named-bucket sub-phase timings (avg/total/max/count). filter by substring; maxMs = worst single call. */
    profilerStats(opts?: { filter?: string; top?: number; sort?: "max" | "total" | "avg" }): this { return this.push("profilerStats", [opts]); }
    /** Where the GUEST burns CPU: symbolized EIP/page histogram over a sampling window.
     *  The instrument for a stall the thunk profiler can't see (level loads, decode loops) —
     *  a Chrome trace only says `wasm-function[N]`, this says `module+0xrva`. Read
     *  `stoppedPct` first: high means the guest was parked, not computing. Samples are
     *  instruction-weighted per slice; default `attribution:'exitSite'` names the code that
     *  spent the slice (recompiles around the window), `'nextEip'` the block entered next. */
    eipProfile(opts?: { ms?: number; intervalMs?: number; top?: number; attribution?: "exitSite" | "nextEip"; warmupMs?: number }): this {
        return this.pushTimed("eipProfile", [opts], (opts?.ms ?? 3000) + (opts?.warmupMs ?? 1500) + 10_000);
    }
    /** GPU→CPU readback accounting: roundTrips (the real cost), memoHits, scratchHits,
     *  redundant (must be 0). {reset:true} zeroes after reading, so bracketing a
     *  tickFrames(N) gives round trips per frame. */
    readbackStats(opts?: { reset?: boolean }): this { return this.push("readbackStats", [opts]); }
    /** How stale would a READONLY Lock be if served without the round trip? Arm with
     *  setWorkerFlag('__noReadLockReadback', true); `framesDiverged` only means something
     *  once `readbacksCompared` > 0. */
    readLockDivergence(opts?: { reset?: boolean }): this { return this.push("readLockDivergence", [opts]); }

    // ── time ──
    time(action: "freeze" | "advance" | "realtime", ms?: number): this { return this.push("time", [action, ms]); }
    /** Sample the guest clock against wall clock — `rate` <1 means game time is losing. */
    guestTime(opts?: { sampleMs?: number }): this { return this.pushTimed("guestTime", [opts], (opts?.sampleMs ?? 1000) + 5_000); }
    /** WHICH advance path spent the guest clock's milliseconds — the follow-up to a `guestTime`
     *  rate that is not ~1.0. `unattributedMs` reports what no wrapped entry point accounts for
     *  rather than hiding it in the rows. `byKind` is complete; `rows` (caller frames) is
     *  sampled one credit in `stackEveryNth`, so the stack capture cannot depress the rate. */
    virtualTimeSources(opts?: { sampleMs?: number; stackEveryNth?: number }): this { return this.pushTimed("virtualTimeSources", [opts], (opts?.sampleMs ?? 2000) + 10_000); }
    /** The dt the GUEST observes per frame, and above all its MAXIMUM — a rate is a mean and
     *  reads 1.000 while one multi-second delta goes through. Arm before the phase, read after,
     *  or pass `sampleMs` for a self-contained window. */
    guestSteps(opts?: { arm?: boolean; disarm?: boolean; reset?: boolean; budgetMs?: number; maxBuckets?: number; sampleMs?: number }): this { return this.pushTimed("guestSteps", [opts], (opts?.sampleMs ?? 0) + 10_000); }

    // ── breakpoints / exec control ──
    // Breakpoints block until hit — unbounded RPC envelope (the CLI's CDP budget /
    // an explicit clearBreaks bounds them). Pass {continuous:true} to return at once.
    breakOn(eip: number | string, opts?: { continuous?: boolean; pause?: boolean; fast?: boolean; when?: { arg: number; ebp?: boolean; eq?: number; ne?: number }; capture?: BreakCaptureSpec }): this { return this.pushTimed("breakOn", [eip, opts], 0); }
    /** `capture` reads args (and dereferences them) AT the hit, where the stack is still the
     *  caller's — a later readBytes races the resumed guest and answers with zeros. */
    breakOnExport(name: string, opts?: { continuous?: boolean; pause?: boolean; fast?: boolean; when?: { arg: number; ebp?: boolean; eq?: number; ne?: number }; capture?: BreakCaptureSpec }): this { return this.pushTimed("breakOnExport", [name, opts], 0); }
    breakOnSymbol(name: string, opts?: { continuous?: boolean; pause?: boolean; fast?: boolean; when?: { arg: number; ebp?: boolean; eq?: number; ne?: number }; capture?: BreakCaptureSpec }): this { return this.pushTimed("breakOnSymbol", [name, opts], 0); }
    /** `argEq` breaks only when a stack argument matches — the way to hit ONE call of a hot API.
     *  `capture.reads` settles register-relative reads at the hit, which is the only moment the
     *  caller's object (in ECX/ESI, not on the stack) is still the one you asked about. */
    breakOnApi(pattern: string, opts?: { continuous?: boolean; argEq?: { index: number; value: number }; capture?: Pick<BreakCaptureSpec, "reads"> }): this { return this.pushTimed("breakOnApi", [pattern, opts], 0); }
    /** Armed breakpoints + their hit counts. A `0 hits` eip entry comes back with the
     *  block-entry caveat attached — it is not evidence the code did not run. */
    breaks(): this { return this.push("breaks", []); }
    /** The guest-side trace the wasm wrote to the worker console (armed by `step`). Without it
     *  a step trace is written somewhere no log stream can read. */
    guestTrace(opts?: { limit?: number; filter?: string; clear?: boolean; capacity?: number }): this { return this.push("guestTrace", [opts]); }
    /** Breakpoint hits recorded in the WORKER ring (EIP + API), with call-site evidence.
     *  Read this instead of accumulating hits in a script: a continuous break outlives every
     *  reader's timeout, the ring keeps the evidence, and `since: lastSeq` resumes without a gap. */
    breakEvents(opts?: { since?: number; limit?: number; clear?: boolean; capacity?: number }): this { return this.push("breakEvents", [opts]); }
    clearBreaks(): this { return this.push("clearBreaks", []); }
    watchMem(addr: number | string, opts?: { onWrite?: boolean }): this { return this.push("watchMem", [addr, opts]); }
    trapWrites(addr: number | string, len?: number, label?: string,
        opts?: { trace?: boolean; watch?: boolean; recordAddr?: number; recordLen?: number; slice?: number }): this {
        return this.push("trapWrites", [addr, len, label, opts]);
    }
    memTrapReport(): this { return this.push("memTrapReport", []); }
    memTrapClear(): this { return this.push("memTrapClear", []); }
    /** The JS-side sibling of `trapWrites`. A write OUR handlers make through `Mem` raises no
     *  #PF, so the MMU trap counts it as silence; this one sees it and names the thunk plus the
     *  guest call stack that asked for it. Pair it with `wasmStringWriters(false)`, or the WASM
     *  memcpy/memset writers stay invisible to both traps and a null result means nothing. */
    trapJsWrites(addr: number | string, len?: number, label?: string): this {
        return this.push("trapJsWrites", [addr, len, label]);
    }
    jsWriteReport(): this { return this.push("jsWriteReport", []); }
    jsWriteClear(): this { return this.push("jsWriteClear", []); }
    /** Route the guest-memory-writing WASM string/memory hypercalls to their JS fallbacks, so
     *  both traps can see them. Doubles as the A/B that convicts or clears those kernels. */
    wasmStringWriters(on: boolean): this { return this.push("wasmStringWriters", [on]); }
    pause(): this { return this.push("pause", []); }
    resume(): this { return this.push("resume", []); }

    // ── record / replay (present-serial gated; harness-injected input only) ──
    record(): this { return this.push("record", []); }
    recordStop(): this { return this.push("recordStop", []); }
    replay(recording: unknown): this { return this.pushTimed("replay", [recording], 0); }
    /** Capture exact presented frames at relative offsets and optionally compare their pixels. */
    replayFrames(recording: unknown, offsets: number[], expected?: unknown, opts?: { startSerial?: number }): this {
        return this.push("replayFrames", [recording, offsets, expected, opts]);
    }

    // ── host record / replay (captures MANUAL play: the human's SAB publications) ──
    hostRecord(): this { return this.push("hostRecord", []); }
    hostRecordStop(): this { return this.push("hostRecordStop", []); }
    hostReplay(samples: unknown, opts?: { deterministic?: boolean }): this { return this.pushTimed("hostReplay", [samples, opts], 0); }

    // ── filesystem / registry ──
    fsRead(path: string, opts?: { maxBytes?: number; encoding?: "base64" | "utf8" | "hex" }): this { return this.push("fsRead", [path, opts]); }
    fsWrite(path: string, content: string, opts?: { encoding?: "utf8" | "base64" }): this { return this.push("fsWrite", [path, content, opts]); }
    fsDelete(path: string): this { return this.push("fsDelete", [path]); }
    fsList(path: string): this { return this.push("fsList", [path]); }
    fsStat(path: string): this { return this.push("fsStat", [path]); }
    fsFlush(): this { return this.push("fsFlush", []); }
    fsDurability(path: string): this { return this.push("fsDurability", [path]); }
    /** Does flushAll still settle, and which path is holding it? A stuck commit stalls
     *  child-process/guest exit silently, and reads from outside as a busy guest. */
    fsFlushHealth(opts?: { timeoutMs?: number }): this { return this.pushTimed("fsFlushHealth", [opts], (opts?.timeoutMs ?? 5000) + 10_000); }
    regGet(root: string, key: string, value?: string): this { return this.push("regGet", [root, key, value]); }

    // ── OPFS container fixtures (keyed by container; usable before a bundle loads) ──
    containerList(container: string): this { return this.push("containerList", [container]); }
    containerRead(container: string, path: string): this { return this.push("containerRead", [container, path]); }
    containerWrite(container: string, path: string, base64: string): this { return this.push("containerWrite", [container, path, base64]); }
    containerDelete(container: string, path?: string): this { return this.push("containerDelete", [container, path]); }

    // ── assertions (worker rejects -> chain aborts) ──
    expect(cmd: string, ...args: unknown[]): this { return this.push(cmd, args); }
    expectDialog(title: string): this { return this.push("expectDialog", [title]); }
    expectSurfaceNonBlack(sel?: string): this { return this.push("expectSurfaceNonBlack", [sel]); }
    expectThread(opts: { state?: string; eip?: number }): this { return this.push("expectThread", [opts]); }
    expectFileExists(path: string): this { return this.push("expectFileExists", [path]); }
    /** Ordered SUBSEQUENCE over the wmTrace ring. Patterns: 'WM_MOUSEMOVE@400,300',
     *  'WM_KEYDOWN vk=0x57', 'WM_KEYDOWN vk=0x57 repeat'. */
    expectMessages(patterns: string[]): this { return this.push("expectMessages", [patterns]); }
    /** Execute the chain; returns one accumulated POJO. */
    run(): Promise<HarnessRunResult> {
        return this.exec(this.steps);
    }

    /** The recorded steps (for journaling / inspection). */
    toSteps(): HarnessStep[] {
        return [...this.steps];
    }

    /** Emit this chain as a re-runnable *.harness.ts source. */
    toScript(header?: string): string {
        return stepsToScript(this.steps, { header });
    }
}
