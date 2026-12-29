/**
 * Kernel32 Synchronization functions
 *
 * Atomic implementation for critical sections and debugging
 */

import { ERROR_INVALID_HANDLE, ERROR_NO_SYSTEM_RESOURCES } from '../../core/thunking/thunk-errors';
import { type HleDispatcher, ThunkImplementation, ThunkResult, X86Context } from '../../core/thunking/thunk-dispatcher';
import type { DeferredWrite, FastPathImplementation } from '../../core/thunking/thunk-dispatcher';
import { Logger, LogCategory } from '../../core/logger';
import { recordSyncEvent } from '../../core/scheduler/sync-objects';
import { System } from '../../core/system';
import { lockGuestStubs, unlockGuestStubs } from '../../core/guest-stub-lock';
import { IO_COMPLETION_MODIFY_STATE } from '../../core/resources/system-resource-provider';
import { WAIT_FAILED, WAIT_TIMEOUT, WAIT_BLOCKED_NO_SWITCH, WAIT_IO_COMPLETION, TimerKind } from '../../core/scheduler/types';
import { Mem } from '../../core/memory/mem-accessor';
import { dispatchThreadApcs } from '../../core/scheduler/apc-dispatch';
import { TimeService } from '../../runtime/time';
import { setTimerHandler, TIMER_PHASE_DUE, TIMER_PHASE_EVERY } from '../../core/scheduler/timer-wheel';
import {
    ensureSrwWaitEvent,
    releaseSrwLock,
    tryAcquireSrwLock,
} from './srw-lock';
import { exports32, guest32, memory32 } from '../../winapi/guest32';
import { CRITICAL_SECTION, CRITICAL_SECTION_EXPORTS, releaseCriticalSection } from '../../winapi/kernel32/critical-section';
import { resetEvent, setEvent, SYNC_EXPORTS } from '../../winapi/kernel32/sync';
import { getWsaNativeSocketTable } from '../wsa-stub-shared';
import type { WsaSocketTable } from '../wsa-network';

/** Milliseconds from the FILETIME epoch (1601-01-01) to the Unix epoch. */
const FILETIME_UNIX_EPOCH_MS = 11644473600000;

interface IoCompletionAssociation { portHandle: number; key: number; port: object; }
// @refuse(I/O completion ports are not part of a v1 savestate)
const ioCompletionAssociations = new Map<number, IoCompletionAssociation>();
interface SocketCompletionScope {
    generation: number;
    bindings: Map<number, IoCompletionAssociation>;
    unsubscribe(): void;
}
// @refuse(I/O completion ports are not part of a v1 savestate)
const socketCompletionScopes = new Map<WsaSocketTable, SocketCompletionScope>();

function releaseEmptySocketScope(table: WsaSocketTable, scope: SocketCompletionScope): void {
    if (scope.bindings.size || socketCompletionScopes.get(table) !== scope) return;
    scope.unsubscribe(); socketCompletionScopes.delete(table);
}
function socketCompletionScope(table: WsaSocketTable, create = false): SocketCompletionScope | undefined {
    let scope = socketCompletionScopes.get(table);
    if (scope && scope.generation !== table.generation) {
        scope.unsubscribe(); socketCompletionScopes.delete(table); scope = undefined;
    }
    if (!scope && create) {
        scope = { generation: table.generation, bindings: new Map(), unsubscribe() {} };
        const current = scope;
        socketCompletionScopes.set(table, scope);
        scope.unsubscribe = table.subscribe(() => {
            if (socketCompletionScopes.get(table) !== current) return;
            if (current.generation !== table.generation) current.bindings.clear();
            else for (const objectId of current.bindings.keys()) {
                if (!table.hasFileObject(objectId)) current.bindings.delete(objectId);
            }
            releaseEmptySocketScope(table, current);
        });
    }
    return scope;
}
function fileIoCompletionAssociation(fileHandle: number): IoCompletionAssociation | undefined {
    const process = System.getInstance().process;
    const table = process && getWsaNativeSocketTable(process, fileHandle)?.nativeHandleView;
    return table ? socketCompletionScope(table)?.bindings.get(table.fileObjectId(fileHandle)) :
        ioCompletionAssociations.get(fileHandle >>> 0);
}

const ERROR_INVALID_PARAMETER = 87;

/** Kernel ReadFile/WriteFile can defer their IOSB until an IOCP packet is removed. */
export interface IoCompletionPublication {
    deferredWrites: DeferredWrite[];
    isCurrent(): boolean;
    didPublish?(): void;
}
export interface IoCompletionTarget {
    post(bytesTransferred: number, overlapped: number, error?: number, publication?: IoCompletionPublication): boolean;
}
/** Keep the original destination when an issued request outlives its HANDLE. */
export function captureFileIoCompletion(fileHandle: number): IoCompletionTarget | undefined {
    return captureIoCompletionAssociation(fileIoCompletionAssociation(fileHandle));
}
/** A pending request can observe a later binding through another live alias. */
export function captureSocketIoCompletion(table: WsaSocketTable, objectId: number): IoCompletionTarget | undefined {
    return captureIoCompletionAssociation(socketCompletionScope(table.nativeHandleView)?.bindings.get(objectId));
}
function captureIoCompletionAssociation(association?: IoCompletionAssociation): IoCompletionTarget | undefined {
    if (!association) return undefined;
    const { key } = association;
    const system = System.getInstance(), owner = system.process, generation = owner?.resetGeneration;
    const port = getLivePortObject(association.port);
    if (!port) return undefined;
    return { post(bytesTransferred, overlapped, error = 0, publication) {
        if (owner !== System.getInstance().process || owner?.resetGeneration !== generation ||
            !system.resourceProvider.hasKernelObjectReference(port)) return false;
        queueCompletionPacket(port, {
            bytesTransferred: bytesTransferred >>> 0,
            completionKey: key >>> 0,
            overlapped: overlapped >>> 0,
            ...(error ? { error: error >>> 0 } : {}),
            ...(publication ? { publication } : {}),
        });
        return true;
    } };
}
export function hasIoCompletionAssociation(fileHandle: number): boolean {
    return fileIoCompletionAssociation(fileHandle) !== undefined;
}

/** Queue to the file object's associated completion port. */
export function postFileIoCompletion(fileHandle: number, bytesTransferred: number, lpOverlapped: number, error = 0, publication?: IoCompletionPublication): boolean {
    return captureFileIoCompletion(fileHandle)?.post(bytesTransferred, lpOverlapped, error, publication) ?? false;
}

export interface IoCompletionPacket {
    bytesTransferred: number;
    completionKey: number;
    overlapped: number;
    /** Failed I/O still dequeues a packet; GQCS returns FALSE and this Win32 error. */
    error?: number;
    publication?: IoCompletionPublication;
}

/**
 * What a parked GetQueuedCompletionStatus wakes with: a packet, `null` for the
 * timeout, or ABANDONED when the port was closed under it — which must NOT read as
 * a timeout, or a pool that retries on timeout spins on a handle that is gone.
 */
export const IO_COMPLETION_ABANDONED = 'abandoned';
export type IoCompletionWake = IoCompletionPacket | null | typeof IO_COMPLETION_ABANDONED;

interface IoCompletionPort {
    kind: 'iocp';
    queue: IoCompletionPacket[];
}

/** Threads parked on one port object, shared by all of its HANDLE aliases. */
// @refuse(I/O completion ports are not part of a v1 savestate)
const ioCompletionWaiters = new Map<IoCompletionPort, Array<(wake: IoCompletionWake) => void>>();

function getLivePortObject(handleOrObject: number | object): IoCompletionPort | null {
    const provider = System.getInstance().resourceProvider;
    const port = (typeof handleOrObject === 'number' ? provider.getKernelObject(handleOrObject >>> 0) : handleOrObject) as IoCompletionPort | null;
    if (!port || port.kind !== 'iocp' || !Array.isArray(port.queue) || !provider.hasKernelObjectReference(port)) return null;
    return port;
}

/** Post through an alias or a captured object while at least one alias is open. */
export function queueCompletionPacket(portHandle: number | IoCompletionPort, packet: IoCompletionPacket): void {
    const port = getLivePortObject(portHandle);
    if (!port) return;
    const waiters = ioCompletionWaiters.get(port);
    const waiter = waiters?.shift();
    if (waiter) {
        waiter(packet);
        return;
    }
    port.queue.push(packet);
}

/**
 * Park until a packet arrives, or the timeout expires (null). Real
 * GetQueuedCompletionStatus BLOCKS; answering an INFINITE wait with an immediate
 * WAIT_TIMEOUT turns an idle I/O worker pool into a spin at full speed, which
 * starves the very thread that would post the work.
 */
export function waitForCompletionPacket(portHandle: number, timeoutMs: number): Promise<IoCompletionWake> {
    const key = getLivePortObject(portHandle);
    if (!key) return Promise.resolve(IO_COMPLETION_ABANDONED);
    return new Promise((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const finish = (wake: IoCompletionWake) => {
            if (settled) return;
            settled = true;
            if (timer !== null) clearTimeout(timer);
            const list = ioCompletionWaiters.get(key);
            const at = list?.indexOf(finish) ?? -1;
            if (list && at >= 0) list.splice(at, 1);
            if (list && list.length === 0) ioCompletionWaiters.delete(key);
            resolve(wake);
        };
        let list = ioCompletionWaiters.get(key);
        if (!list) ioCompletionWaiters.set(key, (list = []));
        list.push(finish);
        if (timeoutMs !== 0xffffffff) {  // 0xFFFFFFFF = INFINITE
            timer = setTimeout(() => finish(null), timeoutMs);
            return;
        }
        // An INFINITE wait is legitimate, but a packet we forget to post turns it into a
        // silent hang with every thread parked. Say so once, so the next one names itself.
        timer = setTimeout(() => {
            if (settled) return;
            timer = null;  // the wait continues; only the warning was one-shot
            Logger.warn(LogCategory.KERNEL32,
                `GetQueuedCompletionStatus: a thread has waited 10s on port 0x${portHandle.toString(16)} — ` +
                `if the guest is stuck, an I/O completion is not being posted for some operation`);
        }, 10_000);
    });
}

/**
 * Wake everyone parked on a port that is being closed. Windows fails their
 * GetQueuedCompletionStatus (ERROR_ABANDONED_WAIT_0); leaving them parked instead
 * strands the threads on a handle no packet can ever reach again.
 */
export function abandonIoCompletionWaiters(portHandle: number): void {
    const key = getLivePortObject(portHandle);
    if (!key) return;
    const list = ioCompletionWaiters.get(key);
    if (list) {
        for (const waiter of list.slice()) waiter(IO_COMPLETION_ABANDONED);
        ioCompletionWaiters.delete(key);
    }
    // The file object keeps its original completion context after the port handle
    // closes. It cannot be rebound; requests without an event still defer their IOSB.
    // File/last-alias closure and process reset release these bounded associations.
}

/** Forget a closed file handle's port binding, so a recycled value cannot inherit it. */
export function dissociateIoCompletionHandle(fileHandle: number): void {
    ioCompletionAssociations.delete(fileHandle >>> 0);
}

/** Release every parked waiter — a process reset must not leave threads parked. */
export function resetIoCompletionWaiters(): void {
    for (const list of ioCompletionWaiters.values()) {
        for (const waiter of list.slice()) waiter(IO_COMPLETION_ABANDONED);
    }
    ioCompletionWaiters.clear();
}

export function ioCompletionInUse(): boolean {
    return ioCompletionAssociations.size > 0 || ioCompletionWaiters.size > 0 || socketCompletionScopes.size > 0;
}

/**
 * Run the thread's queued APCs, then return WAIT_IO_COMPLETION — what an ALERTABLE wait
 * does on Windows. Returns null when nothing is queued, so the caller falls through to
 * the ordinary wait. Chained: each APC's return re-enters and takes the next one, so a
 * single alertable wait drains the queue instead of one APC per call.
 *
 * EVERY alertable entry point must call this. One that returns WAIT_IO_COMPLETION without
 * draining tells the caller a routine ran when none did, and the canonical
 * `while (WaitForMultipleObjectsEx(..., TRUE) == WAIT_IO_COMPLETION)` loop then spins for ever.
 */
export function deliverPendingApcs(
    ctx: X86Context, label: string, stackCleanup: number,
    alertedValue: () => number = () => WAIT_IO_COMPLETION,
): ThunkResult | null {
    const system = System.getInstance();
    return dispatchThreadApcs(system.scheduler, system.process?.dispatcher?.callbackManager,
        ctx, label, stackCleanup, alertedValue);
}

const syncModule = (() => {
    const exports: Record<string, ThunkImplementation> = {};
    const waitableTimers: Map<number, { wheelId: number | null; periodMs: number }> = new Map();
    const timerQueueHandles = new Set<number>();
    const timerQueueTimers = new Map<number, { queue: number; wheelId: number | null; periodMs: number; callback: number; parameter: number }>();
    let nextTimerQueueHandle = 0x00060000;
    let nextTimerQueueTimerHandle = 0x00070000;
    let cachedScheduler = System.getInstance().scheduler;
    let setEventCount = 0;
    let lastSetEventLog = 0;
    let lastSetEventHandle = 0;
    let lastSetEventReturnAddr = 0;
    let resetEventCount = 0;
    let lastResetEventLog = 0;
    let lastResetEventHandle = 0;
    let lastResetEventReturnAddr = 0;

    const logSetEvent = (sched: any, hEvent: number, ok: boolean, returnAddr: number): void => {
        if (!ok) {
            Logger.warn(
                LogCategory.KERNEL32,
                `SetEvent(handle=0x${hEvent.toString(16)}) -> FAILED (invalid handle?) returnAddr=0x${returnAddr.toString(16)}`
            );
            return;
        }

        const now = performance.now();
        setEventCount += 1;
        lastSetEventHandle = hEvent >>> 0;
        lastSetEventReturnAddr = returnAddr >>> 0;

        if (now - lastSetEventLog < 1000) return;

        let waiters = 0;
        let state = '';
        try {
            waiters = sched.hasWaitersForHandle?.(lastSetEventHandle) ? 1 : 0;
            state = sched.syncObjects?.describeHandle?.(lastSetEventHandle) ?? '';
        } catch {
            waiters = 0;
            state = '';
        }

        Logger.verbose(
            LogCategory.KERNEL32,
            `SetEvent: calls=${setEventCount} lastHandle=0x${lastSetEventHandle.toString(16)} ` +
            `lastReturnAddr=0x${lastSetEventReturnAddr.toString(16)} waiters=${waiters}` +
            (state ? ` state=${state}` : '')
        );
        lastSetEventLog = now;
        setEventCount = 0;
    };

    const logResetEvent = (hEvent: number, ok: boolean, returnAddr: number): void => {
        if (!ok) {
            Logger.warn(
                LogCategory.KERNEL32,
                `ResetEvent(handle=0x${hEvent.toString(16)}) -> FAILED (invalid handle?) ret=0x${returnAddr.toString(16)}`
            );
            return;
        }

        const now = performance.now();
        resetEventCount += 1;
        lastResetEventHandle = hEvent >>> 0;
        lastResetEventReturnAddr = returnAddr >>> 0;
        if (now - lastResetEventLog < 1000) return;

        Logger.verbose(
            LogCategory.KERNEL32,
            `ResetEvent: calls=${resetEventCount} lastHandle=0x${lastResetEventHandle.toString(16)} ` +
            `lastReturnAddr=0x${lastResetEventReturnAddr.toString(16)}`
        );
        lastResetEventLog = now;
        resetEventCount = 0;
    };

    const getScheduler = () => {
        cachedScheduler = System.getInstance().scheduler;
        return cachedScheduler;
    };

    /** Between the look at the owner and the change, no stub may take or free the section. */
    const withGuestStubsLocked = (handler: ThunkImplementation): ThunkImplementation => (ctx, mem, args) => {
        const locked = lockGuestStubs();
        try {
            return handler(ctx, mem, args);
        } finally {
            unlockGuestStubs(locked);
        }
    };

    const fastWithGuestStubsLocked = (impl: FastPathImplementation): FastPathImplementation => (esp, view, mem8, mem32, cpu) => {
        const locked = lockGuestStubs();
        try {
            return impl(esp, view, mem8, mem32, cpu);
        } finally {
            unlockGuestStubs(locked);
        }
    };

    const registerCsOwner = (lpCriticalSection: number, ownerThreadId: number): void => {
        try {
            getScheduler().registerCriticalSectionOwner(lpCriticalSection, ownerThreadId);
        } catch { }
    };

    const clearCsOwner = (lpCriticalSection: number, expectedOwnerThreadId?: number): boolean => {
        try {
            return getScheduler().clearCriticalSectionOwner(lpCriticalSection, expectedOwnerThreadId);
        } catch {
            return false;
        }
    };

    Object.assign(exports, exports32(SYNC_EXPORTS), exports32(CRITICAL_SECTION_EXPORTS));
    for (const name of ['EnterCriticalSection', 'TryEnterCriticalSection', 'LeaveCriticalSection']) {
        exports[name] = withGuestStubsLocked(exports[name]!);
    }

    exports['IsDebuggerPresent'] = (ctx, mem, args) => {
        Logger.verbose(LogCategory.KERNEL32, `IsDebuggerPresent() -> 0`);
        return 0;
    };

    // Singly Linked List (SList) support
    exports['InitializeSListHead'] = (ctx, mem, args) => {
        const ListHead = args[0];
        if (ListHead !== 0 && ListHead + 8 <= mem.length) {
            mem.fill(0, ListHead, ListHead + 8);
        }
        return 0;
    };

    exports['InterlockedFlushSList'] = (ctx, mem, args) => {
        const ListHead = args[0];
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const first = view.getUint32(ListHead, true);
        view.setUint32(ListHead, 0, true);
        view.setUint32(ListHead + 4, 0, true);
        return first;
    };

    exports['InterlockedPopEntrySList'] = (ctx, mem, args) => {
        const ListHead = args[0];
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const first = view.getUint32(ListHead, true);
        if (first !== 0) {
            const next = view.getUint32(first, true);
            view.setUint32(ListHead, next, true);
            const count = view.getUint32(ListHead + 4, true);
            view.setUint32(ListHead + 4, count - 1, true);
        }
        return first;
    };

    exports['InterlockedPushEntrySList'] = (ctx, mem, args) => {
        const ListHead = args[0];
        const ListEntry = args[1];
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const first = view.getUint32(ListHead, true);
        view.setUint32(ListEntry, first, true);
        view.setUint32(ListHead, ListEntry, true);
        const count = view.getUint32(ListHead + 4, true);
        view.setUint32(ListHead + 4, count + 1, true);
        return first;
    };

    exports['QueryDepthSList'] = (ctx, mem, args) => {
        const ListHead = args[0];
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        return view.getUint32(ListHead + 4, true);
    };

    const interlocked = (address: number, change: (old: number) => number): number =>
        Mem.updateUint32(address, change) ?? 0;

    // Interlocked atomic operations
    exports['InterlockedExchange'] = (ctx, mem, args) => {
        const Target = args[0];
        const Value = args[1];

        if (Target === 0 || Target + 4 > mem.length) {
            Logger.warn(LogCategory.KERNEL32, `InterlockedExchange: Invalid target pointer 0x${Target.toString(16)}`);
            return 0;
        }

        const oldValue = interlocked(Target, () => Value);
        return { value: oldValue >>> 0, stackCleanup: 8 };
    };

    exports['InterlockedCompareExchange'] = (ctx, mem, args) => {
        const Destination = args[0];
        const Exchange = args[1];
        const Comparand = args[2];

        if (Destination === 0 || Destination + 4 > mem.length) {
            return 0;
        }

        const oldValue = interlocked(Destination, old => old === Comparand >>> 0 ? Exchange : old);
        return { value: oldValue >>> 0, stackCleanup: 12 };
    };

    exports['InterlockedIncrement'] = (ctx, mem, args) => {
        const Addend = args[0];

        if (Addend === 0 || Addend + 4 > mem.length) {
            return 0;
        }

        const oldValue = interlocked(Addend, old => old + 1);
        return { value: (oldValue + 1) >>> 0, stackCleanup: 4 };
    };

    exports['InterlockedDecrement'] = (ctx, mem, args) => {
        const Addend = args[0];

        if (Addend === 0 || Addend + 4 > mem.length) {
            return 0;
        }

        const oldValue = interlocked(Addend, old => old - 1);
        return { value: (oldValue - 1) >>> 0, stackCleanup: 4 };
    };

    exports['InterlockedExchangeAdd'] = (ctx, mem, args) => {
        const Addend = args[0];
        const Value = args[1];

        if (Addend === 0 || Addend + 4 > mem.length) {
            return 0;
        }

        const oldValue = interlocked(Addend, old => old + (Value | 0));
        return { value: oldValue >>> 0, stackCleanup: 8 };
    };

    exports['CreateIoCompletionPort'] = (ctx, mem, args) => {
        const fileHandle = args[0] >>> 0;
        const existingPortHandle = args[1] >>> 0;
        const completionKey = args[2] >>> 0;
        const concurrentThreads = args[3] >>> 0;

        const resourceProvider = System.getInstance().resourceProvider;
        const scheduler = System.getInstance().scheduler;

        if (fileHandle !== 0xffffffff) {
            const process = System.getInstance().process;
            const socketTable = process && getWsaNativeSocketTable(process, fileHandle);
            if (!resourceProvider.getFileHandle(fileHandle) && !resourceProvider.getDirectoryHandle(fileHandle) && !socketTable) {
                scheduler.setLastError(6); // ERROR_INVALID_HANDLE
                return 0;
            }
            if (socketTable && !socketTable.nativeHandleView.get(fileHandle).overlapped) {
                scheduler.setLastError(ERROR_INVALID_PARAMETER);
                return 0;
            }
            const association = fileIoCompletionAssociation(fileHandle);
            if (association) {
                scheduler.setLastError(ERROR_INVALID_PARAMETER);
                return 0;
            }
        }
        let portHandle = existingPortHandle;
        if (portHandle === 0) {
            const port = {
                kind: 'iocp',
                queue: [] as IoCompletionPacket[],
                concurrentThreads,
            };
            portHandle = resourceProvider.registerKernelObject(port);
            if (!portHandle) {
                scheduler.setLastError(ERROR_NO_SYSTEM_RESOURCES);
                return 0;
            }
        } else {
            const existing = resourceProvider.getKernelObject(portHandle) as any;
            if (!existing || existing.kind !== 'iocp') {
                scheduler.setLastError(6); // ERROR_INVALID_HANDLE
                return 0;
            }
        }

        if (fileHandle !== 0 && fileHandle !== 0xffffffff) {
            if (!resourceProvider.hasHandleAccess(portHandle, IO_COMPLETION_MODIFY_STATE)) {
                scheduler.setLastError(5); return 0;
            }
            const process = System.getInstance().process;
            const table = process && getWsaNativeSocketTable(process, fileHandle)?.nativeHandleView;
            const binding = { portHandle: portHandle >>> 0, key: completionKey,
                port: resourceProvider.getKernelObject(portHandle) as object };
            if (table) socketCompletionScope(table, true)!.bindings.set(table.fileObjectId(fileHandle), binding);
            else ioCompletionAssociations.set(fileHandle, binding);
        }

        return portHandle >>> 0;
    };

    exports['PostQueuedCompletionStatus'] = (ctx, mem, args) => {
        const completionPortHandle = args[0] >>> 0;
        const dwNumberOfBytesTransferred = args[1] >>> 0;
        const dwCompletionKey = args[2] >>> 0;
        const lpOverlapped = args[3] >>> 0;

        const resourceProvider = System.getInstance().resourceProvider;
        const scheduler = System.getInstance().scheduler;
        const port = resourceProvider.getKernelObject(completionPortHandle) as any;

        if (!port || port.kind !== 'iocp' || !Array.isArray(port.queue)) {
            scheduler.setLastError(6); // ERROR_INVALID_HANDLE
            return 0;
        }

        if (!resourceProvider.hasHandleAccess(completionPortHandle, IO_COMPLETION_MODIFY_STATE)) {
            scheduler.setLastError(5); // ERROR_ACCESS_DENIED on this alias only.
            return 0;
        }

        // The packet is delivered VERBATIM — the three values are opaque to the
        // OS, which is what makes this the standard way to wake a worker pool
        // with a private shutdown key rather than a real I/O completion.
        queueCompletionPacket(completionPortHandle, {
            bytesTransferred: dwNumberOfBytesTransferred,
            completionKey: dwCompletionKey,
            overlapped: lpOverlapped,
        });
        return 1; // Successful posting preserves LastError.
    };

    exports['GetQueuedCompletionStatus'] = (ctx, mem, args): number | ThunkResult | Promise<ThunkResult> => {
        const completionPortHandle = args[0] >>> 0;
        const lpNumberOfBytesTransferred = args[1] >>> 0;
        const lpCompletionKey = args[2] >>> 0;
        const lpOverlapped = args[3] >>> 0;
        const dwMilliseconds = args[4] >>> 0;

        const resourceProvider = System.getInstance().resourceProvider;
        const scheduler = System.getInstance().scheduler;
        const port = resourceProvider.getKernelObject(completionPortHandle) as any;

        if (!port || port.kind !== 'iocp') {
            scheduler.setLastError(6); // ERROR_INVALID_HANDLE
            return 0;
        }

        if (!resourceProvider.hasHandleAccess(completionPortHandle, IO_COMPLETION_MODIFY_STATE)) {
            scheduler.setLastError(5);
            if (lpOverlapped) Mem.writeUint32(lpOverlapped, 0);
            return 0;
        }
        const owner = System.getInstance().process;
        const generation = owner?.resetGeneration;
        const threadId = scheduler.getCurrentThreadId();
        const deliver = (wake: IoCompletionWake, deferred = false): ThunkResult => {
            const packet = wake === IO_COMPLETION_ABANDONED ? null : wake;
            const error = packet ? (packet.error ?? 0) : (wake === IO_COMPLETION_ABANDONED ? 735 : WAIT_TIMEOUT);
            // A host completion can run while a different guest thread owns the CPU.
            if (error && owner?.resetGeneration === generation) {
                if (threadId) scheduler.setLastErrorForThread(threadId, error);
                else scheduler.setLastError(error);
            }
            const publication = packet?.publication;
            const currentPublication = publication?.isCurrent() && owner?.resetGeneration === generation ? publication : undefined;
            const deferredWrites: NonNullable<ThunkResult['deferredWrites']> =
                !deferred && currentPublication ? [...currentPublication.deferredWrites] : [];
            if (deferred && currentPublication && owner) {
                // Queue before this promise resolves: IOSB publication precedes the caller's
                // resumed thunk and wakes other GetOverlappedResult waiters only afterwards.
                owner.enqueueCompletion(currentPublication.deferredWrites, published => {
                    if (published && owner.resetGeneration === generation && currentPublication.isCurrent()) currentPublication.didPublish?.();
                }, () => owner.resetGeneration === generation && currentPublication.isCurrent());
            }
            if (packet && lpNumberOfBytesTransferred) deferredWrites.push({ address: lpNumberOfBytesTransferred, value: packet.bytesTransferred, size: 4 });
            if (packet && lpCompletionKey) deferredWrites.push({ address: lpCompletionKey, value: packet.completionKey, size: 4 });
            if (lpOverlapped) deferredWrites.push({ address: lpOverlapped, value: packet?.overlapped ?? 0, size: 4 });
            const value = packet && !error ? 1 : 0;
            if (deferred) return { value, deferredWrites };
            let published = true;
            for (const write of deferredWrites) {
                const written = write.size === 1 ? Mem.writeUint8(write.address, write.value) :
                    write.size === 2 ? Mem.writeUint16(write.address, write.value) : Mem.writeUint32(write.address, write.value);
                published = written && published;
            }
            if (published && currentPublication?.isCurrent()) currentPublication.didPublish?.();
            return { value };
        };

        const queued = Array.isArray(port.queue) && port.queue.length > 0 ? port.queue.shift() : null;
        if (queued) return deliver(queued);
        if (dwMilliseconds === 0) return deliver(null);

        // Empty queue and the caller is willing to wait: PARK. Answering an INFINITE
        // wait with an immediate timeout makes an idle worker pool spin, and the
        // packet it waits for is posted by a thread that then never gets to run.
        // Only the WAITING branch is a promise: a packet already queued must stay a
        // plain sync return, or every dequeue pays the async park/resume round trip.
        return waitForCompletionPacket(completionPortHandle, dwMilliseconds).then(wake => deliver(wake, true));
    };

    exports['SetEvent'] = (ctx, mem, args) => {
        const hEvent = args[0];
        const sched = System.getInstance().scheduler;
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const returnAddr = view.getUint32(ctx.esp >>> 0, true) >>> 0;
        const ok = setEvent(guest32.at(ctx, 4), hEvent);
        logSetEvent(sched, hEvent, ok !== 0, returnAddr);
        return ok;
    };

    exports['ResetEvent'] = (ctx, mem, args) => {
        const hEvent = args[0];
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const returnAddr = view.getUint32(ctx.esp >>> 0, true) >>> 0;
        recordSyncEvent("resetGuest", hEvent, System.getInstance().scheduler.getCurrentThreadId() ?? 0,
            `ret=0x${returnAddr.toString(16)}`);
        const ok = resetEvent(guest32.at(ctx, 4), hEvent);
        logResetEvent(hEvent, ok !== 0, returnAddr);
        return ok;
    };

    exports['QueueUserAPC'] = (ctx, mem, args) => {
        const pfnApc = args[0] >>> 0;
        const hThread = args[1] >>> 0;
        const dwData = args[2] >>> 0;
        const sched = System.getInstance().scheduler;

        if (pfnApc === 0) {
            sched.setLastError(87); // ERROR_INVALID_PARAMETER
            return 0;
        }

        const ok = sched.queueUserApcByHandle(hThread, pfnApc, dwData);
        if (!ok) {
            sched.setLastError(6); // ERROR_INVALID_HANDLE
            return 0;
        }
        return 1;
    };

    exports['SignalObjectAndWait'] = (ctx, mem, args) => {
        const hObjectToSignal = args[0] >>> 0;
        const hObjectToWait = args[1] >>> 0;
        const dwMilliseconds = args[2] >>> 0;
        const bAlertable = args[3] !== 0;
        const system = System.getInstance();
        const sched = system.scheduler;
        const cpu = system.process?.v86?.cpu || system.process?.v86?.v86?.cpu;
        if (!cpu) return WAIT_FAILED;

        const error = sched.signalBeforeWait(hObjectToSignal, hObjectToWait);
        if (error !== 0) {
            sched.setLastError(error);
            return WAIT_FAILED;
        }

        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const returnAddr = view.getUint32(ctx.esp, true);
        const postReturnEsp = ctx.esp + 20; // 4 (ret addr) + 16 (4 args)
        const result = sched.waitForSingleObjectExWithContext(
            hObjectToWait,
            dwMilliseconds,
            bAlertable,
            returnAddr,
            postReturnEsp,
            { ecx: ctx.ecx, edx: ctx.edx, ebx: ctx.ebx, ebp: ctx.ebp, esi: ctx.esi, edi: ctx.edi, eflags: ctx.eflags }
        );

        if (result === WAIT_BLOCKED_NO_SWITCH) {
            return { value: 0, blockedNoSwitch: true, stackCleanup: 16 };
        }

        return result === WAIT_FAILED ? 0xFFFFFFFF : result;
    };

    const acquireSrwLock = (
        ctx: Parameters<ThunkImplementation>[0],
        mem: Uint8Array,
        lockPtr: number,
        wantExclusive: boolean,
    ) => {
        if (tryAcquireSrwLock(lockPtr, wantExclusive)) return { value: 0, stackCleanup: 4 };

        const sched = getScheduler();
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const granted = sched.enterSrwLockWithContext(
            lockPtr,
            wantExclusive,
            ensureSrwWaitEvent(lockPtr, sched),
            view.getUint32(ctx.esp, true),
            ctx.esp + 8,
            { ecx: ctx.ecx, edx: ctx.edx, ebx: ctx.ebx, ebp: ctx.ebp, esi: ctx.esi, edi: ctx.edi, eflags: ctx.eflags },
        );
        return { value: 0, blockedNoSwitch: !granted, stackCleanup: 4 };
    };

    exports['AcquireSRWLockShared'] = (ctx, mem, args) =>
        acquireSrwLock(ctx, mem, args[0] >>> 0, false);
    exports['AcquireSRWLockExclusive'] = (ctx, mem, args) =>
        acquireSrwLock(ctx, mem, args[0] >>> 0, true);
    exports['ReleaseSRWLockShared'] = (_ctx, _mem, args) => {
        releaseSrwLock(args[0] >>> 0, false, getScheduler());
        return { value: 0, stackCleanup: 4 };
    };
    exports['ReleaseSRWLockExclusive'] = (_ctx, _mem, args) => {
        releaseSrwLock(args[0] >>> 0, true, getScheduler());
        return { value: 0, stackCleanup: 4 };
    };
    exports['TryAcquireSRWLockExclusive'] = (_ctx, _mem, args) => Number(tryAcquireSrwLock(args[0] >>> 0, true));
    exports['TryAcquireSRWLockShared'] = (_ctx, _mem, args) => Number(tryAcquireSrwLock(args[0] >>> 0, false));

    exports['WakeConditionVariable'] = (_ctx, _mem, args) => {
        const cvPtr = args[0] >>> 0;
        if (!cvPtr) return 0;
        const sched = getScheduler();
        const wakeEvent = ensureSrwWaitEvent(cvPtr, sched);
        sched.wakeConditionVariable(wakeEvent, false);
        return 0;
    };

    exports['WakeAllConditionVariable'] = (_ctx, _mem, args) => {
        const cvPtr = args[0] >>> 0;
        if (!cvPtr) return 0;
        const sched = getScheduler();
        const wakeEvent = ensureSrwWaitEvent(cvPtr, sched);
        sched.wakeConditionVariable(wakeEvent, true);
        return 0;
    };

    exports['SleepConditionVariableSRW'] = (ctx, mem, args) => {
        const cvPtr = args[0] >>> 0;
        const lockPtr = args[1] >>> 0;
        const dwMilliseconds = args[2] >>> 0;
        const flags = args[3] >>> 0;
        const sharedHeld = (flags & 1) !== 0;
        const sched = getScheduler();

        // Same wake contract as ReleaseSRWLock*: threads queued on the lock must
        // be signalled when this wait releases it, or they sleep on a free lock.
        releaseSrwLock(lockPtr, !sharedHeld, sched);

        const cvEvent = ensureSrwWaitEvent(cvPtr, sched);
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const returnAddr = view.getUint32(ctx.esp, true);
        const postReturnEsp = ctx.esp + 20;  // 4 (ret addr) + 16 (4 args stdcall)
        const waitResult = sched.sleepConditionVariableSrwWithContext(
            cvEvent,
            lockPtr,
            sharedHeld,
            dwMilliseconds,
            returnAddr,
            postReturnEsp,
            { ecx: ctx.ecx, edx: ctx.edx, ebx: ctx.ebx, ebp: ctx.ebp, esi: ctx.esi, edi: ctx.edi, eflags: ctx.eflags },
        );
        if (waitResult === WAIT_BLOCKED_NO_SWITCH) {
            return { value: 0, blockedNoSwitch: true, stackCleanup: 16 };
        }
        return waitResult;
    };

    exports['SleepConditionVariableCS'] = (ctx, mem, args) => {
        const cvPtr = args[0] >>> 0;
        const csPtr = args[1] >>> 0;
        const dwMilliseconds = args[2] >>> 0;
        const sched = getScheduler();
        const currentThreadId = sched.getCurrentThreadId();

        // Release the critical section (LeaveCriticalSection semantics) so the signalling
        // thread can take it, change the predicate and Wake. Then block on the CV event;
        // wakeThread re-takes the CS on wake (cvReacquireCs).
        const section = CRITICAL_SECTION[4];
        if (memory32.usable(csPtr, section.size)) {
            const ownerThread = memory32.u32(csPtr + section.OwningThread);
            if (ownerThread === currentThreadId || ownerThread === 0) {
                const locked = lockGuestStubs();
                try {
                    releaseCriticalSection(guest32, csPtr, ownerThread);
                } finally {
                    unlockGuestStubs(locked);
                }
            }
        }

        const cvEvent = ensureSrwWaitEvent(cvPtr, sched);
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const returnAddr = view.getUint32(ctx.esp, true);
        const postReturnEsp = ctx.esp + 16;
        const waitResult = sched.sleepConditionVariableCsWithContext(
            cvEvent,
            csPtr,
            dwMilliseconds,
            returnAddr,
            postReturnEsp,
            { ecx: ctx.ecx, edx: ctx.edx, ebx: ctx.ebx, ebp: ctx.ebp, esi: ctx.esi, edi: ctx.edi, eflags: ctx.eflags },
        );
        if (waitResult === WAIT_BLOCKED_NO_SWITCH) {
            return { value: 0, blockedNoSwitch: true, stackCleanup: 12 };
        }
        return { value: waitResult, stackCleanup: 12 };
    };

    exports['CreateWaitableTimerA'] = (ctx, mem, args) => {
        const bManualReset = args[1] !== 0;
        const hTimer = System.getInstance().scheduler.createEvent(bManualReset, false);
        waitableTimers.set(hTimer, { wheelId: null, periodMs: 0 });
        return hTimer;
    };

    exports['CreateWaitableTimerW'] = exports['CreateWaitableTimerA'];

    exports['SetWaitableTimer'] = (ctx, mem, args) => {
        const hTimer = args[0] >>> 0;
        const pDueTime = args[1] >>> 0;
        const lPeriod = args[2] | 0;

        const scheduler = System.getInstance().scheduler;
        const timer = waitableTimers.get(hTimer);
        if (!timer) {
            scheduler.setLastError(6); // ERROR_INVALID_HANDLE
            return 0;
        }
        if (lPeriod < 0) {
            scheduler.setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }

        // Drive the timer off the scheduler's virtual-time timer wheel — NOT a host
        // setTimeout. A host timer is a macrotask: it only fires when the worker yields
        // its JS event loop, so when a guest thread busy-spins (monopolizing the worker
        // cycle loop) the callback never runs → the timer event is never signalled →
        // any thread blocked on this handle (e.g. a Galaxy/DirectSound mixer waiting on
        // its periodic clock) deadlocks → producer-consumer livelock. The timer wheel is
        // advanced in-band with guest execution (virtual time), so it fires deterministically
        // regardless of how long the guest spins. Mirrors winmm timeSetEvent.
        const wheel = scheduler.timerWheel;
        if (timer.wheelId !== null) {
            wheel.cancel(timer.wheelId);
            timer.wheelId = null;
        }
        // Arming a timer cancels it and makes it non-signalled again.
        scheduler.resetEvent(hTimer);

        // lpDueTime is a signed LARGE_INTEGER in 100 ns units: negative is relative to now,
        // positive an absolute FILETIME, measured on the clock GetSystemTimeAsFileTime reads.
        let delayMs = 1;
        if (pDueTime) {
            const low = Mem.readUint32(pDueTime) ?? 0;
            const high = Mem.readUint32(pDueTime + 4) ?? 0;
            // Doubles round past 2^53 (100 ns units), i.e. by microseconds; delays are whole ms.
            const dueMs = ((high | 0) * 4294967296 + (low >>> 0)) / 10000;
            if (dueMs < 0) {
                delayMs = Math.floor(-dueMs);
            } else {
                const remaining = Math.floor(dueMs - (TimeService.getInstance().nowUnixMs() + FILETIME_UNIX_EPOCH_MS));
                delayMs = remaining > 0 ? remaining : 0;
            }
        }

        timer.periodMs = lPeriod;
        // Due time and period can differ, so a periodic timer's due fire (phase DUE)
        // arms the recurring entry (phase EVERY) itself.
        timer.wheelId = wheel.add(Math.max(1, delayMs), false, TimerKind.WAITABLE_TIMER, hTimer,
            TimeService.getInstance().nowMs(), timer.periodMs > 0 ? TIMER_PHASE_DUE : TIMER_PHASE_EVERY);

        return 1;
    };

    // Stops the timer and leaves the state of its object: a waiter that nobody signals goes on waiting.
    exports['CancelWaitableTimer'] = (_ctx, _mem, args) => {
        const scheduler = System.getInstance().scheduler, timer = waitableTimers.get(args[0]! >>> 0);
        if (!timer) {
            scheduler.setLastError(6); // ERROR_INVALID_HANDLE
            return 0;
        }
        if (timer.wheelId !== null) scheduler.timerWheel.cancel(timer.wheelId);
        timer.wheelId = null;
        timer.periodMs = 0;
        return 1;
    };

    exports['CreateTimerQueue'] = () => {
        const handle = nextTimerQueueHandle++;
        timerQueueHandles.add(handle);
        return handle;
    };

    // Arm (or re-arm) a timer-queue timer: a one-shot due fire that invokes the guest
    // WAITORTIMERCALLBACK on the shared timer-pump thread, then — for a periodic timer —
    // arms a SINGLE recurring wheel entry. The recurring entry re-fires the callback itself
    // (periodic=true); the callback must NOT re-add another entry, or each fire would spawn a
    // fresh periodic timer → exponential timer-wheel growth. Mirrors SetWaitableTimer.
    const armTimerQueueTimer = (hTimer: number, dueMs: number): void => {
        const entry = timerQueueTimers.get(hTimer);
        if (!entry) return;
        entry.wheelId = cachedScheduler.timerWheel.add(
            dueMs, false, TimerKind.TIMER_QUEUE_TIMER, hTimer, TimeService.getInstance().nowMs(), TIMER_PHASE_DUE);
    };

    setTimerHandler(TimerKind.WAITABLE_TIMER, (hTimer, phase) => {
        const sched = System.getInstance().scheduler;
        sched.setEvent(hTimer);
        if (phase !== TIMER_PHASE_DUE) return;
        const t = waitableTimers.get(hTimer);
        if (t && t.periodMs > 0) {
            t.wheelId = sched.timerWheel.add(
                t.periodMs, true, TimerKind.WAITABLE_TIMER, hTimer, TimeService.getInstance().nowMs(), TIMER_PHASE_EVERY);
        }
    });

    setTimerHandler(TimerKind.TIMER_QUEUE_TIMER, (hTimer, phase) => {
        const sched = cachedScheduler;
        const cur = timerQueueTimers.get(hTimer);
        if (!cur) return;
        // WAITORTIMERCALLBACK(PVOID Parameter, BOOLEAN TimerOrWaitFired=TRUE).
        sched.postTimerCallback(cur.callback, [cur.parameter, 1]);
        if (phase !== TIMER_PHASE_DUE) return;
        const after = timerQueueTimers.get(hTimer);
        if (after && after.periodMs > 0) {
            after.wheelId = sched.timerWheel.add(
                Math.max(1, after.periodMs), true, TimerKind.TIMER_QUEUE_TIMER, hTimer,
                TimeService.getInstance().nowMs(), TIMER_PHASE_EVERY,
            );
        } else if (after) {
            after.wheelId = null;
        }
    });

    exports['CreateTimerQueueTimer'] = (_ctx, _mem, args) => {
        const phNewTimer = args[0] >>> 0;
        const timerQueue = args[1] >>> 0;
        const callback = args[2] >>> 0;
        const parameter = args[3] >>> 0;
        const dueTime = args[4] >>> 0;
        const period = args[5] >>> 0;

        if (!timerQueueHandles.has(timerQueue)) {
            cachedScheduler.setLastError(6); // ERROR_INVALID_HANDLE
            return 0;
        }

        const hTimer = nextTimerQueueTimerHandle++;
        timerQueueTimers.set(hTimer, { queue: timerQueue, wheelId: null, periodMs: period, callback, parameter });
        cachedScheduler.ensureTimerPumpThread();
        armTimerQueueTimer(hTimer, Math.max(1, dueTime));

        if (phNewTimer) Mem.writeUint32(phNewTimer, hTimer);
        return 1;
    };

    exports['ChangeTimerQueueTimer'] = (_ctx, _mem, args) => {
        const timerQueue = args[0] >>> 0;
        const timer = args[1] >>> 0;
        const dueTime = args[2] >>> 0;
        const period = args[3] >>> 0;
        const entry = timerQueueTimers.get(timer);
        if (!entry || entry.queue !== timerQueue) {
            cachedScheduler.setLastError(6);
            return 0;
        }

        if (entry.wheelId !== null) cachedScheduler.timerWheel.cancel(entry.wheelId);
        entry.periodMs = period;
        armTimerQueueTimer(timer, Math.max(1, dueTime));
        return 1;
    };

    exports['DeleteTimerQueueTimer'] = (_ctx, _mem, args) => {
        const timerQueue = args[0] >>> 0;
        const timer = args[1] >>> 0;
        const completionEvent = args[2] >>> 0;
        const entry = timerQueueTimers.get(timer);
        if (!entry || entry.queue !== timerQueue) {
            cachedScheduler.setLastError(6);
            return 0;
        }
        if (entry.wheelId !== null) {
            cachedScheduler.timerWheel.cancel(entry.wheelId);
        }
        timerQueueTimers.delete(timer);
        if (completionEvent) cachedScheduler.setEvent(completionEvent);
        return 1;
    };

    /**
     * Fast-path implementations for high-frequency synchronization functions.
     * ZERO-OVERHEAD: Optimized to the absolute limit.
     */
    const fastPathEnterCriticalSection: FastPathImplementation = (esp, dataView, mem8, mem32) => {
        // [ESP+4] is lpCriticalSection
        const ptr = dataView.getUint32(esp + 4, true);

        if (ptr === 0 || ptr + 24 > mem8.length) return 0; // Guard (CS is at least 24 bytes)

        // Alignment check: if not 4-byte aligned, fallback to slow path (unlikely for CRITICAL_SECTION)
        if ((ptr & 3) !== 0) return null;
        const ptr32 = ptr >>> 2;

        const ownerThread = mem32[ptr32 + 3]; // offset 12: OwningThread

        // Use module-level cached reference to scheduler
        const sched = getScheduler();
        const currentThreadId = sched.getCurrentThreadId() >>> 0;
        if (currentThreadId === 0) return null;

        if (ownerThread === 0) {
            const lockCount = mem32[ptr32 + 1];
            // Uninitialized / poisoned CS (heap fill 0xAA…): treat as unlocked before acquire
            if (lockCount !== 0 && lockCount !== 0xffffffff) {
                return null;
            }
            // Case 1: FREE - Acquire it
            mem32[ptr32 + 1] = 0; // offset 4: LockCount = 0
            mem32[ptr32 + 2] = 1; // offset 8: RecursionCount = 1
            mem32[ptr32 + 3] = currentThreadId; // offset 12: OwningThread
            registerCsOwner(ptr, currentThreadId);
            return 0;
        }

        if (ownerThread !== currentThreadId) {
            const ownerState = typeof (sched as any).getThreadStateById === "function"
                ? (sched as any).getThreadStateById(ownerThread)
                : null;
            if (ownerState === null) {
                return null; // stale/garbage owner → slow path normalize
            }
        }

        if (ownerThread === currentThreadId) {
            // Case 2: RECURSIVE - Increment
            mem32[ptr32 + 2]++;
            return 0;
        }

        // Case 3: CONTENTION — fall through to slow path for proper blocking
        return null;
    };

    const fastPathLeaveCriticalSection: FastPathImplementation = (esp, dataView, mem8, mem32) => {
        const ptr = dataView.getUint32(esp + 4, true);

        if (ptr === 0 || ptr + 24 > mem8.length || (ptr & 3) !== 0) return 0;
        const ptr32 = ptr >>> 2;

        const rec = mem32[ptr32 + 2]; // offset 8: RecursionCount
        const ownerThread = mem32[ptr32 + 3] >>> 0; // offset 12: OwningThread
        const sched = getScheduler();
        const currentThreadId = sched.getCurrentThreadId() >>> 0;

        // Non-owner release requires strict slow-path validation/fatal handling.
        if (ownerThread !== 0 && currentThreadId !== 0 && ownerThread !== currentThreadId) {
            return null;
        }

        if (rec > 1) {
            mem32[ptr32 + 2] = rec - 1;
            return 0;
        }

        // Check LockSemaphore BEFORE releasing — if event exists, waiters may be
        // present. Fall to slow path for SetEvent + proper ownership transfer.
        const lockSem = mem32[ptr32 + 4]; // offset 16: LockSemaphore
        if (lockSem !== 0) {
            return null; // Slow path handles release + SetEvent
        }

        // Release fully (no waiters — LockSemaphore == 0)
        mem32[ptr32 + 1] = 0xffffffff; // offset 4: LockCount = -1
        mem32[ptr32 + 2] = 0;          // offset 8: RecursionCount = 0
        mem32[ptr32 + 3] = 0;          // offset 12: OwningThread = 0
        if (ownerThread !== 0) {
            clearCsOwner(ptr, ownerThread);
        } else {
            clearCsOwner(ptr);
        }

        return 0;
    };

    const reset = (): void => {
        const wheel = cachedScheduler?.timerWheel;
        for (const timer of waitableTimers.values()) {
            if (timer.wheelId !== null) {
                wheel?.cancel(timer.wheelId);
                timer.wheelId = null;
            }
        }
        waitableTimers.clear();
        for (const t of timerQueueTimers.values()) {
            if (t.wheelId !== null) {
                wheel?.cancel(t.wheelId);
                t.wheelId = null;
            }
        }
        timerQueueTimers.clear();
        timerQueueHandles.clear();
        ioCompletionAssociations.clear();
        for (const scope of socketCompletionScopes.values()) scope.unsubscribe();
        socketCompletionScopes.clear();
        resetIoCompletionWaiters();
        nextTimerQueueHandle = 0x00060000;
        nextTimerQueueTimerHandle = 0x00070000;
    };

    return {
        exports,
        reset,
        registerFastPathSyncFunctions: (dispatcher: HleDispatcher) => {
            if (dispatcher && typeof dispatcher.registerFastPath === 'function') {
                dispatcher.registerFastPath('kernel32', 'EnterCriticalSection', fastWithGuestStubsLocked(fastPathEnterCriticalSection));
                dispatcher.registerFastPath('kernel32', 'LeaveCriticalSection', fastWithGuestStubsLocked(fastPathLeaveCriticalSection));
            }
        }
    };
})();

export const registerFastPathSyncFunctions = syncModule.registerFastPathSyncFunctions;
export const exports: Record<string, ThunkImplementation> = syncModule.exports;

export function resetSyncState(): void {
    syncModule.reset();
}
