/** COM objects that the emulator itself has, for programs of both ABIs. */
import { parametersOf, type Caller, type GuestMemory, type SharedExport, type SharedExports } from "./guest";

export const E_NOTIMPL = 0x80004001, E_NOINTERFACE = 0x80004002, E_POINTER = 0x80004003, E_OUTOFMEMORY = 0x8007000e, E_INVALIDARG = 0x80070057;
export const IUnknown = "00000000-0000-0000-c000-000000000046";

export interface ComInterface<Method extends string = string> {
    readonly name: string;
    /** Its own and those that it extends, without IUnknown. A pointer to it serves as a pointer to all of them. */
    readonly iids: readonly string[];
    /** In the order of the table, with the letters of SharedExport. The object itself is not among the arguments, and v is no result. */
    readonly methods: Readonly<Record<Method, string>>;
}

export const UNKNOWN: ComInterface<"QueryInterface" | "AddRef" | "Release"> = {
    name: "IUnknown", iids: [], methods: { QueryInterface: "pp:u", AddRef: ":u", Release: ":u" },
};

export const extend = <Inherited extends string, Own extends string>(
    base: ComInterface<Inherited>, name: string, iid: string, own: Readonly<Record<Own, string>>,
): ComInterface<Inherited | Own> => ({ name, iids: [iid, ...base.iids], methods: { ...base.methods, ...own } });

/** The program that has the objects. */
export interface ComGuest extends Caller {
    readonly memory: GuestMemory;
    /** The table of an interface. Every function gets the object as its first argument. */
    vtable(name: string, methods: SharedExports<ComGuest>): number;
    /** An object of which a program sees nothing but its table. */
    addObject(table: number): number;
    removeObject(address: number): void;
    /** Memory for the program, or 0. */
    allocate(size: number): number;
    free(address: number): void;
    /** The calling thread waits for `work`, which resolves to what the function answers. Returns PARKED. */
    park(work: Promise<number>): number;
}

/** The program has given a pointer that it cannot use that way itself. The method answers E_POINTER. */
export class BadPointer extends Error {
    constructor(address: number, size: number, write: boolean) { super(`Cannot ${write ? "write" : "read"} ${size} bytes at 0x${address.toString(16)}`); }
}

/** The answer after an error that such a pointer has caused. */
function answerBadPointer(error: unknown, refused: (message: string) => void, label = ""): number {
    if (!(error instanceof BadPointer)) throw error;
    refused(label + error.message);
    return E_POINTER;
}

/** A function of a DLL that treats pointers as the methods do. */
export const exported = (signature: string, refused: (message: string) => void, run: (...args: number[]) => number): SharedExport<ComGuest> =>
    [signature, (_guest, ...args) => {
        try {
            return run(...args);
        } catch (error) {
            return answerBadPointer(error, refused);
        }
    }];

/** All of memory for reading `size` bytes at `address`, for this turn only. */
export function reading(memory: GuestMemory, address: number, size: number): DataView {
    if (!memory.readable(address, size)) throw new BadPointer(address, size, false);
    return memory.data();
}

export function writing(memory: GuestMemory, address: number, size: number): DataView {
    if (!memory.writable(address, size)) throw new BadPointer(address, size, true);
    return memory.data();
}

/** What the program may write to, for this turn only. */
export function writableBytes(memory: GuestMemory, address: number, size: number): Uint8Array {
    const { buffer, byteOffset } = writing(memory, address, size);
    return new Uint8Array(buffer, byteOffset + address, size);
}

export function readableBytes(memory: GuestMemory, address: number, size: number): Uint8Array {
    const { buffer, byteOffset } = reading(memory, address, size);
    return new Uint8Array(buffer, byteOffset + address, size);
}

export function storePointer(memory: GuestMemory, address: number, value: number): void {
    writing(memory, address, memory.pointerSize);
    memory.setPointer(address, value);
}

/** A pointer in memory that `reading` has admitted. */
export const pointerIn = ({ pointerSize }: GuestMemory, data: DataView, address: number): number =>
    data.getUint32(address, true) + (pointerSize === 8 ? data.getUint32(address + 4, true) * 2 ** 32 : 0);

export function readGuid(memory: GuestMemory, address: number): string {
    const data = reading(memory, address, 16);
    const hex = (value: number, length: number) => value.toString(16).padStart(length, "0");
    return hex(data.getUint32(address, true), 8) + "-" + hex(data.getUint16(address + 4, true), 4) + "-" +
        hex(data.getUint16(address + 6, true), 4) + "-" + hex(data.getUint16(address + 8), 4) + "-" +
        hex(data.getUint16(address + 10), 4) + hex(data.getUint32(address + 12), 8);
}

export interface ComType {
    readonly name: string;
    readonly table: number;
    readonly iids: readonly string[];
}

export interface ComObject<T> {
    readonly address: number;
    readonly type: ComType;
    readonly data: T;
    readonly parent?: ComObject<T>;
    /** Those of the program. */
    refs: number;
    /** Those of the emulator. */
    holds: number;
}

export type ComMethod<T> = (self: ComObject<T>, ...args: number[]) => number | void;
export type ComMethods<T, Method extends string = string> = Partial<Record<Method, ComMethod<T>>>;

/** More arguments than this need another way to hand them over without an array. */
const MOST_ARGUMENTS = 8;

/** Only the host knows the reference counts. */
export class ComObjects<T> {
    private readonly objects = new Map<number, ComObject<T>>();
    created = 0;
    released = 0;

    constructor(
        private readonly guest: ComGuest,
        private readonly destroy: (object: ComObject<T>) => void,
        private readonly refused: (message: string) => void,
        private readonly resolveInterface?: (object: ComObject<T>, iid: string) => ComObject<T> | undefined,
    ) {}

    get liveObjects(): number { return this.objects.size; }
    get(address: number): ComObject<T> | undefined { return this.objects.get(address); }

    define<Method extends string>({ name, iids, methods }: ComInterface<Method>, given: ComMethods<T, Method>): ComType {
        const own: ComMethods<T> = {
            QueryInterface: (self, iid, out) => this.query(self, iid, out),
            AddRef: self => this.addRef(self),
            Release: self => this.release(self),
            ...given,
        };
        const table: Record<string, SharedExport<ComGuest>> = {};
        for (const [method, signature] of Object.entries<string>(methods)) {
            const run = own[method], label = `${name}.${method}`;
            if (run && parametersOf(signature).args > MOST_ARGUMENTS) throw new Error(`Too many arguments: ${label}`);
            table[method] = ["p" + signature, (_guest, address, a, b, c, d, e, f, g, h) => {
                const self = this.objects.get(address);
                if (!self || self.type !== type || !self.refs) return E_POINTER;
                if (!run) {
                    this.refused(label);
                    return E_NOTIMPL;
                }
                try {
                    return run(self, a, b, c, d, e, f, g, h) ?? 0;
                } catch (error) {
                    return answerBadPointer(error, this.refused, label + ": ");
                }
            }];
        }
        const type: ComType = { name, iids, table: this.guest.vtable(name, table) };
        return type;
    }

    create(type: ComType, data: T, parent?: ComObject<T>, internal = false): ComObject<T> {
        const object = { address: this.guest.addObject(type.table), type, data, parent, refs: 0, holds: internal ? 1 : 0 };
        this.objects.set(object.address, object);
        if (!internal) this.addRef(object);
        ++this.created;
        return object;
    }

    query(object: ComObject<T>, iid: number, out: number): number {
        const { memory } = this.guest;
        storePointer(memory, out, 0);
        const id = readGuid(memory, iid);
        object = this.resolveInterface?.(object, id) ?? object;
        if (id !== IUnknown && !object.type.iids.includes(id)) return E_NOINTERFACE;
        this.addRef(object);
        memory.setPointer(out, object.address);
        return 0;
    }

    /** Stores the object for the program, with a reference of its own. */
    give(out: number, object: ComObject<T>): void {
        storePointer(this.guest.memory, out, object.address);
        this.addRef(object);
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
        this.guest.removeObject(object.address);
        ++this.released;
        this.destroy(object);
    }
}
