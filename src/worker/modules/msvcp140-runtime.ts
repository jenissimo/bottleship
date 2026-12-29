/**
 * What the handlers of MSVCP140 share: the data of the DLL, calls into guest code, the heap of
 * the C library and C++ exceptions.
 *
 * A handler that may call a virtual function is a generator, because the function may be the
 * program's own. One of ours runs right here, without a trip through the guest.
 */
import { MSVCP140_EXPORTS } from "../api/msvcp140-exports";
import { cpuViews } from "../core/cpu/cpu-views";
import { Logger, LogCategory } from "../core/logger";
import { writeGuestCode } from "../core/memory/guest-code";
import { Mem } from "../core/memory/mem-accessor";
import type { Process } from "../core/process";
import { resolveHleExportAddress } from "../core/thunking/export-resolver";
import { runGuestRoutine, type GuestCall, type GuestRoutine } from "../core/thunking/guest-routine";
import type { ThunkImplementation, ThunkResult } from "../core/thunking/thunk-dispatcher";
import { getCPU } from "../core/thunking/thunk-utils";
import { GUEST_LOCK_SIZE, initGuestLock } from "./crt-guest-lock";
import { returnInt64 } from "./crt-int64";
import { ExceptionTables } from "./crt-cpp-exception";
import { COPY_KEYS, constructException, ERROR_MESSAGES, EXCEPTION_TYPES, type ExceptionKind } from "./msvcp140-exceptions";
import {
    CHAR_KINDS, INTERNAL_BYTES, IOSTREAM_IOS, IOSTREAM_OUT, ISTREAM_IOS, LOCALE, OSTREAM_IOS, STRING, VTABLES,
    set32, set64, set8, u32, u8, type CharKind,
} from "./msvcp140-layout";
import type { Msvcrt } from "./msvcrt";

export type Value = number | bigint | void;
export type Routine<T = Value> = Generator<GuestCall, T, number>;
/** `self` is `this` and `a` the stack arguments. A bigint is a 64-bit result. */
export type Handler = (f: Frame, self: number, a: number[]) => Value | Routine;
export type Handlers = Record<string, Handler>;

/** One thunk call: what it keeps on the guest stack, and its calls into the guest. */
export class Frame {
    private depth = 0;

    constructor(readonly rt: Runtime, private readonly entryEsp: number) {}

    /** Guest memory for the time of this call. It lies below the caller's stack pointer. */
    local(bytes: number): number {
        this.depth += (bytes + 7) & ~7;
        return this.entryEsp - this.depth;
    }

    /** Calls a function: one of ours at once, any other in the guest. */
    *call(fn: number, self: number, args: number[]): Routine<number | bigint> {
        const target = followImportThunk(fn), own = this.rt.handlerAt(target), depth = this.depth;
        try {
            if (!own) return yield { fn: target, args, tag: "msvcp140", thisPtr: self, scratch: depth };
            const result = own(this, self, args);
            return (typeof result === "object" ? yield* result : result) ?? 0;
        } finally { this.depth = depth; }
    }

    *virtual(object: number, slot: number, args: number[] = []): Routine<number> {
        return Number(yield* this.call(u32(u32(object) + slot * 4), object, args));
    }

    /** A virtual function that returns 64 bits. A guest call answers only EAX, so EDX comes over the stack. */
    *virtual64(object: number, slot: number, args: number[] = []): Routine<number> {
        const fn = followImportThunk(u32(u32(object) + slot * 4));
        if (this.rt.handlerAt(fn)) return Number(yield* this.call(fn, object, args));
        const low = yield { fn: this.rt.wideCall(args.length), args: [fn, ...args, 0, 0], tag: "msvcp140", thisPtr: object, scratch: this.depth };
        return Number((BigInt(u32(this.entryEsp - this.depth - 8) | 0) << 32n) | BigInt(low >>> 0));
    }

    /** Throws a C++ exception in the calling program. Nothing after it runs. */
    *raise(kind: ExceptionKind, text: string | number, code = 0): Routine<never> {
        const { exceptions } = this.rt.statics, object = this.local(20);
        constructException(this.rt, object, kind, text, code);
        return yield* this.throwObject(object, exceptions.throwInfo(kind));
    }

    /** `throw;` */
    rethrow(): Routine<never> { return this.throwObject(0, 0); }

    private *throwObject(object: number, info: number): Routine<never> {
        yield { fn: this.rt.throwAddress(), args: [object, info], tag: "_CxxThrowException", scratch: this.depth, noReturn: true };
        throw new Error("msvcp140: the exception could not be thrown");
    }
}

/** The linker reaches an import through `jmp [address]`, also from a vtable. */
function followImportThunk(fn: number): number {
    return u8(fn) === 0xff && u8(fn + 1) === 0x25 ? u32(u32(fn + 2)) : fn;
}

/** The facets that have an id in the DLL, by the class name in the decorated `id`. */
export const FACET_IDS = (() => {
    const iterators = { get: "istreambuf_iterator", put: "ostreambuf_iterator" };
    const ids: Record<string, string> = {};
    for (const { prefix, code: { char } } of CHAR_KINDS) {
        const over = (family: string, way: "get" | "put"): string =>
            `?$${family}_${way}@${char}V?$${iterators[way]}@${char}U?$char_traits@${char}@std@@@std@@`;
        ids[`${prefix}ctype`] = `?$ctype@${char}`;
        ids[`${prefix}codecvt`] = `?$codecvt@${char}DU_Mbstatet@@`;
        ids[`${prefix}numpunct`] = `?$numpunct@${char}`;
        ids[`${prefix}collate`] = `?$collate@${char}`;
        ids[`${prefix}messages`] = `?$messages@${char}`;
        ids[`${prefix}moneypunct`] = `?$moneypunct@${char}$0A@`;
        ids[`${prefix}moneypunctIntl`] = `?$moneypunct@${char}$00`;
        for (const family of ["num", "time", "money"]) {
            ids[`${prefix}${family}_get`] = over(family, "get");
            ids[`${prefix}${family}_put`] = over(family, "put");
        }
    }
    return ids;
})();

const LOCK_COUNT = 8;
const STANDARD_OBJECTS = 9;
const ARENA_BYTES = 256;
const IOSTREAM_CATEGORY = 5;
/** The standard streams: name, character kind, whether it reads, FILE index, unitbuf. */
export const STANDARD_STREAMS = CHAR_KINDS.flatMap(kind => ([["cin", true, 0], ["cout", false, 1], ["cerr", false, 2], ["clog", false, 2]] as const)
    .map(([name, reads, file]) => ({ name: kind.prefix + name, kind, reads, file })));
const STREAM_BYTES = 0x68, FILEBUF_BYTES = 0x58;
/** Where a filebuf keeps its FILE. */
export const FILEBUF_FILE = 0x4c;

export const TEXTS = {
    empty: "", star: "*", c: "C", false: "false", true: "true", iostream: "iostream", unknown: "unknown error", badAllocation: "bad allocation", badFunctionCall: "bad function call",
    days: ":Sun:Sunday:Mon:Monday:Tue:Tuesday:Wed:Wednesday:Thu:Thursday:Fri:Friday:Sat:Saturday",
    months: ":Jan:January:Feb:February:Mar:March:Apr:April:May:May:Jun:June:Jul:July:Aug:August:Sep:September:Oct:October:Nov:November:Dec:December",
} as const;

/** Table names with the prefixes of the character kinds they exist for. */
const vtableNames = (): Array<[name: string, slots: string[]]> => Object.entries(VTABLES).flatMap(([table, slots]) =>
    (table.startsWith("%") ? CHAR_KINDS : [CHAR_KINDS[0]]).map(({ prefix }): [string, string[]] =>
        [table.replace("%", prefix), slots.map(key => key.replace("%", prefix))]));

const fromKeys = <K extends string>(keys: Iterable<K>, value: (key: K) => number): Record<K, number> =>
    Object.fromEntries([...keys].map(key => [key, value(key)])) as Record<K, number>;

/** The addresses in the data section of the DLL. They all follow from `base`. */
function layOutStatics(base: number) {
    let used = 0;
    const take = (bytes: number): number => {
        const at = base + used;
        used += (bytes + 7) & ~7;
        return at;
    };
    return {
        base,
        size: () => used,
        streams: STANDARD_STREAMS.map(stream => ({ ...stream, object: take(STREAM_BYTES), buffer: take(FILEBUF_BYTES), pointer: take(4) })),
        locks: take(LOCK_COUNT * GUEST_LOCK_SIZE),
        idCount: take(4), slotCount: take(4), syncWithStdio: take(4), initCount: take(4), wideInitCount: take(4), raiseHandler: take(4),
        /** Stream object and count of constructions by the object's index in ios_base; index 0 means none. */
        standardObjects: take(STANDARD_OBJECTS * 8),
        classicImplementation: take(4), globalImplementation: take(4), classicLocale: take(LOCALE.size),
        badOffset: take(8), tableSize: take(4), notInternational: take(4), international: take(4), category: take(8),
        wideDays: take(2 * (TEXTS.days.length + 1)), wideMonths: take(2 * (TEXTS.months.length + 1)),
        wideCalls: take(8),
        /** The locales of the standard streams and the classic locale. */
        arena: take(ARENA_BYTES),
        manipulators: fromKeys(MANIPULATOR_KEYS, () => take(4)),
        vbtables: fromKeys(["ostream", "istream", "iostreamIn", "iostreamOut"], () => take(8)),
        // The word before a vtable is its type information, which only the exceptions have.
        vtables: Object.fromEntries(vtableNames().map(([name, slots]) => [name, take(4 + slots.length * 4) + 4])) as Record<string, number>,
        ids: fromKeys(Object.keys(FACET_IDS), () => take(4)),
        texts: fromKeys(Object.keys(TEXTS) as Array<keyof typeof TEXTS>, name => take(TEXTS[name].length + 1)),
        messages: new Map([...ERROR_MESSAGES].map(([code, text]) => [code, take(text.length + 1)])),
        exceptions: new ExceptionTables(EXCEPTION_TYPES, take),
    };
}
export type Statics = ReturnType<typeof layOutStatics>;

/** Fills everything but the standard streams, which the stream handlers construct. */
function writeStatics(statics: Statics, stub: (key: string) => number): void {
    const { vbtables, texts } = statics;
    Mem.writeBytes(statics.base, new Uint8Array(statics.size()));
    for (const [name, slots] of vtableNames()) slots.forEach((key, slot) => set32(statics.vtables[name]! + slot * 4, stub(key)));
    for (let i = 0; i < LOCK_COUNT; i++) initGuestLock(statics.locks + i * GUEST_LOCK_SIZE);
    for (const name of Object.keys(TEXTS) as Array<keyof typeof TEXTS>) writeText(texts[name], TEXTS[name]);
    for (const [code, text] of ERROR_MESSAGES) writeText(statics.messages.get(code)!, text);
    for (const [at, text] of [[statics.wideDays, TEXTS.days], [statics.wideMonths, TEXTS.months]] as const) {
        for (let i = 0; i < text.length; i++) Mem.writeUint16(at + i * 2, text.charCodeAt(i));
    }
    set8(statics.syncWithStdio, 1);
    set32(statics.initCount, 0xffffffff);
    set32(statics.wideInitCount, 0xffffffff);
    set64(statics.badOffset, -1);
    set32(statics.tableSize, 256);
    set8(statics.international, 1);
    for (const [at, distance] of [[vbtables.ostream, OSTREAM_IOS], [vbtables.istream, ISTREAM_IOS],
        [vbtables.iostreamIn, IOSTREAM_IOS], [vbtables.iostreamOut, IOSTREAM_IOS - IOSTREAM_OUT]] as const) set32(at + 4, distance);
    // A category is a vtable and a number that says which one it is.
    set32(statics.category, statics.vtables["iostream_category"]!);
    set32(statics.category + 4, IOSTREAM_CATEGORY);
    for (const key of MANIPULATOR_KEYS) set32(statics.manipulators[key], stub(key));
    statics.exceptions.write(stub);
}
export function writeText(at: number, text: string): void {
    for (let i = 0; i < text.length; i++) set8(at + i, text.charCodeAt(i));
    set8(at + text.length, 0);
}

/**
 * `pop eax; mov [esp+4+4n],eax; pop eax; call eax; pop ecx; mov [esp-4],edx; add esp,4; jmp ecx`:
 * calls its first argument with the `n` that follow and leaves EDX where the caller finds it.
 */
const wideCallCode = (n: number): number[] =>
    [0x58, 0x89, 0x44, 0x24, 4 + 4 * n, 0x58, 0xff, 0xd0, 0x59, 0x89, 0x54, 0x24, 0xfc, 0x83, 0xc4, 0x04, 0xff, 0xe1];

/** Functions that setw and its like hand to the program. */
export const MANIPULATORS = ["setiosflags", "resetiosflags", "setbase", "setprecision", "setw"] as const;
export type ManipulatorKey = `manipulator.${typeof MANIPULATORS[number]}`;
const MANIPULATOR_KEYS = MANIPULATORS.map((name): ManipulatorKey => `manipulator.${name}`);

export class Runtime {
    /** By the name of the export and by the key of the handler. */
    readonly handlers = new Map<string, Handler>();
    private data: Statics | null = null;
    /** Where the next block comes from while the module starts. The heap of the program stays as Windows leaves it. */
    private arena = 0;

    constructor(readonly name: string, readonly process: Process, readonly msvcrt: Msvcrt) {}

    get statics(): Statics { return this.data!; }
    lock(index: number): number { return this.statics.locks + (index & (LOCK_COUNT - 1)) * GUEST_LOCK_SIZE; }

    /** The data section at `base`, whose bytes are in memory already. */
    adopt(base: number): void { this.data = layOutStatics(base); }

    /** What vtables, exception tables and manipulators lead to. */
    internalFunctions(): Array<{ name: string; bytes: number; cdecl: boolean }> {
        const exported = new Map(MSVCP140_EXPORTS.map(({ handler, bytes }) => [handler, bytes]));
        const names = new Set([...vtableNames().flatMap(([, slots]) => slots), "exception.destroy", ...COPY_KEYS]);
        const deletingFlags = 4;
        return [
            ...[...names].map(name => ({ name, cdecl: false, bytes: INTERNAL_BYTES[name] ?? INTERNAL_BYTES[name.split(".", 2).join(".")] ?? exported.get(name) ?? deletingFlags })),
            ...MANIPULATOR_KEYS.map(name => ({ name, cdecl: true, bytes: 12 })),
        ];
    }

    /** A new data section, and the code that its tables point to. `construct` makes the standard streams in it. */
    publish(construct: () => void): void {
        const base = this.process.memory.alloc(layOutStatics(0).size(), "THUNK_DATA", "rw");
        if (!base) throw new Error("msvcp140: no memory for the data of the module");
        this.adopt(base);

        const generator = this.process.thunkGenerator;
        const stubs = generator.generateStubDll(this.name, this.internalFunctions().map(({ name, bytes, cdecl }) =>
            ({ name, argCount: bytes / 4, stackCleanupBytes: cdecl ? 0 : bytes, callingConvention: cdecl ? "cdecl" : "stdcall" })));
        if (!writeGuestCode(this.process.getCurrentMemory(), stubs.stubCode, stubs.baseAddress)) {
            throw new Error("msvcp140: no memory for the code of the vtables");
        }
        writeStatics(this.statics, key => stubs.exportTable.get(key.toLowerCase())!);
        [0, 3].forEach((count, i) => {
            const code = Uint8Array.from(wideCallCode(count)), at = generator.allocateRawCodeArea(code.length);
            writeGuestCode(this.process.getCurrentMemory(), code, at);
            set32(this.statics.wideCalls + i * 4, at);
        });
        this.arena = this.statics.arena;
        try { construct(); } finally { this.arena = 0; }
    }

    wideCall(argumentWords: number): number { return u32(this.statics.wideCalls + (argumentWords ? 4 : 0)); }

    throwAddress(): number { return resolveHleExportAddress(this.process.dispatcher, "msvcrt", "_CxxThrowException"); }

    handlerAt(address: number): Handler | undefined {
        const stub = this.process.thunkGenerator.getStubByAddress(address);
        return stub && stub.dllName.toLowerCase() === this.name ? this.handlers.get(stub.functionName) : undefined;
    }

    /** The handler as the dispatcher calls it. A member function pops `bytes` of arguments, a cdecl one nothing. */
    thunk(key: string, handler: Handler, bytes: number, cdecl: boolean): ThunkImplementation {
        const cleanup = cdecl ? 0 : bytes, words = bytes / 4;
        return (ctx, mem, args) => {
            const stack: number[] = [];
            for (let i = 0; i < words; i++) stack.push((args[i] ?? 0) >>> 0);
            const result = handler(new Frame(this, ctx.esp >>> 0), ctx.ecx >>> 0, stack);
            if (typeof result === "object") return runGuestRoutine(ctx, mem, this.finish(result), cleanup, key);
            return typeof result === "bigint" ? returnInt64(this.process.v86, result) : result ?? 0;
        };
    }

    private *finish(routine: Routine): GuestRoutine {
        const result = yield* routine;
        if (typeof result !== "bigint") return result ?? 0;
        const cpu = getCPU(this.process.v86);
        if (cpu) cpuViews(cpu).reg32[2] = Number(BigInt.asIntN(32, result >> 32n));
        return Number(BigInt.asUintN(32, result));
    }

    /** A function of the C library. */
    crt(name: string, ...args: number[]): number {
        const result = this.msvcrt.exports[name]!(null as never, Mem.getView()!, args);
        // A write that the file system finishes later has taken its bytes already.
        if (result instanceof Promise) return args.length > 2 ? args[2]! : 0;
        return typeof result === "number" ? result >>> 0 : (result as ThunkResult | undefined)?.value ?? 0;
    }

    /** A kernel32 function that needs neither the stack nor the thread of its caller. */
    kernel32(name: string, ...args: number[]): void { this.process.getModule("kernel32")?.exports?.[name]?.(null as never, Mem.getView()!, args); }

    /** operator new. The library throws when it gets no memory; so does the program that asked for this. */
    allocate(bytes: number): number {
        if (this.arena) {
            const at = this.arena;
            this.arena += (bytes + 7) & ~7;
            if (this.arena > this.statics.arena + ARENA_BYTES) throw new Error("msvcp140: the data section is too small");
            return at;
        }
        const at = this.crt("malloc", Math.max(1, bytes));
        if (!at) Logger.error(LogCategory.SYSTEM, `msvcp140: out of memory for ${bytes} bytes`);
        return at;
    }

    free(at: number): void {
        const { arena } = this.statics;
        if (at && !(at >= arena && at < arena + ARENA_BYTES)) this.crt("free", at);
    }

    /** A heap copy of a guest string. */
    copyText(from: number, kind: CharKind): number {
        let length = 0;
        while (kind.read(from + length * kind.size) !== 0) length++;
        const bytes = (length + 1) * kind.size, to = this.allocate(bytes);
        if (to) Mem.writeBytes(to, Mem.readBytes(from, bytes)!);
        return to;
    }

    /** The units of a std::basic_string, which is then destroyed. */
    takeString(at: number, kind: CharKind): number[] {
        const length = u32(at + STRING.length), capacity = u32(at + STRING.capacity), onHeap = (capacity + 1) * kind.size > STRING.inlineBytes;
        const from = onHeap ? u32(at) : at;
        const units = Array.from({ length }, (_, i) => kind.read(from + i * kind.size));
        // A large block is aligned by hand, and the word before it is what malloc gave.
        if (onHeap) this.free((capacity + 1) * kind.size >= 0x1000 ? u32(from - 4) : from);
        return units;
    }

    /** Constructs a std::string. */
    makeString(at: number, text: string): void {
        const onHeap = text.length >= STRING.inlineBytes;
        const to = onHeap ? this.allocate(text.length + 1) : at;
        if (onHeap) set32(at, to);
        writeText(to, text);
        set32(at + STRING.length, text.length);
        set32(at + STRING.capacity, onHeap ? text.length : STRING.inlineBytes - 1);
    }
}
