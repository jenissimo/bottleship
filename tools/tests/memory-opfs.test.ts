import { expect, test } from 'bun:test';
import { MemoryFolder, persistentStorageBlocked, keepFilesInMemoryWhenBlocked } from '../../src/worker/runtime/filesystem/memory-opfs';

const named = (name: string) => expect.objectContaining({ name });
const reason = (p: Promise<unknown>) => p.then(() => null, e => e);

test('storage that opens, or fails for another reason, is left alone', async () => {
    const real = {} as FileSystemDirectoryHandle;
    const open = { getDirectory: async () => real };
    expect(await keepFilesInMemoryWhenBlocked(open)).toBe(false);
    expect(await open.getDirectory()).toBe(real);
    const broken = { getDirectory: async (): Promise<FileSystemDirectoryHandle> => { throw new DOMException('x', 'UnknownError'); } };
    expect(await keepFilesInMemoryWhenBlocked(broken)).toBe(false);
    expect(await keepFilesInMemoryWhenBlocked(undefined)).toBe(false);
    expect(persistentStorageBlocked()).toBe(false);
});

test('a SecurityError swaps in one shared memory root', async () => {
    const storage = { getDirectory: async (): Promise<FileSystemDirectoryHandle> => { throw new DOMException('insecure', 'SecurityError'); } };
    expect(await keepFilesInMemoryWhenBlocked(storage)).toBe(true);
    expect(persistentStorageBlocked()).toBe(true);
    const root = await storage.getDirectory();
    await root.getDirectoryHandle('bottleship', { create: true });
    expect(await (await storage.getDirectory()).getDirectoryHandle('bottleship')).toBeDefined();
});

test('files behave like OPFS files', async () => {
    const root = new MemoryFolder();
    expect(await reason(root.getFileHandle('x'))).toEqual(named('NotFoundError'));
    const file = await root.getFileHandle('x', { create: true });
    expect(await reason(root.getDirectoryHandle('x'))).toEqual(named('TypeMismatchError'));
    const writer = await file.createWritable() as unknown as FileSystemWritableFileStream;
    await writer.write('hallo');
    await writer.write({ type: 'write', position: 1, data: new Uint8Array([65]) });
    expect(await (await file.getFile()).text()).toBe('');
    await writer.close();
    expect(await (await file.getFile()).text()).toBe('hAllo');

    const access = await file.createSyncAccessHandle();
    expect(await reason(file.createSyncAccessHandle())).toEqual(named('NoModificationAllowedError'));
    expect(await reason(root.removeEntry('x'))).toEqual(named('NoModificationAllowedError'));
    access.write(new Uint8Array([49, 50]), { at: 8 });
    const out = new Uint8Array(4);
    expect(access.read(out, { at: 7 })).toBe(3);
    expect([...out]).toEqual([0, 49, 50, 0]);
    access.truncate(2);
    access.close();
    expect(() => access.getSize()).toThrow();

    await file.move('y');
    const names: string[] = [];
    for await (const [name] of root.entries()) names.push(name);
    expect(names).toEqual(['y']);
    expect(await root.resolve(file)).toEqual(['y']);
});

test('a filled folder needs recursive removal', async () => {
    const root = new MemoryFolder();
    await (await root.getDirectoryHandle('a', { create: true })).getFileHandle('b', { create: true });
    expect(await reason(root.removeEntry('a'))).toEqual(named('InvalidModificationError'));
    await root.removeEntry('a', { recursive: true });
    expect(root.children.size).toBe(0);
});
