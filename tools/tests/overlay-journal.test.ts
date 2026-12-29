import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ZipArchive } from "@bottleship/formats/zip";
import { decodeRecords, encodeRecord, OverlayJournal, OVERLAY_JOURNAL_FILE } from "../../src/worker/runtime/filesystem/overlay-journal";
import { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import { FakeDirHandle, FakeFileHandle, findFakeByName, installFakeOpfs } from "./fixtures/fake-opfs";

const originalNavigator = globalThis.navigator;
const openSync = FakeFileHandle.prototype.createSyncAccessHandle;
const openWritable = FakeFileHandle.prototype.createWritable;
const NAMES = Array.from({ length: 12 }, (_, i) => `slot${i}.dat`);
const never = new Promise<never>(() => {});

let root: FakeDirHandle;
let generation = 0;
let budget = Infinity;
let live = 0;
let latency = 0;
let slowFile = "";

async function mount(): Promise<VirtualFileSystem> {
    live = ++generation;
    const vfs = new VirtualFileSystem();
    vfs.mountRom(null as unknown as ZipArchive, "rom", new Map());
    await vfs.initOverlay("test:journal");
    await vfs.ensureOverlayIndex();
    return vfs;
}
const closeTab = () => { live = ++generation; budget = Infinity; latency = 0; slowFile = ""; };

const save = (vfs: VirtualFileSystem, name: string, byte: number, close = true) => {
    const handle = vfs.openSync(`C:\\${name}`, 0x40000000, 2)!;
    vfs.writeSync(handle, new Uint8Array(64).fill(byte));
    if (close) vfs.holdFlush(`C:\\${name}`);
};
const stored = (name: string) => {
    const data = findFakeByName(root, name)?.data;
    return data?.length === 64 && data.every(b => b === data[0]) ? data[0]! : null;
};
const states = () => new Set(NAMES.map(stored));
const settle = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

beforeEach(() => {
    root = installFakeOpfs();
    budget = Infinity;
    latency = 0;
    slowFile = "";
    const gate = (name: string): boolean => {
        if (name === OVERLAY_JOURNAL_FILE) return true;
        if (budget <= 0) return false;
        if (name.endsWith(".dat")) budget--;
        return true;
    };
    FakeFileHandle.prototype.createSyncAccessHandle = async function () {
        const born = live;
        if (!gate(this.name)) return never;
        if (latency && this.name !== OVERLAY_JOURNAL_FILE) await settle(latency);
        if (this.name === slowFile) await settle(200);
        if (born !== live) return never;
        return openSync.call(this);
    };
    FakeFileHandle.prototype.createWritable = async function (options) {
        if (!gate(this.name)) return never;
        return openWritable.call(this, options);
    };
});

afterEach(() => {
    FakeFileHandle.prototype.createSyncAccessHandle = openSync;
    FakeFileHandle.prototype.createWritable = openWritable;
    (globalThis as unknown as { navigator: unknown }).navigator = originalNavigator;
});

async function oldSaveThenBurst(landed: number): Promise<VirtualFileSystem> {
    const vfs = await mount();
    for (const name of NAMES) save(vfs, name, 1);
    await vfs.flushAll();
    expect([...states()]).toEqual([1]);
    budget = landed;
    for (const name of NAMES) save(vfs, name, 2);
    return vfs;
}

test("a burst cut off between its files is completed by the next mount", async () => {
    const { creation, write } = (await oldSaveThenBurst(5)).statEntry("C:\\slot11.dat")!.times!;
    await settle(450);
    expect([...states()].sort()).toEqual([1, 2]);
    closeTab();
    const next = await mount();
    expect([...states()]).toEqual([2]);
    expect(findFakeByName(root, OVERLAY_JOURNAL_FILE)!.data.length).toBe(0);
    const { times } = next.statEntry("C:\\slot11.dat")!;
    expect(times!.creation).toBe(creation);
    expect(times!.write).toBeGreaterThanOrEqual(write);
    const handle = (await next.open("C:\\slot11.dat", 0x80000000, 3))!;
    expect([...await next.read(handle, 64)]).toEqual(new Array(64).fill(2));
});

test("a tab closed while the burst is still being written keeps the old save whole", async () => {
    await oldSaveThenBurst(Infinity);
    await settle(20);
    expect([...states()]).toEqual([1]);
    budget = 0;
    closeTab();
    budget = 0;
    expect([...states()]).toEqual([1]);
});

test("a hidden page starts the commit without the ordinary quiet period", async () => {
    const vfs = await oldSaveThenBurst(0);
    vfs.setPageHidden(true);
    await settle(150);
    closeTab();
    await mount();
    expect([...states()]).toEqual([2]);
});

test("a single file is committed at once when the page is hidden", async () => {
    const vfs = await mount();
    save(vfs, "slot0.dat", 3);
    vfs.setPageHidden(true);
    await settle(30);
    expect(stored("slot0.dat")).toBe(3);
    expect(findFakeByName(root, OVERLAY_JOURNAL_FILE)!.data.length).toBe(0);
});

test("a lone file does not wait out the quiet period of a burst", async () => {
    const vfs = await mount();
    save(vfs, "slot0.dat", 3);
    await settle(120);
    closeTab();
    expect(stored("slot0.dat")).toBe(3);
});

test("a large lone file survives a tab closed before its commit ends", async () => {
    const first = generation;
    const vfs = await mount();
    const name = "C:\\big.sav", big = 1_468_581;
    const open = FakeFileHandle.prototype.createSyncAccessHandle;
    FakeFileHandle.prototype.createSyncAccessHandle = function () {
        return this.name === "big.sav" && live === 1 + first ? never : open.call(this);
    };
    const handle = vfs.openSync(name, 0x40000000, 2)!;
    for (let at = 0; at < big; at += 4096) vfs.writeSync(handle, new Uint8Array(Math.min(4096, big - at)).fill(7));
    vfs.holdFlush(name);
    await settle(200);
    expect(findFakeByName(root, "big.sav")!.data.length).toBe(0);
    closeTab();
    const next = await mount();
    expect(findFakeByName(root, "big.sav")!.data.length).toBe(big);
    const read = (await next.open(name, 0x80000000, 3))!;
    expect((await next.read(read, big)).every(b => b === 7)).toBe(true);
    expect(findFakeByName(root, OVERLAY_JOURNAL_FILE)!.data.length).toBe(0);
});

test("a large file that lands leaves the journal empty and unlocked", async () => {
    const vfs = await mount();
    const handle = vfs.openSync("C:\\big.sav", 0x40000000, 2)!;
    for (let i = 0; i < 100; i++) vfs.writeSync(handle, new Uint8Array(8192).fill(3));
    vfs.holdFlush("C:\\big.sav");
    await settle(300);
    expect(findFakeByName(root, "big.sav")!.data.length).toBe(819200);
    const journal = findFakeByName(root, OVERLAY_JOURNAL_FILE)!;
    expect(journal.data.length).toBe(0);
    (await openSync.call(journal)).close();
});

test("the journal is empty and unlocked once every file has landed", async () => {
    await oldSaveThenBurst(Infinity);
    await settle(450);
    expect([...states()]).toEqual([2]);
    expect(findFakeByName(root, OVERLAY_JOURNAL_FILE)!.data.length).toBe(0);
});

test("the journal is emptied when another commit takes the last file of the burst", async () => {
    const vfs = await oldSaveThenBurst(Infinity);
    slowFile = "slot11.dat";
    latency = 5;
    while (!findFakeByName(root, OVERLAY_JOURNAL_FILE)?.data.length) await settle(1);
    void (vfs as unknown as { overlay: { flushFile(p: string): Promise<void> } }).overlay.flushFile("C:\\slot11.dat");
    await settle(900);
    expect([...states()]).toEqual([2]);
    expect(findFakeByName(root, OVERLAY_JOURNAL_FILE)!.data.length).toBe(0);
});

test("a file replaced after the burst is not overwritten by the replay", async () => {
    const vfs = await oldSaveThenBurst(Infinity);
    latency = 60;
    await settle(300);
    const overlay = (vfs as unknown as { overlay: { replaceFile(p: string, d: Uint8Array, overwrite: boolean): Promise<boolean> } }).overlay;
    expect(await overlay.replaceFile("C:\\slot10.dat", new Uint8Array(64).fill(9), true)).toBe(true);
    expect([...states()].sort()).toEqual([1, 2, 9]);
    closeTab();
    await mount();
    expect(stored("slot10.dat")).toBe(9);
    expect([...states()].sort()).toEqual([2, 9]);
});

test("a file closed again and again is still committed", async () => {
    const vfs = await mount();
    let landed = false;
    for (let i = 0; i < 20 && !landed; i++) {
        const handle = vfs.openSync("C:\\log.dat", 0x40000000, 4)!;
        vfs.writeSync(handle, new Uint8Array(4).fill(i));
        vfs.holdFlush("C:\\log.dat");
        await settle(30);
        landed = (findFakeByName(root, "log.dat")?.data.length ?? 0) > 0;
    }
    expect(landed).toBe(true);
});

const MB = 1024 * 1024;
const saveBytes = (vfs: VirtualFileSystem, name: string, bytes: number, byte: number) => {
    const handle = vfs.openSync(`C:\\${name}`, 0x40000000, 2)!;
    vfs.writeSync(handle, new Uint8Array(bytes).fill(byte));
    vfs.holdFlush(`C:\\${name}`);
};
const landedBytes = (name: string) => findFakeByName(root, name)?.data.length ?? 0;

test("a long run of closed files is not held beyond what the journal takes", async () => {
    const vfs = await mount();
    const names = Array.from({ length: 80 }, (_, i) => `unpacked${i}.dat`);
    let peak = 0;
    for (const [i, name] of names.entries()) {
        saveBytes(vfs, name, MB / 2, 5);
        await settle(1);
        const landed = names.reduce((sum, n) => sum + landedBytes(n), 0);
        peak = Math.max(peak, (i + 1) * MB / 2 - landed);
    }
    expect(peak).toBeGreaterThan(MB);
    expect(peak).toBeLessThanOrEqual(OverlayJournal.MAX_BYTES);
    await vfs.flushAll();
    expect(names.every(n => landedBytes(n) === MB / 2)).toBe(true);
});

test("a file closed again counts once toward the held bytes", async () => {
    const vfs = await mount();
    for (let i = 0; i < 40; i++) {
        saveBytes(vfs, "slot0.dat", MB / 2, i);
        saveBytes(vfs, "slot1.dat", MB / 2, i);
    }
    await settle(20);
    expect(landedBytes("slot0.dat") + landedBytes("slot1.dat")).toBe(0);
    await vfs.flushAll();
    expect(findFakeByName(root, "slot1.dat")!.data[0]).toBe(39);
});

test("a file too large for the journal is committed before the journaled ones", async () => {
    const vfs = await mount();
    const large = async (byte: number) => {
        const handle = vfs.openSync("C:\\large.dat", 0x40000000, 2)!;
        for (let i = 0; i < 3; i++) vfs.writeSync(handle, new Uint8Array(3 * MB).fill(byte));
        await settle(1);
        vfs.holdFlush("C:\\large.dat");
    };
    for (const name of NAMES) save(vfs, name, 1);
    await large(1);
    await vfs.flushAll();
    budget = 1;
    for (const name of NAMES) save(vfs, name, 2);
    await large(2);
    await settle(450);
    closeTab();
    await mount();
    expect([...states()]).toEqual([2]);
    const data = findFakeByName(root, "large.dat")!.data;
    expect([data.length, data[0], data[data.length - 1]]).toEqual([9 * MB, 2, 2]);
});

async function plantJournal(data: Uint8Array): Promise<void> {
    const find = async (dir: FakeDirHandle): Promise<FakeDirHandle | null> => {
        for (const child of dir.children.values()) {
            if (child.kind !== "directory") continue;
            if (child.children.has("overlay")) return child;
            const hit = await find(child);
            if (hit) return hit;
        }
        return null;
    };
    (await (await find(root))!.getFileHandle(OVERLAY_JOURNAL_FILE, { create: true })).file.data = new Uint8Array(data);
}
const record = (byte: number, time: number) => encodeRecord({
    time, files: NAMES.map(name => ({
        path: `C:\\${name}`, replace: true, shadowed: false, offset: 0, bytes: new Uint8Array(64).fill(byte),
    })),
});

test("a torn journal changes nothing", async () => {
    const vfs = await oldSaveThenBurst(Infinity);
    await vfs.flushAll();
    const whole = record(7, Date.now());
    await plantJournal(whole.slice(0, whole.length - 8));
    await mount();
    expect([...states()]).toEqual([2]);
    const flipped = record(7, Date.now());
    flipped[flipped.length - 1]! ^= 1;
    await plantJournal(flipped);
    await mount();
    expect([...states()]).toEqual([2]);
});

test("a journal older than a save made without it is discarded as a whole", async () => {
    const vfs = await oldSaveThenBurst(Infinity);
    await vfs.flushAll();
    await plantJournal(record(7, Date.now() - 3_600_000));
    await mount();
    expect([...states()]).toEqual([2]);
});

test("records survive the round trip", () => {
    const files = [
        { path: "C:\\Größe.dat", replace: false, shadowed: true, offset: 5, bytes: new Uint8Array([1, 2, 3]) },
        { path: "C:\\leer.dat", replace: true, shadowed: false, offset: 0, bytes: new Uint8Array(0) },
    ];
    const first = encodeRecord({ time: 1, files });
    const second = encodeRecord({ time: 2, files: [], forget: ["C:\\leer.dat"] });
    const joined = new Uint8Array(first.length + second.length);
    joined.set(first);
    joined.set(second, first.length);
    const [a, b] = decodeRecords(joined);
    expect(a!.files.map(f => ({ ...f, bytes: [...f.bytes] }))).toEqual(files.map(f => ({ ...f, bytes: [...f.bytes] })));
    expect(b).toEqual({ time: 2, forget: ["C:\\leer.dat"], files: [] });
});
