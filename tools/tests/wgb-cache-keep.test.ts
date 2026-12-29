/**
 * What may delete a bundle from browser storage without the player: only a damaged or an
 * outdated download, because the server still has it. A bundle this version does not
 * understand is a good one for a later version, and an imported game has no other copy.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { buildZip } from "@bottleship/formats/wgb/zip-build";
import { MemoryFolder } from "../../src/worker/runtime/filesystem/memory-opfs";
import { WgbCache } from "../../src/worker/runtime/filesystem/wgb-cache";
import { WgbLoader } from "../../src/worker/runtime/filesystem/wgb-loader";

const encode = (text: string) => new TextEncoder().encode(text);
const bundle = (manifest: object = {}) => buildZip(new Map([
    ["manifest.json", encode(JSON.stringify({ entrypoint: "rom/game.exe", ...manifest }))],
    ["rom/game.exe", encode("MZ")],
]));
/** Ends like a ZIP, but the directory it names is not there. */
const damaged = () => bundle().slice(-22);

const internal = WgbCache as unknown as { cacheDir: FileSystemDirectoryHandle | null };
const saved = { cacheDir: internal.cacheDir, fetch: globalThis.fetch, navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator")! };
let folder: MemoryFolder;
let server: Map<string, Uint8Array>;

async function put(name: string, data: Uint8Array | string): Promise<void> {
    const writer = await (await folder.getFileHandle(name, { create: true })).createWritable() as unknown as FileSystemWritableFileStream;
    await writer.write(data as Uint8Array<ArrayBuffer>);
    await writer.close();
}
async function download(name: string, data: Uint8Array): Promise<void> {
    const url = `/apps/${name}`;
    server.set(url, data);
    await put(name, data);
    await WgbCache.storeVersion({ url, size: data.length, etag: `"${data.length}"` });
}
const files = () => [...folder.children.keys()].filter(name => name !== "_cache-lru.json").sort();

beforeEach(() => {
    folder = new MemoryFolder();
    server = new Map();
    internal.cacheDir = folder as unknown as FileSystemDirectoryHandle;
    globalThis.fetch = (async (url: string) => {
        const data = server.get(url);
        return data
            ? new Response(data as Uint8Array<ArrayBuffer>, { headers: { "Content-Length": String(data.length), ETag: `"${data.length}"` } })
            : new Response("<html>", { headers: { "Content-Length": "6", ETag: 'W/"index"' } });
    }) as unknown as typeof fetch;
});
afterEach(() => {
    WgbCache.releaseMountedSource();
    internal.cacheDir = saved.cacheDir;
    globalThis.fetch = saved.fetch;
    Object.defineProperty(globalThis, "navigator", saved.navigator);
});

test("a damaged download is removed, so that it is fetched again", async () => {
    await download("holes.wgb", damaged());
    await download("cut.wgb", bundle().slice(0, 60));
    expect(await WgbLoader.fromCache("/apps/holes.wgb")).toBeNull();
    expect(await WgbLoader.fromCache("/apps/cut.wgb")).toBeNull();
    expect(files()).toEqual([]);
});

test("a bundle that this version does not understand stays", async () => {
    const newer = bundle({ blockIndex: { member: "__wgb/block-index.bin", version: 99 } });
    await download("downloaded.wgb", newer);
    await put("imported.wgb", newer);
    const before = files();
    await expect(WgbLoader.fromCache("/apps/downloaded.wgb")).rejects.toThrow("needs block-index v99");
    await expect(WgbLoader.fromCache("/apps/byo/imported.wgb")).rejects.toThrow("needs block-index v99");
    expect(files()).toEqual(before);
});

test("an imported game is never deleted, whatever happens to it", async () => {
    await put("holes.wgb", damaged());
    await put("cut.wgb", bundle().slice(0, 60));
    await put("good.wgb", bundle());
    const before = files();
    await expect(WgbLoader.fromCache("/apps/byo/holes.wgb")).rejects.toThrow("central directory");
    await expect(WgbLoader.fromCache("/apps/byo/cut.wgb")).rejects.toThrow("EOCD not found");
    // This server answers every unknown path with its index page.
    expect((await WgbLoader.fromCache("/apps/byo/good.wgb"))!.manifest.entrypoint).toBe("rom/game.exe");
    expect(files()).toEqual(before);
});

test("a game on a server does not replace an imported one of the same name", async () => {
    const mine = bundle(), theirs = bundle({ title: "another game" });
    await put("game.wgb", mine);
    server.set("/apps/game.wgb", theirs);
    expect(await WgbLoader.fromCache("/apps/game.wgb")).toBeNull();
    expect(await WgbCache.prepareSparseCache(theirs.length, "game.wgb")).toBeNull();
    expect(await WgbCache.downloadToSyncSource("/apps/game.wgb", () => {})).toBeNull();
    expect(await WgbCache.downloadWithProgress("/apps/game.wgb", () => {})).toEqual(theirs);
    expect(await WgbCache.get("/apps/byo/game.wgb")).toEqual(mine);
    expect(files()).toEqual(["game.wgb"]);
});

test("a full disk costs downloads, not imported games", async () => {
    await download("old.wgb", new Uint8Array(1000));
    await put("half.wgb.sparse", new Uint8Array(500));
    await put("imported.wgb", new Uint8Array(3000));
    // The player opens his own file over a download of the same name.
    await download("mine.wgb", new Uint8Array(2000));
    await WgbCache.mountBlobSync(new File([bundle() as Uint8Array<ArrayBuffer>], "mine.wgb"));
    WgbCache.releaseMountedSource();
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { storage: { estimate: async () => ({ usage: 0, quota: 1000 }) } } });
    expect(await WgbCache.ensureSpaceFor(2500)).toBe(true);
    expect(await WgbCache.ensureSpaceFor(5000)).toBe(false);
    expect(files()).toEqual(["imported.wgb", "mine.wgb"]);
});
