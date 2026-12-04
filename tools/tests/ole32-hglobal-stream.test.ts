import {expect, test} from 'bun:test';
import type {Process} from '../../src/worker/core/process';
import {Mem} from '../../src/worker/core/memory/mem-accessor';
import {ThunkGenerator} from '../../src/worker/core/thunking/thunk-generator';
import type {ThunkImplementation, X86Context} from '../../src/worker/core/thunking/thunk-dispatcher';
import {HGlobalStreams} from '../../src/worker/modules/ole32-hglobal-stream';
import {preserveComVtableOwners, preserveMemBinding} from './helpers/scoped-process-state';

preserveMemBinding();
preserveComVtableOwners();

test('OLE streams share their HGLOBAL with clones and free it after the last release', () => {
    const mem = new Uint8Array(0x400000);
    const view = new DataView(mem.buffer);
    Mem.bind(() => mem, (addr, size) => addr >= 0 && addr + size <= mem.length);
    const generator = new ThunkGenerator();
    generator.setBaseAddress(0x1000);
    let next = 0x100000;
    const alloc = (size: number) => {
        const ptr = next;
        next += (size + 3) & ~3;
        return ptr;
    };
    let handlers: Record<string, ThunkImplementation> = {};
    const blocks = new Map<number, {address: number; size: number}>();
    const released: number[] = [];
    const kernel = {
        GlobalAlloc: (_ctx: unknown, _mem: unknown, [, size]: number[]) => {
            const handle = alloc(4);
            blocks.set(handle, {address: alloc(size), size});
            return handle;
        },
        GlobalFree: (_ctx: unknown, _mem: unknown, [handle]: number[]) => {
            blocks.delete(handle);
            released.push(handle);
            return 0;
        },
        GlobalReAlloc: (_ctx: unknown, _mem: unknown, [handle, size]: number[]) => {
            const original = blocks.get(handle)!;
            const address = alloc(size);
            mem.copyWithin(address, original.address, original.address + Math.min(original.size, size));
            blocks.set(handle, {address, size});
            return handle;
        },
        GlobalFlags: (_ctx: unknown, _mem: unknown, [handle]: number[]) => blocks.has(handle) ? 0 : 0xffffffff,
        GlobalSize: (_ctx: unknown, _mem: unknown, [handle]: number[]) => blocks.get(handle)?.size ?? 0,
        GlobalLock: (_ctx: unknown, _mem: unknown, [handle]: number[]) => blocks.get(handle)?.address ?? 0,
        GlobalUnlock: () => 0,
    };
    const process = {
        memory: {alloc, allocAt: () => undefined, allocSystemBlock: alloc, freeSystemBlock: () => undefined},
        dispatcher: {
            registerModule: (_name: string, methods: Record<string, ThunkImplementation>) => { handlers = methods; },
            applyPendingRegistrations: () => undefined,
        },
        thunkGenerator: generator,
        getCurrentMemory: () => mem,
        getModule: (name: string) => name === 'kernel32' ? {exports: kernel} : undefined,
    } as unknown as Process;
    const ctx = {} as X86Context;
    const call = (method: string, ...args: number[]) => handlers[method](ctx, mem, args);
    const read = (address: number) => view.getUint32(address, true);
    const out = 0x90000, bytes = 0x90100, stat = 0x90200, count = 0x90300;
    const streams = new HGlobalStreams(process);

    expect(streams.create(ctx, mem, 0, 1, out)).toBe(0);
    const stream = read(out);
    expect(streams.getHandle(mem, stream, out)).toBe(0);
    const handle = read(out);
    mem.set([3, 7, 11], bytes);
    expect(call('Write', stream, bytes, 3, count)).toBe(0);
    expect(read(count)).toBe(3);
    expect(call('Seek', stream, 5, 0, 0, 0)).toBe(0);
    expect(call('Write', stream, bytes, 1, 0)).toBe(0);
    expect(call('Seek', stream, 0, 0, 0, 0)).toBe(0);
    expect(call('Clone', stream, out)).toBe(0);
    const clone = read(out);
    expect(call('Release', stream)).toBe(0);
    expect(released).toEqual([]);
    expect(call('Read', clone, bytes, 8, count)).toBe(0);
    expect(read(count)).toBe(6);
    expect([...mem.slice(bytes, bytes + 6)]).toEqual([3, 7, 11, 0, 0, 3]);
    expect(call('Stat', clone, stat, 1)).toBe(0);
    expect(read(stat + 4)).toBe(2);
    expect(read(stat + 8)).toBe(6);
    expect(read(stat + 40)).toBe(0);
    expect(call('Release', clone)).toBe(0);
    expect(released).toEqual([handle]);
    expect(streams.hasOpenObjects).toBe(false);

    const owned = kernel.GlobalAlloc(ctx, mem, [2, 4]);
    expect(streams.create(ctx, mem, owned, 0, out)).toBe(0);
    const externalStream = read(out);
    expect(call('Release', externalStream)).toBe(0);
    expect(blocks.has(owned)).toBe(true);
    expect(streams.create(ctx, mem, 0xbad, 0, out)).toBe(0x80070057);
    expect(read(out)).toBe(0);
});
