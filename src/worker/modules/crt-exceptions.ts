/**
 * The exception classes that the C runtime exports, and the exceptions that it throws itself:
 * what a dynamic_cast to a reference and typeid say when they cannot answer.
 */
import { CRT_EXCEPTION_EXPORTS, CRT_EXCEPTION_SCOPES, CRT_EXCEPTIONS, type CrtExceptionClass, type CrtExceptionKind } from "../api/crt-cpp-exports";
import { writeGuestCode } from "../core/memory/guest-code";
import type { Process } from "../core/process";
import { resolveHleExportAddress } from "../core/thunking/export-resolver";
import { runGuestRoutine, type GuestRoutine } from "../core/thunking/guest-routine";
import type { ThunkImplementation, ThunkResult, X86Context } from "../core/thunking/thunk-dispatcher";
import {
    EXCEPTION_SIZE, ExceptionTables, exceptionAssign, exceptionConstruct, exceptionConstructConstant, exceptionCopy, exceptionDelete,
    exceptionDestroy, exceptionMethods, exceptionWhat, type ExceptionMethod, type ExceptionType,
} from "./crt-cpp-exception";
import { readGuestU32, writeGuestBytes } from "./crt-cpp-memory";
import type { CppStringHeap } from "./crt-cppstring-vc6";

const CLASSES = Object.keys(CRT_EXCEPTIONS) as CrtExceptionClass[];
/** An exception of the runtime says it is of `std`: the names without it are its twins. */
const TYPES = Object.fromEntries(CRT_EXCEPTION_SCOPES.flatMap(({ prefix, decoration }) => CLASSES.map(name => {
    const base = CRT_EXCEPTIONS[name];
    const type: ExceptionType<CrtExceptionKind> = {
        decorated: `.?AV${name}${decoration}`, base: base && `${prefix}${base}`, twin: prefix ? name : undefined,
    };
    return [prefix + name, type];
}))) as Record<CrtExceptionKind, ExceptionType<CrtExceptionKind>>;

const TEXTS = {
    bad_cast: "bad cast",
    bad_typeid: "bad typeid",
    failedCast: "Bad dynamic_cast!",
    nullTypeid: "Attempted a typeid of NULL pointer!",
    noType: "Bad read pointer - no RTTI data!",
    noAccess: "Access violation - no RTTI data!",
} as const;
export type CrtExceptionText = keyof typeof TEXTS;

function layOut(base: number) {
    let used = 0;
    const take = (bytes: number): number => {
        const at = base + used;
        used += (bytes + 3) & ~3;
        return at;
    };
    return {
        tables: new ExceptionTables(TYPES, take),
        texts: Object.fromEntries(Object.entries(TEXTS).map(([name, text]) => [name, take(text.length + 1)])) as Record<CrtExceptionText, number>,
        size: () => used,
    };
}

type Handler = (object: number, args: number[]) => number;

export class CrtExceptions {
    private data: ReturnType<typeof layOut> | null = null;
    private readonly methods: Record<string, ExceptionMethod>;

    constructor(private readonly heap: CppStringHeap) {
        this.methods = exceptionMethods(TYPES, "std.exception", () => this.data!.tables, heap);
    }

    /** Writes the vtables and the throw tables into new memory and returns its address. */
    publish(process: Process): number {
        const size = layOut(0).size(), base = process.memory.alloc(size, "THUNK_DATA", "rw");
        if (!base) throw new Error("msvcrt: no memory for the exception classes");
        const data = this.data = layOut(base);
        const stubs = process.thunkGenerator.generateStubDll("msvcrt", Object.entries(this.methods).map(([name, { bytes }]) =>
            ({ name, argCount: bytes / 4, stackCleanupBytes: bytes, callingConvention: "stdcall" })));
        if (!writeGuestCode(process.getCurrentMemory(), stubs.stubCode, stubs.baseAddress)) {
            throw new Error("msvcrt: no memory for the code of the exception classes");
        }
        writeGuestBytes(base, new Uint8Array(size));
        data.tables.write(key => stubs.exportTable.get(key.toLowerCase())!);
        for (const [name, at] of Object.entries(data.texts)) {
            writeGuestBytes(at, Uint8Array.from(`${TEXTS[name as CrtExceptionText]}\0`, c => c.charCodeAt(0)));
        }
        return base;
    }

    registerDataExports(process: Process): void {
        for (const { prefix, decoration } of CRT_EXCEPTION_SCOPES) {
            for (const name of CLASSES) process.thunkGenerator.registerDataExport("msvcrt", `??_7${name}${decoration}6B@`, this.data!.tables.vtable(`${prefix}${name}`));
        }
    }

    registerExports(exports: Record<string, ThunkImplementation>): void {
        const handlers = new Map<string, Handler>();
        for (const { prefix } of CRT_EXCEPTION_SCOPES) for (const name of CLASSES) this.classHandlers(`${prefix}${name}`, name, `${prefix}exception`, handlers);
        const thunk = (run: Handler): ThunkImplementation => (ctx, _mem, args) => run(ctx.ecx >>> 0, args.map(word => word >>> 0));
        for (const { name, handler } of CRT_EXCEPTION_EXPORTS) exports[name] = thunk(handlers.get(handler)!);
        // The vtables and the throw tables lead to these. A program has no name for them.
        for (const [key, { run }] of Object.entries(this.methods)) exports[key] = thunk(run);
    }

    private classHandlers(kind: CrtExceptionKind, name: CrtExceptionClass, base: CrtExceptionKind, handlers: Map<string, Handler>): void {
        const { heap } = this, data = () => this.data!, own = () => data().tables.vtable(kind), root = () => data().tables.vtable(base);
        const set = (key: string, run: Handler): void => { handlers.set(`${kind}.${key}`, run); };
        set("copy", (object, [source]) => exceptionCopy(object, source!, own(), heap));
        set("assign", (object, [source]) => exceptionAssign(object, source!, heap));
        set("dtor", object => { exceptionDestroy(object, root(), heap); return 0; });
        set("deleting", (object, [flags]) => exceptionDelete(object, flags!, root(), heap));
        // The text comes by reference to its pointer, or for ctorMessage as the pointer itself.
        set("ctorText", (object, [text]) => exceptionConstruct(object, readGuestU32(text!), own(), heap));
        set("ctorMessage", (object, [text]) => exceptionConstruct(object, text!, own(), heap));
        if (name === "exception") {
            set("ctor", object => exceptionConstructConstant(object, 0, own()));
            set("ctorConstant", (object, [text]) => exceptionConstructConstant(object, readGuestU32(text!), own()));
            set("what", object => exceptionWhat(object, data().tables.unknown));
        } else if (name !== "__non_rtti_object") {
            set("closure", object => exceptionConstruct(object, data().texts[name], own(), heap));
        }
    }

    /**
     * Throws in the calling program, from a cdecl function. We do not know which runtime the
     * program was built for, so a `catch` finds the exception under both names of its class.
     */
    raise(process: Process, ctx: X86Context, mem: Uint8Array, name: CrtExceptionClass, text: CrtExceptionText, failed: () => void): number | ThunkResult {
        const { tables, texts } = this.data!, kind = `std.${name}` as const;
        const scratch = (EXCEPTION_SIZE + 7) & ~7, object = (ctx.esp >>> 0) - scratch;
        return runGuestRoutine(ctx, mem, (function* (): GuestRoutine {
            exceptionConstructConstant(object, texts[text], tables.vtable(kind));
            const fn = resolveHleExportAddress(process.dispatcher, "msvcrt", "_CxxThrowException");
            yield { fn, args: [object, tables.throwInfo(kind)], tag: "_CxxThrowException", scratch, noReturn: true };
            failed();
            return 0;
        })(), 0, name);
    }
}
