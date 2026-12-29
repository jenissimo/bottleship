# BottleShip development reference

Read [the core rules](../CLAUDE.md) first. Commands below run from the active worktree.
Use the relevant section for [guest memory](#guest-memory-diagnostics), [game testing](#game-testing),
[the quality gate](#quality-gate), [tools](#tools), [archives](#archives-and-installers)
or [legacy v86](#legacy-v86).

## Guest memory diagnostics

The i386 layout keeps LOW_MEM, HEAP, SURFACE, THUNK_CODE, THUNK_DATA, CALLBACK_STUB,
SPIN_LOOP, ROM, OPFS, BORROWED and RESERVED regions distinct. The red zone at
`MEM_GUARD_BASE` separates THUNK and ROM. SURFACE comes last so it can grow.

The i386 ThunkGenerator and executable MemoryManager allocations invalidate the code
ranges they hand out. In-place emission relies on that coverage. The loader must
publish runtime DLL code in the same JS turn as its invalidation. Guest store
tracking cannot see a host write via mem8. The validator checks ownership of
`jit_dirty_cache`. To check coverage, use these harness observations.

- `codeAudit` identifies changed executable pages without a covering invalidation.
- `codeInvalidations` reports whether the hook ran and how much history was dropped.
- `setWorkerFlag('__noCodeInvalidate', true)` provides a negative control.
- On legacy v86, `__codeInvalidateGlobal` also keeps the JIT cold. Rule out tiering
  with `dbgCall('jitTier2', 0)` before attributing a change to missing invalidation.

## Game testing

A WGB is a store-only ZIP containing manifest.json, registry.json and the game files.
Use the [harness](harness.md) and the [bundle guide](bundles.md).

- Keep archives outside Git checkouts. Set `BS_WGB_ROOTS` to the external directories
  before starting the sidecar. Supply an absolute path to `openWgb` or stream through
  the sidecar's `GET /wgb?path=...` route. Do not create directory links to game storage.
- For a bare emulator open `?game=dev`. Calling `window.loadApp(url)` sends a
  `load_bundle` message to the worker.
- Registered game by id: `?game=<id>` (the host's game registry; `?game=dev` is the special
  bare/no-game id that just exposes `window.loadApp`/`worker`/`dbg`).
- Local file (no server path): the host UI "Load File..." button → posts `load_bundle {blob}`.
- Bundle behavior is driven by its manifest (RAM, OS, resolution, registry, `skipVideo`, args).
  Use `make-wgb` and `wgb.ts` to create and patch bundles. Never hand-edit registry.json.

Debugging workflow — USE THE HARNESS. The AI-agent harness (`src/worker/harness/`, `src/harness/`,
`tools/harness.ts`, `window.__BS__.harness`) wraps the whole "load a game, make it do X, see what
happened" loop in fluent, self-judging verbs. Invoke the `/bringup` skill (`.claude/skills/bringup/`)
for the operational checklist; `bun tools/harness.ts up` does cold-to-ready, then e.g.
`harness().openWgb(..).waitForEvent('dialogShow').click('Play').tickFrames(120).expectSurfaceNonBlack('primary').state([..]).run()`.
Drive the emulator through the project's own CDP harness (`tools/harness.ts` / `window.__BS__.harness`),
NOT a browser MCP — an uncoordinated second CDP client fights the harness for the same tab. Several
HARNESS agents may share the one Chrome: `BS_TAB=<name>` (below) gives each its own tab. Load-bearing
facts the harness encodes (and the manual `dbg.*` fallback still needs):
  - Dev: `bun run dev` (:5174 plain HTTP by default — automation needn't clear a self-signed cert;
    `bun run dev:ssl` opts into HTTPS) +
    `bun run dev:sidecar` (:3001 dev sidecar — log archive + file writer + Range delivery of `.wgb`
    via `GET /wgb?path=`; `dev:logs` is an alias. Start it BEFORE streaming). The sidecar binds
    LOOPBACK only and confines `path=` to configured roots.
    Its WebSocket refuses a foreign `Origin` — a browser page must not be able to write files.
    Kill a stale Vite via PowerShell
    `Get-CimInstance Win32_Process | ? CommandLine -match 'vite'` (git-bash `pkill` won't kill it) — but
    match the PID, not the pattern, when other agents are working: that filter kills EVERY Vite on the
    box. The same applies to the sidecar, and to every kill-by-pattern: match the PID you started.
  - `?game=dev` = the bare emulator exposing `window.loadApp/worker/dbg/__BS__`.
  - PARALLEL bring-up (the queue is mostly WAITING — a bundle load is gigabytes, a boot is minutes):
    `BS_TAB=<name>` binds every harness command to its own `?game=dev&bs=<name>` tab of the SAME Chrome
    and re-roots that run's evidence under `logs/<name>/` (screenshots, journals, dumps, and the sidecar's
    log archive). Two agents with different names never touch each other's tab or files; with `BS_TAB`
    unset everything is exactly as it was. Bring-up ONLY — parallel guests share the CPU, so every
    measurement (`trace`, any A/B timing) must run with one tab open; `harness trace` refuses otherwise.
  - Audio: needs a real gesture OR Chrome's `--autoplay-policy=no-user-gesture-required` (which
    `harness up` sets). Without it AudioContext stays SUSPENDED → SAB play cursor frozen → audio-gated
    logic stalls silently (frames render but the game never advances).
  - SEE pixels via `harness shot()` — the SCREEN (overlays composited), read from the mirror the
    present path keeps, because a presented WebGPU canvas is no longer readable and a presenter's
    own capture predates the composite. `shot({source:'layer'})` is the pre-composite game layer,
    labelled as such; `bun tools/harness.ts shot --verify` cross-checks every route against the
    browser's own capture. A specific guest surface/texture: `dumpSurface`/`textures` (or
    `__gdibDumpName` → GetDIBits PNG → `debug_png_dump` → sidecar `logs/debug/`).
  - KNOW WHICH SCENE you measured, before quoting a number from it: `sceneProbe` returns how
    much the frame is MOVING (mean luma delta on a coarse grid) plus what the D3D9 backend
    submitted, and `sceneCompare(a,b)` says whether two runs were looking at the same thing.
    An A/B whose arms sat on different screens produces perfectly plausible percentiles that
    mean nothing side by side, and nothing else in a run notices — this verb exists because a
    frame tail was once reported as "in a race" when the screenshot was the track-selection
    menu. `motion` near 0 is a static screen (a menu or a load), whatever the game.
  - Intros: a bundle's `skipVideo` makes MCI/Bink/Smack complete instantly.
  - ANY non-standard situation (froze / vanished / black frame / unexpected exit / wild EIP) → FIRST
    pull `report()` (CLI: `bun tools/harness.ts report`). One firehose-immune POJO with: CPU regs, the
    module-labelled guest call stack (`backtrace()`), the recent WinAPI ring (last thunks), the
    UNIMPLEMENTED-thunk registry (`stubs()`), recent page faults, and threads. The usual root cause of a
    game "gracefully vanishing" is a stub: it calls a vtable slot / export with no JS handler, gets a
    garbage return, and takes an "unsupported → exit(0)" branch — `stubs()` names it (e.g. a graphics-options
    screen → unimplemented `d3d9:CreateCubeTexture` → `exit(0)`) with the guest caller for `re`. A clean
    guest `ExitProcess` (no trap) also auto-logs `[EXIT-TRACE]`, but late teardown can drop it — prefer
    `breakOnApi('kernel32:ExitProcess')` (its snapshot carries `backtrace`+`lastThunks`) or `report()`.
  - Logs (megabytes/sec): don't grep the firehose — `logStats` (template-dedup summary), `watchLog(/re/)`
    (signal→event), `markLog`/`logsSince` (windows); the fault snapshot carries the log-ring tail. The
    dev sidecar (:3001) is the durable archive tier, started by `harness up` (detached, stdout to
    `logs/dev-sidecar.out.log` — never an inherited pipe nobody drains). Its in-memory buffer is
    BOUNDED: when the writer cannot write (full disk, deleted `logs/`) it drops the oldest lines,
    counts them, prints one degraded line per 10s, and writes an `[ARCHIVE GAP]` marker into the
    archive when it recovers — `GET /stats` reports buffered/written/dropped/lastError per session
    and `harness up` warns on it. A log window with no gap marker really is complete. It also serves
    bundles by Range (`/wgb?path=`) — deliberately NOT through Vite, whose dev server degrades on
    that route over a session and blows the io-worker's 30 s deadline (`SabIoSource: read timed out`).
  - RE the guest: the warm RE service (`tools/re/`, §14) — `re decompile/resolve/exportSymbolMap`
    (Ghidra headless writes to a file; stdout is lost). `re resolve <eip> --base <liveBase>` closes the
    wild-EIP→function loop; `re exportSymbolMap` feeds `loadSymbols`/`breakOnSymbol`.
  - Diagnostic discipline: confirm with DATA (a dump / a logged value), not reasoning about GDI/DC or
    vtable topology — the canvas-vs-selected-bitmap distinction and multi-DC composites mis-model easily.

## Quality gate

Run `bun run gate`. The [package scripts](../package.json) define the execution order.
The checks below explain what a failure means. Exercise a negative case for any validator
you add or change.

  1. bun tools/generate-index.ts
  2. bun tools/validate-signatures.ts
  3. bun tools/validate-struct-offsets.ts
  4. bun tools/validate-guest-code-writes.ts
  5. bun tools/validate-queue-writes.ts   (texture writes respect GPU submit ordering)
  6. bun tools/validate-stub-tables.ts   (a stub table shadowing a real handler; ALSO one export
     key registered by two factories merged into the same generated index)
  7. bun tools/validate-data-export-binding.ts   (one address per HLE export: `hleImageExportAddress`
     stays private to the precedence owner, plus a pinned census of API-descriptor/registerDataExport
     doubles)
  8. bun tools/validate-api-export-uniqueness.ts   (a module descriptor declares each export
     name ONCE — a name declared twice lays two stub bodies at two addresses under one name,
     so the PE walk and `exportAddresses` can answer with different ones, and a title that
     compares GetProcAddress against its own IAT reads that as a hooked API)
  9. bun tools/validate-d3d9-export-collisions.ts   (the hand-composed d3d9 tables: a resource
     constructor has ONE owner, so merge order cannot pick the fallback)
 10. bun tools/validate-unimplemented-returns.ts  (a declared export with no handler must answer
     FAILURE — the default "zero" is SUCCESS under HRESULT/MMSYSERR/MCI/LSTATUS, so those
     descriptors must carry onUnimplemented, and a makeFunc factory must spread its overrides)
 11. bun tools/validate-file-cursor.ts
 12. bun tools/validate-wwt-cpu-abi.ts   (the shipped translator and native HLE crossing run x86 in paged and flat modes)
 13. bun tools/validate-guest-pointer-guards.ts   (ddraw + d3d9 HANDLER tables. It models
     `Iface_Method: (ctx, mem, args) => …`; the d3d9 backend draw paths take guest pointers
     too and are outside that model — a code-shape gap, not a scope one)
 14. bun tools/validate-guest-memory-borrow.ts   (raw guest-memory Proxy access confined to its owners)
 15. bun tools/validate-guest-memory-views.ts    (no PLAIN guest view stored past the turn that derived it)
 16. bun tools/validate-cpu-proxy-reads.ts      (v86 publishes the CPU state block — reg32, EIP,
     instruction_counter, segment_offsets — as `view()` Proxies, so every INDEX is a get trap +
     resolve() + buffer compare, per access, on the thunk/scheduler hot paths. core/cpu/cpu-views.ts
     is the single owner of plain views over those bytes and of the pinned offsets;
     `cpuViews(cpu)` / `readEip` / `readEsp` / `readRetiredInsns` are the sanctioned spellings.
     Ownership + a pinned per-file census, so the class can shrink but never grow — a bare
     comment cannot hold it, because indexing the Proxy is always CORRECT)
 17. bun tools/validate-session-state.ts   (worker state is assigned to a reset or savestate owner)
 18. bun tools/validate-hypercall-abi.ts    (owned Rust/TS page layout and native handler exports agree)
 19. bun tools/validate-video-plane-policy.ts   (the video plane has ONE composite policy —
     `video/video-plane-policy.ts`. Six present paths reach the screen; when each decided for
     itself from "the plane still holds a bitmap" they disagreed about when it STOPS being on
     screen, and a finished movie covered the menu. Nothing outside `src/worker/video/` may
     reach `getOverlayService()`)
 20. bun tools/validate-render-space-ownership.ts   (the host canvas size is not a guest-space
     quantity. Guest space is the extent the app asked for — viewport, scissor, the XYZRHW
     divisor, every readback extent; the canvas is the present target, sized by the host
     container. D3D9 conflated them and rendered a 640x480 game into the top-left corner of a
     1557x1168 canvas. Reading the canvas is a pinned census of file+member: the present pass
     and the internal-scale resolver, nothing else)
 21. bun tools/validate-d3d8-adapter-surface.ts   (code outside backends/webgpu/d3d8/ reaches the
     D3D8 adapter only through its methods: no field write, no mutation of a collection or
     sub-object it owns, no `.renderer`, no upload flag set behind its device. The split engine
     records the method boundary, so anything else is state a render twin never sees. Pinned
     per file and rule, shrink-only; the matcher is checked against planted bypasses every run)
 22. bun tools/validate-wgsl-calls.ts            (every call to a WGSL helper we wrote passes the
     arity that helper declares — our shaders are template strings, invisible to the typechecker,
     and one bad call blackens a whole pass)
 23. bun tools/validate-d3d9-arena-abi.ts        (LayoutIdx order/length matches the owned Rust
     LAYOUT_TABLE and the exports and private memory of the shipped WWT arena)
 24. bun tools/validate-d3d9-capability-contracts.ts   (the MSAA/float/volume contracts are measured
     from the live device, not read off globalThis, and the probe is AWAITED as an unconditional
     statement before the device is published)
 25. bun tools/d3d9-parity/validate-caps.ts      (`bun run validate-d3d9-caps` — the name no longer
     predicts the path: the checked-in reference D3DCAPS9 blob AND the caps we answer with)
 26. bun tools/validate-snapshots.ts             (every toMatchSnapshot() has a TRACKED .snap: bun
     writes a missing snapshot and exits 0, so without the file the assertion asserts nothing)
 27. bun tools/validate-test-waits.ts            (tests wait on PROGRESS: no local `until`/`waitFor`
     with a `Date.now()` deadline, which measures host speed and fails on a loaded machine; use
     tools/tests/helpers/progress-wait.ts. LAN test relay clients pool connections with
     packages/lan/test/relay-client-agent.ts. Pinned census, shrink-only)
 28. bun tools/validate-test-isolation.ts         (a test owns its OS resources, so suites from several worktrees
     can run at once: no fixed listen/serve/bind port or spawned *_PORT, no fixed tmpdir path —
     listen on port 0 and read the bound port back, mkdtemp and delete it at the end; no port reused across sockets and no
     unprobed host interface — tools/tests/helpers/host-interfaces.ts. Pinned census, shrink-only)
 29. bun run gate:d3d9-capture                   (differential native-D3D9 capture. `report:d3d9-capture`
     is reporting-only and exits 0 for everything; this wrapper fails on an unreadable/invalid
     capture and on any divergence NOT recorded in tools/d3d9-capture-expected.json — the
     intentional ones of plan/dx9c-review-findings-2026-08-26.md §B2. Record a new intentional
     one with `--update-baseline`)
 30. bun run report:d3d9-wgsl-validator          (with BS_REQUIRE_WGSL_VALIDATOR=1, so a missing
     naga is an error instead of a silent skip)
 31. bun run typecheck
 32. bun run test                                (also with BS_REQUIRE_WGSL_VALIDATOR=1 — otherwise
     every describe.skipIf in wgsl-smoke.test.ts vanishes and the suite is green without it)

The default CI job runs `bun run gate` on a checkout without the v86 submodule. It verifies the
compiler and sidecars delivered in `public/`, then runs the common and WWT execution suites.

The separate legacy CI job runs `bun run gate:legacy` after checking out `vendor/v86` with full
history. It checks the built v86 JIT exports and shipping configuration, the opcode census,
the single TLB permission-mirror writer, EAGL read-cursor invalidation, and the legacy
hypercall/arena ABI. `bun run test:legacy` runs the v86 source and executable fixtures. Its
input check requires both the vendor artifacts and the published legacy Wasm.
`census-selftest` and `perm-map-differential` remain opt-in diagnostics after a v86 rebuild.

## Tools

  - analyze-trace.ts  — Chrome profiler trace → self/total time and ms/frame per function, on
    WWT or v86 (the engine is detected per thread; `analyze-trace-engine.ts` owns what each
    frame IS). Primary perf tool.
    Usage: bun tools/analyze-trace.ts <trace.json.gz> [--top N] [--thread emulator|split-render|worker|main|audio]
           [--target-fps 60] [--budget-ms 33.34] [--range A-Bs] [--map blocks.json] [--all-threads]
    Reading order: THREAD BUDGET (which thread is over 1/fps, by its CPU clock) → ROLL-UP (whose
    code) → HLE BOUNDARY (the trap itself vs the work behind it) → HOT GUEST FUNCTIONS.
    `(idle)` IS NOT SLACK on a thread that runs guest code: V8 reports it whenever it cannot walk
    a stack through fresh wasm. The report checks it against per-task CPU time and says how much
    of it was work; compare two traces by the CPU column, never by the idle row.
    v86 only: io_port_write32 in top → heavy thunks; jit_find_cache_entry → indirect jump pressure.
    FRAME TAIL: the render-frame stats (p50/p95/p99, frames over budget) come from the SAME
    module as the live harness `frameReport` (src/worker/core/frame-time-distribution.ts) — one
    definition, two callers, so a trace and a live window cannot disagree by rounding. Budget is
    `--budget-ms` or DERIVED from the observed cadence (never a hardcoded 30/60 fps); a
    percentile whose rank has no observation behind it prints `n/a`, not a number. WORST FRAMES
    adds per-frame stack attribution (JS/wasm split + leaf functions) — that, and GC, are what
    the trace can see and the live profiler cannot.
    GUEST ATTRIBUTION: a WWT function carries its guest address in its name, and the
    `bottleship.modules` mark turns that into `module+rva`. On v86 it needs the
    `bottleship.hotblocks` mark instead, to resolve `wasm-function[N]` → `module:rva` (v86 table
    indices ≠ Chrome's numbering, so the join is SAMPLED, never computed).
    `bun tools/harness.ts trace <sec>` emits both inside the recording window; a v86 trace
    without its mark prints an explicit "GUEST ATTRIBUTION: UNAVAILABLE" section rather than
    degrading silently to bare indices.
  - make-wgb — HIGH-LEVEL bundle creator. Takes a raw game dir + CLI flags, generates
    manifest.json + registry.json via JSON.stringify (guarantees correct \\ escaping),
    packs everything in one step. Use this instead of wgb.ts for creating new bundles.
    Usage: bun tools/make-wgb.ts <game-dir> <output.wgb> [flags: name/exe/resolution/bpp/ram/
           os/registry/args/skip-video/codepages/lcid/create-dirs — see the tool header].
    INSTALL DIR: a game goes to its own folder (`--install-dir`, default `C:\Games\<game id>`),
    never to the root of `C:\` — a game that recognizes its folder by a path prefix takes the
    whole disk for its own there. What belongs to the drive (`Windows\System32`,
    `Program Files`, `My Documents`) goes in through `--drive <dir>`.
    CRITICAL: Never write registry.json manually with shell heredocs or Write tool —
    backslash escaping is unreliable across editors/linters/hooks. Always use make-wgb
    or JSON.stringify in a script.
    EMPTY-DIR GOTCHA (a `.wgb` is a store-only ZIP — a ZIP has NO entry for an empty
    directory): an installer-created empty folder (e.g. `user\rosters`, `user\save\photos`)
    vanishes on pack, and the game's fopen("wb") into it then fails (Windows fopen does not
    mkdir parents) → silent, brutal-to-diagnose bugs (game writes nothing / a menu resets in
    a loop). make-wgb AUTO-DETECTS empty dirs in the source and adds them to
    `emulator.createDirs`; the worker recreates them at boot (ensureDirTreeSync/mkdir -p). If
    you pack from a source that already lost the empty dirs, pass `--create-dirs
    "user\rosters,user\save\photos"` explicitly. The manifest field is the sanctioned
    fix — it replicates the installer's on-disk layout, NOT a per-game hack.
    The same applies to FILES an installer script copies from one it shipped (InstallScript
    copying the selected `language-<lang>.zip` to the name the game reads): they are in no
    cabinet, so an extraction lacks them. Pass `--copy "SRC=DST"` (repeatable) — a game
    whose strings come out as raw resource keys is the typical symptom.
  - wgb.ts — Unified WGB archive tool (list/cat/extract/replace/manifest/set-manifest/patch-manifest).
    Replaces pack-wgb, repack-wgb, extract-wgb, list-wgb. Store-only ZIP, own parser.
    Usage: bun tools/wgb.ts <command> <archive.wgb> [args...]
    Aliases: ls=list, x=extract, pm=patch-manifest.
  - patch-wgb-vram — VRAM override patcher for existing bundles.
  - build-ffmpeg-decoder/ — separate WASM build; rebuild only when decoder_api.c or build.sh change.

## Archives and installers

Use the [built-in readers](../packages/formats/src) and their Bun wrappers in `tools/`.
Extend them for missing formats. Keep extraction available in the browser and CI
without requiring a third-party unpacker.

- zip/          — store + deflate ZIP (also the `.wgb` container).
- cab/          — Microsoft Cabinet (`MSCF`), incl. one APPENDED to a Win32 SFX stub
  ("PackageForTheWeb" self-extractors). CLI: `tools/cab-extract.ts`. NONE + MSZIP + LZX.
- installshield/— InstallShield Cabinet (`ISc(`, v5 AND v6+) — the `data1.hdr` + `data{N}.cab`
  layout behind most 1998–2003 game installers. Handles chunked raw-deflate,
  de-obfuscation, LINK_PREV dedup, volume-split files, MD5 verify.
  CLI: `tools/unshield-extract.ts <data1.hdr> <out> [--list]`.
  (NOT the same as MSCF — 7-Zip/cabextract cannot read `ISc(`.)
- inno/         — Inno Setup headers; zlib (pako) and LZMA1/2 (Rust WASM backend) chunks. CLI: `tools/inno-inspect.ts`;
  end-to-end GOG installer → bundle: `tools/gog-to-wgb.ts`.
- freearc/      — FreeArc (`.arc`, srep+LZMA) used by some repacks.
- rar/          — RAR5 STORED data; RAR4 Unicode names
  and RAR 2.9 LZ/PPMd coding, solid groups and standard filters.
  CLI: `tools/rar-extract.ts <a.rar> <out> [--list] [--verbose]`.
  Volume sets of both are followed from the first one (`.partN.rar`, `-N.bin`,
  `.rar` + `.r00`); files are streamed whatever their size.
  Encryption and custom VM programs are refused.
- msi/          — MSI tables + cabinet or loose-media payloads; restores installed long
  names from the source tree without executing custom actions.
  CLI: `tools/msi-extract.ts` (`--drive` + `--registry` turn a runtime's
  installer into a tree and a .reg for make-wgb); `tools/iso-to-wgb.ts`
  also detects MSI.
  Hash mismatches fail by default; `--allow-msi-hash-mismatch` on the
  ISO CLI explicitly keeps source bytes and reports every mismatch.
- iso/          — ISO9660, UDF 1.02 (DVDs with no ISO9660 tree) and BIN/CUE disc images. CLI:
  `tools/iso-to-wgb.ts`; `tools/iso-extract.ts` (files to a directory, for an
  installer too large for memory); `tools/bin2iso.ts`.
- mpq/          — MoPaQ (`MPQ\x1A`, v0/v1), incl. one APPENDED to a Blizzard self-extracting
  installer, and MPQs nested inside it. Storm crypt + PKWARE DCL implode
  (`explode.ts`) + zlib. CLI: `tools/mpq-extract.ts <a.mpq|installer.exe> <out>
  [--list]`. An installer payload has NO `(listfile)`: names come from the
  install script inside it, and `readBlockByIndex` recovers a block's key from
  its own sector table when there is no name to hash.
- xz/ + tar/    — the `.tar.xz` a Linux game drop arrives as (xz container over the shared
  LZMA2 backend; ustar + GNU/pax tar). CLI: `tools/tar-extract.ts <archive>
  <out> [--list] [--filter s] [--strip n] [--offset n]`. A stream APPENDED to
  a stub — a makeself/YAD `.sh` installer, an SFX `.exe` — is found in place
  by anchoring the candidate on the footer at EOF, so no carve-out copy of an
  11 GB payload. Such a drop is a whole Wine prefix: the game is under
  `prefix/drive_c/`, and the prefix's `system.reg`/`user.reg` feed make-wgb's
  `--reg-import` + `--reg-import-under`.
- unpack/       — shared native codec backend (LZMA1/LZMA2/srep) built from the Rust crate
  `tools/build-unpack-streaming` → `public/unpack-streaming.wasm`, plus the
  dependency-free primitives (RandomAccessSource, Crc32/Md5/Sha1) every reader uses.
  A WinZip-SFX/PFTW `.exe` is a ZIP/CAB wrapping an InstallShield disk set: unwrap the outer archive
  (zip/cab), then run `unshield-extract` on the inner `data1.hdr` to get the real game files.
  New container/compression not covered above? EXTEND this stack (a new `formats/<fmt>` core + a CLI
  wrapper), don't shell out to a system binary — same discipline as extending the harness: each new
  invariant we hit becomes a durable, self-hosted capability, not an external dependency or a throwaway.
  The `/repack` skill (`.claude/skills/repack/`) operationalizes the whole installer→`.wgb` flow
  (which reader for which container, make-wgb usage, and the empty-directory pitfall) — invoke it when
  packing/repacking a bundle or diagnosing one that boots but won't save.

## Legacy v86

Initialize the optional `vendor/v86` submodule for legacy development.

  - Use bracket notation (this["prop"]) for all properties accessed from TS code.
    Closure Compiler advanced optimizations rename dot-notation properties → silent runtime breakage.
  - Build: vendor/v86/build-wasm.sh. Generated Rust files (jit.rs etc.) are not in git —
    run gen scripts before cargo build.
