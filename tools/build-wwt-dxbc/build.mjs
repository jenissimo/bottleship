import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cargoWasm, PUBLIC, TOOLS } from "../rust-wasm.mjs";

if (!existsSync(join(TOOLS, "../vendor/webwindows/crates/d3dgpu-dxbc/Cargo.toml"))) {
    throw new Error("Initialize the pinned sources with git submodule update --init vendor/webwindows");
}
process.env.CARGO_NET_OFFLINE = "true";
const bytes = readFileSync(cargoWasm("build-wwt-dxbc", "wwt_dxbc"));
const module = new WebAssembly.Module(bytes);
const exports = WebAssembly.Module.exports(module);
for (const name of ["memory", "dxbc_reserve", "dxbc_translate"]) {
    if (!exports.some(e => e.name === name)) throw new Error(`Missing DXBC export ${name}`);
}
writeFileSync(join(PUBLIC, "wwt-dxbc.wasm"), bytes);
console.log(`public/wwt-dxbc.wasm (${bytes.length} bytes)`);
