# BottleShip

**Run classic Windows games in your browser.**

BottleShip runs x86 Windows games in the browser, without a Windows image, plugins or game
streaming. It loads the game's own executable and provides its own version of Windows around
it: Win32, COM, DirectDraw, Direct3D 3–9, OpenGL and DirectSound, built on WebGPU or WebGL2,
WebAudio and OPFS.

[Play online](https://bottleship.happydog.games) · [Release 0.9.2](https://github.com/jenissimo/bottleship/releases/tag/v0.9.2) · [Compatibility](docs/compatibility.md) · [Documentation](#documentation) · [Contributing](CONTRIBUTING.md)

<!-- TODO: hero.gif — a short montage (Max Payne / NFS Underground / StarCraft / Unreal) -->

- **The original game files run**, not source ports.
- **Everything runs on your device.** Games, saves and settings stay in your browser.
- **Graphics use WebGPU**, or WebGL2 where WebGPU is unavailable.
- **LAN games work online.** Share a room link and play with friends, with text and voice chat.

> ⚠️ Early and actively developed — expect rough edges.

## Games running today

The [compatibility list](docs/compatibility.md) has 100 working entries, mostly from 1997 to
2004. They include Heroes of Might & Magic III, StarCraft / Brood War, Diablo II, Max Payne,
The Elder Scrolls III: Morrowind, Gothic, Quake II, Deus Ex, Need for Speed: Underground,
Half-Life 2 and Command & Conquer: Red Alert 3. Each entry says what we tested.

The online library has demos and freeware that you can play right away. For everything else,
you bring your own copy. Many of these games are sold DRM-free on **GOG**, and you can drop
their offline installers straight into BottleShip.

[Open the game library →](https://bottleship.happydog.games)

## Why

The web has great open emulators for old platforms — DOSBox, ScummVM, Dolphin. But the
awkward middle — **native Win32 games from ~1997–2004** with no source port, not on modern
stores, and fussy on current Windows — has no easy home. BottleShip aims squarely at that gap.

## How it works

BottleShip loads and links the game's PE executable, translates its x86 code to WebAssembly
with [BottleShip's WebWindows compiler](https://github.com/jenissimo/WebWindows) (WWT),
and handles the Win32 and DirectX calls that the game makes.

```mermaid
flowchart LR
    GAME["Windows game<br/>x86 PE"] --> CPU["x86 → WebAssembly<br/>BottleShip CPU host"]
    CPU --> HLE["Win32 / DirectX HLE<br/>TypeScript + WASM"]
    HLE --> WEB["WebGPU / WebGL2 · WebAudio<br/>OPFS · input"]
```

- Win32 / COM APIs are reimplemented in TypeScript and WASM.
- DirectDraw, Direct3D 3–9 and OpenGL are translated to WebGPU in real time. The same
  renderers can run on WebGL2.
- DirectSound and `waveOut` mix in an AudioWorklet over a SharedArrayBuffer ring.
- Game files, saves and registry live in an OPFS virtual filesystem (read-only ROM plus a
  copy-on-write overlay).
- Hot guest/host calls stay entirely inside WASM for speed.

WWT starts in **Fast** mode by default. If a 32-bit game relies on memory page permissions,
try **Protected** mode by adding `wwtMode=protected` to the URL or [setting it in the bundle](docs/bundles.md).
The experimental [Win64 path](docs/wwt64-d3d1x.md) uses WWT Fast and supports a subset of
Direct3D 10, 10.1 and 11 on WebGPU.

[Read the architecture guide →](docs/architecture.md)

## Run locally

Requirements: [Bun](https://bun.sh/), and a browser with SharedArrayBuffer and WebGPU
(Chrome / Edge 113+) or WebGL2. WebGPU supports more graphics features.

```bash
git clone https://github.com/jenissimo/bottleship
cd bottleship
bun install
bun run dev
```

Open <http://localhost:5174>.

[Development & self-hosting guide →](docs/development.md)

To play over the network on your own server, set up the [LAN relay](docs/multiplayer.md).

## Import your own games

BottleShip can load:

- `.wgb` game bundles;
- raw game folders (drag & drop);
- supported GOG Inno Setup installers (extracted in-browser).

Imported files are processed locally in the browser and stored in OPFS, with a read-only base
image and a writable overlay for saves and configuration.

```bash
bun tools/make-wgb.ts <game-dir> <out.wgb> --exe game.exe
```

[Game import guide →](docs/bundles.md) · [GOG import →](docs/gog-import.md)

## Help preserve a game

BottleShip is built around compatibility work: load a game, find the generic Win32 or DirectX
gap, implement it faithfully, and prove the fix with the automation harness — a fix that helps
every title on the same code path, never a per-game hack.

Coding-agent-assisted contributions are welcome, as long as fixes stay generic, reviewable and
covered by reproducible harness tests.

- Report a working or broken game
- Diagnose a missing API (`report()` / `stubs()` name the culprit)
- Submit a verified, generic implementation

[Contributing guide →](CONTRIBUTING.md) · [Contributing with coding agents →](docs/contributing-with-ai.md)

## Community & contact

- Questions, ideas, or a game you got running → [GitHub Discussions](https://github.com/jenissimo/bottleship/discussions).
- Bugs & compatibility reports → [Issues](https://github.com/jenissimo/bottleship/issues) (use the templates).
- Security → [SECURITY.md](SECURITY.md) (private reporting).
- Anything else, including takedown / legal: **jenissimo+bottleship@gmail.com**.

## Support

BottleShip is free and open source. If it brought a game back to life for you, you can chip in:
[Ko-fi](https://ko-fi.com/bottleship) · [CloudTips (RU)](https://pay.cloudtips.ru/p/e2362fd1) · [Crypto](https://nowpayments.io/donation/bottleship).

## Documentation

**Playing and packaging games**

- [Compatibility](docs/compatibility.md) — tested titles and their status
- [Importing games](docs/bundles.md) · [GOG import](docs/gog-import.md)
- [Multiplayer](docs/multiplayer.md) — LAN rooms, voice chat and running a server
- [Release notes](docs/releases/0.9.2.md) · [Versioning](docs/releases/README.md)

**Developing BottleShip**

- [Architecture](docs/architecture.md) — how the engine fits together
- [Development & self-hosting](docs/development.md)
- [Automation harness](docs/harness.md) — driving and observing games
- [WGB layers](docs/wgb-layers.md) — translated code in a bundle, and the plan for patches and mods
- [Child processes](docs/headless-child-processes.md) — games that start other programs
- [Performance measurements](docs/performance.md)
- [Contributing with coding agents](docs/contributing-with-ai.md)

## License & acknowledgements

BottleShip is licensed under [Apache-2.0](LICENSE). The default CPU backend uses the
WebWindows compiler (MIT OR Apache-2.0) and includes BSD-licensed code from BottleShip's
v86 fork for its native HLE routines. A separate legacy build supports comparisons with v86.
See [the compiler build instructions](tools/build-wwt-cpu/README.md) and
[third-party notices](THIRD-PARTY-NOTICES.md).

**BottleShip does not distribute commercial game files.** Bring your own legally-owned copies.
