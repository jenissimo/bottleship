import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { useProcessTestTimeout } from "./helpers/process-test-timeout";
useProcessTestTimeout();

const SERVER = process.env.SERVER_UNDER_TEST ?? path.resolve(import.meta.dir, "../../deploy/server.ts");
const root = mkdtempSync(path.join(tmpdir(), "bs-server-"));
const dist = path.join(root, "dist");
const apps = path.join(root, "apps");
const outside = path.join(root, "outside.txt");

const canSymlink = (() => {
    const target = path.join(root, "link-target"), link = path.join(root, "link-probe");
    writeFileSync(target, "probe");
    try { symlinkSync(target, link); return true; }
    catch (error) {
        if (!["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        return false;
    } finally { rmSync(link, { force: true }); rmSync(target, { force: true }); }
})();

beforeAll(() => {
    mkdirSync(path.join(dist, "assets"), { recursive: true });
    mkdirSync(apps, { recursive: true });
    writeFileSync(path.join(dist, "index.html"), "<!doctype html><title>x</title>");
    writeFileSync(path.join(dist, "assets", "app.js"), "export {}");
    writeFileSync(path.join(dist, "core.wasm"), new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
    writeFileSync(path.join(dist, "manifest.webmanifest"), "{}");
    writeFileSync(path.join(apps, "ok.wgb"), new Uint8Array(4096).fill(7));
    writeFileSync(path.join(apps, "page.html"), "<script>alert(1)</script>");
    writeFileSync(path.join(apps, "notes.txt"), "not a bundle");
    writeFileSync(outside, "secret");
    if (canSymlink) symlinkSync(outside, path.join(apps, "escape.wgb"));
    if (canSymlink) symlinkSync(path.join(apps, "ok.wgb"), path.join(apps, "alias.wgb"));
    if (canSymlink) symlinkSync(path.join(apps, "page.html"), path.join(apps, "htmllink.wgb"));
    mkdirSync(path.join(apps, "dir.wgb"));
});

/** Raw request line, so the client cannot normalise the path before it is sent. */
async function rawStatus(base: string, rawPath: string): Promise<number> {
    const url = new URL(base);
    return await new Promise<number>((resolve, reject) => {
        let buf = "";
        void Bun.connect({
            hostname: url.hostname, port: Number(url.port),
            socket: {
                open(sock) { sock.write(`GET ${rawPath} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`); },
                data(_s, d) { buf += d.toString(); },
                close() { resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(buf)?.[1] ?? 0)); },
                error(_s, e) { reject(e); },
            },
        });
    });
}

interface Running { base: string; stop(): Promise<void> }
const running: Running[] = [];

/** The port the server names once it listens. Its output is read to the end, so it never writes into a closed pipe. */
function portOf(output: ReadableStream<Uint8Array>): Promise<string> {
    return new Promise((resolve, reject) => {
        void (async () => {
            let text = "";
            const decoder = new TextDecoder();
            for await (const bytes of output) {
                text += decoder.decode(bytes, { stream: true });
                const port = /^Serving .*:(\d+)\s*$/m.exec(text)?.[1];
                if (port) resolve(port);
            }
            reject(new Error("the server ended before it listened"));
        })();
    });
}

async function start(env: Record<string, string> = {}): Promise<Running> {
    const proc = Bun.spawn(["bun", SERVER], {
        env: { ...process.env, PORT: "0", BS_DIST_DIR: dist, BS_APPS_DIR: apps, ...env },
        stdout: "pipe", stderr: "ignore",
    });
    const port = await portOf(proc.stdout);
    const base = `http://127.0.0.1:${port}`;
    const r = { base, stop: async () => { proc.kill(); await proc.exited; } };
    running.push(r);
    return r;
}
afterAll(async () => { try { for (const r of running) await r.stop(); } finally { rmSync(root, { recursive: true, force: true }); } });

describe("/apps", () => {
    test("serves a bundle, inert if opened as a page, with Range", async () => {
        const { base } = await start();
        const r = await fetch(base + "/apps/ok.wgb");
        expect(r.status).toBe(200);
        expect((await r.arrayBuffer()).byteLength).toBe(4096);
        expect(r.headers.get("content-disposition")).toBe("attachment");
        expect(r.headers.get("content-security-policy")).toBe("sandbox");
        const part = await fetch(base + "/apps/ok.wgb", { headers: { Range: "bytes=10-19" } });
        expect(part.status).toBe(206);
        expect((await part.arrayBuffer()).byteLength).toBe(10);
        expect(part.headers.get("x-content-type-options")).toBe("nosniff");
    });
    test("only .wgb files: planted HTML and other types are not served", async () => {
        const { base } = await start();
        expect((await fetch(base + "/apps/page.html")).status).toBe(404);
        expect((await fetch(base + "/apps/notes.txt")).status).toBe(404);
    });
    test.skipIf(!canSymlink)("a symlink out of the folder is not followed; one inside is", async () => {
        const { base } = await start();
        const esc = await fetch(base + "/apps/escape.wgb");
        expect(esc.status).toBe(404);
        expect(await esc.text()).not.toContain("secret");
        expect((await fetch(base + "/apps/alias.wgb")).status).toBe(200);
    });
    test("a directory named *.wgb is not a bundle, and traversal is refused", async () => {
        const { base } = await start();
        expect((await fetch(base + "/apps/dir.wgb")).status).toBe(404);
        for (const p of ["/apps/../outside.txt", "/apps/%2e%2e/outside.txt", "/apps/..%2foutside.txt", "/apps/%2e%2e%2foutside.txt"]) {
            const status = await rawStatus(base, p);
            expect(status).toBeGreaterThanOrEqual(400);
        }
    });
    test("an encoded /apps prefix gets the same treatment as the plain one", async () => {
        const { base } = await start();
        const r = await fetch(base + "/%61pps/ok.wgb");
        expect(r.status).toBe(200);
        expect(r.headers.get("content-security-policy")).toBe("sandbox");
        expect(r.headers.get("content-disposition")).toBe("attachment");
    });
    test.skipIf(!canSymlink)("a link named .wgb that points at another file type is not served, however it is requested", async () => {
        const { base } = await start();
        for (const p of ["/apps/htmllink.wgb", "/%61pps/htmllink.wgb"]) {
            const r = await fetch(base + p);
            expect(r.status).toBe(404);
            expect(await r.text()).not.toContain("<script>");
        }
    });
    test("bundles are always application/octet-stream", async () => {
        const { base } = await start();
        expect((await fetch(base + "/apps/ok.wgb")).headers.get("content-type")).toBe("application/octet-stream");
    });
    test("a missing apps folder stops the server with a clear message instead of a stack trace", async () => {
        const proc = Bun.spawn(["bun", SERVER], { env: { ...process.env, PORT: "0", BS_DIST_DIR: dist, BS_APPS_DIR: path.join(root, "nope") }, stdout: "ignore", stderr: "pipe" });
        expect(await proc.exited).toBe(1);
        expect(await new Response(proc.stderr).text()).toContain("does not exist or cannot be read");
    });
});
