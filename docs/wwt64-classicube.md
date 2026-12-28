# ClassiCube on BottleShip Win64

## Reproduce the offline workload

Build [ClassiCube 1.4.0](https://github.com/ClassiCube/ClassiCube/tree/38206c309f759fb7cec126e0857682d56eabbb08)
using the [AMD64 D3D11 command](wwt64-d3d1x.md#independent-compatibility-target).
The test uses the release's own effects and textures. Music is disabled.
The executable, packs and WGB stay outside the source and BottleShip checkouts.
Run these commands from the BottleShip worktree with PowerShell 7.4 or later
so redirection preserves the exact bytes from Git.

```powershell
$src = "G:/sources/ClassiCube-1.4.0-astra64"
$revision = "38206c309f759fb7cec126e0857682d56eabbb08"
$root = "G:/playable/astra64/cc14"
New-Item -ItemType Directory -Path "$root/audio","$root/texpacks"
Copy-Item -LiteralPath "$src/cc-w64-d3d11.exe" -Destination $root
git -C $src cat-file blob "${revision}:misc/cc_audio.zip" > "$root/audio/default.zip"
git -C $src cat-file blob "${revision}:misc/cc_textures.zip" > "$root/texpacks/default.zip"
bun tools/wwt64-fixtures/classicube-world.ts $root
bun tools/wwt64-fixtures/imports.ts "$root/cc-w64-d3d11.exe"
bun tools/make-wgb.ts $root "$root.wgb" --name "ClassiCube 1.4" --game-id app:astra64-classicube --exe cc-w64-d3d11.exe --os winxp --width 640 --height 480 --bpp 32 --args 'maps\astra.cw'
```

The generator refuses to overwrite an existing map or options file. It writes a
32³ [ClassicWorld](https://github.com/ClassiCube/ClassiCube/blob/38206c309f759fb7cec126e0857682d56eabbb08/src/Formats.c)
with fixed spawn, an asymmetric skyline, glass, water, foliage and a row of wooden
blocks within picking distance. The relative path includes a directory so the
client takes its single-player file path on startup.

| Input | SHA-256 |
| --- | --- |
| cc-w64-d3d11.exe | `5e00b9a314a79351a302cc2b4fb80117fca319596d51d61f1fb0c13731c63b1a` |
| maps/astra.cw | `698f2d9a2af1a96fdc8a92edca2c727c738f8f3ccc6c5dea87356153d8fde2ee` |
| texpacks/default.zip | `55eac12a9727d209b42694d07dfdca8d50349779ab77ffc11a31d2cb66b45635` |
| audio/default.zip | `13562a712d1cb1de3f36dd93a03245a377f201e7934d19c17de09202b410e04b` |
| options.txt | `60134586925b859269f4133666213c4e2656ebfdf84aedf5d294f415331fd839` |

## Worker diagnostics

Use a dedicated browser profile and explicit sidecar roots. Hold the machine
lock for builds, tests and games as described in the WWT testing plan.

```powershell
$env:BS_TAB = "astra64"
$env:BS_DEV_PORT = "5267"
$env:BS_CDP_PORT = "9576"
$env:BS_SIDECAR_PORT = "3267"
$env:BS_CHROME_PROFILE = "$PWD/logs/astra64-profile"
$env:BS_WGB_ROOTS = "G:/WGB;G:/playable"
$env:BS_CHROME_FLAGS = "--headless=new"
bun tools/harness.ts up
bun tools/harness.ts reload
bun tools/wwt64-fixtures/classicube.harness.ts --input --place --save --stability
```

The [worker](../src/worker/wwt/win64/process.ts) and
[import audit](../tools/wwt64-fixtures/imports.ts) install the same handlers.
The audit resolves 140 of 140 entries in the PE import directory.
Use `bun tools/harness.ts report` for a fault or unexpected frame.
The `win64` section includes the recent thunk sequence, missing DLLs and
procedures, successful dynamic lookups, thread states, output from the application,
dialog text, live handles, heap counts, audio consumption and GPU submission counts.
The fast kernel uses a flat address space. Run only trusted builds.

## Verified run

The test used Chrome WebGPU, Memory64 and the pinned WWT ABI 11 binary. The
loader relocated the executable from 0x140000000 to 0x20000. The same guest
bytes went through WWT on both boots. At a terminal unsupported-instruction
trap WWT publishes dirty registers. The [SSE3 decoder](../src/worker/wwt/win64/sse3.ts)
uses that state for MOVDDUP, MOVSLDUP, MOVSHDUP and ADDSUBPS and resumes at
the next RIP. The decoder never modifies the guest's code pages.

Both launches resolved every requested symbol. GetProcAddress returned 40
distinct exports from ImageHlp (8), Kernel32 (4), Winsock (16), User32 (3),
D3D11 (1) and Crypt32 (8). There were no missing DLLs, missing procedures,
error dialogs or invalid graphics calls.

| Observation | Evidence |
| --- | --- |
| Initial view | 640 × 480. The center plank was selected. The HUD, hotbar, brick wall, glass, trees, water and colored steps were visible. |
| Controls | Relative mouse input moved the aim off a seam. Right click placed stone. Two left clicks removed the stone and the center plank. W moved forward. Escape opened the menu. |
| Audio | Four guest waveOut writes, four buffers completed, 25,262 PCM bytes written and consumed. The output ledger heard four starts across two sources, with 424 ms of non-silent output and no reported failures. |
| Save | Entered a new map name in the guest UI. The saved gzip NBT BlockArray contained air in place of wood at (16, 8, 17). Terrain updates outside this point are part of the simulation. |
| Restart | Launched the same WGB in a fresh worker with the saved path as its only argument. The saved bytes remained identical. The player resumed closer to the gap. In a 25 × 25 pixel area clear of the crosshair, the wooden plank gave way to green grass. |
| Stability | The interval from present 79 to 990 covered 911 additional presents after the camera moved. Both endpoints had 132 live COM objects, four kernel handles and 1,059,936 bytes of heap use. |
| Readback | F12 in the game exercised CopyResource, staging Map and Unmap, the guest PNG encoder and the VFS. The resulting 640 × 480 PNG decoded and showed the world from the new camera position. |
| Exit | The in-game Quit button led to exit code 0 and zero open kernel handles. At present 1,010 the COM, encoded and submitted draw counts were each 24,375, with 2,970,126 indices and 1,054 matched Map and Unmap calls. |

The [harness](../tools/wwt64-fixtures/classicube.harness.ts) stores run.json,
the composited screen, game layers and the guest PNG under
`logs/<BS_TAB>/classicube/`. The example saved file was
`maps/verify442460607.cw` with SHA-256
`f90084135d83cda7e759f09073fa52cd791196c3fb28c420e7981680542b1822`.
The filename and hash vary with each recording. Make comparisons at named
events. The short runs establish functionality only.

## Regression checks

With the same browser settings, run these commands in order.

```powershell
bun tools/wwt64-fixtures/wgb.harness.ts
bun tools/wwt64-fixtures/wgb.harness.ts switch callbacks
bun run gate
```

Regression coverage includes nine WGBs across Direct3D 10, 10.1 and
11, a switch from AMD64 to i386 and back, and the window callback probe.
All exited successfully. The indexed and triangle fixtures compare against
their Windows pixel references. The ClassiCube frames were inspected visually
and through scene and save checks. They have no byte-exact Windows reference.

The four test shards passed 13,895 tests with 15 skips and zero failures.
The [desktop tests](../tools/tests/wwt64-desktop.test.ts) cover WM_SETCURSOR
forwarding and a parent result with only bit 32 set. The
[WebGPU tests](../tools/tests/d3d1x-webgpu.test.ts) check that a partial
submission after Clear leaves the last presented image available to host
capture and repaint. Guest CopyResource reads the current back buffer.

## Worker scheduling regression

Use one harness tab and a fresh copy of the original 640 × 480 test world.
The second bundle needs its own container ID and the same files with
`fpslimit=LimitNone` in options.txt. Keep both outside the checkout.

```powershell
$uncapped = "G:/playable/astra64/cc14-unlimited"
Copy-Item -LiteralPath $root -Destination $uncapped -Recurse
$options = Get-Content -LiteralPath "$uncapped/options.txt" -Raw
$options.Replace("fpslimit=LimitVSync", "fpslimit=LimitNone") | Set-Content -LiteralPath "$uncapped/options.txt" -Encoding utf8NoBOM -NoNewline
bun tools/make-wgb.ts $uncapped "$uncapped.wgb" --name "ClassiCube 1.4 unlimited" --game-id app:astra64-classicube-unlimited --exe cc-w64-d3d11.exe --os winxp --width 640 --height 480 --bpp 32 --args 'maps\astra.cw'
bun tools/wwt64-fixtures/classicube-queue.harness.ts vsync "$root.wgb"
bun tools/wwt64-fixtures/classicube-queue.harness.ts open "$uncapped.wgb"
```

The [comparison](../tools/wwt64-fixtures/classicube-queue.harness.ts) resets
worker flags before every fresh load. It runs the timer control, two host-task
runs and the timer control again. The control sets `__win64TimerYield`.
Each run samples the worker's own presentation timestamps after 240 warmup
frames and checks GPU and COM counts against the fixed scene's 25 draws and
3,066 indices per frame. Results include the raw intervals and boundary
snapshots under the session's `queue` directory. This measures the game's
Present rate. It cannot determine display scanout or GPU execution time.

## Limits

* The test targets local play. Winsock uses the process network namespace.
  Loopback is covered. The optional remote skin request fails offline. Certificate
  stores have no trusted roots and return an untrusted or incomplete chain.
  Local protected data uses a container-scoped Web Crypto key. Windows DPAPI
  blob interchange is outside this implementation.
* One live swap chain is supported per sink. A competing chain fails
  explicitly. At exit the game left five COM objects visible to the tracker
  (258 created, 253 released). Its [factory acquisition](https://github.com/ClassiCube/ClassiCube/blob/38206c309f759fb7cec126e0857682d56eabbb08/src/Graphics_D3D11.c#L159-L196)
  obtains device, adapter and factory references without releasing them.
  The process keeps the final screen available until disposal.
* File timestamps are process-local. Common file dialogs browse the virtual
  filesystem. Clipboard data is process-local. The game test used its built-in
  save menu. The dialog bridge has separate tests.
