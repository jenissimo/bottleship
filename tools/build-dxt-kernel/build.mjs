// Builds the two texture-kernel variants into public/, independent of the v86
// runtime build: one rustc invocation per variant, no cargo workspace, no
// generated sources.
//
// Usage: bun tools/build-dxt-kernel/build.mjs

import { join } from "node:path";
import { PUBLIC, rustc, TOOLS } from "../rust-wasm.mjs";

for (const simd of [false, true]) {
    const output = join(PUBLIC, `dxt-kernel${simd ? "-simd" : ""}.wasm`);
    rustc([
        "--edition=2021",
        "--crate-type=cdylib",
        "-C", "opt-level=3",
        "-C", "panic=abort",
        "-C", "lto=fat",
        "-C", "codegen-units=1",
        "-C", `target-feature=${simd ? "+" : "-"}simd128`,
        "-C", "strip=symbols",
        // The span validator compares against __heap_base, so it has to be
        // an export the loader can read, not just a linker symbol.
        "-C", "link-arg=--export=__heap_base",
        "-C", "link-arg=--max-memory=67108864",
        join(TOOLS, "build-dxt-kernel/lib.rs"),
        "-o", output,
    ]);
    console.log(output);
}
