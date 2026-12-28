import type { Win64Call, Win64Imports } from "./abi";
import { Win64AccessViolation, Win64Memory, WRITE } from "./memory";

export const E_NOINTERFACE = 0x80004002, E_POINTER = 0x80004003, E_NOTIMPL = 0x80004001;
export const E_INVALIDARG = 0x80070057;
export const IUnknown = "00000000-0000-0000-c000-000000000046";

export interface ComType {
    readonly name: string;
    readonly table: bigint;
    /** Only interfaces with the same pointer and vtable prefix can share a type. */
    readonly iids: readonly string[];
}

export interface ComObject<T> {
    readonly address: bigint;
    readonly type: ComType;
    readonly data: T;
    readonly parent?: ComObject<T>;
    refs: number;
    holds: number;
}

export type ComMethods<T> = Record<number, (call: Win64Call, self: ComObject<T>) => number | void>;

function guid(memory: Win64Memory, ptr: bigint): string {
    const view = memory.view(ptr, 16);
    const hex = (n: number, length: number) => n.toString(16).padStart(length, "0");
    return hex(view.getUint32(0, true), 8) + "-" + hex(view.getUint16(4, true), 4) + "-" +
        hex(view.getUint16(6, true), 4) + "-" + hex(view.getUint16(8), 4) + "-" +
        hex(view.getUint16(10), 4) + hex(view.getUint32(12), 8);
}

/** One thunk per method, one reusable guest slot per object. Only the host owns reference counts. */
export class Win64Com<T> {
    private readonly objects = new Map<bigint, ComObject<T>>();
    private readonly free: bigint[] = [];
    private next = 0n;
    private end = 0n;
    created = 0;
    released = 0;

    constructor(
        private readonly imports: Win64Imports,
        private readonly memory: Win64Memory,
        private readonly destroy: (obj: ComObject<T>) => void,
        private readonly unsupported: (message: string) => void,
        private readonly resolveInterface?: (obj: ComObject<T>, iid: string) => ComObject<T> | undefined,
    ) {}

    get liveObjects(): number { return this.objects.size; }
    get(address: bigint): ComObject<T> | undefined { return this.objects.get(address); }

    private allocate(bytes: number): bigint {
        if (this.next + BigInt(bytes) > this.end) {
            this.next = this.memory.allocate(0x10000);
            this.end = this.next + 0x10000n;
        }
        const address = this.next;
        this.next += BigInt(bytes);
        return address;
    }

    define(name: string, iids: readonly string[], count: number, methods: ComMethods<T>): ComType {
        const type = { name, table: this.allocate(count * 8), iids };
        const handlers: ComMethods<T> = {
            0: (call, self) => this.query(self, call.arg(1), call.arg(2)),
            1: (_, self) => this.addRef(self),
            2: (_, self) => this.release(self),
            ...methods,
        };
        for (let slot = 0; slot < count; ++slot) {
            const handler = handlers[slot];
            const address = this.imports.thunk(call => {
                const self = this.get(call.arg(0));
                if (!self || self.type !== type || !self.refs) return E_POINTER;
                if (!handler) {
                    this.unsupported(`${name} slot ${slot}`);
                    return E_NOTIMPL;
                }
                try {
                    return handler(call, self);
                } catch (error) {
                    if (!(error instanceof Win64AccessViolation)) throw error;
                    this.unsupported(error.message);
                    return E_POINTER;
                }
            }, `${name}[${slot}]`);
            this.memory.set64(type.table + BigInt(slot * 8), address);
        }
        return type;
    }

    create(type: ComType, data: T, parent?: ComObject<T>, internal = false): ComObject<T> {
        const address = this.free.pop() ?? this.allocate(8);
        const object = { address, type, data, parent, refs: 0, holds: internal ? 1 : 0 };
        this.memory.set64(address, type.table);
        this.objects.set(address, object);
        if (!internal) this.addRef(object);
        ++this.created;
        return object;
    }

    query(object: ComObject<T>, iid: bigint, out: bigint): number {
        if (!this.memory.valid(out, 8, WRITE)) return E_POINTER;
        this.memory.set64(out, 0n);
        const id = guid(this.memory, iid);
        object = this.resolveInterface?.(object, id) ?? object;
        if (id !== IUnknown && !object.type.iids.includes(id)) return E_NOINTERFACE;
        this.addRef(object);
        this.memory.set64(out, object.address);
        return 0;
    }

    // Public child references keep the device alive. Internal holds on pipeline state must not form cycles.
    addRef(object: ComObject<T>): number {
        if (object.refs++ === 0 && object.parent) this.addRef(object.parent);
        return object.refs;
    }

    release(object: ComObject<T>): number {
        if (--object.refs === 0) {
            if (!object.holds) this.dispose(object);
            if (object.parent) this.release(object.parent);
        }
        return object.refs;
    }

    hold(object: ComObject<T>): void { ++object.holds; }

    drop(object: ComObject<T>): void {
        if (!--object.holds && !object.refs) this.dispose(object);
    }

    private dispose(object: ComObject<T>): void {
        this.objects.delete(object.address);
        this.memory.set64(object.address, 0n);
        this.free.push(object.address);
        ++this.released;
        this.destroy(object);
    }
}
