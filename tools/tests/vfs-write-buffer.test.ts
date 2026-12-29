/**
 * Regressions for the overlay write-buffer defects (F6, F7).
 *
 * Both are silent DATA LOSS: a buffered run of guest writes is dropped because the code
 * assumed flushWriteBuffer swaps `memoryBuffer` out synchronously (only true when no
 * flush was already in flight), or because a post-await assignment clobbered bytes
 * appended during the await. Both are driven here with a controllable promise — a gate
 * the test resolves by hand — so the interleaving is exact rather than hoped for.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import type { ZipArchive } from "@bottleship/formats/zip";
import { installFakeOpfs, findFakeByName, type FakeDirHandle } from "./fixtures/fake-opfs";

const GENERIC_READ = 0x80000000;
const GENERIC_WRITE = 0x40000000;
const CREATE_ALWAYS = 2;
const OPEN_EXISTING = 3;
const FILE_BEGIN = 0;

const origNavigator = (globalThis as unknown as { navigator: unknown }).navigator;
afterAll(() => { (globalThis as unknown as { navigator: unknown }).navigator = origNavigator; });

let seq = 0;
async function freshVfs(): Promise<{ vfs: VirtualFileSystem; root: FakeDirHandle; gameId: string }> {
    const root = installFakeOpfs();
    const vfs = new VirtualFileSystem();
    vfs.mountRom(null as unknown as ZipArchive, "rom", new Map());
    const gameId = `test:wb${++seq}`;
    await vfs.initOverlay(gameId);
    return { vfs, root, gameId };
}

/** Files too large for the content cache go through the write buffer; here every file is. */
async function uncachedVfs(): ReturnType<typeof freshVfs> {
    const fresh = await freshVfs();
    (fresh.vfs as unknown as { overlay: { CONTENT_CACHE_MAX_FILE: number } }).overlay.CONTENT_CACHE_MAX_FILE = 0;
    return fresh;
}

/** Reach into the live overlay's writer entry for this path. */
function writerEntry(vfs: VirtualFileSystem, path: string): {
    memoryBuffer: Uint8Array;
    bufferOffset: number;
    flushInFlight: Promise<void> | null;
} | undefined {
    const overlay = (vfs as unknown as { overlay: { writerCache: Map<string, never> } }).overlay;
    return (overlay.writerCache as unknown as Map<string, {
        memoryBuffer: Uint8Array; bufferOffset: number; flushInFlight: Promise<void> | null;
    }>).get(path.toLowerCase());
}

describe("F6 — writeFileSync does not drop a buffered run behind an in-flight flush", () => {
    test("many tiny sequential writes grow geometrically without exposing spare capacity as file data", async () => {
        const { vfs, root } = await uncachedVfs();
        const path = "C:\\Log.txt";
        const h = vfs.openSync(path, GENERIC_WRITE, CREATE_ALWAYS)!;
        const cached = await freshVfs();
        const cachedHandle = cached.vfs.openSync(path, GENERIC_WRITE, CREATE_ALWAYS)!;
        const buffers = new Set<ArrayBufferLike>();
        const cacheBuffers = new Set<ArrayBufferLike>();

        for (let i = 0; i < 128; i++) {
            expect(vfs.writeSync(h, new Uint8Array(64).fill(i))).toBe(64);
            const entry = writerEntry(vfs, path)!;
            buffers.add(entry.memoryBuffer.buffer);
            cached.vfs.writeSync(cachedHandle, new Uint8Array(64).fill(i));
            const overlay = (cached.vfs as unknown as {
                overlay: { contentCache: Map<string, Uint8Array> };
            }).overlay;
            cacheBuffers.add(overlay.contentCache.get(path.toLowerCase())!.buffer);
        }

        const entry = writerEntry(vfs, path)!;
        expect(entry.memoryBuffer.length).toBe(128 * 64);
        expect(buffers.size).toBeLessThan(8);
        expect(cacheBuffers.size).toBeLessThan(8);
        await vfs.flushAll();
        await cached.vfs.flushAll();
        expect(findFakeByName(cached.root, "Log.txt")!.data).toEqual(findFakeByName(root, "Log.txt")!.data);

        const fake = findFakeByName(root, "Log.txt");
        expect(fake).not.toBeNull();
        expect(fake!.data.length).toBe(128 * 64);
        expect(Array.from(fake!.data.subarray(0, 64))).toEqual(new Array(64).fill(0));
        expect(Array.from(fake!.data.subarray(fake!.data.length - 64))).toEqual(new Array(64).fill(127));
    });

    test("a run that stops short of the capacity step persists its logical length, not its capacity", async () => {
        const { vfs, root } = await uncachedVfs();
        const path = "C:\\Short.txt";
        const h = vfs.openSync(path, GENERIC_WRITE, CREATE_ALWAYS)!;

        // 100*64 = 6400 sits inside the 8192-byte capacity step; the 128*64 case above lands
        // ON it, so only this one can tell a view-length write from a whole-buffer one.
        for (let i = 0; i < 100; i++) vfs.writeSync(h, new Uint8Array(64).fill(i));
        const entry = writerEntry(vfs, path)!;
        expect(entry.memoryBuffer.length).toBe(6400);
        expect(entry.memoryBuffer.buffer.byteLength).toBeGreaterThan(6400);

        await vfs.flushAll();
        const fake = findFakeByName(root, "Short.txt");
        expect(fake!.data.length).toBe(6400);
        expect(Array.from(fake!.data.subarray(6400 - 64))).toEqual(new Array(64).fill(99));
    });

    test("a read past the logical end is clamped, never served out of spare capacity", async () => {
        const { vfs } = await freshVfs();
        const path = "C:\\Clamp.bin";
        const h = vfs.openSync(path, GENERIC_WRITE, CREATE_ALWAYS)!;
        for (let i = 0; i < 100; i++) vfs.writeSync(h, new Uint8Array(64).fill(0xab));
        const { contentCache } = (vfs as unknown as { overlay: { contentCache: Map<string, Uint8Array> } }).overlay;
        expect(contentCache.get(path.toLowerCase())!.buffer.byteLength).toBeGreaterThan(6400);

        const r = vfs.openSync(path, GENERIC_READ, OPEN_EXISTING)!;
        vfs.setPosition(r, 6400 - 32, FILE_BEGIN);
        // 1024 requested, 32 real bytes left: the rest is stale capacity, not file data.
        expect(vfs.readSync(r, 1024)!.length).toBe(32);
        vfs.setPosition(r, 6400, FILE_BEGIN);
        expect(vfs.readSync(r, 1024)!.length).toBe(0);
        expect(vfs.getFileSize(path)).toBe(6400);
    });

    test("a write past EOF leaves a sparse gap that reads back as zeros", async () => {
        const { vfs, root } = await freshVfs();
        const path = "C:\\Sparse.bin";
        const h = vfs.openSync(path, GENERIC_WRITE, CREATE_ALWAYS)!;
        vfs.writeSync(h, new Uint8Array([1, 2, 3, 4]));
        vfs.setPosition(h, 4096, FILE_BEGIN);
        vfs.writeSync(h, new Uint8Array([9]));
        await vfs.flushAll();

        const fake = findFakeByName(root, "Sparse.bin");
        expect(fake!.data.length).toBe(4097);
        expect(Array.from(fake!.data.subarray(0, 4))).toEqual([1, 2, 3, 4]);
        expect(fake!.data.subarray(4, 4096).every((b) => b === 0)).toBe(true);
        expect(fake!.data[4096]).toBe(9);
    });

    test("SetEndOfFile shrink then grow does not resurrect the truncated bytes", async () => {
        const { vfs, root } = await freshVfs();
        const path = "C:\\Trunc.bin";
        const h = vfs.openSync(path, GENERIC_WRITE, CREATE_ALWAYS)!;
        vfs.writeSync(h, new Uint8Array(512).fill(0xee));
        await vfs.flushAll();

        await vfs.truncateAt(path, 16);
        expect(vfs.getFileSize(path)).toBe(16);

        const h2 = vfs.openSync(path, GENERIC_WRITE, OPEN_EXISTING)!;
        vfs.setPosition(h2, 16, FILE_BEGIN);
        vfs.writeSync(h2, new Uint8Array(16).fill(0x11));
        await vfs.flushAll();

        const fake = findFakeByName(root, "Trunc.bin");
        expect(fake!.data.length).toBe(32);
        expect(Array.from(fake!.data.subarray(0, 16))).toEqual(new Array(16).fill(0xee));
        expect(Array.from(fake!.data.subarray(16))).toEqual(new Array(16).fill(0x11));
    });

    test("SetEndOfFile right after WriteFile keeps the still-buffered bytes", async () => {
        // A freshly created file, written and then cut at its own length before any flush:
        // the bytes exist only in the writer's memory buffer when the truncate runs.
        // (Rise of Nations saves LoadTiming.xml this way; it came back as 101 zero bytes.)
        const { vfs, root } = await freshVfs();
        const path = "C:\\Saved.xml";
        const h = vfs.openSync(path, GENERIC_WRITE, CREATE_ALWAYS)!;
        const text = new TextEncoder().encode("<?xml version=\"1.0\"?>\r\n<ROOT/>\r\n");
        vfs.writeSync(h, text);
        await vfs.truncateAt(path, text.length);
        await vfs.flushAll();

        const fake = findFakeByName(root, "Saved.xml");
        expect(fake!.data.length).toBe(text.length);
        expect(new TextDecoder().decode(fake!.data)).toBe("<?xml version=\"1.0\"?>\r\n<ROOT/>\r\n");
    });

    test("a scattered write while a flush is in flight keeps the earlier run", async () => {
        const { vfs, root } = await uncachedVfs();
        const h = vfs.openSync("C:\\out.bin", GENERIC_WRITE, CREATE_ALWAYS)!;

        // Run A at offset 0. It is the buffered run that used to be dropped.
        vfs.writeSync(h, new Uint8Array([0xa1, 0xa2, 0xa3, 0xa4]));

        const entry = writerEntry(vfs, "C:\\out.bin")!;
        expect(entry.memoryBuffer.length).toBe(4);

        // Put a flush "in flight" — the state in which the old code's early return left
        // memoryBuffer in place, so the non-sequential write below overwrote it.
        let openGate!: () => void;
        entry.flushInFlight = new Promise<void>((r) => { openGate = () => r(); });

        // Run B at a far offset: non-sequential, so writeFileSync pre-flushes A.
        vfs.setPosition(h, 4096, 0);
        vfs.writeSync(h, new Uint8Array([0xb1, 0xb2]));

        openGate();
        await vfs.flushAll();

        const fake = findFakeByName(root, "out.bin");
        expect(fake).not.toBeNull();
        // Both runs must have reached the file.
        expect(Array.from(fake!.data.subarray(0, 4))).toEqual([0xa1, 0xa2, 0xa3, 0xa4]);
        expect(Array.from(fake!.data.subarray(4096, 4098))).toEqual([0xb1, 0xb2]);
    });

    test("the timer-driven flush path keeps a run written while it is committing", async () => {
        const { vfs, root } = await uncachedVfs();
        const h = vfs.openSync("C:\\timer.bin", GENERIC_WRITE, CREATE_ALWAYS)!;

        vfs.writeSync(h, new Uint8Array([1, 2, 3, 4]));
        const entry = writerEntry(vfs, "C:\\timer.bin")!;

        // The 50ms buffer timer fires and starts committing...
        const committing = (vfs as unknown as {
            overlay: { flushWriteBuffer(e: unknown): Promise<void> };
        }).overlay.flushWriteBuffer(entry);
        // ...and the guest keeps writing, sequentially, while it runs.
        vfs.writeSync(h, new Uint8Array([5, 6]));
        await committing;
        await vfs.flushAll();

        const fake = findFakeByName(root, "timer.bin");
        expect(Array.from(fake!.data.subarray(0, 6))).toEqual([1, 2, 3, 4, 5, 6]);
    });
});

describe("F7 — writeFile does not clear bytes appended during its awaits", () => {
    test("a sync write landing during an async write's awaits survives", async () => {
        const { vfs, root } = await freshVfs();
        const h = vfs.openSync("C:\\mixed.bin", GENERIC_WRITE, CREATE_ALWAYS)!;

        // A large async write (past the 256KB buffer threshold) takes the writer path
        // whose awaits used to be followed by `memoryBuffer = new Uint8Array(0)`.
        const big = new Uint8Array(300 * 1024).fill(0x77);
        const writing = vfs.write(h, big);

        // While it is in flight, a small sequential write is buffered.
        const tail = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
        vfs.setPosition(h, big.length, 0);
        vfs.writeSync(h, tail);

        await writing;
        await vfs.flushAll();

        const fake = findFakeByName(root, "mixed.bin");
        expect(fake).not.toBeNull();
        expect(fake!.data.length).toBe(big.length + tail.length);
        expect(Array.from(fake!.data.subarray(big.length))).toEqual([0xde, 0xad, 0xbe, 0xef]);
    });
});

for (const size of [2, 4, 8]) {
    test(`buffered data below EOF survives setting size ${size} and reopening`, async () => {
        const { vfs, root, gameId } = await freshVfs();
        const path = "C:\\Keep.bin";
        const h = vfs.openSync(path, GENERIC_WRITE, CREATE_ALWAYS)!;
        vfs.writeSync(h, new Uint8Array([1, 2, 3, 4]));
        await vfs.truncateAt(path, size);
        expect(vfs.getFileSize(path)).toBe(size);
        await vfs.flushFile(path);
        const file = findFakeByName(root, "Keep.bin")!;
        expect(file.data.length).toBe(size);
        expect([...file.data.subarray(0, Math.min(size, 4))]).toEqual([1, 2, 3, 4].slice(0, size));
        const reopened = new VirtualFileSystem();
        reopened.mountRom(null as unknown as ZipArchive, "rom", new Map());
        await reopened.initOverlay(gameId);
        await reopened.ensureOverlayIndex();
        const input = await reopened.open(path, GENERIC_READ, OPEN_EXISTING);
        expect(input).not.toBeNull();
        expect([...(await reopened.read(input!, size)).subarray(0, Math.min(size, 4))]).toEqual([1, 2, 3, 4].slice(0, size));
    });
}

test("a failed buffer flush rejects SetEndOfFile before committing a truncate", async () => {
    const { vfs, root } = await uncachedVfs();
    const path = "C:\\Failure.bin";
    const h = vfs.openSync(path, GENERIC_WRITE, CREATE_ALWAYS)!;
    vfs.writeSync(h, new Uint8Array([1, 2, 3, 4]));
    await vfs.flushAll();
    const next = vfs.openSync(path, GENERIC_WRITE, OPEN_EXISTING)!;
    vfs.writeSync(next, new Uint8Array([9, 9]));
    const entry = writerEntry(vfs, path)! as unknown as { writer: unknown; memoryBuffer: Uint8Array };
    let closed = false;
    entry.writer = {
        seek: async () => { throw new Error("write refused"); },
        close: async () => { closed = true; },
    };
    await expect(vfs.truncateAt(path, 2)).rejects.toThrow("write refused");
    expect([...findFakeByName(root, "Failure.bin")!.data]).toEqual([1, 2, 3, 4]);
    expect(closed).toBe(false);
    // Retire the injected writer before its cleanup timer can run.
    const overlay = (vfs as any).overlay;
    overlay.writerCache.delete(path.toLowerCase());
});

test("SetEndOfFile leaves the file on disk alone until its new content is complete", async () => {
    const { vfs: first, root, gameId } = await freshVfs();
    const path = "C:\\Settings.dat";
    first.writeSync(first.openSync(path, GENERIC_WRITE, CREATE_ALWAYS)!, new Uint8Array(100).fill(1));
    await first.flushAll();
    const vfs = new VirtualFileSystem();
    vfs.mountRom(null as unknown as ZipArchive, "rom", new Map());
    await vfs.initOverlay(gameId);
    await vfs.ensureOverlayIndex();
    const h = vfs.openSync(path, GENERIC_WRITE, OPEN_EXISTING)!;
    await vfs.truncateAt(path, 0);
    vfs.writeSync(h, new Uint8Array(50).fill(2));
    expect(findFakeByName(root, "Settings.dat")!.data).toEqual(new Uint8Array(100).fill(1));
    vfs.holdFlush(path);
    await vfs.flushAll();
    expect(findFakeByName(root, "Settings.dat")!.data).toEqual(new Uint8Array(50).fill(2));
});
