/** MoveFile is a copy and a deletion on disk. A tab closed between them must leave one of the two files whole. */
import { afterAll, expect, test } from "bun:test";
import type { ZipArchive } from "@bottleship/formats/zip";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { Scheduler } from "../../src/worker/core/scheduler/scheduler";
import { System } from "../../src/worker/core/system";
import { exports as fileIo, resetFileIoState } from "../../src/worker/modules/kernel32/file-io";
import { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import { installFakeOpfs } from "./fixtures/fake-opfs";
import { recordCrashPoints, restoreCrashPoint } from "./fixtures/opfs-crash";

const system = System.getInstance() as any;
const saved = { fileSystem: system.fileSystem, scheduler: system.scheduler, process: system.process, navigator: globalThis.navigator };
const mem = new Uint8Array(1 << 16), encoder = new TextEncoder();
const QUICK = "C:\\Quick.sav", OLD = "C:\\OldQuick.sav", SIZE = 600_000;

async function mount(): Promise<VirtualFileSystem> {
    const vfs = new VirtualFileSystem();
    vfs.mountRom(null as unknown as ZipArchive, "rom", new Map());
    await vfs.initOverlay("test:movefile-crash");
    await vfs.ensureOverlayIndex();
    return vfs;
}
const text = (at: number, s: string): number => { mem.set(encoder.encode(`${s}\0`), at); return at; };
const call = async (name: string, ...args: number[]): Promise<number> => {
    const result = await (fileIo as Record<string, any>)[name]({ esp: 0x800 }, mem, args);
    return (typeof result === "number" ? result : result.value) >>> 0;
};
/** The byte the file consists of, null if it is missing or not whole. */
async function content(vfs: VirtualFileSystem, path: string): Promise<number | null> {
    const handle = await vfs.open(path, 0x80000000, 3);
    if (!handle || vfs.getFileSize(path) !== SIZE) return null;
    const bytes = await vfs.read(handle, SIZE);
    return bytes.length === SIZE && bytes.every(b => b === bytes[0]) ? bytes[0]! : null;
}
afterAll(() => {
    resetFileIoState();
    Object.assign(system, { fileSystem: saved.fileSystem, scheduler: saved.scheduler, process: saved.process });
    (globalThis as any).navigator = saved.navigator;
});

test("a tab closed at any moment of a move leaves the save under one of its names", async () => {
    const root = installFakeOpfs();
    const vfs = await mount();
    Mem.bind(() => mem);
    system.fileSystem = vfs;
    system.scheduler = new Scheduler();
    system.process = { getCurrentMemory: () => mem, memory: { alloc: () => 0x5000 }, resetGeneration: 0,
        addressSpace: { validateRange: (at: number, size: number) => at > 0 && at + size <= mem.length } };
    resetFileIoState();
    vfs.writeSync(vfs.openSync(QUICK, 0x40000000, 2)!, new Uint8Array(SIZE).fill(7));
    await vfs.flushAll();

    const recorder = recordCrashPoints(root);
    try {
        expect(await call("MoveFileA", text(0x1000, QUICK), text(0x1400, OLD))).toBe(1);
        await vfs.flushAll();
    } finally { recorder.stop(); }
    expect(recorder.points.length).toBeGreaterThan(2);
    for (const point of recorder.points) {
        restoreCrashPoint(point);
        const next = await mount(), found = [await content(next, QUICK), await content(next, OLD)];
        expect([point.after, found.includes(7)]).toEqual([point.after, true]);
    }
    restoreCrashPoint(recorder.points.at(-1)!);
    const last = await mount();
    expect([await content(last, QUICK), await content(last, OLD)]).toEqual([null, 7]);
});
