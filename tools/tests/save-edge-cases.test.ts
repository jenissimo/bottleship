/**
 * What the save journal does with interrupted recoveries, damaged records, a full disk and two tabs,
 * and the shortest sequences of file calls that once lost a save.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ZipArchive } from "@bottleship/formats/zip";
import { LogCategory, Logger, LogLevel } from "../../src/worker/core/logger";
import {
    DAMAGED_JOURNAL_FILE,
    encodeRecord,
    OVERLAY_JOURNAL_FILE,
    OVERLAY_JOURNAL_FILES,
    OverlayJournal,
} from "../../src/worker/runtime/filesystem/overlay-journal";
import { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import { FakeDirHandle, FakeFileHandle, findFakeByName, installFakeOpfs } from "./fixtures/fake-opfs";
import { recordCrashPoints, restoreCrashPoint } from "./fixtures/opfs-crash";
import { BUFFER_BYTES, fileCalls } from "./helpers/file-calls";

const saved = { navigator: globalThis.navigator };
const program = fileCalls(), { call, attach } = program;

const GENERIC_READ = 0x80000000;
const GENERIC_WRITE = 0x40000000;
const CREATE_ALWAYS = 2;
const OPEN_EXISTING = 3;
const OPEN_ALWAYS = 4;
const MOVEFILE_REPLACE_EXISTING = 1;
const FILE_BEGIN = 0;

let root: FakeDirHandle;
let prevLogLevel: LogLevel;

async function mount(gameId = "test:edge"): Promise<VirtualFileSystem> {
    const next = new VirtualFileSystem();
    next.mountRom(null as unknown as ZipArchive, "rom", new Map());
    await next.initOverlay(gameId);
    await next.ensureOverlayIndex();
    return next;
}

async function readAll(vfs: VirtualFileSystem, path: string): Promise<Uint8Array | null> {
    const h = await vfs.open(path, GENERIC_READ, OPEN_EXISTING);
    if (!h) return null;
    const size = vfs.getFileSize(path);
    return vfs.read(h, size);
}

async function writeFileWin(name: string, bytes: Uint8Array, disp = CREATE_ALWAYS): Promise<void> {
    const h = await call("CreateFileA", program.from(`C:\\${name}`), GENERIC_WRITE, 0, 0, disp, 0x80, 0);
    expect(h).not.toBe(0xffffffff);
    const chunk = BUFFER_BYTES;
    for (let at = 0; at < bytes.length; at += chunk) {
        expect(await program.write(h, bytes.subarray(at, at + chunk))).toBe(1);
    }
    await call("CloseHandle", h);
}

function containerDir(of: FakeDirHandle): FakeDirHandle {
    const games = (of.children.get("bottleship") as FakeDirHandle).children.get("games") as FakeDirHandle;
    return [...games.children.values()][0] as FakeDirHandle;
}

beforeEach(() => {
    prevLogLevel = Logger.getCategoryLevel(LogCategory.SYSTEM);
    Logger.setLevel(LogLevel.SILENT);
    Logger.setCategoryLevel(LogCategory.SYSTEM, LogLevel.SILENT);
    Logger.setCategoryLevel(LogCategory.KERNEL32, LogLevel.SILENT);
    root = installFakeOpfs();
});

afterEach(() => {
    Logger.setCategoryLevel(LogCategory.SYSTEM, prevLogLevel);
});

afterAll(() => {
    (globalThis as any).navigator = saved.navigator;
});

describe("saves keep their old or their new state", () => {
    test("a recovery that is itself interrupted twice", async () => {
        let vfs = await mount();
        attach(vfs);
        await writeFileWin("Quick.sav", new Uint8Array(1000).fill(1));
        await writeFileWin("Save.ini", new Uint8Array(40).fill(1));
        await vfs.flushAll();

        vfs = await mount();
        attach(vfs);
        const rec1 = recordCrashPoints(root);
        await call("MoveFileA", program.from("C:\\Quick.sav"), program.to("C:\\OldQuick.sav"));
        await writeFileWin("Quick.sav", new Uint8Array(1200).fill(2));
        await writeFileWin("Save.ini", new Uint8Array(44).fill(2));
        await vfs.flushAll();
        rec1.stop();

        const midPoint = rec1.points.find(p =>
            p.after.includes(OVERLAY_JOURNAL_FILE) && p.after.startsWith("writing "));
        expect(midPoint).toBeDefined();

        root = restoreCrashPoint(midPoint!);
        const rec2 = recordCrashPoints(root);
        await mount();
        rec2.stop();
        expect(rec2.points.length).toBeGreaterThan(2);

        for (const p2 of rec2.points) {
            root = restoreCrashPoint(p2);
            const rec3 = recordCrashPoints(root);
            await mount();
            rec3.stop();
            for (const p3 of rec3.points) {
                root = restoreCrashPoint(p3);
                const finalVfs = await mount();
                const q = await readAll(finalVfs, "C:\\Quick.sav");
                const o = await readAll(finalVfs, "C:\\OldQuick.sav");
                const s = await readAll(finalVfs, "C:\\Save.ini");
                const isOld = q?.length === 1000 && q.every(b => b === 1) && o === null && s?.length === 40 && s.every(b => b === 1);
                const isNew = q?.length === 1200 && q.every(b => b === 2) && o?.length === 1000 && o.every(b => b === 1) && s?.length === 44 && s.every(b => b === 2);
                expect(isOld || isNew).toBe(true);
            }
        }
    }, 60_000);

    test("a damaged or cut off journal", async () => {
        let vfs = await mount();
        attach(vfs);
        await writeFileWin("Quick.sav", new Uint8Array(500).fill(7));
        await vfs.flushAll();

        const valid = encodeRecord({
            time: Date.now(),
            files: [{ path: "C:\\Quick.sav", replace: true, shadowed: false, offset: 0, bytes: new Uint8Array(600).fill(8) }],
        });

        let jFile = await (await containerDir(root).getFileHandle(OVERLAY_JOURNAL_FILE, { create: true })).getFile();
        let jHandle = await containerDir(root).getFileHandle(OVERLAY_JOURNAL_FILE, { create: true });
        (jHandle as FakeFileHandle).file.data = valid.slice(0, 10);
        let next = await mount();
        expect((await readAll(next, "C:\\Quick.sav"))!.every(b => b === 7)).toBe(true);
        expect((jHandle as FakeFileHandle).file.data.length).toBe(0);

        const badDigest = valid.slice();
        badDigest[20] ^= 0xff;
        (jHandle as FakeFileHandle).file.data = badDigest;
        next = await mount();
        expect((await readAll(next, "C:\\Quick.sav"))!.every(b => b === 7)).toBe(true);
        expect((jHandle as FakeFileHandle).file.data.length).toBe(0);

        const combined = new Uint8Array(valid.length + 24);
        combined.set(valid, 0);
        combined.set(valid.slice(0, 24), valid.length);
        (jHandle as FakeFileHandle).file.data = combined;
        next = await mount();
        const q = await readAll(next, "C:\\Quick.sav");
        expect(q?.length).toBe(600);
        expect(q!.every(b => b === 8)).toBe(true);
        expect((jHandle as FakeFileHandle).file.data.length).toBe(0);

        const badJson = new TextEncoder().encode("{broken_json");
        const bodyLen = ((4 + badJson.length + 3) & ~3);
        const frame = new Uint8Array(16 + bodyLen);
        const view = new DataView(frame.buffer);
        view.setUint32(16, badJson.length, true);
        frame.set(badJson, 20);
        const body = frame.subarray(16);
        const words = new Uint32Array(body.buffer, body.byteOffset, body.length >>> 2);
        let h = 0x811c9dc5;
        for (let i = 0; i < words.length; i++) h = Math.imul(h ^ words[i]!, 0x01000193) ^ (h >>> 15);
        view.setUint32(0, 0x314a5342, true);
        view.setUint32(4, bodyLen, true);
        view.setUint32(8, h >>> 0, true);
        (jHandle as FakeFileHandle).file.data = frame;
        next = await mount();
        expect((await readAll(next, "C:\\Quick.sav"))?.length).toBe(600);
        expect((jHandle as FakeFileHandle).file.data.length).toBe(0);
        expect([...findFakeByName(root, DAMAGED_JOURNAL_FILE)!.data]).toEqual([...frame]);

        // The next session saves with a journal again.
        const both = new Uint8Array(valid.length + frame.length);
        both.set(valid, 0);
        both.set(frame, valid.length);
        (jHandle as FakeFileHandle).file.data = both;
        next = await mount();
        expect((await readAll(next, "C:\\Quick.sav"))!.every(b => b === 8)).toBe(true);
        expect((jHandle as FakeFileHandle).file.data.length).toBe(0);
    });

    test("the journal of a runtime without deletions", async () => {
        let vfs = await mount();
        attach(vfs);
        await writeFileWin("Quick.sav", new Uint8Array(300).fill(5));
        await vfs.flushAll();

        const oldTime = Date.now() - 120_000;
        const oldRecord = encodeRecord({
            time: oldTime,
            files: [{ path: "C:\\Quick.sav", replace: true, shadowed: false, offset: 0, bytes: new Uint8Array(300).fill(3) }],
        });
        const jHandle = await containerDir(root).getFileHandle(OVERLAY_JOURNAL_FILE, { create: true });
        (jHandle as FakeFileHandle).file.data = oldRecord;

        const next = await mount();
        const q = await readAll(next, "C:\\Quick.sav");
        expect(q!.every(b => b === 5)).toBe(true);
        expect((jHandle as FakeFileHandle).file.data.length).toBe(0);
    });

    test("a disk that fills up between the journal and the commit", async () => {
        let vfs = await mount();
        attach(vfs);
        await writeFileWin("Quick.sav", new Uint8Array(1000).fill(1));
        await vfs.flushAll();

        vfs = await mount();
        attach(vfs);
        const { createSyncAccessHandle } = FakeFileHandle.prototype;
        let blockTarget = true;
        FakeFileHandle.prototype.createSyncAccessHandle = async function () {
            const h = await createSyncAccessHandle.call(this);
            if (blockTarget && this.name !== OVERLAY_JOURNAL_FILE) {
                const origWrite = h.write.bind(h);
                h.write = () => {
                    const err = new Error("no room");
                    (err as any).name = "QuotaExceededError";
                    throw err;
                };
            }
            return h;
        };
        try {
            await writeFileWin("Quick.sav", new Uint8Array(1200).fill(2));
            await vfs.flushAll();
        } finally {
            blockTarget = false;
            FakeFileHandle.prototype.createSyncAccessHandle = createSyncAccessHandle;
        }
        const recovered = await mount();
        const q = await readAll(recovered, "C:\\Quick.sav");
        expect(q?.length).toBe(1200);
        expect(q!.every(b => b === 2)).toBe(true);
    });

    test("two tabs at once", async () => {
        const vfs1 = await mount();
        const vfs2 = await mount();
        const { createSyncAccessHandle } = FakeFileHandle.prototype;
        const lockedByTab1 = new Set<string>();
        FakeFileHandle.prototype.createSyncAccessHandle = async function () {
            if (this.name === OVERLAY_JOURNAL_FILES[0] && lockedByTab1.has(this.name)) {
                const err = new Error("locked");
                (err as any).name = "NoModificationAllowedError";
                throw err;
            }
            const h = await createSyncAccessHandle.call(this);
            if (this.name === OVERLAY_JOURNAL_FILES[0]) lockedByTab1.add(this.name);
            return h;
        };
        try {
            attach(vfs1);
            await writeFileWin("Tab1.sav", new Uint8Array(500).fill(1));
            await (vfs1 as any).overlay.journal.prepare(containerDir(root));
            expect(lockedByTab1.has(OVERLAY_JOURNAL_FILES[0])).toBe(true);

            attach(vfs2);
            await writeFileWin("Tab2.sav", new Uint8Array(500).fill(2));
            await (vfs2 as any).overlay.journal.prepare(containerDir(root));
            expect(findFakeByName(root, OVERLAY_JOURNAL_FILES[1])).not.toBeNull();
        } finally {
            FakeFileHandle.prototype.createSyncAccessHandle = createSyncAccessHandle;
        }
    });

    test("files at the limits of the cache and of the journal", async () => {
        const LIMIT_32MB = 32 * 1024 * 1024;
        const vfs = await mount();
        attach(vfs);
        const h1 = vfs.openSync("C:\\exact32.sav", GENERIC_WRITE, CREATE_ALWAYS)!;
        const block = new Uint8Array(1024 * 1024).fill(0x41);
        for (let i = 0; i < 32; i++) vfs.writeSync(h1, block, i * 1024 * 1024);
        vfs.holdFlush("C:\\exact32.sav");
        await vfs.flushAll();
        const next = await mount();
        expect(next.getFileSize("C:\\exact32.sav")).toBe(LIMIT_32MB);

        const vfs2 = await mount("test:edge64");
        attach(vfs2);
        const half = new Uint8Array(32 * 1024 * 1024).fill(0x42);
        for (const name of ["a32.sav", "b32.sav"]) {
            const h = vfs2.openSync(`C:\\${name}`, GENERIC_WRITE, CREATE_ALWAYS)!;
            vfs2.writeSync(h, half, 0);
            vfs2.holdFlush(`C:\\${name}`);
        }
        await vfs2.flushAll();
        const next2 = await mount("test:edge64");
        expect(next2.getFileSize("C:\\a32.sav")).toBe(LIMIT_32MB);
        expect(next2.getFileSize("C:\\b32.sav")).toBe(LIMIT_32MB);
    });

    test("a log that stays open does not hold up a save", async () => {
        let vfs = await mount();
        attach(vfs);
        await writeFileWin("Quick.sav", new Uint8Array(200).fill(1));
        await vfs.flushAll();

        vfs = await mount();
        attach(vfs);
        const openLog = await call("CreateFileA", program.from("C:\\Log.txt"), GENERIC_WRITE, 0, 0, CREATE_ALWAYS, 0x80, 0);
        await program.write(openLog, new Uint8Array(50).fill(9));

        await writeFileWin("Quick.sav", new Uint8Array(300).fill(2));
        await (vfs as any).overlay.releaseHeld(true);
        await (vfs as any).overlay.commitQueue;

        const rec = await mount();
        const q = await readAll(rec, "C:\\Quick.sav");
        expect(q?.length).toBe(300);
        expect(q!.every(b => b === 2)).toBe(true);
    });

    test("a part written into an existing file", async () => {
        let vfs = await mount();
        attach(vfs);
        await writeFileWin("Patch.dat", new Uint8Array(1000).fill(1));
        await vfs.flushAll();

        vfs = await mount();
        attach(vfs);
        const rec = recordCrashPoints(root);
        const h = await call("CreateFileA", program.from("C:\\Patch.dat"), GENERIC_WRITE, 0, 0, OPEN_EXISTING, 0x80, 0);
        call("SetFilePointer", h, 200, 0, FILE_BEGIN);
        await program.write(h, new Uint8Array(300).fill(2));
        await call("CloseHandle", h);
        await vfs.flushAll();
        rec.stop();

        for (const p of rec.points) {
            restoreCrashPoint(p);
            const data = await readAll(await mount(), "C:\\Patch.dat");
            expect(data?.length).toBe(1000);
            const allOne = data!.every(b => b === 1);
            const patched = data!.subarray(0, 200).every(b => b === 1)
                && data!.subarray(200, 500).every(b => b === 2)
                && data!.subarray(500).every(b => b === 1);
            expect(allOne || patched).toBe(true);
        }
    });

    test("a file moved to its own name in capitals", async () => {
        let vfs = await mount();
        attach(vfs);
        await writeFileWin("Quick.sav", new Uint8Array(400).fill(1));
        await vfs.flushAll();

        vfs = await mount();
        attach(vfs);
        await call("MoveFileExA", program.from("C:\\Quick.sav"), program.to("C:\\QUICK.SAV"), MOVEFILE_REPLACE_EXISTING);
        await vfs.flushAll();
        const rec = await mount();
        const after = await readAll(rec, "C:\\Quick.sav");
        expect(after?.length).toBe(400);
    });

    test("a file written with OPEN_ALWAYS and deleted", async () => {
        let vfs = await mount();
        attach(vfs);
        await writeFileWin("Quick.sav", new Uint8Array(400).fill(1));
        await vfs.flushAll();

        vfs = await mount();
        attach(vfs);
        const rec = recordCrashPoints(root);
        await writeFileWin("Quick.sav", new Uint8Array(425).fill(2), OPEN_ALWAYS);
        await call("DeleteFileA", program.from("C:\\QUICK.SAV"));
        await vfs.flushAll();
        rec.stop();

        for (const p of rec.points) {
            restoreCrashPoint(p);
            const data = await readAll(await mount(), "C:\\Quick.sav");
            const valid = data === null
                || (data.length === 400 && data.every(b => b === 1))
                || (data.length === 425 && data.every(b => b === 2));
            expect([p.after, valid]).toEqual([p.after, true]);
        }
    });

    for (const [name, flags] of [["MoveFileA", 0], ["MoveFileExA", 0], ["MoveFileExA", MOVEFILE_REPLACE_EXISTING]] as const) {
        for (const target of ["C:\\Quick.sav", "C:\\QUICK.SAV"]) test(`${name}(${flags}) of a file to ${target} keeps it`, async () => {
            const vfs = await mount();
            attach(vfs);
            await writeFileWin("Quick.sav", new Uint8Array(400).fill(1));
            expect(await call(name, program.from("C:\\Quick.sav"), program.to(target), flags)).toBe(1);
            await vfs.flushAll();
            expect((await readAll(await mount(), "C:\\Quick.sav"))?.length).toBe(400);
        });
    }

    test("a file cannot be copied onto itself, and a missing one not moved", async () => {
        const vfs = await mount();
        attach(vfs);
        await writeFileWin("Quick.sav", new Uint8Array(400).fill(1));
        expect(await call("CopyFileA", program.from("C:\\Quick.sav"), program.to("C:\\QUICK.SAV"), 0)).toBe(0);
        expect(program.lastError()).toBe(32);
        expect(await call("MoveFileExA", program.from("C:\\None.sav"), program.to("C:\\NONE.SAV"), 1)).toBe(0);
        expect(program.lastError()).toBe(2);
        await vfs.flushAll();
        expect((await readAll(await mount(), "C:\\Quick.sav"))?.length).toBe(400);
    });

    test("a file written through a stream and deleted leaves the old one whole until then", async () => {
        let vfs = await mount();
        attach(vfs);
        await writeFileWin("Quick.sav", new Uint8Array(400).fill(1));
        await vfs.flushAll();
        vfs = await mount();
        attach(vfs);
        const rec = recordCrashPoints(root);
        await writeFileWin("Quick.sav", new Uint8Array(3 << 20).fill(2), OPEN_ALWAYS);
        await call("DeleteFileA", program.from("C:\\Quick.sav"));
        await writeFileWin("Next.sav", new Uint8Array(10).fill(3));
        await vfs.flushAll();
        rec.stop();
        for (const p of rec.points) {
            restoreCrashPoint(p);
            const next = await mount();
            const old = await readAll(next, "C:\\Quick.sav"), fresh = await readAll(next, "C:\\Next.sav");
            expect([p.after, fresh ? old === null : old?.length === 400 && old.every(b => b === 1)]).toEqual([p.after, true]);
        }
    });
});
