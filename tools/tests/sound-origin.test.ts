/** Every sound and every failed sound reaches the page with the API and the file it belongs to. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..");
/** host-audio.ts posts them, the page receives them, SessionWorker replays them for a new page. */
const OWNERS = new Set(["src/worker/core/audio/host-audio.ts", "src/app/App.tsx", "src/app/session-worker.ts"]);
const RAW_POST = /["'`]audio_(?:register|play_encoded|play|origin|failure)["'`]/;

function rawPosts(files: Iterable<[string, string]>): string[] {
    const found: string[] = [];
    for (const [file, text] of files) {
        if (OWNERS.has(file)) continue;
        text.split("\n").forEach((line, i) => { if (RAW_POST.test(line)) found.push(`${file}:${i + 1}`); });
    }
    return found;
}

describe("sound posts go through host-audio.ts", () => {
    test("no module posts sound by itself", () => {
        const files = [...new Bun.Glob("src/**/*.{ts,tsx}").scanSync({ cwd: root })].map(f => f.replaceAll("\\", "/"));
        expect(files.length).toBeGreaterThan(300);
        expect(rawPosts(files.map(file => [file, readFileSync(join(root, file), "utf8")]))).toEqual([]);
    });

    test("the scan sees a module that does", () => {
        expect(rawPosts([
            ["src/worker/modules/new-api.ts", 'const a = 1;\nself.postMessage({ type: "audio_register", payload: { id, sab } });'],
            ["src/worker/modules/other.ts", "self.postMessage({ type: 'audio_play_encoded' });\nself.postMessage({ type: 'audio_stop' });"],
        ])).toEqual(["src/worker/modules/new-api.ts:2", "src/worker/modules/other.ts:1"]);
    });
});
