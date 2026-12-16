import { join, resolve } from "node:path";

const dir = import.meta.dir;
const output = resolve(dir, "../../public/mp3-decoder.wasm");
const args = [
    "--target=wasm32", "-std=c11", "-O3", "-ffreestanding", "-fno-builtin", "-nostdlib",
    "-I", join(dir, "freestanding"), "-Wl,--no-entry,--strip-all",
    join(dir, "decoder.c"), "-o", output,
];
const command = Bun.spawnSync([process.env.BS_MP3_CLANG ?? "clang", ...args], { stdout: "inherit", stderr: "inherit" });
if (command.exitCode !== 0) process.exit(command.exitCode);
console.log(output);
