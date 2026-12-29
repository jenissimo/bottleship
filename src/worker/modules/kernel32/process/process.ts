// Process-related functions for kernel32
// GetCurrentProcessId, GetCurrentThreadId, ExitProcess, GetStartupInfo*, IsProcessorFeaturePresent

import { guestProcessorMask } from '../../../core/guest-cpu-identity';
import { ERROR_NO_SYSTEM_RESOURCES } from '../../../core/thunking/thunk-errors';
import { type HleDispatcher, ThunkImplementation, ThunkResult } from '../../../core/thunking/thunk-dispatcher';
import {
    promoteChildSession, hasChildSession, pendingChildHandoff, win32ErrorOf,
    type ChildProcessRequest, type ChildProcessRecord,
} from '../../../core/child-process';
import { Logger, LogCategory } from '../../../core/logger';
import { System, type GuestImagePatch } from '../../../core/system';
import {
    EmulatorConfig,
    VER_PLATFORM_WIN32_NT,
    VER_PLATFORM_WIN32_WINDOWS,
} from '../../../core/emulator-config-manager';
import { isValidAddress, isValidUserAddress } from '../../../core/memory/address-guard';
import { raiseGuestAccessViolation } from '../../../core/thunking/guest-fault';
import { ThreadState } from '../../../core/scheduler/types';
import { isValidThreadPriority } from '../../../core/scheduler/thread-priority';
import { Mem } from '../../../core/memory/mem-accessor';
import { invalidateGuestCode, invalidateAllGuestCode } from '../../../core/memory/guest-code';
import { Marshaler } from '../../../core/memory/marshaler';
import { SystemResourceProvider, IO_COMPLETION_ALL_ACCESS } from '../../../core/resources/system-resource-provider';
import { exports as fileIo } from '../file-io';
import { getWsaNativeSocketTable } from '../../wsa-stub-shared';
import { encodeAnsi } from '../../codepage-utils';
import { isDifferentCommandLine } from '../../shell32';
import { getVirtualProcessManager, VIRTUAL_CURRENT_PROCESS_ID } from './virtual-process-manager';
import { listProcesses, listThreads, type ProcessEntry, type ThreadEntry } from './process-list';
import { hostToolsEnabled } from '../../../core/host-tool-bridge';
import { startProcessRuntime } from './runtime-child';
import { memory32 } from '../../../winapi/guest32';
import { applyInheritance } from '../../../winapi/kernel32/security-attributes';
import { collectInheritedHandles, terminateForeignProcess } from '../inherited-handles';
import { createActCtxExports } from './actctx';
import { versionVerifyExports } from './version-verify';
import { processorRelations, writeCacheDescriptor } from './processor-topology';
import { GUEST_COMPUTER_NAME } from '../../../core/guest-identity';
import { SYSTEM32_DIR } from '../../../core/dll-search-order';
import { systemDirectory } from '../../../runtime/filesystem/special-folders';
import {
    cachedStartupStrings, getProcessStartupInfo, STARTF_USESHOWWINDOW,
    STARTUPINFO_OFFSETS, STARTUPINFO_SIZE, type ProcessStartupInfo,
} from '../../../core/process-startup-info';

const ERROR_ACCESS_DENIED = 5;
const ERROR_INVALID_HANDLE = 6;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_PATH_NOT_FOUND = 3;
const ERROR_BAD_FORMAT = 11;
const ERROR_BAD_EXE_FORMAT = 193;
const ERROR_CALL_NOT_IMPLEMENTED = 120;

const noWow64Directory = (): number => {
    System.getInstance().scheduler.setLastError(ERROR_CALL_NOT_IMPLEMENTED);
    return 0;
};
const ERROR_PARTIAL_COPY = 299;
const ERROR_NO_MORE_FILES = 18;
const ERROR_THREAD_MODE_ALREADY_BACKGROUND = 400;
const ERROR_THREAD_MODE_NOT_BACKGROUND = 401;
const CURRENT_PROCESS_PSEUDO_HANDLE = 0xFFFFFFFF;
const CURRENT_THREAD_PSEUDO_HANDLE = 0xFFFFFFFE;
const THREAD_MODE_BACKGROUND_BEGIN = 0x00010000;
const THREAD_MODE_BACKGROUND_END = 0x00020000;
const STILL_ACTIVE = 259;
const PAGE_SIZE = 0x1000;
const DEFAULT_WORKING_SET: readonly [number, number] = [50 * PAGE_SIZE, 345 * PAGE_SIZE];
const SMALLEST_WORKING_SET = 20 * PAGE_SIZE;
const IDLE_PRIORITY_CLASS = 0x00000040;
const BELOW_NORMAL_PRIORITY_CLASS = 0x00004000;
const NORMAL_PRIORITY_CLASS = 0x00000020;
const ABOVE_NORMAL_PRIORITY_CLASS = 0x00008000;
const HIGH_PRIORITY_CLASS = 0x00000080;
const REALTIME_PRIORITY_CLASS = 0x00000100;
const INVALID_HANDLE_VALUE = 0xFFFFFFFF;
const GENERIC_READ = 0x80000000;
const OPEN_EXISTING = 3;
const IMAGE_DOS_SIGNATURE = 0x5a4d;   // 'MZ'
const IMAGE_NT_SIGNATURE = 0x00004550; // 'PE\0\0'
const IMAGE_FILE_MACHINE_I386 = 0x014c;
const IMAGE_FILE_DLL = 0x2000;
// e_lfanew is a 32-bit offset, but a real image keeps its NT headers inside the first
// page; a sniff that reads further would pay a second range read to reject junk.
const PE_SNIFF_BYTES = 0x1000;
const IMAGE_SUBSYSTEM_WINDOWS_CUI = 3;

// @participant(kernel32)
let currentPriorityClass = NORMAL_PRIORITY_CLASS;

/** Shared with native thread-information queries; no duplicate priority-class state. */
export function getCurrentProcessPriorityClass(): number { return currentPriorityClass; }

/** Minimum and maximum, in bytes. Only told to the program: guest memory is always resident. */
// @participant(kernel32)
let workingSet = DEFAULT_WORKING_SET;

// Tracks the last ES_CONTINUOUS SetThreadExecutionState value.
// Initial state: ES_CONTINUOUS only (no active power-management request).
// @participant(kernel32)
let threadExecutionState = 0x80000000; // ES_CONTINUOUS

// ==================== Toolhelp32 Snapshot internals ====================

interface ToolhelpSnapshot {
    flags: number;
    pid: number;
    processes: ProcessEntry[];
    threads: ThreadEntry[];
    modules: Array<{ name: string; path: string; baseAddr: number; size: number }>;
    procIdx: number;
    threadIdx: number;
    moduleIdx: number;
}

/** Open snapshots keyed by their kernel object, which every duplicated handle shares. */
// @refuse(open toolhelp snapshots are not part of a v1 savestate)
const toolhelpSnapshots = new Map<object, ToolhelpSnapshot>();

export function resetProcessApiState(): void {
    currentPriorityClass = NORMAL_PRIORITY_CLASS;
    System.getInstance().scheduler?.setProcessPriorityClass(NORMAL_PRIORITY_CLASS);
    threadExecutionState = 0x80000000;
    workingSet = DEFAULT_WORKING_SET;
    toolhelpSnapshots.clear();
    virtualProcessMemoryByPid.clear();
    childImageByPid.clear();
    childImagePathsByPid.clear();
}

interface ProcessApiState { priorityClass: number; executionState: number; /** Older states have none. */ workingSet?: [number, number] }

export function captureProcessApiState(): ProcessApiState {
    if (toolhelpSnapshots.size > 0) throw new Error('kernel32: open toolhelp snapshots are not part of a v1 savestate');
    if (childImageByPid.size > 0 || childImagePathsByPid.size > 0 || virtualProcessMemoryByPid.size > 0) throw new Error('kernel32: child process images are not part of a v1 savestate');
    return { priorityClass: currentPriorityClass, executionState: threadExecutionState, workingSet: [...workingSet] };
}

export function restoreProcessApiState(state: ProcessApiState): void {
    currentPriorityClass = state.priorityClass;
    System.getInstance().scheduler.setProcessPriorityClass(currentPriorityClass);
    threadExecutionState = state.executionState;
    workingSet = state.workingSet ?? DEFAULT_WORKING_SET;
}

function getSnapshot(handle: number): ToolhelpSnapshot | null {
    const object = SystemResourceProvider.getInstance().getKernelObject(handle);
    return (object && toolhelpSnapshots.get(object)) ?? null;
}

/** CloseHandle: the snapshot goes with the last handle to it. */
export function forgetClosedToolhelpSnapshot(object: object): void {
    if (SystemResourceProvider.getInstance().kernelObjectReferenceCount(object) === 0) toolhelpSnapshots.delete(object);
}

/** Write PROCESSENTRY32 to guest memory. Returns TRUE/FALSE ThunkResult. */
function process32Impl(mem: Uint8Array, hSnapshot: number, lppe: number, isFirst: boolean, isWide: boolean): ThunkResult {
    const snap = getSnapshot(hSnapshot);
    if (!snap) {
        System.getInstance().scheduler.setLastError(ERROR_INVALID_HANDLE);
        return { value: 0, stackCleanup: 8 };
    }

    if (isFirst) snap.procIdx = 0;

    if (snap.procIdx >= snap.processes.length) {
        System.getInstance().scheduler.setLastError(ERROR_NO_MORE_FILES);
        return { value: 0, stackCleanup: 8 };
    }

    const proc = snap.processes[snap.procIdx++];
    const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);

    // PROCESSENTRY32(W) layout:
    // +0   dwSize          (uint32)
    // +4   cntUsage        (uint32)
    // +8   th32ProcessID   (uint32)
    // +12  th32DefaultHeapID (ulong_ptr)
    // +16  th32ModuleID    (uint32)
    // +20  cntThreads      (uint32)
    // +24  th32ParentProcessID (uint32)
    // +28  pcPriClassBase  (long)
    // +32  dwFlags         (uint32)
    // +36  szExeFile       ANSI: char[260] / Wide: wchar[260]
    const structSize = isWide ? 556 : 296; // 36 + 260*2 or 36 + 260
    view.setUint32(lppe + 0, structSize, true);     // dwSize
    view.setUint32(lppe + 4, 0, true);              // cntUsage
    view.setUint32(lppe + 8, proc.pid >>> 0, true); // th32ProcessID
    view.setUint32(lppe + 12, 0, true);             // th32DefaultHeapID
    view.setUint32(lppe + 16, 0, true);             // th32ModuleID
    view.setUint32(lppe + 20, snap.threads.length, true); // cntThreads
    view.setUint32(lppe + 24, proc.parentPid >>> 0, true); // th32ParentProcessID
    view.setInt32(lppe + 28, 8, true);              // pcPriClassBase (NORMAL_PRIORITY_CLASS)
    view.setUint32(lppe + 32, 0, true);             // dwFlags

    // szExeFile at offset 36
    const nameOffset = lppe + 36;
    if (isWide) {
        const maxChars = Math.min(proc.exeName.length, 259);
        for (let i = 0; i < maxChars; i++) {
            view.setUint16(nameOffset + i * 2, proc.exeName.charCodeAt(i), true);
        }
        view.setUint16(nameOffset + maxChars * 2, 0, true);
    } else {
        const exeBytes = encodeAnsi(proc.exeName);
        const maxChars = Math.min(exeBytes.length, 259);
        mem.set(exeBytes.subarray(0, maxChars), nameOffset);
        mem[nameOffset + maxChars] = 0;
    }

    return { value: 1, stackCleanup: 8 }; // TRUE
}

/** Write THREADENTRY32 to guest memory. Returns TRUE/FALSE ThunkResult. */
function thread32Impl(mem: Uint8Array, hSnapshot: number, lpte: number, isFirst: boolean): ThunkResult {
    const snap = getSnapshot(hSnapshot);
    if (!snap) {
        System.getInstance().scheduler.setLastError(ERROR_INVALID_HANDLE);
        return { value: 0, stackCleanup: 8 };
    }

    if (isFirst) snap.threadIdx = 0;

    if (snap.threadIdx >= snap.threads.length) {
        System.getInstance().scheduler.setLastError(ERROR_NO_MORE_FILES);
        return { value: 0, stackCleanup: 8 };
    }

    const t = snap.threads[snap.threadIdx++];
    const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);

    // THREADENTRY32 layout (28 bytes):
    // +0   dwSize          (uint32)
    // +4   cntUsage        (uint32)
    // +8   th32ThreadID    (uint32)
    // +12  th32OwnerProcessID (uint32)
    // +16  tpBasePri       (long)
    // +20  tpDeltaPri      (long)
    // +24  dwFlags         (uint32)
    view.setUint32(lpte + 0, 28, true);               // dwSize
    view.setUint32(lpte + 4, 0, true);                // cntUsage
    view.setUint32(lpte + 8, t.tid >>> 0, true);      // th32ThreadID
    view.setUint32(lpte + 12, t.ownerPid >>> 0, true);// th32OwnerProcessID
    view.setInt32(lpte + 16, t.basePri, true);         // tpBasePri
    view.setInt32(lpte + 20, 0, true);                 // tpDeltaPri
    view.setUint32(lpte + 24, 0, true);               // dwFlags

    return { value: 1, stackCleanup: 8 }; // TRUE
}

/** Write MODULEENTRY32(A/W) to guest memory. Returns TRUE/FALSE ThunkResult. */
function module32Impl(mem: Uint8Array, hSnapshot: number, lpme: number, isFirst: boolean, isWide: boolean): ThunkResult {
    const snap = getSnapshot(hSnapshot);
    if (!snap) {
        System.getInstance().scheduler.setLastError(ERROR_INVALID_HANDLE);
        return { value: 0, stackCleanup: 8 };
    }

    if (isFirst) snap.moduleIdx = 0;

    if (snap.moduleIdx >= snap.modules.length) {
        System.getInstance().scheduler.setLastError(ERROR_NO_MORE_FILES);
        return { value: 0, stackCleanup: 8 };
    }

    const m = snap.modules[snap.moduleIdx++];
    const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    const OUR_PID = VIRTUAL_CURRENT_PROCESS_ID;

    // MODULEENTRY32A layout (548 bytes):
    // +0    dwSize        (uint32)
    // +4    th32ModuleID  (uint32)
    // +8    th32ProcessID (uint32)
    // +12   GlblcntUsage  (uint32)
    // +16   ProccntUsage  (uint32)
    // +20   modBaseAddr   (ptr)
    // +24   modBaseSize   (uint32)
    // +28   hModule       (HMODULE)
    // +32   szModule      char[256]
    // +288  szExePath     char[260]
    //
    // MODULEENTRY32W layout (1080 bytes, legacy compatibility):
    // +0    dwSize        (uint32)
    // +4    th32ModuleID  (uint32)
    // +8    th32ProcessID (uint32)
    // +12   GlblcntUsage  (uint32)
    // +16   ProccntUsage  (uint32)
    // +20   modBaseAddr   (ptr)
    // +24   modBaseSize   (uint32)
    // +28   hModule       (HMODULE)
    // +32   szModule      wchar[256] (512 bytes)
    // +544  szExePath     wchar[260] (520 bytes)
    const structSize = isWide ? 1080 : 548;
    view.setUint32(lpme + 0, structSize, true);        // dwSize
    view.setUint32(lpme + 4, 1, true);                 // th32ModuleID
    view.setUint32(lpme + 8, OUR_PID, true);           // th32ProcessID
    view.setUint32(lpme + 12, 1, true);                // GlblcntUsage
    view.setUint32(lpme + 16, 1, true);                // ProccntUsage
    view.setUint32(lpme + 20, m.baseAddr >>> 0, true); // modBaseAddr
    view.setUint32(lpme + 24, m.size >>> 0, true);     // modBaseSize
    view.setUint32(lpme + 28, m.baseAddr >>> 0, true); // hModule (same as base)

    if (isWide) {
        // szModule at +32 (wchar[256])
        const moduleOffset = lpme + 32;
        const nameChars = Math.min(m.name.length, 255);
        for (let i = 0; i < nameChars; i++) {
            view.setUint16(moduleOffset + i * 2, m.name.charCodeAt(i), true);
        }
        view.setUint16(moduleOffset + nameChars * 2, 0, true);

        // szExePath at +544 (wchar[260])
        const pathOffset = lpme + 544;
        const pathChars = Math.min(m.path.length, 259);
        for (let i = 0; i < pathChars; i++) {
            view.setUint16(pathOffset + i * 2, m.path.charCodeAt(i), true);
        }
        view.setUint16(pathOffset + pathChars * 2, 0, true);
    } else {
        // szModule at +32 (char[256])
        const moduleOffset = lpme + 32;
        const nameBytes = encodeAnsi(m.name);
        const nameLen = Math.min(nameBytes.length, 255);
        mem.set(nameBytes.subarray(0, nameLen), moduleOffset);
        mem[moduleOffset + nameLen] = 0;

        // szExePath at +288 (char[260])
        const pathOffset = lpme + 288;
        const pathBytes = encodeAnsi(m.path);
        const pathLen = Math.min(pathBytes.length, 259);
        mem.set(pathBytes.subarray(0, pathLen), pathOffset);
        mem[pathOffset + pathLen] = 0;
    }

    return { value: 1, stackCleanup: 8 }; // TRUE
}

function module32AImpl(mem: Uint8Array, hSnapshot: number, lpme: number, isFirst: boolean): ThunkResult {
    return module32Impl(mem, hSnapshot, lpme, isFirst, false);
}

function module32WImpl(mem: Uint8Array, hSnapshot: number, lpme: number, isFirst: boolean): ThunkResult {
    return module32Impl(mem, hSnapshot, lpme, isFirst, true);
}

/**
 * Attach display/input to the existing child worker, preserving its CPU, memory and
 * open files. The parent worker stays available as its VFS broker. Selection follows
 * guest behavior: a titled top-level window, or a parent exit leaving a live child.
 * A helper that computes and exits while its parent waits never claims the display.
 */
const handOffToChild = (system: System, child: ChildProcessRecord): boolean => {
    // The self-launch loop guard the re-exec path has always needed: an image relaunching
    // itself with the command line it is already running reaches the same launch and asks
    // again, forever.
    const isSelf = system.isSelfImage(child.imagePath);
    if (isSelf && !isDifferentCommandLine(child.commandLine, system.executableArgs)) {
        Logger.warn(LogCategory.SYSTEM,
            `[KERNEL32] not handing off to "${child.imagePath}" — same image, same command line`);
        return false;
    }
    if (!promoteChildSession(child)) return false;
    Logger.log(LogCategory.SYSTEM,
        `[KERNEL32] attached live child "${child.imagePath}" "${child.commandLine}" to the session ` +
        `(${child.needsSession ?? "the parent exited while it was still running"})`);
    return true;
};

export const shutdownProcess = (exitCode: number): ThunkResult => {
    const system = System.getInstance();
    Logger.log(LogCategory.KERNEL32, `ShutdownProcess code=${exitCode}`);

    // Select the surviving child before terminating guest threads. The selected
    // worker and the parent's VFS broker must outlive this guest's ExitProcess.
    try {
        const leftover = hasChildSession() ? null : pendingChildHandoff();
        if (leftover) handOffToChild(system, leftover);
    } catch (e) {
        Logger.warn(LogCategory.KERNEL32, `ShutdownProcess: child hand-off failed: ${e}`);
    }

    // Forensic call stack for ANY app close. ExitProcess is a clean thunk (no
    // WASM trap), so the worker fault-snapshot never fires — but a game
    // "vanishing" (e.g. a CRT exit()/__amsg_exit graceful abort after an
    // under-implemented API) is exactly when we want to see who called exit.
    try {
        (system.process?.dispatcher as { dumpExitCallStack?: (r: string, e?: number) => void } | undefined)
            ?.dumpExitCallStack?.(`ExitProcess(code=${exitCode})`);
    } catch (e) {
        Logger.warn(LogCategory.KERNEL32, `ShutdownProcess: exit-trace failed: ${e}`);
    }

    try {
        const ddraw = system.process?.getModule("ddraw") as { flushDeferredSurfacePtrFrees?: () => void } | undefined;
        ddraw?.flushDeferredSurfacePtrFrees?.();
    } catch (e) {
        Logger.warn(LogCategory.KERNEL32, `ShutdownProcess: deferred surfacePtr flush failed: ${e}`);
    }

    system.isExiting = true;

    // Snapshot diagnostics while guest state is still live (backtrace, stubs,
    // getProcMisses, recent WinAPI) — the host shows this in the "Game exited" dialog.
    let exitFault: ReturnType<System["buildProcessExitReport"]> | undefined;
    try {
        exitFault = system.buildProcessExitReport(exitCode);
    } catch (e) {
        Logger.warn(LogCategory.KERNEL32, `ShutdownProcess: exit report failed: ${e}`);
    }

    // Faithful Win32 ExitProcess: tear down the WHOLE process, not just the
    // calling thread. Terminating every thread (worker pool, winmm-timer, audio)
    // leaves no runnable thread, so _handleSyncResult / the scheduler loop stop
    // v86 cleanly instead of spinning a frozen frame (the pseudo-hang that made
    // a guest crash look like a deadlock). The current thread is included here;
    // the `terminated: true` return below still unwinds the calling thunk.
    system.scheduler.terminateAllThreads(exitCode);

    // Notify the host so the UI can present a clean "game exited" state instead
    // of a stale, frozen canvas (the game's window is gone, nothing repaints it) —
    // once the exit path's own writes are durable (postProcessExitWhenDurable).
    system.postProcessExitWhenDurable({ exitCode: exitCode >>> 0, fault: exitFault });

    return { value: 0, terminated: true };
};

const writeProcessInformationZeroed = (lpProcessInformation: number): void => {
    if (!lpProcessInformation) return;

    // PROCESS_INFORMATION = hProcess, hThread, dwProcessId, dwThreadId
    Mem.writeUint32(lpProcessInformation + 0, 0);
    Mem.writeUint32(lpProcessInformation + 4, 0);
    Mem.writeUint32(lpProcessInformation + 8, 0);
    Mem.writeUint32(lpProcessInformation + 12, 0);
};

const writeProcessInformation = (
    lpProcessInformation: number,
    processHandle: number,
    threadHandle: number,
    processId: number,
    threadId: number
): boolean => {
    if (!lpProcessInformation) return false;
    if (!Mem.writeUint32(lpProcessInformation + 0, processHandle >>> 0)) return false;
    if (!Mem.writeUint32(lpProcessInformation + 4, threadHandle >>> 0)) return false;
    if (!Mem.writeUint32(lpProcessInformation + 8, processId >>> 0)) return false;
    if (!Mem.writeUint32(lpProcessInformation + 12, threadId >>> 0)) return false;
    return true;
};

const readNullableProcessString = (memory: Uint8Array, ptr: number, isWide: boolean): string => {
    if (!ptr) return '';
    return isWide ? Marshaler.readWideString(memory, ptr) : Marshaler.readString(memory, ptr);
};

/**
 * The caller's lpStartupInfo, copied out of its memory.
 *
 * The strings are read here, while the caller is still the running process: keeping
 * lpTitle/lpDesktop as pointers would hand the child addresses that mean something
 * else in its own address space.
 */
const readStartupInfo = (memory: Uint8Array, ptr: number, isWide: boolean): ProcessStartupInfo | null => {
    if (!ptr || !isValidAddress(ptr, STARTUPINFO_SIZE, 'r')) return null;
    const view = new DataView(memory.buffer, memory.byteOffset, memory.byteLength);
    const word = (offset: number): number => view.getUint32(ptr + offset, true);
    return {
        dwFlags: word(STARTUPINFO_OFFSETS.dwFlags),
        wShowWindow: view.getUint16(ptr + STARTUPINFO_OFFSETS.wShowWindow, true),
        dwX: view.getInt32(ptr + STARTUPINFO_OFFSETS.dwX, true),
        dwY: view.getInt32(ptr + STARTUPINFO_OFFSETS.dwY, true),
        dwXSize: view.getInt32(ptr + STARTUPINFO_OFFSETS.dwXSize, true),
        dwYSize: view.getInt32(ptr + STARTUPINFO_OFFSETS.dwYSize, true),
        desktop: readNullableProcessString(memory, word(STARTUPINFO_OFFSETS.lpDesktop), isWide),
        title: readNullableProcessString(memory, word(STARTUPINFO_OFFSETS.lpTitle), isWide),
    };
};

/**
 * The child's own copies of lpDesktop/lpTitle, placed once per process.
 *
 * Windows keeps these strings for the life of the process, so a second GetStartupInfo
 * has to hand back the same addresses rather than allocating another pair. The block
 * lives in the session-state store, which is what makes it go away with the image it
 * points into.
 */
const startupStrings = (memory: Uint8Array, info: ProcessStartupInfo, isWide: boolean): { desktop: number; title: number } => {
    const key = (isWide ? 'w:' : 'a:') + info.desktop + '\u0000' + info.title;
    return cachedStartupStrings(key, () => {
        const owner = System.getInstance().process;
        const place = (text: string): number => {
            if (!text || !owner) return 0;
            const size = isWide ? (text.length + 1) * 2 : text.length + 1;
            try {
                const at = owner.memory.alloc(size, 'THUNK_DATA', 'rw');
                if (!at) return 0;
                if (isWide) Marshaler.writeWideString(memory, at, text);
                else Marshaler.writeString(memory, at, text);
                return at;
            } catch { return 0; }
        };
        return { desktop: place(info.desktop), title: place(info.title) };
    });
};

/**
 * GetStartupInfoA/W: the parent's copy, cb set.
 *
 * A process this build booted directly has no parent, so it gets what Windows gives an
 * Explorer start: cb filled, dwFlags 0 and every other field zero.
 */
const writeStartupInfo = (memory: Uint8Array, ptr: number, isWide: boolean): void => {
    if (!ptr || ptr + STARTUPINFO_SIZE > memory.length) return;
    const info = getProcessStartupInfo();
    const view = new DataView(memory.buffer, memory.byteOffset, memory.byteLength);
    memory.fill(0, ptr, ptr + STARTUPINFO_SIZE);
    view.setUint32(ptr + STARTUPINFO_OFFSETS.cb, STARTUPINFO_SIZE, true);
    if (!info) return;
    view.setUint32(ptr + STARTUPINFO_OFFSETS.dwFlags, info.dwFlags, true);
    view.setUint16(ptr + STARTUPINFO_OFFSETS.wShowWindow, info.wShowWindow, true);
    view.setInt32(ptr + STARTUPINFO_OFFSETS.dwX, info.dwX, true);
    view.setInt32(ptr + STARTUPINFO_OFFSETS.dwY, info.dwY, true);
    view.setInt32(ptr + STARTUPINFO_OFFSETS.dwXSize, info.dwXSize, true);
    view.setInt32(ptr + STARTUPINFO_OFFSETS.dwYSize, info.dwYSize, true);
    const strings = startupStrings(memory, info, isWide);
    view.setUint32(ptr + STARTUPINFO_OFFSETS.lpDesktop, strings.desktop, true);
    view.setUint32(ptr + STARTUPINFO_OFFSETS.lpTitle, strings.title, true);
};

/** argv[0] of a Win32 command line: a quoted run, else up to the first space. */
export const firstCommandLineToken = (commandLine: string): string => {
    const s = commandLine.trimStart();
    if (s.startsWith('"')) {
        const end = s.indexOf('"', 1);
        return end < 0 ? s.slice(1) : s.slice(1, end);
    }
    const sp = s.search(/\s/);
    return sp < 0 ? s : s.slice(0, sp);
};

/** Everything after argv[0] — the arguments the re-executed image should receive. */
export const stripFirstCommandLineToken = (commandLine: string): string => {
    const s = commandLine.trimStart();
    if (s.startsWith('"')) {
        const end = s.indexOf('"', 1);
        return end < 0 ? '' : s.slice(end + 1).trimStart();
    }
    const sp = s.search(/\s/);
    return sp < 0 ? '' : s.slice(sp).trimStart();
};

const isCurrentProcessHandle = (handle: number): boolean => {
    if ((handle >>> 0) === CURRENT_PROCESS_PSEUDO_HANDLE) {
        return true;
    }
    const pid = getVirtualProcessManager().getProcessIdByHandle(handle >>> 0);
    return pid === VIRTUAL_CURRENT_PROCESS_ID;
};

const isKnownProcessHandle = (handle: number): boolean => {
    if ((handle >>> 0) === CURRENT_PROCESS_PSEUDO_HANDLE) {
        return true;
    }
    return getVirtualProcessManager().hasProcessHandle(handle >>> 0);
};

// @refuse(child process images are not part of a v1 savestate)
const virtualProcessMemoryByPid = new Map<number, Map<number, number>>();

const getVirtualProcessPid = (handle: number): number | null => {
    if ((handle >>> 0) === CURRENT_PROCESS_PSEUDO_HANDLE) {
        return VIRTUAL_CURRENT_PROCESS_ID;
    }
    return getVirtualProcessManager().getProcessIdByHandle(handle >>> 0);
};

const isVirtualChildProcessHandle = (handle: number): boolean => {
    const pid = getVirtualProcessPid(handle);
    return pid !== null && pid !== VIRTUAL_CURRENT_PROCESS_ID;
};

const getVirtualMemoryMapForPid = (pid: number): Map<number, number> => {
    let map = virtualProcessMemoryByPid.get(pid >>> 0);
    if (!map) {
        map = new Map<number, number>();
        virtualProcessMemoryByPid.set(pid >>> 0, map);
    }
    return map;
};

/**
 * A suspended child's mapped image, so ReadProcessMemory answers out of the CHILD's file
 * rather than out of the parent's own address space.
 *
 * Reading the parent is not a degraded answer, it is a wrong one: a launcher that reads
 * its child's PE headers to find the entry point gets its OWN header back, decrypts at an
 * address that means nothing in the child, and writes the result there. Everything
 * downstream then looks plausible and is off by a whole image.
 */
interface ChildImageMap {
    file: Uint8Array;
    imageBase: number;
    /** RVA -> file offset for the section containing it, or -1 when it maps to no raw bytes. */
    sections: Array<{ va: number; vsize: number; raw: number; rawSize: number }>;
}
// @refuse(child process images are not part of a v1 savestate)
const childImageByPid = new Map<number, ChildImageMap | null>();

const loadChildImage = (path: string): ChildImageMap | null => {
    const vfs = System.getInstance().fileSystem;
    const handle = vfs.openSync(path, GENERIC_READ, OPEN_EXISTING);
    if (!handle) return null;
    const file = vfs.readSync(handle, vfs.getFileSize(handle.path));
    if (!file || file.byteLength < 0x40) return null;

    const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
    if (view.getUint16(0, true) !== IMAGE_DOS_SIGNATURE) return null;
    const pe = view.getUint32(0x3c, true);
    if (pe + 24 > file.byteLength || view.getUint32(pe, true) !== IMAGE_NT_SIGNATURE) return null;
    const sectionCount = view.getUint16(pe + 6, true);
    const optSize = view.getUint16(pe + 20, true);
    const imageBase = view.getUint32(pe + 24 + 28, true);
    const table = pe + 24 + optSize;

    const sections: ChildImageMap["sections"] = [];
    for (let i = 0; i < sectionCount; i++) {
        const s = table + i * 40;
        if (s + 40 > file.byteLength) break;
        sections.push({
            va: view.getUint32(s + 12, true),
            vsize: view.getUint32(s + 8, true),
            raw: view.getUint32(s + 20, true),
            rawSize: view.getUint32(s + 16, true),
        });
    }
    return { file, imageBase, sections };
};

const childImageForPid = (pid: number): ChildImageMap | null => {
    const cached = childImageByPid.get(pid >>> 0);
    if (cached !== undefined) return cached;
    const path = childImagePathsByPid.get(pid >>> 0);
    const image = path ? loadChildImage(path) : null;
    childImageByPid.set(pid >>> 0, image);
    return image;
};

/** File offset backing a linear address in the child image, or -1 (headers, BSS, unmapped). */
const childFileOffset = (image: ChildImageMap, address: number): number => {
    const rva = (address >>> 0) - image.imageBase;
    if (rva < 0) return -1;
    for (const s of image.sections) {
        if (rva >= s.va && rva < s.va + s.vsize) {
            const off = s.raw + (rva - s.va);
            return rva - s.va < s.rawSize && off < image.file.byteLength ? off : -1;
        }
    }
    // Below the first section: the PE headers, which map 1:1 from offset 0.
    return rva < (image.sections[0]?.va ?? 0) && rva < image.file.byteLength ? rva : -1;
};

const readVirtualProcessMemory = (pid: number, address: number, size: number): Uint8Array | null => {
    const base = address >>> 0;
    const store = virtualProcessMemoryByPid.get(pid >>> 0);
    const image = childImageForPid(pid);
    const fallback = image ? null : Mem.readBytes(base, size);
    const out = new Uint8Array(size);

    for (let i = 0; i < size; i++) {
        const key = (base + i) >>> 0;
        const written = store?.get(key);
        if (written !== undefined) {
            out[i] = written & 0xFF;
            continue;
        }

        if (image) {
            const off = childFileOffset(image, key);
            // A section's uninitialised tail (VirtualSize past SizeOfRawData) is zero in a
            // mapped image, which is exactly what a miss yields here.
            out[i] = off >= 0 ? image.file[off]! : 0;
            continue;
        }

        if (fallback) {
            out[i] = fallback[i] ?? 0;
            continue;
        }

        // Compatibility mode: return zero-filled bytes for unmapped regions.
        out[i] = 0;
    }

    return out;
};

/**
 * Everything written into a child's address space, coalesced into contiguous runs. The
 * per-byte map is what WriteProcessMemory records; a restart needs the runs.
 */
const collectVirtualProcessWrites = (pid: number): GuestImagePatch[] => {
    const store = virtualProcessMemoryByPid.get(pid >>> 0);
    if (!store || store.size === 0) return [];

    const addresses = [...store.keys()].sort((a, b) => a - b);
    const patches: GuestImagePatch[] = [];
    let runStart = addresses[0]!;
    let bytes: number[] = [];
    const flush = (): void => {
        if (!bytes.length) return;
        let binary = "";
        for (const b of bytes) binary += String.fromCharCode(b);
        patches.push({ address: runStart, data: btoa(binary) });
        bytes = [];
    };
    for (const addr of addresses) {
        if (bytes.length && addr !== runStart + bytes.length) {
            flush();
            runStart = addr;
        }
        bytes.push(store.get(addr)! & 0xff);
    }
    flush();
    return patches;
};

const writeVirtualProcessMemory = (pid: number, address: number, data: Uint8Array): number => {
    const base = address >>> 0;
    const store = getVirtualMemoryMapForPid(pid >>> 0);
    for (let i = 0; i < data.length; i++) {
        store.set((base + i) >>> 0, data[i]!);
    }
    return data.length;
};

/**
 * True when the file's own bytes are an i386 PE executable image. CreateProcess maps the
 * file as a section and never consults the extension, so a wrapper that ships the real
 * game under a private suffix (Reflexive's `.RWG`) is launchable exactly like an `.exe` —
 * an extension test refuses it and the wrapper then exits having started nothing.
 * A DLL is excluded: it is a PE, but not something CreateProcess will run.
 */
const hasPeExecutableHeader = (path: string): boolean => {
    const vfs = System.getInstance().fileSystem;
    const handle = vfs.openSync(path, GENERIC_READ, OPEN_EXISTING);
    if (!handle) return false;
    const head = vfs.readSync(handle, PE_SNIFF_BYTES);
    if (!head || head.byteLength < 0x40) return false;

    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    if (view.getUint16(0, true) !== IMAGE_DOS_SIGNATURE) return false;
    const peOffset = view.getUint32(0x3c, true);
    if (peOffset + 24 > head.byteLength) return false;
    if (view.getUint32(peOffset, true) !== IMAGE_NT_SIGNATURE) return false;
    if (view.getUint16(peOffset + 4, true) !== IMAGE_FILE_MACHINE_I386) return false;
    return (view.getUint16(peOffset + 22, true) & IMAGE_FILE_DLL) === 0;
};

/** Selects the optional console host-tool backend; GUI images can be headless helpers too. */
const isConsoleSubsystemImage = (path: string): boolean => {
    const vfs = System.getInstance().fileSystem;
    const handle = vfs.openSync(path, GENERIC_READ, OPEN_EXISTING);
    if (!handle) return false;
    const head = vfs.readSync(handle, PE_SNIFF_BYTES);
    if (!head || head.byteLength < 0x40) return false;

    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    if (view.getUint16(0, true) !== IMAGE_DOS_SIGNATURE) return false;
    const peOffset = view.getUint32(0x3c, true);
    // NT signature (4) + file header (20) + Subsystem at optional-header offset 68.
    if (peOffset + 24 + 70 > head.byteLength) return false;
    if (view.getUint32(peOffset, true) !== IMAGE_NT_SIGNATURE) return false;
    return view.getUint16(peOffset + 24 + 68, true) === IMAGE_SUBSYSTEM_WINDOWS_CUI;
};

/**
 * A child needs a stored executable in the current VFS, not merely an executable name.
 *
 * The header decides; the extension is only the answer for a bundled file whose first
 * bytes are not readable without going async (a compressed entry not yet cached), where
 * refusing a plainly-named `.exe` would be a regression.
 */
const isBundledImage = (path: string): boolean => {
    try {
        if (!System.getInstance().fileSystem.fileExists(path)) return false;
        return hasPeExecutableHeader(path) || /\.(exe|com)$/i.test(path);
    } catch {
        return false;
    }
};

const failVirtualProcess = (
    lpProcessInformation: number,
    applicationName: string,
    commandLine: string,
    currentDirectory: string,
    isWide: boolean,
    errorCode: number,
    errOut?: { code: number },
): ThunkResult => {
    writeProcessInformationZeroed(lpProcessInformation);
    if (errOut) errOut.code = errorCode;
    System.getInstance().scheduler.setLastError(errorCode);
    Logger.warn(
        LogCategory.KERNEL32,
        `CreateProcess${isWide ? 'W' : 'A'}("${applicationName}", "${commandLine}", cwd="${currentDirectory}") ` +
        `-> FAILURE (child image unavailable or child execution failed)`
    );
    return { value: 0, stackCleanup: 40 };
};

/** The Windows directories CreateProcess probes after the application directory. */
const WINDOWS_DIRS = [SYSTEM32_DIR, 'C:\\WINDOWS\\SYSTEM\\', 'C:\\WINDOWS\\'];

export interface CommandLineImage {
    /** The resolved image to start, or "" when no prefix names an executable. */
    imagePath: string;
    /** Everything that followed the image token on the command line. */
    reExecArgs: string;
    /** The error CreateProcess must report when the image cannot be started. */
    error: number;
}

/**
 * The directories CreateProcess probes for a module named without a path
 * (lpApplicationName = NULL, which is how WinExec calls it), in the documented
 * order: the directory the parent's application was loaded from, the parent's
 * current directory, the Windows system directories, then PATH from the parent's
 * environment. The parent's current directory is `system.fileSystem.currentDir` —
 * lpCurrentDirectory is the *child's* working directory, is not part of the
 * search, and is only passed through to the child.
 */
export function imageSearchDirectories(system: System): string[] {
    const dirs: string[] = [];
    const push = (d: string): void => {
        const w = d.trim().replace(/\//g, '\\');
        if (!w) return;
        const s = w.endsWith('\\') ? w : `${w}\\`;
        if (!dirs.some((x) => x.toLowerCase() === s.toLowerCase())) dirs.push(s);
    };
    const self = system.executablePath.replace(/\//g, '\\');
    push(self.slice(0, self.lastIndexOf('\\') + 1));
    push(system.fileSystem.currentDir);
    for (const dir of WINDOWS_DIRS) push(dir);
    for (const [key, value] of system.process?.environment ?? []) {
        if (key.toLowerCase() !== 'path') continue;
        for (const dir of value.split(';')) push(dir);
    }
    return dirs;
}

/** A final path component with a period names the extension Windows takes literally. */
// Windows accepts either separator in a module name, so the file name starts after
// the last of them: with `C:/System/my.app/helper` only looking for a backslash
// reads the dot in the directory as an extension and skips appending `.exe`.
const hasFileExtension = (name: string): boolean =>
    name.slice(Math.max(name.lastIndexOf('\\'), name.lastIndexOf('/')) + 1).includes('.');

/**
 * Resolve the image a bare command line (lpApplicationName = NULL) names, the way
 * CreateProcess does: each space-separated prefix of the command line is tried in
 * turn, shortest first; a name without an extension gets `.exe` appended; and a name
 * without a path is looked up in the documented directory order. The first prefix
 * that names an existing executable wins and carries the rest of the line as its
 * arguments; when none does, the error distinguishes a missing directory
 * (ERROR_PATH_NOT_FOUND) from a missing image (ERROR_FILE_NOT_FOUND) from a file
 * that exists but is not executable (ERROR_BAD_EXE_FORMAT).
 */
export function resolveCommandLineImage(system: System, commandLine: string): CommandLineImage {
    const line = commandLine.trimStart();
    if (!line) return { imagePath: "", reExecArgs: "", error: ERROR_FILE_NOT_FOUND };
    // The prefixes to try: a quoted run is one candidate; otherwise every
    // space-separated prefix, shortest first, exactly as the documented example
    // walks `c:\program files\sub dir\program name`.
    const prefixes: { name: string; args: string }[] = [];
    if (line.startsWith('"')) {
        const end = line.indexOf('"', 1);
        prefixes.push({
            name: end < 0 ? line.slice(1) : line.slice(1, end),
            args: end < 0 ? '' : line.slice(end + 1).trimStart(),
        });
    } else {
        // Each prefix is a slice of the line as written, not a rebuild of it. A directory
        // may contain a run of spaces (`c:\program  files`), and rejoining tokens with a
        // single separator would probe a path that does not exist while the real one is
        // skipped. A prefix that ends inside a whitespace run cannot name a file at all
        // (Windows forbids trailing spaces in a name), so the walk resumes at the next
        // token instead of trying it.
        let start = 0;
        for (;;) {
            let end = start;
            while (end < line.length && !/\s/.test(line.charAt(end))) end++;
            if (end > start) prefixes.push({ name: line.slice(0, end), args: line.slice(end).trimStart() });
            if (end >= line.length) break;
            while (end < line.length && /\s/.test(line.charAt(end))) end++;
            if (end >= line.length) break;
            start = end;
        }
    }
    const dirs = imageSearchDirectories(system);
    let badFormat = false;
    const probe = (name: string): string | null => {
        const candidates = /^[a-z]:[\\/]/i.test(name) || /^[\\/]/.test(name)
            ? [name]
            : dirs.map((dir) => dir + name);
        for (const candidate of candidates) {
            const path = system.resolveImagePath(candidate, "");
            if (!path) continue;
            if (isBundledImage(path)) return path;
            if (system.fileSystem.fileExists(path)) badFormat = true;
        }
        return null;
    };
    // The lpCommandLine remark says ".exe is not appended if the file name contains
    // a path", but the documented `c:\program files\sub dir\program name` example on
    // the same page only resolves when it is appended (Wine appends it too). Follow
    // the example and append; otherwise this line looks like the bug to fix.
    for (const prefix of prefixes) {
        const name = prefix.name;
        if (!name) continue;
        const found = probe(hasFileExtension(name) ? name : `${name}.exe`);
        if (found) return { imagePath: found, reExecArgs: prefix.args, error: 0 };
    }
    // Path-vs-file is decided from the module-name candidate alone — the quoted
    // name, or the first token of an unquoted line. The later prefixes are
    // speculative re-splits that already contain arguments: for WinExec("setup /S")
    // the prefix "setup /S" contains a separator, and reading it as a path would
    // report ERROR_PATH_NOT_FOUND where Windows reports ERROR_FILE_NOT_FOUND. A
    // module candidate whose directory does not exist is a path error — the
    // documented WinExec("C:\Missing\Dir\x.exe") case.
    let pathNotFound = false;
    const moduleName = prefixes[0]?.name ?? '';
    if (/[\\/]/.test(moduleName)) {
        const sep = Math.max(moduleName.lastIndexOf('\\'), moduleName.lastIndexOf('/'));
        if (sep > 0 && !system.fileSystem.directoryExists(moduleName.slice(0, sep))) pathNotFound = true;
    }
    return {
        imagePath: "", reExecArgs: "",
        error: pathNotFound ? ERROR_PATH_NOT_FOUND : badFormat ? ERROR_BAD_EXE_FORMAT : ERROR_FILE_NOT_FOUND,
    };
}

const CREATE_SUSPENDED = 0x00000004;

// Image lookup remains process-local while a real child Worker owns execution.
// @refuse(child process images are not part of a v1 savestate)
const childImagePathsByPid = new Map<number, string>();

/** CreateProcess's inheritance arguments: bInheritHandles and the two SECURITY_ATTRIBUTES. */
interface ProcessInheritance { inheritHandles: boolean; lpProcessAttributes: number; lpThreadAttributes: number; }

const finishVirtualProcess = (
    lpProcessInformation: number, applicationName: string, commandLine: string,
    currentDirectory: string, dwCreationFlags: number, isWide: boolean,
    childRequest?: ChildProcessRequest, childBackend: 'worker' | 'host' = 'worker',
    errOut?: { code: number }, inheritance?: ProcessInheritance,
): ThunkResult | Promise<ThunkResult> => {
    const system = System.getInstance(), manager = getVirtualProcessManager();
    const ownerThread = system.scheduler.getCurrentThreadId();
    const ownerProcess = system.process, ownerGeneration = ownerProcess?.resetGeneration;
    const ownerCurrent = (): boolean => !system.isExiting && system.process === ownerProcess && ownerProcess?.resetGeneration === ownerGeneration;
    const proc = manager.createProcess({
        applicationName, commandLine, currentDirectory, creationFlags: dwCreationFlags,
        runtimeBacked: !!childRequest, imagePath: childRequest?.imagePath,
    });
    if (inheritance) {
        // The child's table is filled from the parent's BEFORE its own process/thread
        // handles exist, so those two are never among what it inherits.
        if (inheritance.inheritHandles && childRequest && childBackend === 'worker') {
            childRequest.inheritedHandles = collectInheritedHandles(proc.processId, [proc.processHandle, proc.threadHandle]);
        }
        // lpProcessAttributes/lpThreadAttributes decide whether THESE handles can be
        // inherited by the next child the caller starts.
        applyInheritance(memory32, proc.processHandle, inheritance.lpProcessAttributes);
        applyInheritance(memory32, proc.threadHandle, inheritance.lpThreadAttributes);
    }
    const setError = (code: number): void => {
        if (system.scheduler.getCurrentThreadId() === ownerThread) system.scheduler.setLastError(code);
        else system.scheduler.setLastErrorForThread(ownerThread, code);
        // errOut travels with the result, because the thread that reads GetLastError
        // when the promise settles need not be the one that recorded it. Every path
        // that reports a code goes through here, so none of them can miss it; a
        // successful publish leaves 0, which callers already read as "fall through".
        if (errOut) errOut.code = code;
    };
    const publish = (): ThunkResult => {
        if (!ownerCurrent()) return { value: 0, stackCleanup: 40 };
        if (!writeProcessInformation(lpProcessInformation, proc.processHandle, proc.threadHandle, proc.processId, proc.threadId)) {
            manager.terminateProcess(proc.processHandle, 0);
            writeProcessInformationZeroed(lpProcessInformation);
            setError(ERROR_INVALID_PARAMETER);
            return { value: 0, stackCleanup: 40 };
        }
        Logger.log(LogCategory.KERNEL32,
            'CreateProcess' + (isWide ? 'W' : 'A') + ' -> pid=' + proc.processId + ' tid=' + proc.threadId +
            ' suspended=' + Number(!!(dwCreationFlags & CREATE_SUSPENDED)));
        setError(0);
        return { value: 1, stackCleanup: 40 };
    };
    if (!childRequest) return publish();
    childImagePathsByPid.set(proc.processId, childRequest.imagePath);
    const task = startProcessRuntime(system.fileSystem, proc.processId, childRequest, childBackend,
        record => handOffToChild(system, record));
    // Publish only after the real child image and its final network/IPC epoch exist.
    return task.ready.then(publish, error => {
        task.terminate(1);
        if (!ownerCurrent()) return { value: 0, stackCleanup: 40 };
        childImagePathsByPid.delete(proc.processId);
        childImageByPid.delete(proc.processId);
        system.resourceProvider.unregisterKernelObject(proc.threadHandle);
        system.resourceProvider.unregisterKernelObject(proc.processHandle);
        writeProcessInformationZeroed(lpProcessInformation);
        // A child that could not load or prepare its image reads as 193 BAD_EXE_FORMAT;
        // a start that failed for a condition Windows names reports it through
        // win32Error instead (child-process.ts is the only producer). Reading a
        // duck-typed `code` would also match DOMException's legacy numeric codes
        // (NotFoundError = 8, DataCloneError = 25), turning a VFS or postMessage failure
        // during start into an errno Win32 never produced.
        setError(win32ErrorOf(error) ?? ERROR_BAD_EXE_FORMAT);
        Logger.warn(LogCategory.SYSTEM, 'Child image preparation failed: ' + String(error));
        return { value: 0, stackCleanup: 40 };
    });
};

// errOut, when given, receives the error code the failure path reported — WinExec
// must map that exact code, and a threadless harness cannot read it back from the
// scheduler, so the value travels with the result instead of through the thread.
const createVirtualProcess = (memory: Uint8Array, args: number[], isWide: boolean,
    errOut?: { code: number }, startupOverride?: ProcessStartupInfo): ThunkResult | Promise<ThunkResult> => {
    const lpApplicationName = args[0] >>> 0;
    const lpCommandLine = args[1] >>> 0;
    const inheritance: ProcessInheritance = {
        lpProcessAttributes: args[2] >>> 0, lpThreadAttributes: args[3] >>> 0, inheritHandles: (args[4] >>> 0) !== 0,
    };
    const dwCreationFlags = args[5] >>> 0;
    const lpCurrentDirectory = args[7] >>> 0;
    const lpStartupInfo = args[8] >>> 0;
    const lpProcessInformation = args[9] >>> 0;

    const applicationName = readNullableProcessString(memory, lpApplicationName, isWide);
    const commandLine = readNullableProcessString(memory, lpCommandLine, isWide);
    const currentDirectory = readNullableProcessString(memory, lpCurrentDirectory, isWide);

    if (!lpProcessInformation || !isValidAddress(lpProcessInformation, 16, 'rw')) {
        if (errOut) errOut.code = ERROR_INVALID_PARAMETER;
        System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
        return { value: 0, stackCleanup: 40 };
    }

    if (!applicationName && !commandLine) {
        writeProcessInformationZeroed(lpProcessInformation);
        if (errOut) errOut.code = ERROR_INVALID_PARAMETER;
        System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
        return { value: 0, stackCleanup: 40 };
    }

    // lpApplicationName may be NULL, in which case the image is argv[0] of the command
    // line and the arguments are what follows it, the split CreateProcess itself performs.
    // For a bare command line the split follows the documented lookup: prefixes tried
    // shortest first, `.exe` appended to extensionless names, pathless names probed in
    // the documented directory order. With an explicit lpApplicationName the name is
    // taken literally — Windows does not append `.exe` and does not search.
    const system = System.getInstance();
    let imagePath: string, reExecArgs: string, lookupError = ERROR_FILE_NOT_FOUND;
    if (applicationName) {
        imagePath = system.resolveImagePath(applicationName, currentDirectory || "");
        reExecArgs = commandLine || "";
    } else {
        const resolved = resolveCommandLineImage(system, commandLine || "");
        imagePath = resolved.imagePath;
        reExecArgs = resolved.reExecArgs;
        lookupError = resolved.error;
    }
    const startSuspended = (dwCreationFlags & CREATE_SUSPENDED) !== 0;
    const isConsoleTool = !!imagePath && isBundledImage(imagePath) && isConsoleSubsystemImage(imagePath);
    if (imagePath && isBundledImage(imagePath)) {
        return finishVirtualProcess(
            lpProcessInformation, applicationName, commandLine, currentDirectory, dwCreationFlags, isWide,
            {
                imagePath, commandLine: reExecArgs, startSuspended,
                currentDirectory: currentDirectory || system.fileSystem.currentDir,
                rawCommandLine: commandLine || applicationName,
                environment: system.process ? [...system.process.environment] : undefined,
                // Copied here, while the caller's memory is still readable: a child
                // cannot follow a pointer into the parent's address space. WinExec has
                // no caller structure to read, so it passes the one it would have built.
                startupInfo: startupOverride ?? readStartupInfo(memory, lpStartupInfo, isWide) ?? undefined,
            },
            !startSuspended && isConsoleTool && hostToolsEnabled() ? 'host' : 'worker',
            errOut, inheritance,
        );
    }
    return failVirtualProcess(lpProcessInformation, applicationName, commandLine, currentDirectory, isWide,
        imagePath && system.fileSystem.fileExists(imagePath) ? ERROR_BAD_EXE_FORMAT : lookupError, errOut); // BAD_EXE_FORMAT / FILE_NOT_FOUND / PATH_NOT_FOUND
};

/**
 * The credentialed CreateProcess* variants. These MUST have real handlers even though
 * they only ever fail: the UNIMPLEMENTED path leaves ERROR_NOT_SUPPORTED (50) in EAX,
 * which as a BOOL is TRUE, and leaves lpProcessInformation untouched — so the guest
 * reads handles out of uninitialised stack and propagates them into Wait/GetExitCode.
 * Failing loudly with a zeroed PROCESS_INFORMATION is the only honest answer available:
 * we are single-process, and impersonation/logon is not a thing we model at all.
 */
const refuseCredentialedProcess = (
    mem: Uint8Array,
    args: number[],
    apiName: string,
    argCount: number,
    appNameIndex: number,
    commandLineIndex: number,
    processInfoIndex: number,
    isWide: boolean
): ThunkResult => {
    // argCount is passed explicitly and must match kernel32.api.ts: `args` is the
    // dispatcher's fixed-size reusable buffer, so args.length is NOT the arity and
    // deriving RET N from it would corrupt the guest stack.
    const stackCleanup = argCount * 4;
    const lpProcessInformation = args[processInfoIndex] >>> 0;
    writeProcessInformationZeroed(lpProcessInformation);

    const applicationName = readNullableProcessString(mem, args[appNameIndex] >>> 0, isWide);
    const commandLine = readNullableProcessString(mem, args[commandLineIndex] >>> 0, isWide);

    System.getInstance().scheduler.setLastError(ERROR_CALL_NOT_IMPLEMENTED);
    Logger.warn(
        LogCategory.KERNEL32,
        `${apiName}("${applicationName}", "${commandLine}") -> FAILURE ` +
        `(ERROR_CALL_NOT_IMPLEMENTED; no impersonation/logon model, and the emulator ` +
        `cannot spawn real child processes)`
    );
    return { value: 0, stackCleanup };
};

const OSVERSIONINFOA_SIZE = 148;
const OSVERSIONINFOEXA_SIZE = 156;
const OSVERSIONINFOW_SIZE = 276;   // 20 + 128 WCHAR
const OSVERSIONINFOEXW_SIZE = 284; // OSVERSIONINFOW + 8-byte EX tail

function fillVersionExA(mem: Uint8Array, lpVersionInfo: number, apiName: string): number {
    if (!lpVersionInfo || !isValidAddress(lpVersionInfo, OSVERSIONINFOA_SIZE, 'rw')) {
        Logger.warn(
            LogCategory.KERNEL32,
            `${apiName}: invalid lpVersionInfo=0x${lpVersionInfo.toString(16)}`
        );
        return 0;
    }

    const dwSize = Mem.readUint32(lpVersionInfo);
    if (dwSize === null || dwSize < OSVERSIONINFOA_SIZE) {
        Logger.warn(LogCategory.KERNEL32, `${apiName}: dwSize too small: ${dwSize}`);
        return 0;
    }

    const { major, minor, build, platformId } = EmulatorConfig.getInstance().osVersion;

    Mem.writeUint32(lpVersionInfo + 0, dwSize);
    Mem.writeUint32(lpVersionInfo + 4, major);
    Mem.writeUint32(lpVersionInfo + 8, minor);
    Mem.writeUint32(lpVersionInfo + 12, build);
    Mem.writeUint32(lpVersionInfo + 16, platformId);

    const csdOffset = lpVersionInfo + 20;
    const csdText = platformId === VER_PLATFORM_WIN32_WINDOWS ? ' ' : 'Service Pack 0';
    mem.fill(0, csdOffset, csdOffset + 128);
    const csdBytes = encodeAnsi(csdText);
    mem.set(csdBytes.subarray(0, Math.min(csdBytes.length, 127)), csdOffset);

    if (dwSize >= OSVERSIONINFOEXA_SIZE) {
        Mem.writeUint16(lpVersionInfo + 148, 0);
        Mem.writeUint16(lpVersionInfo + 150, 0);
        Mem.writeUint16(lpVersionInfo + 152, 0);
        mem[lpVersionInfo + 154] = platformId === VER_PLATFORM_WIN32_NT ? 1 : 0;
        mem[lpVersionInfo + 155] = 0;
    }

    Logger.log(
        LogCategory.KERNEL32,
        `${apiName}: ${major}.${minor} (build ${build}, platform ${platformId}) @ 0x${lpVersionInfo.toString(16)}`
    );
    return 1;
}

function fillVersionExW(mem: Uint8Array, lpVersionInfo: number, apiName: string): number {
    if (!lpVersionInfo || !isValidAddress(lpVersionInfo, OSVERSIONINFOW_SIZE, 'rw')) {
        Logger.warn(
            LogCategory.KERNEL32,
            `${apiName}: invalid lpVersionInfo=0x${lpVersionInfo.toString(16)}`
        );
        return 0;
    }

    const dwSize = Mem.readUint32(lpVersionInfo);
    if (dwSize === null || dwSize < OSVERSIONINFOW_SIZE) {
        Logger.warn(LogCategory.KERNEL32, `${apiName}: dwSize too small: ${dwSize}`);
        return 0;
    }

    const { major, minor, build, platformId } = EmulatorConfig.getInstance().osVersion;
    const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);

    view.setUint32(lpVersionInfo + 0, dwSize, true);
    view.setUint32(lpVersionInfo + 4, major, true);
    view.setUint32(lpVersionInfo + 8, minor, true);
    view.setUint32(lpVersionInfo + 12, build, true);
    view.setUint32(lpVersionInfo + 16, platformId, true);

    const csdOffset = lpVersionInfo + 20;
    const csdText = platformId === VER_PLATFORM_WIN32_WINDOWS ? ' ' : 'Service Pack 0';
    mem.fill(0, csdOffset, csdOffset + 256);
    for (let i = 0; i < csdText.length && i < 127; i++) {
        view.setUint16(csdOffset + i * 2, csdText.charCodeAt(i), true);
    }
    view.setUint16(csdOffset + csdText.length * 2, 0, true);

    // EX tail lives after the 128-WCHAR CSD buffer — only when caller allocated EXW (284 B).
    // Writing at +276 when dwSize==276 (plain OSVERSIONINFOW) stomps the stack (HP CoS crash).
    if (dwSize >= OSVERSIONINFOEXW_SIZE) {
        view.setUint16(lpVersionInfo + 276, 0, true); // wServicePackMajor
        view.setUint16(lpVersionInfo + 278, 0, true); // wServicePackMinor
        view.setUint16(lpVersionInfo + 280, 0, true); // wSuiteMask
        view.setUint8(lpVersionInfo + 282, platformId === VER_PLATFORM_WIN32_NT ? 1 : 0);
        view.setUint8(lpVersionInfo + 283, 0); // wReserved
    }

    Logger.log(
        LogCategory.KERNEL32,
        `${apiName}: ${major}.${minor} (build ${build}, platform ${platformId}) @ 0x${lpVersionInfo.toString(16)} dwSize=${dwSize}`
    );
    return 1;
}

// @transient(diagnostics)
let rpmCalls = 0;
// @transient(diagnostics)
let lastRpmLog = 0;
// @transient(diagnostics)
let rpmPartial = 0;
// @transient(diagnostics)
let lastRpmPartialLog = 0;

export const exports: Record<string, ThunkImplementation> = {
    ...createActCtxExports(),

    'IsProcessorFeaturePresent': (ctx, mem, args) => {
        const feature = args[0] >>> 0;
        // WinXP Pentium-III-class profile aligned with our CPUID/SSE advertisement.
        // PF_FLOATING_POINT_EMULATED (1) is FALSE (real x87, not emulated).
        let supported = 0;
        switch (feature) {
            case 2:  // PF_COMPARE_EXCHANGE_DOUBLE
            case 3:  // PF_MMX_INSTRUCTIONS_AVAILABLE
            case 6:  // PF_XMMI_INSTRUCTIONS_AVAILABLE (SSE)
            case 8:  // PF_RDTSC_INSTRUCTION_AVAILABLE
            case 10: // PF_XMMI64_INSTRUCTIONS_AVAILABLE (SSE2)
            case 13: // PF_SSE3_INSTRUCTIONS_AVAILABLE — CPUID.1:ECX[0] is set, so this must be
                     // too: a runtime that dispatches on the pair takes the SSE3 path either way
                     // and only the disagreement is observable.
                supported = 1;
                break;
            case 0:
            case 1:  // PF_FLOATING_POINT_EMULATED
                supported = 0;
                break;
            default:
                supported = 0;
                break;
        }

        Logger.log(LogCategory.KERNEL32, `IsProcessorFeaturePresent(feature=${feature}) -> ${supported}`);
        return { value: supported, stackCleanup: 4 };
    },

    'GetCurrentProcessId': (ctx, mem, args): number => {
        return VIRTUAL_CURRENT_PROCESS_ID;
    },

    'GetCurrentThreadId': (ctx, mem, args) => {
        return System.getInstance().scheduler.getCurrentThreadId();
    },

    'ResumeThread': (ctx, mem, args) => {
        const hThread = args[0];
        const system = System.getInstance();
        const manager = getVirtualProcessManager();
        const childPid = manager.getProcessIdByThreadHandle(hThread);
        const virtualPrev = manager.resumeThread(hThread, childPid === null ? undefined
            : { imagePatches: collectVirtualProcessWrites(childPid) });
        const prevSuspendCount = virtualPrev !== null
            ? virtualPrev
            : system.scheduler.resumeThread(hThread);

        if (prevSuspendCount === 0xFFFFFFFF) {
            system.scheduler.setLastError(ERROR_INVALID_HANDLE);
        }

        Logger.log(LogCategory.KERNEL32,
            `ResumeThread(hThread=0x${hThread.toString(16)}) -> ${prevSuspendCount === 0xFFFFFFFF ? 'INVALID_HANDLE' : prevSuspendCount}`);

        return { value: prevSuspendCount, stackCleanup: 4 };
    },

    'GetCurrentProcess': (ctx, mem, args) => {
        return 0xFFFFFFFF; // Pseudo-handle for current process (-1)
    },

    'GetCurrentThread': (ctx, mem, args) => {
        return System.getInstance().scheduler.getCurrentThreadHandle();
    },

    'GetStartupInfoW': (ctx, mem, args) => {
        // The parent's copy, or the zeroed structure Windows gives a direct launch.
        writeStartupInfo(mem, args[0] >>> 0, true);
        return { value: 0, stackCleanup: 4 };
    },

    'GetStartupInfoA': (ctx, mem, args) => {
        writeStartupInfo(mem, args[0] >>> 0, false);
        return { value: 0, stackCleanup: 4 };
    },

    'ExitProcess': (ctx, mem, args): ThunkResult => {
        const exitCode = args[0];
        return shutdownProcess(exitCode);
    },

    'FatalAppExitA': (ctx, mem, args): ThunkResult => {
        const uAction = args[0] >>> 0;
        const lpMessageText = args[1] >>> 0;
        const message = lpMessageText ? Marshaler.readString(mem, lpMessageText) : '';

        Logger.error(
            LogCategory.KERNEL32,
            `FatalAppExitA(action=${uAction}, message="${message}")`
        );

        // Legacy behavior: terminates the process immediately.
        return shutdownProcess(1);
    },

    'CreateThread': (ctx, mem, args) => {
        const lpThreadAttributes = args[0];
        const dwStackSize = args[1];
        const lpStartAddress = args[2];
        const lpParameter = args[3];
        const dwCreationFlags = args[4];
        const lpThreadId = args[5];

        Logger.log(LogCategory.KERNEL32,
            `CreateThread(start=0x${lpStartAddress.toString(16)}, param=0x${lpParameter.toString(16)}, stack=${dwStackSize}, flags=0x${dwCreationFlags.toString(16)})`);

        const sched = System.getInstance().scheduler;
        const handle = sched.createThread(
            lpStartAddress,
            lpParameter,
            dwStackSize,
            dwCreationFlags,
            lpThreadId,
            mem, true
        );

        if (handle === 0) {
            sched.setLastError(8); // ERROR_NOT_ENOUGH_MEMORY
        }

        return handle;
    },

    'CreateProcessA': (ctx, mem, args) => {
        return createVirtualProcess(mem, args, false);
    },

    'CreateProcessW': (ctx, mem, args) => {
        return createVirtualProcess(mem, args, true);
    },

    // UINT WinExec(LPCSTR lpCmdLine, UINT uCmdShow)
    //
    // CreateProcess(NULL, lpCmdLine, ...) whose PROCESS_INFORMATION handles are closed again.
    // Success is any value above 31; failure is the error code itself (0 = out of resources),
    // so an error must never leak out as a value that reads as success.
    'WinExec': (ctx, mem, args): ThunkResult | Promise<ThunkResult> => {
        const lpCmdLine = args[0] >>> 0;
        const uCmdShow = args[1] >>> 0;
        const system = System.getInstance();
        const ownerProcess = system.process;
        let processInfo = 0;
        try { processInfo = ownerProcess?.memory.alloc(16, 'THUNK_DATA', 'rw') ?? 0; } catch { processInfo = 0; }
        if (!processInfo) return { value: 0, stackCleanup: 8 };
        const release = (): void => { if (system.process === ownerProcess) ownerProcess?.memory.free(processInfo); };
        const toWinExec = (created: ThunkResult, failure: number): ThunkResult => {
            if ((created.value >>> 0) === 0) {
                release();
                return { value: failure, stackCleanup: 8 };
            }
            for (const offset of [0, 4]) {
                const handle = Mem.readUint32(processInfo + offset);
                if (handle) fileIo.CloseHandle!(ctx, mem, [handle]);
            }
            release();
            return { value: 33, stackCleanup: 8 };
        };
        const errOut = { code: 0 };
        // WinExec is CreateProcess with the caller's window state folded into
        // STARTUPINFO: dwFlags says wShowWindow is meaningful, wShowWindow is uCmdShow.
        // Wine builds exactly this on the stack (dlls/kernel32/process.c) before calling
        // CreateProcess, so it is passed as a value here rather than placed in guest memory.
        const startupInfo: ProcessStartupInfo = {
            dwFlags: STARTF_USESHOWWINDOW, wShowWindow: uCmdShow & 0xFFFF,
            dwX: 0, dwY: 0, dwXSize: 0, dwYSize: 0, desktop: '', title: '',
        };
        const result = createVirtualProcess(mem, [0, lpCmdLine, 0, 0, 0, 0, 0, 0, 0, processInfo], false, errOut, startupInfo);
        // WinExec's return value doubles as its error code: anything under 32 is the
        // GetLastError of the failed CreateProcess, anything else means failure.
        // Wine (dlls/kernel32/process.c) therefore hands back the recorded code as it
        // is when it is below 32 - access denied (5) stays 5 - and falls back to its
        // own ERROR_BAD_FORMAT for the rest, which is where 193 BAD_EXE_FORMAT from a
        // child that could not load its image ends up.
        const toFailure = (code: number): number =>
            code > 0 && code < 32 ? code : ERROR_BAD_FORMAT;
        if (result instanceof Promise) {
            return result.then(
                // A child whose start fails resolves with value 0 and its code
                // recorded (errOut, or the thread's last error). Map that code the
                // same way the synchronous branch does, instead of assuming every
                // asynchronous failure is a bad image.
                r => toWinExec(r, toFailure(errOut.code || system.scheduler.getLastError())),
                (): ThunkResult => {
                    // A rejected child start must not surface as an unhandled rejection:
                    // report the last error the failed start recorded, from errOut when
                    // the failure path got that far.
                    release();
                    return { value: toFailure(errOut.code || system.scheduler.getLastError()), stackCleanup: 8 };
                },
            );
        }
        return toWinExec(result, toFailure(errOut.code || system.scheduler.getLastError()));
    },

    // CreateProcessAsUser* = CreateProcess* with hToken prepended (11 args).
    'CreateProcessAsUserA': (ctx, mem, args) =>
        refuseCredentialedProcess(mem, args, 'CreateProcessAsUserA', 11, 1, 2, 10, false),
    'CreateProcessAsUserW': (ctx, mem, args) =>
        refuseCredentialedProcess(mem, args, 'CreateProcessAsUserW', 11, 1, 2, 10, true),

    // (lpUsername, lpDomain, lpPassword, dwLogonFlags, lpApplicationName, lpCommandLine,
    //  dwCreationFlags, lpEnvironment, lpCurrentDirectory, lpStartupInfo, lpProcessInformation)
    'CreateProcessWithLogonW': (ctx, mem, args) =>
        refuseCredentialedProcess(mem, args, 'CreateProcessWithLogonW', 11, 4, 5, 10, true),

    // (hToken, dwLogonFlags, lpApplicationName, lpCommandLine, dwCreationFlags,
    //  lpEnvironment, lpCurrentDirectory, lpStartupInfo, lpProcessInformation)
    'CreateProcessWithTokenW': (ctx, mem, args) =>
        refuseCredentialedProcess(mem, args, 'CreateProcessWithTokenW', 9, 2, 3, 8, true),

    'ExitThread': (ctx, mem, args) => {
        const exitCode = args[0] >>> 0;
        Logger.log(LogCategory.KERNEL32, `ExitThread(code=0x${exitCode.toString(16)})`);
        // A thread owed DLL_THREAD_DETACH ends in its exit stub, which delivers it first.
        const detach = System.getInstance().scheduler.exitThreadThroughStub(ctx.esp >>> 0, exitCode, 4, mem);
        if (detach) return detach;
        System.getInstance().scheduler.exitThread(exitCode);
        return { value: 0, terminated: true };
    },

    'TerminateProcess': (ctx, mem, args): ThunkResult | Promise<ThunkResult> => {
        const hProcess = args[0] >>> 0;
        const exitCode = args[1] >>> 0;

        if (hProcess === CURRENT_PROCESS_PSEUDO_HANDLE) {
            return shutdownProcess(exitCode);
        }

        // An inherited handle to a process another worker runs: only the process holding
        // that runtime can stop it. One that already exited cannot be terminated again
        // (Wine: STATUS_PROCESS_IS_TERMINATING -> ERROR_ACCESS_DENIED).
        const foreign = getVirtualProcessManager().foreignProcessOf(hProcess);
        if (foreign) {
            const system = System.getInstance(), caller = system.scheduler.getCurrentThreadId();
            const denied = (): ThunkResult => {
                system.scheduler.setLastErrorForThread(caller, ERROR_ACCESS_DENIED);
                return { value: 0, stackCleanup: 8 };
            };
            if (foreign.terminated) return denied();
            return terminateForeignProcess(foreign.pid, foreign.ownerPid, exitCode)
                .then((ok): ThunkResult => ok ? { value: 1, stackCleanup: 8 } : denied());
        }

        const terminated = getVirtualProcessManager().terminateProcess(hProcess, exitCode);
        if (!terminated) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_HANDLE);
            return { value: 0, stackCleanup: 8 };
        }

        return { value: 1, stackCleanup: 8 };
    },

    'TerminateThread': (ctx, mem, args) => {
        const hThread = args[0];
        const exitCode = args[1] >>> 0;
        Logger.log(LogCategory.KERNEL32, `TerminateThread(hThread=0x${hThread.toString(16)}, exitCode=0x${exitCode.toString(16)})`);
        const manager = getVirtualProcessManager();
        const ok = manager.terminateThread(hThread, exitCode) ||
            System.getInstance().scheduler.terminateThreadByHandle(hThread, exitCode);
        if (!ok) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_HANDLE);
        }
        return { value: ok ? 1 : 0, stackCleanup: 8 };
    },

    'GetExitCodeThread': (ctx, mem, args) => {
        const hThread = args[0];
        const lpExitCode = args[1];
        const manager = getVirtualProcessManager();
        const virtualExitCode = manager.getExitCodeThread(hThread);

        if (virtualExitCode !== null) {
            if (lpExitCode && lpExitCode + 4 <= mem.length) {
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                view.setUint32(lpExitCode, virtualExitCode >>> 0, true);
            }
            return { value: 1, stackCleanup: 8 };
        }

        const sched = System.getInstance().scheduler;
        const threadInfo = sched.getThreadInfoByHandle(hThread);

        if (!threadInfo) {
            Logger.log(LogCategory.KERNEL32,
                `GetExitCodeThread(hThread=0x${hThread.toString(16)}) -> INVALID_HANDLE`);
            sched.setLastError(6);  // ERROR_INVALID_HANDLE
            return { value: 0, stackCleanup: 8 };  // FALSE
        }

        let exitCode: number;
        if (threadInfo.state === ThreadState.TERMINATED) {
            exitCode = threadInfo.exitCode ?? 0;
        } else {
            exitCode = STILL_ACTIVE;
        }

        if (lpExitCode && lpExitCode + 4 <= mem.length) {
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            view.setUint32(lpExitCode, exitCode, true);
        }

        Logger.log(LogCategory.KERNEL32,
            `GetExitCodeThread(hThread=0x${hThread.toString(16)}) -> exitCode=${exitCode === STILL_ACTIVE ? 'STILL_ACTIVE' : exitCode} state=${threadInfo.state}`);

        return { value: 1, stackCleanup: 8 };  // TRUE
    },

    'GetExitCodeProcess': (ctx, mem, args) => {
        const hProcess = args[0] >>> 0;
        const lpExitCode = args[1] >>> 0;
        let exitCode: number | null = null;

        if (hProcess === CURRENT_PROCESS_PSEUDO_HANDLE) {
            exitCode = STILL_ACTIVE;
        } else {
            exitCode = getVirtualProcessManager().getExitCodeProcess(hProcess);
        }

        if (exitCode === null) {
            Logger.log(LogCategory.KERNEL32,
                `GetExitCodeProcess(hProcess=0x${hProcess.toString(16)}) -> INVALID_HANDLE`);
            System.getInstance().scheduler.setLastError(ERROR_INVALID_HANDLE);
            return { value: 0, stackCleanup: 8 };
        }

        if (!lpExitCode || !Mem.writeUint32(lpExitCode, exitCode >>> 0)) {
            Logger.warn(LogCategory.KERNEL32,
                `GetExitCodeProcess: invalid lpExitCode pointer 0x${lpExitCode.toString(16)}`);
            System.getInstance().scheduler.setLastError(87); // ERROR_INVALID_PARAMETER
            return { value: 0, stackCleanup: 8 }; // FALSE
        }

        Logger.verbose(
            LogCategory.KERNEL32,
            `GetExitCodeProcess(hProcess=0x${hProcess.toString(16)}) -> ${exitCode === STILL_ACTIVE ? 'STILL_ACTIVE' : exitCode}`
        );
        return { value: 1, stackCleanup: 8 }; // TRUE
    },

    'GetProcessWorkingSetSize': (ctx, mem, args) => {
        const hProcess = args[0] >>> 0;
        const lpMinimumWorkingSetSize = args[1] >>> 0;
        const lpMaximumWorkingSetSize = args[2] >>> 0;

        if (!isCurrentProcessHandle(hProcess)) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_HANDLE);
            return { value: 0, stackCleanup: 12 }; // FALSE
        }

        if (!lpMinimumWorkingSetSize || !lpMaximumWorkingSetSize) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
            return { value: 0, stackCleanup: 12 }; // FALSE
        }

        const minOk = Mem.writeUint32(lpMinimumWorkingSetSize, workingSet[0]);
        const maxOk = Mem.writeUint32(lpMaximumWorkingSetSize, workingSet[1]);

        if (!minOk || !maxOk) {
            Logger.warn(
                LogCategory.KERNEL32,
                `GetProcessWorkingSetSize: invalid pointers min=0x${lpMinimumWorkingSetSize.toString(16)} max=0x${lpMaximumWorkingSetSize.toString(16)}`
            );
            System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
            return { value: 0, stackCleanup: 12 }; // FALSE
        }

        Logger.verbose(
            LogCategory.KERNEL32,
            `GetProcessWorkingSetSize(current process) -> min=${workingSet[0]}, max=${workingSet[1]}`
        );
        return { value: 1, stackCleanup: 12 }; // TRUE
    },

    'SetProcessWorkingSetSize': (_ctx, _mem, args) => {
        const min = args[1]! >>> 0, max = args[2]! >>> 0;
        if (!isCurrentProcessHandle(args[0]! >>> 0)) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_HANDLE);
            return 0;
        }
        if (min === 0 || max === 0 || min > max) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }
        // Both -1: put the pages of the process out of memory once, the limits stay.
        if (min === 0xffffffff) return 1;
        const least = Math.max(SMALLEST_WORKING_SET, min - min % PAGE_SIZE);
        workingSet = [least, Math.max(least, max - max % PAGE_SIZE)];
        return 1;
    },

    'IsDebuggerPresent': (ctx, mem, args) => {
        return 0; // No debugger
    },

    'GetVersion': (ctx, mem, args) => {
        const emulatorConfig = EmulatorConfig.getInstance();
        const versionValue = emulatorConfig.getVersionValue();
        Logger.verbose(
            LogCategory.KERNEL32,
            `GetVersion() -> ${emulatorConfig.osVersion.major}.${emulatorConfig.osVersion.minor} (0x${versionValue.toString(16)})`
        );
        return versionValue;
    },

    // Some linkers import GetVersionEx (macro) without the A suffix.
    'GetVersionEx': (ctx, mem, args) => fillVersionExA(mem, args[0], 'GetVersionEx'),

    'GetVersionExA': (ctx, mem, args) => fillVersionExA(mem, args[0], 'GetVersionExA'),

    'GetVersionExW': (ctx, mem, args) => fillVersionExW(mem, args[0], 'GetVersionExW'),

    /**
     * DWORD SetThreadIdealProcessor(HANDLE hThread, DWORD dwIdealProcessor)
     *
     * Returns the PREVIOUS ideal processor, not a BOOL — MAXIMUM_PROCESSORS when the thread had
     * none, and (DWORD)-1 on failure. The unimplemented default answered 0, which reads as "the
     * previous ideal processor was CPU 0" and is a plausible-looking lie; a pool that records it
     * to restore later then pins every thread to one core. It is only a hint, so the request is
     * recorded and echoed back rather than acted on.
     */
    'SetThreadIdealProcessor': (ctx, mem, args) => {
        const hThread = args[0] >>> 0;
        const ideal = args[1] >>> 0;
        const MAXIMUM_PROCESSORS = 32;
        const scheduler = System.getInstance().scheduler as unknown as {
            idealProcessors?: Map<number, number>;
        };
        if (!scheduler.idealProcessors) scheduler.idealProcessors = new Map<number, number>();
        // MAXIMUM_PROCESSORS as the argument is a QUERY: it leaves the value unchanged.
        const previous = scheduler.idealProcessors.get(hThread) ?? MAXIMUM_PROCESSORS;
        if (ideal !== MAXIMUM_PROCESSORS) scheduler.idealProcessors.set(hThread, ideal);
        Logger.verbose(LogCategory.KERNEL32,
            `SetThreadIdealProcessor(hThread=0x${hThread.toString(16)}, ideal=${ideal}) -> ${previous}`);
        return { value: previous >>> 0, stackCleanup: 8 };
    },

    'SetThreadPriority': (ctx, mem, args) => {
        const hThread = args[0];
        // Arguments arrive as unsigned DWORDs; THREAD_PRIORITY_LOWEST is -2, not 0xfffffffe.
        const nPriority = args[1] | 0;

        Logger.verbose(LogCategory.KERNEL32, `SetThreadPriority(hThread=0x${hThread.toString(16)}, nPriority=${nPriority})`);

        const scheduler = System.getInstance().scheduler;
        // Background processing mode is Vista+, and only the calling thread can enter or leave
        // it; before 6.0 the two values are as invalid as any other out-of-range priority.
        if ((nPriority === THREAD_MODE_BACKGROUND_BEGIN || nPriority === THREAD_MODE_BACKGROUND_END)
            && EmulatorConfig.getInstance().osAtLeast(6, 0)) {
            if (scheduler.getThreadPriority(hThread) === null) {
                scheduler.setLastError(ERROR_INVALID_HANDLE);
                return { value: 0, stackCleanup: 8 };
            }
            const current = scheduler.getCurrentThread();
            if (!current || (hThread >>> 0 !== CURRENT_THREAD_PSEUDO_HANDLE && hThread >>> 0 !== current.handle)) {
                scheduler.setLastError(ERROR_INVALID_PARAMETER);
                return { value: 0, stackCleanup: 8 };
            }
            const begin = nPriority === THREAD_MODE_BACKGROUND_BEGIN;
            if (!!current.backgroundMode === begin) {
                scheduler.setLastError(begin ? ERROR_THREAD_MODE_ALREADY_BACKGROUND : ERROR_THREAD_MODE_NOT_BACKGROUND);
                return { value: 0, stackCleanup: 8 };
            }
            current.backgroundMode = begin;
            return { value: 1, stackCleanup: 8 };
        }
        if (!isValidThreadPriority(currentPriorityClass, nPriority)) {
            scheduler.setLastError(ERROR_INVALID_PARAMETER);
            return { value: 0, stackCleanup: 8 };
        }
        if (!scheduler.setThreadPriority(hThread, nPriority)) {
            scheduler.setLastError(ERROR_INVALID_HANDLE);
            return { value: 0, stackCleanup: 8 };
        }
        return { value: 1, stackCleanup: 8 };
    },

    // BOOL SetPriorityClass(HANDLE hProcess, DWORD dwPriorityClass)
    'SetPriorityClass': (ctx, mem, args) => {
        const hProcess = args[0] >>> 0;
        const priorityClass = args[1] >>> 0;

        if (!isCurrentProcessHandle(hProcess)) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_HANDLE);
            return { value: 0, stackCleanup: 8 };
        }

        const valid = priorityClass === IDLE_PRIORITY_CLASS ||
            priorityClass === BELOW_NORMAL_PRIORITY_CLASS ||
            priorityClass === NORMAL_PRIORITY_CLASS ||
            priorityClass === ABOVE_NORMAL_PRIORITY_CLASS ||
            priorityClass === HIGH_PRIORITY_CLASS ||
            priorityClass === REALTIME_PRIORITY_CLASS;

        if (!valid) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
            return { value: 0, stackCleanup: 8 };
        }

        currentPriorityClass = priorityClass;
        System.getInstance().scheduler.setProcessPriorityClass(priorityClass);
        Logger.verbose(LogCategory.KERNEL32, `SetPriorityClass(hProcess=CURRENT_PROCESS, class=0x${priorityClass.toString(16)})`);
        return { value: 1, stackCleanup: 8 };
    },

    // DWORD GetPriorityClass(HANDLE hProcess)
    'GetPriorityClass': (ctx, mem, args) => {
        const hProcess = args[0] >>> 0;

        if (!isCurrentProcessHandle(hProcess)) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_HANDLE);
            return { value: 0, stackCleanup: 4 };
        }

        return { value: currentPriorityClass >>> 0, stackCleanup: 4 };
    },

    // BOOL GetThreadTimes(HANDLE hThread, LPFILETIME lpCreationTime, LPFILETIME lpExitTime,
    //                     LPFILETIME lpKernelTime, LPFILETIME lpUserTime)
    // Stub: fill all FILETIME structs with zeros (each is 8 bytes: dwLowDateTime + dwHighDateTime)
    'GetThreadTimes': (ctx, mem, args) => {
        const ptrs = [args[1], args[2], args[3], args[4]];
        for (const ptr of ptrs) {
            if (ptr) {
                Mem.writeUint32(ptr, 0);
                Mem.writeUint32(ptr + 4, 0);
            }
        }
        return { value: 1, stackCleanup: 20 };
    },

    // int GetThreadPriority(HANDLE hThread)
    // Returns thread priority or THREAD_PRIORITY_ERROR_RETURN (0x7FFFFFFF) on failure.
    'GetThreadPriority': (ctx, mem, args) => {
        const hThread = args[0];
        const priority = System.getInstance().scheduler.getThreadPriority(hThread);
        if (priority === null) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_HANDLE);
            return { value: 0x7FFFFFFF, stackCleanup: 4 }; // THREAD_PRIORITY_ERROR_RETURN
        }
        return { value: priority, stackCleanup: 4 };
    },

    // DWORD SuspendThread(HANDLE hThread)
    // Returns previous suspend count, or 0xFFFFFFFF on failure.
    'SuspendThread': (ctx, mem, args) => {
        const hThread = args[0];
        const system = System.getInstance();
        const manager = getVirtualProcessManager();
        const virtualPrev = manager.suspendThread(hThread);
        // Both suspend paths set their own last error on failure — INVALID_HANDLE for an
        // unknown/terminated thread, SIGNAL_REFUSED at MAXIMUM_SUSPEND_COUNT — so the two
        // cannot be told apart from the 0xFFFFFFFF return alone. Do not overwrite it here.
        const prevCount = virtualPrev !== null
            ? virtualPrev
            : system.scheduler.suspendThread(hThread);
        Logger.log(LogCategory.KERNEL32,
            `SuspendThread(hThread=0x${hThread.toString(16)}) -> ` +
            (prevCount === 0xFFFFFFFF ? `FAILED (lastError=${system.scheduler.getLastError()})` : String(prevCount)));
        return { value: prevCount, stackCleanup: 4 };
    },

    // BOOL GetThreadContext(HANDLE hThread, LPCONTEXT lpContext)
    // x86 CONTEXT offsets: ContextFlags +0, Dr0-Dr3 +4-16, Dr6 +20, Dr7 +24,
    // FloatSave +28 (112 bytes), SegGs +140, SegFs +144, SegEs +148, SegDs +152,
    // Edi +156, Esi +160, Ebx +164, Edx +168, Ecx +172, Eax +176,
    // Ebp +180, Eip +184, SegCs +188, EFlags +192, Esp +196, SegSs +200
    'GetThreadContext': (ctx, mem, args) => {
        const hThread = args[0];
        const lpContext = args[1] >>> 0;

        if (!lpContext || lpContext + 204 > mem.length) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
            return { value: 0, stackCleanup: 8 };
        }

        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const contextFlags = view.getUint32(lpContext, true);

        const schedulerCtx = System.getInstance().scheduler.getThreadContext(hThread);
        const threadCtx = schedulerCtx ?? getVirtualProcessManager().getThreadContext(hThread >>> 0);
        if (!threadCtx) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_HANDLE);
            return { value: 0, stackCleanup: 8 };
        }

        const CONTEXT_INTEGER = 0x00010002;
        const CONTEXT_CONTROL = 0x00010001;
        const CONTEXT_SEGMENTS = 0x00010004;

        if (contextFlags & CONTEXT_INTEGER) {
            view.setUint32(lpContext + 156, threadCtx.edi, true);
            view.setUint32(lpContext + 160, threadCtx.esi, true);
            view.setUint32(lpContext + 164, threadCtx.ebx, true);
            view.setUint32(lpContext + 168, threadCtx.edx, true);
            view.setUint32(lpContext + 172, threadCtx.ecx, true);
            view.setUint32(lpContext + 176, threadCtx.eax, true);
        }
        if (contextFlags & CONTEXT_CONTROL) {
            view.setUint32(lpContext + 180, threadCtx.ebp, true);
            view.setUint32(lpContext + 184, threadCtx.eip, true);
            view.setUint32(lpContext + 188, 0x08, true);  // SegCs = code selector
            view.setUint32(lpContext + 192, threadCtx.eflags, true);
            view.setUint32(lpContext + 196, threadCtx.esp, true);
            view.setUint32(lpContext + 200, 0x10, true);  // SegSs = data selector
        }
        if (contextFlags & CONTEXT_SEGMENTS) {
            view.setUint32(lpContext + 140, 0x10, true);  // SegGs
            view.setUint32(lpContext + 144, 0x18, true);  // SegFs = TEB selector
            view.setUint32(lpContext + 148, 0x10, true);  // SegEs
            view.setUint32(lpContext + 152, 0x10, true);  // SegDs
        }

        return { value: 1, stackCleanup: 8 }; // TRUE
    },

    // BOOL SetThreadContext(HANDLE hThread, const CONTEXT *lpContext)
    'SetThreadContext': (ctx, mem, args) => {
        const hThread = args[0];
        const lpContext = args[1] >>> 0;

        if (!lpContext || lpContext + 204 > mem.length) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
            return { value: 0, stackCleanup: 8 };
        }

        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const contextFlags = view.getUint32(lpContext, true);

        const partial: Record<string, number> = {};
        const CONTEXT_INTEGER = 0x00010002;
        const CONTEXT_CONTROL = 0x00010001;

        if (contextFlags & CONTEXT_INTEGER) {
            partial.edi = view.getUint32(lpContext + 156, true);
            partial.esi = view.getUint32(lpContext + 160, true);
            partial.ebx = view.getUint32(lpContext + 164, true);
            partial.edx = view.getUint32(lpContext + 168, true);
            partial.ecx = view.getUint32(lpContext + 172, true);
            partial.eax = view.getUint32(lpContext + 176, true);
        }
        if (contextFlags & CONTEXT_CONTROL) {
            partial.ebp = view.getUint32(lpContext + 180, true);
            partial.eip = view.getUint32(lpContext + 184, true);
            partial.eflags = view.getUint32(lpContext + 192, true);
            partial.esp = view.getUint32(lpContext + 196, true);
        }

        const success =
            System.getInstance().scheduler.setThreadContext(hThread, partial, contextFlags) ||
            getVirtualProcessManager().setThreadContext(hThread >>> 0, partial);
        if (!success) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_HANDLE);
        }
        return { value: success ? 1 : 0, stackCleanup: 8 };
    },

    'GetHandleInformation': (ctx, mem, args) => {
        const system = System.getInstance();
        if (system.process) getWsaNativeSocketTable(system.process, args[0] >>> 0);
        const attributes = system.resourceProvider.getHandleAttributes(args[0]);
        if (!attributes) { system.scheduler.setLastError(ERROR_INVALID_HANDLE); return 0; }
        const output = args[1] >>> 0;
        if (!isValidUserAddress(mem, output, 4, 'rw')) {
            let fault = output;
            while (fault < output + 4 && isValidUserAddress(mem, fault, 1, 'rw')) fault++;
            return raiseGuestAccessViolation(ctx, mem, fault, 'w', 8);
        }
        Mem.writeUint32(output, attributes.flags);
        return 1;
    },

    'SetHandleInformation': (ctx, mem, args) => {
        const system = System.getInstance();
        if (system.process) getWsaNativeSocketTable(system.process, args[0] >>> 0);
        if (!system.resourceProvider.setHandleFlags(args[0], args[1], args[2])) {
            system.scheduler.setLastError(ERROR_INVALID_HANDLE); return 0;
        }
        return 1;
    },

    'DuplicateHandle': (ctx, mem, args) => {
        const hSourceProcessHandle = args[0];
        const hSourceHandle = args[1];
        const hTargetProcessHandle = args[2];
        const lpTargetHandle = args[3];
        const _dwDesiredAccess = args[4] >>> 0;
        const _bInheritHandle = args[5] !== 0;
        const dwOptions = args[6] >>> 0;

        const DUPLICATE_CLOSE_SOURCE = 0x00000001;
        const _DUPLICATE_SAME_ACCESS = 0x00000002;

        Logger.verbose(LogCategory.KERNEL32,
            `DuplicateHandle(srcProc=0x${hSourceProcessHandle.toString(16)}, srcHandle=0x${hSourceHandle.toString(16)}, ` +
            `tgtProc=0x${hTargetProcessHandle.toString(16)}, options=0x${dwOptions.toString(16)})`);

        // Pseudo-handle for current process is 0xFFFFFFFF (-1)
        const CURRENT_PROCESS = 0xFFFFFFFF;
        const CURRENT_THREAD = 0xFFFFFFFE;

        const resourceProvider = System.getInstance().resourceProvider;
        const sourceObject = resourceProvider.getKernelObject(hSourceHandle >>> 0);
        // Port objects currently live in this worker's process handle table. A foreign
        // process requires a real IPC transfer rather than another local HANDLE.
        if (sourceObject?.kind === 'iocp' &&
            (!isCurrentProcessHandle(hSourceProcessHandle) || !isCurrentProcessHandle(hTargetProcessHandle))) {
            const invalid = !isKnownProcessHandle(hSourceProcessHandle) || !isKnownProcessHandle(hTargetProcessHandle);
            System.getInstance().scheduler.setLastError(invalid ? ERROR_INVALID_HANDLE : ERROR_CALL_NOT_IMPLEMENTED);
            return { value: 0, stackCleanup: 28 };
        }
        const closeSource = !!(dwOptions & DUPLICATE_CLOSE_SOURCE);
        const invalidOutput = lpTargetHandle !== 0 && (lpTargetHandle < 0 || lpTargetHandle + 4 > mem.length ||
            !isValidUserAddress(mem, lpTargetHandle, 4, 'rw'));
        if (invalidOutput || (!lpTargetHandle && !closeSource)) {
            // Measured Windows closes an unprotected current-process source even when
            // non-NULL output probing fails. Never allocate an unreachable target alias.
            if (closeSource && sourceObject && isCurrentProcessHandle(hSourceProcessHandle))
                fileIo.CloseHandle!(ctx, mem, [hSourceHandle]);
            System.getInstance().scheduler.setLastError(998);
            return { value: 0, stackCleanup: 28 };
        }

        if (sourceObject && isCurrentProcessHandle(hSourceProcessHandle) && isCurrentProcessHandle(hTargetProcessHandle)) {
            const source = resourceProvider.getHandleAttributes(hSourceHandle)!;
            const maximum = sourceObject.kind === 'iocp' ? IO_COMPLETION_ALL_ACCESS : 0x001fffff;
            let access = _dwDesiredAccess;
            if (dwOptions & _DUPLICATE_SAME_ACCESS) access = source.grantedAccess;
            else {
                if (access & 0x12000000) access |= maximum; // GENERIC_ALL / MAXIMUM_ALLOWED
                if (access & 0x80000000) access |= 0x00020001;
                if (access & 0x40000000) access |= 0x00020002;
                if (access & 0x20000000) access |= 0x00120000;
                access &= maximum;
            }
            const attributes = { grantedAccess: access >>> 0, flags: _bInheritHandle ? 1 : 0 };
            let target: number;
            if (closeSource && !(source.flags & 2)) {
                // Atomic same-process replacement: no last-reference gap or hidden NULL alias.
                resourceProvider.replaceKernelHandle(hSourceHandle, attributes);
                target = hSourceHandle >>> 0;
            } else {
                const virtual = getVirtualProcessManager().duplicateHandle(hSourceHandle >>> 0);
                target = virtual ?? System.getInstance().scheduler.syncObjects.duplicate(hSourceHandle)
                    ?? resourceProvider.registerKernelObject(sourceObject);
                if (!target) {
                    if (closeSource) fileIo.CloseHandle!(ctx, mem, [hSourceHandle]);
                    System.getInstance().scheduler.setLastError(ERROR_NO_SYSTEM_RESOURCES);
                    return { value: 0, stackCleanup: 28 };
                }
                resourceProvider.setHandleAttributes(target, attributes);
            }
            if (lpTargetHandle) Mem.writeUint32(lpTargetHandle, target);
            return { value: 1, stackCleanup: 28 };
        }

        let targetHandle = hSourceHandle;
        let duplicatedVirtual = false;

        // Handle pseudo-handles (current process/thread)
        if (hSourceHandle === CURRENT_PROCESS) {
            const currentProcAlias = getVirtualProcessManager().openProcessById(VIRTUAL_CURRENT_PROCESS_ID);
            targetHandle = currentProcAlias !== 0 ? (currentProcAlias >>> 0) : CURRENT_PROCESS;
        } else if (hSourceHandle === CURRENT_THREAD) {
            const sched = System.getInstance().scheduler;
            const currentThread = sched.getCurrentThread();
            if (currentThread) {
                // The pseudo handle names the running thread itself, never whatever object now
                // holds the value of its (possibly closed and reused) creation handle.
                targetHandle = System.getInstance().resourceProvider.registerKernelObject(
                    currentThread.kernelObject ?? { kind: 'thread', threadId: currentThread.id },
                ) >>> 0;
            } else {
                targetHandle = CURRENT_THREAD;
            }
        } else {
            const manager = getVirtualProcessManager();
            const duplicated = manager.duplicateHandle(hSourceHandle >>> 0);
            if (duplicated !== null) {
                targetHandle = duplicated >>> 0;
                duplicatedVirtual = true;
            } else {
                const resourceProvider = System.getInstance().resourceProvider;
                const resource = resourceProvider.getResource(hSourceHandle >>> 0);
                if (resource?.type === 'kernel_object') {
                    // The handles of an event, mutex or semaphore share its state and all wait lists.
                    targetHandle = System.getInstance().scheduler.syncObjects.duplicate(hSourceHandle)
                        ?? resourceProvider.registerKernelObject(resource.resource) >>> 0;
                } else if (resource?.type === 'file_handle' && isCurrentProcessHandle(hSourceProcessHandle) && isCurrentProcessHandle(hTargetProcessHandle)) {
                    // Both handles share the position. The only handle of a file keeps its value when it is moved.
                    targetHandle = closeSource ? hSourceHandle : resourceProvider.registerFileHandle(resource.resource);
                } else {
                    // Fallback for non-virtual handles: preserve legacy behavior.
                    targetHandle = hSourceHandle;
                }
            }
        }

        if (!targetHandle && hSourceHandle) {
            if (dwOptions & DUPLICATE_CLOSE_SOURCE) fileIo.CloseHandle!(ctx, mem, [hSourceHandle]);
            System.getInstance().scheduler.setLastError(ERROR_NO_SYSTEM_RESOURCES);
            return { value: 0, stackCleanup: 28 };
        }

        // A handle this call created carries the caller's bInheritHandle — the usual way a
        // launcher hands its OWN process handle to a child is DuplicateHandle(GetCurrentProcess(),
        // GetCurrentProcess(), ..., bInheritHandle = TRUE) followed by an inheriting CreateProcess.
        if (targetHandle !== hSourceHandle && targetHandle !== CURRENT_PROCESS && targetHandle !== CURRENT_THREAD) {
            System.getInstance().resourceProvider.setHandleFlags(targetHandle >>> 0, 1, _bInheritHandle ? 1 : 0);
        }

        // Write the target handle to the output parameter
        if (lpTargetHandle !== 0 && lpTargetHandle + 4 <= mem.length) {
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            view.setUint32(lpTargetHandle, targetHandle >>> 0, true);
        } else if (lpTargetHandle !== 0) {
            Logger.warn(LogCategory.KERNEL32, `DuplicateHandle: Invalid lpTargetHandle pointer 0x${lpTargetHandle.toString(16)}`);
            System.getInstance().scheduler.setLastError(6); // ERROR_INVALID_HANDLE
            return { value: 0, stackCleanup: 28 }; // FALSE
        }

        // Handle DUPLICATE_CLOSE_SOURCE option
        if (dwOptions & DUPLICATE_CLOSE_SOURCE) {
            Logger.verbose(LogCategory.KERNEL32, `DuplicateHandle: DUPLICATE_CLOSE_SOURCE requested for handle 0x${hSourceHandle.toString(16)}`);
            if (System.getInstance().resourceProvider.getKernelObject(hSourceHandle)?.kind === "event") {
                System.getInstance().scheduler.syncObjects.closeEvent(hSourceHandle);
            } else if (duplicatedVirtual || sourceObject) {
                // A newly registered kernel alias holds the object before the old
                // reference is released, including completion-port transfers.
                System.getInstance().resourceProvider.unregisterKernelObject(hSourceHandle >>> 0);
            }
        }

        Logger.log(
            LogCategory.KERNEL32,
            `DuplicateHandle(src=0x${hSourceHandle.toString(16)}) -> 0x${(targetHandle >>> 0).toString(16)}`
        );
        return { value: 1, stackCleanup: 28 }; // TRUE preserves the caller's LastError.
    },

    'GetProcessVersion': (ctx, mem, args) => {
        const processId = args[0];

        Logger.verbose(LogCategory.KERNEL32, `GetProcessVersion(processId=${processId})`);

        // Return Windows version in the format expected by GetProcessVersion
        // High word = minor version, low word = major version
        // For Windows 95/98/ME: major=4, minor=0-90
        // For Windows NT/2000/XP: return value from GetVersion

        const emulatorConfig = EmulatorConfig.getInstance();

        // Construct version DWORD: low word = major, high word = minor
        const versionDword = (emulatorConfig.osVersion.minor << 16) | emulatorConfig.osVersion.major;

        Logger.verbose(LogCategory.KERNEL32,
            `GetProcessVersion: Returning version ${emulatorConfig.osVersion.major}.${emulatorConfig.osVersion.minor} (0x${versionDword.toString(16)})`);

        return versionDword >>> 0; // Unsigned 32-bit
    },

    'SetProcessAffinityMask': (ctx, mem, args) => {
        const scheduler = System.getInstance().scheduler;
        if (isVirtualChildProcessHandle(args[0])) return 1;
        if (!isCurrentProcessHandle(args[0])) {
            scheduler.setLastError(ERROR_INVALID_HANDLE);
            return 0;
        }
        if (scheduler.setProcessAffinity(args[1] >>> 0)) return 1;
        scheduler.setLastError(ERROR_INVALID_PARAMETER);
        return 0;
    },

    'GetProcessAffinityMask': (ctx, mem, args) => {
        const lpProcessAffinityMask = args[1] >>> 0;
        const lpSystemAffinityMask = args[2] >>> 0;
        if (lpProcessAffinityMask) {
            Mem.writeUint32(lpProcessAffinityMask, isCurrentProcessHandle(args[0])
                ? System.getInstance().scheduler.getProcessAffinity() : guestProcessorMask());
        }
        if (lpSystemAffinityMask) Mem.writeUint32(lpSystemAffinityMask, guestProcessorMask());
        return 1; // TRUE
    },

    'GetLogicalProcessorInformation': (ctx, mem, args) => {
        const bufferPtr = args[0] >>> 0;
        const returnLengthPtr = args[1] >>> 0;
        const relations = processorRelations();
        const required = 24 * relations.length; // SYSTEM_LOGICAL_PROCESSOR_INFORMATION

        if (!returnLengthPtr) {
            System.getInstance().scheduler.setLastError(87); // ERROR_INVALID_PARAMETER
            return 0;
        }

        // ReturnedLength is in/out: on entry it carries the caller's buffer size. Read it BEFORE
        // writing the required size back, or the capacity check compares `required` with itself
        // and a too-small buffer gets 24 bytes written over whatever follows it.
        const length = Mem.readUint32(returnLengthPtr) ?? 0;
        Mem.writeUint32(returnLengthPtr, required);

        if (!bufferPtr || length < required) {
            System.getInstance().scheduler.setLastError(122); // ERROR_INSUFFICIENT_BUFFER
            return 0;
        }

        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        for (let i = 0; i < required; i += 4) {
            view.setUint32(bufferPtr + i, 0, true);
        }
        relations.forEach(({ kind, mask, cache }, i) => {
            const at = bufferPtr + i * 24;
            view.setUint32(at, mask, true);     // ProcessorMask
            view.setUint32(at + 4, kind, true); // Relationship
            if (cache) writeCacheDescriptor(view, at + 8, cache);
        });
        return 1;
    },

    'SetProcessPriorityBoost': (ctx, mem, args) => {
        return 1; // TRUE
    },

    'SetThreadPriorityBoost': (ctx, mem, args) => {
        return 1; // TRUE
    },

    // EXECUTION_STATE SetThreadExecutionState(EXECUTION_STATE esFlags)
    // Notifies the OS that the thread needs display/system resources and should not
    // be subject to power management (sleep / display-off). There is no real host
    // sleep policy to control from inside the emulator, so we track the state and
    // return the previous value — exactly what Windows does on success.
    // ES_CONTINUOUS (0x80000000) persists a request; without it the call is a one-shot
    // hint whose value we do NOT persist (matching Windows behaviour).
    // Returns NULL only for unrecognised flag bits (to be safe with paranoid callers).
    'SetThreadExecutionState': (ctx, mem, args) => {
        const ES_SYSTEM_REQUIRED   = 0x00000001;
        const ES_DISPLAY_REQUIRED  = 0x00000002;
        const ES_USER_PRESENT      = 0x00000004; // legacy/obsolete, still accepted
        const ES_AWAYMODE_REQUIRED = 0x00000040;
        const ES_CONTINUOUS        = 0x80000000;
        const ES_KNOWN_MASK        =
            ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED | ES_USER_PRESENT |
            ES_AWAYMODE_REQUIRED | ES_CONTINUOUS;

        const esFlags   = args[0] >>> 0;
        const previous  = threadExecutionState >>> 0;

        const unknownBits = esFlags & ~ES_KNOWN_MASK;
        if (unknownBits !== 0) {
            Logger.warn(
                LogCategory.KERNEL32,
                `SetThreadExecutionState(flags=0x${esFlags.toString(16)}) -> NULL (unknown bits 0x${unknownBits.toString(16)})`
            );
            System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
            return { value: 0, stackCleanup: 4 }; // NULL
        }

        // ES_CONTINUOUS makes the new state persistent; without it this is a one-shot hint.
        if (esFlags & ES_CONTINUOUS) {
            threadExecutionState = esFlags;
        }
        // Non-continuous: don't persist; return previous as Windows does.

        Logger.verbose(
            LogCategory.KERNEL32,
            `SetThreadExecutionState(flags=0x${esFlags.toString(16)}) -> previous=0x${previous.toString(16)}`
        );
        System.getInstance().scheduler.setLastError(0);
        return { value: previous, stackCleanup: 4 };
    },

    // BOOL GetSystemPowerStatus(LPSYSTEM_POWER_STATUS): on mains, no battery.
    'GetSystemPowerStatus': (_ctx, _mem, args) => {
        // ACLineStatus = online, BatteryFlag = no system battery, BatteryLifePercent = unknown,
        // SystemStatusFlag, then BatteryLifeTime and BatteryFullLifeTime = unknown.
        const status = Uint8Array.of(1, 128, 255, 0, 255, 255, 255, 255, 255, 255, 255, 255);
        const ok = Mem.writeBytes(args[0]! >>> 0, status);
        System.getInstance().scheduler.setLastError(ok ? 0 : ERROR_INVALID_PARAMETER);
        return { value: ok ? 1 : 0, stackCleanup: 4 };
    },

    ...versionVerifyExports,

    // BOOL FlushInstructionCache(HANDLE hProcess, LPCVOID lpBaseAddress, SIZE_T dwSize)
    // A no-op on real x86 (the pipeline is coherent), but here it is the guest telling us
    // exactly which bytes it just rewrote — and v86's block cache is not coherent with a
    // write it did not see (a JS-side patch, or a store through an alias). Honour it.
    // dwSize 0 / NULL base means "the whole process" per the SDK.
    'FlushInstructionCache': (ctx, mem, args) => {
        const lpBaseAddress = args[1] >>> 0;
        const dwSize = args[2] >>> 0;
        if (lpBaseAddress && dwSize) invalidateGuestCode(lpBaseAddress, dwSize);
        else invalidateAllGuestCode();
        return 1; // TRUE
    },

    'GetSystemDirectoryA': (ctx, mem, args) => {
        const lpBuffer = args[0];
        const uSize = args[1];

        const sysDir = systemDirectory();

        if (!lpBuffer || uSize === 0) {
            // Return required buffer size (including null terminator)
            return sysDir.length + 1;
        }

        if (uSize < sysDir.length + 1) {
            // Buffer too small — return required size
            return sysDir.length + 1;
        }

        const sysDirBytes = encodeAnsi(sysDir);
        mem.set(sysDirBytes, lpBuffer);
        mem[lpBuffer + sysDirBytes.length] = 0;

        return sysDirBytes.length;
    },

    'GetSystemDirectoryW': (ctx, mem, args) => {
        const lpBuffer = args[0];
        const uSize = args[1];

        const sysDir = systemDirectory();

        if (!lpBuffer || uSize === 0) {
            return sysDir.length + 1;
        }

        if (uSize < sysDir.length + 1) {
            return sysDir.length + 1;
        }

        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        for (let i = 0; i < sysDir.length; i++) {
            view.setUint16(lpBuffer + i * 2, sysDir.charCodeAt(i), true);
        }
        view.setUint16(lpBuffer + sysDir.length * 2, 0, true);

        return sysDir.length;
    },

    'GetWindowsDirectoryA': (ctx, mem, args) => {
        const lpBuffer = args[0];
        const uSize = args[1];

        const winDir = 'C:\\WINDOWS';

        if (!lpBuffer || uSize === 0) {
            return winDir.length + 1;
        }

        if (uSize < winDir.length + 1) {
            return winDir.length + 1;
        }

        const winDirBytes = encodeAnsi(winDir);
        mem.set(winDirBytes, lpBuffer);
        mem[lpBuffer + winDirBytes.length] = 0;

        return winDirBytes.length;
    },

    'GetWindowsDirectoryW': (ctx, mem, args) => {
        const lpBuffer = args[0];
        const uSize = args[1];

        const winDir = 'C:\\WINDOWS';

        if (!lpBuffer || uSize === 0) {
            return winDir.length + 1;
        }

        if (uSize < winDir.length + 1) {
            return winDir.length + 1;
        }

        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        for (let i = 0; i < winDir.length; i++) {
            view.setUint16(lpBuffer + i * 2, winDir.charCodeAt(i), true);
        }
        view.setUint16(lpBuffer + winDir.length * 2, 0, true);

        return winDir.length;
    },

    'GetSystemWindowsDirectoryA': (ctx, mem, args) => exports['GetWindowsDirectoryA'](ctx, mem, args),
    'GetSystemWindowsDirectoryW': (ctx, mem, args) => exports['GetWindowsDirectoryW'](ctx, mem, args),

    // A 32-bit Windows has no SysWOW64: https://learn.microsoft.com/en-us/windows/win32/api/wow64apiset/nf-wow64apiset-getsystemwow64directorya
    'GetSystemWow64DirectoryA': () => noWow64Directory(),
    'GetSystemWow64DirectoryW': () => noWow64Directory(),

    // BOOL IsWow64Process(HANDLE hProcess, PBOOL Wow64Process)
    // A 32-bit process on a 32-bit Windows: never under WOW64. Callers branch on this to
    // pick which registry view / Program Files path to use, so answering FALSE (rather
    // than failing) is what keeps them on the 32-bit view we actually provide.
    'IsWow64Process': (ctx, mem, args) => {
        const wow64Ptr = args[1] >>> 0;
        if (!wow64Ptr) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
            return 0; // FALSE
        }
        if (!Mem.writeUint32(wow64Ptr, 0)) return 0;
        return 1; // TRUE — the call succeeded; *Wow64Process is the answer
    },

    'GetComputerNameA': (ctx, mem, args) => {
        const lpBuffer = args[0];
        const lpnSize = args[1];

        const name = GUEST_COMPUTER_NAME;

        if (!lpBuffer || !lpnSize) {
            return 0; // FALSE
        }

        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const bufSize = view.getUint32(lpnSize, true);

        if (bufSize < name.length + 1) {
            // Set required size and fail
            view.setUint32(lpnSize, name.length + 1, true);
            System.getInstance().scheduler.setLastError(111); // ERROR_BUFFER_OVERFLOW
            return 0; // FALSE
        }

        const nameBytes = encodeAnsi(name);
        mem.set(nameBytes, lpBuffer);
        mem[lpBuffer + nameBytes.length] = 0;
        view.setUint32(lpnSize, nameBytes.length, true);

        return 1; // TRUE
    },

    'GetComputerNameW': (ctx, mem, args) => {
        const lpBuffer = args[0];
        const lpnSize = args[1];

        const name = GUEST_COMPUTER_NAME;

        if (!lpBuffer || !lpnSize) {
            return 0; // FALSE
        }

        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const bufSize = view.getUint32(lpnSize, true);

        if (bufSize < name.length + 1) {
            view.setUint32(lpnSize, name.length + 1, true);
            System.getInstance().scheduler.setLastError(111); // ERROR_BUFFER_OVERFLOW
            return 0; // FALSE
        }

        for (let i = 0; i < name.length; i++) {
            view.setUint16(lpBuffer + i * 2, name.charCodeAt(i), true);
        }
        view.setUint16(lpBuffer + name.length * 2, 0, true);
        view.setUint32(lpnSize, name.length, true);

        return 1; // TRUE
    },

    // ==================== Toolhelp32 Snapshot API ====================

    'CreateToolhelp32Snapshot': (ctx, mem, args) => {
        const dwFlags = args[0] >>> 0;
        const th32ProcessID = args[1] >>> 0;

        const system = System.getInstance();
        const TH32CS_SNAPPROCESS = 0x2;
        const TH32CS_SNAPTHREAD = 0x4;
        const TH32CS_SNAPMODULE = 0x8;

        const processes = dwFlags & TH32CS_SNAPPROCESS ? listProcesses() : [];
        const threads = dwFlags & TH32CS_SNAPTHREAD ? listThreads() : [];

        // Build module list
        const modules: ToolhelpSnapshot['modules'] = [];
        if (dwFlags & TH32CS_SNAPMODULE) {
            const modRegistry = system.process?.moduleRegistry;
            if (modRegistry) {
                for (const m of modRegistry.getAllModules()) {
                    if (m.isRealDll || m.name.toLowerCase() === system.executableName.replace(/\.\w+$/, '').toLowerCase()) {
                        const fileName = m.path ? m.path.split('\\').pop() ?? m.name : m.name;
                        modules.push({
                            name: fileName,
                            path: m.path || `C:\\${fileName}`,
                            baseAddr: m.baseAddress,
                            size: m.size,
                        });
                    }
                }
            }
            // Always ensure the exe itself appears
            if (modules.length === 0 || !modules.some(m => m.name.toLowerCase() === system.executableName.toLowerCase())) {
                modules.unshift({
                    name: system.executableName,
                    path: system.executablePath || `C:\\${system.executableName}`,
                    baseAddr: 0x00400000,
                    size: 0x00100000,
                });
            }
        }

        const snap: ToolhelpSnapshot = {
            flags: dwFlags, pid: th32ProcessID,
            processes, threads, modules,
            procIdx: 0, threadIdx: 0, moduleIdx: 0,
        };

        const resourceProvider = SystemResourceProvider.getInstance();
        const object = { kind: 'toolhelp_snapshot' as const };
        const handle = resourceProvider.registerKernelObject(object);
        if (!handle) {
            System.getInstance().scheduler.setLastError(ERROR_NO_SYSTEM_RESOURCES);
            return 0xFFFFFFFF;
        }
        toolhelpSnapshots.set(object, snap);

        Logger.log(LogCategory.KERNEL32,
            `CreateToolhelp32Snapshot(flags=0x${dwFlags.toString(16)}, pid=${th32ProcessID}) -> 0x${handle.toString(16)} ` +
            `(${processes.length} procs, ${threads.length} threads, ${modules.length} modules)`);
        return handle;
    },

    'Process32First': (ctx, mem, args) => {
        return process32Impl(mem, args[0] >>> 0, args[1] >>> 0, true, false);
    },

    'Process32Next': (ctx, mem, args) => {
        return process32Impl(mem, args[0] >>> 0, args[1] >>> 0, false, false);
    },

    'Process32FirstW': (ctx, mem, args) => {
        return process32Impl(mem, args[0] >>> 0, args[1] >>> 0, true, true);
    },

    'Process32NextW': (ctx, mem, args) => {
        return process32Impl(mem, args[0] >>> 0, args[1] >>> 0, false, true);
    },

    'Thread32First': (ctx, mem, args) => {
        return thread32Impl(mem, args[0] >>> 0, args[1] >>> 0, true);
    },

    'Thread32Next': (ctx, mem, args) => {
        return thread32Impl(mem, args[0] >>> 0, args[1] >>> 0, false);
    },

    'Module32First': (ctx, mem, args) => {
        return module32AImpl(mem, args[0] >>> 0, args[1] >>> 0, true);
    },

    'Module32Next': (ctx, mem, args) => {
        return module32AImpl(mem, args[0] >>> 0, args[1] >>> 0, false);
    },

    'Module32FirstW': (ctx, mem, args) => {
        return module32WImpl(mem, args[0] >>> 0, args[1] >>> 0, true);
    },

    'Module32NextW': (ctx, mem, args) => {
        return module32WImpl(mem, args[0] >>> 0, args[1] >>> 0, false);
    },

    // Heap enumeration stubs — return FALSE (ERROR_NO_MORE_FILES).
    // Real Windows enumerates process heaps; we fake "no heaps" which satisfies
    // most callers that just iterate until FALSE.
    'Heap32ListFirst': (ctx, mem, args) => {
        System.getInstance().scheduler.setLastError(18); // ERROR_NO_MORE_FILES
        return 0;
    },
    'Heap32ListNext': (ctx, mem, args) => {
        System.getInstance().scheduler.setLastError(18);
        return 0;
    },
    'Heap32First': (ctx, mem, args) => {
        System.getInstance().scheduler.setLastError(18);
        return 0;
    },
    'Heap32Next': (ctx, mem, args) => {
        System.getInstance().scheduler.setLastError(18);
        return 0;
    },

    // ==================== Process/Thread Handle API ====================

    'OpenProcess': (ctx, mem, args) => {
        const dwDesiredAccess = args[0];
        const bInheritHandle = args[1];
        const dwProcessId = args[2];
        const manager = getVirtualProcessManager();
        Logger.verbose(LogCategory.KERNEL32,
            `OpenProcess(access=0x${dwDesiredAccess.toString(16)}, inherit=${bInheritHandle}, pid=${dwProcessId})`);
        const handle = manager.openProcessById(dwProcessId >>> 0);
        if (handle !== 0) {
            if (bInheritHandle) System.getInstance().resourceProvider.setHandleFlags(handle >>> 0, 1, 1);
            Logger.log(
                LogCategory.KERNEL32,
                `OpenProcess(pid=${dwProcessId}) -> 0x${(handle >>> 0).toString(16)}`
            );
            return handle >>> 0;
        }
        System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
        return 0; // NULL
    },

    'OpenThread': (ctx, mem, args) => {
        const dwDesiredAccess = args[0];
        const bInheritHandle = args[1];
        const dwThreadId = args[2];
        const manager = getVirtualProcessManager();
        Logger.verbose(LogCategory.KERNEL32,
            `OpenThread(access=0x${dwDesiredAccess.toString(16)}, inherit=${bInheritHandle}, tid=${dwThreadId})`);
        const handle = manager.openThreadById(dwThreadId >>> 0);
        if (handle !== 0) {
            if (bInheritHandle) System.getInstance().resourceProvider.setHandleFlags(handle >>> 0, 1, 1);
            Logger.log(
                LogCategory.KERNEL32,
                `OpenThread(tid=${dwThreadId}) -> 0x${(handle >>> 0).toString(16)}`
            );
            return handle >>> 0;
        }
        System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
        return 0; // NULL
    },

    'GetProcessId': (ctx, mem, args) => {
        const hProcess = args[0] >>> 0;
        if (hProcess === CURRENT_PROCESS_PSEUDO_HANDLE) {
            return VIRTUAL_CURRENT_PROCESS_ID;
        }
        const pid = getVirtualProcessManager().getProcessIdByHandle(hProcess);
        if (pid !== null) {
            return pid >>> 0;
        }
        System.getInstance().scheduler.setLastError(ERROR_INVALID_HANDLE);
        return 0;
    },

    'ReadProcessMemory': (ctx, mem, args) => {
        const hProcess = args[0] >>> 0;
        const lpBaseAddress = args[1] >>> 0;
        const lpBuffer = args[2] >>> 0;
        const nSize = args[3] >>> 0;
        const lpNumberOfBytesRead = args[4] >>> 0;
        // Summary, not a line per call. A crash handler's stack scanner calls this millions
        // of times, and one line each does not merely fill the log — it evicts the boot the
        // reader came to look at, so the failure that CAUSED the crash is the part missing.
        rpmCalls++;
        const nowMs = performance.now();
        if (nowMs - lastRpmLog >= 1000) {
            Logger.verbose(
                LogCategory.KERNEL32,
                `ReadProcessMemory: calls=${rpmCalls} last(hProcess=0x${hProcess.toString(16)}, ` +
                `base=0x${lpBaseAddress.toString(16)}, size=${nSize})`
            );
            lastRpmLog = nowMs;
            rpmCalls = 0;
        }

        if (!isKnownProcessHandle(hProcess)) {
            Logger.warn(
                LogCategory.KERNEL32,
                `ReadProcessMemory invalid handle hProcess=0x${hProcess.toString(16)}`
            );
            System.getInstance().scheduler.setLastError(ERROR_INVALID_HANDLE);
            return 0;
        }

        if (nSize === 0) {
            if (lpNumberOfBytesRead) {
                Mem.writeUint32(lpNumberOfBytesRead, 0);
            }
            return 1;
        }

        if (!lpBaseAddress || !lpBuffer) {
            Logger.warn(
                LogCategory.KERNEL32,
                `ReadProcessMemory invalid params base=0x${lpBaseAddress.toString(16)} buffer=0x${lpBuffer.toString(16)} size=${nSize}`
            );
            System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }

        const pid = getVirtualProcessPid(hProcess);
        const isVirtualChild = isVirtualChildProcessHandle(hProcess) && pid !== null;
        const source = isVirtualChild
            ? readVirtualProcessMemory(pid, lpBaseAddress, nSize)
            : Mem.readBytes(lpBaseAddress, nSize);
        if (isVirtualChild) {
            Logger.verbose(
                LogCategory.KERNEL32,
                `ReadProcessMemory virtual child pid=${pid} base=0x${lpBaseAddress.toString(16)} size=${nSize}`
            );
        }
        if (!source) {
            Logger.warn(
                LogCategory.KERNEL32,
                `ReadProcessMemory partial copy (unreadable source) base=0x${lpBaseAddress.toString(16)} size=${nSize}`
            );
            if (lpNumberOfBytesRead) {
                Mem.writeUint32(lpNumberOfBytesRead, 0);
            }
            System.getInstance().scheduler.setLastError(ERROR_PARTIAL_COPY);
            return 0;
        }

        const snapshot = new Uint8Array(source);
        const copied = Mem.writeBytes(lpBuffer, snapshot);
        if (copied !== nSize) {
            // A probing caller (a crash handler scanning the stack for return addresses)
            // expects most of these to fail — that refusal is how its walk terminates. One
            // warning per attempt drowns the boot that led to the crash, so this is the same
            // once-a-second summary the call itself gets.
            rpmPartial++;
            const partialNow = performance.now();
            if (partialNow - lastRpmPartialLog >= 1000) {
                Logger.warn(
                    LogCategory.KERNEL32,
                    `ReadProcessMemory: ${rpmPartial} partial copy/copies, last copied=${copied} ` +
                    `expected=${nSize} dst=0x${lpBuffer.toString(16)}`
                );
                lastRpmPartialLog = partialNow;
                rpmPartial = 0;
            }
            if (lpNumberOfBytesRead) {
                Mem.writeUint32(lpNumberOfBytesRead, copied >>> 0);
            }
            System.getInstance().scheduler.setLastError(ERROR_PARTIAL_COPY);
            return 0;
        }

        if (lpNumberOfBytesRead) {
            Mem.writeUint32(lpNumberOfBytesRead, copied >>> 0);
        }

        System.getInstance().scheduler.setLastError(0);
        return 1;
    },

    // DWORD_PTR SetThreadAffinityMask(HANDLE hThread, DWORD_PTR dwThreadAffinityMask)
    // Returns the previous mask, 0 on failure.
    'SetThreadAffinityMask': (ctx, mem, args) => {
        const scheduler = System.getInstance().scheduler, thread = scheduler.getThreadIdByHandle(args[0] >>> 0);
        if (thread === null) {
            // A virtual child's threads never run.
            if (getVirtualProcessManager().getThreadIdByHandle(args[0] >>> 0) !== null) return guestProcessorMask();
            scheduler.setLastError(ERROR_INVALID_HANDLE);
            return 0;
        }
        const previous = scheduler.setThreadAffinity(thread, args[1] >>> 0);
        if (!previous) scheduler.setLastError(ERROR_INVALID_PARAMETER);
        return previous;
    },

    // BOOL SetProcessDEPPolicy(DWORD dwFlags)
    // DEP is irrelevant in emulation — always succeed
    'SetProcessDEPPolicy': () => 1,

    // BOOL SetAppCompatData(DWORD dwType, DWORD_PTR dwData)
    // Undocumented appcompat hook. Legacy games probe it via GetProcAddress;
    // accepting the call keeps the shim path non-fatal without changing state.
    'SetAppCompatData': (ctx, mem, args) => {
        Logger.verbose(
            LogCategory.KERNEL32,
            `SetAppCompatData(type=0x${(args[0] >>> 0).toString(16)}, data=0x${(args[1] >>> 0).toString(16)}) -> TRUE`
        );
        System.getInstance().scheduler.setLastError(0);
        return 1;
    },

    // BOOL SwitchToThread()
    // Yields to another ready thread; returns TRUE if one was scheduled, FALSE otherwise
    'SwitchToThread': () => {
        const sched = System.getInstance().scheduler;
        const currentTid = sched.getCurrentThreadId();
        if (sched.hasOtherRunnableThreads(currentTid)) {
            sched.requestSwitchAny();
            return 1; // TRUE — another thread was available
        }
        return 0; // FALSE — no other runnable threads
    },

    // BOOL K32GetProcessMemoryInfo(HANDLE Process, PPROCESS_MEMORY_COUNTERS ppsmemCounters, DWORD cb)
    // Fills PROCESS_MEMORY_COUNTERS (40 bytes on x86)
    'K32GetProcessMemoryInfo': (ctx, mem, args) => {
        const ppsmemCounters = args[1] >>> 0;
        const cb = args[2] >>> 0;

        if (!ppsmemCounters || cb < 40) {
            System.getInstance().scheduler.setLastError(87); // ERROR_INVALID_PARAMETER
            return 0;
        }

        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        view.setUint32(ppsmemCounters + 0, 40, true);       // cb
        view.setUint32(ppsmemCounters + 4, 0, true);        // PageFaultCount
        view.setUint32(ppsmemCounters + 8, 16 * 1024 * 1024, true);  // PeakWorkingSetSize (16 MB)
        view.setUint32(ppsmemCounters + 12, 16 * 1024 * 1024, true); // WorkingSetSize
        view.setUint32(ppsmemCounters + 16, 16 * 1024 * 1024, true); // QuotaPeakPagedPoolUsage
        view.setUint32(ppsmemCounters + 20, 8 * 1024 * 1024, true);  // QuotaPagedPoolUsage
        view.setUint32(ppsmemCounters + 24, 4 * 1024 * 1024, true);  // QuotaPeakNonPagedPoolUsage
        view.setUint32(ppsmemCounters + 28, 2 * 1024 * 1024, true);  // QuotaNonPagedPoolUsage
        view.setUint32(ppsmemCounters + 32, 32 * 1024 * 1024, true); // PagefileUsage
        view.setUint32(ppsmemCounters + 36, 32 * 1024 * 1024, true); // PeakPagefileUsage
        return 1; // TRUE
    },

    // CreateRemoteThread — stub, we only have one process
    // HANDLE CreateRemoteThread(HANDLE hProcess, LPSECURITY_ATTRIBUTES, SIZE_T dwStackSize,
    //   LPTHREAD_START_ROUTINE lpStartAddress, LPVOID lpParameter, DWORD dwCreationFlags, LPDWORD lpThreadId)
    'CreateRemoteThread': (ctx, mem, args) => {
        // hProcess (args[0]) is ignored — treat as CreateThread
        const lpThreadAttributes = args[1];
        const dwStackSize = args[2];
        const lpStartAddress = args[3];
        const lpParameter = args[4];
        const dwCreationFlags = args[5];
        const lpThreadId = args[6];

        Logger.log(LogCategory.KERNEL32,
            `CreateRemoteThread(start=0x${lpStartAddress.toString(16)}, param=0x${lpParameter.toString(16)}) -> forwarding to CreateThread`);

        const sched = System.getInstance().scheduler;
        const handle = sched.createThread(
            lpStartAddress,
            lpParameter,
            dwStackSize,
            dwCreationFlags,
            lpThreadId,
            mem, true
        );

        if (handle === 0) {
            sched.setLastError(8); // ERROR_NOT_ENOUGH_MEMORY
        }

        return handle;
    },

    // BOOL GetProcessTimes(HANDLE hProcess, LPFILETIME lpCreationTime, LPFILETIME lpExitTime,
    //   LPFILETIME lpKernelTime, LPFILETIME lpUserTime)
    'GetProcessTimes': (ctx, mem, args) => {
        const lpCreationTime = args[1];
        const lpExitTime = args[2];
        const lpKernelTime = args[3];
        const lpUserTime = args[4];
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);

        // Creation time: process start (use a fixed recent time)
        const now = BigInt(Date.now());
        const creationTicks = (now + 11644473600000n) * 10000n;
        if (lpCreationTime) view.setBigUint64(lpCreationTime, creationTicks, true);
        // Exit time: 0 (process still running)
        if (lpExitTime) view.setBigUint64(lpExitTime, 0n, true);

        // kernel/user CPU time MUST ADVANCE between calls. Games (and the
        // CRT clock(), which is backed by GetProcessTimes) measure elapsed time via
        // GetProcessTimes deltas to drive splash-screen / intro timers and frame
        // pacing. Returning a constant made every delta 0, so a
        // `while(clock()-start < duration)` loop never exits when virtual time stalls —
        // monotonic FILETIME deltas are required for clock()-based guest waits.
        // Base on the monotonic wall clock (100ns FILETIME units), ~83% user / 17% kernel.
        const cpuTicks = BigInt(Math.max(0, Math.floor(performance.now()))) * 10000n;
        if (lpKernelTime) view.setBigUint64(lpKernelTime, cpuTicks / 6n, true);
        if (lpUserTime) view.setBigUint64(lpUserTime, (cpuTicks * 5n) / 6n, true);

        return 1; // TRUE
    },

    // BOOL Beep(DWORD dwFreq, DWORD dwDuration)
    // No speaker in emulator — silently succeed
    'Beep': (ctx, mem, args) => {
        Logger.verbose(LogCategory.KERNEL32, `Beep(freq=${args[0]}, duration=${args[1]}) -> stub`);
        return 1; // TRUE
    },

    // BOOL WriteProcessMemory(HANDLE hProcess, LPVOID lpBaseAddress, LPCVOID lpBuffer,
    //   SIZE_T nSize, SIZE_T* lpNumberOfBytesWritten)
    'WriteProcessMemory': (ctx, mem, args) => {
        const hProcess = args[0] >>> 0;
        const lpBaseAddress = args[1] >>> 0;
        const lpBuffer = args[2] >>> 0;
        const nSize = args[3] >>> 0;
        const lpNumberOfBytesWritten = args[4] >>> 0;

        Logger.verbose(
            LogCategory.KERNEL32,
            `WriteProcessMemory(hProcess=0x${hProcess.toString(16)}, dst=0x${lpBaseAddress.toString(16)}, src=0x${lpBuffer.toString(16)}, size=${nSize})`
        );

        if (!isKnownProcessHandle(hProcess)) {
            Logger.warn(
                LogCategory.KERNEL32,
                `WriteProcessMemory invalid handle hProcess=0x${hProcess.toString(16)}`
            );
            System.getInstance().scheduler.setLastError(ERROR_INVALID_HANDLE);
            return 0;
        }

        if (nSize === 0) {
            if (lpNumberOfBytesWritten) {
                Mem.writeUint32(lpNumberOfBytesWritten, 0);
            }
            return 1;
        }

        if (!lpBaseAddress || !lpBuffer) {
            Logger.warn(
                LogCategory.KERNEL32,
                `WriteProcessMemory invalid params dst=0x${lpBaseAddress.toString(16)} src=0x${lpBuffer.toString(16)} size=${nSize}`
            );
            System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }

        const pid = getVirtualProcessPid(hProcess);
        const source = Mem.readBytes(lpBuffer, nSize);
        if (!source) {
            Logger.warn(
                LogCategory.KERNEL32,
                `WriteProcessMemory partial copy (unreadable source) src=0x${lpBuffer.toString(16)} size=${nSize}`
            );
            if (lpNumberOfBytesWritten) {
                Mem.writeUint32(lpNumberOfBytesWritten, 0);
            }
            System.getInstance().scheduler.setLastError(ERROR_PARTIAL_COPY);
            return 0;
        }

        const isVirtualChild = isVirtualChildProcessHandle(hProcess) && pid !== null;
        let copied: number;
        if (isVirtualChild) {
            copied = writeVirtualProcessMemory(pid, lpBaseAddress, source);
        } else {
            // Self-write: the canonical use of WriteProcessMemory is patching live code
            // (import hooks, entry-point detours, allocator interposition). This is a JS
            // write, which v86 cannot observe, so the range must be invalidated in the same
            // turn or the CPU keeps running the blocks it compiled from the pre-patch bytes
            // (§3.1 guest-code coherence).
            copied = Mem.writeBytes(lpBaseAddress, new Uint8Array(source));
            if (copied > 0) invalidateGuestCode(lpBaseAddress, copied);
            // Low volume and always interesting: a self-patch names the detour being installed.
            Logger.log(
                LogCategory.KERNEL32,
                `WriteProcessMemory self-patch dst=0x${lpBaseAddress.toString(16)} size=${copied} ` +
                `bytes=${Array.from(new Uint8Array(source).subarray(0, 8)).map(b => b.toString(16).padStart(2, '0')).join(' ')}`
            );
        }
        if (isVirtualChild) {
            Logger.verbose(
                LogCategory.KERNEL32,
                `WriteProcessMemory virtual child pid=${pid} dst=0x${lpBaseAddress.toString(16)} size=${nSize}`
            );
        }
        if (copied !== nSize) {
            Logger.warn(
                LogCategory.KERNEL32,
                `WriteProcessMemory partial copy copied=${copied} expected=${nSize} dst=0x${lpBaseAddress.toString(16)}`
            );
            if (lpNumberOfBytesWritten) {
                Mem.writeUint32(lpNumberOfBytesWritten, copied >>> 0);
            }
            System.getInstance().scheduler.setLastError(ERROR_PARTIAL_COPY);
            return 0;
        }

        if (lpNumberOfBytesWritten) {
            Mem.writeUint32(lpNumberOfBytesWritten, copied >>> 0);
        }

        System.getInstance().scheduler.setLastError(0);
        return 1;
    },
};

/**
 * Register FastPath dispatch for SuspendThread/ResumeThread. Some engines (Tin3 /
 * Discworld Noir) use SuspendThread/ResumeThread of a worker thread as a spin-sync
 * primitive (~1.4M calls/s). Profiling shows ALL the cost is the generic slow-dispatch
 * swarm (_handlePortWriteSlow + validateReturnAddr + recordShadowStackGuard +
 * recordWinApiCall + profiler), NOT the suspend/resume logic (a cheap scheduler state
 * flip). This routes the common case (suspend/resume another live scheduler thread)
 * through the lightweight FastPath, bypassing that swarm; self-suspend / manager-owned /
 * terminated handles return null → the slow path handles the context switch + errors.
 * Faithful: the suspend count still flips and the scheduler still skips a suspended
 * thread — only the dispatch overhead is removed.
 */
export function registerFastPathProcessFunctions(dispatcher: HleDispatcher): void {
    if (!dispatcher || typeof dispatcher.registerFastPath !== 'function') return;

    // HANDLE GetCurrentThread(void) — stdcall, RET 0. The constant pseudo-handle.
    dispatcher.registerFastPath('kernel32', 'GetCurrentThread', (): number | null =>
        System.getInstance().scheduler?.getCurrentThreadHandle() ?? null);

    // BOOL TlsSetValue(DWORD dwTlsIndex, LPVOID lpTlsValue) — stdcall, RET 8. A refused
    // index defers to the slow path, which owns the failure result.
    dispatcher.registerFastPath('kernel32', 'TlsSetValue', (esp: number, view: DataView, mem8: Uint8Array): number | null => {
        if (esp + 12 > mem8.length) return null;
        const sched = System.getInstance().scheduler;
        if (!sched) return null;
        return sched.tlsSetValue(view.getUint32(esp + 4, true), view.getUint32(esp + 8, true)) ? 1 : null;
    });

    // DWORD SuspendThread(HANDLE hThread) — stdcall, RET 4. Returns prev suspend count.
    dispatcher.registerFastPath('kernel32', 'SuspendThread', (esp: number, _view: DataView, mem8: Uint8Array): number | null => {
        if (esp + 8 > mem8.length) return null;
        const sched = System.getInstance().scheduler;
        if (!sched) return null;
        const hThread = new DataView(mem8.buffer, mem8.byteOffset, mem8.byteLength).getUint32(esp + 4, true) >>> 0;
        const prev = sched.suspendThreadFast(hThread);
        return prev === null ? null : (prev >>> 0);
        // NOT trivial: SuspendThread(self) needs the thunk boundary to fire immediately so
        // performSwitch switches away from the now-SUSPENDED current thread (see suspendThreadFast).
    });

    // DWORD ResumeThread(HANDLE hThread) — stdcall, RET 4. Returns prev suspend count.
    dispatcher.registerFastPath('kernel32', 'ResumeThread', (esp: number, _view: DataView, mem8: Uint8Array): number | null => {
        if (esp + 8 > mem8.length) return null;
        const sched = System.getInstance().scheduler;
        if (!sched) return null;
        const hThread = new DataView(mem8.buffer, mem8.byteOffset, mem8.byteLength).getUint32(esp + 4, true) >>> 0;
        const prev = sched.resumeThreadFast(hThread);
        return prev === null ? null : (prev >>> 0);
    }, { trivial: true });
}
