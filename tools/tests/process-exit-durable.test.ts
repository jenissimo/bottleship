import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { ZipArchive } from '@bottleship/formats/zip';
import { System } from '../../src/worker/core/system';
import { setStallTickForTests } from '../../src/worker/core/child-vfs';
import { VirtualFileSystem } from '../../src/worker/runtime/filesystem/vfs';
import { messageBoxShown, pendingMessageBoxes } from '../../src/worker/runtime/dialog-bridge';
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

test('the notice of a crash waits for what the crash handler adds to it', async () => {
    const { scheduler, onCrash, isExiting } = system;
    system.scheduler = { terminateAllThreads() {} } as unknown as typeof scheduler;
    system.onCrash = async notice => {
        await new Promise(r => setTimeout(r, 20));
        notice.nextWithOneProcessor = true;
    };
    try {
        system.reportGuestCrash({ reason: 'test', eip: 0x401000, threadId: 1 });
        expect(await exit).toMatchObject({ crashed: true, nextWithOneProcessor: true, fault: { reason: 'test' } });
    } finally {
        Object.assign(system, { scheduler, onCrash, isExiting });
    }
});

const until = async (done: () => boolean) => { while (!done()) await new Promise(r => setTimeout(r, 5)); };
const refuseUntil = () => {
    const storage = { refused: 0, full: true };
    slowStorage(async name => {
        if (!storage.full || name !== 'full.dat') return;
        storage.refused++;
        throw new Error('QuotaExceededError');
    });
    return storage;
};
const open = (disposition: number) => vfs.openSync('C:\\full.dat', 0x40000000, disposition)!;
const loseBufferedRun = async () => {
    // Only a file too large for the content cache can lose bytes that left its buffer.
    (vfs as any).overlay.CONTENT_CACHE_MAX_FILE = 0;
    const storage = refuseUntil();
    const handle = open(2);
    vfs.writeSync(handle, new Uint8Array(64).fill(1));
    await until(() => storage.refused >= 1);
    await new Promise(r => setTimeout(r, 5));
    storage.full = false;
    return handle;
};
const exitNotice = () => { system.postProcessExitWhenDurable({ exitCode: 0 }); return exit; };

test('bytes lost in the timed flush are named although storage works again at exit', async () => {
    await loseBufferedRun();
    expect((await exitNotice()).unsavedFiles).toEqual(['C:\\full.dat']);
});

test('a later commit of another part of the file does not hide the lost bytes', async () => {
    const handle = await loseBufferedRun();
    vfs.writeSync(handle, new Uint8Array(64).fill(2));
    await vfs.flushFile('C:\\full.dat');
    const again = open(3);
    vfs.setPosition(again, 128, 0);
    vfs.writeSync(again, new Uint8Array(64).fill(3));
    await vfs.flushFile('C:\\full.dat');
    expect((await exitNotice()).unsavedFiles).toEqual(['C:\\full.dat']);
});

test('a file still in memory is saved once the storage works again', async () => {
    const storage = refuseUntil(), handle = open(2);
    vfs.writeSync(handle, new Uint8Array(64).fill(6));
    await vfs.flushFile('C:\\full.dat');
    expect(storage.refused).toBeGreaterThan(0);
    storage.full = false;
    expect(await exitNotice()).toEqual({ type: 'process_exit', exitCode: 0 });
    expect(committed('full.dat', 6)).toBe(true);
});

for (const [how, size] of [['small', 64], ['large', 600 * 1024]] as const)
    test(`writing the whole file again (${how}) makes up for the lost bytes`, async () => {
        await loseBufferedRun();
        vfs.writeSync(open(2), new Uint8Array(size).fill(4));
        expect(await exitNotice()).toEqual({ type: 'process_exit', exitCode: 0 });
        const data = findFakeByName(root, 'full.dat')!.data;
        expect(data.length).toBe(size);
        expect(data.every(b => b === 4)).toBe(true);
    });

test('overwriting every byte in place makes up for the lost bytes', async () => {
    const handle = await loseBufferedRun();
    vfs.setPosition(handle, 0, 0);
    vfs.writeSync(handle, new Uint8Array(64).fill(5));
    expect(await exitNotice()).toEqual({ type: 'process_exit', exitCode: 0 });
    expect(committed('full.dat', 5)).toBe(true);
});

test('deleting the file drops the report', async () => {
    await loseBufferedRun();
    await vfs.deleteFile('C:\\full.dat');
    expect(await exitNotice()).toEqual({ type: 'process_exit', exitCode: 0 });
});

test('a message box that is still open goes with the program', () => {
    let removed = 0;
    messageBoxShown('Quit?', 'Game', 4, () => {}, () => { removed++; });
    system.postProcessExitWhenDurable({ exitCode: 0 });
    expect([removed, pendingMessageBoxes()]).toEqual([1, []]);
});
