# BottleShip

**Run classic Windows games in your browser.**

BottleShip runs real x86 Windows games in the browser — no OS image, no plugins, no
server round-trip. It loads a game's PE executable directly and reimplements Windows
itself (Win32, COM, DirectDraw / Direct3D 3–9, DirectSound) on top of WebGPU or WebGL2,
WebAudio and OPFS.

[Play online](https://bottleship.happydog.games) · [Release 0.9](https://github.com/jenissimo/bottleship/releases/tag/v0.9.0) · [Compatibility](docs/compatibility.md) · [Documentation](#documentation) · [Contributing](CONTRIBUTING.md)

<!-- TODO: hero.gif — a short montage (Max Payne / NFS Underground / StarCraft / Unreal) -->

- Real x86 Windows executables — not source ports
- DirectDraw & Direct3D 3–9 → WebGPU, or WebGL2 where WebGPU is unavailable
- DirectSound & `waveOut` → WebAudio
- Runs entirely on the client — no game streaming, no server-side execution

> ⚠️ Early and actively developed — expect rough edges.

## Games running today

BottleShip already runs a range of late-90s / early-2000s titles into gameplay, including
Re-Volt, Heroes of Might & Magic III, StarCraft / Brood War, Diablo II, Max Payne, The Elder
Scrolls III: Morrowind, Harry Potter and the Philosopher's Stone, Need for Speed: Porsche
Unleashed & Underground, Unreal Gold, Command & Conquer: Tiberian Sun, Discworld Noir, Tomb
Raider II and Tony Hawk's Pro Skater 2. See the [full compatibility list](docs/compatibility.md)
for exact status per title.

Several of these are sold DRM-free on **GOG** (Heroes III, Re-Volt, Morrowind, Unreal Gold,
Tomb Raider II…) — you can drop the offline installer straight in. Because only **demos and
freeware** are legally redistributable, the online library lets you play those instantly;
everything else, you bring your own legally-owned copy.

[Open the game library →](https://bottleship.happydog.games)

## Why

The web has great open emulators for old platforms — DOSBox, ScummVM, Dolphin. But the
awkward middle — **native Win32 games from ~1997–2004** with no source port, not on modern
stores, and fussy on current Windows — has no easy home. BottleShip aims squarely at that gap.

It gives those games a browser-native runtime without booting a Windows image or a native
install. **We ship the emulator, not the games:** the online library is demos, shareware and
other redistributable releases; you import your own legally-owned files locally.

## How it works

BottleShip doesn't boot Windows. It loads the game's PE executable into a 4 GB guest address
space and translates x86 to WebAssembly with the WebWindows i386 compiler. BottleShip
links the PE, runs the translated code and handles imported Win32 and DirectX calls.

```mermaid
flowchart LR
    GAME["Windows game<br/>x86 PE"] --> CPU["x86 → WebAssembly<br/>BottleShip CPU host"]
    CPU --> HLE["Win32 / DirectX HLE<br/>TypeScript + WASM"]
    HLE --> WEB["WebGPU · WebAudio<br/>OPFS · input"]
```

- Win32 / COM APIs are reimplemented in TypeScript and WASM.
- DirectDraw and Direct3D 3–9 are translated to WebGPU / WGSL in real time.
- DirectSound and `waveOut` mix in an AudioWorklet over a SharedArrayBuffer ring.
- Game files, saves and registry live in an OPFS virtual filesystem (read-only ROM plus a
  copy-on-write overlay).
- Hot guest/host calls stay entirely inside WASM for speed.

Games use the fast WebWindows ABI 11 compiler by default, with BottleShip’s fix for preemption in OSR loops. BottleShip supplies Win32 and DirectX in both CPU modes. If a game needs page permissions or external memory-mapped I/O, set `"wwtMode": "protected"` in the `emulator` object of its WGB manifest. To try either mode without repacking, add `wwtMode=protected` or `wwtMode=fast` to the game URL. The URL overrides the bundle for that launch.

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

Multiplayer uses an optional [LAN relay](docs/multiplayer.md) with WebSocket and
HTTP polling. Virtual DirectPlay remains the default. Experimental native
DirectPlay 8 hosting requires an explicit provider policy and a configured UDP
listener; its current backend targets a Host with one remote Peer. See the
[native Host setup and conformance guide](tools/lan-conformance/directplay8-com-host.md)
for the supported scope and verification workflow.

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

- [WGB layers and AOT baking](docs/wgb-layers.md) — use store-only WGBs in the browser finalizer and CLI. Convert legacy Deflate bundles with `bun tools/wgb.ts repack game.wgb`.

- [Architecture](docs/architecture.md) — how the engine fits together
- [Compatibility](docs/compatibility.md) — tested titles and their status
- [Importing games](docs/bundles.md) · [GOG import](docs/gog-import.md)
- [Development & self-hosting](docs/development.md)
- [Release notes](docs/releases/0.9.md) · [Versioning](docs/releases/README.md)
- [Automation harness](docs/harness.md) — driving and observing games
- [Multiplayer](docs/multiplayer.md) — virtual LAN, server setup and API coverage
- [Child processes](docs/headless-child-processes.md) — execution, display routing and diagnostics
- [Performance measurements](docs/performance.md) — workload and correctness contracts
- [Contributing with coding agents](docs/contributing-with-ai.md)

## License & acknowledgements

BottleShip is licensed under [Apache-2.0](LICENSE). The default CPU backend uses the
WebWindows compiler (MIT OR Apache-2.0) and includes BSD-licensed code from BottleShip's
v86 fork for its native HLE routines. A separate legacy build supports comparisons with v86.
See [the compiler build instructions](tools/build-wwt-cpu/README.md) and
[third-party notices](THIRD-PARTY-NOTICES.md).

**BottleShip does not distribute commercial game files.** Bring your own legally-owned copies.
