import type {Process} from '../core/process';
import {allocateComObject, freeComObject} from '../core/com/com-memory';
import {installComVtable} from '../core/com/install-com-vtable';
import {readGuidFromMem} from '../core/com/typelib/typelib-types';
import {isValidUserAddress} from '../core/memory/address-guard';
import {Mem} from '../core/memory/mem-accessor';
import type {ThunkImplementation, ThunkResult, X86Context} from '../core/thunking/thunk-dispatcher';

const S_OK = 0;
const E_POINTER = 0x80004003;
const E_NOINTERFACE = 0x80004002;
const E_OUTOFMEMORY = 0x8007000e;
const E_INVALIDARG = 0x80070057;
const STG_E_INVALIDFUNCTION = 0x80030001;
const STG_E_READFAULT = 0x8003001e;
const STG_E_WRITEFAULT = 0x8003001d;
const STG_E_MEDIUMFULL = 0x80030070;
const GMEM_MOVEABLE = 2;
const GMEM_ZEROINIT = 0x40;
const MAX_HGLOBAL_SIZE = 0xffffffff;

// @transient(immutable interface-ID lookup table)
const STREAM_INTERFACES = new Set([
    '00000000-0000-0000-c000-000000000046', // IUnknown
    '0c733a30-2a1c-11ce-ade5-00aa0044773d', // ISequentialStream
    '0000000c-0000-0000-c000-000000000046', // IStream
]);

interface GlobalBlock<T> {
    marshaled?: { value: T; release: (ctx: X86Context, mem: Uint8Array) => number | ThunkResult };
    handle: number;
    size: number;
    streams: number;
    freeOnRelease: boolean;
}

interface Stream<T> {
    block: GlobalBlock<T>;
    cursor: bigint;
    refs: number;
}

export class HGlobalStreams<T = never> {
    private readonly streams = new Map<number, Stream<T>>();
    private readonly vtable: number;

    constructor(private readonly process: Process) {
        const entries: Array<[string, number, ThunkImplementation]> = [
            ['QueryInterface', 3, (_ctx, mem, [self, iid, out]) => this.query(mem, self, iid, out)],
            ['AddRef', 1, (_ctx, _mem, [self]) => {
                const stream = this.streams.get(self);
                return stream ? ++stream.refs : 0;
            }],
            ['Release', 1, (ctx, mem, [self]) => this.release(ctx, mem, self)],
            ['Read', 4, (ctx, mem, [self, buffer, count, out]) => this.read(ctx, mem, self, buffer, count, out)],
            ['Write', 4, (ctx, mem, [self, buffer, count, out]) => this.write(ctx, mem, self, buffer, count, out)],
            ['Seek', 5, (_ctx, mem, [self, low, high, origin, out]) => this.seek(mem, self, low, high, origin, out)],
            ['SetSize', 3, (ctx, mem, [self, low, high]) => {
                const stream = this.streams.get(self);
                if (!stream) return E_POINTER;
                return high ? STG_E_MEDIUMFULL : this.resize(ctx, mem, stream.block, low >>> 0);
            }],
            ['CopyTo', 6, (ctx, mem, args) => this.copyTo(ctx, mem, args)],
            ['Commit', 2, () => S_OK],
            ['Revert', 1, () => S_OK],
            ['LockRegion', 6, () => STG_E_INVALIDFUNCTION],
            ['UnlockRegion', 6, () => STG_E_INVALIDFUNCTION],
            ['Stat', 3, (_ctx, mem, [self, out, flags]) => this.stat(mem, self, out, flags)],
            ['Clone', 2, (_ctx, mem, [self, out]) => {
                if (!isValidUserAddress(mem, out, 4, 'rw')) return E_POINTER;
                Mem.writeUint32(out, 0);
                const stream = this.streams.get(self);
                return stream ? this.open(stream.block, stream.cursor, out) : E_POINTER;
            }],
        ];
        const methods = entries.map(([name, argCount]) => ({name, argCount, stackCleanupBytes: argCount * 4}));
        const handlers = Object.fromEntries(entries.map(([name, , handler]) => [name, handler]));
        this.vtable = installComVtable(process, {moduleName: 'ole32-hglobal-istream', methods, handlers})?.vtableAddr ?? 0;
    }

    get hasOpenObjects(): boolean {
        return this.streams.size !== 0;
    }

    create(ctx: X86Context, mem: Uint8Array, handle: number, deleteOnRelease: number, out: number): number {
        if (!isValidUserAddress(mem, out, 4, 'rw')) return E_POINTER;
        Mem.writeUint32(out, 0);
        const existing = handle !== 0;
        if (existing && this.global(ctx, mem, 'GlobalFlags', handle) === 0xffffffff) return E_INVALIDARG;
        const size = existing ? this.global(ctx, mem, 'GlobalSize', handle) : 0;
        if (!existing) handle = this.global(ctx, mem, 'GlobalAlloc', GMEM_MOVEABLE, 0);
        if (!handle) return E_OUTOFMEMORY;
        const status = this.open({handle, size, streams: 0, freeOnRelease: !!deleteOnRelease}, 0n, out);
        if (status && !existing) this.global(ctx, mem, 'GlobalFree', handle);
        return status;
    }

    getHandle(mem: Uint8Array, stream: number, out: number): number {
        if (!isValidUserAddress(mem, out, 4, 'rw')) return E_POINTER;
        const block = this.streams.get(stream)?.block;
        Mem.writeUint32(out, block?.handle ?? 0);
        return block ? S_OK : E_INVALIDARG;
    }

    private global(ctx: X86Context, mem: Uint8Array, name: string, ...args: number[]): number {
        const result = this.process.getModule('kernel32')?.exports[name]?.(ctx, mem, args);
        return typeof result === 'number' ? result >>> 0 : 0;
    }

    private open(block: GlobalBlock<T>, cursor: bigint, out: number): number {
        if (!this.vtable) return E_OUTOFMEMORY;
        let object: number;
        try {
            object = allocateComObject(this.process.memory, this.process.getCurrentMemory(), this.vtable);
        } catch {
            return E_OUTOFMEMORY;
        }
        if (!object) return E_OUTOFMEMORY;
        this.streams.set(object, {block, cursor, refs: 1});
        block.streams++;
        Mem.writeUint32(out, object);
        return S_OK;
    }

    private query(mem: Uint8Array, self: number, iid: number, out: number): number {
        if (!isValidUserAddress(mem, out, 4, 'rw')) return E_POINTER;
        Mem.writeUint32(out, 0);
        const stream = this.streams.get(self);
        if (!stream || !isValidUserAddress(mem, iid, 16, 'r')) return E_POINTER;
        if (!STREAM_INTERFACES.has(readGuidFromMem(mem, iid))) return E_NOINTERFACE;
        stream.refs++;
        Mem.writeUint32(out, self);
        return S_OK;
    }

    owns(stream: number): boolean {
        return this.streams.has(stream);
    }

    setMarshaledReference(stream: number, value: T, release: (ctx: X86Context, mem: Uint8Array) => number | ThunkResult): void {
        const block = this.streams.get(stream)?.block;
        if (!block) throw new Error("Cannot attach a reference to a closed stream");
        block.marshaled = { value, release };
    }

    peekMarshaledReference(stream: number): T | undefined {
        return this.streams.get(stream)?.block.marshaled?.value;
    }

    takeMarshaledReference(stream: number): T | undefined {
        const block = this.streams.get(stream)?.block;
        const value = block?.marshaled?.value;
        if (block) delete block.marshaled;
        return value;
    }

    release(ctx: X86Context, mem: Uint8Array, self: number): number | ThunkResult {
        const stream = this.streams.get(self);
        if (!stream) return 0;
        if (--stream.refs) return stream.refs;
        this.streams.delete(self);
        freeComObject(this.process.memory, self);
        const block = stream.block;
        if (--block.streams === 0) {
            if (block.freeOnRelease) this.global(ctx, mem, 'GlobalFree', block.handle);
            return block.marshaled?.release(ctx, mem) ?? 0;
        }
        return 0;
    }

    private resize(ctx: X86Context, mem: Uint8Array, block: GlobalBlock<T>, size: number): number {
        if (block.size === size) return S_OK;
        const handle = this.global(ctx, mem, 'GlobalReAlloc', block.handle, size, GMEM_MOVEABLE | GMEM_ZEROINIT);
        if (!handle) return STG_E_MEDIUMFULL;
        block.handle = handle;
        block.size = size;
        return S_OK;
    }

    private read(ctx: X86Context, mem: Uint8Array, self: number, buffer: number, count: number, out: number): number {
        if (out && !isValidUserAddress(mem, out, 4, 'rw')) return E_POINTER;
        if (out) Mem.writeUint32(out, 0);
        const stream = this.streams.get(self);
        if (!stream) return E_POINTER;
        if (!count) return S_OK;
        const available = BigInt(stream.block.size) - stream.cursor;
        if (available <= 0n) return S_OK;
        const length = Math.min(count >>> 0, Number(available));
        if (!isValidUserAddress(mem, buffer, length, 'rw')) return E_POINTER;
        const locked = this.global(ctx, mem, 'GlobalLock', stream.block.handle);
        if (!locked) return STG_E_READFAULT;
        try {
            if (!Mem.memcpy(buffer, locked + Number(stream.cursor), length)) return STG_E_READFAULT;
        } finally {
            this.global(ctx, mem, 'GlobalUnlock', stream.block.handle);
        }
        stream.cursor += BigInt(length);
        if (out) Mem.writeUint32(out, length);
        return S_OK;
    }

    private write(ctx: X86Context, mem: Uint8Array, self: number, buffer: number, count: number, out: number): number {
        if (out && !isValidUserAddress(mem, out, 4, 'rw')) return E_POINTER;
        if (out) Mem.writeUint32(out, 0);
        const stream = this.streams.get(self);
        if (!stream) return E_POINTER;
        count >>>= 0;
        if (!count) return S_OK;
        if (!isValidUserAddress(mem, buffer, count, 'r')) return E_POINTER;
        const end = stream.cursor + BigInt(count);
        if (end > BigInt(MAX_HGLOBAL_SIZE)) return STG_E_MEDIUMFULL;
        const block = stream.block;
        if (end > BigInt(block.size)) {
            const hr = this.resize(ctx, mem, block, Number(end));
            if (hr) return hr;
        }
        const locked = this.global(ctx, mem, 'GlobalLock', block.handle);
        if (!locked) return STG_E_WRITEFAULT;
        try {
            if (!Mem.memcpy(locked + Number(stream.cursor), buffer, count)) return STG_E_WRITEFAULT;
        } finally {
            this.global(ctx, mem, 'GlobalUnlock', block.handle);
        }
        stream.cursor = end;
        if (out) Mem.writeUint32(out, count);
        return S_OK;
    }

    private seek(mem: Uint8Array, self: number, low: number, high: number, origin: number, out: number): number {
        const stream = this.streams.get(self);
        if (!stream || (out && !isValidUserAddress(mem, out, 8, 'rw'))) return E_POINTER;
        const bases = [0n, stream.cursor, BigInt(stream.block.size)];
        const base = bases[origin >>> 0];
        if (base === undefined) return STG_E_INVALIDFUNCTION;
        const cursor = base + (BigInt(high | 0) << 32n) + BigInt(low >>> 0);
        if (cursor < 0n || cursor > 0xffffffffffffffffn) return STG_E_INVALIDFUNCTION;
        stream.cursor = cursor;
        if (out) this.writeSize(out, cursor);
        return S_OK;
    }

    private writeSize(out: number, count: bigint): void {
        Mem.writeUint32(out, Number(count & 0xffffffffn));
        Mem.writeUint32(out + 4, Number((count >> 32n) & 0xffffffffn));
    }

    private stat(mem: Uint8Array, self: number, out: number, flags: number): number {
        const stream = this.streams.get(self);
        if (!stream || !isValidUserAddress(mem, out, 72, 'rw')) return E_POINTER;
        if (flags > 2) return E_INVALIDARG;
        Mem.writeBytes(out, new Uint8Array(72));
        Mem.writeUint32(out + 4, 2); // STGTY_STREAM
        this.writeSize(out + 8, BigInt(stream.block.size));
        return S_OK;
    }

    private copyTo(ctx: X86Context, mem: Uint8Array, [self, dest, low, high, readOut, writtenOut]: number[]) {
        const stream = this.streams.get(self);
        if (!stream || !dest || (readOut && !isValidUserAddress(mem, readOut, 8, 'rw'))
            || (writtenOut && !isValidUserAddress(mem, writtenOut, 8, 'rw'))) return E_POINTER;
        if (readOut) this.writeSize(readOut, 0n);
        if (writtenOut) this.writeSize(writtenOut, 0n);
        const available = BigInt(stream.block.size) - stream.cursor;
        const requested = (BigInt(high >>> 0) << 32n) | BigInt(low >>> 0);
        const amount = available < requested ? available : requested;
        if (amount <= 0n) return S_OK;

        const callbacks = this.process.dispatcher.callbackManager;
        const vtable = Mem.readUint32(dest) ?? 0;
        const write = vtable ? Mem.readUint32(vtable + 4 * 4) ?? 0 : 0;
        if (!callbacks || !write) return E_POINTER;
        const chunkSize = Math.min(Number(amount), 64 * 1024);
        let buffer: number;
        try {
            buffer = this.process.memory.alloc(chunkSize + 4, 'THUNK_DATA');
        } catch {
            return E_OUTOFMEMORY;
        }
        if (!buffer) return E_OUTOFMEMORY;
        const transferred = buffer + chunkSize;
        const name = 'IStream::CopyTo';
        const frame = callbacks.saveSuspendedThunkContext(ctx, 24, name);
        let read = 0n, written = 0n;
        const finish = (hr: number): number => {
            if (readOut) this.writeSize(readOut, read);
            if (writtenOut) this.writeSize(writtenOut, written);
            this.process.memory.free(buffer);
            return hr;
        };
        if (!frame) return finish(STG_E_WRITEFAULT);
        const dispatch = (): number => {
            const count = Math.min(Number(amount - read), chunkSize);
            const readHr = this.read(ctx, this.process.getCurrentMemory(), self, buffer, count, transferred);
            if (readHr !== S_OK) return 0;
            read += BigInt(count);
            Mem.writeUint32(transferred, 0);
            try {
                return callbacks.invokeCallback(write, [dest, buffer, count, transferred], 16, hr => {
                    if ((hr | 0) < 0) return finish(hr);
                    const n = Math.min(Mem.readUint32(transferred) ?? 0, count);
                    written += BigInt(n);
                    if (n !== count) return finish(STG_E_MEDIUMFULL);
                    if (read === amount) return finish(S_OK);
                    return dispatch() ? null : finish(STG_E_READFAULT);
                }, false, name, frame).callbackId;
            } catch {
                return 0;
            }
        };
        const id = dispatch();
        if (!id) {
            callbacks.abandonSuspendedFrame(frame);
            return finish(STG_E_READFAULT);
        }
        return {value: 0, stackCleanup: 24, suspendedForCallback: true, callbackId: id};
    }
}
