# Architecture

BottleShip is a high-level-emulation (HLE) engine: it runs a real x86 Windows executable and
re-implements the Windows API on top of web platform APIs, rather than emulating a full PC and
booting Windows. This document explains how the pieces fit together.

## Execution model

BottleShip's [WebWindows fork](https://github.com/jenissimo/WebWindows) (WWT) translates
the game's x86 code to WebAssembly, and the browser compiles that to native code. The game
runs inside a Web Worker, so the main thread stays responsive. The PE header selects the
i386 or AMD64 guest. The [active session](../src/worker/core/guest-session.ts) owns input,
pause, resume and shutdown. The i386 CPU stays parked while Win64 is running.

For i386, translation happens in two stages.

- **Before the game starts**, the eligible executable and DLLs are translated as whole linked
  images. The results are cached in OPFS and reused on later launches.
- **While it runs**, code that was not found ahead of time is translated on demand. Entry points
  learned this way are added to the cached module for the next launch.

**Fast**, the default, gives the guest a flat RAM window without page permission checks.
On i386, **Protected** goes through page tables for games that rely on access violations. Those
that fill memory from an exception filter get it by default (`src/worker/wwt/program-mode.ts`).
The [compiler README](../tools/build-wwt-cpu/README.md) covers the build, caching and
self-modifying code. [Win64](wwt64-d3d1x.md) uses Fast with its own PE32+ loader and
64-bit register layout. Its Memory32 and Memory64 variants both execute AMD64 code.

The [v86](https://github.com/copy/v86) emulator was the CPU up to release 0.8. It remains as an
optional build for comparisons (`VITE_CPU_BACKEND=v86`).

The loader maps the PE, applies relocations, resolves the import address table (IAT) and
sets up thread-local storage. Each imported HLE function has a **thunk** address. On i386
the stub executes an `OUT` to a reserved I/O port. On Win64 the CPU host dispatches the
thunk using the [x64 calling convention](../src/worker/wwt/win64/abi.ts). It reads the
first four argument slots from general-purpose or XMM registers and the rest from the stack.

## i386 thunk dispatch

When the guest calls an imported WinAPI function, it lands in the thunk stub and executes the
`OUT`. The CPU host catches the port write and hands control to the **thunk dispatcher** in TypeScript:

1. The CPU is paused at a safe point.
2. The guest register/stack context is marshalled into JS — arguments are read off the x86
   stack according to the function's calling convention (usually `stdcall`).
3. The native implementation runs.
4. The result is written back (registers, `stdcall` `RET N` stack cleanup), and the CPU
   resumes at the return address.

Getting the **argument count** right matters: a `stdcall` function must clean the exact number
of stack bytes on return, so every registered function declares its arg count and this is
validated against reference signature data at build time. Callbacks (the app calling back into
guest code, e.g. window procedures) are re-entrant and handled carefully to avoid corrupting
the guest stack.

## The i386 WASM hypercall layer

Marshalling into JS for *every* WinAPI call is too slow for hot paths. BottleShip adds a tiered
**hypercall** layer in WebAssembly: a compact `OUT`-based dispatch that services the
hottest, simplest APIs — time and tick counters, critical-section enter/leave and other sync
primitives, FPU/math helpers, and string/memory operations — without ever entering JS. If a
hypercall isn't handled at that tier, it falls through to the JS thunk. The JS implementations
are always present as the source of truth; the hypercall layer is a fast path over them, never
a replacement.

## Graphics

Legacy graphics are translated to **WebGPU/WGSL** in real time. When WebGPU cannot start, the same
renderers run on **WebGL2**, with their WGSL shaders translated to GLSL. The fixed-function pipeline and
Direct3D 3–9 render state (transforms, lighting, texture stages, blend/alpha/fog, etc.) are
mapped onto WebGPU pipelines and shaders. Draw commands are batched to minimize WebGPU
overhead, and pipelines and bind groups are aggressively cached. DirectDraw surfaces and GDI
blits go through the same GPU path, with surface pixel memory tracked in a dedicated region and
lock/unlock mediated by a lease registry so uploads always validate against a live lock.

Win64's [Direct3D 10, 10.1 and 11 backend](wwt64-d3d1x.md) requires WebGPU. It translates
DXBC shaders to WGSL and presents the swap chain through the shared window compositor.

## Audio

DirectSound and `waveOut` mixing run in an **AudioWorklet**. The worker mixes guest audio into
a ring buffer shared with the worklet over a `SharedArrayBuffer`; the worklet pulls from it on
the audio callback. Because audio is pull-driven, buffer bookkeeping (write frontier vs. play
cursor) is done faithfully so looping streams, one-shots, and abandoned buffers behave like a
real software mixer.

## Memory and storage

- **i386 address space.** A 32-bit space with per-region permissions (read-execute, read-write,
  no-access). The JS accessor layer always checks them. The CPU enforces them per page in
  Protected mode only. File copy-on-write lives in the VFS overlay, not in paging. The thunk
  generator arena is mutable. HLE writes of executable bytes use `writeGuestCode` /
  `invalidateGuestCode` in the same JS turn, so the CPU cannot run stale translations. New and
  changed HLE code uses the safe `Mem.read*/write*` accessors rather than raw memory indexing.
- **Virtual file system.** Each game gets a copy-on-write **overlay** over a read-only ROM,
  backed by the Origin Private File System (OPFS). Persistent data (saves, config) is written
  through to OPFS; ephemeral data (caches, temp, unpacked assets) can be kept in memory and
  discarded. Each game is an isolated container, so state never leaks between titles.
- **Registry.** An in-memory HLE registry, seeded per game from the bundle's `registry.json`.
- **Installer workspace.** Direct Inno imports use ranged input and chunked decoding into
  an OPFS disk arena, followed by a streamed ZIP64 WGB. The wizard finalizes from that staged
  archive by range. Completed library imports remove their scratch files; Storage exposes
  temporary-file cleanup and cached WGB download. See [GOG import](gog-import.md).
  Chrome directory handles are cloned to the build worker; installed folder payloads are
  copied by range, while installer folders collect the setup and matching slice handles.

## Scheduling and CPU context

Threads can yield, block or be preempted. The i386 and AMD64 schedulers share the
[ready queue](../src/worker/core/scheduler/ready-queue.ts) implementation, priority tables
and [timer wheel](../src/worker/core/scheduler/timer-wheel.ts). Each keeps its own thread
state. The CPU mode determines how the scheduler measures a thread's base quantum.

| CPU mode | Quantum |
| --- | --- |
| WWT Fast (default i386 and Win64) | 20 ms of wall time from [`WWT_WALL_QUANTUM_MS`](../src/worker/wwt/wall-clock.ts) |
| WWT Protected (i386) and legacy v86 | Retired guest instructions, derived from [`minQuantumMs`](../src/worker/core/scheduler/types.ts) × [`TARGET_INSN_PER_MS`](../src/worker/core/scheduler/timing.ts), currently 16 × 100,000 |

In Fast mode, a clock worker updates a shared tick while translated code runs. WWT compares
that tick with the CPU's `PREEMPT_AT` deadline at safe points. The worker normally returns
to the host after a shorter slice (`WWT_SLICE_MS`, 5 ms), or sooner to service a timer.
The same guest thread can then resume with time left in its quantum. A preemption check
alone tells us neither the number of instructions executed nor whether a thread switch occurred.

On i386, [`performSwitch`](../src/worker/core/scheduler/scheduler.ts) preserves the shared
register state including x87, SSE and EFLAGS, restores the thread's FS base and notifies
the thunk dispatcher. Each [Win64 thread](../src/worker/wwt/win64/threads.ts) has its own
WWT register block, GS base, stack, TLS and callback chain.

## Host / worker split

- **Main thread** (`src/app/`, `src/harness/`) — the React UI, `OffscreenCanvas`, the
  AudioWorklet, input capture into a `SharedArrayBuffer`, and the main-thread half of the
  automation harness.
- **Web Worker** (`src/worker/`) — the emulator: the CPU host (`wwt/`), thunk dispatcher, scheduler,
  memory/address-space, the WinAPI module implementations (`modules/`), the WebGPU backends
  (`backends/webgpu/`), and the runtime (VFS, bundle loader, input, dialogs).
- **Render worker** (`src/worker/render/`) — executes recorded Direct3D 8 and 9 commands
  separately from the CPU worker by default, and returns presented frames. Guest API/state ownership
  remains in the emulator worker; resources cross through the render transport.
- **Wizard worker** — builds/inspects/finalizes packages while the library has no running
  emulator. Play first persists a configured WGB, then navigates to a game and launches it.

Cross-origin isolation (COOP/COEP headers) is required for `SharedArrayBuffer`; the dev server
and `deploy/server.ts` set these.
