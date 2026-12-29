import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const suffix = process.platform === "win32" ? ".exe" : "";

/**
 * The programs of one state of the sources. Test processes that run at the same time share them, so
 * the directory appears under its name only when it is complete, and nobody writes into it afterwards.
 */
const programs = (() => {
    const hash = createHash("sha256").update(process.env.BS_LAN_CC ?? "");
    for (const name of readdirSync(root).filter(name => /\.[ch]$|^build\.ts$/.test(name)).sort()) hash.update(name).update(readFileSync(join(root, name)));
    return join(root, "build", "tests-" + hash.digest("hex").slice(0, 16));
})();
export const nativeTestProgram = (name: string): string => join(programs, name + suffix);
export const nativeTestHelper = nativeTestProgram("socket-helper");

let build: Promise<void> | null = null;
export function buildNativeForTests(): Promise<void> {
    return build ??= existsSync(programs) ? Promise.resolve() : compile();
}

async function compile(): Promise<void> {
    await mkdir(dirname(programs), { recursive: true });
    const work = await mkdtemp(programs + "-");
    try {
        await new Promise<void>((resolve, reject) => {
            const child = spawn(process.execPath, [join(root, "build.ts"), "--tests", "--out", work], { stdio: ["ignore", "pipe", "pipe"] });
            let diagnostics = "";
            child.stdout.resume(); child.stderr.on("data", bytes => { diagnostics = (diagnostics + String(bytes)).slice(-8192); });
            child.on("error", reject);
            child.on("close", code => code === 0 ? resolve() : reject(new Error("Native helper compilation failed: " + diagnostics)));
        });
        // Another process may have been first. On Windows a virus scanner can hold a new program for a moment.
        for (let attempt = 0; !existsSync(programs); attempt++) {
            try { await rename(work, programs); }
            catch (error) {
                if (attempt === 50) throw error;
                await new Promise(resolve => setTimeout(resolve, 100));
            }
        }
    } finally {
        await rm(work, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
    }
}