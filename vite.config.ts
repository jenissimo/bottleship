import { diskWgbEtag } from "./deploy/wgb-etag";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import basicSsl from "@vitejs/plugin-basic-ssl";
import { build as esbuild } from "esbuild";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { execSync } from "node:child_process";
import type { ServerResponse } from "node:http";
import { isUnc, listWgb, underAnyRoot, wgbListRoots, wgbRoots } from "./tools/wgb-roots";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_VERSION: string = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version;

// Truthful build id for the About panel: Cloudflare Pages exposes the deployed
// commit as CF_PAGES_COMMIT_SHA; locally fall back to `git rev-parse`. Baked in
// via `define` below and read as the __BUILD_SHA__ global.
const BUILD_SHA = (
  process.env.CF_PAGES_COMMIT_SHA ||
  (() => { try { return execSync("git rev-parse --short HEAD").toString().trim(); } catch { return "dev"; } })()
).slice(0, 7);
// HTTP is the default (localhost is a secure context, so SharedArrayBuffer /
// COOP-COEP work over plain HTTP and automation needn't clear a self-signed
// cert). Opt into a self-signed HTTPS dev/preview server with VITE_SSL=1.
const useSsl = !!process.env.VITE_SSL;
const wwtOnly = process.env.VITE_CPU_BACKEND !== "v86";

// Remote harness bridge (tools/remote-bridge.ts): the page reaches the bridge through this
// dev server so a cloudflared tunnel needs ONE public origin. BS_TUNNEL=1 admits the
// tunnel's Host header, which Vite otherwise refuses (DNS-rebinding guard).
const bridgePort = Number(process.env.BS_BRIDGE_PORT ?? 9444);
const tunnelHosts = process.env.BS_TUNNEL ? [".trycloudflare.com"] : [];

const coopCoepHeaders = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp"
};

/** Package only the translator and i386 host ABI used by BottleShip's own HLE. */
function wwtCpuAssets(): Plugin {
  const bundled = path.resolve(__dirname, "public/wwt-provider");
  return {
    name: "wwt-cpu-assets",
    apply: "build",
    buildStart() {
      if (!wwtOnly) return;
      const files = [
        path.join(bundled, "wwt_abi11.wasm"),
        path.join(bundled, "wwt_abi11_threads.wasm"),
      ];
      for (const source of files) {
        const file = path.basename(source);
        if (!fs.existsSync(source)) this.error(`Missing WWT CPU asset: ${source}`);
        this.emitFile({ type: "asset", fileName: "wwt-provider/" + file, source: fs.readFileSync(source) });
      }
    },
  };
}

function audioWorkletPlugin(): Plugin {
  const src = path.resolve(__dirname, "src/audio/bottleship-audio-worklet.ts");
  const out = path.resolve(__dirname, "src/audio/bottleship-audio-worklet.js");
  // Every module of the bundle: an edit of an imported one has to rebuild it too.
  let inputs = new Set([src]);

  // BUNDLED, not merely transpiled: an AudioWorklet module cannot resolve imports at
  // runtime, so the worklet used to re-declare every control-block constant it reads.
  // Bundling lets it import the one definition instead, which is what keeps the
  // worker's writes and the worklet's reads from drifting apart silently.
  async function compile() {
    const result = await esbuild({
      entryPoints: [src],
      bundle: true,
      format: "esm",
      target: "esnext",
      platform: "browser",
      write: false,
      metafile: true,
      absWorkingDir: __dirname,
      logLevel: "silent",
    });
    inputs = new Set(Object.keys(result.metafile.inputs).map((file) => path.resolve(__dirname, file)));
    fs.writeFileSync(out, result.outputFiles[0]!.text);
  }

  return {
    name: "audio-worklet",
    async buildStart() {
      await compile();
    },
    configureServer(server) {
      server.watcher.on("change", async (file) => {
        if (!inputs.has(path.normalize(file))) return;
        // A half-saved edit (or a module that does not resolve yet) must not take the dev
        // server down with it — keep the last good bundle and say what broke.
        try {
          await compile();
          console.log("[audio-worklet] Recompiled bottleship-audio-worklet.js");
        } catch (e) {
          console.error("[audio-worklet] bundle FAILED — keeping the previous build:",
            e instanceof Error ? e.message : e);
        }
      });
    },
  };
}

// Minimal /health endpoint so `harness up` (tools/harness.ts) can probe the Vite
// dev server's liveness the same way it probes the log server (:3001/health).
// Without this, Vite was the only one of the three services with no health check.
function harnessHealthPlugin(): Plugin {
  return {
    name: "harness-health",
    configureServer(server) {
      server.middlewares.use("/health", (_req, res) => {
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/plain");
        res.end("OK");
      });
    },
  };
}

// Dev-only: stream a .wgb bundle straight off disk, replacing the old (dangerous)
// public/apps/external-wgb symlink into an external drive — a cleanup (`git clean -fdx`
// / rm) once followed that symlink and wiped the drive. The ABSOLUTE path is supplied by
// the caller as `?path=` (the agent/harness knows it programmatically; `make-wgb` prints a
// ready URL; a dev "load by path" field pastes it) — nothing is hardcoded and no symlink
// lives in the repo tree, so no cleanup can ever recurse into a real drive again. Full HTTP
// Range support (206, suffix `bytes=-N`) so the worker's synchronous on-demand streaming
// loader (SyncHttpRangeSource) works — a server that ignores Range is exactly what breaks it.
// A ROM read is one Range request, so a bundle boot issues hundreds of them against a
// multi-GB file. `.pipe(res)` alone leaks the descriptor whenever the client goes away
// before the body is drained (aborted prefetch, page reload mid-load) — the stream stays
// open with nothing consuming it, and a long-lived dev server accumulates them until
// every further read crawls. Destroy the stream when the response closes.
function pipeAndCleanup(stream: fs.ReadStream, res: ServerResponse): void {
  res.on("close", () => stream.destroy());
  stream.on("error", () => { stream.destroy(); if (!res.writableEnded) res.end(); });
  stream.pipe(res);
}

function serveWgbFromDisk(): Plugin {
  const ROUTE = "/__wgb/";
  const LIST_ROUTE = "/__wgb/list";
  const roots = wgbRoots(__dirname);
  return {
    name: "serve-wgb-from-disk",
    apply: "serve",
    configureServer(server) {
      // Registered in the body (not a returned post-hook) so it runs BEFORE Vite's
      // internal static/SPA-fallback middlewares and reliably intercepts the route.
      server.middlewares.use(async (req, res, next) => {
        if (!req.url || !req.url.startsWith(ROUTE)) return next();
        for (const [k, v] of Object.entries(coopCoepHeaders)) res.setHeader(k, v);
        // The dev bundle browser (src/debug/WgbBrowser.tsx): what is loadable off disk
        // WITHOUT registering it in the library catalog. Enumerating the same roots the
        // delivery route below confines to means the browser cannot offer a bundle that
        // would then be refused.
        if (req.url.split("?")[0] === LIST_ROUTE) {
          const listing = listWgb(wgbListRoots(__dirname));
          res.statusCode = 200;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify(listing));
          return;
        }
        // Caller supplies the absolute disk path via ?path= (URLSearchParams decodes it).
        const qi = req.url.indexOf("?");
        const abs = qi >= 0 ? new URLSearchParams(req.url.slice(qi + 1)).get("path") : null;
        if (!abs) { res.statusCode = 400; res.end("missing ?path=<absolute .wgb path>"); return; }
        if (isUnc(abs)) { res.statusCode = 403; res.end("UNC paths are refused"); return; }
        const file = path.resolve(abs);
        if (isUnc(file)) { res.statusCode = 403; res.end("UNC paths are refused"); return; }
        if (!file.toLowerCase().endsWith(".wgb")) { res.statusCode = 403; res.end("only .wgb files"); return; }
        // Same confinement as the sidecar's /wgb — a fallback route that serves anything
        // the sidecar would refuse means the confinement only holds when :3001 is up.
        if (!underAnyRoot(file, roots)) {
          res.statusCode = 403;
          res.end("path is outside the configured roots (set BS_WGB_ROOTS)");
          return;
        }
        let size: number;
        try {
          const st = fs.statSync(file);
          if (!st.isFile()) { res.statusCode = 404; res.end(`not a file: ${file}`); return; }
          size = st.size;
        } catch { res.statusCode = 404; res.end(`not found: ${file}`); return; }
        res.setHeader("Accept-Ranges", "bytes");
        res.setHeader("Content-Type", "application/octet-stream");
        // Same metadata validator as the sidecar's /wgb (deploy/wgb-etag.ts diskWgbEtag).
        let etag: string;
        try { etag = await diskWgbEtag(file); }
        catch { res.statusCode = 404; res.end(`not found: ${file}`); return; }
        res.setHeader("ETag", etag);
        res.setHeader("Cache-Control", "no-cache");
        const validator = req.headers["if-range"];
        const range = !validator || validator === etag ? req.headers["range"] : undefined;
        const m = typeof range === "string" ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null;
        if (m) {
          let start: number, end: number;
          if (m[1] === "" && m[2] !== "") { start = Math.max(0, size - parseInt(m[2], 10)); end = size - 1; }
          else { start = parseInt(m[1], 10); end = m[2] === "" ? size - 1 : Math.min(parseInt(m[2], 10), size - 1); }
          if (Number.isNaN(start) || start > end || start >= size) {
            res.statusCode = 416; res.setHeader("Content-Range", `bytes */${size}`); res.end(); return;
          }
          res.statusCode = 206;
          res.setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
          res.setHeader("Content-Length", String(end - start + 1));
          if (req.method === "HEAD") { res.end(); return; }
          pipeAndCleanup(fs.createReadStream(file, { start, end }), res);
          return;
        }
        res.statusCode = 200;
        res.setHeader("Content-Length", String(size));
        if (req.method === "HEAD") { res.end(); return; }
        pipeAndCleanup(fs.createReadStream(file), res);
      });
    },
  };
}

const legacyCpuFiles = ["v86.wasm", "bios/seabios.bin", "bios/vgabios.bin"];

/** Clean known public copies from a reused output without touching user files. */
function removeCopiedLegacyCpuFiles(publicDir: string, outDir: string): void {
  if (publicDir === outDir) return;
  for (const file of legacyCpuFiles) {
    const source = path.join(publicDir, file);
    const output = path.join(outDir, file);
    const outputStat = fs.lstatSync(output, { throwIfNoEntry: false });
    if (!outputStat?.isFile()) continue;
    const outputRelative = path.relative(fs.realpathSync(outDir), fs.realpathSync(output));
    if (outputRelative.split(path.sep).join("/") !== file) continue;
    const sourceStat = fs.statSync(source, { throwIfNoEntry: false });
    if (sourceStat?.size === outputStat.size && fs.readFileSync(source).equals(fs.readFileSync(output))) {
      fs.unlinkSync(output);
    }
  }
}

// public/apps/ holds multi-GB bundled demo .wgb games (built locally by tools/internal/
// build-*-demo-wgb.ts, gitignored). The dev server serves public/ live without copying, and
// production serves games from an external mount (never bundled) — so the default copyPublicDir
// only ever wasted minutes/gigabytes on `vite build`. Copy everything else, skip apps/.
// (BYO games and agent/make-wgb loads stream off disk via serveWgbFromDisk — never in public/.)
function copyPublicDirExceptApps(): Plugin {
  let resolvedOutDir: string | undefined;
  return {
    name: "copy-public-dir-except-apps",
    apply: "build",
    configResolved(config) {
      resolvedOutDir = path.resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      const publicDir = path.resolve(__dirname, "public");
      const outDir = resolvedOutDir;
      if (!outDir) throw new Error("Resolved build.outDir required");
      if (!fs.existsSync(publicDir)) return;
      fs.mkdirSync(outDir, { recursive: true });
      if (wwtOnly) removeCopiedLegacyCpuFiles(publicDir, outDir);
      for (const entry of fs.readdirSync(publicDir, { withFileTypes: true })) {
        if (entry.name === "apps" || (wwtOnly && ["v86.wasm", "bios", "wwt-provider"].includes(entry.name))) continue;
        fs.cpSync(path.join(publicDir, entry.name), path.join(outDir, entry.name), { recursive: true });
      }
    },
  };
}

// Keep the i386 path self-contained for Safari workers. Only an AMD64 program and a
// 32-bit one with Direct3D 10-11 may need to load a chunk at runtime. One chunk serves both.
function splitWin64Worker(): Plugin {
  const win64 = /[/\\]worker[/\\](?:(?:wwt[/\\]win64|(?:backends|winapi)[/\\]d3d1x)[/\\]|winapi[/\\]com(?:-guest32)?\.ts$)/;
  let emulator = false;
  return {
    name: "split-win64-worker",
    options(options) {
      const { input } = options;
      emulator = typeof input === "string" && /[/\\]src[/\\]worker[/\\]emulator\.worker\.ts$/.test(input);
      if (emulator) return { ...options, checks: { ...options.checks, ineffectiveDynamicImport: false } };
    },
    outputOptions(options) {
      if (!emulator) return;
      return {
        ...options,
        codeSplitting: {
          groups: [
            { name: "win64", test: win64, includeDependenciesRecursively: false },
            { name: "emulator.worker" },
          ],
        },
      };
    },
    generateBundle(_, bundle) {
      if (!emulator) return;
      const entry = Object.values(bundle).find(chunk => chunk.type === "chunk" && chunk.isEntry);
      if (entry?.type !== "chunk") this.error("Missing emulator worker entry");
      // Rolldown also lists imports inlined into the entry as self-references.
      const external = new Set(entry.dynamicImports.filter(file => file !== entry.fileName));
      if (entry.imports.length || external.size !== 1 || entry.moduleIds.some(id => win64.test(id))) {
        this.error("Expected a self-contained i386 worker with a single lazy Win64 chunk");
      }
      const lazy = bundle[[...external][0]];
      if (lazy?.type !== "chunk" || !lazy.moduleIds.some(id => win64.test(id))) {
        this.error("Missing Win64 worker chunk");
      }
    },
  };
}

export default defineConfig({
  define: {
    __BUILD_SHA__: JSON.stringify(BUILD_SHA),
    __APP_VERSION__: JSON.stringify(APP_VERSION),
  },
  plugins: [
    audioWorkletPlugin(),
    wwtCpuAssets(),
    harnessHealthPlugin(),
    serveWgbFromDisk(),
    copyPublicDirExceptApps(),
    ...useSsl ? [basicSsl()] : [],
    react({
      jsxRuntime: "automatic"
    })
  ],
  worker: {
    format: "es",
    plugins: () => [splitWin64Worker()],
    rollupOptions: {
      output: { codeSplitting: false }
    }
  },
  server: {
    host: true,
    // BS_DEV_PORT runs a second dev stack beside the default one (e.g. a device build while
    // a desktop harness owns :5174). tools/remote-bridge.ts reads the same variable.
    port: Number(process.env.BS_DEV_PORT ?? 5174),
    strictPort: true,
    hmr: false,
    ...tunnelHosts.length ? { allowedHosts: tunnelHosts } : {},
    proxy: {
      "/__bridge": { target: `ws://localhost:${bridgePort}`, ws: true },
    },
    watch: {
      // Chokidar registers one fs.watch handle PER FILE and its defaults ignore only
      // .git/node_modules/the cache dir. These trees hold no importable module and tens of
      // thousands of files (logs/ is appended continuously by the dev sidecar), and watching
      // them saturates the libuv threadpool for minutes after listen — the dev server answers
      // nothing until the watcher settles.
      // Forward slashes: picomatch treats backslashes as escapes, so a path.resolve() result
      // would never match on Windows.
      ignored: ["logs", ".claude", "tmp", ".ghidra-home"].map(
        (d) => path.resolve(__dirname, d).replace(/\\/g, "/") + "/**"
      )
    },
    headers: coopCoepHeaders
  },
  preview: {
    host: true,
    headers: coopCoepHeaders
  },
  resolve: {
    alias: {
      react: path.resolve(__dirname, "./node_modules/react"),
      "react-dom": path.resolve(__dirname, "./node_modules/react-dom"),
      v86: path.resolve(__dirname, wwtOnly ? "./src/worker/wwt/no-legacy.ts" : "./vendor/v86/build/libv86.mjs"),
      "@bottleship/formats": path.resolve(__dirname, "./packages/formats/src"),
      "@bottleship/repack": path.resolve(__dirname, "./packages/repack/src")
    }
  },
  build: {
    outDir: wwtOnly ? "dist" : "dist-v86",
    emptyOutDir: false,
    // We copy public/ ourselves (copyPublicDirExceptApps) — Vite's built-in publicDir
    // copy would drag every public/apps/*.wgb (plus the dev-only external-wgb symlink
    // to a network drive) into dist on every build.
    copyPublicDir: false
  },
  optimizeDeps: {
    // Pre-bundling is not optional here: @phosphor-icons/react is a large barrel and
    // react/react-dom are CJS needing an ESM wrapper, so unbundled a single dev page load
    // would be thousands of requests.
    //
    // This lists every bare import in the BROWSER tree and only that: `include` bundles a
    // package whole, so naming an unused one is pure cost, while a dep the scanner discovers
    // mid-session forces a re-optimization whose page reload has to travel over HMR — which is
    // disabled above. Without that signal the page keeps requesting `?v=<hash>` URLs that no
    // longer exist and every fresh module hangs while the server still looks alive.
    //
    // No `force`: it discards a valid cache on every start, and each re-run can re-hit the
    // Windows failure where the optimizer's output is left in `node_modules/.vite-temp` and
    // never renamed into `.vite/deps`, after which every dep request 504s.
    include: ["react", "react-dom", "@phosphor-icons/react", "pako"]
  }
});
