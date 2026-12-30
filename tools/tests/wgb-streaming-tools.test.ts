import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { BufferSource, ZipArchive } from "@bottleship/formats/zip";
import { diskWgbEtag, wgbEtag } from "../../deploy/wgb-etag";
import { WgbCache } from "../../src/worker/runtime/filesystem/wgb-cache";
import { FakeDirHandle } from "./fixtures/fake-opfs";
import { readBundleHotCode, readBundleShaders } from "../../src/worker/runtime/filesystem/wgb-loader";
import { decodeHotLists, encodeHotLists } from "../../src/worker/wwt/hot-list";
import {
    contentKey, joinBytes, parseLibrary, pipelineFrame, serializeLibrary, textFrame,
} from "../../src/worker/backends/webgpu/shared/pipeline-library-file";
import { deflate } from "../../src/worker/savestate/chunk-store";
import { ZipStoreWriter } from "../internal/zip-store-writer";
import { useProcessTestTimeout } from "./helpers/process-test-timeout";
useProcessTestTimeout();

function fixture(): string {
    const logs = resolve("logs"); mkdirSync(logs, { recursive: true });
    return mkdtempSync(join(logs, "runtime-io-tools-"));
}
function cleanup(root: string): void {
    if (!resolve(root).startsWith(resolve("logs") + sep)) throw new Error("Fixture outside logs");
    rmSync(root, { recursive: true, force: true });
}

test("add-dir replaces Windows-spelled entries without creating path aliases", async () => {
    const root = fixture(), archivePath = join(root, "assets.wgb"), assets = join(root, "assets");
    mkdirSync(assets);
    const writer = new ZipStoreWriter(archivePath);
    writer.addBuffer("Assets\\Texture.bmp", Buffer.from("old"));
    writer.finish();
    writeFileSync(join(assets, "texture.bmp"), "replacement");
    try {
        for (let i = 0; i < 2; i++) {
            const child = Bun.spawn(["bun", "tools/wgb.ts", "add-dir", archivePath, "assets", assets], { stdout: "pipe", stderr: "pipe" });
            const [code, , stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
            expect(code, stderr).toBe(0);
            const zip = new ZipArchive(new BufferSource(new Uint8Array(await Bun.file(archivePath).arrayBuffer())));
            await zip.init();
            expect(zip.listEntries()).toHaveLength(1);
            const entry = zip.listEntries()[0]!;
            expect(new TextDecoder().decode(await zip.readEntry(entry))).toBe("replacement");
        }
    } finally { cleanup(root); }
});

async function openBundle(path: string): Promise<ZipArchive> {
    const zip = new ZipArchive(new BufferSource(new Uint8Array(await Bun.file(path).arrayBuffer())));
    await zip.init();
    return zip;
}

test("wgb.ts shaders adds recorded lists to what the bundle has", async () => {
    const root = fixture(), bundle = join(root, "game.wgb");
    const list = async (name: string, ...shaders: string[]) => {
        const texts = await Promise.all(["{}", ...shaders].map(async (text) => [contentKey(text), await deflate(new TextEncoder().encode(text))] as const));
        const specs = texts.slice(1).map(([vertex]) => JSON.stringify({ api: "d3d9", program: texts[0]![0], vertex, fragment: null, state: {} }));
        writeFileSync(join(root, name), joinBytes([
            serializeLibrary({ texts: new Map(), pipelines: new Map() }), ...texts.map((text) => textFrame(...text)), ...specs.map(pipelineFrame)]));
        return join(root, name);
    };
    const run = async (...args: string[]) => {
        const child = Bun.spawn(["bun", "tools/wgb.ts", "shaders", bundle, ...args], { stdout: "pipe", stderr: "pipe" });
        const [code, out] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
        return { code, out };
    };
    const writer = new ZipStoreWriter(bundle);
    writer.addBuffer("manifest.json", Buffer.from("{}"));
    writer.addBuffer("rom/game.exe", Buffer.from("MZ"));
    writer.finish();
    try {
        expect((await run()).out).toContain("no shader list");
        expect(await readBundleShaders(await openBundle(bundle))).toBeNull();
        expect((await run(await list("menu.bin", "a", "b"))).out).toContain("2 of them new");
        expect((await run(await list("level.bin", "b", "c"), join(root, "menu.bin"))).out).toContain("1 of them new");
        expect((await run(join(root, "level.bin"))).out).toContain("nothing new: 3 pipelines");
        writeFileSync(join(root, "other.bin"), "MZ");
        expect((await run(join(root, "other.bin"))).code).not.toBe(0);
        expect((await run()).out).toContain("3 pipelines");

        const zip = await openBundle(bundle);
        expect(zip.listEntries().map((entry) => entry.name).sort()).toEqual(["manifest.json", "rom/game.exe", "wgb-shaders.bin"]);
        const image = parseLibrary((await readBundleShaders(zip))!);
        expect(image).toMatchObject({ damaged: false });
        expect([image.pipelines.size, image.texts.size]).toEqual([3, 4]);
    } finally { cleanup(root); }
});

test("wgb.ts hot-code adds recorded lists to what the bundle has and names their programs", async () => {
    const root = fixture(), bundle = join(root, "game.wgb"), digest = (text: string) => createHash("sha256").update(text).digest("hex");
    const list = (name: string, program: string, ...rows: number[]) => {
        writeFileSync(join(root, name), encodeHotLists(new Map([[digest(program), { images: ["a".repeat(64)], functions: Uint32Array.from(rows), calls: new Uint32Array() }]])));
        return join(root, name);
    };
    const run = async (...args: string[]) => {
        const child = Bun.spawn(["bun", "tools/wgb.ts", "hot-code", bundle, ...args], { stdout: "pipe", stderr: "pipe" });
        const [code, out] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
        return { code, out };
    };
    const inBundle = async () => {
        const bytes = await readBundleHotCode(await openBundle(bundle));
        return bytes && [...decodeHotLists(bytes)!].map(([program, { functions }]) => [program, [...functions]]);
    };
    const writer = new ZipStoreWriter(bundle);
    writer.addBuffer("manifest.json", Buffer.from("{}"));
    writer.addBuffer("rom/Game.exe", Buffer.from("MZ game"));
    writer.finish();
    try {
        expect((await run()).out).toContain("no list of hot code");
        expect(await inBundle()).toBeNull();
        expect((await run(list("menu.bin", "MZ game", 0, 0x100, 80))).out).toContain("rom/Game.exe: 1 places in 1 files");
        expect((await run(list("level.bin", "MZ game", 0, 0x200, 60, 0, 0x100, 20), list("tool.bin", "MZ tool", 0, 0x300, 5))).out).toContain("not an .exe of this bundle");
        expect(await inBundle()).toEqual([[digest("MZ game"), [0, 0x100, 50, 0, 0x200, 30]], [digest("MZ tool"), [0, 0x300, 5]]]);
        writeFileSync(join(root, "other.bin"), "MZ");
        expect((await run("--replace", join(root, "other.bin"))).code).not.toBe(0);
        expect((await run("--replace", join(root, "level.bin"))).code).toBe(0);
        expect(await inBundle()).toEqual([[digest("MZ game"), [0, 0x200, 60, 0, 0x100, 20]]]);
    } finally { cleanup(root); }
});

test("local WGB ETags coalesce probes and detect a same-size rewrite", async () => {
    const root = fixture(), path = join(root, "test.wgb");
    try {
        writeFileSync(path, "abcd");
        const expected = `"${createHash("sha256").update("abcd").digest("hex")}"`;
        expect(await Promise.all([wgbEtag(path), wgbEtag(path)])).toEqual([expected, expected]);
        writeFileSync(path, "wxyz");
        utimesSync(path, new Date(), new Date(Date.now() + 1000));
        expect(await wgbEtag(path)).toBe(`"${createHash("sha256").update("wxyz").digest("hex")}"`);
    } finally { cleanup(root); }
});

test("disk-route WGB ETags are strong metadata stamps that never read the content", async () => {
    const root = fixture(), path = join(root, "test.wgb");
    try {
        writeFileSync(path, "abcd");
        const first = await diskWgbEtag(path);
        expect(first).toMatch(/^"disk-[0-9a-f]+-[0-9a-f]+-[0-9a-f]+"$/);
        expect(first).not.toBe(`"${createHash("sha256").update("abcd").digest("hex")}"`);
        expect(await diskWgbEtag(path)).toBe(first);
        // A same-size rewrite is caught through mtime, exactly what the I/O worker's pin needs.
        writeFileSync(path, "wxyz");
        utimesSync(path, new Date(), new Date(Date.now() + 1000));
        const rewritten = await diskWgbEtag(path);
        expect(rewritten).not.toBe(first);
        // ctime-only changes (attributes) keep the validator: the bytes did not change.
        chmodSync(path, 0o444); chmodSync(path, 0o666);
        expect(await diskWgbEtag(path)).toBe(rewritten);
    } finally { cleanup(root); }
});

test("both dev disk routes use the metadata ETag; only the deploy stand hashes content", () => {
    const read = (p: string) => readFileSync(resolve(p), "utf8");
    for (const route of ["tools/dev-sidecar/dev-sidecar.ts", "vite.config.ts"]) {
        expect(read(route), route).toContain("await diskWgbEtag(");
        expect(read(route), route).not.toMatch(/\bawait wgbEtag\(/);
    }
    expect(read("deploy/server.ts")).toMatch(/\bawait wgbEtag\(/);
});

test("an old full cache is rejected even when another tab prevents its removal", async () => {
    const directory = new FakeDirHandle("cache");
    const file = await directory.getFileHandle("locked.wgb", { create: true });
    file.file.data = new Uint8Array(32);
    new DataView(file.file.data.buffer).setUint32(10, 0x06054b50, true);
    const metadata = await directory.getFileHandle("locked.wgb.version.json", { create: true });
    metadata.file.data = new TextEncoder().encode(JSON.stringify({ url: "/apps/locked.wgb", size: 32, etag: '"old"' }));
    directory.removeEntry = async () => { throw new Error("reader held by another tab"); };
    const internal = WgbCache as unknown as { cacheDir: FileSystemDirectoryHandle | null };
    const previousDir = internal.cacheDir, originalFetch = globalThis.fetch;
    internal.cacheDir = directory as unknown as FileSystemDirectoryHandle;
    globalThis.fetch = (async () => new Response(null, { headers: { "Content-Length": "32", ETag: '"new"' } })) as typeof fetch;
    try { expect(await WgbCache.openSyncSourceForUrl("/apps/locked.wgb")).toBeNull(); }
    finally { WgbCache.releaseMountedSource(); internal.cacheDir = previousDir; globalThis.fetch = originalFetch; }
});

test("make-wgb applies filename order and emits a content-addressed copy", async () => {
    const root = fixture(), game = join(root, "game"), output = join(root, "example.wgb"), profile = join(root, "example.wgb.profile");
    mkdirSync(game);
    for (const name of ["a.bin", "b.bin", "game.exe"]) writeFileSync(join(game, name), name);
    writeFileSync(profile, JSON.stringify({ version: 1, size: 1000, granuleBytes: 65536, accesses: [],
        files: [{ entryName: "rom/b.bin", ms: 0, phase: "loading" }, { entryName: "rom/game.exe", ms: 1, phase: "loading" }] }));
    try {
        const process = Bun.spawn(["bun", "tools/make-wgb.ts", game, output, "--install-dir", "C:\\", "--game-id", "app:io-fixture",
            "--order", profile, "--content-addressed"], { stdout: "pipe", stderr: "pipe" });
        const [code, stdout, stderr] = await Promise.all([process.exited, new Response(process.stdout).text(), new Response(process.stderr).text()]);
        expect(code, stderr).toBe(0);
        const bytes = new Uint8Array(await Bun.file(output).arrayBuffer());
        const archive = new ZipArchive(new BufferSource(bytes)); await archive.init();
        expect(archive.listEntries().map(e => e.name)).toEqual(["manifest.json", "registry.json", "rom/b.bin", "rom/game.exe", "rom/a.bin"]);
        const hash = createHash("sha256").update(bytes).digest("hex");
        const immutable = join(root, `example.${hash}.wgb`);
        expect(stdout).toContain(basename(immutable));
        expect(new Uint8Array(await Bun.file(immutable).arrayBuffer())).toEqual(bytes);
    } finally { cleanup(root); }
});
