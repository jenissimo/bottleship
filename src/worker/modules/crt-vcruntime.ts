/**
 * The helper exports of vcruntime140.dll that Microsoft's own static code and headers call:
 * the kernel32 forwarders of the start-up code, `type_info`'s functions and the notifications
 * around `main`. msvcr110 and msvcr120 have forwarders of the same kind under names with `__crt`.
 */
import type { ThunkImplementation, ThunkResult } from "../core/thunking/thunk-dispatcher";
import { type GuestRoutine, runGuestRoutine } from "../core/thunking/guest-routine";
import { Mem } from "../core/memory/mem-accessor";
import { compareTypes, demangleTypeInfoName } from "./crt-rtti";

export interface VcruntimeHost {
    malloc(size: number): number;
    readCString(ptr: number, maxLen: number): string;
    writeCString(ptr: number, value: string): void;
    terminateProcess(code: number, reason: string): ThunkResult;
    /** Address of a kernel32 export, 0 when it has none. */
    kernel32Export(name: string): number;
}

/** `struct __std_type_info_data { char const *_UndecoratedName; char const _DecoratedName[]; }` — type_info from +4 on. */
const TYPE_DATA_UNDECORATED = 0;
const TYPE_DATA_DECORATED = 4;
const TYPE_DATA_IN_TYPE_INFO = 4;
const MAX_TYPE_NAME = 4096;

/** `SLIST_ENTRY { Next }` and `SLIST_HEADER { Next; WORD Depth; WORD Sequence; }` on x86. */
const SLIST_ENTRY_SIZE = 4;
const SLIST_DEPTH = 4;
const SLIST_SEQUENCE = 6;

const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

const STATUS_STACK_BUFFER_OVERRUN = 0xc0000409;

export function registerVcruntimeExports(exports: Record<string, ThunkImplementation>, host: VcruntimeHost): void {
    /**
     * cdecl in front of a stdcall kernel32 function. It is a guest call and not a call of our
     * handler, because the handler's result describes the kernel32 frame: LoadLibraryExW parks the
     * thread for file access and runs DllMain on the way back.
     */
    const forward = (target: string): ThunkImplementation => (ctx, mem, args) => {
        const fn = host.kernel32Export(target);
        if (!fn) return 0;
        return runGuestRoutine(ctx, mem, (function* (): GuestRoutine {
            return yield { fn, args: args.map((a) => a >>> 0), tag: target };
        })(), 0, target);
    };
    exports["__crtSetUnhandledExceptionFilter"] = forward("SetUnhandledExceptionFilter");
    // Without the program's own filter, so that the default one ends the process.
    exports["__crtUnhandledException"] = (ctx, mem, args) => runGuestRoutine(ctx, mem, (function* (): GuestRoutine {
        yield { fn: host.kernel32Export("SetUnhandledExceptionFilter"), args: [0], tag: "SetUnhandledExceptionFilter" };
        return yield { fn: host.kernel32Export("UnhandledExceptionFilter"), args: [(args[0] ?? 0) >>> 0], tag: "UnhandledExceptionFilter" };
    })(), 0, "__crtUnhandledException");
    exports["__crtTerminateProcess"] = (_ctx, _mem, args) => host.terminateProcess(args[0] ?? 0, "msvcr110: __crtTerminateProcess");

    exports["__vcrt_InitializeCriticalSectionEx"] = forward("InitializeCriticalSectionEx");
    exports["__vcrt_GetModuleFileNameW"] = forward("GetModuleFileNameW");
    exports["__vcrt_GetModuleHandleW"] = forward("GetModuleHandleW");
    exports["__vcrt_LoadLibraryExW"] = forward("LoadLibraryExW");

    /** The decorated name without its leading '.', which marks a type descriptor and is no part of the name. */
    const typeName = (data: number): string => host.readCString(data + TYPE_DATA_DECORATED + 1, MAX_TYPE_NAME);

    exports["__std_type_info_compare"] = (_ctx, mem, args) =>
        compareTypes(mem, ((args[0] ?? 0) >>> 0) - TYPE_DATA_IN_TYPE_INFO, ((args[1] ?? 0) >>> 0) - TYPE_DATA_IN_TYPE_INFO);

    exports["__std_type_info_hash"] = (_ctx, _mem, args) => {
        const name = typeName((args[0] ?? 0) >>> 0);
        let hash = FNV_OFFSET_BASIS;
        for (let i = 0; i < name.length; i++) hash = Math.imul(hash ^ (name.charCodeAt(i) & 0xff), FNV_PRIME);
        return hash >>> 0;
    };

    /**
     * The name is computed once and lives in a node of the calling module's own list, which that
     * module hands to __std_type_info_destroy_list when it is unloaded.
     */
    exports["__std_type_info_name"] = (_ctx, _mem, args) => {
        const data = (args[0] ?? 0) >>> 0, list = (args[1] ?? 0) >>> 0;
        const cached = (Mem.readUint32(data + TYPE_DATA_UNDECORATED) ?? 0) >>> 0;
        if (cached) return cached;
        const name = demangleTypeInfoName(host.readCString(data + TYPE_DATA_DECORATED, MAX_TYPE_NAME)).trimEnd();
        const node = host.malloc(SLIST_ENTRY_SIZE + name.length + 1) >>> 0;
        if (!node) return 0;
        const text = node + SLIST_ENTRY_SIZE;
        host.writeCString(text, name);
        Mem.writeUint32(data + TYPE_DATA_UNDECORATED, text);
        Mem.writeUint32(node, (Mem.readUint32(list) ?? 0) >>> 0);
        Mem.writeUint32(list, node);
        Mem.writeUint16(list + SLIST_DEPTH, ((Mem.readUint16(list + SLIST_DEPTH) ?? 0) + 1) & 0xffff);
        Mem.writeUint16(list + SLIST_SEQUENCE, ((Mem.readUint16(list + SLIST_SEQUENCE) ?? 0) + 1) & 0xffff);
        return text;
    };

    exports["__telemetry_main_invoke_trigger"] = () => 0;
    exports["__telemetry_main_return_trigger"] = () => 0;

    exports["__report_gsfailure"] = () =>
        host.terminateProcess(STATUS_STACK_BUFFER_OVERRUN, "vcruntime140: stack buffer overrun (__report_gsfailure)");
}
