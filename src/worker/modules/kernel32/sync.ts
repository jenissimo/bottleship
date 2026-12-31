/**
 * Kernel32 Synchronization functions
 *
 * Atomic implementation for critical sections and debugging
 */

import { type HleDispatcher, ThunkImplementation, ThunkResult, X86Context } from '../../core/thunking/thunk-dispatcher';
import type { FastPathImplementation } from '../../core/thunking/thunk-dispatcher';
import { Logger, LogCategory } from '../../core/logger';
import { recordSyncEvent } from '../../core/scheduler/sync-objects';
import { System } from '../../core/system';
import { lockGuestStubs, unlockGuestStubs } from '../../core/guest-stub-lock';
import { WAIT_FAILED, WAIT_BLOCKED_NO_SWITCH, WAIT_IO_COMPLETION, TimerKind } from '../../core/scheduler/types';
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

/** Milliseconds from the FILETIME epoch (1601-01-01) to the Unix epoch. */
const FILETIME_UNIX_EPOCH_MS = 11644473600000;

const ERROR_INVALID_PARAMETER = 87;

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

        if (ptr === 0 || ptr + 24 > mem8.length) return 0;
        // Programs with packed structures have such sections, and the slow path of Enter takes them.
        if ((ptr & 3) !== 0) return null;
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
