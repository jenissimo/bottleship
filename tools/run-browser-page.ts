/**
 * Runs one bundled page in a Chrome of its own and returns the JSON that the page posts to
 * `/result`. The page is served from a free port and the profile is thrown away afterwards. A page
 * that takes long posts what it is at to `/progress`: only silence ends the wait, not a slow machine.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = process.env.BS_CHROME ?? (process.platform === "win32" ? "C:/Program Files/Google/Chrome/Application/chrome.exe"
    : process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "google-chrome");

/** Worker modules create shared memory, which only an isolated page has. */
const ISOLATED = { "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp" };

/** A page that fails while it loads must say so, or only the timeout would. */
const REPORT_FAILURE = `for (const type of ["error", "unhandledrejection"]) addEventListener(type, ({ message, error, reason }) =>
    fetch("/result", { method: "POST", body: JSON.stringify({ error: String((error ?? reason)?.stack ?? message) }) }));`

/** `timeoutMs`: the longest without a word from the page. */
export interface PageOptions { timeoutMs?: number; headed?: boolean; title?: string }

export async function runBrowserPage<T>(entrypoint: string, { timeoutMs = 90_000, headed = false, title = "page" }: PageOptions = {}): Promise<T | { error: string }> {
    if (process.platform !== "linux" && !existsSync(CHROME)) return { error: `no Chrome at ${CHROME}; set BS_CHROME` };
    const build = await Bun.build({ entrypoints: [entrypoint], target: "browser", define: { "import.meta.env": "{}" } });
    if (!build.success) return { error: build.logs.join("\n") };
    const script = await build.outputs[0].text();

    const { promise, resolve } = Promise.withResolvers<T | { error: string }>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = (last?: string): void => {
        clearTimeout(timer);
        timer = setTimeout(() => resolve({ error: `no answer within ${timeoutMs / 1000} s${last ? ` from "${last}"` : ""}` }), timeoutMs);
    };
    const server = Bun.serve({
        port: 0,
        hostname: "localhost",
        async fetch(request) {
            const { pathname } = new URL(request.url);
            if (pathname === "/result") {
                resolve(await request.json() as T);
                return new Response();
            }
            if (pathname === "/progress") {
                wait(await request.text());
                return new Response();
            }
            if (pathname === "/page.js") return new Response(script, { headers: { ...ISOLATED, "content-type": "text/javascript" } });
            if (pathname !== "/") return new Response(null, { status: 404 });
            return new Response(`<!doctype html><title>${title}</title><script>${REPORT_FAILURE}</script><script type=module src=/page.js></script>`, { headers: { ...ISOLATED, "content-type": "text/html" } });
        },
    });
    const profile = mkdtempSync(join(tmpdir(), "bottleship-page-"));
    const chrome = spawn(CHROME, [
        `--user-data-dir=${profile}`, ...(headed ? [] : ["--headless=new"]), "--mute-audio",
        "--no-first-run", "--no-default-browser-check", "--disable-extensions", server.url.href,
    ], { stdio: "ignore" });
    wait();
    const answer = await promise;
    clearTimeout(timer);
    const exited = new Promise(done => chrome.once("exit", done));
    chrome.kill();
    await exited;
    await server.stop(true);
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* Windows can hold a file a moment longer */ }
    return answer;
}

interface Answer { adapter: string; results: { name: string; problems: string[] }[] }

/** Runs a page of comparisons with WebGL2, prints what differs and ends the process. */
export async function reportComparison(entrypoint: string, unit: string): Promise<never> {
    const answer = await runBrowserPage<Answer>(entrypoint, { headed: process.argv.includes("--headed") });
    if ("error" in answer || !answer.results.length) {
        console.error("error" in answer ? answer.error : "no results");
        process.exit(1);
    }
    const failed = answer.results.filter(({ problems }) => problems.length);
    for (const { name, problems } of failed) console.log(`FAIL ${name}\n${problems.map(problem => `     ${problem}`).join("\n")}`);
    console.log(`${answer.results.length - failed.length} of ${answer.results.length} ${unit} agree with WebGL2 (${answer.adapter})`);
    process.exit(failed.length ? 1 : 0);
}
