import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { ZipArchive } from '@bottleship/formats/zip';
import { System } from '../../src/worker/core/system';
import { setStallTickForTests } from '../../src/worker/core/child-vfs';
import { VirtualFileSystem } from '../../src/worker/runtime/filesystem/vfs';
import { FakeFileHandle, findFakeByName, installFakeOpfs, type FakeDirHandle } from './fixtures/fake-opfs';

const system = System.getInstance();
const state = system as unknown as { exitNotified: boolean; lastExit: unknown };
const originalVfs = system.fileSystem;
const originalNavigator = globalThis.navigator;
const originalPost = (globalThis as any).postMessage;
const originalSync = FakeFileHandle.prototype.createSyncAccessHandle;
const originalWritable = FakeFileHandle.prototype.createWritable;
let vfs: VirtualFileSystem, root: FakeDirHandle, exit: Promise<any>;

const slowStorage = (before: (name: string) => Promise<void>) => {
    FakeFileHandle.prototype.createSyncAccessHandle = async function () { await before(this.name); return originalSync.call(this); };
    FakeFileHandle.prototype.createWritable = async function (o) { await before(this.name); return originalWritable.call(this, o); };
};
const save = (name: string, byte: number) => {
    const handle = vfs.openSync(`C:\\${name}`, 0x40000000, 2)!;
    vfs.writeSync(handle, new Uint8Array(64).fill(byte));
};
const committed = (name: string, byte: number) => {
    const data = findFakeByName(root, name)?.data;
    return data?.length === 64 && data.every(b => b === byte);
};

beforeEach(async () => {
    root = installFakeOpfs();
    vfs = new VirtualFileSystem();
    vfs.mountRom(null as unknown as ZipArchive, 'rom', new Map());
    await vfs.initOverlay('test:exit');
    system.fileSystem = vfs;
    state.exitNotified = false;
    state.lastExit = null;
    exit = new Promise(resolve => {
        (globalThis as any).postMessage = (m: any) => { if (m?.type === 'process_exit') resolve(m); };
    });
});

afterEach(async () => {
    FakeFileHandle.prototype.createSyncAccessHandle = originalSync;
    FakeFileHandle.prototype.createWritable = originalWritable;
    setStallTickForTests(1000);
    await vfs.flushAll();
    system.fileSystem = originalVfs;
    state.exitNotified = false;
    state.lastExit = null;
    (globalThis as any).postMessage = originalPost;
    (globalThis as any).navigator = originalNavigator;
});

test('the exit notice waits for every file on storage slower than any fixed budget', async () => {
    let device = Promise.resolve();
    slowStorage(() => device = device.then(() => new Promise<void>(r => setTimeout(r, 25))));
    const names = Array.from({ length: 200 }, (_, i) => `save${i}.dat`);
    names.forEach((n, i) => save(n, i + 1));
    system.postProcessExitWhenDurable({ exitCode: 0 });
    const notice = await exit;
    expect(names.filter((n, i) => !committed(n, i + 1))).toEqual([]);
    expect(notice).toEqual({ type: 'process_exit', exitCode: 0 });
}, 60_000);

test('a flush that stands still ends the wait and names what was not saved', async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    slowStorage(name => name === 'stuck.dat' ? gate : Promise.resolve());
    setStallTickForTests(5);
    save('good.dat', 1);
    save('stuck.dat', 2);
    system.postProcessExitWhenDurable({ exitCode: 3 });
    const notice = await exit;
    release();
    expect(notice).toMatchObject({ exitCode: 3, flushStalled: true });
    expect(notice.unsavedFiles).toEqual(['C:\\stuck.dat']);
    expect(committed('good.dat', 1)).toBe(true);
});

test('a write the storage refuses is reported instead of dropped in silence', async () => {
    slowStorage(async name => { if (name === 'full.dat') throw new Error('QuotaExceededError'); });
    save('good.dat', 1);
    save('full.dat', 2);
    system.postProcessExitWhenDurable({ exitCode: 0 });
    const notice = await exit;
    expect(notice.unsavedFiles).toEqual(['C:\\full.dat']);
    expect(notice.flushStalled).toBeUndefined();
    expect(committed('good.dat', 1)).toBe(true);
});
