# The automation harness

Bringing up a game — load it, make it reach a menu or level, and figure out why it froze or
rendered black — is the core debugging loop. BottleShip wraps that loop in an **automation
harness**: fluent, self-judging verbs you can drive from the command line or the browser
console, plus structured introspection that survives the multi-megabyte-per-second log
firehose.

## Running it

```bash
bun tools/harness.ts up        # cold start: launch Chrome + dev servers, reach "ready"
bun tools/harness.ts report    # one structured snapshot of the whole machine state
bun tools/harness.ts shot      # screenshot the page (add --verify to cross-check the worker's own capture)
```

`up` starts the dev server and a log server, launches Chrome with the flags the engine needs
(including an autoplay policy so audio unlocks without a user gesture — audio-gated games stall
silently otherwise), opens the bare emulator page, and waits until everything is healthy.

In the browser console the same capability is on `window.__BS__.harness`.

The default profile is `~/.bottleship-cdp-profile`, shared by every checkout and worktree so
OPFS holds one copy of each game instead of one per worktree. Only one Chrome can use a
profile at a time; give a parallel browser its own profile and port.

`BS_CHROME_PROFILE` selects the Chrome profile directory on a cold launch. Put it on
a drive with ample free space: OPFS lives inside the profile, and browser eviction
under disk pressure can remove saves together with cached bundles. `BS_CDP_PORT`
selects the debug port when an isolated browser is needed. For example, in PowerShell:

```powershell
$env:BS_CHROME_PROFILE = 'C:/BottleShip/hl2-profile'
$env:BS_CDP_PORT = '9340'
bun tools/harness.ts up
```

An already-running browser keeps its existing profile; crash inspection uses
`BS_CHROME_PROFILE` too.

## Smoke runs

For a manual pass, start the dev server with `BS_WGB_ROOTS` pointing to the folder
of local games. Open `/?smoke`, launch a title and record the last screen or action
you verified. The in-game panel carries the verdict and note into the Markdown and
JSON exports. A verdict recorded in the running game includes its observed CPU mode.
Use `/?smoke&wwtMode=protected` to repeat a failure with the protected translator.

To compare with the legacy v86 CPU, use the same checkout, WGB and browser version. Initialize
`vendor/v86` at the revision pinned by the checkout. Run these commands in separate
PowerShell terminals, each with the same `BS_WGB_ROOTS`:

```powershell
# Terminal 1, default WWT
$env:BS_WGB_ROOTS = 'C:/Games/wgb'
bun run dev --host 127.0.0.1 --port 5186 --strictPort

# Terminal 2, v86 control
$env:BS_WGB_ROOTS = 'C:/Games/wgb'
$env:VITE_CPU_BACKEND = 'v86'
bunx --bun vite --host 127.0.0.1 --port 5187 --strictPort
```

The automated set covers NFS Underground, Blackwell Legacy, Quake II, Alice
Greenfingers and Montezuma. Run one backend at a time. The runner opens a separate
browser context, selects offline play when prompted, writes sample logs and a
screenshot per game, and exits with a failure if any checkpoint is missed. The
NFSU check matches two title frames against the reference crop. Blackwell must
show the title logo and four menu items on two frames. The other three check
the expected graphics API and advancing frames. Use the screenshots and
manual input to verify menus, gameplay and saves before updating compatibility
ratings.

```powershell
$env:BS_CDP_PORT = '19905'
$env:BS_CHROME_PROFILE = 'C:/Temp/chrome-compat'
bun tools/harness/regression/wwt-smoke.ts wwt http://127.0.0.1:5186 C:/Temp/smoke
bun tools/harness/regression/wwt-smoke.ts v86 http://127.0.0.1:5187 C:/Temp/smoke
# Append one or more IDs to select individual titles.
bun tools/harness/regression/wwt-smoke.ts protected http://127.0.0.1:5186 C:/Temp/smoke nfs-underground
```

Both smoke scripts are quiet: they start Chrome with `--mute-audio` and open tabs with a
session name, which never take the real mouse. The numbers below stay the same. Set
`BS_AUDIBLE=1` to hear the games; they can take the mouse then.

### Did a game go silent?

`library-smoke.ts` runs any list of bundles, each in a new browser profile, with the same
key presses and for the same time after the first frame. It records what the game really
played and compares that with earlier runs:

```powershell
$env:BS_CDP_PORT = '19905'
$games = 'C:/Games/wgb/one.wgb', 'C:/Games/wgb/two.wgb'
bun tools/harness/regression/library-smoke.ts http://127.0.0.1:5186 logs/sound/before-1 $games
bun tools/harness/regression/library-smoke.ts http://127.0.0.1:5186 logs/sound/before-2 $games
# after the change
bun tools/harness/regression/library-smoke.ts http://127.0.0.1:5186 logs/sound/after $games `
    --before logs/sound/before-1 --before logs/sound/before-2
```

`<game>.sound.json` holds the peak, the RMS level and the audible time of the mixed output,
the same per audio API (DirectSound, Miles, MCI, Bink and so on) and per file, and
every sound that could not be opened or decoded, with its name and the reason. The audio
thread counts the samples it mixed, so a sound that was requested but never reached the
mix, or was only zeros, does not count as heard.

The comparison names an API or a file that went silent, got quieter than half its RMS level
or was heard for less than half the time, and a file that newly fails. Two runs never reach
exactly the same scenes: with several `--before` runs only what all of them played is
expected. On a busy PC the audio clock falls behind real time; such a run counts as not
comparable. `bun tools/harness/sound-check.ts <run> <before> ...` compares existing folders.
`--mute-api MCI` drops every sound of one API, to see the check fail.

It cannot tell music from noise at the same level, and it hears a game that mixes its own
sound (FMOD, Quake II) as one DirectSound source: a part that is lost inside the game shows
only in the level and the time.

In a harness script the same record comes from `soundLedger("start")` before `openWgb()` and
`soundLedger("read")` later.

### Does the library run with two processors?

`--processors 1` or `--processors 2` sets the number of guest processors for every bundle of a
run, whatever its manifest says:

```powershell
bun tools/harness/regression/library-smoke.ts http://127.0.0.1:5186 logs/processors/two $games --processors 2
```

Each game gets a line with the frames it showed, for how long the picture stood still at the
end, and how many of its threads ran on the second processor; `<game>.sound.json` holds the
same. Repeat a game that stopped or stood still with `--processors 1`: only what works there
is a fault of the second processor.

A game that ends before its time leaves `<game>.end.json` (report, faults, call stack, threads,
log since the start) and `<game>-end.png`. Look at the picture before `end` first: the run presses
Enter and Escape, and some main menus take that for "quit".

A message box, of the program or of one of its DLLs, gets a line with its text and a picture,
`<game>-message<n>.png`. Enter answers it, so read these lines even when the game ran to the end.

A race between two threads may show once in a hundred runs. `--processors 2 --chaos` makes it
common: both processors wait for a random moment wherever one tells the other something, and
the threads change places every few milliseconds. The game runs slower then, so do not measure
with it. In a harness script it is the worker flag `__processorChaos`, set before `openWgb()`.

## Several games at once

Bringing a game up is mostly *waiting* — a bundle is gigabytes, a boot is minutes — so the harness
supports several agents driving several tabs of the **same** Chrome:

```bash
BS_TAB=alpha bun tools/harness.ts up     # -> ?game=dev&bs=alpha, artifacts under logs/alpha/
BS_TAB=bravo bun tools/harness.ts up     # -> ?game=dev&bs=bravo, artifacts under logs/bravo/
```

A session name selects (or opens) its own tab and re-roots everything that run produces —
screenshots, journals, surface dumps, and the sidecar's log archive — under `logs/<name>/`. Two
sessions can therefore never read each other's evidence, which is the whole point: a diagnostic
that silently describes the wrong guest is worse than no diagnostic. With `BS_TAB` unset nothing
changes: the same tab, the same paths as always.

**Limits.** This is a bring-up facility, not a measurement one. Parallel guests share CPU and GPU,
so any timing you read while two are running is noise — `harness trace` refuses to record while a
second guest tab is open. Each tab also costs a full emulator (its own worker, SAB and VRAM), so
memory, not CPU, sets the ceiling; 2-3 concurrent bring-ups is the sane range on a normal desktop.

## Remote devices (iPhone, iPad, any browser without CDP)

`tools/remote-bridge.ts` lets the same CLI drive a page on a device that has no Chrome DevTools
Protocol. The bridge impersonates a CDP endpoint; the page (dev builds only, opted in with
`?bridge=<token>`) connects back through the dev server's `/__bridge` proxy and evaluates what the
CLI sends. Every verb that runs in the page works unchanged; what needs real CDP (worker targets,
`stack`, tracing, trusted input, compositor screenshots) fails with an explicit error.

```bash
VITE_SSL=1 bun run dev                     # a LAN IP is a secure context only over HTTPS
bun tools/remote-bridge.ts --lan           # prints the device URL and a QR code
BS_CDP_PORT=9444 BS_TAB=iphone bun tools/harness.ts eval "navigator.userAgent"
```

The device must be on the same network; Safari warns about the self-signed certificate once.
`--tunnel` publishes the dev server through a cloudflared quick tunnel instead (start Vite with
`BS_TUNNEL=1`) — only viable with a fast uplink, since the device downloads every module and
bundle from this machine. Page console output, window errors and the worker log stream are
appended to `logs/remote/` and survive the page being killed. The page holds a screen wake lock
(re-acquired on the first tap after each reload); set Auto-Lock to Never for long runs.

Dev-only knobs for bisecting device failures: `VITE_BS_RAM_MB=<n>` sizes guest RAM without
repacking a bundle; `VITE_BS_JIT_OFF=1` boots with the JIT disabled.

## Driving a game

The harness exposes a fluent, self-checking DSL. A bring-up script reads like the steps a human
would take, and each verb asserts its own success:

```js
harness()
  .openWgb('/apps/mygame.wgb')
  .waitForEvent('dialogShow')
  .click('Play')
  .tickFrames(120)
  .expectSurfaceNonBlack('primary')
  .run()
```

Verbs cover loading bundles, waiting for events, synthetic input (clicks, keys), advancing
frames, and asserting on rendered surfaces and engine state. `openWgb(url, { layers: ['ru'] })`
starts a bundle with these [content layers](wgb-layers.md#which-layers-are-active) instead of
its default ones.

### Two mouse coordinate systems

`click`/`clickAt`/`move` address the **absolute** pointer — right for Win32 controls and for
in-engine menus that consume `WM_MOUSEMOVE`/`WM_LBUTTON*` (GTA III, Tiberian Sun, HL Uplink).

A title that steers by **motion** (exclusive DirectInput: Quake 3-lineage menus, mouse-look)
owns the cursor it hit-tests against and draws it itself. No absolute coordinate we publish
says where that cursor is, so an absolute click there lands wherever the *guest's* cursor
happens to be. Use `moveRelative(dx, dy)` to steer it and `clickHere()` to press without
disturbing it, and read the cursor's position back off a `shot` — it is the guest's, not ours.
Every pointer verb's result (and `state(['dinput'])`) carries `relativeMouse` when the guest is
in that mode, so you never have to guess which world you are in.

## Seeing what happened

The canvas is an `OffscreenCanvas` the main thread can't read directly, and the guest generates
far too much log output to grep. So the harness gives you structured views instead:

- **`report()`** — the firehose-immune snapshot. One plain object with CPU registers, the
  module-labelled guest call stack, the recent WinAPI call ring (the last thunks that ran), the
  **unimplemented-stub registry**, recent page faults, and thread states. This is the first
  thing to pull for *any* non-standard situation (froze / vanished / black frame / wild EIP).
- **Guest IPC lifecycle.** `processIpcState()` reports the existing guest's PID,
  generation, liveness, pending requests and child routes, plus guest/service handler
  counts. It remains usable after exit and does not initialize IPC. Use it when
  verifying a second PE boot in the same Worker or stale lobby endpoints.
- **Stub registry.** The usual reason a game "gracefully vanishes" is that it called an export
  or vtable slot with no implementation, got a garbage return, and took an "unsupported → exit"
  branch. The stub registry names exactly which unimplemented call it was and who called it.
- **Log tools.** Instead of grepping the stream: a template-deduped summary
  (`the same stub called 10,000× becomes one ranked row`), signal→event watchers that block
  until a specific message appears, and time-windowed captures. A durable dev sidecar (`tools/dev-sidecar`, :3001) archives
  the stream to disk.
- **Surfaces & textures.** Dump a specific guest surface or texture to a PNG when a screenshot
  of the composited canvas isn't enough.
- **GDI font state.** `gdiFonts({text:'H', assert:true})` compares each DC's cached font
  with the canonical font Canvas actually uses and reports glyph measurements and selected
  bitmap dimensions. An unapplied lazy selection is allowed; a stale cache fails the assertion.
- **CPU texture transfers.** Arm `textureWrites({arm:true, width:512, format:21})` before
  loading, then read `textureWrites()` to distinguish textures that received no writes,
  zero-filled transfers, and populated transfers. The bounded journal reports dropped events;
  `textureWrites({arm:false})` stops collection.
- **Save durability.** `fsDurability(path)` snapshots guest-visible bytes, flushes, then
  compares them with the committed OPFS file while bypassing the content cache. It reports
  the first differing offset and prefixes for files up to 16 MiB. Pause after the guest
  finishes saving to compare stable content. `call('fsTrace', 'start', {writes:true, path:'.sav'})`
  also records write offsets, lengths and byte prefixes; `call('fsTrace', 'stop')` reads the journal.
- **Live string copies.** `call('memoryFind', 'menu.cfg', {start, end, context:32, limit:64})`
  searches readable guest regions and returns each match's address, region, surrounding
  hex bytes and ASCII. `encoding:'utf16le'` searches wide strings; `encoding:'hex'` accepts
  a byte pattern. Use the returned addresses with `trapWrites` or `trapJsWrites` to find
  where a correct source becomes a corrupted copy. `truncated` reports a hit limit.
- **D3D9 draw capture.** `captureFrame({ backend: "d3d9", timeoutMs: 5000 })`
  records the next complete frame, including draws executed by the separate render worker.
  Keep the guest running while capturing. `maxVerts` and `maxIndexedVerts` control vertex
  sample sizes; concurrent captures fail explicitly, and a timeout disarms the recording.
- **Legacy texture handles.** `textures().ddrawHandles` lists the DDraw texture registry.
  A captured draw's `tex0.handle` identifies its texture even when `surfacePtr` is zero.
  Pass that handle to `dumpTexture(handle, {from: 'gpu'})` for the resident GPU copy;
  `from: 'guest'` requires a live owner with readable pixel backing.
- **Emitted JIT code.** `jitBytes` captures the wasm module bytes the JIT emits for a set of hot
  guest pages and diffs two captures — per-section sizes, declared locals, first differing
  offset. It is the decisive test for any codegen flag: if the bytes don't change, the flag is
  dead on that workload, and no timing measurement can say otherwise.
- **Executed op density.** `jitPublications arm {blockMap:true}` records, for every module
  compiled after arming, each basic block's physical guest address, instruction count and the
  byte range of its code. `tools/bench-v86/jit-exec-density.mjs <publications.json>
  <guestBlocks.json>` joins that with `guestBlocks` exec counts: Wasm ops per guest instruction
  weighted by what actually ran, per guest module, JIT module and named range. The bringup
  skill has the command sequence.
- **GPU device loss.** A lost WebGPU device never throws — every later call is a validated
  no-op — so the picture stops changing while every counter keeps incrementing.
  **`gpuDeviceState()`** reports the device's status and generation alongside the answers the
  guest would get right now (`testCooperativeLevel` per d3d8/d3d9 device, `ddrawLostSurfaces`),
  and `report().gpuDevice` carries the same. **`gpuLoseDevice()`** destroys the live device on
  purpose — the same path a real loss takes — and returns `before` / `during` / `after`
  snapshots; `during` is sampled from inside the invalidation fan-out, which is the only
  instant at which "did we tell the guest?" is answerable.
- **Pipeline compiles.** A frame that first draws with new state waits for the driver to compile
  its shaders. The pipeline library remembers a title's pipelines (`pipelines-*.bin` in its
  container) and builds them ahead in the next session. Direct3D 8 and 9 shader pipelines are kept as
  the title's own shaders and state, which a bundle can bring along (`bun tools/harness.ts shaders`,
  [bundles](bundles.md#shaders-built-ahead)). **`pipelineLibrary()`** reports, per GPU
  device, how many it knows (`bundled`: from the bundle only) and has built, and what the title's requests found: `ready`, `late`
  (known, not built yet) or `fresh` (never seen). The last two were compiled inside a frame, so a
  hitch comparison needs both arms in the same state: `setWorkerFlag('__noPipelineLibrary', true)`
  before the load turns the library off. D3D9 pipelines the library does not have are built side by
  side before the pass that needs them is encoded; `d3d9Split()` counts them
  (`pipelineBuildsSideBySide`, `pipelineBuildWaitMs`, and `pipelineBuildsOnTheSpot` for the rest),
  and `setWorkerFlag('__noAsyncPipelines', true)` builds each at its draw instead.
- **Hot code.** The functions that a 32-bit program spends its time in are translated once more into
  one module (`[WWT HOT]` in the console). `bun tools/harness.ts hot-code` writes the list for the
  program's bundle ([bundles](bundles.md#hot-code-found-ahead)). For an A/B,
  `setWorkerFlag('__wwtHotModule', false)` before the load leaves the module out, and `true` records
  on any machine.

## Memory footprint

`footprint()` (CLI: `bun tools/harness.ts footprint`; console: `await window.__BS__.harness.footprint()`)
adds up what the emulator itself holds. It exists for devices where no OS counter is readable
from the page — iOS kills the WebContent process at a per-process footprint limit (about 2 GB
on current iPhones) that counts written (dirty) and compressed pages, not reserved ones.

- `wasm`: size of the CPU's linear memory and of the guest RAM window inside it. Reserved and
  committed by the engine, not necessarily touched.
- `guestDirty`: guest pages that may hold non-zero bytes (`dirtyMB`), from the page map the
  lazy zeroing uses (`src/worker/core/memory/guest-page-dirty.ts`), plus how many bytes zeroing
  sites asked for and actually wrote. `dirtyMB` approximates the guest RAM we and the guest have
  made resident. `footprint({verify:true})` reads every page marked clean and reports any that
  hold bytes (`violations`, `samples`). Any violation is a bug: a writer the map does not see.
  Verify reads all of guest RAM, so run it on desktop only.
- `pageTable`: PTE census over guest RAM (present RW / RO / not present).
- `allocator`: MemoryManager live and peak bytes, and per bucket the span handed out, the
  slab arena and the free lists.
- `sab`: SharedArrayBuffers created at the noted sites (bundle I/O, child-process I/O, audio
  rings). The page facade adds the page realm's own census under `page`.
- `gpu`: estimated bytes of live GPUBuffers and GPUTextures on this worker's devices, with the
  largest buffers listed. Sizes come from the descriptors, so driver padding is not included.
  `ddrawRings` shows the legacy D3D/DDraw geometry rings, which start small and double on
  demand: current sizes per ring and how often they grew. On an iPhone 15 Pro this GPU memory
  counted against the tab's limit (889 MB of fixed rings got Hitman killed, the same build with
  small rings survived), so an unexpectedly large `bufferMB` is worth chasing.
- `jsCaches` (bundle block cache), `jsHeap` (where the realm exposes it), `jit`: live JIT
  module slots, modules and wasm bytes emitted so far, and `liveWasmEstimateMB` (mean module
  size times live slots; wasm bytes, the compiled machine code is larger).

`estimateMB` sums guest dirty pages, SABs and JS caches. Use it to compare runs, not as an OS
number. On desktop the ground truth is the renderer's private working set:
`bun tools/harness/diagnostics/footprint-measure.ts <wgb> [label] [5,15,30] [--fp]` starts
a fresh renderer, opens the bundle and samples it over CDP `SystemInfo.getProcessInfo` at the
given delays after the guest starts (Windows). Private bytes (commit) include the whole wasm
reservation and say nothing about touched pages.

## Checked-in scripts & the regression batch

Durable `*.harness.ts` scripts live under `tools/harness/`: `templates/` (copy-and-adapt
starting points), `regression/` (self-judging per-game scenarios), `perf/` (production A/B
instruments). `tools/harness/README.md` has the admission rule for what earns a spot in
`regression/` versus staying a throwaway probe in the gitignored `tools/probes/`. Run the
whole regression set with:

```bash
bun tools/harness.ts regress                   # every scenario, sequentially
bun tools/harness.ts regress --only "quake2*"  # glob against the scenario name
```

which prints a scenario → verdict → screenshot table; a failure always has a picture next
to it even if the scenario itself never calls `.shot()`.

## Checking split D3D8 draws

Use `d3d8Census()` for guest API counts and `d3d8Split({audit: true})` to
compare device state after replay. For a D3D8 render worker,
`renderWorker.report.perf.d3d8` contains cumulative counters per live device.
Match `presents` before comparing `lastPresentedDraws`. Its `requested` count
includes rejected and programmable draws. The other fields cover fixed-function
rendering only. `encoded` counts WebGPU pass draw calls, `merged` counts extra
logical draws folded into those calls, and `pending` counts queued batch entries.
Encoding does not establish GPU completion.

The live `draws` and `ffp` counters can already include part of the next frame.
Check `draws.refused`, the `ffp.skip*` counters and `ffp.pendingBatchDraws` when
reconciling them. Resetting the stream statistics leaves these device counters intact.

## Inspecting a programmable D3D9 draw

`captureFrame({backend: 'd3d9', minDraws: 300, timeoutMs: 300000})` waits for a complete
frame meeting the draw threshold. Loading/menu frames are discarded and counted in
`skippedFilteredFrameEnds`; the initial partial frame is discarded separately. The
threshold selects a workload, and does not prove its correctness.
`minRenderTargets` also requires that many distinct render attachments, allowing a busy
single-target menu to be excluded while waiting for a scene with offscreen passes.

Captures include depth/stencil/bias state, sampler addressing/filtering and the actual
pipeline descriptor for captured programmable pairs. `shaderWgsl({handle, includeProgram:
true})` additionally returns the parsed shader program on devices exposing instrumentation.

`shaderOps()`, `shaderWgsl()` and `d3d9Census()` read the rendering twins when the
D3D9 render worker is active; `producer: 'render'` identifies that source. A synchronous
`report()` only sees the API front and marks its shader census incomplete. Frame captures
include colour and separate-alpha blend operations and factors, including refused draws.

`drawScrub(first, last, targetHandle, true)` excludes an inclusive interval of draws for
one D3D9 render target. Omit the fourth argument to include that interval instead.
`drawScrub(0, -1, 0)` restores normal drawing. `shaderOutputOverride(vsHandle, psHandle,
'vec4<f32>(...)')` replaces one pair's final fragment colour for diagnostics;
`shaderOutputOverride(vsHandle, psHandle, null)` restores its shader. The override refuses
multiple render targets/depth output, and disables programmable batching while armed.

`dumpTexture(handle, {from: 'auto', level: 2})` reads an authored CPU mip; `from: 'gpu'`
reads the GPU copy. BC1/BC2/BC3 readback handles padded block rows and small mip levels.
Missing mips and dropped GPU copies report errors rather than plausible black pixels.

`dumpSurface(handle, {from: 'gpu', save: 'mask'})` reads D3D9 targets from the render
worker when rendering is split. `renderTargetState()` reports that worker's active
color and depth bindings and recent passes, including their viewport and clear/load mode.

`gpuMathProbe([0, 1], ['log2(input[0])', 'input[1]'])` evaluates scalar WGSL expressions
with runtime f32 inputs on the live adapter. Non-finite answers are returned as
`NaN`, `+Inf` or `-Inf`, preserving their meaning in JSON evidence.

## Reverse-engineering the guest

For understanding the guest binary itself, a warm RE service (Ghidra headless behind an HTTP
daemon) is available through `tools/re/` — decompile a function, resolve a live EIP back to a
function name, or export a symbol map to load breakpoints from.

## Diagnostic discipline

Confirm with **data** — a dump, a logged value, a `report()` — not by reasoning about how you
think GDI or a vtable is laid out. Multi-DC composites, the canvas-vs-selected-bitmap
distinction, and COM vtable topology all mis-model easily; a dump settles it.

`counterRate(address, {sampleMs: 3000, intervalMs: 50, bits: 32})` samples an unsigned guest counter while JIT remains enabled and compares its increments with wall and guest time. It returns the raw samples; resets are reported as modulo wraps. `report().callbacks` includes pending/suspended callback frames and the most recent invocation and return.

`bun tools/harness.ts shot capture.png --mirror` saves the composited screen mirror directly to a local file, including on a busy or backgrounded tab where the browser compositor cannot answer. The default route still captures the browser; `--verify` compares the routes.

`BS_URL_MATCH=http://localhost:5174/` selects an existing library tab for host UI checks with `eval` and `shot`. Leave it unset for the normal `?game=dev` guest tab, or use `BS_TAB` to select a named guest tab.

The original Thief Gold demo scenario takes `WGB` from the environment: `bun tools/harness.ts run tools/harness/regression/thief-gold-demo.harness.ts`. It navigates to Thieves' Guild, requires actual reads from miss15.mis in the VFS census, and captures the mission after keyboard movement and mouse look, rejecting crashes and unimplemented APIs.

### WWT indirect call samples

The `wwtCallSamples` RPC is available on Fast i386 providers compiled with
`--features wwt/call-samples`. A standard provider returns null. Build the
diagnostic Wasm from WebWindows commit
a02e78fda4b3b1de926bf4906dc043f4c170367d with Rust 1.99.0 and
use a separate development dist with its matching provider digest. Keep
diagnostic cache entries and FPS runs separate. The instrumented provider
adds a 512 KiB ring per x86 CPU. To check the guest loop fixture, set
`BOTTLESHIP_TEST_WWT_SAMPLES` to that compiler's path and run
`bun test tools/tests/wwt-call-samples.test.ts`.

```js
const h = window.__BS__.harness;
const start = await h.rpc("wwtCallSamples", []);
if (!start) throw new Error("Load a diagnostic WWT provider first");
// Run the workload, polling at least once per second on a busy guest.
const end = await h.rpc("wwtCallSamples", [start.cursor]);
if (end.dropped) throw new Error("Sample ring overrun");
const calls = (end.cursor.calls - start.cursor.calls) >>> 0;
const sites = new Map();
for (let i = 0; i < end.samples.length; i += 4) {
    const pc = end.samples[i], target = end.samples[i + 1];
    const dist = sites.get(pc) ?? new Map();
    dist.set(target, (dist.get(target) ?? 0) + 1);
    sites.set(pc, dist);
}
```

Use the last returned cursor for the next window. Reading does not consume
samples for another client. Discard cursors after a reload, CPU reset or
snapshot restore. Poll before 2^32 calls have elapsed. The ring holds
32,768 records sampled every 1,024 indirect calls. Each record is four u32
words in order — guest return PC, requested destination before lookup, GPR
masks, and enclosing translated function entry. Bits 0–7 of the mask word
are dirty before the call. Bits 16–23 are live for reload on a matching
return. Registers follow x86 encoding order. Inlined copies may share a
return PC. A single observed destination cannot prove a site is monomorphic.
