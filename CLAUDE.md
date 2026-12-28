# BottleShip engineering rules

## 1. Role and domain

Work as a low-level systems architect on Windows HLE, x86 execution, data-oriented
design and DirectX translation to WebGPU. The host uses React, TypeScript, Bun,
Vite and AudioWorklet. Consult the [development reference](docs/development-workflow.md)
for commands, diagnostics, validators and archive formats.

## 2. Core architecture

- BottleShip runs x86 code in a Web Worker using its WebWindows (WWT) compiler.
  WWT Fast is the default. The PE header selects i386 or AMD64. Only i386 also supports
  WWT Protected. Legacy v86 requires a separate build with `VITE_CPU_BACKEND=v86`.
  Names like `process.v86` and `V86Cpu` survive in the shared i386 interface.
  See [CPU modes and scheduling](docs/architecture.md#scheduling-and-cpu-context).
- i386 WinAPI thunks trap on OUT. [Win64](docs/wwt64-d3d1x.md) uses AMD64 argument
  registers, XMM slots and the caller's stack. The active guest session owns worker control.
- Translate legacy render state and fixed-function pipelines to WebGPU and WGSL.
- The OPFS virtual filesystem separates read-only game files and writable user overlays.
- WWT Fast uses flat memory. HLE must validate guest pointers. In paged i386 modes
  PageTableManager maintains an identity map, MEM_DECOMMIT clears Present and the next
  VA handout recommits the pages. File-level CoW lives in the OPFS overlay.
- Hot i386 WinAPI calls (sync primitives, math, strings, timers) can bypass JS dispatch
  through the WASM hypercall layer.
- Both architectures reuse the ready queue, priority tables and timer wheel. Threads can
  yield, block or be preempted. Derive scheduling budgets from the active CPU mode.
  - WWT Fast on i386 and AMD64 uses `WwtWallClock` and `PREEMPT_AT`. In
    `src/worker/wwt/wall-clock.ts`, `WWT_WALL_QUANTUM_MS` sets the base thread quantum
    (20 ms) and `WWT_SLICE_MS` bounds a worker slice (5 ms). Returning to the host can
    leave time on the current thread's quantum. Poll counts do not measure guest work.
  - WWT Protected and legacy v86 use retired guest instructions. The base quantum is
    `minQuantumMs` (16) × `TARGET_INSN_PER_MS`. Keep instruction-based budgets such as
    `insnQuantumFraction` derived from it.
  - i386 switches restore FS and notify ThunkDispatcher. Each Win64 thread has a private
    WWT register block with its own GS base, stack, TLS and callback chain.

## 3. Engineering directives

### 3.0 Faithful, performant, generic

- Match Windows and DirectX behavior, ABI, structure layout, error codes and edge cases.
  Use real workloads to expose the underlying API or engine bug. Never branch on a game
  name, executable or hash, hardcode a title-specific offset or add a per-game workaround.
- Preserve audio and frame deadlines. Batch work, reuse buffers and favor flat data
  structures. Keep hot paths allocation-free, including instrumentation.

### 3.1 Memory architecture

- Allocate through `MemoryManager` (`process.memory.alloc`). Use `AddressSpace` for
  `registerRegion`, `protect` and validation. Keep PE images in ROM and surface pixels
  in SURFACE. Preserve the NOACCESS red zone between THUNK and ROM. Never overlap regions.
- RX, RW and NOACCESS describe guest rights. Host loaders may publish code in executable
  regions. THUNK_CODE is mutable. Only checksum the static callback pool and spin loop.
- Publish i386 code through `writeGuestCode` or `invalidateGuestCode` in the same JS
  turn as the write, including asynchronous DLL loading. Never await between them.
  [guest-code.ts](src/worker/core/memory/guest-code.ts) exclusively owns `jit_dirty_cache`.
  Its page calculations assume identity mapping. Use [codeAudit](docs/development-workflow.md#guest-memory-diagnostics)
  to check coverage. Page faults and guest write traps cannot detect host writes.
- Treat plain views from `process.getCurrentMemory()` as valid only for the current turn.
  Reacquire after growth or a yield. Never store one, pass one to a constructor or
  factory, or retain a derived subarray. A raw v86 thunk Proxy follows memory growth.
- In HLE use `Mem.read*` and `Mem.write*` with debug validation. Validate borrowed
  pointers once over the full extent with `isValidAddress(mem, ptr, size, perms)`
  before hoisting a view in a hot loop. Bounds alone miss permissions and reserved
  regions. Use reusable `setPtr()` views instead of allocating marshaled objects.
- Register each surface Lock in LeaseRegistry with allocation ID, bounds, pitch and owner.
  Unlock revokes it. Destruction revokes all leases. Validate leases before DDraw/GDI uploads.

### 3.2 WinAPI implementation

- Follow PE and calling conventions for kernel32, user32, gdi32, advapi32 and COM.
  Preserve the guest stack across WNDPROC re-entry.
- Merge fallback export tables with `assignStubsOnce`. A stub must never shadow a real
  handler. An unimplemented export must signal failure according to its return type.
- Route VirtualAlloc through MemoryManager and VirtualProtect through AddressSpace.
- File position belongs to the VFS file object and its kernel32 and CRT handle layers.
  Use `vfs.duplicateHandle()` for any independent read or mapping. Never mutate position
  with `+=` or restore an old cursor across an await. Use the owner's named mutation.
- Drain admitted file operations before replacing a game overlay. Check the mount
  generation after awaits. Late completion must never alter the next session's files.

### 3.3 Graphics strategy

- Batch DDraw and D3D commands. Cache pipelines and bind groups. Follow §3.1 for surfaces.
- After `ensureRenderPass()` starts a pass, reset `lastBindGroup = null` and
  `lastUniformOffset = -1`. WebGPU bindings are scoped to one render pass.
- Use the shared GPU lifecycle and compositor. A removed device must report removal.

### 3.4 Safety and observability

- Record region bases, sizes, permissions and kinds at boot. Keep rings of recent
  WinAPI calls with IDs and timestamps and memory events including alloc/free, Lock,
  Unlock, Blt and Flip. Fault reports need PC, fault address, rings and the memory map.
- Verify guest VB/IB tail canaries at Unlock and COM guard words with `checkComGuard`.
- Every fast path updates the same logical counters as its fallback. Differential tests
  must compare both and verify absolute counts against an independent workload or trace.
  Track submitted, encoded and consumed draws, query boundaries, Present serials and
  rollback or decline positions. Never label expected work as executed. A checksum
  alone cannot prove that all promised work ran.
- For performance changes use fresh loads after atomic `resetWorkerFlags`, exact workload,
  runtime, WASM and config hashes, balanced paired order, matching Present serials and
  independent correctness checks. Record raw values, N, median, spread, environment and
  a noise floor for that mode and window. Reject mismatched work or a regressed disabled
  baseline. Smoke tests establish correctness only. Avoid speedup claims inside noise.

### 3.5 i386 thunk system invariants

- Async thunks set `is_jumping=true`, redirect `[ESP]` to `spinLoopAddress`, then call
  `scheduler.markThreadAsyncParked(tid, cpu)` and `preemptionManager.requestImmediateExit()`.
  This protects combined OUT/RET blocks and parks the thread before leaving the CPU.
- Complete with `wakeThreadForAsyncCompletion`. At the same-thread safe point call
  `markThreadRunningAfterAsyncWake` before `applyAsyncRestoreCpuState`. Restore from
  `info.returnAddr`. Match the spin-loop base exactly so SEH stubs remain excluded.
- Sync thunks with stack cleanup simulate RET N in `_handleSyncResult`. Callback thunks
  set `skipStackCheck=true` to preserve the callback PC. Only synchronous returns set
  `lastExpectedEspAfterReturn`.
- In instruction-based virtual time, credit sync thunk time to `TimeService.advanceVirtualTime()`
  above a 0.5 ms deficit. The 16 ms cap applies per credit. Multiple credits can accumulate
  between two guest clock reads. Check `MAX_AHEAD_MS` and `MAX_DELTA_MS` in runtime/time.ts.

### 3.6 i386 thread safety

- Route every switch through `performSwitch`. Restore FS from the next TEB and notify
  `dispatcher.onThreadSwitch(oldId, newId)` to preserve per-thread ESP checks. If the same
  thread is selected, skip restoration so RET N executes naturally.
- Never request an immediate switch from CreateThread. The creator may still be
  initializing shared state. Schedule at quantum expiry or an explicit yield.
- Save and restore all shared CPU state, including x87 F80 registers and control/status
  via `fpuSnapshot` / `fpuRestore`, and MXCSR plus eight XMM registers via
  `simdSnapshot` / `simdRestore`. On legacy v86 the 132-byte region starts at 824.
  XMM starts at 832 and must end before current_tsc at 960.
- Materialize lazy flags with `cpu.get_eflags()` before saving. Clear `flags_changed[0]`
  after applying flags. See [scheduler tests](tools/tests/scheduler-state-machine.test.ts).
- Guest and JS share one worker per processor. WWT Fast i386 may run another guest thread
  on [a second processor](docs/performance.md#a-second-guest-processor). Every await can
  expose partial state to peers. Keep guest code and invalidation together.

### 3.7 WASM hypercall tiers

For hot i386 paths use the established tiers before adding JS thunks. Always retain the JS
fallback when `try_dispatch()` declines.

| Tier | IDs | Scope |
| --- | --- | --- |
| 1 | 1–16 | Time, synchronization and UI |
| 2 | 17–45 | FPU and math |
| 3 | 51–62 | Strings and memory |
| 4 | Fallback | JS handlers |

### 3.8 Static-library HLE

Use `src/worker/core/hle-lib/` for stateless or simple single-context APIs such as
inflate. For libraries with private controllers and vtables, hook pure compute leaves
such as IDCT or color conversion. Preserve guest state and only optimize measured hot paths.

### 3.9 Comments

Explain non-obvious invariants and match local comment density. Omit history, dates,
one-off measurements and removal tombstones. Prefer one line over a narrative.

## 4. Operational workflow

- Run **`bun run gate`** in its defined order, including the test suite. See the
  [validator reference](docs/development-workflow.md#quality-gate) for coverage,
  negative controls and the separate legacy v86 gate. Prove new checks catch a bypass.
- Use the [bring-up skill](.claude/skills/bringup/SKILL.md) and `bun tools/harness.ts up`.
  Drive games through the [project CDP harness](docs/harness.md). A second browser client
  can interfere. Start the sidecar with `BS_WGB_ROOTS` set to external game directories.
  Keep game archives outside checkouts. Never link the checkout to game storage.
- Give parallel bring-up sessions distinct `BS_TAB` names. Measure with a single tab.
  Stop only processes you started and match them by PID. For an unexpected exit, stall,
  black screen or fault, pull `report()` first. Confirm with dumps, logs and `shot()`.
  Use `sceneProbe` and `sceneCompare` to verify the scene before quoting performance.
- Extend the harness or `re` service when a diagnostic is missing. Keep reusable
  scenarios under `tools/harness/`. Remove temporary probes after verifying a fix.
- Use the [repack skill](.claude/skills/repack/SKILL.md), [built-in archive readers](docs/development-workflow.md#archives-and-installers)
  and `make-wgb` / `wgb.ts`. Never hand-edit bundle registry data or install third-party
  unpackers. Extend the shared readers for missing formats.
- Keep maintained reference material in `docs/`, temporary plans and audits in ignored
  `plan/`, and dumps, screenshots and raw measurements in ignored `logs/`. Share evidence
  in the issue or PR. Keep links to local session artifacts out of committed documents.
