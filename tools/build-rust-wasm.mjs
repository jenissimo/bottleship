// Builds the Wasm modules that are written in Rust, all of them or those named.
//
// Usage: bun tools/build-rust-wasm.mjs [dxt-kernel|unpack-buffered|unpack-streaming|webgl2-shaders|wwt-hypercall ...]
//
// tools/rust-toolchain.toml pins the compiler, which rustup installs on first use.
// unpack-buffered also needs the wasm-bindgen CLI in the version its Cargo.toml names.

import { copyFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { cargoWasm, PUBLIC, TOOLS, wasmBindgen } from "./rust-wasm.mjs";

function publish(from, name) {
    copyFileSync(from, join(PUBLIC, name));
    console.log(`public/${name} ${statSync(from).size} bytes`);
}

const modules = {
    "dxt-kernel": () => import("./build-dxt-kernel/build.mjs"),
    "unpack-buffered": () => {
        const crate = join(TOOLS, "build-unpack-buffered");
        const core = cargoWasm("build-unpack-buffered", "unpack_buffered");
        wasmBindgen(core, "web", join(crate, "pkg"));
        wasmBindgen(core, "nodejs", join(crate, "pkg-node"));
        // The worker's loader expects what wasm-bindgen wrote, not what cargo built.
        publish(join(crate, "pkg/unpack_buffered_bg.wasm"), "unpack-buffered.wasm");
    },
    "unpack-streaming": () => publish(cargoWasm("build-unpack-streaming", "unpack_streaming"), "unpack-streaming.wasm"),
    "webgl2-shaders": () => publish(cargoWasm("webgl2-shaders", "webgl2_shaders"), "webgl2-shaders.wasm"),
    "wwt-hypercall": () => import("./build-wwt-hypercall/build.mjs"),
};

const names = process.argv.slice(2);
for (const name of names) if (!Object.hasOwn(modules, name)) throw new Error(`No module ${name}. There are: ${Object.keys(modules).join(", ")}`);
for (const name of names.length ? names : Object.keys(modules)) await modules[name]();
