import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const TOOLS = fileURLToPath(new URL(".", import.meta.url));
export const PUBLIC = fileURLToPath(new URL("../public/", import.meta.url));
const TARGET = "wasm32-unknown-unknown";
const pinned = /^channel = "(.+)"/m.exec(readFileSync(join(TOOLS, "rust-toolchain.toml"), "utf8"))[1];

function run(command, args, cwd, env, stdout = "inherit") {
    const result = spawnSync(command, args, {
        cwd, env: { ...process.env, RUSTUP_TOOLCHAIN: pinned, ...env }, stdio: ["ignore", stdout, "inherit"], encoding: "utf8",
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${command} failed in ${cwd}`);
    return result.stdout?.trim();
}

let checked = false;
/** Another version inlines differently, which changes the size and speed of the output. */
function checkCompiler() {
    if (checked) return;
    const version = run("rustc", ["--version"], TOOLS, {}, "pipe");
    if (version.split(" ")[1] !== pinned) throw new Error(`Rust ${pinned} is needed, found ${version}`);
    checked = true;
}

export function rustc(args) {
    checkCompiler();
    run("rustc", ["--target", TARGET, ...args], TOOLS);
}

/** Build the library of a crate and return the path of its Wasm. */
export function cargoWasm(crate, library) {
    checkCompiler();
    const cwd = join(TOOLS, crate);
    const target = join(cwd, "target");
    // Panic messages name source files. Keep the home directory of whoever builds out of them.
    const remap = [
        [run("rustc", ["--print", "sysroot"], TOOLS, {}, "pipe"), "rust"],
        [process.env.CARGO_HOME ?? join(homedir(), ".cargo"), "cargo"],
        [join(TOOLS, "../vendor/webwindows"), "webwindows"],
        [cwd, crate],
    ].map(([from, to]) => `--remap-path-prefix=${from}=${to}`);
    run("cargo", ["build", "--locked", "--release", "--lib", "--target", TARGET], cwd,
        { CARGO_TARGET_DIR: target, CARGO_ENCODED_RUSTFLAGS: remap.join("\x1f") });
    return join(target, TARGET, "release", `${library}.wasm`);
}

export function wasmBindgen(input, target, output) {
    run("wasm-bindgen", ["--target", target, "--out-dir", output, input], TOOLS);
}
