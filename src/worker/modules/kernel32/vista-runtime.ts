/**
 * One-time initialization and the thread pool: the Vista exports modern runtimes resolve via
 * GetProcAddress, and the registered waits older programs import.
 */

import { ThunkImplementation, ThunkResult, X86Context } from '../../core/thunking/thunk-dispatcher';
import { System } from '../../core/system';
import { Mem } from '../../core/memory/mem-accessor';
import { TimeService } from '../../runtime/time';
import {
    INFINITE, TimerKind, WAIT_BLOCKED_NO_SWITCH, WAIT_OBJECT_0, WAIT_TIMEOUT, WaitCompletionKind,
} from '../../core/scheduler/types';
import { resolveHleExportAddress } from '../../core/thunking/export-resolver';
import { resetSrwLock } from './srw-lock';
import { freeLibraryWithoutDetach } from './module/module';
import { setTimerHandler, TIMER_PHASE_DUE, TIMER_PHASE_EVERY } from '../../core/scheduler/timer-wheel';
import { setWaitCompletionHandler } from '../../core/scheduler/wait-completion';

const ERROR_INVALID_HANDLE = 6;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_IO_PENDING = 997;
const ERROR_GEN_FAILURE = 31;
const INVALID_HANDLE_VALUE = 0xFFFFFFFF;
const WT_EXECUTEONLYONCE = 0x8;
const ERROR_NOT_ENOUGH_MEMORY = 8;

// INIT_ONCE is one pointer. Its low two bits are the state and, once done, the upper
// bits are the context the initializer published.
const ONCE_STATE_MASK = 3;
const ONCE_IDLE = 0;
const ONCE_RUNNING = 1;
const ONCE_DONE = 2;
const ONCE_RUNNING_ASYNC = 3;
const INIT_ONCE_CHECK_ONLY = 1;
const INIT_ONCE_ASYNC = 2;
const INIT_ONCE_INIT_FAILED = 4;

type OnceBegin =
    | { kind: 'done'; context: number }
    | { kind: 'pending' }
    | { kind: 'wait' }
    | { kind: 'error'; win32: number };

/** RtlRunOnceBeginInitialize, less the wait: 'wait' means another thread is initializing. */
function onceBegin(once: number, flags: number): OnceBegin {
    const val = Mem.readUint32(once) ?? 0;
    const state = val & ONCE_STATE_MASK;
    if (flags & INIT_ONCE_CHECK_ONLY) {
        if (flags & INIT_ONCE_ASYNC) return { kind: 'error', win32: ERROR_INVALID_PARAMETER };
        return state === ONCE_DONE
            ? { kind: 'done', context: (val & ~ONCE_STATE_MASK) >>> 0 }
            : { kind: 'error', win32: ERROR_GEN_FAILURE };
    }
    switch (state) {
        case ONCE_IDLE:
            Mem.writeUint32(once, (flags & INIT_ONCE_ASYNC) ? ONCE_RUNNING_ASYNC : ONCE_RUNNING);
            return { kind: 'pending' };
        case ONCE_RUNNING:
            return (flags & INIT_ONCE_ASYNC) ? { kind: 'error', win32: ERROR_INVALID_PARAMETER } : { kind: 'wait' };
        case ONCE_DONE:
            return { kind: 'done', context: (val & ~ONCE_STATE_MASK) >>> 0 };
        default:
            return (flags & INIT_ONCE_ASYNC) ? { kind: 'pending' } : { kind: 'error', win32: ERROR_INVALID_PARAMETER };
    }
}

/** RtlRunOnceComplete. Returns 0 on success, else the Win32 error. */
function onceComplete(once: number, flags: number, context: number): number {
    if (context & ONCE_STATE_MASK) return ERROR_INVALID_PARAMETER;
    const failed = (flags & INIT_ONCE_INIT_FAILED) !== 0;
    if (failed && (context || (flags & INIT_ONCE_ASYNC))) return ERROR_INVALID_PARAMETER;
    const next = failed ? ONCE_IDLE : (context | ONCE_DONE) >>> 0;

    const state = (Mem.readUint32(once) ?? 0) & ONCE_STATE_MASK;
    if (state === ONCE_RUNNING) {
        if (flags & INIT_ONCE_ASYNC) return ERROR_INVALID_PARAMETER;
        Mem.writeUint32(once, next);
        const evt = onceWaitEvents.get(once);
        if (evt) System.getInstance().scheduler.wakeConditionVariable(evt, true);
        return 0;
    }
    if (state === ONCE_RUNNING_ASYNC) {
        if (!(flags & INIT_ONCE_ASYNC)) return ERROR_INVALID_PARAMETER;
        Mem.writeUint32(once, next);
        return 0;
    }
    return ERROR_GEN_FAILURE;
}

/** INIT_ONCE address -> the event its waiters park on while another thread initializes. */
// @participant(kernel32)
const onceWaitEvents = new Map<number, number>();

const callerRegs = (ctx: X86Context) =>
    ({ ecx: ctx.ecx, edx: ctx.edx, ebx: ctx.ebx, ebp: ctx.ebp, esi: ctx.esi, edi: ctx.edi, eflags: ctx.eflags });

setWaitCompletionHandler(WaitCompletionKind.POOL_IDLE, ({ a: value }) => ({ value }));

setWaitCompletionHandler(WaitCompletionKind.RERUN_FROM_STUB, ({ a: esp, b: returnAddr }) => {
    Mem.writeUint32(esp, returnAddr);
    return { value: 0 };
});

/**
 * Park the caller until the INIT_ONCE's initializer completes, then run the same call again
 * from the top — RtlRunOnceBeginInitialize's own loop, so a waiter that finds the attempt
 * failed takes ownership exactly as on Windows. The dispatcher points a parked caller's
 * return slot at the spin loop; the wake puts the real return address back first.
 */
function parkUntilOnceCompletes(ctx: X86Context, once: number, exportName: string, cleanup: number): ThunkResult | null {
    const system = System.getInstance();
    const sched = system.scheduler;
    const stub = resolveHleExportAddress(system.process?.dispatcher, 'kernel32', exportName);
    const esp = ctx.esp >>> 0;
    const returnAddr = Mem.readUint32(esp) ?? 0;
    if (!stub || !returnAddr) return null;

    let evt = onceWaitEvents.get(once);
    if (!evt) {
        evt = sched.createEvent(false, false);
        onceWaitEvents.set(once, evt);
    }
    const result = sched.waitForObjectsWithContext(
        [evt], false, INFINITE, stub, esp, callerRegs(ctx), false,
        { kind: WaitCompletionKind.RERUN_FROM_STUB, a: esp, b: returnAddr, c: 0 },
    );
    return result === WAIT_BLOCKED_NO_SWITCH ? { value: 0, blockedNoSwitch: true, stackCleanup: cleanup } : null;
}

// ─── Thread pool ───────────────────────────────────────────────────────────────

/**
 * A PTP_CALLBACK_INSTANCE: one callback invocation. Opaque to the guest; the only
 * state it carries is what the callback asked to happen once it returns.
 */
interface TpInstance {
    freeLibrary: number;
}

/** A pool object's callbacks that are queued or running, and who is running one inline. */
interface TpTracked {
    callback: number;
    context: number;
    outstanding: number;
    /** Manual-reset, signalled while nothing is outstanding. */
    idleEvent: number;
    runningOn: Set<number>;
}

interface TpTimer extends TpTracked {
    wheelId: number | null;
    periodMs: number;
}

interface TpWait extends TpTracked {
    pollId: number | null;
    object: number;
    deadline: number;
}

type TpWork = TpTracked;

/** A RegisterWaitForSingleObject wait. */
interface RegisteredWait extends TpTracked {
    pollId: number | null;
    object: number;
    timeoutMs: number;
    deadline: number;
    once: boolean;
    /** UnregisterWaitEx's event, set when the last callback has returned. */
    completionEvent: number;
}

// @refuse(thread-pool objects are not part of a v1 savestate)
const tpTimers = new Map<number, TpTimer>();
// @refuse(thread-pool objects are not part of a v1 savestate)
const tpWaits = new Map<number, TpWait>();
// @refuse(thread-pool objects are not part of a v1 savestate)
const tpWork = new Map<number, TpWork>();
// @refuse(thread-pool objects are not part of a v1 savestate)
const tpInstances = new Map<number, TpInstance>();
// @refuse(thread-pool objects are not part of a v1 savestate)
const registeredWaits = new Map<number, RegisteredWait>();
// @participant(kernel32)
let nextTpHandle = 0x00080000;
// @participant(kernel32)
let nextTpInstance = 0x000C0000;

/** How often a thread-pool wait re-checks its object, in virtual milliseconds. */
const TP_WAIT_POLL_MS = 1;

function newTracked(callback: number, context: number): TpTracked {
    return {
        callback, context, outstanding: 0,
        idleEvent: System.getInstance().scheduler.createEvent(true, true),
        runningOn: new Set(),
    };
}

function beginInstance(): number {
    const id = nextTpInstance++;
    tpInstances.set(id, { freeLibrary: 0 });
    return id;
}

function endInstance(id: number): void {
    const inst = tpInstances.get(id);
    tpInstances.delete(id);
    if (inst?.freeLibrary) {
        freeLibraryWithoutDetach(inst.freeLibrary);
    }
}

function trackStart(obj: TpTracked): void {
    if (obj.outstanding++ === 0) System.getInstance().scheduler.resetEvent(obj.idleEvent);
}

function trackEnd(obj: TpTracked): void {
    if (obj.outstanding > 0 && --obj.outstanding === 0) System.getInstance().scheduler.setEvent(obj.idleEvent);
}

/** Queue `obj`'s callback on a pool thread with (Instance, Context, Object, ...extra). */
function postPoolCallback(obj: TpTracked, handle: number, extra: number[]): void {
    const instance = beginInstance();
    trackStart(obj);
    const posted = System.getInstance().scheduler.postTimerCallback(
        obj.callback, [instance, obj.context, handle, ...extra],
        () => {
            endInstance(instance);
            trackEnd(obj);
        },
    );
    if (!posted) {
        tpInstances.delete(instance);
        trackEnd(obj);
    }
}

/** Drop `obj`'s callbacks that have not started yet. */
function cancelPendingCallbacks(obj: TpTracked, handle: number): void {
    const winmm = System.getInstance().process?.getModule('winmm') as
        { cancelPostedGuestCallbacks?(m: (cb: { callbackAddr: number; args?: number[] }) => boolean): Array<{ args?: number[] }> } | undefined;
    const removed = winmm?.cancelPostedGuestCallbacks?.(
        (cb) => cb.callbackAddr === obj.callback && cb.args?.[2] === handle) ?? [];
    for (const cb of removed) {
        tpInstances.delete(cb.args?.[0] ?? 0);
        trackEnd(obj);
    }
}

/**
 * WaitForThreadpool*Callbacks: optionally cancel what has not started, then block until the
 * rest has returned. A callback the CALLER is itself running cannot finish while it waits
 * (Windows deadlocks there), and the pool's only worker cannot wait on work queued behind
 * it — both return at once rather than hang the process.
 */
function waitForPoolCallbacks(
    ctx: X86Context, obj: TpTracked | undefined, handle: number, cancelPending: boolean,
): ThunkResult {
    if (obj && cancelPending) cancelPendingCallbacks(obj, handle);
    return waitUntilIdle(ctx, obj, { value: 0, stackCleanup: 8 });
}

function waitUntilIdle(ctx: X86Context, obj: TpTracked | undefined, done: ThunkResult): ThunkResult {
    if (!obj || obj.outstanding === 0) return done;

    const sched = System.getInstance().scheduler;
    const tid = sched.getCurrentThreadId();
    const winmm = System.getInstance().process?.getModule('winmm') as { timerThreadId?: number } | undefined;
    if (obj.runningOn.has(tid) || tid === (winmm?.timerThreadId ?? 0)) return done;

    const returnAddr = Mem.readUint32(ctx.esp) ?? 0;
    const result = sched.waitForObjectsWithContext(
        [obj.idleEvent], false, INFINITE, returnAddr, ctx.esp + 12, callerRegs(ctx), false,
        { kind: WaitCompletionKind.POOL_IDLE, a: done.value ?? 0, b: 0, c: 0 });
    return result === WAIT_BLOCKED_NO_SWITCH ? { value: 0, blockedNoSwitch: true, stackCleanup: 8 } : done;
}

/**
 * A FILETIME due time as a delay: negative is relative (100 ns units), positive is an
 * absolute system time, zero is now.
 */
function fileTimeToDelayMs(pft: number): number {
    const low = Mem.readUint32(pft) ?? 0;
    const high = Mem.readUint32(pft + 4) ?? 0;
    const raw = (BigInt(high >>> 0) << 32n) | BigInt(low >>> 0);
    const signed = raw >= 0x8000000000000000n ? raw - 0x10000000000000000n : raw;
    if (signed < 0n) return Number(-signed / 10000n);
    const nowFt = (BigInt(Math.floor(TimeService.getInstance().nowUnixMs())) + 11644473600000n) * 10000n;
    return signed > nowFt ? Number((signed - nowFt) / 10000n) : 0;
}

setTimerHandler(TimerKind.THREADPOOL_TIMER, (handle, phase) => {
    const timer = tpTimers.get(handle);
    if (!timer) return;
    // PTP_TIMER_CALLBACK(PTP_CALLBACK_INSTANCE Instance, PVOID Context, PTP_TIMER Timer).
    if (timer.callback) postPoolCallback(timer, handle, []);
    if (phase === TIMER_PHASE_DUE) {
        timer.wheelId = System.getInstance().scheduler.timerWheel.add(
            Math.max(1, timer.periodMs), true, TimerKind.THREADPOOL_TIMER, handle,
            TimeService.getInstance().nowMs(), TIMER_PHASE_EVERY);
    }
});

setTimerHandler(TimerKind.THREADPOOL_WAIT, (handle, _arg, wheelId) => {
    const entry = tpWaits.get(handle);
    if (entry && entry.pollId === wheelId) checkPoolWait(handle, entry);
});

function checkPoolWait(handle: number, entry: TpWait): boolean {
    const sched = System.getInstance().scheduler;
    const winmm = System.getInstance().process?.getModule('winmm') as { timerThreadId?: number } | undefined;
    // The wait is satisfied on behalf of the pool thread that will run the callback.
    const signalled = sched.tryConsumeWait(entry.object, winmm?.timerThreadId ?? 0);
    if (signalled === null) return true;
    if (signalled || TimeService.getInstance().nowMs() >= entry.deadline) {
        stopWaitPoll(entry);
        // PTP_WAIT_CALLBACK(Instance, Context, Wait, WaitResult)
        postPoolCallback(entry, handle, [signalled ? WAIT_OBJECT_0 : WAIT_TIMEOUT]);
        return true;
    }
    return false;
}

function stopWaitPoll(entry: { pollId: number | null }): void {
    if (entry.pollId !== null) {
        System.getInstance().scheduler.timerWheel.cancel(entry.pollId);
        entry.pollId = null;
    }
}

setTimerHandler(TimerKind.REGISTERED_WAIT, (handle, _arg, wheelId) => {
    const entry = registeredWaits.get(handle);
    if (entry && entry.pollId === wheelId) checkRegisteredWait(entry);
});

/** One look at the object of a registered wait; queues the callback when it is signalled or late. */
function checkRegisteredWait(entry: RegisteredWait): void {
    // One callback at a time: a manual-reset event stays signalled, and a look every
    // millisecond would queue callbacks faster than the pool runs them.
    if (entry.outstanding > 0) return;
    const sched = System.getInstance().scheduler;
    const winmm = System.getInstance().process?.getModule('winmm') as { timerThreadId?: number } | undefined;
    const signalled = sched.tryConsumeWait(entry.object, winmm?.timerThreadId ?? 0);
    if (signalled === null) return stopWaitPoll(entry);
    const now = TimeService.getInstance().nowMs();
    if (!signalled && now < entry.deadline) return;
    entry.deadline = now + entry.timeoutMs;
    if (entry.once) stopWaitPoll(entry);
    trackStart(entry);
    // WAITORTIMERCALLBACK(PVOID Parameter, BOOLEAN TimerOrWaitFired): TRUE means the time ran out.
    const posted = sched.postTimerCallback(entry.callback, [entry.context, signalled ? 0 : 1], () => endRegisteredCallback(entry));
    if (!posted) endRegisteredCallback(entry);
}

function endRegisteredCallback(entry: RegisteredWait): void {
    trackEnd(entry);
    if (entry.outstanding === 0 && entry.completionEvent) {
        System.getInstance().scheduler.setEvent(entry.completionEvent);
        entry.completionEvent = 0;
    }
}

/** Returns the wait handle, or 0 with the last error set. */
function registerWait(object: number, callback: number, context: number, timeoutMs: number, flags: number): number {
    const sched = System.getInstance().scheduler;
    if (!callback) {
        sched.setLastError(ERROR_INVALID_PARAMETER);
        return 0;
    }
    if (!sched.isWaitable(object)) {
        sched.setLastError(ERROR_INVALID_HANDLE);
        return 0;
    }
    sched.ensureTimerPumpThread();
    const now = TimeService.getInstance().nowMs();
    const timeout = timeoutMs === INFINITE ? Infinity : timeoutMs;
    const handle = nextTpHandle++;
    registeredWaits.set(handle, {
        ...newTracked(callback, context), object, timeoutMs: timeout, deadline: now + timeout,
        once: (flags & WT_EXECUTEONLYONCE) !== 0, completionEvent: 0,
        pollId: sched.timerWheel.add(TP_WAIT_POLL_MS, true, TimerKind.REGISTERED_WAIT, handle, now),
    });
    return handle;
}

/** Stops a registered wait; undefined (with the last error set) when the handle names none. */
function unregisterWait(handle: number): RegisteredWait | undefined {
    const entry = registeredWaits.get(handle);
    if (!entry) {
        System.getInstance().scheduler.setLastError(ERROR_INVALID_HANDLE);
        return undefined;
    }
    stopWaitPoll(entry);
    registeredWaits.delete(handle);
    return entry;
}

/** The answer when callbacks may still be running: they are allowed to finish. */
function unregisteredAnswer(entry: RegisteredWait): number {
    if (entry.outstanding === 0) return 1;
    System.getInstance().scheduler.setLastError(ERROR_IO_PENDING);
    return 0;
}

export function resetVistaRuntimeState(): void {
    onceWaitEvents.clear();
    tpTimers.clear();
    tpWaits.clear();
    tpWork.clear();
    tpInstances.clear();
    registeredWaits.clear();
}

export function captureVistaRuntimeState(): { onceWaits: Array<[number, number]>; nextTpHandle: number; nextTpInstance: number } {
    if (tpTimers.size + tpWaits.size + tpWork.size + tpInstances.size + registeredWaits.size > 0) {
        throw new Error('kernel32: thread-pool objects are not part of a v1 savestate');
    }
    return { onceWaits: [...onceWaitEvents], nextTpHandle, nextTpInstance };
}

export function restoreVistaRuntimeState(state: { onceWaits: Array<[number, number]>; nextTpHandle: number; nextTpInstance: number }): void {
    resetVistaRuntimeState();
    for (const [once, evt] of state.onceWaits) onceWaitEvents.set(once, evt);
    nextTpHandle = state.nextTpHandle;
    nextTpInstance = state.nextTpInstance;
}

function initVistaRuntime(): Record<string, ThunkImplementation> {
    const exports: Record<string, ThunkImplementation> = {};

    // BOOL InitOnceExecuteOnce(PINIT_ONCE, PINIT_ONCE_FN InitFn, PVOID Parameter, LPVOID *Context)
    exports['InitOnceExecuteOnce'] = (ctx, _mem, args) => {
        const lpInitOnce = args[0] >>> 0;
        const pfnInitFn = args[1] >>> 0;
        const parameter = args[2] >>> 0;
        const lpContext = args[3] >>> 0;
        const STACK_CLEANUP = 16;

        if (!lpInitOnce) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
            return { value: 0, stackCleanup: STACK_CLEANUP };
        }

        const begin = onceBegin(lpInitOnce, 0);
        if (begin.kind === 'done') {
            if (lpContext) Mem.writeUint32(lpContext, begin.context);
            return { value: 1, stackCleanup: STACK_CLEANUP };
        }
        if (begin.kind === 'wait') {
            return parkUntilOnceCompletes(ctx, lpInitOnce, 'InitOnceExecuteOnce', STACK_CLEANUP)
                ?? { value: 0, stackCleanup: STACK_CLEANUP };
        }
        if (begin.kind === 'error') return { value: 0, stackCleanup: STACK_CLEANUP };

        const finish = (ok: boolean): number => {
            if (!ok) {
                onceComplete(lpInitOnce, INIT_ONCE_INIT_FAILED, 0);
                return 0;
            }
            const context = lpContext ? (Mem.readUint32(lpContext) ?? 0) : 0;
            return onceComplete(lpInitOnce, 0, context) === 0 ? 1 : 0;
        };

        const callbackManager = System.getInstance().process?.dispatcher?.callbackManager;
        if (!pfnInitFn || !callbackManager) {
            return { value: finish(true), stackCleanup: STACK_CLEANUP };
        }

        callbackManager.saveSuspendedThunkContext(ctx, STACK_CLEANUP);
        const { callbackId } = callbackManager.invokeCallback(
            pfnInitFn,
            [lpInitOnce, parameter, lpContext],
            12,
            (ret) => finish(ret !== 0),
            false,
            'InitOnceExecuteOnce',
        );

        return { value: 0, suspendedForCallback: true, callbackId, stackCleanup: STACK_CLEANUP };
    };

    // BOOL InitOnceBeginInitialize(LPINIT_ONCE, DWORD dwFlags, PBOOL fPending, LPVOID *lpContext)
    exports['InitOnceBeginInitialize'] = (ctx, _mem, args) => {
        const lpInitOnce = args[0] >>> 0;
        const dwFlags = args[1] >>> 0;
        const fPending = args[2] >>> 0;
        const lpContext = args[3] >>> 0;
        const STACK_CLEANUP = 16;
        const sched = System.getInstance().scheduler;

        if (!lpInitOnce || (dwFlags & ~(INIT_ONCE_CHECK_ONLY | INIT_ONCE_ASYNC))) {
            sched.setLastError(ERROR_INVALID_PARAMETER);
            return { value: 0, stackCleanup: STACK_CLEANUP };
        }
        const begin = onceBegin(lpInitOnce, dwFlags);
        switch (begin.kind) {
            case 'done':
                if (fPending) Mem.writeUint32(fPending, 0);
                if (lpContext) Mem.writeUint32(lpContext, begin.context);
                return { value: 1, stackCleanup: STACK_CLEANUP };
            case 'pending':
                if (fPending) Mem.writeUint32(fPending, 1);
                return { value: 1, stackCleanup: STACK_CLEANUP };
            case 'wait':
                return parkUntilOnceCompletes(ctx, lpInitOnce, 'InitOnceBeginInitialize', STACK_CLEANUP)
                    ?? { value: 0, stackCleanup: STACK_CLEANUP };
            case 'error':
                sched.setLastError(begin.win32);
                return { value: 0, stackCleanup: STACK_CLEANUP };
        }
    };

    // BOOL InitOnceComplete(LPINIT_ONCE, DWORD dwFlags, LPVOID lpContext)
    exports['InitOnceComplete'] = (_ctx, _mem, args) => {
        const lpInitOnce = args[0] >>> 0;
        const dwFlags = args[1] >>> 0;
        const lpContext = args[2] >>> 0;
        const sched = System.getInstance().scheduler;
        if (!lpInitOnce || (dwFlags & ~(INIT_ONCE_ASYNC | INIT_ONCE_INIT_FAILED))) {
            sched.setLastError(ERROR_INVALID_PARAMETER);
            return { value: 0, stackCleanup: 12 };
        }
        const error = onceComplete(lpInitOnce, dwFlags, lpContext);
        if (error) sched.setLastError(error);
        return { value: error ? 0 : 1, stackCleanup: 12 };
    };

    exports['InitializeConditionVariable'] = (_ctx, _mem, args) => {
        const cv = args[0] >>> 0;
        if (cv) Mem.writeUint32(cv, 0);
        return 0;
    };

    // SleepConditionVariableCS lives in kernel32/sync.ts alongside the CS + CV machinery.

    exports['InitializeSRWLock'] = (_ctx, _mem, args) => {
        resetSrwLock(args[0] >>> 0);
        return 0;
    };

    exports['FlushProcessWriteBuffers'] = () => 0;

    // VOID FreeLibraryWhenCallbackReturns(PTP_CALLBACK_INSTANCE pci, HMODULE mod)
    exports['FreeLibraryWhenCallbackReturns'] = (_ctx, _mem, args) => {
        const inst = tpInstances.get(args[0] >>> 0);
        if (inst) inst.freeLibrary = args[1] >>> 0;
        return { value: 0, stackCleanup: 8 };
    };

    exports['GetCurrentProcessorNumber'] = () => System.getInstance().scheduler.getProcessorNumber();

    exports['GetCurrentPackageId'] = (_ctx, _mem, args) => {
        const APPMODEL_ERROR_NO_PACKAGE = 15700;
        const bufferLength = args[0] >>> 0;
        if (bufferLength) Mem.writeUint32(bufferLength, 0);
        System.getInstance().scheduler.setLastError(APPMODEL_ERROR_NO_PACKAGE);
        return APPMODEL_ERROR_NO_PACKAGE;
    };

    // BOOL TrySubmitThreadpoolCallback(PTP_SIMPLE_CALLBACK pfns, PVOID pv, PTP_CALLBACK_ENVIRON pcbe)
    exports['TrySubmitThreadpoolCallback'] = (_ctx, _mem, args) => {
        const pfns = args[0] >>> 0;
        const pv = args[1] >>> 0;
        const sched = System.getInstance().scheduler;
        if (!pfns) {
            sched.setLastError(ERROR_INVALID_PARAMETER);
            return { value: 0, stackCleanup: 12 };
        }
        const instance = beginInstance();
        // PTP_SIMPLE_CALLBACK(Instance, Context)
        if (!sched.postTimerCallback(pfns, [instance, pv], () => endInstance(instance))) {
            tpInstances.delete(instance);
            sched.setLastError(ERROR_NOT_ENOUGH_MEMORY);
            return { value: 0, stackCleanup: 12 };
        }
        return { value: 1, stackCleanup: 12 };
    };

    exports['CreateThreadpoolTimer'] = (_ctx, _mem, args) => {
        const handle = nextTpHandle++;
        tpTimers.set(handle, { ...newTracked(args[0] >>> 0, args[1] >>> 0), wheelId: null, periodMs: 0 });
        System.getInstance().scheduler.ensureTimerPumpThread();
        return handle;
    };

    // VOID SetThreadpoolTimer(PTP_TIMER pti, PFILETIME pftDueTime, DWORD msPeriod, DWORD msWindowLength)
    // A NULL due time stops the timer; the window is a coalescing hint.
    exports['SetThreadpoolTimer'] = (_ctx, _mem, args) => {
        const handle = args[0] >>> 0;
        const pftDueTime = args[1] >>> 0;
        const msPeriod = args[2] >>> 0;
        const entry = tpTimers.get(handle);
        if (!entry) return 0;

        const wheel = System.getInstance().scheduler.timerWheel;
        if (entry.wheelId !== null) {
            wheel.cancel(entry.wheelId);
            entry.wheelId = null;
        }
        if (!pftDueTime) return 0;

        const dueMs = fileTimeToDelayMs(pftDueTime);
        entry.periodMs = msPeriod;
        // First expiry at the due time, then every period.
        const phase = msPeriod > 0 && dueMs !== msPeriod ? TIMER_PHASE_DUE : TIMER_PHASE_EVERY;
        entry.wheelId = wheel.add(
            Math.max(1, dueMs), phase === TIMER_PHASE_EVERY && msPeriod > 0, TimerKind.THREADPOOL_TIMER, handle,
            TimeService.getInstance().nowMs(), phase);
        return 0;
    };

    // VOID WaitForThreadpoolTimerCallbacks(PTP_TIMER pti, BOOL fCancelPendingCallbacks)
    exports['WaitForThreadpoolTimerCallbacks'] = (ctx, _mem, args) =>
        waitForPoolCallbacks(ctx, tpTimers.get(args[0] >>> 0), args[0] >>> 0, args[1] !== 0);

    exports['CloseThreadpoolTimer'] = (_ctx, _mem, args) => {
        const handle = args[0] >>> 0;
        const entry = tpTimers.get(handle);
        if (entry?.wheelId !== null && entry?.wheelId !== undefined) {
            System.getInstance().scheduler.timerWheel.cancel(entry.wheelId);
        }
        tpTimers.delete(handle);
        return 0;
    };

    exports['CreateThreadpoolWait'] = (_ctx, _mem, args) => {
        const handle = nextTpHandle++;
        tpWaits.set(handle, { ...newTracked(args[0] >>> 0, args[1] >>> 0), pollId: null, object: 0, deadline: Infinity });
        System.getInstance().scheduler.ensureTimerPumpThread();
        return handle;
    };

    // VOID SetThreadpoolWait(PTP_WAIT pwa, HANDLE h, PFILETIME pftTimeout)
    // One-shot: the callback is queued once, with WAIT_OBJECT_0 or WAIT_TIMEOUT, and the wait
    // must be set again to fire again. A NULL handle stops waiting.
    exports['SetThreadpoolWait'] = (_ctx, _mem, args) => {
        const handle = args[0] >>> 0;
        const hObject = args[1] >>> 0;
        const pftTimeout = args[2] >>> 0;
        const entry = tpWaits.get(handle);
        if (!entry) return 0;
        stopWaitPoll(entry);
        if (!hObject) return 0;

        const time = TimeService.getInstance();
        entry.object = hObject;
        entry.deadline = pftTimeout ? time.nowMs() + fileTimeToDelayMs(pftTimeout) : Infinity;
        if (!checkPoolWait(handle, entry)) {
            entry.pollId = System.getInstance().scheduler.timerWheel.add(
                TP_WAIT_POLL_MS, true, TimerKind.THREADPOOL_WAIT, handle, time.nowMs());
        }
        return 0;
    };

    // VOID WaitForThreadpoolWaitCallbacks(PTP_WAIT pwa, BOOL fCancelPendingCallbacks)
    exports['WaitForThreadpoolWaitCallbacks'] = (ctx, _mem, args) =>
        waitForPoolCallbacks(ctx, tpWaits.get(args[0] >>> 0), args[0] >>> 0, args[1] !== 0);

    exports['CloseThreadpoolWait'] = (_ctx, _mem, args) => {
        const entry = tpWaits.get(args[0] >>> 0);
        if (entry) stopWaitPoll(entry);
        tpWaits.delete(args[0] >>> 0);
        return 0;
    };

    // BOOL RegisterWaitForSingleObject(PHANDLE phNewWaitObject, HANDLE hObject,
    //   WAITORTIMERCALLBACK Callback, PVOID Context, ULONG dwMilliseconds, ULONG dwFlags)
    exports['RegisterWaitForSingleObject'] = (_ctx, _mem, args) => {
        const phNewWaitObject = args[0] >>> 0;
        if (!phNewWaitObject || !Mem.writeUint32(phNewWaitObject, 0)) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }
        const handle = registerWait(args[1] >>> 0, args[2] >>> 0, args[3] >>> 0, args[4] >>> 0, args[5] >>> 0);
        Mem.writeUint32(phNewWaitObject, handle);
        return handle ? 1 : 0;
    };

    // HANDLE RegisterWaitForSingleObjectEx(HANDLE, WAITORTIMERCALLBACK, PVOID, ULONG, ULONG)
    exports['RegisterWaitForSingleObjectEx'] = (_ctx, _mem, args) =>
        registerWait(args[0] >>> 0, args[1] >>> 0, args[2] >>> 0, args[3] >>> 0, args[4] >>> 0);

    exports['UnregisterWait'] = (_ctx, _mem, args) => {
        const entry = unregisterWait(args[0] >>> 0);
        return entry ? unregisteredAnswer(entry) : 0;
    };

    // BOOL UnregisterWaitEx(HANDLE WaitHandle, HANDLE CompletionEvent): INVALID_HANDLE_VALUE
    // waits for the callbacks to return, an event is set once they have.
    exports['UnregisterWaitEx'] = (ctx, _mem, args) => {
        const completionEvent = args[1] >>> 0;
        const entry = unregisterWait(args[0] >>> 0);
        if (!entry) return { value: 0, stackCleanup: 8 };
        if (completionEvent === INVALID_HANDLE_VALUE) return waitUntilIdle(ctx, entry, { value: 1, stackCleanup: 8 });
        if (entry.outstanding > 0) entry.completionEvent = completionEvent;
        else if (completionEvent) System.getInstance().scheduler.setEvent(completionEvent);
        return { value: unregisteredAnswer(entry), stackCleanup: 8 };
    };

    exports['CreateThreadpoolWork'] = (_ctx, _mem, args) => {
        const handle = nextTpHandle++;
        tpWork.set(handle, newTracked(args[0] >>> 0, args[1] >>> 0));
        return handle;
    };

    exports['SubmitThreadpoolWork'] = (ctx, _mem, args) => {
        const handle = args[0] >>> 0;
        const entry = tpWork.get(handle);
        if (!entry?.callback) return 0;

        const callbackManager = System.getInstance().process?.dispatcher?.callbackManager;
        if (!callbackManager) return 0;

        const STACK_CLEANUP = 4;
        const tid = System.getInstance().scheduler.getCurrentThreadId();
        const instance = beginInstance();
        trackStart(entry);
        entry.runningOn.add(tid);
        callbackManager.saveSuspendedThunkContext(ctx, STACK_CLEANUP);
        // PTP_WORK_CALLBACK(Instance, Context, Work)
        const { callbackId } = callbackManager.invokeCallback(
            entry.callback,
            [instance, entry.context, handle],
            12,
            () => {
                entry.runningOn.delete(tid);
                endInstance(instance);
                trackEnd(entry);
                return 0;
            },
            false,
            'SubmitThreadpoolWork',
        );

        return { value: 0, suspendedForCallback: true, callbackId, stackCleanup: STACK_CLEANUP };
    };

    // VOID WaitForThreadpoolWorkCallbacks(PTP_WORK pwk, BOOL fCancelPendingCallbacks)
    exports['WaitForThreadpoolWorkCallbacks'] = (ctx, _mem, args) =>
        waitForPoolCallbacks(ctx, tpWork.get(args[0] >>> 0), args[0] >>> 0, args[1] !== 0);

    exports['CloseThreadpoolWork'] = (_ctx, _mem, args) => {
        tpWork.delete(args[0] >>> 0);
        return 0;
    };

    return exports;
}

export const exports: Record<string, ThunkImplementation> = initVistaRuntime();
