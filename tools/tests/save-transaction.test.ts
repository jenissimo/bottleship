/**
 * A game replaces its save in several steps: it renames the old one, deletes an older one and
 * writes the new one. Whatever moment the tab is closed at, the next start has to find either
 * everything as it was before or everything as the game left it.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ZipArchive } from "@bottleship/formats/zip";
import { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import { FakeDirHandle, FakeFileHandle, findFakeByName, installFakeOpfs } from "./fixtures/fake-opfs";
import { collectPersistentFiles } from "../../src/worker/runtime/filesystem/save-export";
import { recordCrashPoints, restoreCrashPoint } from "./fixtures/opfs-crash";
import { fileCalls } from "./helpers/file-calls";

const saved = { navigator: globalThis.navigator };
const program = fileCalls(), { call } = program;
const GENERIC_READ = 0x80000000, GENERIC_WRITE = 0x40000000, CREATE_ALWAYS = 2, OPEN_EXISTING = 3;
const settle = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

let vfs: VirtualFileSystem;
let root: FakeDirHandle;
let mounts: VirtualFileSystem[] = [];

async function mount(): Promise<VirtualFileSystem> {
    const next = new VirtualFileSystem();
    next.mountRom(null as unknown as ZipArchive, "rom", new Map());
    await next.initOverlay("test:save-transaction");
    await next.ensureOverlayIndex();
    mounts.push(next);
    return next;
}
const win = {
    async open(name: string): Promise<number> {
        const handle = await call("CreateFileA", program.from(`C:\\${name}`), GENERIC_WRITE, 0, 0, CREATE_ALWAYS, 0x80, 0);
        expect(handle).not.toBe(0xffffffff);
        return handle;
    },
    async write(handle: number, byte: number, bytes: number): Promise<void> {
        expect(await program.write(handle, new Uint8Array(bytes).fill(byte))).toBe(1);
    },
    close: (handle: number) => call("CloseHandle", handle),
    async save(name: string, byte: number, bytes: number, piece = 4096): Promise<void> {
        const handle = await win.open(name);
        for (let at = 0; at < bytes; at += piece) await win.write(handle, byte, Math.min(piece, bytes - at));
        await win.close(handle);
    },
    async move(from: string, to: string): Promise<void> {
        expect(await call("MoveFileA", program.from(`C:\\${from}`), program.to(`C:\\${to}`))).toBe(1);
    },
    async remove(name: string): Promise<void> { expect(await call("DeleteFileA", program.from(`C:\\${name}`))).toBe(1); },
};

/** Every file with its size and content, as `name:size:byte`; a file that is not uniform is `torn`. */
async function files(of: VirtualFileSystem): Promise<string[]> {
    const out: string[] = [];
    for (const { name, kind } of await of.listDirectory("C:\\")) {
        if (kind !== "file") continue;
        const path = `C:\\${name}`, size = of.getFileSize(path);
        const bytes = await of.read((await of.open(path, GENERIC_READ, OPEN_EXISTING))!, size);
        const whole = bytes.length === size && bytes.every(b => b === bytes[0]);
        out.push(`${name}:${size}:${whole ? bytes[0] ?? "empty" : "torn"}`);
    }
    return out.sort();
}
function attach(next: VirtualFileSystem): void {
    vfs = next;
    program.attach(next);
}

beforeEach(async () => {
    root = installFakeOpfs();
    attach(await mount());
});
afterEach(async () => {
    mounts = [];
});
afterAll(() => {
    (globalThis as any).navigator = saved.navigator;
});

/** `early`: a new file that may land first, as long as it is whole. */
interface Save { early?: string; before: Array<[string, number, number]>; steps: Array<() => Promise<unknown>>; }
const BIG = 300_000;
const saves: Record<string, Save> = {
    "the old save is renamed before the new one is written": {
        before: [["Quick.sav", 1, BIG], ["OldQuick.sav", 9, BIG], ["Save.ini", 1, 40]],
        steps: [
            () => win.save("Save.ini", 2, 44),
            () => win.remove("OldQuick.sav"),
            () => win.move("Quick.sav", "OldQuick.sav"),
            () => win.save("Quick.sav", 2, BIG + 10),
        ],
    },
    "the first save of its kind": {
        before: [["Save.ini", 1, 40]],
        steps: [() => win.save("Save.ini", 2, 44), () => win.save("Quick.sav", 2, BIG)],
    },
    "the new save is written under another name and takes the place of the old one": {
        before: [["Quick.sav", 1, BIG]],
        steps: [
            () => win.save("Quick.tmp", 2, BIG + 10),
            () => win.remove("Quick.sav"),
            () => win.move("Quick.tmp", "Quick.sav"),
        ],
    },
    "the same with a name that is not temporary": {
        early: "Quick.new:300010:2",
        before: [["Quick.sav", 1, BIG]],
        steps: [
            () => win.save("Quick.new", 2, BIG + 10),
            () => win.remove("Quick.sav"),
            () => win.move("Quick.new", "Quick.sav"),
        ],
    },
    "several files are overwritten": {
        before: [["a.dat", 1, 5000], ["b.dat", 1, BIG], ["c.dat", 1, 10]],
        steps: [() => win.save("a.dat", 2, 4000), () => win.save("b.dat", 2, 100), () => win.save("c.dat", 2, BIG)],
    },
    "the name comes back in another spelling": {
        before: [["QUICK.SAV", 1, BIG]],
        steps: [() => win.remove("QUICK.SAV"), () => win.save("Quick.sav", 2, BIG)],
    },
    "only a deletion": { before: [["a.dat", 1, 10], ["b.dat", 1, 10]], steps: [() => win.remove("a.dat")] },
};

describe("the tab is closed at any moment", () => {
    for (const [title, { before, steps, early }] of Object.entries(saves)) for (const pause of [0, 200]) {
        test(`${title}, ${pause} ms between the steps`, async () => {
            for (const [name, byte, bytes] of before) await win.save(name, byte, bytes);
            await vfs.flushAll();
            attach(await mount());
            const old = await files(vfs);
            const recorder = recordCrashPoints(root);
            let current: string[];
            try {
                for (const step of steps) {
                    await step();
                    await settle(pause);
                }
                current = await files(vfs);
                await settle(1500);
            } finally { recorder.stop(); }
            expect(current).not.toEqual(old);
            let switched = false;
            for (const point of recorder.points) {
                restoreCrashPoint(point);
                const found = (await files(await mount())).filter(file => file !== early);
                if (found.join() === current.join()) switched = true;
                expect([point.after, found]).toEqual([point.after, switched ? current : old]);
            }
            expect(switched).toBe(true);
        });
    }

    test("a save cut off during its recovery is recovered by the start after", async () => {
        for (const [name, byte] of [["Quick.sav", 1], ["OldQuick.sav", 9]] as const) await win.save(name, byte, BIG);
        await vfs.flushAll();
        attach(await mount());
        const recorder = recordCrashPoints(root);
        await win.remove("OldQuick.sav");
        await win.move("Quick.sav", "OldQuick.sav");
        await win.save("Quick.sav", 2, BIG);
        const current = await files(vfs);
        await settle(1500);
        recorder.stop();
        const journaled = recorder.points.findIndex(p => /^writing .* overlay-journal/.test(p.after));
        const interrupted = restoreCrashPoint(recorder.points[journaled]!);
        const recovery = recordCrashPoints(interrupted);
        await mount();
        recovery.stop();
        expect(recovery.points.length).toBeGreaterThan(3);
        for (const point of recovery.points) {
            restoreCrashPoint(point);
            expect([point.after, await files(await mount())]).toEqual([point.after, current]);
        }
    });
});

test("nothing is replaced while the game is still writing, however long it takes", async () => {
    await win.save("Quick.sav", 1, BIG);
    await win.save("a.dat", 1, 10);
    await vfs.flushAll();
    attach(await mount());
    (vfs as any).overlay.MAX_HOLD_MS = 300;
    const old = await files(vfs), recorder = recordCrashPoints(root);
    await win.save("a.dat", 2, 10);
    await win.remove("Quick.sav");
    const handle = await win.open("Quick.sav");
    for (let i = 0; i < 15; i++) {
        await win.write(handle, 2, 4096);
        await settle(100);
    }
    const during = recorder.points.slice();
    await win.close(handle);
    await settle(1200);
    recorder.stop();
    for (const point of during) {
        restoreCrashPoint(point);
        expect([point.after, await files(await mount())]).toEqual([point.after, old]);
    }
    restoreCrashPoint(recorder.points.at(-1)!);
    expect(await files(await mount())).toEqual(["Quick.sav:61440:2", "a.dat:10:2"]);
});

test("a file that is never closed is saved, too, and does not keep others waiting for ever", async () => {
    (vfs as any).overlay.MAX_HOLD_MS = 300;
    const log = await win.open("journey.dat");
    for (let i = 0; i < 12; i++) {
        await win.write(log, 5, 100);
        if (i === 6) await win.save("Quick.sav", 2, 1000);
        await settle(100);
    }
    expect(findFakeByName(root, "Quick.sav")!.data.length).toBe(1000);
    await settle(1200);
    expect(findFakeByName(root, "journey.dat")!.data.length).toBe(1200);
});

test("a hidden page saves what is complete at once", async () => {
    await win.save("Quick.sav", 1, 1000);
    await vfs.flushAll();
    attach(await mount());
    await win.move("Quick.sav", "OldQuick.sav");
    await win.save("Quick.sav", 2, 1000);
    vfs.setPageHidden(true);
    await settle(200);
    restoreCrashPoint({ after: "", root });
    expect(await files(await mount())).toEqual(["OldQuick.sav:1000:1", "Quick.sav:1000:2"]);
});

/** A disk with room for `free()` more bytes. */
function limitDisk(free: () => number): () => void {
    const { createSyncAccessHandle, createWritable } = FakeFileHandle.prototype;
    const full = () => Object.assign(new Error("no room"), { name: "QuotaExceededError" });
    FakeFileHandle.prototype.createSyncAccessHandle = async function () {
        const handle = await createSyncAccessHandle.call(this), { file } = this;
        const write = handle.write.bind(handle), truncate = handle.truncate.bind(handle);
        handle.write = (bytes: Uint8Array, options: { at: number }) => {
            if (options.at + bytes.length - file.data.length > free()) throw full();
            return write(bytes, options);
        };
        handle.truncate = (size: number) => {
            if (size - file.data.length > free()) throw full();
            truncate(size);
        };
        return handle;
    };
    FakeFileHandle.prototype.createWritable = async function (options) {
        const writable = await createWritable.call(this, options), write = writable.write.bind(writable);
        writable.write = async chunk => {
            if ((typeof chunk === "string" ? chunk.length : chunk.byteLength) > free()) throw full();
            await write(chunk);
        };
        return writable;
    };
    return () => { Object.assign(FakeFileHandle.prototype, { createSyncAccessHandle, createWritable }); };
}
function used(dir: FakeDirHandle): number {
    let sum = 0;
    for (const child of dir.children.values()) sum += child.kind === "file" ? child.file.data.length : used(child);
    return sum;
}

test("a full disk keeps the old save whole, the game goes on, and the save lands once there is room", async () => {
    await win.save("Quick.sav", 1, BIG);
    await vfs.flushAll();
    attach(await mount());
    (vfs as any).overlay.RETRY_MS = 300;
    const old = await files(vfs), before = used(root);
    for (const room of [0, 1000, BIG, BIG + 5000, 2 * BIG]) {
        let limit = before + room;
        const release = limitDisk(() => limit - used(root));
        try {
            const recorder = recordCrashPoints(root);
            await win.move("Quick.sav", "OldQuick.sav");
            await win.save("Quick.sav", 2, BIG);
            const current = await files(vfs);
            await settle(1200);
            await vfs.flushAll();
            recorder.stop();
            expect(await files(vfs)).toEqual(current);
            const landed = room >= 2 * BIG + BIG;
            if (!landed) expect(vfs.unsavedOverlayFiles().sort()).toContain("C:\\Quick.sav");
            for (const point of recorder.points) {
                restoreCrashPoint(point);
                expect([room, point.after, await files(await mount())]).toEqual([room, point.after, landed ? current : old]);
            }
            (globalThis as any).navigator.storage.getDirectory = async () => root;
            limit = Infinity;
            await settle(1000);
            expect(vfs.unsavedOverlayFiles()).toEqual([]);
            restoreCrashPoint({ after: "", root });
            expect(await files(await mount())).toEqual(current);
        } finally { release(); }
        // Back to the old save for the next size.
        root = installFakeOpfs();
        attach(await mount());
        await win.save("Quick.sav", 1, BIG);
        await vfs.flushAll();
        attach(await mount());
        (vfs as any).overlay.RETRY_MS = 300;
    }
});

test("a save too large to keep in memory never goes before its replacement is complete", async () => {
    const limits = { CONTENT_CACHE_MAX_FILE: 100_000, CONTENT_CACHE_KEEP_FILE: 50_000 };
    Object.assign((vfs as any).overlay, limits);
    await win.save("Quick.sav", 1, BIG);
    await vfs.flushAll();
    attach(await mount());
    Object.assign((vfs as any).overlay, limits);
    const recorder = recordCrashPoints(root);
    await win.move("Quick.sav", "OldQuick.sav");
    await win.save("Quick.sav", 2, BIG);
    const current = await files(vfs);
    await settle(1500);
    recorder.stop();
    for (const point of recorder.points) {
        restoreCrashPoint(point);
        const found = await files(await mount());
        expect([point.after, found.some(f => f.endsWith(`${BIG}:1`)), found.some(f => f.endsWith("torn"))]).toEqual([point.after, true, false]);
    }
    restoreCrashPoint(recorder.points.at(-1)!);
    expect(await files(await mount())).toEqual(current);
});

test("a file that grows while its commits fail ends up whole", async () => {
    await win.save("Quick.sav", 1, 5000);
    await vfs.flushAll();
    attach(await mount());
    (vfs as any).overlay.RETRY_MS = 200;
    const { createSyncAccessHandle } = FakeFileHandle.prototype;
    let failures = 2;
    FakeFileHandle.prototype.createSyncAccessHandle = async function () {
        const handle = await createSyncAccessHandle.call(this);
        if (this.name !== "Quick.sav") return handle;
        const write = handle.write.bind(handle);
        handle.write = (bytes: Uint8Array, options: { at: number }) => {
            if (failures-- <= 0) return write(bytes, options);
            write(bytes.subarray(0, 100), options);
            throw new Error("the disk is gone");
        };
        return handle;
    };
    try {
        await win.save("Quick.sav", 2, 6000);
        await settle(1000);
        const handle = await call("CreateFileA", program.from("C:\\Quick.sav"), GENERIC_WRITE, 0, 0, OPEN_EXISTING, 0x80, 0);
        await call("SetFilePointer", handle, 0, 0, 2);
        await win.write(handle, 2, 500);
        await win.close(handle);
        await settle(1500);
    } finally { FakeFileHandle.prototype.createSyncAccessHandle = createSyncAccessHandle; }
    expect(vfs.unsavedOverlayFiles()).toEqual([]);
    restoreCrashPoint({ after: "", root });
    expect(await files(await mount())).toEqual(["Quick.sav:6500:2"]);
});

test("only the changed part of a file is journaled", async () => {
    await win.save("world.dat", 1, BIG);
    await vfs.flushAll();
    const recorder = recordCrashPoints(root);
    const handle = await call("CreateFileA", program.from("C:\\world.dat"), GENERIC_WRITE, 0, 0, OPEN_EXISTING, 0x80, 0);
    await call("SetFilePointer", handle, 1000, 0, 0);
    await win.write(handle, 2, 50);
    await win.close(handle);
    await settle(1200);
    recorder.stop();
    const states = new Set<string>();
    for (const point of recorder.points) {
        const at = restoreCrashPoint(point);
        expect(findFakeByName(at, "overlay-journal.bin")?.data.length ?? 0).toBeLessThan(1000);
        await mount();
        const { data } = findFakeByName(at, "world.dat")!;
        expect(data.length).toBe(BIG);
        const changed = data.reduce((n, b, i) => n + Number(b === 2 && i >= 1000 && i < 1050), 0);
        states.add(`${changed} ${data.filter(b => b === 1).length}`);
    }
    expect([...states]).toEqual([`0 ${BIG}`, `50 ${BIG - 50}`]);
});

test("two tabs of the same game save independently, each with a journal of its own", async () => {
    await win.save("Quick.sav", 1, BIG);
    await win.save("Other.sav", 1, BIG);
    await vfs.flushAll();
    const { createSyncAccessHandle } = FakeFileHandle.prototype, locked = new Set<unknown>();
    const first = await mount(), second = await mount();
    const recorder = recordCrashPoints(root);
    const recorded = FakeFileHandle.prototype.createSyncAccessHandle;
    FakeFileHandle.prototype.createSyncAccessHandle = async function () {
        const { file } = this;
        if (locked.has(file)) throw Object.assign(new Error("locked"), { name: "NoModificationAllowedError" });
        locked.add(file);
        const handle = await recorded.call(this), close = handle.close.bind(handle);
        handle.close = () => { locked.delete(file); close(); };
        return handle;
    };
    attach(first);
    await win.save("Quick.sav", 2, BIG);
    attach(second);
    await win.save("Other.sav", 2, BIG);
    await settle(1500);
    recorder.stop();
    FakeFileHandle.prototype.createSyncAccessHandle = createSyncAccessHandle;
    expect(recorder.points.some(p => p.after.includes("overlay-journal-2"))).toBe(true);
    for (const point of recorder.points) {
        restoreCrashPoint(point);
        expect([point.after, (await files(await mount())).filter(f => f.endsWith("torn") || !f.includes(`:${BIG}:`))]).toEqual([point.after, []]);
    }
    restoreCrashPoint(recorder.points.at(-1)!);
    expect(await files(await mount())).toEqual([`Other.sav:${BIG}:2`, `Quick.sav:${BIG}:2`]);
});

test("an export between two starts holds the save the next start would find", async () => {
    for (const [name, byte] of [["Quick.sav", 1], ["OldQuick.sav", 9], ["Save.ini", 1]] as const) await win.save(name, byte, BIG);
    await vfs.flushAll();
    attach(await mount());
    const recorder = recordCrashPoints(root);
    await win.save("Save.ini", 2, 40);
    await win.remove("OldQuick.sav");
    await win.move("Quick.sav", "OldQuick.sav");
    await win.save("Quick.sav", 2, BIG);
    await settle(1500);
    recorder.stop();
    const overlay = async (of: FakeDirHandle) => [...await collectPersistentFiles(gameDir(of) as any)]
        .filter(([name]) => name.startsWith("overlay/")).map(([name, bytes]) => `${name} ${bytes.length} ${[...new Set(bytes)]}`).sort();
    const seen = new Set<string>();
    for (const point of recorder.points) {
        const at = restoreCrashPoint(point);
        const exported = await overlay(at);
        await mount();
        expect([point.after, exported]).toEqual([point.after, await overlay(at)]);
        seen.add(exported.join());
    }
    expect(seen.size).toBe(2);
});

function gameDir(of: FakeDirHandle): FakeDirHandle {
    const games = (of.children.get("bottleship") as FakeDirHandle).children.get("games") as FakeDirHandle;
    return [...games.children.values()][0] as FakeDirHandle;
}
