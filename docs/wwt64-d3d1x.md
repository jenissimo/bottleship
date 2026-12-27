# Win64, WWT and Direct3D 10, 10.1 and 11

The project lives in the BottleShip worktree `codex/astra-wwt64-dx11`, starting at
`cc5bf758e`. Keep the default i386 machine and its saved-state format usable independently.
Use the pinned WebWindows compiler `821e6deb` and its shared memory ABI 11.

## First executable milestone

The [Win64 machine](../src/worker/wwt/win64/machine.ts) hosts an isolated, single-threaded
PE32+ process. `memory64` selects the Wasm address width. Both modes execute x86-64 code,
with QWORD GPRs, Win64 stack arguments, XMM slots and GS pointing at a private TEB.
The Memory64 check rebases an executable to `0x100400000` and places its host thunks,
lookup tables and CPU above 4 GiB. A 64-bit calculation alone cannot pass that check.

The [Direct3D handlers](../src/worker/wwt/win64/d3d.ts) implement COM dispatch against
the appropriate native vtables, including separate D3D11 device and immediate context.
The [renderer](../src/worker/backends/d3d1x/webgpu.ts) links the two shader stages
through [the DXBC translator](../tools/build-wwt-dxbc/README.md). It renders into a
single offscreen texture and reads it back at the frame boundary. The [fixtures](../tools/wwt64-fixtures/README.md)
run the same triangle and C++ arcade game through each API. The native build adds a
staging texture and captures just before Present. Only a successful call emits a record.

This experiment is intended for trusted, freestanding fixtures. The flat fast kernel
checks guest bounds. HLE accessors additionally check region permissions, which the
kernel cannot enforce as Windows page tables. The fixtures have a callable entry point
and receive a window handle from the harness. The initial thread has an image TLS
template and process-attach callbacks. There is no general Win32 message pump,
per-DLL TLS lifecycle, SEH unwinding, loader for dependent DLLs, process scheduler or WGB
launch in this path yet. Writable executable sections are declined. The graphics slice
currently uses one vertex stream, non-indexed Draw, VS and PS without sampled resources,
one windowed single-sample discard buffer and no depth attachment.

## Windows and Chrome comparison

Windows SDK 10.0.26100, LLVM x64, FXC, Rust 1.99.0, Bun 1.5.0, Node 22.14 and
Chrome WebGPU. The scripted workload in the [fixture instructions](../tools/wwt64-fixtures/README.md)
goes through pickup, collision, game over, one frozen frame and reset. The state and
draw checks run before the pixel comparison. Reference records contain keys, eight
guest state words and 16,384 RGBA bytes. Both the normal 65-call script and the
206-call script matched the Windows reference exactly. The figures below are for
the longer script. The isolated 3-vertex triangle adds one more frame per API.
Chrome matched all 621 frames in both Wasm address modes. The Node high-address
run also matched all 206 D3D11 states and submitted vertex counts at RIP `0x100401000`.

The repository gate reported 13,811 passes, 15 skips and zero failures across
four shards. The separate 37-file WWT run passed all 529 tests. The browser smoke
test switched 11 → 10 → 10.1 → 11, checked a pixel on the ship, moved it, paused
and restarted. This evidence covers correctness for the stated workload only.

| API | Draws submitted | Presents | Vertices | COM objects released | Live at end | RGBA bytes differing |
|---|---:|---:|---:|---:|---:|---:|
| 10 | 206 | 206 | 136164 | 1648 | 0 | 0 |
| 10.1 | 206 | 206 | 136164 | 1648 | 0 | 0 |
| 11 | 206 | 206 | 136164 | 1854 | 0 | 0 |

All three APIs produced the same native trace hashes. The WebGPU check compares
individual channels directly. Hashes are given for reproducing the exact inputs.

| File or trace | SHA-256 |
|---|---|
| `wwt_abi11.wasm` | `1bbc0a49bbee85670bcd611b7698e6295c2e4d91633fd0cebb479707a8b353eb` |
| `wwt-dxbc.wasm` | `b0c57557bc7fea9a1b02a889f3b649b3895a97e474da54e7987d162957bf620a` |
| Triangle | `4c4cc32a756d6c13fa5977bfc196336854f5213bdd7a938dadec75f379cf3e23` |
| Game, 65 frames | `3359d59e34bd0db5ae03d304adc1aa086088e6685b31f4a17fd2bb81be41ab63` |
| Game, 206 frames | `a18a9792d0e286035583c8cac9f5d408560c21d1f976d2b1f6b0ab31cc5c4b22` |

## Independent compatibility target

Use [ClassiCube](https://github.com/ClassiCube/ClassiCube#compiling) built for Windows x64
with [the D3D11 override](https://github.com/ClassiCube/ClassiCube/blob/master/doc/overriding-defaults.md)
`CC_GFX_BACKEND=CC_GFX_BACKEND_D3D11`. Its [renderer](https://github.com/ClassiCube/ClassiCube/blob/master/src/Graphics_D3D11.c)
uses dynamic D3D11 loading, the IDXGIDevice → adapter → factory path, BGRA swap chains,
textures, depth and DrawIndexed. A 10.x feature level on that device still exercises D3D11.
Retain the native D3D10 and 10.1 fixtures for their own API contracts.

For offline replay, pass the absolute path of a small custom 32³ [ClassicWorld map](https://github.com/ClassiCube/ClassiCube/blob/master/src/Formats.c)
as the only argument. Its Spawn data fixes position, yaw and pitch. This uses the
[single-player map path](https://github.com/ClassiCube/ClassiCube/blob/master/src/Server.c)
before procedural generation. Record the client revision, map and texture hashes,
640 × 480 viewport, input sequence and present serial. Keep third-party content outside
all checkouts and use an explicit sidecar root. The source audit establishes the
requirements for a future test. ClassiCube has not been run on this machine.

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
as independent oracles. BottleShip still needs the Win64 COM boundary, DXGI presentation
and integration with its own WebGPU worker.
