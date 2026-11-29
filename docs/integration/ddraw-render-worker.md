# DirectDraw and D3D7 render-worker profile

The emulator worker owns COM identity, the guest memory behind surfaces, and the
readback decisions. The shared render worker owns GPU textures, attachments and
the DDraw WebGPU executor. D3D8 already uses that executor through its own
split adapter. The DDraw module has separate surface and flip-chain ownership,
so adopting D3D8's device stream alone would leave some writes invisible.

## Stream boundaries

| Front operations | Render-worker input and ordering |
| --- | --- |
| Create, restore, release and alias a surface | A session-scoped backing-store ID, generation, format, extent, and attachment role. Aliases share the backing ID; a recycled COM pointer receives a new identity. |
| Unlock, D3D7 Load, and writes through GDI | Publish the affected guest bytes and pitch with the write while they are available in the emulator worker. The front records CPU authority for the backing store the guest wrote. |
| Draw, execute buffer, clear | Record the validated command, its state, the destination backing ID and any guest vertex or index ranges before returning to the guest. Batch the encoder work until a real ordering boundary. |
| GPU Blt, depth/color fill, and Flip | Carry source and destination backing IDs. Flip rotates attachment identities and ledger state together. A CPU/software-composited primary stays in the emulator worker. |
| Lock, GetDC, and a CPU blit that reads GPU-authored bytes | Use the front ledger to decide whether bytes are current. A readback fence names the backing ID, generation, rectangle, format and ledger checkpoint. Land the copy before exposing guest bytes. |
| Present | Use the shared render-worker frame sink and keep the emulator-side compositor responsible for the video plane and GDI overlays. |

The producer boundaries are the D3D draw handlers and
`surface-blt-flip.ts`. Use `surface-sync.ts` for publication and readback.
`flip-chain.ts` already rotates the ledger with the backing store. Preserve
that rule when the backing image is a worker-owned texture. The current
`DDrawWebGPUExecutor.flush` also drains deferred clears, retained geometry and
upload buffers. Those operations must stay ordered with any other work that
targets the same attachment.

Keep a given backing store in one execution domain until its outstanding work
has completed and any GPU-authored pixels have been transferred. Select the
software-composited path before allocation or perform that synchronization
before changing domains. Release and device loss invalidate stale messages by
generation.

## Validation before enabling the profile

Surface readback decisions follow the ledger. Use
`setWorkerFlag("__ddrawLedgerAuthority", false)` to compare with the legacy
version-based check.

Run `tools/harness/diagnostics/ddraw-library-census.harness.ts` with the local
bundle directory as `WGB_ROOT`. The runner requires at least one real DDraw
ledger decision per requested title and reports disagreements and readback
round trips. Coverage starts with the first DirectDraw ledger decision. Use
full local editions or a route into gameplay to get past an installer or
intro screen.

Set `DDRAW_CENSUS_FRAMES` and pass a 3D title to the census runner for a
fixed-present geometry sample. It reports the declared vertex span, the
contiguous vertex span referenced by WORD indices, and index bytes. This
compares two packet sizes before resource reuse, state records or textures
are included.

Set `DDRAW_CENSUS_COPY_GEOMETRY=1` to exercise the same executor with
owned vertex bytes and rebased indices. The runner checks that each draw
in the window took the packet path. For a deterministic scene, run
`tools/harness/diagnostics/ddraw-geometry-replay.harness.ts` with `WGB`
set to the local bundle. It compares fingerprints at matching presents
across two ordinary boots and one copy-geometry boot. This step checks
geometry replay while surface state and the GPU executor stay local.

Set `DDRAW_CENSUS_RENDER_WORKER=1` to send the same game draws and their
texture inputs to the shared render worker. Add
`DDRAW_CENSUS_COMPARE_PIXELS=1` to compare the last draw target with the
ordinary executor. The report includes consumed draw requests, unsupported
inputs and local GPU snapshots. Run
`tools/harness/diagnostics/ddraw-render-worker-probe.harness.ts` to check
allocation, indexed drawing, copying, color-key blits, selected-mip readback
and release on that worker. The front-end part of the probe also exercises
three fills, a keyed blit, a copy and a read during an open scene. It checks
the exact returned pixels after depth and stencil tests on a transferred
attachment.

`DDRAW_CENSUS_LIVE=1` delegates scene draws during the diagnostic window.
The delegate seeds retained colour before partial clears and tracks depth
and stencil coverage by viewport. When the local GPU already holds a
single-sample attachment, the worker can receive its exact depth or stencil
contents before the first dependent draw. EndScene imports the completed
colour before the guest
uses the local surface. The same RGBA buffer can satisfy a subsequent Lock
at that content version without a second GPU download. A successive scene
can retain the previous worker color for the same physical backing and
version. When a texture returns to the pool, the worker retires its backing
before a later allocation can reuse the local handle.

Set `DDRAW_CENSUS_WORKER_PRESENT=1` to require direct fullscreen scanout from
the worker (the `__ddrawWorkerScanout` flag; by default the front presents the
imported image itself). The emulator worker still composites the video plane and GDI.
Set the worker flag `__ddrawRenderWorker` to `true` before boot to use the shared
render worker; normal startup renders locally. EndScene still imports every
delegated target into the front before the guest continues, which costs more than
local rendering until that import is deferred to the accesses that need the
pixels. `ddrawRenderWorkerStats` reports delegated
draws, imported scenes, direct presents, backing retirements and errors.
GPU fills, blits and texture copies stay on the front; the session marks its
copy of the destination stale and reseeds it when a delegated draw next needs
it. A target the worker took for a scene stays there until EndScene; depth and
stencil must be able to follow before the first delegated draw commits it.
A mid-scene Lock, GetDC, Blt or Flip waits for
outstanding writes to the surface it accesses. A nonblocking Lock preserves
the DDERR_WASSTILLDRAWING result while those pixels are pending.

Compare in-process and render-worker runs at the same present boundaries.
Match pixels and draw work for Porsche and a D3D7 title, and exercise a
software-composited primary, a flip chain with aliases, a GPU-to-CPU blit,
a partial lock, surface restore and device loss. Measure round trips and
guest-worker cycles on the same scene after the rendering checks pass.
