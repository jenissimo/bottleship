/**
 * The calls of DllMain for DLLs that are loaded and unloaded while the program runs.
 *
 * The loader of Windows makes these calls under an exception handler of its own. An exception
 * that a DLL does not handle during DLL_PROCESS_ATTACH ends there, before the handlers of the
 * code around LoadLibrary: the DLLs that this load has initialized so far get
 * DLL_PROCESS_DETACH, the load is undone and fails with ERROR_DLL_INIT_FAILED. A DllMain that
 * returns FALSE has the same effect, only that this DLL gets DLL_PROCESS_DETACH too. During the
 * DLL_PROCESS_DETACH of FreeLibrary an exception has no consequence.
 */

import { dropModule, hasLoadLibraryReference } from "../modules/kernel32/module/module";
import { loadDiagnostics } from "./diagnostics/load-diagnostics";
import { Logger, LogCategory } from "./logger";
import { faultRecorder } from "./memory/fault-recorder";
import { writeGuestCode } from "./memory/guest-code";
import { Mem } from "./memory/mem-accessor";
import type { DllInitEntry } from "./pe-loader";
import type { Process } from "./process";
import { System } from "./system";
import { resolveHleExportAddress } from "./thunking/export-resolver";

const DLL_PROCESS_DETACH = 0, DLL_PROCESS_ATTACH = 1;
export const ERROR_DLL_INIT_FAILED = 1114;
/** What the guarded call returns; every other value is the address of { ExceptionCode, ExceptionAddress }. */
const RETURNED_FALSE = 0, RETURNED_TRUE = 1;

const dword = (value: number): number[] => [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, value >>> 24];

/**
 * stdcall (entry, module, reason, reserved): calls DllMain below a registration record whose
 * handler unwinds to this routine. The two dwords for the exception lie in the frame of the
 * routine; nothing writes there before the caller reads them on its return.
 */
function guardedCallCode(base: number, rtlUnwind: number): Uint8Array {
    const saveFrame = [
        0x55, 0x8b, 0xec,                               // push ebp ; mov ebp,esp
        0x53, 0x56, 0x57,                               // push ebx ; push esi ; push edi
        0x6a, 0, 0x6a, 0,                               // [ebp-10h] address, [ebp-14h] code of the exception
        0x6a, 0,                                        // no scope table, so that nobody takes this for a frame of the CRT
    ];
    const linkAndCall = [
        0x64, 0xff, 0x35, ...dword(0),                  // push fs:[0]
        0x64, 0x89, 0x25, ...dword(0),                  // mov fs:[0],esp
        0xff, 0x75, 0x14, 0xff, 0x75, 0x10,             // push [ebp+14h] ; push [ebp+10h]
        0xff, 0x75, 0x0c, 0xff, 0x55, 0x08,             // push [ebp+0Ch] ; call [ebp+8]
        0x84, 0xc0, 0x0f, 0x95, 0xc0, 0x0f, 0xb6, 0xc0, // test al,al ; setne al ; movzx eax,al
    ];
    const leave = [
        0x8b, 0x4d, 0xe0,                               // mov ecx,[ebp-20h]
        0x64, 0x89, 0x0d, ...dword(0),                  // mov fs:[0],ecx
        0x8d, 0x65, 0xf4,                               // lea esp,[ebp-0Ch]
        0x5f, 0x5e, 0x5b, 0x5d, 0xc2, 0x10, 0,          // pop edi ; pop esi ; pop ebx ; pop ebp ; ret 16
    ];
    const leaveAt = saveFrame.length + 5 + linkAndCall.length, handlerAt = leaveAt + leave.length;
    const handler = [
        0x8b, 0x4c, 0x24, 0x04, 0x8b, 0x54, 0x24, 0x08, // mov ecx,[esp+4] (record) ; mov edx,[esp+8] (frame)
        0xf6, 0x41, 0x04, 0x06, 0x74, 0x06,             // test byte [ecx+4],EXCEPTION_UNWINDING|EXCEPTION_EXIT_UNWIND ; jz
        0xb8, ...dword(1), 0xc3,                        // mov eax,ExceptionContinueSearch ; ret
        0x8b, 0x01, 0x89, 0x42, 0x0c,                   // mov eax,[ecx] ; mov [edx+0Ch],eax
        0x8b, 0x41, 0x0c, 0x89, 0x42, 0x10,             // mov eax,[ecx+0Ch] ; mov [edx+10h],eax
        0x6a, 0, 0x51,                                  // push 0 ; push ecx
    ];
    const unwoundAt = handlerAt + handler.length + 5 + 1 + 5 + 2;
    const unwind = [
        0x68, ...dword(base + unwoundAt), 0x52,         // push unwound ; push edx
        0xb8, ...dword(rtlUnwind), 0xff, 0xd0,          // mov eax,RtlUnwind ; call eax
        0x64, 0x8b, 0x15, ...dword(0),                  // unwound: mov edx,fs:[0]
        0x8d, 0x6a, 0x20, 0x8d, 0x45, 0xec,             // lea ebp,[edx+20h] ; lea eax,[ebp-14h]
    ];
    const jumpAt = handlerAt + handler.length + unwind.length;
    return Uint8Array.from([
        ...saveFrame, 0x68, ...dword(base + handlerAt), ...linkAndCall, ...leave,
        ...handler, ...unwind, 0xe9, ...dword(leaveAt - (jumpAt + 5)),
    ]);
}

/** The routine is made once; its address is kept, and saved, with the other addresses of the thunk region. */
function guardedCall(process: Process): number {
    const generator = process.thunkGenerator, known = generator.getDataExportAddress("(loader)", "CallDllMain");
    if (known !== undefined) return known;
    const rtlUnwind = resolveHleExportAddress(process.dispatcher, "kernel32", "RtlUnwind");
    const at = generator.allocateRawCodeArea(guardedCallCode(0, 0).length);
    writeGuestCode(process.getCurrentMemory(), guardedCallCode(at, rtlUnwind), at);
    generator.registerDataExport("(loader)", "CallDllMain", at);
    return at;
}

/** What a result of the guarded call says about DllMain; null when it returned TRUE. */
function complaint(process: Process, result: number): string | null {
    if (result === RETURNED_TRUE) return null;
    if (result === RETURNED_FALSE) return "returned FALSE";
    const code = Mem.readUint32(result) ?? 0, address = Mem.readUint32(result + 4) ?? 0;
    if (faultRecorder.last()?.eip === address) faultRecorder.annotateLast("ended by the loader, which called DllMain");
    const missing = process.thunkGenerator.getUnboundImport(address);
    if (missing) return `called ${missing.dllName}:${missing.functionName}, which BottleShip does not implement`;
    return `raised exception 0x${code.toString(16)} at ${process.moduleRegistry.resolveAddress(address) ?? `0x${address.toString(16)}`}`;
}

/** A failed DLL_PROCESS_ATTACH is told by the log and by the list of failed loads in the report. */
export function noteFailedAttach(process: Process, base: number, what: string, consequence: string): void {
    const path = process.moduleRegistry.getByBase(base)?.path ?? "", name = path.split(/[\\/]/).pop() || `0x${base.toString(16)}`;
    const reason = `DllMain(DLL_PROCESS_ATTACH) ${what}; ${consequence}`;
    Logger.warn(LogCategory.KERNEL32, `[DllMain] ${name}: ${reason}`);
    loadDiagnostics.noteDllFailure({ name, path, searchDirectories: [], reason });
}

/** Calls the guest function with these arguments, then `complete` with its result. False: the call was not made. */
export type GuestInvoke = (fn: number, args: number[], complete: (result: number) => number | null) => boolean;

/**
 * Calls the DllMains of one load in their order. Every queued DLL_PROCESS_ATTACH holds the loader
 * for other threads, so each one is settled here on every path.
 *
 * `finish` answers the caller of the loader; its value is what `complete` of the last call gives
 * back (null when it goes on with calls of its own). False from this function: nothing was called.
 */
export function initializeDlls(
    process: Process, moduleBase: number, inits: readonly DllInitEntry[],
    invoke: GuestInvoke, finish: (loaded: boolean) => number | null,
): boolean {
    const notify = System.getInstance().scheduler.dllNotify;
    const routine = guardedCall(process);
    let current = 0;
    const settle = (): void => { for (const init of inits.slice(current)) notify.noteDllAttached(init.baseAddress); };
    const attach = (): boolean => {
        const init = inits[current]!;
        Logger.log(LogCategory.THUNK, `[DllMain] ${init.name} at 0x${init.entryPoint.toString(16)} (${current + 1} of ${inits.length})`);
        return invoke(routine, [init.entryPoint, init.baseAddress, DLL_PROCESS_ATTACH, 0], attached);
    };
    const attached = (result: number): number | null => {
        if (result !== RETURNED_TRUE) return undo(result);
        notify.noteDllAttached(inits[current]!.baseAddress);
        current++;
        try {
            if (current < inits.length && attach()) return null;
        } catch (error) {
            Logger.warn(LogCategory.THUNK, `[DllMain] ${inits[current]!.name} was not called: ${error}`);
        }
        settle();
        return finish(true);
    };
    const undo = (result: number): number | null => {
        const failed = inits[current]!;
        noteFailedAttach(process, failed.baseAddress, complaint(process, result)!,
            `${process.moduleRegistry.getByBase(moduleBase)?.name ?? failed.name} is not loaded`);
        // A DLL that one of these DllMains loaded for itself stays, as its reference does.
        const own = inits.filter(init => init === failed || init.baseAddress === moduleBase || !hasLoadLibraryReference(init.baseAddress));
        const initialized = own.filter(init => inits.indexOf(init) < current + (result === RETURNED_FALSE ? 1 : 0));
        const detach = (): number | null => {
            const init = initialized.pop();
            try {
                if (init && invoke(routine, [init.entryPoint, init.baseAddress, DLL_PROCESS_DETACH, 0], detach)) return null;
            } catch (error) {
                Logger.warn(LogCategory.THUNK, `[DllMain] ${init!.name} was not called: ${error}`);
            }
            for (const base of new Set([...own.map(entry => entry.baseAddress), moduleBase])) dropModule(process.moduleRegistry, base);
            settle();
            System.getInstance().scheduler.setLastError(ERROR_DLL_INIT_FAILED);
            return finish(false);
        };
        return detach();
    };
    try {
        if (attach()) return true;
    } catch (error) {
        settle();
        throw error;
    }
    settle();
    return false;
}

/** Calls DllMain(DLL_PROCESS_DETACH) of a DLL that FreeLibrary unloads. */
export function detachDll(process: Process, base: number, entryPoint: number, invoke: GuestInvoke, finish: () => number): boolean {
    return invoke(guardedCall(process), [entryPoint, base, DLL_PROCESS_DETACH, 0], result => {
        // The result of a detach has no meaning; only an exception is worth a line.
        if (result !== RETURNED_FALSE && result !== RETURNED_TRUE) {
            Logger.warn(LogCategory.KERNEL32, `[DllMain] DLL_PROCESS_DETACH of ${process.moduleRegistry.getByBase(base)?.name} ${complaint(process, result)}`);
        }
        return finish();
    });
}