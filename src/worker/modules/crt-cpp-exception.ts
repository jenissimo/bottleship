/**
 * The exception objects of the C++ runtimes, and the tables by which a `catch`, typeid and
 * dynamic_cast in the program recognize them. An object is a vtable, a text and whether it owns
 * the text, in every version. A type is found by the decorated name in its descriptor, so
 * descriptors of our own match those in the program's image.
 */
import type { CppStringHeap } from "./crt-cppstring-vc6";
import { readGuestBytes, readGuestU32, writeGuestBytes, writeGuestU32 } from "./crt-cpp-memory";

const WHAT = 4, OWNED = 8;
export const EXCEPTION_SIZE = 12;

function writeObject(object: number, vtable: number, what: number, owned: boolean): void {
    const bytes = new Uint8Array(EXCEPTION_SIZE), view = new DataView(bytes.buffer);
    view.setUint32(0, vtable, true);
    view.setUint32(WHAT, what, true);
    view.setUint32(OWNED, owned ? 1 : 0, true);
    writeGuestBytes(object, bytes);
}

/** An object with a copy of the text. Without memory for the copy it has no text, as in the real library. */
function constructOwner(object: number, text: Uint8Array, vtable: number, heap: CppStringHeap): number {
    const copy = heap.alloc(text.length);
    try {
        if (copy) writeGuestBytes(copy, text);
        writeObject(object, vtable, copy, copy !== 0);
    } catch (error) { if (copy) heap.free(copy); throw error; }
    return object;
}

/** `text` is the address of a string to copy, or a string. */
export function exceptionConstruct(object: number, text: number | string, vtable: number, heap: CppStringHeap): number {
    if (typeof text === "string") return constructOwner(object, Uint8Array.from(`${text}\0`, c => c.charCodeAt(0)), vtable, heap);
    if (!text) return exceptionConstructConstant(object, 0, vtable);
    let length = 0;
    while (readGuestBytes(text + length, 1)[0] !== 0) length++;
    // The allocator can grow memory, so the bytes are copied before that call.
    return constructOwner(object, new Uint8Array(readGuestBytes(text, length + 1)), vtable, heap);
}

/** An object that points to a text of static duration. */
export function exceptionConstructConstant(object: number, text: number, vtable: number): number {
    writeObject(object, vtable, text, false);
    return object;
}

export function exceptionCopy(object: number, source: number, vtable: number, heap: CppStringHeap): number {
    const fields = readGuestBytes(source, EXCEPTION_SIZE);
    const what = new DataView(fields.buffer, fields.byteOffset, fields.byteLength).getUint32(WHAT, true);
    // VC8 and later write only one byte of the flag.
    return fields[OWNED] ? exceptionConstruct(object, what, vtable, heap) : exceptionConstructConstant(object, what, vtable);
}

/** Leaves the object an `exception` without a text. */
export function exceptionDestroy(object: number, baseVtable: number, heap: CppStringHeap): void {
    const what = readGuestU32(object + WHAT), owned = readGuestBytes(object + OWNED, 1)[0] !== 0;
    writeObject(object, baseVtable, 0, false);
    if (owned && what) heap.free(what);
}

/** The object keeps its class. */
export function exceptionAssign(object: number, source: number, heap: CppStringHeap): number {
    if (object === source) return object;
    const vtable = readGuestU32(object);
    exceptionDestroy(object, vtable, heap);
    return exceptionCopy(object, source, vtable, heap);
}

export function exceptionWhat(object: number, unknown: number): number {
    return readGuestU32(object + WHAT) || unknown;
}

const DELETE_FREES = 1, DELETE_ARRAY = 2;
/** The deleting destructor: `delete` or `delete[]`, whose array has its element count in front. */
export function exceptionDelete(object: number, flags: number, baseVtable: number, heap: CppStringHeap): number {
    if (flags & DELETE_ARRAY) {
        const allocation = object - 4, count = readGuestU32(allocation);
        // Reject an inaccessible array before walking an unbounded count.
        readGuestBytes(object, count * EXCEPTION_SIZE);
        for (let i = count - 1; i >= 0; i--) exceptionDestroy(object + i * EXCEPTION_SIZE, baseVtable, heap);
        if (flags & DELETE_FREES) heap.free(allocation);
    } else {
        exceptionDestroy(object, baseVtable, heap);
        if (flags & DELETE_FREES) heap.free(object);
    }
    return object;
}

export interface ExceptionType<K extends string> {
    /** The name in the type descriptor. */
    decorated: string;
    base: K | null;
    /** Bytes of an object, `EXCEPTION_SIZE` when left out. */
    size?: number;
    /** The same class under another name: what is thrown as this one can be caught as that one, too. */
    twin?: K;
}

/** The virtual functions, by the keys of `exceptionMethods`. */
export const EXCEPTION_SLOTS = ["exception.deleting", "exception.what"] as const;
const UNKNOWN = "Unknown exception";
interface Tables { type: number; vtable: number; catchable: number; catchables: number; info: number; locator: number; hierarchy: number; bases: number; base: number }

export class ExceptionTables<K extends string> {
    private readonly tables: Record<K, Tables>;
    /** What `what()` says for an object without a text. */
    readonly unknown: number;

    constructor(readonly types: Record<K, ExceptionType<K>>, take: (bytes: number) => number) {
        this.tables = Object.fromEntries(this.kinds.map(kind => {
            const depth = this.lineage(kind).length;
            return [kind, {
                type: take(9 + types[kind].decorated.length), vtable: take(4 + EXCEPTION_SLOTS.length * 4) + 4, catchable: take(28),
                catchables: take(4 + 4 * this.caughtAs(kind).length), info: take(16),
                locator: take(20), hierarchy: take(16), bases: take(4 * depth), base: take(28),
            }];
        })) as Record<K, Tables>;
        this.unknown = take(UNKNOWN.length + 1);
    }

    private get kinds(): K[] { return Object.keys(this.types) as K[]; }
    /** The class and its bases, the most derived one first. */
    private lineage(kind: K): K[] {
        const line: K[] = [];
        for (let at: K | null = kind; at; at = this.types[at].base) line.push(at);
        return line;
    }
    private caughtAs(kind: K): K[] {
        const { twin } = this.types[kind];
        return [...this.lineage(kind), ...(twin ? this.lineage(twin) : [])];
    }
    private sizeOf(kind: K): number { return this.types[kind].size ?? EXCEPTION_SIZE; }

    /** `stub` gives the address of a method. The memory holds zeros. */
    write(stub: (key: string) => number): void {
        const words = (address: number, ...values: number[]): void => values.forEach((value, i) => writeGuestU32(address + i * 4, value >>> 0));
        const text = (address: number, value: string): void => writeGuestBytes(address, Uint8Array.from(`${value}\0`, c => c.charCodeAt(0)));
        text(this.unknown, UNKNOWN);
        for (const kind of this.kinds) {
            const at = this.tables[kind], line = this.lineage(kind), caught = this.caughtAs(kind);
            text(at.type + 8, this.types[kind].decorated);
            // What typeid and dynamic_cast read: locator, hierarchy and one descriptor for each class.
            words(at.vtable - 4, at.locator, ...EXCEPTION_SLOTS.map(stub));
            words(at.locator, 0, 0, 0, at.type, at.hierarchy);
            words(at.hierarchy, 0, 0, line.length, at.bases);
            words(at.bases, ...line.map(base => this.tables[base].base));
            words(at.base, at.type, line.length - 1, 0, 0xffffffff, 0, 0x40, at.hierarchy);
            // What a throw carries: how to destroy the object and as what it can be caught.
            words(at.catchable, 0, at.type, 0, 0xffffffff, 0, this.sizeOf(kind), stub(`exception.copy.${kind}`));
            words(at.catchables, caught.length, ...caught.map(as => this.tables[as].catchable));
            words(at.info, 0, stub("exception.destroy"), 0, at.catchables);
        }
    }

    throwInfo(kind: K): number { return this.tables[kind].info; }
    vtable(kind: K): number { return this.tables[kind].vtable; }

    /** The copy constructor of a class. What it adds to `exception` are plain words. */
    copy(kind: K, object: number, source: number, heap: CppStringHeap): number {
        exceptionCopy(object, source, this.vtable(kind), heap);
        const rest = this.sizeOf(kind) - EXCEPTION_SIZE;
        if (rest > 0) writeGuestBytes(object + EXCEPTION_SIZE, new Uint8Array(readGuestBytes(source + EXCEPTION_SIZE, rest)));
        return object;
    }
}

/** A thiscall function of an exception object, by its key, with the bytes of its arguments. */
export interface ExceptionMethod { bytes: number; run: (object: number, args: number[]) => number }

/** What the vtables and the throw tables lead to. `base` is the kind of std::exception. */
export function exceptionMethods<K extends string>(
    types: Record<K, ExceptionType<K>>, base: K, tables: () => ExceptionTables<K>, heap: CppStringHeap,
): Record<string, ExceptionMethod> {
    const baseVtable = (): number => tables().vtable(base);
    const methods: Record<string, ExceptionMethod> = {
        "exception.what": { bytes: 0, run: object => exceptionWhat(object, tables().unknown) },
        "exception.destroy": { bytes: 0, run: object => { exceptionDestroy(object, baseVtable(), heap); return 0; } },
        "exception.deleting": { bytes: 4, run: (object, [flags]) => exceptionDelete(object, flags!, baseVtable(), heap) },
    };
    for (const kind of Object.keys(types) as K[]) {
        methods[`exception.copy.${kind}`] = { bytes: 4, run: (object, [source]) => tables().copy(kind, object, source!, heap) };
    }
    return methods;
}
