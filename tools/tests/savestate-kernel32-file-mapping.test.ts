import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { AddressSpace } from '../../src/worker/core/memory/address-space';
import { Mem } from '../../src/worker/core/memory/mem-accessor';
import { MemoryManager, type Process } from '../../src/worker/core/process';
import { SystemResourceProvider } from '../../src/worker/core/resources/system-resource-provider';
import { System } from '../../src/worker/core/system';
import { Advapi32 } from '../../src/worker/modules/advapi32';
import { exports as fileIo, resetFileIoState } from '../../src/worker/modules/kernel32/file-io';
import type { VirtualFileSystem } from '../../src/worker/runtime/filesystem/vfs';
import { registerCoreParticipants } from '../../src/worker/savestate/core-participants';
import { newObjectGraph, restoreObjectGraph } from '../../src/worker/savestate/object-codecs';
import { savestateParticipants, type CaptureContext, type RestoreContext } from '../../src/worker/savestate/participant';
import { decodeValue, encodeValue, type SaveValue } from '../../src/worker/savestate/value-codec';
import { FileObject } from '../../src/worker/winapi/kernel32/file-object';
import { installFakeOpfs } from './fixtures/fake-opfs';
import { preserveMemBinding, preserveSavestateParticipants } from './helpers/scoped-process-state';
import { contents, mountShipped } from './helpers/shipped-files';

preserveMemBinding();
preserveSavestateParticipants();

const system = System.getInstance();
const originalProcess = system.process;
const originalProvider = system.resourceProvider;
const originalFiles = system.fileSystem;
const name = 0x100000;
const { vaCacheEnable } = globalThis as unknown as { vaCacheEnable: (on: boolean) => void };
let ram: Uint8Array;
let addressSpace: AddressSpace;
let memory: MemoryManager;

function freshProcess(bytes = new Uint8Array(4 << 20)): void {
    ram = bytes;
    addressSpace = new AddressSpace(() => ram);
    memory = new MemoryManager(addressSpace);
    system.resourceProvider = new SystemResourceProvider();
    system.process = { addressSpace, memory, resourceProvider: system.resourceProvider, getCurrentMemory: () => ram } as Process;
    Mem.bind(() => ram, (base, size, perms) => addressSpace.validateRange(base, size, perms));
    resetFileIoState();
}

function call(method: string, ...args: number[]) {
    return fileIo[method]!({} as never, ram, args);
}

/** `migrate` makes the state one that an older version has written and this one has read. */
function roundTrip(migrate = (state: SaveValue): SaveValue => state): void {
    const [participant, pages] = ['resources', 'kernel32-memory'].map(id => savestateParticipants.all().find(p => p.id === id)!);
    const graph = newObjectGraph(), blobs: Uint8Array[] = [];
    const ctx = { ...graph, blob: (bytes: Uint8Array) => String(blobs.push(bytes.slice())) } as CaptureContext;
    const state = migrate(participant!.capture(ctx));
    const snapshot = encodeValue([state, pages!.capture(ctx), graph.objects] as SaveValue);
    const savedAddressSpace = addressSpace.captureState();
    const savedMemory = memory.captureState();
    freshProcess(ram.slice());
    addressSpace.restoreState(savedAddressSpace);
    memory.restoreState(savedMemory);
    const [saved, savedPages, objects] = decodeValue(snapshot) as [SaveValue, SaveValue, Array<[string, SaveValue]>];
    const restored = { ...restoreObjectGraph(objects), blob: (key: string) => blobs[Number(key) - 1]! } as RestoreContext;
    pages!.restore(savedPages, restored);
    participant!.restore(saved, restored);
}

beforeEach(() => {
    // Freed memory has to be free at once.
    vaCacheEnable(false);
    freshProcess();
    addressSpace.registerRegion({ base: name, size: 2 << 20, kind: 'HEAP', perms: 'rw', owner: 'Layout' });
    memory.refreshLayoutBuckets();
    expect(memory.alloc(128)).toBe(name);
    ram.set(new TextEncoder().encode('section\0'), name);
    const wide = new Uint16Array(ram.buffer, name + 64, 8);
    wide.set([...('section\0')].map(c => c.charCodeAt(0)));
    registerCoreParticipants();
});

afterEach(() => {
    vaCacheEnable(true);
    resetFileIoState();
    system.process = originalProcess;
    system.resourceProvider = originalProvider;
});

test('restores a named pagefile section and both views after the last handle closes', async () => {
    const section = call('CreateFileMappingA', 0xffffffff, 0, 4, 0, 0x20000, name) as number;
    const a = await call('MapViewOfFile', section, 2, 0, 0, 64) as number;
    const b = await call('MapViewOfFile', section, 4, 0, 0x10000, 64) as number;
    const alias = call('OpenFileMappingW', 4, 0, name + 64) as number;
    expect(alias).not.toBe(section);
    expect(system.resourceProvider.getKernelObject(alias)).toBe(system.resourceProvider.getKernelObject(section));
    expect(call('CloseHandle', section)).toBe(1);
    expect(call('CloseHandle', alias)).toBe(1);
    Mem.writeUint32(a + 16, 0xabcd1234);
    Mem.writeUint32(b + 16, 0x98765432);

    roundTrip();

    expect(system.resourceProvider.getKernelObject(section)).toBeNull();
    expect(Mem.readUint32(a + 16)).toBe(0xabcd1234);
    expect(Mem.readUint32(b + 16)).toBe(0x98765432);
    expect([b, allocations().includes(a)]).toEqual([a + 0x10000, true]);
    const reopened = call('OpenFileMappingA', 4, 0, name) as number;
    expect(reopened).toBeGreaterThan(0);
    expect(system.resourceProvider.getKernelObject(reopened)).toMatchObject({ kind: 'file_mapping', file: null, size: 0x20000, protect: 4, name: 'section' });
    expect([call('UnmapViewOfFile', a), call('UnmapViewOfFile', b)]).toEqual([1, 1]);
    // Its contents stay with the last handle.
    expect(allocations()).toContain(a);
    expect(call('CloseHandle', reopened)).toBe(1);
    expect(allocations()).not.toContain(a);
    expect(call('OpenFileMappingA', 4, 0, name)).toBe(0);
});

test('restores independently closable handles from repeated CreateFileMapping calls', async () => {
    const first = call('CreateFileMappingA', 0xffffffff, 0, 4, 0, 0x20000, name) as number;
    const second = call('CreateFileMappingW', 0xffffffff, 0, 4, 0, 0x10000, name + 64) as number;
    expect(system.scheduler.getLastError()).toBe(183);
    expect(second).not.toBe(first);
    expect(system.resourceProvider.getKernelObject(second)).toBe(system.resourceProvider.getKernelObject(first));

    roundTrip();

    expect(system.resourceProvider.getKernelObject(second)).toBe(system.resourceProvider.getKernelObject(first));
    expect(call('CloseHandle', first)).toBe(1);
    expect(system.resourceProvider.getKernelObject(first)).toBeNull();
    expect(system.resourceProvider.getKernelObject(second)).toMatchObject({ name: 'section', size: 0x20000 });
    const view = await call('MapViewOfFile', second, 4, 0, 0, 64) as number;
    expect(view).toBeGreaterThan(0);
    expect(call('CloseHandle', second)).toBe(1);
    const reopened = call('OpenFileMappingA', 4, 0, name) as number;
    expect(reopened).toBeGreaterThan(0);
    expect(system.resourceProvider.getKernelObject(reopened)).toMatchObject({ name: 'section', size: 0x20000 });
    expect(call('CloseHandle', reopened)).toBe(1);
    expect(call('UnmapViewOfFile', view)).toBe(1);
    expect(call('OpenFileMappingA', 4, 0, name)).toBe(0);
});

function allocations(): number[] {
    return memory.captureState().allocs.map(([base]) => base);
}

describe('a mapped file', () => {
    const { navigator } = globalThis;
    let games = 0, files: VirtualFileSystem;
    beforeEach(async () => {
        installFakeOpfs();
        files = await mountShipped('test:savestate-file-mapping-' + ++games, { 'test.dat': new Array(0x40000).fill(3) });
        Object.assign(system, { fileSystem: files });
    });
    afterEach(() => { Object.assign(system, { fileSystem: originalFiles }); });
    afterAll(() => { (globalThis as unknown as { navigator: unknown }).navigator = navigator; });

    /** A named section of the file. No handle of the file is open. */
    function section(): number {
        const source = system.resourceProvider.registerFileHandle(new FileObject(files.openSync('C:\\test.dat', 0xc0000000, 3)!));
        const handle = call('CreateFileMappingW', source, 0, 4, 0, 0x40000, name + 64) as number;
        expect(call('CloseHandle', source)).toBe(1);
        return handle;
    }
    const bytesAt = async (at: number, count: number) => (await contents(files, 'C:\\test.dat'))!.slice(at, at + count);

    test('comes back with independent write and copy views', async () => {
        const handle = section();
        const writeView = await call('MapViewOfFile', handle, 2, 0, 0x10000, 64) as number;
        const copyView = await call('MapViewOfFile', handle, 1, 0, 0x20000, 64) as number;
        Mem.writeUint32(writeView, 0xa1b2c3d4);
        Mem.writeUint32(copyView, 0x11223344);
        const alias = call('OpenFileMappingA', 4, 0, name) as number, reads = spyOn(files, 'readInto'), writes = spyOn(files, 'writeSync');
        try {
            roundTrip();

            expect(system.resourceProvider.getKernelObject(alias)).toBe(system.resourceProvider.getKernelObject(handle));
            expect([Mem.readUint32(writeView), Mem.readUint32(copyView)]).toEqual([0xa1b2c3d4, 0x11223344]);
            // A new view shows what the older one has changed and not written yet.
            expect(Mem.readUint32(call('MapViewOfFile', handle, 4, 0, 0x10000, 64) as number)).toBe(0xa1b2c3d4);
            expect([call('FlushViewOfFile', copyView, 4), call('UnmapViewOfFile', copyView)]).toEqual([1, 1]);
            expect(reads).not.toHaveBeenCalled();
            expect(writes).not.toHaveBeenCalled();
            expect(call('FlushViewOfFile', writeView, 4)).toBe(1);
            expect(writes.mock.calls.map(([{ path }, bytes]) => [path, bytes.length])).toEqual([['C:\\test.dat', 0x1000]]);
        } finally {
            reads.mockRestore();
            writes.mockRestore();
        }
        expect([await bytesAt(0xffff, 6), await bytesAt(0x20000, 4)]).toEqual([[3, 0xd4, 0xc3, 0xb2, 0xa1, 3], [3, 3, 3, 3]]);
    });

    test('of schema v2 keeps its views, which had memory of their own', async () => {
        const handle = section(), writeView = memory.alloc(64), copyView = memory.alloc(64);
        ram.fill(3, writeView, writeView + 64);
        Mem.writeUint32(writeView, 0xa1b2c3d4);
        Mem.writeUint32(copyView, 0x11223344);

        roundTrip(asV2(handle, ref => [[writeView, ref, 64, 0x10000, 2, true], [copyView, ref, 64, 0x20000, 1, false]]));

        const reader = await call('MapViewOfFile', handle, 4, 0, 0x20000, 64) as number;
        expect([Mem.readUint32(writeView), Mem.readUint32(copyView), Mem.readUint32(reader)]).toEqual([0xa1b2c3d4, 0x11223344, 0x03030303]);
        expect([call('UnmapViewOfFile', writeView), call('UnmapViewOfFile', copyView)]).toEqual([1, 1]);
        expect(allocations()).not.toContain(writeView);
        expect(allocations()).not.toContain(copyView);
        expect([await bytesAt(0xffff, 6), await bytesAt(0x20000, 4)]).toEqual([[3, 0xd4, 0xc3, 0xb2, 0xa1, 3], [3, 3, 3, 3]]);
    });
});

/** The state as version 2 had it. It listed the handles of sections with a name, and all views. */
const asV2 = (handle: number, views: (section: number) => SaveValue[]) => (state: SaveValue): SaveValue => {
    const { fileMappings, ...rest } = state as Record<string, SaveValue>, [[ref]] = (fileMappings as { sections: [[number, number]] }).sections;
    const migration = savestateParticipants.migrationFor('resources', { version: 2, schemaHash: '1796a780e89b3c64' });
    return migration!.migrate({ ...rest, fileMappings: { names: [[handle, ref]], views: views(ref) } } as SaveValue);
};

test('restores a section of schema v2 without a file', async () => {
    const handle = call('CreateFileMappingA', 0xffffffff, 0, 4, 0, 0x20000, name) as number, a = memory.alloc(64), b = memory.alloc(64);
    Mem.writeUint32(a, 0xabcd1234);
    Mem.writeUint32(b, 0x98765432);

    roundTrip(asV2(handle, ref => [[a, ref, 64, 0, 2, false], [b, ref, 64, 0x10000, 4, false]]));

    expect([Mem.readUint32(a), Mem.readUint32(b)]).toEqual([0xabcd1234, 0x98765432]);
    expect(call('CloseHandle', handle)).toBe(1);
    const reopened = call('OpenFileMappingA', 4, 0, name) as number;
    expect(call('MapViewOfFile', reopened, 4, 0, 0, 0x20000)).toBeGreaterThan(0);
    expect([call('UnmapViewOfFile', a), call('UnmapViewOfFile', b)]).toEqual([1, 1]);
});

test('restores existing resource slots from schema v1 without mappings', () => {
    const event = { kind: 'event', manualReset: true, signaled: false };
    const handle = system.resourceProvider.registerKernelObject(event);
    roundTrip(state => {
        const { fileMappings, ...previous } = state as Record<string, SaveValue>;
        expect(fileMappings).toEqual({ sections: [], contents: [], blocks: [], views: [] });
        return savestateParticipants.migrationFor('resources', { version: 1, schemaHash: 'de537d8b445269ef' })!.migrate(previous);
    });
    expect(system.resourceProvider.getKernelObject(handle)).toEqual(event);
    expect(call('OpenFileMappingA', 4, 0, name)).toBe(0);
});

test('restores an open registry key with its handle and key path', () => {
    const open = (parent: number, output: number): number => {
        const advapi = new Advapi32();
        advapi.initialize(system.process!);
        expect(advapi.exports.RegOpenKeyExA!({} as never, ram, [parent, 0, 0, 0, output])).toMatchObject({ value: 0 });
        return Mem.readUint32(output)!;
    };
    const handle = open(0x80000001, name + 96);

    roundTrip();

    const child = open(handle, name + 100);
    expect(system.resourceProvider.getKernelObject(handle)).toEqual({ kind: 'reg', key: 'HKCU' });
    expect(system.resourceProvider.getKernelObject(child)).toEqual({ kind: 'reg', key: 'HKCU' });
});
