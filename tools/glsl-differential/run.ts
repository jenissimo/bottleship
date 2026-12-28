#!/usr/bin/env bun
/**
 * Checks what translated GLSL computes, not only that it is valid WGSL: each case runs on the
 * browser's WebGL2 and, through our translator, on its WebGPU, and the pixels must agree.
 *
 *   bun tools/glsl-differential/run.ts [--headed]
 */

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TIMEOUT_MS = 90_000;
const CHROME = process.env.BS_CHROME ?? (process.platform === "win32" ? "C:/Program Files/Google/Chrome/Application/chrome.exe"
    : process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "google-chrome");
if (process.platform !== "linux" && !existsSync(CHROME)) {
    console.error(`no Chrome at ${CHROME}; set BS_CHROME`);
    process.exit(2);
}

const build = await Bun.build({ entrypoints: [join(import.meta.dir, "page.ts")], target: "browser" });
if (!build.success) {
    console.error(build.logs.join("\n"));
    process.exit(2);
}
const script = await build.outputs[0].text();

interface Answer { error?: string; adapter?: string; results?: { name: string; problems: string[] }[] }
const { promise, resolve } = Promise.withResolvers<Answer>();
const server = Bun.serve({
    port: 0,
    hostname: "localhost",
    async fetch(request) {
        const { pathname } = new URL(request.url);
        if (pathname === "/result") {
            resolve(await request.json() as Answer);
            return new Response();
        }
        if (pathname === "/page.js") return new Response(script, { headers: { "content-type": "text/javascript" } });
        if (pathname !== "/") return new Response(null, { status: 404 });
        return new Response("<!doctype html><title>GLSL</title><script type=module src=/page.js></script>", { headers: { "content-type": "text/html" } });
    },
});

const profile = mkdtempSync(join(tmpdir(), "bottleship-glsl-"));
const chrome = spawn(CHROME, [
    `--user-data-dir=${profile}`, ...(process.argv.includes("--headed") ? [] : ["--headless=new"]), "--mute-audio",
    "--no-first-run", "--no-default-browser-check", "--disable-extensions", server.url.href,
], { stdio: "ignore" });

const timer = setTimeout(() => resolve({ error: `no answer within ${TIMEOUT_MS / 1000} s` }), TIMEOUT_MS);
const answer = await promise;
clearTimeout(timer);
const exited = new Promise(done => chrome.once("exit", done));
chrome.kill();
await exited;
await server.stop(true);
try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* Windows can hold a file a moment longer */ }

if (answer.error || !answer.results?.length) {
    console.error(answer.error ?? "no results");
    process.exit(1);
}
const failed = answer.results.filter(({ problems }) => problems.length);
for (const { name, problems } of failed) console.log(`FAIL ${name}\n${problems.map(problem => `     ${problem}`).join("\n")}`);
console.log(`${answer.results.length - failed.length} of ${answer.results.length} cases agree with WebGL2 (${answer.adapter})`);
process.exit(failed.length ? 1 : 0);
