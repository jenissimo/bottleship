# Win64 Direct3D draw fixtures

Run `./tools/wwt64-fixtures/build.ps1` in PowerShell on Windows with LLVM, the
MSVC headers and a Windows SDK containing FXC. The build prints SHA-256 hashes
and checks the single imported symbol of each PE32+ executable.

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
