import {afterAll, expect, spyOn, test} from 'bun:test';
import {readCompoundStreams, writeCompoundStreams} from '@bottleship/formats/msi';
import type {Process} from '../../src/worker/core/process';
import {Mem} from '../../src/worker/core/memory/mem-accessor';
import {System} from '../../src/worker/core/system';
import {ThunkGenerator} from '../../src/worker/core/thunking/thunk-generator';
import type {ThunkImplementation, X86Context} from '../../src/worker/core/thunking/thunk-dispatcher';
import {StructuredStorage} from '../../src/worker/modules/ole32-storage';
import {VirtualFileSystem} from '../../src/worker/runtime/filesystem/vfs';
import {FakeFileHandle, findFakeByName, installFakeOpfs} from './fixtures/fake-opfs';
import {preserveComVtableOwners, preserveMemBinding} from './helpers/scoped-process-state';

preserveMemBinding();
preserveComVtableOwners();

const navigatorBefore = globalThis.navigator;
afterAll(() => { Object.defineProperty(globalThis, 'navigator', {configurable: true, value: navigatorBefore}); });

test('compound files round-trip empty, mini FAT, FAT and extended DIFAT chains', () => {
    const sizes = [0, 63, 65, 4095, 4096, 8 * 1024 * 1024];
    const streams = new Map(sizes.map((size, i) => ['Stream' + i, new Uint8Array(size).fill(i + 1)]));
    const compound = writeCompoundStreams(streams);
    expect(compound.slice(0, 8)).toEqual(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
    expect(new DataView(compound.buffer).getUint32(72, true)).toBeGreaterThan(0);
    expect(readCompoundStreams(compound, true)).toEqual(streams);
    expect(readCompoundStreams(writeCompoundStreams(new Map()), true).size).toBe(0);
    expect(() => writeCompoundStreams(new Map([['Stream', new Uint8Array()], ['STREAM', new Uint8Array()]]))).toThrow();
});

function storageHarness() {
    const opfs = installFakeOpfs();
    const system = System.getInstance();
    const previous = system.fileSystem;
    const mem = new Uint8Array(0x400000);
    const view = new DataView(mem.buffer);
    Mem.bind(() => mem, (a, n) => a >= 0 && a + n <= mem.length);
    const writeWide = (ptr: number, value: string) => {
        for (let i = 0; i < value.length; i++) view.setUint16(ptr + 2 * i, value.charCodeAt(i), true);
        view.setUint16(ptr + 2 * value.length, 0, true);
    };
    writeWide(0x90000, 'C:\\slot.sav');
    writeWide(0x90100, 'state');

    const handlers = new Map<string, Record<string, ThunkImplementation>>();
    const generator = new ThunkGenerator();
    generator.setBaseAddress(0x1000);
    let next = 0x100000;
    const alloc = (bytes: number) => { const address = next; next += Math.max(4, (bytes + 3) & ~3); return address; };
    const process = {
        memory: {alloc, allocAt: () => undefined, allocSystemBlock: alloc, freeSystemBlock: () => undefined},
        dispatcher: {
            registerModule: (name: string, methods: Record<string, ThunkImplementation>) => { handlers.set(name, methods); },
            applyPendingRegistrations: () => undefined,
        },
        thunkGenerator: generator,
        getCurrentMemory: () => mem,
    } as unknown as Process;
    const call = (iface: string, method: string, ...args: number[]) => handlers.get(iface)![method]!({} as X86Context, mem, args);
    const fromDisk = async () => {
        const vfs = new VirtualFileSystem();
        await vfs.initOverlay('test:structured-storage');
        await vfs.ensureOverlayIndex();
        return vfs;
    };
    return {opfs, system, previous, mem, view, writeWide, alloc, process, call, fromDisk};
}

test('direct structured storage writes, commits, and reopens a Win32 compound save in fresh OPFS', async () => {
    const {opfs, system, previous, mem, view, writeWide, alloc, process, call, fromDisk} = storageHarness();

    try {
        system.fileSystem = await fromDisk();
        const storage = new StructuredStorage(process, alloc);
        expect(await system.fileSystem.createDirectory('C:\\TEMP')).toBe(true);
        const tempMode = 0x04001012; // STGM_DELETEONRELEASE | STGM_CREATE | STGM_SHARE_EXCLUSIVE | STGM_READWRITE
        expect(await storage.open(mem, [0, tempMode, 0, 0x90200], true)).toBe(0);
        const temporary = view.getUint32(0x90200, true);
        expect(call('ole32-istorage', 'Stat', temporary, 0x90400, 0)).toBe(0);
        const namePtr = view.getUint32(0x90400, true);
        let tempPath = '';
        for (let ptr = namePtr; view.getUint16(ptr, true); ptr += 2) tempPath += String.fromCharCode(view.getUint16(ptr, true));
        expect(tempPath).toMatch(/stg-.*\.tmp$/i);
        expect(system.fileSystem.fileExists(tempPath)).toBe(true);
        expect(call('ole32-istorage', 'CreateStream', temporary, 0x90100, 0x1012, 0, 0, 0x90204)).toBe(0);
        const tempStream = view.getUint32(0x90204, true);
        expect(call('ole32-istream', 'Write', tempStream, 0x90300, 1, 0)).toBe(0);
        expect(await call('ole32-istorage', 'Commit', temporary, 0)).toBe(0);
        await call('ole32-istream', 'Release', tempStream);
        await call('ole32-istorage', 'Release', temporary);
        expect(system.fileSystem.fileExists(tempPath)).toBe(false);
        expect(await storage.open(mem, [0, 0, 0x10, 0, 0, 0x90200], false)).toBe(0x80030057);

        expect(await storage.open(mem, [0x90000, 0x1012, 0, 0x90200], true)).toBe(0);
        const root = view.getUint32(0x90200, true);
        expect(await storage.open(mem, [0x90000, 0, 0x12, 0, 0, 0x90220], false)).toBe(0x80030020);
        expect(call('ole32-istorage', 'CreateStream', root, 0x90100, 0x1012, 0, 0, 0x90204)).toBe(0);
        const stream = view.getUint32(0x90204, true);
        mem.set([3, 7, 11], 0x90300);
        expect(call('ole32-istream', 'Write', stream, 0x90300, 3, 0x90208)).toBe(0);
        expect(view.getUint32(0x90208, true)).toBe(3);
        expect(call('ole32-istream', 'Seek', stream, 5, 0, 0, 0)).toBe(0);
        expect(call('ole32-istream', 'Write', stream, 0x90300, 1, 0)).toBe(0);
        expect(await call('ole32-istorage', 'Commit', root, 0)).toBe(0);
        const slot = findFakeByName(opfs, 'slot.sav')!;
        const committed = slot.data.slice();
        expect(call('ole32-istream', 'Seek', stream, 0, 0, 0, 0)).toBe(0);
        mem.set([99], 0x90300);
        expect(call('ole32-istream', 'Write', stream, 0x90300, 1, 0)).toBe(0);
        const createWritable = FakeFileHandle.prototype.createWritable;
        const failClose = spyOn(FakeFileHandle.prototype, 'createWritable').mockImplementation(async function (this: FakeFileHandle, options) {
            const writable = await createWritable.call(this, options);
            if (this.file === slot) writable.close = async () => { throw new Error('Injected OPFS commit failure'); };
            return writable;
        });
        try {
            expect(await call('ole32-istorage', 'Commit', root, 0)).toBe(0x8003001d);
            const fresh = await fromDisk();
            const file = await fresh.open('C:\\slot.sav', 0x80000000, 3);
            expect(file).not.toBeNull();
            expect(await fresh.read(file!, committed.length + 1)).toEqual(committed);
        } finally {
            failClose.mockRestore();
        }
        expect(call('ole32-istream', 'Seek', stream, 0, 0, 0, 0)).toBe(0);
        mem.set([3], 0x90300);
        expect(call('ole32-istream', 'Write', stream, 0x90300, 1, 0)).toBe(0);
        expect(await call('ole32-istorage', 'Commit', root, 0)).toBe(0);
        await call('ole32-istream', 'Release', stream);
        await call('ole32-istorage', 'Release', root);
        expect(storage.hasOpenObjects).toBe(false);

        system.fileSystem = await fromDisk();
        writeWide(0x90100, 'STATE');
        const reopened = new StructuredStorage(process, alloc);
        expect(await reopened.open(mem, [0x90000, 0, 0x20, 0, 0, 0x90200], false)).toBe(0);
        const reloadedRoot = view.getUint32(0x90200, true);
        expect(await reopened.open(mem, [0x90000, 0, 0x20, 0, 0, 0x90220], false)).toBe(0);
        const secondReader = view.getUint32(0x90220, true);
        expect(await reopened.open(mem, [0x90000, 0, 0x12, 0, 0, 0x90224], false)).toBe(0x80030020);
        expect(call('ole32-istorage', 'OpenStream', reloadedRoot, 0x90100, 0, 0x10, 0, 0x90204)).toBe(0);
        const reloadedStream = view.getUint32(0x90204, true);
        expect(call('ole32-istream', 'Read', reloadedStream, 0x90300, 8, 0x90208)).toBe(1);
        expect(view.getUint32(0x90208, true)).toBe(6);
        expect([...mem.slice(0x90300, 0x90306)]).toEqual([3, 7, 11, 0, 0, 3]);
        await call('ole32-istream', 'Release', reloadedStream);
        await call('ole32-istorage', 'Release', reloadedRoot);
        expect(await reopened.open(mem, [0x90000, 0, 0x10, 0, 0, 0x90224], false)).toBe(0x80030020);
        await call('ole32-istorage', 'Release', secondReader);
        expect(await reopened.open(mem, [0x90000, 0, 0x12, 0, 0, 0x90224], false)).toBe(0);
        await call('ole32-istorage', 'Release', view.getUint32(0x90224, true));
        expect(reopened.hasOpenObjects).toBe(false);
    } finally {
        system.fileSystem = previous;
    }
});

function saveHarness() {
    const harness = storageHarness(), {mem, view, writeWide, alloc, process, call, fromDisk} = harness;
    const save = async (storage: StructuredStorage, value: number, between = async () => {}, finish = true) => {
        expect(await storage.open(mem, [0x90000, 0x1012, 0, 0x90200], true)).toBe(0);
        const root = view.getUint32(0x90200, true);
        await between();
        for (const name of ['Description', 'Contents']) {
            writeWide(0x90100, name);
            expect(call('ole32-istorage', 'CreateStream', root, 0x90100, 0x1012, 0, 0, 0x90204)).toBe(0);
            const stream = view.getUint32(0x90204, true);
            mem.fill(value, 0x91000, 0x92000);
            expect(call('ole32-istream', 'Write', stream, 0x91000, 0x1000, 0)).toBe(0);
            expect(await call('ole32-istream', 'Commit', stream, 0)).toBe(0);
            await call('ole32-istream', 'Release', stream);
            expect(await call('ole32-istorage', 'Commit', root, 0)).toBe(0);
            await between();
        }
        if (finish) await call('ole32-istorage', 'Release', root);
        return root;
    };
    const streams = async () => {
        const vfs = await fromDisk();
        const file = await vfs.open('C:\\slot.sav', 0x80000000, 3);
        const data = readCompoundStreams(await vfs.read(file!, vfs.getFileSize('C:\\slot.sav')), true);
        return new Map(Array.from(data, ([name, bytes]) => [name, bytes[0]]));
    };
    const whole = (value: number) => new Map([['Description', value], ['Contents', value]]);
    return {...harness, save, streams, whole, storage: () => new StructuredStorage(process, alloc)};
}

test('a compound save over an existing one reaches the disk as a whole', async () => {
    const {system, previous, call, fromDisk, save, streams, whole, storage: create} = saveHarness();
    const timers = spyOn(globalThis, 'setTimeout');

    try {
        system.fileSystem = await fromDisk();
        const storage = create();
        await save(storage, 1);
        expect(await streams()).toEqual(whole(1));

        await save(storage, 2, async () => { expect(await streams()).toEqual(whole(1)); });
        expect(await streams()).toEqual(whole(2));

        // A document the game keeps open is written once it has been left alone for a while.
        timers.mockClear();
        const root = await save(storage, 3, undefined, false);
        expect(await streams()).toEqual(whole(2));
        const idle = timers.mock.calls.filter(([, delay]) => delay === 15_000);
        expect(idle).toHaveLength(4);
        (idle.at(-1)![0] as () => void)();
        await Bun.sleep(20);
        expect(await streams()).toEqual(whole(3));
        await call('ole32-istorage', 'Release', root);

        // A process that ends without releasing its document has saved it all the same.
        const kept = await save(storage, 5, undefined, false);
        expect(await streams()).toEqual(whole(3));
        await storage.finish();
        expect(await streams()).toEqual(whole(5));
        await call('ole32-istorage', 'Release', kept);

        // One that is dropped leaves the old save alone.
        const dropped = await save(storage, 6, undefined, false);
        storage.discard();
        await storage.finish();
        expect(await streams()).toEqual(whole(5));
        await call('ole32-istorage', 'Release', dropped);
        expect(await streams()).toEqual(whole(6));

        expect(storage.hasOpenObjects).toBe(false);
    } finally {
        timers.mockRestore();
        system.fileSystem = previous;
    }
});

test.each(['is released', 'stays open', 'belongs to a process that ends'])('a full disk keeps the old compound save until there is room for the new one: the document %s', async (how) => {
    const {system, previous, mem, view, save, streams, whole, call, fromDisk, storage: create} = saveHarness();
    const timers = spyOn(globalThis, 'setTimeout');
    const {createSyncAccessHandle, createWritable} = FakeFileHandle.prototype;
    let full = false;
    // Room for a small file, not for a save of 8 KB.
    const check = (end: number) => { if (full && end > 4096) throw Object.assign(new Error('no room'), {name: 'QuotaExceededError'}); };
    FakeFileHandle.prototype.createSyncAccessHandle = async function () {
        const handle = await createSyncAccessHandle.call(this), write = handle.write.bind(handle), truncate = handle.truncate.bind(handle);
        handle.write = (bytes, options) => { check(options.at + bytes.length); return write(bytes, options); };
        handle.truncate = size => { check(size); truncate(size); };
        return handle;
    };
    FakeFileHandle.prototype.createWritable = async function (options) {
        const writable = await createWritable.call(this, options), write = writable.write.bind(writable);
        writable.write = async chunk => { check(typeof chunk === 'string' ? chunk.length : chunk.byteLength); await write(chunk); };
        return writable;
    };

    try {
        system.fileSystem = await fromDisk();
        (system.fileSystem as any).overlay.RETRY_MS = 50;
        const storage = create();
        await save(storage, 1);
        full = true;
        timers.mockClear();
        const root = await save(storage, 2, undefined, how === 'is released');
        if (how === 'stays open') (timers.mock.calls.filter(([, delay]) => delay === 15_000).at(-1)![0] as () => void)();
        if (how === 'belongs to a process that ends') await storage.finish();
        await Bun.sleep(200);
        expect(await streams()).toEqual(whole(1));
        expect(system.fileSystem.unsavedOverlayFiles()).toEqual(['C:\\slot.sav']);

        // Another file that does fit is no reason to call the save safe.
        const other = await system.fileSystem.open('C:\\other.cfg', 0x40000000, 2);
        await system.fileSystem.write(other!, new Uint8Array(100));
        await system.fileSystem.flushFile('C:\\other.cfg');
        await Bun.sleep(200);
        expect(system.fileSystem.unsavedOverlayFiles()).toEqual(['C:\\slot.sav']);

        // The game itself goes on with the new save.
        if (how !== 'is released') await call('ole32-istorage', 'Release', root);
        expect(await storage.open(mem, [0x90000, 0, 0x20, 0, 0, 0x90200], false)).toBe(0);
        expect(call('ole32-istorage', 'OpenStream', view.getUint32(0x90200, true), 0x90100, 0, 0x10, 0, 0x90204)).toBe(0);
        expect(call('ole32-istream', 'Read', view.getUint32(0x90204, true), 0x90300, 1, 0)).toBe(0);
        expect(mem[0x90300]).toBe(2);
        await call('ole32-istream', 'Release', view.getUint32(0x90204, true));
        await call('ole32-istorage', 'Release', view.getUint32(0x90200, true));

        full = false;
        for (let i = 0; i < 100 && system.fileSystem.unsavedOverlayFiles().length > 0; i++) await Bun.sleep(30);
        expect(await streams()).toEqual(whole(2));
        expect(system.fileSystem.unsavedOverlayFiles()).toEqual([]);
    } finally {
        Object.assign(FakeFileHandle.prototype, {createSyncAccessHandle, createWritable});
        timers.mockRestore();
        await system.fileSystem.flushAll();
        system.fileSystem = previous;
    }
});
