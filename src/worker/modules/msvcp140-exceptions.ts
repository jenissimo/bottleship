/**
 * The C++ exceptions that MSVCP140 throws: objects, vtables and the tables by which a `catch` in
 * the program recognizes them. A type is found by the decorated name in its descriptor, so
 * descriptors of our own match those in the program's image.
 */
import { Mem } from "../core/memory/mem-accessor";
import { VTABLES, set32, set8, u32, u8 } from "./msvcp140-layout";
import type { Handlers, Runtime } from "./msvcp140-runtime";

/** Kind: decorated type name and base class. */
const TYPES = {
    exception: [".?AVexception@std@@", null],
    bad_alloc: [".?AVbad_alloc@std@@", "exception"],
    bad_cast: [".?AVbad_cast@std@@", "exception"],
    bad_function_call: [".?AVbad_function_call@std@@", "exception"],
    logic_error: [".?AVlogic_error@std@@", "exception"],
    length_error: [".?AVlength_error@std@@", "logic_error"],
    out_of_range: [".?AVout_of_range@std@@", "logic_error"],
    invalid_argument: [".?AVinvalid_argument@std@@", "logic_error"],
    runtime_error: [".?AVruntime_error@std@@", "exception"],
    overflow_error: [".?AVoverflow_error@std@@", "runtime_error"],
    _System_error: [".?AV_System_error@std@@", "runtime_error"],
    system_error: [".?AVsystem_error@std@@", "_System_error"],
    failure: [".?AVfailure@ios_base@std@@", "system_error"],
} as const;
export type ExceptionKind = keyof typeof TYPES;
const KINDS = Object.keys(TYPES) as ExceptionKind[];

/** std::exception: vtable, text, whether the text is owned. A system_error goes on with its error_code. */
const WHAT = 4, OWNED = 8, CODE = 12, CATEGORY = 16;
const IOSTREAM_ERROR = 1;

/** The class and its bases, the most derived one first. */
function lineage(kind: ExceptionKind): ExceptionKind[] {
    const line: ExceptionKind[] = [];
    for (let at: ExceptionKind | null = kind; at; at = TYPES[at][1]) line.push(at);
    return line;
}
const sizeOf = (kind: ExceptionKind): number => lineage(kind).includes("_System_error") ? 20 : 12;

interface Tables { type: number; vtable: number; catchable: number; catchables: number; info: number; locator: number; hierarchy: number; bases: number; base: number }

export class ExceptionTables {
    private readonly tables: Record<ExceptionKind, Tables>;

    constructor(take: (bytes: number) => number) {
        this.tables = Object.fromEntries(KINDS.map(kind => {
            const depth = lineage(kind).length;
            return [kind, {
                type: take(9 + TYPES[kind][0].length), vtable: take(4 + VTABLES["exception"]!.length * 4) + 4, catchable: take(28),
                catchables: take(4 + 4 * depth), info: take(16), locator: take(20), hierarchy: take(16), bases: take(4 * depth), base: take(28),
            }];
        })) as Record<ExceptionKind, Tables>;
    }

    write(stub: (key: string) => number): void {
        for (const kind of KINDS) {
            const at = this.tables[kind], line = lineage(kind);
            const name = TYPES[kind][0];
            for (let i = 0; i < name.length; i++) set8(at.type + 8 + i, name.charCodeAt(i));
            const words = (address: number, ...values: number[]): void => values.forEach((value, i) => set32(address + i * 4, value));
            // What typeid and dynamic_cast read: locator, hierarchy and one descriptor for each class.
            words(at.vtable - 4, at.locator, ...VTABLES["exception"]!.map(stub));
            words(at.locator, 0, 0, 0, at.type, at.hierarchy);
            words(at.hierarchy, 0, 0, line.length, at.bases);
            words(at.bases, ...line.map(base => this.tables[base].base));
            words(at.base, at.type, line.length - 1, 0, 0xffffffff, 0, 0x40, at.hierarchy);
            // What a throw carries: how to destroy the object and as what it can be caught.
            words(at.catchable, 0, at.type, 0, 0xffffffff, 0, sizeOf(kind), stub(`exception.copy.${kind}`));
            words(at.catchables, line.length, ...line.map(base => this.tables[base].catchable));
            words(at.info, 0, stub("exception.destroy"), 0, at.catchables);
        }
    }

    throwInfo(kind: ExceptionKind): number { return this.tables[kind].info; }
    vtable(kind: ExceptionKind): number { return this.tables[kind].vtable; }

    /** `text` is a message for the object to own, or the address of a constant one. */
    construct(rt: Runtime, object: number, kind: ExceptionKind, text: string | number, code: number): void {
        set32(object, this.vtable(kind));
        const owned = typeof text === "string";
        const what = owned ? rt.allocate(text.length + 1) : text;
        if (owned && what) {
            for (let i = 0; i < text.length; i++) set8(what + i, text.charCodeAt(i));
            set8(what + text.length, 0);
        }
        set32(object + WHAT, what);
        set32(object + OWNED, owned && what ? 1 : 0);
        if (sizeOf(kind) > CODE) { set32(object + CODE, code); set32(object + CATEGORY, rt.statics.category); }
    }
}

export const COPY_KEYS = KINDS.map(kind => `exception.copy.${kind}`);

export function exceptionHandlers(rt: Runtime): Handlers {
    const destroy = (self: number): void => {
        if (u8(self + OWNED)) rt.free(u32(self + WHAT));
        set32(self + WHAT, 0);
        set32(self + OWNED, 0);
    };
    const text = (code: number): string => {
        const message = code === IOSTREAM_ERROR ? "iostream stream error" : ERROR_MESSAGES.get(code);
        return message ?? "unknown error";
    };
    const handlers: Handlers = {
        "exception.what": (_f, self) => u32(self + WHAT) || rt.statics.texts.empty,
        "exception.destroy": (_f, self) => destroy(self),
        "exception.deleting": (_f, self, [flags]) => { destroy(self); if (flags! & 1) rt.free(self); return self; },
        "category.deleting": (_f, self) => self,
        "category.name": () => rt.statics.texts.iostream,
        "category.message": (_f, _self, [result, code]) => { rt.makeString(result!, text(code! | 0)); return result!; },
        "category.default_error_condition": (_f, self, [result, code]) => { set32(result!, code!); set32(result! + 4, self); return result!; },
        // Both compare a value and the identity of its category, which is the word behind the vtable.
        "category.equivalentCode": (_f, self, [code, value]) => +(u32(u32(code! + 4) + 4) === u32(self + 4) && u32(code!) === value),
        "category.equivalentCondition": (_f, self, [value, condition]) => +(u32(u32(condition! + 4) + 4) === u32(self + 4) && u32(condition!) === value),
    };
    for (const kind of KINDS) {
        handlers[`exception.copy.${kind}`] = (_f, self, [from]) => {
            set32(self, rt.statics.exceptions.vtable(kind));
            const what = u32(from! + WHAT), owned = u8(from! + OWNED) !== 0 && what !== 0;
            const length = owned ? rt.crt("strlen", what) + 1 : 0, copy = owned ? rt.allocate(length) : what;
            if (owned && copy) Mem.writeBytes(copy, Mem.readBytes(what, length)!);
            set32(self + WHAT, copy);
            set32(self + OWNED, owned && copy ? 1 : 0);
            if (sizeOf(kind) > CODE) { set32(self + CODE, u32(from! + CODE)); set32(self + CATEGORY, u32(from! + CATEGORY)); }
            return self;
        };
    }
    return handlers;
}

/** The texts of the generic error category by errno. @transient(a constant table, never written) */
export const ERROR_MESSAGES = new Map(`
1 operation not permitted
2 no such file or directory
3 no such process
4 interrupted
5 io error
6 no such device or address
7 argument list too long
8 executable format error
9 bad file descriptor
10 no child process
11 resource unavailable try again
12 not enough memory
13 permission denied
14 bad address
16 device or resource busy
17 file exists
18 cross device link
19 no such device
20 not a directory
21 is a directory
22 invalid argument
23 too many files open in system
24 too many files open
25 inappropriate io control operation
27 file too large
28 no space on device
29 invalid seek
30 read only file system
31 too many links
32 broken pipe
33 argument out of domain
34 result out of range
36 resource deadlock would occur
38 filename too long
39 no lock available
40 function not supported
41 directory not empty
42 illegal byte sequence
100 address in use
101 address not available
102 address family not supported
103 connection already in progress
104 bad message
105 operation canceled
106 connection aborted
107 connection refused
108 connection reset
109 destination address required
110 host unreachable
111 identifier removed
112 operation in progress
113 already connected
114 too many symbolic link levels
115 message size
116 network down
117 network reset
118 network unreachable
119 no buffer space
120 no message available
121 no link
122 no message
123 no protocol option
124 no stream resources
125 not a stream
126 not connected
127 state not recoverable
128 not a socket
129 not supported
130 operation not supported
131 operation would block
132 value too large
133 owner dead
134 protocol error
135 protocol not supported
136 wrong protocol type
137 stream timeout
138 timed out
139 text file busy
140 operation would block
`.trim().split("\n").map(line => {
    const space = line.indexOf(" ");
    return [Number(line.slice(0, space)), line.slice(space + 1)] as const;
}));
