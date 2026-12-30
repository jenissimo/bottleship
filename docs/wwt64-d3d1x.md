# Win64, WWT and Direct3D 10, 10.1 and 11

The project lives in the BottleShip worktree `codex/astra-wwt64-dx11`, starting at
`cc5bf758e`. Keep the default i386 machine and its saved-state format usable independently.
The current WebWindows submodule is `ecf57280` with shared memory ABI 11.
The [provider](../src/worker/wwt/cpu-provider.ts) pins the matching WASM digest.

## Executable path

The [Win64 machine](../src/worker/wwt/win64/machine.ts) hosts an isolated
PE32+ process. `memory64` selects the Wasm address width. Both modes execute x86-64 code,
with QWORD GPRs, Win64 stack arguments, XMM slots and GS pointing at a private TEB.
The Memory64 check rebases an executable to `0x100400000` and places its host thunks,
lookup tables and CPU above 4 GiB. A 64-bit calculation alone cannot pass that check.

The [Direct3D handlers](../src/worker/winapi/d3d1x/d3d.ts) implement COM dispatch against
the appropriate native vtables, including separate D3D11 device and immediate context.
The [renderer](../src/worker/backends/d3d1x/webgpu.ts) links the two shader stages
through [the DXBC translator](../tools/build-wwt-dxbc/README.md). The worker composites
the last presented texture into the shared WebGPU canvas. Readback is explicit
in the harness. The [fixtures](../tools/wwt64-fixtures/README.md)
run the same triangle and C++ arcade game through each API. The native build adds a
staging texture and captures just before Present. Only a successful call emits a record.

Use trusted executables. The flat fast kernel
checks guest bounds. HLE accessors additionally check region permissions, which the
kernel cannot enforce as Windows page tables. So a program gets no fault from its own access
to reserved, protected or guard pages.

The [address space](../src/worker/wwt/win64/memory.ts) keeps the protection of each page.
VirtualAlloc and the views of file mappings reserve ranges of it without touching the memory.
The machine translates the whole image before the start. It translates other code page by page
when it runs: code in memory from VirtualAlloc, and the image if the program has executable
sections that are writable or changes the protection of its code. A store into such a page
removes its functions from the lookup table, and the next call compares the page with what was
translated.

## Thread dispatch and time

The [guest session](../src/worker/core/guest-session.ts) selects one CPU owner for
the worker. Both architectures use the [ready queue](../src/worker/core/scheduler/ready-queue.ts)
for priority and FIFO order, the [priority tables](../src/worker/core/scheduler/thread-priority.ts)
and the [timer wheel](../src/worker/core/scheduler/timer-wheel.ts). Each scheduler
owns its thread table, deadlines and register switching. The i386 adapter also
owns bootstrap selection, priority boosts, the second processor and FS restoration.
The [Win64 adapter](../src/worker/wwt/win64/threads.ts) keeps a WWT register block,
GS base, stack, TLS and callback chain per thread. A parked import has already
popped its return address. Completion updates only the owning register block.
Scheduled process attach runs on the main thread and can itself park in an import.

Both WWT Fast adapters use the [same wall clock and budgets](../src/worker/wwt/wall-clock.ts).
Each machine has a ticker that updates a shared millisecond value while guest
code runs. The active register block holds the next deadline in `PREEMPT_AT`.
At a translated safe point, the generated code compares the tick with the
deadline before calling back into the worker. A delayed import can also yield
after saving its return PC. The worker can service messages every 5 ms of
execution, or earlier for a timer. Actual return depends on the next safe point.

The base guest quantum is 20 ms. At a worker boundary a higher-priority peer
can run immediately. Equal-priority peers wait until the quantum expires or
the running thread yields or blocks. Time spent in the host queue counts
towards expiry. `Sleep(0)` gives up the remaining time. These wall deadlines
remain active when tests freeze the guest clock. The [other CPU modes](architecture.md#scheduling-and-cpu-context)
use a separate budget based on retired instructions.

The [worker queue](../src/worker/core/host-task.ts) coalesces immediate wakes and
discards stale callbacks after pause, disposal or a superseding deadline.
Only a positive finite wait needs a host timer. Sleep, event waits, blocking
socket calls and QPC share the session clock. Manual time advances wake the
guest explicitly. The audio device retains its own real-time buffer pump.

## Worker and WGB

The [worker](../src/worker/emulator.worker.ts) selects AMD64 from the actual machine
and PE32+ header after the existing bundle, overlay and registry setup. It stops the
i386 CPU before starting a [Win64 process](../src/worker/wwt/win64/process.ts).
The [production build](../vite.config.ts) keeps the i386 worker self-contained.
Only an AMD64 launch and a 32-bit program with Direct3D 10-11 import the Win64 and
D3D1x chunk, so these paths require dynamic import support in module workers.
Pause, resume, first present, durable exit and game switching use the regular worker
interface. Switching cancels the previous process timer and retires its GPU resources.
The outgoing process stops accepting file requests and drains admitted operations
before the worker closes the WGB reader or replaces the writable overlay. The VFS
checks the mount generation across asynchronous operations. Direct PE loading
detaches the previous game's overlay and discards its restart parameters.
Input, message retrieval, quit flags and fault snapshots follow the active session.

WebGPU and DXBC are acquired on first D3D device creation. A lost GPU retires
the associated surfaces. Calls on the removed device report removal and the
guest can request a new device after the common GPU lifecycle restores it.
The presenter resolves the swap chain's client rectangle by HWND. GDI writes
dirty the shared window plane for the regular compositor.

The normal i386 boot and savestate paths are separate. AMD64 savestates and
independent child processes are unsupported. A request to launch the same
image can use the host's re-execution path. There is no ABI switch based on
the bundle name.

The initial thread has image TLS and process-attach callbacks. The
[loader](../src/worker/wwt/win64/modules.ts) exposes the executable and registered
HLE DLLs, named and ordinal exports, reference counts and loader handles. Unloading
the last dynamic reference retires the handle. Previously acquired HLE thunk
addresses share a dispatcher and are not revoked. Loading guest DLL code and
per-DLL TLS notifications are still open.

The [desktop](../src/worker/wwt/win64/desktop.ts) routes windows, the
[MSG structure](https://learn.microsoft.com/en-us/windows/win32/api/winuser/ns-winuser-msg)
and keyboard input through BottleShip. The callback probe checks five real WNDPROC
calls, two yields inside guest callbacks, full-width message values and dynamic DLL
lookup and release. The implemented message path covers an unfiltered window queue
and basic window creation. Full USER32 filtering, menus and controls remain open.
Use `bun tools/harness.ts win64` for full-width registers, the resume address,
recent imports, module state, COM counts, draws and presents. The first rejected
draw for each API, method and reason emits a COM warning. `com.drawDropReasons`
counts all occurrences. `com.emptyDraws` counts zero-element draws and empty
viewports separately. Fault reporting uses
[AMD64 unwind records](https://learn.microsoft.com/en-us/cpp/build/exception-handling-x64)
and a private register copy. The walker reports where it stopped. It does not
dispatch Windows exception handlers.

## 32-bit programs

An i386 program uses the same objects. Its [guest](../src/worker/winapi/com-guest32.ts) builds
`stdcall` tables with 4-byte pointers. The [setup](../src/worker/winapi/d3d1x/d3d-guest32.ts)
connects them with the canvas, the window sizes and the frame pacer. A Present waits there
for its turn, while the other threads of the program continue.

A program finds the DLLs only if its bundle has `"direct3d10": true` under `emulator`
(`--direct3d10` in [make-wgb](bundles.md#creating-a-bundle-make-wgb)) and reports a Windows that
came with them: 6.0 for `d3d10.dll`, `d3d10_1.dll` and `dxgi.dll`, 6.1 for `d3d11.dll`. Without
that there is no file, no module and no export, as on Windows XP. The renderer does not cover all of
Direct3D 10-11 yet, and many games prefer it to a Direct3D 9 renderer that works.

## DXGI

[DXGI](../src/worker/winapi/d3d1x/dxgi.ts) has one adapter with one monitor. The adapter is the
card that Direct3D 8 and 9 describe, and the monitor has the display modes of the bundle. A
device on this adapter, one that the program enumerated or one that Direct3D chose, leads back
to the same objects through `IDXGIDevice`.

A swap chain can go to full screen. With `DXGI_SWAP_CHAIN_FLAG_ALLOW_MODE_SWITCH` the
[screen](../src/worker/winapi/d3d1x/screen.ts) takes the closest display mode, otherwise the
frame is scaled to the current one. Leaving full screen or releasing the chain restores the mode
and the client area of the window. The back buffer changes its size only in `ResizeBuffers`.

One device can have one swap chain. `GetBuffer` gives buffer 0 only. Multisampling, back buffers
for GDI, Alt+Enter, gamma control, output ownership and frame statistics are missing. The window
gets `WM_SIZE` through its queue, and `WM_DISPLAYCHANGE` is not sent.

## Graphics coverage

The implemented path covers one vertex stream, triangle lists, Draw and DrawIndexed,
constant buffers, VS and PS bytecode, sampled 2D textures and samplers, a depth view
and one single-sample back buffer. The indexed fixture exercises a
two-byte R16 index offset, start index 1, base vertex −1, a vertex constant and a
4 × 4 checkerboard texture. The two quads overlap by 256 pixels. Depth testing
keeps the nearer quad over the second quad in a single indexed draw.
The 64 × 64 pixel oracle expects 2,304 background, 896 cyan and 896 orange pixels
at individually checked coordinates.

The presenter holds the most recent frame for host capture and repaint. A
guest flush can submit work in the middle of the next frame. On the first
color pass after Present, the renderer switches to a second texture. A clear
initializes it directly. A load copies the previous contents before drawing.
Subsequent frames reuse these two textures until resize or disposal.

The [ResizeBuffers contract](https://learn.microsoft.com/en-us/windows/win32/api/dxgi/nf-dxgi-idxgiswapchain-resizebuffers)
advises callers to release all references and unbind views first. On the tested
Windows D3D11 runtime, an explicit texture or RTV reference caused
`DXGI_ERROR_INVALID_CALL`. With only the immediate context holding the RTV, resize
succeeded and `OMGetRenderTargets` returned a null view before explicit unbinding.
The test checks this observed behavior separately. The D3D10 and 10.1 cases keep
an explicit reference while bound. Failed resizes preserve the old descriptor and
bindings. The new target is reacquired, drawn and compared to Windows.

Device loss terminates the affected process. WebGPU validation scopes close before
yielding the worker, and readback and clean exit wait for pending results. A delayed
failure cannot retroactively change an HRESULT. Recreating guest objects on a
replacement GPU device, full feature-level coverage and arbitrary games remain open.

## Windows and Chrome comparison

The recorded reference run below used compiler `821e6deb`. Its counts and hashes
belong to that run.

Windows SDK 10.0.26100, LLVM x64, FXC, Rust 1.99.0, Bun 1.5.0, Node 22.14 and
Chrome WebGPU. The scripted workload in the [fixture instructions](../tools/wwt64-fixtures/README.md)
goes through pickup, collision, game over, one frozen frame and reset. The state and
draw checks run before the pixel comparison. Reference records contain keys, eight
guest state words and 16,384 RGBA bytes. Both the normal 65-call script and the
206-call script matched the Windows reference exactly. The figures below are for
the longer script. The isolated 3-vertex triangle adds one more frame per API.
Chrome matched all 621 frames in both Wasm address modes. The Node high-address
run also matched all 206 D3D11 states and submitted vertex counts at RIP `0x100401000`.

The first milestone's gate reported 13,811 passes, 15 skips and zero failures across
four shards. The separate 37-file WWT run passed all 529 tests. The browser smoke
test switched 11 → 10 → 10.1 → 11, checked a pixel on the ship, moved it, paused
and restarted. This evidence covers correctness for the stated workload only.

| API | Draws submitted | Presents | Vertices | COM objects released | Live at end | RGBA bytes differing |
|---|---:|---:|---:|---:|---:|---:|
| 10 | 206 | 206 | 136164 | 1648 | 0 | 0 |
| 10.1 | 206 | 206 | 136164 | 1648 | 0 | 0 |
| 11 | 206 | 206 | 136164 | 1854 | 0 | 0 |

All three APIs produced the same native triangle, game and indexed trace hashes.
The resize trace also includes HRESULTs, which vary by API. The WebGPU check compares
individual channels directly. Hashes are given for reproducing the exact inputs.

| File or trace | SHA-256 |
|---|---|
| `wwt_abi11.wasm` | `1bbc0a49bbee85670bcd611b7698e6295c2e4d91633fd0cebb479707a8b353eb` |
| `wwt-dxbc.wasm` | `b0c57557bc7fea9a1b02a889f3b649b3895a97e474da54e7987d162957bf620a` |
| Triangle | `4c4cc32a756d6c13fa5977bfc196336854f5213bdd7a938dadec75f379cf3e23` |
| Game, 65 frames | `3359d59e34bd0db5ae03d304adc1aa086088e6685b31f4a17fd2bb81be41ab63` |
| Game, 206 frames | `a18a9792d0e286035583c8cac9f5d408560c21d1f976d2b1f6b0ab31cc5c4b22` |
| Indexed | `279de5cc3fcf4f9ca94e2b8dc0f13959203f43eea836ad9fbe396ab859c932ff` |
| Resize, D3D10 and 10.1 | `318e54ba79b78072a47d92afddfec37adc7923fd382f3e13bc00aa9c8c1d6ef0` |
| Resize, D3D11 | `dd45c194fd55592903f200e8c3cdaf5e790edb86a6b5e28dfa50ad6a98e7ec85` |

### Worker integration checks

The [reproduction commands](../tools/wwt64-fixtures/README.md) use a private Chrome
profile. Across 1,460 frames compared in the browser, no RGBA channel differed from
the native result. The repeated high-address run is listed separately. No frame
from the interactive WGB run contributes to these counts.

| WWT execution | Triangle | Game | Indexed | Resize | Total |
|---|---:|---:|---:|---:|---:|
| Memory32, all three APIs | 3 | 618 | 3 | 3 | 627 |
| Memory64, all three APIs | 3 | 618 | 3 | 3 | 627 |
| Memory64 above 4 GiB, D3D11 | 0 | 206 | 0 | 0 | 206 |

The resize probe observed one successful resize, three refusals and 17 released
objects for each D3D10 interface. D3D11 reported two successes, two refusals and
19 releases. The real-device loss probe drew one indexed frame, destroyed its
private WebGPU device and observed one failure notification, HRESULT
`0x887a0005` and an unchanged present count of one.

All nine standalone WGBs booted via `openWgb` with one initial page load.
Each stopped on Escape with exit code zero, no outstanding COM objects and equal
draw, submission and presentation counts. The regular harness screen mirror and
Chrome canvas capture agreed in the D3D11 game check. A separate switch test
ran AMD64 D3D11 → i386 PE32 → AMD64 D3D10 in one page, followed by the
window-callback and DLL lifetime test. The focused suite passed 83 tests, and
the 39-file WWT run passed 555. The suites overlap. The full `bun run gate`
completed with 13,847 passes, 15 skips and no failures in four shards.
The paused indexed scene survived a host canvas resize to 320 × 256 and back
on each API. Its restored composite matched the original byte for byte without
an extra guest draw or presentation.

## Independent compatibility target

Use [ClassiCube 1.4.0](https://github.com/ClassiCube/ClassiCube/tree/38206c309f759fb7cec126e0857682d56eabbb08) built for Windows x64
with [the D3D11 override](https://github.com/ClassiCube/ClassiCube/blob/master/doc/overriding-defaults.md)
`CC_GFX_BACKEND=CC_GFX_BACKEND_D3D11`. Its [renderer](https://github.com/ClassiCube/ClassiCube/blob/master/src/Graphics_D3D11.c)
uses dynamic D3D11 loading, the IDXGIDevice → adapter → factory path, BGRA swap chains,
textures, depth and DrawIndexed. A 10.x feature level on that device still exercises D3D11.
Retain the native D3D10 and 10.1 fixtures for their own API contracts.

The [upstream build](https://github.com/ClassiCube/ClassiCube/blob/38206c309f759fb7cec126e0857682d56eabbb08/.github/workflows/build_windows.yml#L104-L150)
uses the MinGW entry `main_real`. For a clean source directory, run this in an
MSYS2 MinGW64 shell with GNU make. `WINDRES=` omits the optional icon. The
source tree and the directory used to stage playable files must stay separate.

```sh
make -f misc/makefiles/windows.mk -j4 OS=posix RELEASE=1 TARGET=cc-w64-d3d11 \
    CC=x86_64-w64-mingw32-gcc WINDRES= \
    EXTRA_CFLAGS="-fno-stack-protector -DCC_NOMAIN -fno-ident -Wno-error -DCC_GFX_BACKEND=CC_GFX_BACKEND_D3D11" \
    EXTRA_LDFLAGS="-nostartfiles -Wl,-emain_real"
```

In BottleShip run `bun tools/wwt64-fixtures/imports.ts <path-to-cc-w64-d3d11.exe>`
to compare the normal import table against the Win64 HLE registration. This
does not execute third-party code. The dynamically loaded D3D11 exports are
outside that count.

### Import baseline

Built `cc-w64-d3d11.exe` from the pinned commit. LLVM identified AMD64, GUI
subsystem, preferred image base `0x140000000` and entry `0x1400645f0`.
SHA-256 of this build was `5e00b9a314a79351a302cc2b4fb80117fca319596d51d61f1fb0c13731c63b1a`.
Both LLVM and the BottleShip mapper found 140 normal imports. The HLE resolved
26 and lacked 114 at the initial baseline. The shared [runtime](../src/worker/wwt/win64/runtime.ts)
now resolves all 140. The table records the original gaps. For dynamic requests
and gameplay checks see [ClassiCube on Win64](wwt64-classicube.md).

| DLL | Missing | Imports |
|---|---:|---|
| `KERNEL32.dll` | 57 | `CloseHandle`, `CreateDirectoryA`, `CreateDirectoryW`, `CreateEventA`, `CreateFileA`, `CreateFileW`, `CreateProcessA`, `CreateProcessW`, `CreateThread`, `DeleteCriticalSection`, `DeleteFileW`, `EnterCriticalSection`, `FindClose`, `FindFirstFileA`, `FindFirstFileW`, `FindNextFileA`, `FindNextFileW`, `FormatMessageW`, `GetCommandLineA`, `GetCurrentDirectoryA`, `GetFileAttributesA`, `GetFileAttributesW`, `GetFileSize`, `GetFileTime`, `GetLocalTime`, `GetProcessHeap`, `GetStdHandle`, `GetSystemDirectoryA`, `GetSystemTime`, `GetVersionExA`, `GetWindowsDirectoryW`, `GlobalAlloc`, `GlobalLock`, `GlobalSize`, `GlobalUnlock`, `HeapAlloc`, `HeapDestroy`, `HeapFree`, `HeapReAlloc`, `InitializeCriticalSection`, `LeaveCriticalSection`, `LocalFree`, `MoveFileExW`, `OutputDebugStringA`, `QueryPerformanceCounter`, `QueryPerformanceFrequency`, `ReadFile`, `ReadProcessMemory`, `ResumeThread`, `SetCurrentDirectoryW`, `SetEvent`, `SetFilePointer`, `SetFileTime`, `SetUnhandledExceptionFilter`, `SystemTimeToFileTime`, `WaitForSingleObject`, `WriteFile` |
| `USER32.dll` | 29 | `AdjustWindowRect`, `BringWindowToTop`, `ClientToScreen`, `ClipCursor`, `CloseClipboard`, `EmptyClipboard`, `GetClipboardData`, `GetCursorPos`, `GetDC`, `GetForegroundWindow`, `GetSystemMetrics`, `GetWindowLongA`, `GetWindowPlacement`, `GetWindowRect`, `LoadCursorA`, `LoadImageA`, `MessageBoxA`, `OpenClipboard`, `RegisterClassA`, `ReleaseDC`, `SetClipboardData`, `SetCursorPos`, `SetForegroundWindow`, `SetWindowLongA`, `SetWindowPos`, `SetWindowTextA`, `SetWindowTextW`, `ShowCursor`, `ValidateRect` |
| `WINMM.dll` | 8 | `waveOutClose`, `waveOutGetErrorTextA`, `waveOutGetNumDevs`, `waveOutOpen`, `waveOutPrepareHeader`, `waveOutReset`, `waveOutUnprepareHeader`, `waveOutWrite` |
| `GDI32.dll` | 7 | `BitBlt`, `CreateCompatibleDC`, `CreateDIBSection`, `DeleteObject`, `GetDeviceCaps`, `SelectObject`, `SetDIBitsToDevice` |
| `msvcrt.dll` | 6 | `_setjmp`, `longjmp`, `memcpy`, `memmove`, `memset`, `strlen` |
| `comdlg32.dll` | 5 | `CommDlgExtendedError`, `GetOpenFileNameA`, `GetOpenFileNameW`, `GetSaveFileNameA`, `GetSaveFileNameW` |
| `SHELL32.dll` | 2 | `ShellExecuteA`, `ShellExecuteW` |

For offline replay, pass the path of a small custom 32³ [ClassicWorld map](https://github.com/ClassiCube/ClassiCube/blob/master/src/Formats.c)
as the only argument. Its Spawn data fixes position, yaw and pitch. This uses the
[single-player map path](https://github.com/ClassiCube/ClassiCube/blob/master/src/Server.c)
before procedural generation. Record the client revision, map and texture hashes,
640 × 480 viewport, input sequence and present serial. Keep third-party content outside
all checkouts and use an explicit sidecar root. Stage an authorized texture pack
under `texpacks/` before attempting offline play.

## Acceptance path

1. Load an AMD64 PE32+ from its bytes, apply DIR64 fixups, link imports, publish only verified code
   and execute through WWT. Verify real pointer-sized arguments, integer and XMM arguments,
   home space, stack arguments, GS and the actual address popped on return. Exercise memory64
   and the low-address memory32 variant. Reject fixed images that cannot fit.
2. Compare a native Windows draw to the same PE running on WWT. Cover DXGI, the D3D10 and
   D3D10.1 unified device, and the D3D11 device and immediate context. Exercise vertex data,
   input layouts, real SM4/4.1/5 DXBC, render-target creation, clear, draw, readback and Present.
   A successful HRESULT without the required outputs or pixels fails the test.
3. Drive a small C++ game through the three APIs. Give native and translated runs the same
   input sequence and compare simulation state, draw counts, present serials and pixels.
   Use a freely available independent game for compatibility checks after the controlled scene.
4. Bring the isolated path into the normal worker and WGB loader. Cover module lifetime, TLS,
   fault and unwind state, host callbacks, resource lifetime, resize, device loss, and scheduling.
   Run the ordered BottleShip gate and the existing i386 WWT checks. Record exact workloads
   and frame windows before making any performance claim.

Architecture references include the [PE format](https://learn.microsoft.com/en-us/windows/win32/debug/pe-format),
[Win64 ABI](https://learn.microsoft.com/en-us/cpp/build/x64-calling-convention?view=msvc-170)
and the device creation contracts for
[D3D10](https://learn.microsoft.com/en-us/windows/win32/api/d3d10/nf-d3d10-d3d10createdeviceandswapchain),
[D3D10.1](https://learn.microsoft.com/en-us/windows/win32/api/d3d10_1/nf-d3d10_1-d3d10createdeviceandswapchain1)
and [D3D11](https://learn.microsoft.com/en-us/windows/win32/api/d3d11/nf-d3d11-d3d11createdeviceandswapchain).

## Upstream audit

Compared all 13 non-main [Glavin001/WebWindows branches](https://github.com/Glavin001/WebWindows/branches)
against [main at 5c845c1](https://github.com/Glavin001/WebWindows/commit/5c845c1b45659cfb5ed00a0da5d3870025c022f3).
That exact commit is an ancestor of our pinned submodule. Nine branches have no commits ahead
of main. Two others, `dll-translation-cache` and `folder-depth-missing-files`, each show one commit
ahead with no file difference against the merge base. Two have distinct patches.

| Source | Assessment | Follow-up |
|---|---|---|
| [x86-64-support](https://github.com/Glavin001/WebWindows/commit/b2a6d10f784f55cf51c903105cecd25aaa7380cc) | 0 ahead, 153 behind. Its x64 compiler, kernel and reference runtime are present in the fork. | Use `wwt_kernel_code64`, `cpu64` and `wwt.funcs64`. Test high RIP separately from 64-bit register data. |
| [fear-d3dx9](https://github.com/Glavin001/WebWindows/compare/5de8e1ffe285aba429efd6bedd93280abbeccc9d...8c2d486780c4e2f3aa43701e662a59ac86714d96) | 7 ahead, 17 behind, 17 changed files. The useful parts are compiler bookkeeping for large blocks, handling a write to the next instruction and a small regression workload. No D3D10/11 renderer changes. | Compare the [code generator](https://github.com/Glavin001/WebWindows/blob/8c2d486780c4e2f3aa43701e662a59ac86714d96/crates/wwt/src/codegen.rs) with our newer SMC handling. Port the [same-block and branch test](https://github.com/Glavin001/WebWindows/blob/8c2d486780c4e2f3aa43701e662a59ac86714d96/tests/wine/win32/smc.c) to x64 RIP-relative addressing. A write must prevent stale code from running even before the next call. |
| [frame-slots, PR 18](https://github.com/Glavin001/WebWindows/pull/18) | 2 ahead, 0 behind. The pass explicitly declines x64 and memory64, and showed no consistent gain. | Keep the guest stack in memory. If revisited, first cover address escape, home space, exception unwinding and resumption after a thread switch. |

The main opportunity is completing the [x64 work](https://github.com/Glavin001/WebWindows/blob/5c845c1b45659cfb5ed00a0da5d3870025c022f3/docs/milestone-9.md)
at the host boundary. Upstream calls out exception handling, thread creation and atomic
`cmpxchg16b`. Check the actual pinned code before treating the historical status document as a bug list.
The [D3D workstream](https://github.com/Glavin001/WebWindows/blob/5c845c1b45659cfb5ed00a0da5d3870025c022f3/docs/d3d-webgpu.md)
already provides DXBC translation, the D3D11 command model and reference scenes. Reuse
`d3dgpu-dxbc` for WGSL and [the scene definitions](https://github.com/Glavin001/WebWindows/tree/5c845c1b45659cfb5ed00a0da5d3870025c022f3/crates/d3dgpu-scenes)
as independent oracles. The Win64 COM boundary and DXGI presentation live in BottleShip,
so its worker retains control over the canvas, diagnostics and game switching.
