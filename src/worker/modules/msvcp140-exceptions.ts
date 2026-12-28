/** The C++ exceptions that MSVCP140 throws, and its error categories. */
import { EXCEPTION_SIZE, exceptionConstruct, exceptionConstructConstant, exceptionMethods, type ExceptionType } from "./crt-cpp-exception";
import { set32, u32 } from "./msvcp140-layout";
import type { Handlers, Runtime } from "./msvcp140-runtime";

const KINDS = [
    "exception", "bad_alloc", "bad_cast", "bad_function_call", "logic_error", "length_error", "out_of_range",
    "invalid_argument", "runtime_error", "overflow_error", "_System_error", "system_error", "failure",
] as const;
export type ExceptionKind = typeof KINDS[number];

/** A system_error goes on with its error_code. */
const CODE = EXCEPTION_SIZE, CATEGORY = EXCEPTION_SIZE + 4, SYSTEM_ERROR_SIZE = EXCEPTION_SIZE + 8;
const IOSTREAM_ERROR = 1;

export const EXCEPTION_TYPES: Record<ExceptionKind, ExceptionType<ExceptionKind>> = {
    exception: { decorated: ".?AVexception@std@@", base: null },
    bad_alloc: { decorated: ".?AVbad_alloc@std@@", base: "exception" },
    bad_cast: { decorated: ".?AVbad_cast@std@@", base: "exception" },
    bad_function_call: { decorated: ".?AVbad_function_call@std@@", base: "exception" },
    logic_error: { decorated: ".?AVlogic_error@std@@", base: "exception" },
    length_error: { decorated: ".?AVlength_error@std@@", base: "logic_error" },
    out_of_range: { decorated: ".?AVout_of_range@std@@", base: "logic_error" },
    invalid_argument: { decorated: ".?AVinvalid_argument@std@@", base: "logic_error" },
    runtime_error: { decorated: ".?AVruntime_error@std@@", base: "exception" },
    overflow_error: { decorated: ".?AVoverflow_error@std@@", base: "runtime_error" },
    _System_error: { decorated: ".?AV_System_error@std@@", base: "runtime_error", size: SYSTEM_ERROR_SIZE },
    system_error: { decorated: ".?AVsystem_error@std@@", base: "_System_error", size: SYSTEM_ERROR_SIZE },
    failure: { decorated: ".?AVfailure@ios_base@std@@", base: "system_error", size: SYSTEM_ERROR_SIZE },
};
export const COPY_KEYS = KINDS.map(kind => `exception.copy.${kind}`);

const heapOf = (rt: Runtime) => ({ alloc: (bytes: number) => rt.allocate(bytes), free: (at: number) => rt.free(at) });

/** `text` is a message for the object to own, or the address of a constant one. */
export function constructException(rt: Runtime, object: number, kind: ExceptionKind, text: string | number, code: number): void {
    const vtable = rt.statics.exceptions.vtable(kind);
    if (typeof text === "string") exceptionConstruct(object, text, vtable, heapOf(rt));
    else exceptionConstructConstant(object, text, vtable);
    if (EXCEPTION_TYPES[kind].size === SYSTEM_ERROR_SIZE) { set32(object + CODE, code); set32(object + CATEGORY, rt.statics.category); }
}

export function exceptionHandlers(rt: Runtime): Handlers {
    const text = (code: number): string => {
        const message = code === IOSTREAM_ERROR ? "iostream stream error" : ERROR_MESSAGES.get(code);
        return message ?? "unknown error";
    };
    const handlers: Handlers = {
        "category.deleting": (_f, self) => self,
        "category.name": () => rt.statics.texts.iostream,
        "category.message": (_f, _self, [result, code]) => { rt.makeString(result!, text(code! | 0)); return result!; },
        "category.default_error_condition": (_f, self, [result, code]) => { set32(result!, code!); set32(result! + 4, self); return result!; },
        // Both compare a value and the identity of its category, which is the word behind the vtable.
        "category.equivalentCode": (_f, self, [code, value]) => +(u32(u32(code! + 4) + 4) === u32(self + 4) && u32(code!) === value),
        "category.equivalentCondition": (_f, self, [value, condition]) => +(u32(u32(condition! + 4) + 4) === u32(self + 4) && u32(condition!) === value),
    };
    const methods = exceptionMethods(EXCEPTION_TYPES, "exception", () => rt.statics.exceptions, heapOf(rt));
    for (const [key, { run }] of Object.entries(methods)) handlers[key] = (_f, self, args) => run(self, args);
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
