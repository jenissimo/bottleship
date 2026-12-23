# Development & self-hosting

## Prerequisites

- [Bun](https://bun.sh/) (the toolchain — install, dev server, tests, scripts).
- A browser with **WebGPU** (Chrome / Edge 113+) and **SharedArrayBuffer**. WebGL2 works as a
  fallback with fewer graphics features. SAB requires the
  page to be cross-origin isolated (COOP/COEP headers); the dev server and
  `deploy/server.ts` set these for you. `localhost` is a secure context, so no TLS cert is
  needed for local development.

## Develop

```bash
bun install
bun run dev          # http://localhost:5174  (plain HTTP; localhost is a secure context)
```

Useful extras:

```bash
bun run dev:ssl      # opt into HTTPS (only needed to exercise the secure-context path)
bun run dev:logs     # log server on :3001 (start before streaming worker logs)
```

Open `?game=dev` for a bare emulator that exposes `window.loadApp('<url>')`, `window.worker`
and `window.dbg` — the entry point the automation harness drives (see
[`harness.md`](harness.md)).

## Build & self-host

```bash
bun run build                 # → dist/
bun run deploy/server.ts      # static server: COOP/COEP + HTTP Range (for WGB streaming)
```

The server must send `Cross-Origin-Opener-Policy: same-origin` and
`Cross-Origin-Embedder-Policy: require-corp` (SAB) and honor HTTP `Range` requests (so large
`.wgb` bundles stream instead of fully downloading). `deploy/server.ts` does both; any static
host works as long as it sets those headers and supports ranges. A reverse proxy in front must
preserve `Range`, `If-Range`, `ETag`, `Content-Range` and the 206 status. Streaming requires
a strong ETag; otherwise the loader stages a full local copy. Serve browser traffic
through a TLS reverse proxy with HTTP/2: the Bun server itself uses plain HTTP/1.1,
whose browser connection limit also constrains concurrent bundle requests. Range-aware
proxy caching is safe when its keys include the object version and byte range.

Optional env, all off by default:

| Variable | Effect |
| --- | --- |
| `BS_DIST_DIR` | serve a build from elsewhere (default `../dist`) |
| `BS_APPS_DIR` | serve `/apps/*.wgb` off a separate mount — the self-hosted equivalent of the R2 bucket behind `functions/apps/[[path]].ts`, so multi-GB bundles stay out of `dist` |
| `BS_AUTH_USER` + `BS_AUTH_PASS` | HTTP Basic auth over the whole site (private stands). `/healthz` stays open for container probes |

### Containers

`deploy/docker-compose.yml` runs the stock `oven/bun` image over a bind-mounted payload —
`server.ts` needs no dependencies, so updating a deployment is an rsync, not an image rebuild.
`tools/make-stand.ts` assembles that payload from a build plus a JSON config naming the games:

```bash
bun run build
bun tools/make-stand.ts my-stand.json      # → <out>/{server.ts,docker-compose.yml,dist/,apps/}
```

The generated `dist/games-catalog.json` lists exactly the games in the config, and only their
box art ships — useful for a private stand that should not expose the public library.

A catalog entry can also set `"preload": true` (stand config: per game, or once for all of them):
the bundle is downloaded to OPFS before the game starts instead of being streamed on demand.
Streaming wins on a fast local origin — a big game boots after fetching only what the boot path
reads — but it costs one round trip per read, so a game that keeps pulling files at runtime
crawls over a high-latency link. Preloading trades a wait up front for local reads afterwards.
The `io` field supports more selective policies and profile preload; see
[runtime I/O policy](bundles.md#runtime-io-policy-and-access-profiles).

Cloudflare Pages uses `wrangler.jsonc` for the `APPS` R2 binding in preview and
production. Both use `bottleship-apps`; bundle delivery only reads this bucket.
The `X-WGB-Cache` response header identifies `HIT`, `MISS` or `BYPASS` on ranges.
Run `tools/harness/diagnostics/wgb-http-smoke.ts` with `WGB_URL` set to a deployed
bundle and `EXPECT_EDGE_CACHE=1` to check HEAD, pinned ranges, a real cache hit,
If-Range mismatch and unsatisfiable ranges without downloading the full archive.


### General MIDI sound banks

The public build ships `dist/deployment.json` with the General MIDI bank URLs in
fallback order. The worker prefers a valid `GM.DLS` inside the game's WGB and
only downloads a shared sound bank when MIDI playback needs one.

- Pages serves FluidR3 Mono GM 2.312 as a 14.6 MB SF3 at `/assets/soundfonts/`.
  The build includes the file and its [MIT notices](../public/assets/soundfonts/fluidr3mono-gm-2.312.cfcd66d89e8386823400eca64934b14fbea7bf48ba1f00d21189af1262794ec2.sf3.LICENSE.md).
  The bank comes from [MuseScore v2.3.2](https://github.com/musescore/MuseScore/tree/v2.3.2/share/sound).
- If WebCodecs Vorbis decoding is unavailable or the SF3 fails to load, the
  worker tries FluidR3 GM 3.1 as an uncompressed SF2. At 148 MB it exceeds the
  25 MiB Pages asset limit. Upload the SF2 and its
  [MIT license](../public/assets/soundfonts/fluidr3-gm-3.1.74594e8f4250680adf590507a306655a299935343583256f3b722c48a1bc1cb0.sf2.LICENSE.txt)
  to the `soundfonts/` prefix of the `bottleship-apps` R2 bucket. The Pages
  Function already serves that prefix at `/apps/soundfonts/`.

The SF2 comes from `FluidR3_GM.sf2` inside the
[FluidR3 3.1 source archive](https://deb.debian.org/debian/pool/main/f/fluid-soundfont/fluid-soundfont_3.1.orig.tar.gz).
Before publishing a Pages build, verify the SHA-256 of the extracted file matches
the digest in the filename, then upload it under the R2 key below.

```text
soundfonts/fluidr3-gm-3.1.74594e8f4250680adf590507a306655a299935343583256f3b722c48a1bc1cb0.sf2
```

Upload the corresponding license as `fluidr3-gm-3.1.74594e8f4250680adf590507a306655a299935343583256f3b722c48a1bc1cb0.sf2.LICENSE.txt` in the same R2 prefix.
Use a new digest in both the object name and `deployment.json` when changing the
bank. On the Pages preview, request `/deployment.json` and check that both URLs
return HTTP 200 on HEAD. The SF2 response should advertise `148398306` bytes.
Test a MIDI title whose WGB has no `GM.DLS` to exercise shared-bank playback.

On a self-hosted build, the SF3 is already in `dist/assets/soundfonts/`. To offer
the SF2 fallback, place it and its license in that directory and use
`/assets/soundfonts/<filename>` as the second URL in `dist/deployment.json`.
Set `soundFonts` in the stand config for `tools/make-stand.ts` to override the
list, or use `"soundFonts": []` to disable shared-bank downloads. Browser
policy and sound bank settings can coexist in the same deployment.

## Quality gate

Run before sending a change:

```bash
bun run gate
```

It runs the same ordered list as CI: generated indexes, the validators, type checking and the
tests. The shader checks need `naga` (`cargo install naga-cli --locked`). The first steps are:

- **generate-index** — rebuilds the generated `index.ts` barrels for module directories.
  Custom hand-written indexes are detected and skipped.
- **validate-signatures** — cross-checks declared WinAPI function signatures against their
  implementations (parameter counts, calling conventions).
- **validate-struct-offsets** — verifies the field offsets of guest-visible structs against
  the documented Win32 / DirectX ABI.

## Repository layout

```
bottleship/
├── src/
│   ├── app/                     # React host UI
│   ├── harness/                 # main-thread half of the automation harness
│   └── worker/
│       ├── emulator.worker.ts   # Web Worker entry point
│       ├── core/                # CPU/scheduler, thunking, memory, HLE framework
│       ├── modules/             # WinAPI module implementations
│       ├── wwt/                 # CPU host for the WebWindows compiler
│       ├── backends/webgpu/     # D3D/DDraw → WebGPU translation + post-FX
│       └── runtime/             # VFS, bundle loader, input, dialogs
├── packages/                    # standalone libraries (formats, repack, LAN relay)
├── tools/                       # build, bundling, harness, RE, quality-gate scripts
├── public/                      # static assets (fonts, covers, prebuilt wasm, bios)
├── deploy/                      # production static server
└── vendor/                      # optional submodules: WebWindows compiler fork, legacy v86
```

## The CPU compiler

The build uses the compiled providers in `public/wwt-provider/`, so you need no submodule or Rust
toolchain. To change the compiler, initialize `vendor/webwindows` and follow the
[compiler README](../tools/build-wwt-cpu/README.md).

## The legacy v86 core

This is only for comparing BottleShip with its previous CPU. `vendor/v86/` is a fork of
[v86](https://github.com/copy/v86). Initialize it with
`git submodule update --init --recursive vendor/v86` and build with `VITE_CPU_BACKEND=v86`.
`bun run gate:legacy` checks it. The core is built to WebAssembly with
`vendor/v86/build-wasm.sh`; the generated Rust files are produced by that script and are not
checked in. From TypeScript, always access v86 properties with bracket notation
(`this["prop"]`) — the Closure Compiler advanced pass renames dot-notation properties.

### Section data foundation oracle

After changing guest-memory routing, PageTableManager, or v86 mapped/TLB/fast-memory
paths, run the actual CPU oracle against reviewed built engine artifacts:

```bash
bun run test:section-memory --lib-sha <reviewed-libv86-sha256> --wasm-sha <reviewed-wasm-sha256> --out <new-report-directory>
```

It requires Bun and both `vendor/v86/build/libv86.mjs` and `v86.wasm`;
`--lib` and `--wasm` can select another explicit build. Supply the SHA256 values
from that build's reviewed receipt. Missing artifacts, SHA mismatches, absent JIT
execution, and semantic mismatches fail; nothing is skipped. Interpreter and verified
JIT arms run sequentially and retain source/artifact pins, raw results, and generated
modules in a fresh directory.

This command is separate from `bun test` and the regular CI gate, which does not build
v86 artifacts. The pure data-route tests remain in the ordinary gate. The oracle
covers the opt-in data foundation, including CPU/HLE aliases and protection/lifetime
guards; it does not establish Win32 Section APIs, file I/O, atomics, or executable
mapping support.
