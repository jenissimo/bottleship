import { afterEach, beforeEach, expect, test } from 'bun:test';
import { System } from '../../src/worker/core/system';
import { Process } from '../../src/worker/core/process';
import { SystemResourceProvider } from '../../src/worker/core/resources/system-resource-provider';
import { Mem } from '../../src/worker/core/memory/mem-accessor';
import { exports as fileIo, resetFileIoState } from '../../src/worker/modules/kernel32/file-io';

const system = System.getInstance(), scheduler = system.scheduler, resources = system.resourceProvider;
const savedProcess = system.process;
const savedId = scheduler.getCurrentThreadId, savedError = scheduler.setLastError, savedOwnerError = scheduler.setLastErrorForThread;
const savedMem = Object.getOwnPropertyDescriptors(Mem);
let ram: Uint8Array, owner: Process, errors: number[], handles: number[];
const ctx = {} as never;
const get = (address: number) => new DataView(ram.buffer).getUint32(address, true);
function invoke(api: string, args: number[]) { return fileIo[api]!(ctx, ram, args); }
function port() {
    const handle = invoke('CreateIoCompletionPort', [0xffffffff, 0, 0, 0]) as number;
    handles.push(handle);
    return {handle, object: resources.getKernelObject(handle)};
}
function duplicate(handle: number, flags = 2) {
    const result = fileIo.DuplicateHandle!(ctx, ram, [0xffffffff, handle, 0xffffffff, 0x10020, 0, 0, flags]);
    expect(result).toBe(1);
    const copy = get(0x10020); handles.push(copy);
    if (flags & 1) expect(copy).toBe(handle); // Native same-process CLOSE_SOURCE reuses this slot.
    else expect(copy).not.toBe(handle);
    return copy;
}
beforeEach(() => {
    resetFileIoState(); handles = []; errors = [];
    ram = new Uint8Array(0x20000); Mem.bind(() => ram);
    owner = Object.create(Process.prototype) as Process;
    Object.assign(owner, { resetGeneration: 0, getMemory: () => ram, addressSpace: {
        validateRange: (address: number, size: number) => address > 0 && address + size <= ram.length,
        write: (address: number, bytes: Uint8Array) => { ram.set(bytes, address); return bytes.length; },
    } });
    system.process = owner;
    scheduler.getCurrentThreadId = () => 7;
    scheduler.setLastError = code => { errors.push(code); };
    scheduler.setLastErrorForThread = (_thread, code) => { errors.push(code); };
});
afterEach(() => {
    resetFileIoState();
    for (const handle of handles) resources.unregisterKernelObject(handle);
    system.process = savedProcess; scheduler.getCurrentThreadId = savedId;
    scheduler.setLastError = savedError; scheduler.setLastErrorForThread = savedOwnerError;
    for (const key of ['memoryGetter', 'validateRange', 'getRegion']) Object.defineProperty(Mem, key, savedMem[key]!);
});
test('DUPLICATE_CLOSE_SOURCE transfers the port reference without closing the object', () => {
    const {handle,object} = port();
    const copy = duplicate(handle, 3);
    expect(copy).toBe(handle);
    expect(resources.getKernelObject(handle)).toBe(object);
    expect(resources.kernelObjectReferenceCount(object)).toBe(1);
    expect(invoke('PostQueuedCompletionStatus', [copy, 7, 42, 0x180])).toBe(1);
    expect(invoke('GetQueuedCompletionStatus', [copy, 0x10008, 0x1000c, 0x10010, 0])).toBe(1);
    expect(get(0x10008)).toBe(7);
});
test('bad output pointers do not allocate or leak a port alias', () => {
    const {handle} = port();
    const before = resources.getStatistics().kernel_object.count;
    for (const output of [ram.length - 1, 0xfffffff0]) {
        const result = fileIo.DuplicateHandle!(ctx, ram, [0xffffffff,handle,0xffffffff,output,0,0,2]);
        expect(result).toBe(0);
        expect(resources.getStatistics().kernel_object.count).toBe(before);
    }
    // Without a place for it Windows makes a handle that nobody learns of, and the call succeeds.
    expect(fileIo.DuplicateHandle!(ctx, ram, [0xffffffff,handle,0xffffffff,0,0,0,2])).toBe(1);
    expect(resources.getStatistics().kernel_object.count).toBe(before);
    expect(resources.getKernelObject(handle)).not.toBeNull();
});
test('IOCP duplicate rejects foreign/invalid process endpoints instead of inventing a local copy', () => {
    const {handle} = port();
    const before = resources.getStatistics().kernel_object.count;
    for (const [source,target] of [[0,0xffffffff],[0xffffffff,0],[0x12345,0xffffffff]]) {
        const result = fileIo.DuplicateHandle!(ctx, ram, [source,handle,target,0x10020,0,0,2]);
        expect(result).toBe(0);
        expect(resources.getStatistics().kernel_object.count).toBe(before);
    }
});
test('kernel object reference counts track each alias, repeated close, and cleanup ABA', () => {
    const provider = new SystemResourceProvider(), oldObject = {kind:'iocp'};
    const first = provider.registerKernelObject(oldObject), second = provider.registerKernelObject(oldObject);
    expect(provider.kernelObjectReferenceCount(oldObject)).toBe(2);
    expect(provider.hasKernelObjectReference(oldObject)).toBe(true);
    provider.unregisterKernelObject(first);
    expect(provider.kernelObjectReferenceCount(oldObject)).toBe(1);
    provider.unregisterKernelObject(first);
    expect(provider.kernelObjectReferenceCount(oldObject)).toBe(1);
    provider.cleanup();
    const replacement = {kind:'iocp'}, reused = provider.registerKernelObject(replacement);
    expect(reused).toBe(first);
    expect(provider.hasKernelObjectReference(oldObject)).toBe(false);
    expect(provider.kernelObjectReferenceCount(replacement)).toBe(1);
    expect(provider.getKernelObject(second)).toBeNull();
    provider.unregisterKernelObject(reused);
    expect(provider.hasKernelObjectReference(replacement)).toBe(false);
});
