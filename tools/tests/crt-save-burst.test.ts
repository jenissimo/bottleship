import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ZipArchive } from "@bottleship/formats/zip";
import { System } from "../../src/worker/core/system";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { Crtdll } from "../../src/worker/modules/crtdll";
import { Msvcrt } from "../../src/worker/modules/msvcrt";
import { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import { FakeDirHandle, FakeFileHandle, findFakeByName, installFakeOpfs } from "./fixtures/fake-opfs";

const NAMES = Array.from({ length: 12 }, (_, i) => `slot${i}.dat`);
const GENERIC_READ = 0x80000000, GENERIC_WRITE = 0x40000000, CREATE_ALWAYS = 2, OPEN_EXISTING = 3;
const openSyncHandle = FakeFileHandle.prototype.createSyncAccessHandle;
const openWritable = FakeFileHandle.prototype.createWritable;
const never = new Promise<never>(() => {});
const originalNavigator = globalThis.navigator;
const settle = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

let root: FakeDirHandle, vfs: VirtualFileSystem, savedFileSystem: unknown, budget: number, generation = 0;

async function mount(): Promise<void> {
    vfs = new VirtualFileSystem();
    vfs.mountRom(null as unknown as ZipArchive, "rom", new Map());
    await vfs.initOverlay("test:crt-burst");
    await vfs.ensureOverlayIndex();
    (System.getInstance() as any).fileSystem = vfs;
}

const crts: Record<string, () => (fd: number) => number> = {
    msvcrt: () => {
        const crt = Object.create(Msvcrt.prototype);
        Object.assign(crt, { fds: new Map(), fdHandles: new Map(), handleFds: new Map(), temporaryFiles: new Map(), setErrno: () => true });
        current = crt;
        return fd => crt.close(fd);
    },
    crtdll: () => {
        const crt = new Crtdll() as any;
        current = crt;
        return fd => crt.close(fd);
    },
};
let current: any;

function save(close: (fd: number) => number, name: string, byte: number, access = GENERIC_WRITE, disposition = CREATE_ALWAYS): void {
    const handle = vfs.openSync(`C:\\${name}`, access, disposition)!;
    if (access & GENERIC_WRITE) vfs.writeSync(handle, new Uint8Array(64).fill(byte));
    current.fds.set(5, handle);
    expect(close(5)).toBe(0);
}
const stored = (name: string) => findFakeByName(root, name)?.data[0];
const states = () => [...new Set(NAMES.map(stored))];

beforeEach(async () => {
    savedFileSystem = System.getInstance().fileSystem;
    root = installFakeOpfs();
    budget = Infinity;
    const born = ++generation;
    const allowed = (name: string) => {
        if (!name.endsWith(".dat")) return true;
        return born === generation && budget-- > 0;
    };
    FakeFileHandle.prototype.createSyncAccessHandle = async function () { return allowed(this.name) ? openSyncHandle.call(this) : never; };
    FakeFileHandle.prototype.createWritable = async function (options) { return allowed(this.name) ? openWritable.call(this, options) : never; };
    Mem.bind(() => new Uint8Array(0x1000));
    await mount();
});
afterEach(() => {
    generation++;
    FakeFileHandle.prototype.createSyncAccessHandle = openSyncHandle;
    FakeFileHandle.prototype.createWritable = openWritable;
    (System.getInstance() as any).fileSystem = savedFileSystem;
    (globalThis as any).navigator = originalNavigator;
});

describe("a save over many files closed through the C runtime", () => {
    for (const [name, make] of Object.entries(crts)) {
        test(`${name}: a tab closed between two files leaves one whole save`, async () => {
            const close = make();
            for (const file of NAMES) save(close, file, 1);
            await vfs.flushAll();
            expect(states()).toEqual([1]);
            budget = 5;
            for (const file of NAMES) save(close, file, 2);
            await settle(450);
            expect(states().sort()).toEqual([1, 2]);
            budget = Infinity;
            await mount();
            expect(states()).toEqual([2]);
        });

        test(`${name}: closing a file opened for reading starts no commit`, async () => {
            const close = make();
            const handle = vfs.openSync("C:\\slot0.dat", GENERIC_WRITE, CREATE_ALWAYS)!;
            vfs.writeSync(handle, new Uint8Array(64).fill(1));
            const held: string[] = [];
            vfs.holdFlushUnlessRepeated = path => { held.push(path); };
            save(close, "slot0.dat", 1, GENERIC_READ, OPEN_EXISTING);
            expect(held).toEqual([]);
        });
    }

    test("a file closed with every line is not committed every time, and its last line is kept", async () => {
        const close = crts.msvcrt!();
        const open = FakeFileHandle.prototype.createWritable;
        let commits = 0;
        FakeFileHandle.prototype.createWritable = async function (options) { commits++; return open.call(this, options); };
        for (let line = 1; line <= 40; line++) {
            save(close, "slot0.dat", line);
            await settle(25);
        }
        expect(commits).toBeLessThanOrEqual(3);
        await vfs.flushAll();
        expect(stored("slot0.dat")).toBe(40);
    });
});
