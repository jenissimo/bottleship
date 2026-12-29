import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { CallbackManager } from "../../src/worker/core/thunking/callback-manager";
import { registerVcruntimeExports } from "../../src/worker/modules/crt-vcruntime";
import { msvcrtModule } from "../../src/worker/api/msvcrt.api";
import type { ThunkImplementation, X86Context } from "../../src/worker/core/thunking/thunk-dispatcher";

const ENTRY = 0xc000, RETURN = 0x1000, KERNEL32_STUB = 0x1200;
const TYPE_A = 0x2000, TYPE_B = 0x2100, LIST = 0x2200;

const system = System.getInstance();
const saved = { process: system.process, scheduler: system.scheduler, isExiting: system.isExiting };
let mem: Uint8Array, view: DataView, cpu: any, manager: CallbackManager;
let exports: Record<string, ThunkImplementation>, allocated: number[], asked: string[], ended: number[], kernel32: number;

const write = (at: number, text: string): void => { mem.set(new TextEncoder().encode(text + "\0"), at); };
const read = (at: number): string => { let end = at; while (mem[end]) end++; return new TextDecoder().decode(mem.subarray(at, end)); };
const call = (name: string, ...args: number[]): any => exports[name]!({ esp: ENTRY } as X86Context, mem, args);

beforeEach(() => {
    mem = new Uint8Array(0x10000);
    view = new DataView(mem.buffer);
    Mem.bind(() => mem);
    cpu = { reg32: new Int32Array(8), instruction_pointer: new Int32Array(1), is_jumping: false };
    cpu.reg32[4] = ENTRY;
    view.setUint32(ENTRY, RETURN, true);
    system.scheduler = { getCurrentThreadId: () => 1, getThreadStackBounds: () => ({ base: 0xa000, top: 0xd000 }) } as any;
    manager = new CallbackManager({ cpu }, {} as any, () => mem);
    system.process = { resetGeneration: 0, dispatcher: { callbackManager: manager }, addressSpace: {
        validateRange: (p: number, n: number, perms: string) => p > 0 && p + n <= mem.length && (!perms.includes("x") || (p >= RETURN && p < 0x2000)),
    } } as any;
    system.isExiting = false;
    manager.initialize({ getRegions: () => ({ callbackStubPoolBase: 0x4000, callbackStubPoolSize: 0x4000 }) } as any);
    exports = {}; allocated = []; asked = []; ended = []; kernel32 = KERNEL32_STUB;
    let heap = 0x3000;
    registerVcruntimeExports(exports, {
        malloc: (size) => { const at = heap; heap += (size + 7) & ~7; allocated.push(size); return at; },
        readCString: read,
        writeCString: write,
        terminateProcess: (code) => { ended.push(code); return { value: 0 } as any; },
        kernel32Export: (name) => { asked.push(name); return kernel32; },
    });
});
afterEach(() => {
    manager.reset();
    system.process = saved.process;
    system.scheduler = saved.scheduler;
    system.isExiting = saved.isExiting;
});

test("every handler is declared with the argument count of the real export", () => {
    const declared = new Map(msvcrtModule.functions.map((f) => [f.name, f]));
    const args: Record<string, number> = {
        __vcrt_InitializeCriticalSectionEx: 3, __vcrt_GetModuleFileNameW: 3, __vcrt_GetModuleHandleW: 1, __vcrt_LoadLibraryExW: 3,
        __std_type_info_compare: 2, __std_type_info_hash: 1, __std_type_info_name: 2,
        __telemetry_main_invoke_trigger: 1, __telemetry_main_return_trigger: 1, __report_gsfailure: 0,
        __crtSetUnhandledExceptionFilter: 1, __crtUnhandledException: 1, __crtTerminateProcess: 1,
    };
    expect(Object.keys(exports).sort()).toEqual(Object.keys(args).sort());
    for (const [name, count] of Object.entries(args)) {
        const f = declared.get(name);
        expect([name, f?.params.length, f?.callingConvention]).toEqual([name, count, "cdecl"]);
    }
});

test("a kernel32 forwarder calls the stdcall export and leaves the caller's arguments on the stack", () => {
    const result = call("__vcrt_InitializeCriticalSectionEx", 0x5000, 4000, 0);
    expect(asked).toEqual(["InitializeCriticalSectionEx"]);
    expect(result.suspendedForCallback).toBe(true);
    const pending = manager.getPendingCallback(result.callbackId)!;
    expect(pending.callbackAddress).toBe(KERNEL32_STUB);
    // [ESP] is the callback's return stub, the arguments follow in their order.
    const esp = cpu.reg32[4] >>> 0;
    expect([4, 8, 12].map((at) => view.getUint32(esp + at, true))).toEqual([0x5000, 4000, 0]);
    // The callee pops its own arguments; the return stub pushes EAX.
    cpu.reg32[4] = pending.espBeforeInvoke! - 4;
    view.setUint32(cpu.reg32[4], 1, true);
    manager.handleCallbackReturn(result.callbackId);
    expect(cpu.reg32[0]).toBe(1);
    expect(cpu.instruction_pointer[0]).toBe(RETURN);
    expect(cpu.reg32[4] >>> 0).toBe(ENTRY + 4);
});

test("__crtUnhandledException takes the program's filter away and asks the default one", () => {
    const finish = (id: number, eax: number): void => {
        cpu.reg32[4] = manager.getPendingCallback(id)!.espBeforeInvoke! - 4;
        view.setUint32(cpu.reg32[4], eax, true);
        manager.handleCallbackReturn(id);
    };
    const result = call("__crtUnhandledException", 0x5000);
    expect([asked.join(), view.getUint32((cpu.reg32[4] >>> 0) + 4, true)]).toEqual(["SetUnhandledExceptionFilter", 0]);
    finish(result.callbackId, 0x401000);
    expect([asked.at(-1), view.getUint32((cpu.reg32[4] >>> 0) + 4, true)]).toEqual(["UnhandledExceptionFilter", 0x5000]);
    finish([...(manager as any).pendingCallbacks.keys()].at(-1), 1);
    expect([cpu.reg32[0], cpu.instruction_pointer[0], cpu.reg32[4] >>> 0]).toEqual([1, RETURN, ENTRY + 4]);
});

test("__crtTerminateProcess ends the program with the caller's code", () => {
    call("__crtTerminateProcess", 0xc0000417);
    expect(ended).toEqual([0xc0000417]);
});

test("a kernel32 without the export answers failure", () => {
    kernel32 = 0;
    expect(call("__vcrt_LoadLibraryExW", 0x5000, 0, 0)).toBe(0);
    expect(manager.getPendingCount()).toBe(0);
});

describe("type_info", () => {
    test("compare orders by the decorated name, whichever module the descriptor is in", () => {
        write(TYPE_A + 4, ".?AVApple@@"); write(TYPE_B + 4, ".?AVPear@@");
        expect(call("__std_type_info_compare", TYPE_A, TYPE_A)).toBe(0);
        expect(call("__std_type_info_compare", TYPE_A, TYPE_B)).toBe(-1);
        expect(call("__std_type_info_compare", TYPE_B, TYPE_A)).toBe(1);
        write(TYPE_B + 4, ".?AVApple@@");
        expect(call("__std_type_info_compare", TYPE_A, TYPE_B)).toBe(0);
    });

    test("hash is FNV-1a over the name without the leading dot", () => {
        write(TYPE_A + 4, "."); write(TYPE_B + 4, ".foobar");       // published FNV-1a test vectors
        expect(call("__std_type_info_hash", TYPE_A)).toBe(0x811c9dc5);
        expect(call("__std_type_info_hash", TYPE_B)).toBe(0xbf9cf968);
    });

    test("name is made once and hangs in the module's list", () => {
        write(TYPE_A + 4, ".?AVApple@@"); write(TYPE_B + 4, ".H");
        const first = call("__std_type_info_name", TYPE_A, LIST), second = call("__std_type_info_name", TYPE_B, LIST);
        expect([read(first), read(second)]).toEqual(["class Apple", "int"]);
        expect(call("__std_type_info_name", TYPE_A, LIST)).toBe(first);
        expect(allocated).toEqual([4 + "class Apple".length + 1, 4 + "int".length + 1]);
        expect(view.getUint32(LIST, true)).toBe(second - 4);
        expect(view.getUint32(second - 4, true)).toBe(first - 4);
        expect(view.getUint32(first - 4, true)).toBe(0);
        expect(view.getUint16(LIST + 4, true)).toBe(2);
    });
});

test("a damaged stack ends the program with the status Windows gives", () => {
    call("__report_gsfailure");
    expect(ended).toEqual([0xc0000409]);
});