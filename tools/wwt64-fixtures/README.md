# Win64 Direct3D draw fixtures

Run `./tools/wwt64-fixtures/build.ps1` in PowerShell on Windows with LLVM, the
MSVC headers and a Windows SDK containing FXC. The build prints SHA-256 hashes
and checks the imports. These are the three callable triangle variants.

| File under `out/` | Import | Vertex and pixel shader model |
|---|---|---|
| `d3d10.exe` | `D3D10CreateDeviceAndSwapChain` | 4.0 |
| `d3d10_1.exe` | `D3D10CreateDeviceAndSwapChain1` | 4.1 |
| `d3d11.exe` | `D3D11CreateDeviceAndSwapChain` | 5.0 |

## Triangle

The harness invokes the PE entry point as `HRESULT WINAPI entry(HWND)` with a
valid window handle in RCX, a return address and Win64 shadow space. A direct
launch from Explorer would omit the HWND. The function releases every acquired
interface and returns the first failing HRESULT or the result of Present.

Each invocation clears one 64 × 64 RGBA8 UNORM back buffer, draws one clockwise
triangle with three vertices, and presents once. Capture the back buffer ahead
of the discard. The triangle's screen coordinates are (32, 8), (56, 56) and
(8, 56) with red, green and blue at the respective corners. The clear at (0, 0)
should give [32, 64, 128, 255]. Interpolation at the center of pixel (32, 32)
gives approximately [125, 68, 62, 255]. Allow one UNORM step for rounding.

## Lumen Drift

Run `./tools/wwt64-fixtures/build.ps1 -Game` for the C++ game. The three PE
names gain a `game-` prefix. They share the triangle's shaders and imports.
Each call uploads a fresh immutable vertex buffer, issues one triangle-list
draw and presents once. The ship, falling objects and HUD all use this draw.

Call `HRESULT WINAPI entry(HWND window, UINT keys, UINT *out)` at a fixed
60 steps per second. Keep the PE loaded between calls so its globals persist.
The first call or a reset draws tick zero. A movement key held through reset
takes effect on the next step. Pass zero when there is no input.

| Bit | Suggested key | Effect |
|---|---|---|
| 0 | Left | Move one pixel left |
| 1 | Right | Move one pixel right |
| 2 | R | Reset the game, taking priority over movement |

Holding both directions cancels movement. Dodge red embers for one point
each and collect golden crystals for five. Each hit costs a heart and grants
60 ticks of protection. Waves speed up every 600 ticks until wave nine.
After the third hit the screen freezes until reset.

`out` may be null or point to eight writable little-endian DWORDs in guest
memory. The words hold tick, score, lives, ship x, game-over flag, wave,
vertex count and simulation checksum, in that order. The checksum covers
the simulation including the random generator and active objects. Compare
the actual draw, present and pixel data separately.

## Windows reference

Add `-Native` to build the Windows host and capture a trace for each API.
Supply `-Inputs` as one digit per call, encoding the key mask. This sequence
exercises collection, damage, game over, a frozen frame and a restart.

```powershell
$inputs = "4" + "1" * 16 + "0" * 16 + "2" * 16 + "0" * 156 + "4"
./tools/wwt64-fixtures/build.ps1 -Game -Native -Inputs $inputs
```

Each record in `out/<target>.trace` contains nine little-endian DWORDs
(key mask then the eight output words, zero for the triangle), followed by
64 × 64 tightly packed RGBA8 pixels in top-to-bottom row order. The host
captures before discard and writes only after a successful Present.

| Call index | Tick | Score | Hearts | Ship x | Vertices | Checksum |
|---|---|---|---|---|---|---|
| 0 | 0 | 0 | 3 | 32 | 696 | `5970f26c` |
| 16 | 16 | 0 | 3 | 16 | 696 | `3d49b89c` |
| 32 | 32 | 5 | 3 | 16 | 678 | `8127ac77` |
| 48 | 48 | 6 | 2 | 32 | 624 | `0f38c0fc` |
| 203 and 204 | 203 | 11 | 0 | 32 | 1236 | `aa538558` |
| 205 | 0 | 0 | 3 | 32 | 696 | `5970f26c` |

Every sampled frame is in wave one. Only calls 203 and 204 set the game-over
flag. In tick zero the ship's canopy at (32, 52) is RGB `9c68da`, the ember
at (32, 14) is `ffe697` and the crystal at (16, 27) is white. The canopy
moves to (16, 52) by tick 16. By tick 48 the third heart at (58, 3) has
changed from `ff574b` to `363565`. All of these pixels are opaque.

## Run on WWT

Run these from the repository root. The native builds require Windows, LLVM,
the Microsoft C++ tools and the Windows SDK. The checked-in WWT and DXBC
modules are enough to run the translated fixtures once they have been built.

```powershell
./tools/wwt64-fixtures/build.ps1 -Native
./tools/wwt64-fixtures/build.ps1 -Native -Game
bun tools/wwt64-fixtures/check.ts
bun build --target=node tools/wwt64-fixtures/check.ts --outfile=tools/wwt64-fixtures/out/check.mjs
node --experimental-wasm-memory64 tools/wwt64-fixtures/out/check.mjs --high
```

The Node flag is for Node 22.14. Omit it on newer engines with Memory64 enabled by default.
The high-address check reserves 4,128 MiB of guest memory plus 32 MiB of WWT tables.
It runs the D3D11 game with both its entry and host callbacks above 4 GiB.
The CLI checks DXBC linkage, Win64 calls, simulated state, object lifetime and the
draw transcript. The browser check below additionally compares all four channels
of every pixel with the native capture and rejects errors over one UNORM step.

```powershell
$env:BS_TAB = "astra64"
bun tools/harness.ts up
bun tools/harness.ts eval "import('/tools/wwt64-fixtures/browser.ts').then(m=>m.verifyAll(true))"
bun tools/harness.ts eval "import('/tools/wwt64-fixtures/browser.ts').then(m=>m.verifyHigh())"
bun tools/harness.ts run tools/wwt64-fixtures/play.harness.ts
```

For interactive play, run `bun run dev` and open
[Lumen Drift](http://localhost:5174/tools/wwt64-fixtures/play.html) in a WebGPU browser.
Rebuild only the three guest game PEs with `-Game` when native captures are unnecessary.
The game calls are driven by the page in a dedicated worker. Every frame includes a
readback for inspection. This test does not measure normal swap-chain performance.

## Indexed rendering and resizing

The indexed scene draws two textured quads with a depth overlap. Each trace has a
separate CPU oracle for the indices, buffer offsets, constant data, texels and sampler,
and a pixel oracle for the individual background, cyan and orange samples.
The resize variant first clears a 32 × 32 back buffer magenta, checks four
`ResizeBuffers` calls and their HRESULTs, then draws into a new 64 × 64 buffer.
Only one frame should reach Present. The [project notes](../../docs/wwt64-d3d1x.md)
cover the D3D11 runtime's treatment of the bound view.

```powershell
./tools/wwt64-fixtures/build.ps1 -Indexed -Native
./tools/wwt64-fixtures/build.ps1 -Resize -Native
bun tools/wwt64-fixtures/check.ts --indexed
bun tools/wwt64-fixtures/check.ts --resize
bun build --target=node tools/wwt64-fixtures/check.ts --outfile=tools/wwt64-fixtures/out/check.mjs
node --experimental-wasm-memory64 tools/wwt64-fixtures/out/check.mjs --high --indexed
node --experimental-wasm-memory64 tools/wwt64-fixtures/out/check.mjs --high --resize
bun tools/harness.ts eval "import('/tools/wwt64-fixtures/browser.ts').then(m=>m.verifyIndexed(true))"
bun tools/harness.ts eval "import('/tools/wwt64-fixtures/browser.ts').then(m=>m.verifyResize(true))"
bun tools/harness.ts eval "import('/tools/wwt64-fixtures/browser.ts').then(m=>m.verifyDeviceLoss())"
```

Use `false` for the same browser fixtures on memory32. The device-loss test owns
a private GPUDevice. It draws and checks the indexed scene before destroying that
device and checking the removal result, failure notification and present count.

## Standalone Windows processes

Build the callable Windows references above first. The standalone variants have a
normal process entry, create their own window, pump messages, sleep between frames
and exit on Escape. A and D or the arrow keys move the ship. R resets the game.
The standalone game reuses the device and swap chain across frames.

```powershell
./tools/wwt64-fixtures/build.ps1 -Standalone
./tools/wwt64-fixtures/build.ps1 -Standalone -Game
./tools/wwt64-fixtures/build.ps1 -Standalone -Indexed
./tools/wwt64-fixtures/build.ps1 -Callbacks -Native
./tools/wwt64-fixtures/build.ps1 -I386 -Native

$env:BS_TAB = "astra64"
$env:BS_CDP_PORT = "9576"
$env:BS_DEV_PORT = "5267"
$env:BS_SIDECAR_PORT = "3267"
$env:BS_CHROME_PROFILE = "$PWD\logs\astra64-profile"
$env:BS_CHROME_FLAGS = "--headless=new"
$env:BS_WGB_ROOTS = "G:/WGB;G:/playable"
$env:BS_WIN64_FIXTURES = "G:/playable/astra64"
./tools/wwt64-fixtures/pack.ps1 -Root $env:BS_WIN64_FIXTURES
./tools/wwt64-fixtures/pack.ps1 -Root $env:BS_WIN64_FIXTURES -Variant callbacks
./tools/wwt64-fixtures/pack.ps1 -Root $env:BS_WIN64_FIXTURES -Variant i386
bun tools/harness.ts up
bun tools/wwt64-fixtures/wgb.harness.ts
bun tools/wwt64-fixtures/wgb.harness.ts switch callbacks
```

Keep the staging directory and WGB files outside every checkout. Change the
sidecar root and fixture directory together on other machines. The first harness
run boots nine WGBs, reusing the same worker after the first launch. It checks
pause, keyboard delivery, draw and presentation counts, screen and layer PNGs,
Escape and COM teardown. The two static scenes require byte-exact native RGBA.
The second run switches from x64 D3D11 to i386 and back to x64 D3D10, then runs
the module and callback test. Results and PNGs are written under `logs/astra64/`.

The same programs as 32-bit ones need `-X86` in both scripts. Their bundles ask for
Direct3D 10-11 and report Windows 7. The run compares the static scenes with the same
native captures and checks input, exit, object lifetime and the numbers of draws and presents.

```powershell
./tools/wwt64-fixtures/build.ps1 -Standalone -X86
./tools/wwt64-fixtures/build.ps1 -Standalone -X86 -Game
./tools/wwt64-fixtures/build.ps1 -Standalone -X86 -Indexed
./tools/wwt64-fixtures/pack.ps1 -Root $env:BS_WIN64_FIXTURES -X86
bun tools/wwt64-fixtures/win32.harness.ts
```

`fullscreen.c` starts at `CreateDXGIFactory1`: it enumerates the adapter and its monitor, takes
the closest display mode to full screen and goes back to its window with F. The program checks
the sizes itself, and the run looks at the picture and the number of live objects. It is not
built for a native run, because it would change the display mode of the desktop.

```powershell
./tools/wwt64-fixtures/build.ps1 -FullScreen
./tools/wwt64-fixtures/build.ps1 -FullScreen -X86
./tools/wwt64-fixtures/pack.ps1 -Root $env:BS_WIN64_FIXTURES -Variant fullscreen
./tools/wwt64-fixtures/pack.ps1 -Root $env:BS_WIN64_FIXTURES -Variant fullscreen -X86
bun tools/wwt64-fixtures/fullscreen.harness.ts
```

To play the standalone game from the bare emulator, open `?game=dev` on the
running server and load `G:/playable/astra64/game-d3d11.wgb` with Load File.
For a single automated run use `bun tools/wwt64-fixtures/wgb.harness.ts game-d3d11`.
The `win64` and `report` harness commands remain available after guest exit.

To audit external AMD64 programs without running their code, use
`bun tools/wwt64-fixtures/imports.ts <path-to-exe>`. Each JSON result includes
the image hash, preferred base, entry, counts and missing normal imports by DLL.
Exit status 1 indicates unresolved symbols. A clean result only covers static
linkage. It cannot validate dynamic imports, unsupported COM slots or guest behavior.

For the independent game, follow the [ClassiCube build and local test](../../docs/wwt64-classicube.md).
It uses an external working directory and a separate container. The full run
places and removes blocks, moves, saves a new world, restarts the client, checks
relative input and stability, takes a screenshot inside the game and quits.
