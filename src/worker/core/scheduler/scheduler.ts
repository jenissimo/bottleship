/**
 * Scheduler — Clean-Room Rewrite
 *
 * Key principles:
 * 1. Single source of truth: thread.context is null when RUNNING (state is in CPU)
 * 2. All state changes go through transitionTo() for validation
 * 3. onThunkBoundary() is the ONLY context switch point
 * 4. ThunkBoundaryKind eliminates context-save guessing
 * 5. TimerWheel centralizes ALL timers
 * 6. WaitEngine indexes waiters for push-based wakeup
 * 7. No circular dependencies — one-way data flow
 */

import { DLL_NOTIFY_WAITING, DLL_THREAD_ATTACH, DLL_THREAD_DETACH, DllNotifyPhase, DllThreadNotify, layNotifyChain, notifyChainBytes, type DllThreadNotifyState } from '../dll-thread-notify';
import { Logger, LogCategory } from '../logger';
import { invalidateGuestCode } from '../memory/guest-code';
import { Process } from '../process';
import { preemptionManager } from '../cpu/preemption-manager';
import { MEM_THUNK_CODE_BASE, MEM_ROM_BASE } from '../cpu/emulator-config';
import { hypercallDataManager } from '../cpu/hypercall-data';
import { System, type ImplicitTlsEntry } from '../system';
import { SystemResourceProvider } from '../resources/system-resource-provider';
import { TimeService } from '../../runtime/time';
import { clearAllActiveExceptions } from '../seh-dispatch';
import { cpuViews, readEip, readEsp, readRetiredInsns, PROXY_BASELINE } from '../cpu/cpu-views';
import { Mem } from '../memory/mem-accessor';
import {
    ERROR_INVALID_HANDLE, ERROR_NO_SYSTEM_RESOURCES, ERROR_NOT_OWNER, ERROR_SUCCESS, ERROR_TIMEOUT, ERROR_TOO_MANY_POSTS,
} from '../thunking/thunk-errors';
import { setParkedStackProvider, guardStackWrite } from '../memory/stack-write-guard';
import { TebManager, TLS_INDEX_LIMIT, IMPLICIT_TLS_FIRST, IMPLICIT_TLS_LIMIT, TEB_OFFSETS } from '../teb-manager';
import {
    clearFpuSimdDirty,
    createDefaultFpuSnapshot,
    createDefaultSimdSnapshot,
    fpuRestore,
    fpuSnapshot,
    hasFpuSimdDirtyFlag,
    isFpuSimdDirty,
    simdRestore,
    simdSnapshot,
} from '../fpu-helper';
import { TimerWheel } from './timer-wheel';
import { completeWait } from './wait-completion';
import { dispatchThreadApcs } from './apc-dispatch';
import { SyncObjectManager, recordSyncEvent } from './sync-objects';
import { WaitEngine } from './wait-engine';
import { CallbackCoordinator } from './callback-coord';
import { postHostTask } from '../host-task';
import { SecondProcessorChoice, type SecondProcessor, type ThreadLoad } from './second-processor';
import { lockGuestStubs, unlockGuestStubs } from '../guest-stub-lock';
import { guestProcessorMask } from '../guest-cpu-identity';
import { basePriority, IDLE_PRIORITY_CLASS, LOW_REALTIME_PRIORITY, NORMAL_PRIORITY_CLASS } from './thread-priority';
import { TARGET_INSN_PER_MS } from './timing';
import { setFsBase } from './fs-base';
import { frameVarianceDiagnostics } from '../frame-variance-diagnostics';
import {
    Thread, ThreadState, THREAD_STATE_NAMES,
    WaitReason, WAIT_REASON_NAMES, WaitInfo, CpuContext, V86Cpu,
    ThunkBoundaryKind, TimerKind, ApcKind, PendingApc, ApcCallbackLifetime,
    CriticalRuntimeSection, TransientExecRangeKind,
    isValidTransition,
    KernelThreadObject,
    SchedulerConfig, DEFAULT_SCHEDULER_CONFIG,
    WAIT_OBJECT_0, WAIT_IO_COMPLETION, WAIT_TIMEOUT, WAIT_FAILED, WAIT_ABANDONED, type KernelObject,
    WAIT_BLOCKED_NO_SWITCH, INFINITE, CREATE_SUSPENDED, threadStackReserve,
    MAXIMUM_SUSPEND_COUNT, ERROR_SIGNAL_REFUSED, WaitCompletion,
} from './types';
import {
    isValidGuestEip,
    saveCpuContext,
    createInitialContext,
    createPostReturnContext,
} from './scheduler-context';
import {
    hx,
    boundaryKindName,
    formatThreadSnapshot,
    formatPendingAsyncRestoreQueue,
    formatDetailedThreadInfo,
    diagnoseWaiters as diagnoseWaitersDiag,
    detectDeadlock as detectDeadlockDiag,
    buildYieldReport,
} from './scheduler-diagnostics';
import { isRecoverableHandlerEip, PF_HALT_TARGET } from '../bootloader';
import { acquireSrwLockOrQueue, ensureSrwWaitEvent } from '../../modules/kernel32/srw-lock';
import type { WinMM, PendingTimerCallback as PostedTimerCallback } from '../../modules/winmm';

// Max virtual-time advance per idle pollTimeouts() pump. Bounds the jump when the
// idle anchor is stale after a pause / background-throttle gap. See pollTimeouts().
const IDLE_PUMP_MAX_MS = 250;

/** The lock a condition-variable wait gives up and returns with. */
type ConditionLock = WaitReason.CRITICAL_SECTION | WaitReason.SRW_LOCK;


/** Sole-runnable Sleep(ms): credit+yield only for short pump sleeps; longer → blockThread. */
const SOLE_RUNNABLE_SLEEP_CREDIT_MAX_MS = 50;
/** How often the thread for the second processor is chosen anew. */
const LOAD_WINDOW_MS = 250;

// Fairness budget for the winmm timer thread before its queued callbacks are deferred.
// The software audio mixer runs as a timeSetEvent callback on this thread, and cutting it
// short chops the per-tick drain across many scheduler rounds → bursty PCM production →
// SAB underrun → audible crackle. It needs a few ms to finish one tick.
//
// DERIVED, never a bare constant: this budget must never fall BELOW the general quantum,
// or the thread that needs the most headroom becomes the one preempted soonest. That is
// what a bare 4 silently became when minQuantumMs moved 1 → 16 — the relation the budget
// exists to express inverted while the number stayed put.
const WINMM_TIMER_QUANTUM_MS = Math.max(4, DEFAULT_SCHEDULER_CONFIG.minQuantumMs);

// NT balance-set manager anti-starvation boost (Windows Internals, "Priority Boosts for CPU
// Starvation"). Relative priorities in a NORMAL class put 15 at THREAD_PRIORITY_TIME_CRITICAL.
/** The balance-set manager runs once per second. */
export const STARVATION_SCAN_PERIOD_MS = 1000;
/** A thread READY for ~4 s without running is starved. */
export const STARVATION_READY_MS = 4000;
/** Starved threads are raised to 15, the top of the dynamic range. */
export const STARVATION_BOOST_PRIORITY = 15;
/** ...for twice the normal quantum (Windows 2000/XP), then decay to their base priority. */
export const STARVATION_BOOST_QUANTA = 2;
/** One pass examines at most 16 ready threads and boosts at most 10. */
export const STARVATION_SCAN_COUNT = 16;
export const STARVATION_BOOST_COUNT = 10;
/** A new thread is preferred until its first wait, for at most this many quanta of its own running. */
export const BOOTSTRAP_PREFERENCE_QUANTA = 8;

// NT wait-completion boosts (KiUnwaitThread): base + increment, never past 15, decaying by one
// per quantum end. Increments are the ones the signalling side passes.
/** EVENT_INCREMENT / SEMAPHORE_INCREMENT / MUTANT_INCREMENT (wdm.h). */
export const SYNC_OBJECT_INCREMENT = 1;
/** win32k sets a GUI thread's wake event with a boost of 2 for window messages (Windows Internals). */
export const GUI_WAKE_INCREMENT = 2;
/** An HLE async operation completes like disk I/O: IO_DISK_INCREMENT (wdm.h). */
export const ASYNC_COMPLETION_INCREMENT = 1;
/** PsPrioritySeparation under "Programs": a foreground thread's extra wait boost (Windows
 *  Internals). The emulated process is always the foreground one. */
export const FOREGROUND_PRIORITY_SEPARATION = 2;

/** A thread readied above the running one by its wait boost ALONE takes the CPU only once the
 *  running thread has had this share of a quantum (~1 ms) since it was switched in. NT preempts
 *  at once: its switch costs a couple of microseconds, and on more than one processor the woken
 *  thread goes to an idle one. Ours costs tens of them, so a producer that signals per item
 *  would pay a round trip per item. A higher BASE priority still preempts at once. */
export const WAKE_PREEMPT_QUANTUM_SHARE = 1 / 16;

/** The clock charges kernel-mode time to the running thread's quantum like user time (Windows
 *  Internals, quantum accounting). A thunk is our system call and retires no guest
 *  instruction, so each one is charged a system-call round trip, ~1 us: DERIVED from the
 *  instruction rate, never a free-standing count. Without it a thread that lives in calls
 *  (a Sleep(0) poll) never ends its quantum, never sheds a wait boost and never round-robins. */
export const SYSCALL_QUANTUM_CHARGE_INSNS = Math.max(1, Math.round(TARGET_INSN_PER_MS / 1000));

/** What a pending switch request may do to a RUNNING thread (NT uniprocessor dispatch). */
const enum SwitchMode {
    NONE = 0,
    /** A thread was readied: it takes the CPU only from a lower-priority thread. */
    PREEMPT = 1,
    /** Quantum end / Sleep(0): only to a ready thread of equal or higher priority. */
    QUANTUM = 2,
    /** SwitchToThread and the emulator's own escapes: to any ready thread. */
    ANY = 3,
}

interface TimerNoFpuProfile {
    clean: number;
    dirty: number;
    eligible: boolean;
    disabled: boolean;
}

interface TimerFpuBorrow {
    threadId: number;
    callbackAddr: number;
    previousOwnerThreadId: number;
}

/** One context switch, as the forensic ring stores it before anyone asks to read it. */
interface SwitchTraceRecord {
    seq: number;
    eip: number;
    esp: number;
    threadId: number;
    state: number;
    kind: ThunkBoundaryKind;
    cleanup: number;
}

export interface SavedThread {
    id: number; handle: number; state: ThreadState; kernelObject: number;
    context: CpuContext | null; lastFpuState: Uint8Array | null; lastSimdState: Uint8Array | null;
    stackBase: number; stackSize: number; stackTop: number; startAddress: number; parameter: number;
    waitInfo: WaitInfo | null; exitCode: number | null; tlsValues: number[][]; lastError: number;
    suspendCount: number; priority: number; backgroundMode: boolean; affinity?: number; tebAddress: number; kernelPinCount: number;
    apcQueue: Array<{ routine: number; arg0: number; arg1: number; arg2: number; arg3: number | null; kind: ApcKind }>;
    quitPosted: boolean; quitExitCode: number; asyncParkGeneration: number;
    /** DllNotifyPhase plus DLL_NOTIFY_WAITING; absent in savestates that predate it (= NONE). */
    dllNotify?: number;
}

export const THREAD_FIELDS = {
    kernelObject: 'save', id: 'save', handle: 'save', state: 'save', context: 'save',
    lastFpuState: 'save', lastSimdState: 'save', stackBase: 'save', stackSize: 'save', stackTop: 'save',
    startAddress: 'save', parameter: 'save', waitInfo: 'save', exitCode: 'save', tlsValues: 'save',
    lastError: 'save', suspendCount: 'save', priority: 'save', backgroundMode: 'save', affinity: 'save',
    lastSwitchTime: 'host', lastSwitchInsn: 'derive', tebAddress: 'save', kernelPinCount: 'save',
    readySinceMs: 'transient', starvationBoostInsns: 'transient', dynPriority: 'transient',
    quantumUsedInsns: 'transient', quantumUsedMs: 'transient',
    apcQueue: 'save', quitPosted: 'save', quitExitCode: 'save', asyncParkGeneration: 'save',
    dllNotify: 'save',
} as const satisfies Record<keyof Thread, 'save' | 'derive' | 'host' | 'transient'>;

type SavedThreadField = { [K in keyof typeof THREAD_FIELDS]: (typeof THREAD_FIELDS)[K] extends 'save' ? K : never }[keyof typeof THREAD_FIELDS];

export type SavedThreadMatchesPolicy = [Exclude<keyof SavedThread, SavedThreadField>, Exclude<SavedThreadField, keyof SavedThread>] extends [never, never] ? true : never;

export const SAVED_THREAD_MATCHES_POLICY: SavedThreadMatchesPolicy = true;

export interface SchedulerState {
    threads: SavedThread[];
    currentThreadId: number | null;
    nextThreadId: number;
    mainThreadId: number;
    runQueue: number[];
    bootstrapUntilFirstWait: number[];
    bootstrapRan: Array<[number, number, number]>;
    tlsSlots: number[];
    nextTlsIndex: number;
    criticalSectionOwners: number[][];
    csLockSemaphores: number[][];
    stackPool: Array<[number, number[]]>;
    stackBytesPooled: number;
    stackBytesReserved: number;
    ownedStackBases: number[];
    mainStack: number[];
    threadExitStubAddr: number;
    apcDispatchStub: number;
    apcDispatchGeneration: number;
    alertedWaitResults: number[][];
    reapQueue: number[];
    reapRetryQueue: number[];
    teb: ReturnType<TebManager['captureState']>;
    sync: { events: number[]; semaphores: number[]; mutexes: number[] };
    /** DLL thread-notification bookkeeping; absent in savestates that predate it. */
    dllNotify?: DllThreadNotifyState;
    threadStartStubAddr?: number;
    /** Absent in savestates that predate it (= all processors). */
    processAffinity?: number;
}

export class Scheduler {
    private process: Process | null = null;
    public config: SchedulerConfig;

    // Thread storage
    private threads = new Map<number, Thread>();
    /** Sorted [stackBase, stackTop) spans; null = rebuild on next query. Nulled at every
     *  site that adds or removes a thread, so it cannot answer from a stale membership. */
    private stackSpanIndex: Array<{ base: number; top: number }> | null = null;
    private currentThreadId: number | null = null;
    private nextThreadId = 1;
    private runQueue: number[] = [];

    // TLS
    private tlsSlots = new Set<number>();
    private nextTlsIndex = 0;

    // Owned subsystems
    public timerWheel = new TimerWheel();
    public syncObjects = new SyncObjectManager();
    public waitEngine = new WaitEngine();
    public callbackCoord = new CallbackCoordinator();
    public tebManager = new TebManager();

    private resourceProvider = SystemResourceProvider.getInstance();
    private timeService = TimeService.getInstance();

    // Main thread stack info
    private mainStackBase = 0;
    private mainStackTop = 0;

    // Thread exit stub
    private readonly threadExitFunctionId = 0x7fff0001;
    // These stubs are immutable to the guest. Running them from a writable page
    // would force WWT to discard all unchecked translations at thread startup.
    private threadExitStubAddr = 0;
    private readonly threadExitStubSize = 32;
    // Thread start stubs: +0 enters a new guest thread's
    // DLL_THREAD_ATTACH calls, +16 is where the last of them returns before the start routine.
    // (0x7fff0002 and 0x7fff0003 are the SEH dispatch result and catch completion.)
    private readonly threadStartFunctionId = 0x7fff0010;
    private readonly threadAttachedFunctionId = 0x7fff0011;
    private threadStartStubAddr = 0;
    private static readonly THREAD_START_STUB_SIZE = 32;
    /** DLL_THREAD_ATTACH/DETACH bookkeeping and the loader serialization behind it. */
    readonly dllNotify = new DllThreadNotify(() => this.wakeLoaderWaiters());
    /** Threads parked with DLL_NOTIFY_WAITING (cheap early-out for wakeLoaderWaiters). */
    private loaderWaiters = 0;
    private readonly defaultStackSize = 1024 * 1024;
    /** One unmapped page below each thread stack (Windows' PAGE_GUARD page). */
    private static readonly STACK_GUARD = 0x1000;
    /** The image's SizeOfStackReserve — what CreateThread reserves when the caller did not
     *  ask for a reservation. Set at image load; 0 until then (falls back to the default). */
    private imageStackReserve = 0;
    /**
     * Stack address space the scheduler currently holds — live stacks plus the idle ones
     * parked in `stackPool`. The quantity that decides whether a large SizeOfStackReserve
     * is affordable; reported when an allocation fails, so heap exhaustion names its cause.
     * Decremented only where the VA genuinely goes back to MemoryManager (releaseStack's
     * over-cap branch).
     */
    private stackBytesReserved = 0;
    /**
     * Idle thread stacks, keyed by exact reserve size; the value is each block's ALLOC
     * base (guard page included), so a reuse re-derives the same stack/guard layout.
     *
     * Reuse is confined to thread stacks — the scheduler never hands a dead stack back to
     * the general allocator — which is what makes releasing one safe at all: a stale
     * pointer into a dead stack can then only ever land in another thread's stack, never
     * in a live heap object, COM struct or surface. NT keeps a per-process stack cache for
     * the same reason. Self-bounding: an entry exists only between a thread's death and
     * the next CreateThread at that size, so the pool cannot exceed peak concurrency.
     */
    private stackPool = new Map<number, number[]>();
    private stackBytesPooled = 0;
    /** Stack bases the scheduler itself allocated. The main thread's stack comes from the
     *  bootloader (setMainStackInfo), not from us — releasing VA we never owned would hand
     *  the running process's own stack to the next CreateThread. */
    private ownedStackBases = new Set<number>();
    /** Ceiling on idle pooled VA. Past it a released stack goes back to MemoryManager
     *  (guard page reset first) instead of being cached — so a title cycling through
     *  ever-larger reserves cannot turn the cache into the leak it replaces. */
    private static readonly STACK_POOL_MAX_BYTES = 16 * 1024 * 1024;
    /** Stack lifecycle ledger. `held*` are the refusals: each one is a stack we chose to
     *  leak because something could still point into it (see canReleaseStack). A climbing
     *  `heldAsyncInFlight` with a growing footprint names the cause without a repro. */
    public stackPoolStats = {
        fresh: 0, reused: 0, pooled: 0, released: 0,
        heldCurrent: 0, heldAsyncInFlight: 0, heldSuspendedFrame: 0,
        heldForeignEsp: 0, heldLiveFsBase: 0,
    };

    // Thunk region boundaries for context save
    private thunkStubBase = 0;
    private thunkStubEnd = 0;
    private spinLoopBase = 0;
    private spinLoopEnd = 0;
    /** Count of times the async-park safety net fired. Non-zero → a thunk path missed markThreadAsyncParked. */
    private spinLoopMissedWaitCount = 0;
    /** Wall-clock of the last SAFETY_NET warn — throttles the log so a long idle-park (e.g. a modal
     *  dialog waiting for input, which can spin >1M times) emits one line/sec instead of thousands.
     *  The unthrottled flood was itself starving the worker's RPC/input pump. */
    private spinLoopLastWarnMs = 0;
    /** Per-thread count of tick boundaries observed with the thread RUNNING inside the
     *  spin-loop page. Before the park-exit wasm fix each hit ≈ one tick of burned JMP $
     *  execution; with it armed, hits are the expected cheap early-exits. See
     *  preemptAtTickBoundary. */
    public spinBoundaryHits = new Map<number, number>();
    /** One-shot latch for telling the wasm cycle loop the park address (set_park_eip).
     *  Armed lazily at the first tick boundary because wasm exports are not reliably
     *  available during initialize(). */
    private parkEipArmed = false;
    private releaseWwtPark?: () => void;
    /** True while a winmm timer callback is executing under its atomic-execution pin.
     *  A dedicated single-token pin (one kernelPinCount increment over its lifetime) so it
     *  composes with any nested suspended-frame/SEH pin the callback itself may take. See
     *  pinTimerCallbackThread / unpinTimerCallbackThread (callback-chain pin). */
    private timerCallbackPinActive = false;
    /** Telemetry: why the winmm timer-thread callback dispatch did/didn't fire.
     *  deferStreak = current consecutive fairness-defers (reset on invoke);
     *  maxDeferStreak = worst observed run. A high streak = the mixer callback is
     *  being starved across many rounds (bursty production → audio underrun). */
    public timerDispatchStats = { invoked: 0, empty: 0, deferred: 0, eipGuard: 0, spinInFlight: 0, notTimerThread: 0, calls: 0, deferStreak: 0, maxDeferStreak: 0,
        /** Pre-guard: dispatch entry attempted (includes fast rejects). */
        gateCalls: 0,
        /** Pre-guard: no winmm timer thread configured yet. */
        gateNoTimerThread: 0,
        /** Pre-guard: current thread is not the cached timer thread (cheap reject). */
        gateNotTimerThread: 0,
        /** Pre-guard: current thread is timer thread but EIP is not at the spin loop. */
        gateEipNotAtSpin: 0,
        /** Inner safety: cache/current mismatch after passing pre-guard (should stay 0). */
        gateCacheMismatch: 0,
        // timerStalePinCleared: safety-net force-cleared a stale timer-callback pin (should stay 0).
        timerStalePinCleared: 0,
        // maxInflightSeen: peak in-flight winmm_timer callbacks seen at dispatch. With the
        // atomic-execution pin this should stay ~0-1; a climbing value means a residual leak.
        // asyncParkTimer: times the timer thread was ever async-parked (should be 0 — the
        // storm callback has no async thunk; nonzero would mean a new async path appeared).
        // pendRestoreDeferred: dispatch/re-block deferred because a pending async restore
        // exists for the timer thread (each hit = one avoided abandonment/deadlock).
        // notRunning: dispatch skipped because the timer thread was current but not RUNNING
        // (each hit = one avoided callback-slot leak — the root of the 256-slot crash).
        // cbReturnImmediateExit: cycle-slice force-exits after a timer-callback return
        // (see onWinmmTimerCallbackReturned) — should track invoked ~1:1.
        maxInflightSeen: 0, asyncParkTimer: 0, pendRestoreDeferred: 0, notRunning: 0, cbReturnImmediateExit: 0 };
    /** Cached winmm timer-thread metadata — avoids getModule() on every scheduler boundary. */
    private cachedWinmmTimerThreadId = 0;
    private cachedWinmmTimerWakeEvent = 0;
    private cachedWinmmModule: import('../../modules/winmm').WinMM | null = null;
    /** Ring buffer of timer-thread lifecycle events (invoke/asyncPark/restoreQueued/wake/
     *  block/restoreApplied/cbReturn). Instrument for winmm callback-abandonment bugs:
     * on a frozen boot it shows the exact event order around a lost mid-callback context.
     * Surfaced via dbg.timers(). */
    public timerThreadTrace: string[] = [];
    private traceTimerThread(evt: string): void {
        this.timerThreadTrace.push(
            `w${Math.round(performance.now())}/v${Math.round(this.timeService.nowMs())} ${evt}`);
        if (this.timerThreadTrace.length > 128) this.timerThreadTrace.splice(0, 64);
    }
    /** Trace `evt` iff `threadId` is the winmm timer thread (for hooks outside the scheduler). */
    traceTimerEvent(threadId: number, evt: string): void {
        const tid = this.getTimerThreadId();
        if (tid && threadId === tid) this.traceTimerThread(evt);
    }

    noteWinmmTimerCallbackReturn(threadId: number, callbackAddr: number): void {
        const tid = this.getTimerThreadId();
        if (!tid || threadId !== tid || callbackAddr === 0) return;
        const cpu = this.getCpu();
        if (!cpu || !hasFpuSimdDirtyFlag({ cpu })) return;
        this.noteTimerNoFpuProfile(callbackAddr >>> 0, isFpuSimdDirty({ cpu }));
    }

    /** A winmm timer-callback return is NOT a scheduler boundary: after the return stub's
     *  `pop eax; ret` the timer thread lands back on the JMP $ spin loop and v86 honestly
     *  JIT-executes it until the next tick boundary (the async-park failure mode, at
     *  100-200 returns/s — measured in-race on NFSU as 1.8B spin block-execs / 15 s, the
     *  bulk of the timer thread's whole CPU share). Force the cycle slice to end now: the
     *  tick boundary that follows immediately runs tryDispatchTimerThreadCallbacks, which
     *  either invokes the next pending callback or blocks the thread on its wake event
     *  (empty queue). Costs one extra main-loop round-trip per timer callback — noise
     *  against ~500 boundary round-trips/s. */
    onWinmmTimerCallbackReturned(): void {
        this.timerDispatchStats.cbReturnImmediateExit++;
        preemptionManager.requestImmediateExit();
    }
    /** Idle-pump activity — how many wall-paced idle pumps ran and
     *  how many WINMM timers they fired (the storm fires WINMM timers from the idle
     *  pump at wall-rate). lastNextFireInMs = ms to next timer at the last idle poll. */
    public idlePumpStats = { pumps: 0, winmmFires: 0, lastNextFireInMs: 0 };
    /** Sole-runnable Sleep virtual-time credits (see creditVirtualTimeForSoleRunnableSleep). */
    public soleRunnableSleepStats = { credits: 0, msCredited: 0 };
    /** Which sleepWithContext branch handled non-zero Sleep (diagnostics). */
    public sleepPathStats = { soleRunnableYield: 0, blockedWait: 0 };
    /** Round-trip characterisation (block-chaining ROI investigation).
     *  Splits *why* the scheduler returns to JS main_loop so we can tell honest-quantum exits
     *  (irrecoverable) from urgent-exits / self-reschedules (potentially recoverable):
     *  - ticks: tick_hooks_before calls (≈ do_many_cycles round-trips).
     *  - urgentTicks: ticks where the scheduled thread is WAITING → cycle_limit=0 (the budgetExit
     *    proxy: a chainable edge in its spin sees limit==0 and bails). Honest 1ms-quantum exits are
     *    the complement (urgentExit=false runs that reach ~100K instr).
     *  - urgentNoReady: urgentTicks where runQueue is empty → we're resuming a WAITING thread with
     *    NOTHING else READY → should have idle-slept instead. Pure recoverable waste (case (c)).
     *  - selfReschedule: performSwitch picked the same thread back (self-restore fast path) → the
     *    round-trip produced no switch. Recoverable waste.
     *  - realSwitch: performSwitch switched to a different thread (legitimate). noRunnable: nothing. */
    public roundTripStats = { ticks: 0, urgentTicks: 0, urgentNoReady: 0, selfReschedule: 0, realSwitch: 0, noRunnable: 0 };
    /** Suspend-vs-wait interaction census. Every counter sits on a COLD branch (a suspend that
     *  targets a waiter, a wake that lands on a suspended thread) — never on the ~1.4M/s
     *  Suspend/Resume spin itself — so it costs nothing and makes an otherwise invisible,
     *  non-deterministic class observable: `suspendOnWaiting` is the only input the
     *  orthogonality rules change, so a zero there means a title cannot be affected by them.
     *  Surfaced in the harness `threads` state (report(), state(["threads"])). */
    public suspendWaitStats = {
        suspendOnWaiting: 0, suspendOnAsyncPark: 0, suspendRefused: 0,
        wakeWhileSuspended: 0, skippedSuspendedWaiter: 0,
        reevalOnResume: 0, reevalSatisfied: 0,
    };
    /** Per-thread wall-clock attribution: ms of worker time spent while each thread was
     *  the CURRENT thread (guest execution + its thunks' JS time). Accumulated on every
     *  performSwitch entry — the single switch primitive — so it covers all switch paths.
     *  Read via getThreadCpuMs(); answers "which guest thread consumes the worker" without
     *  the EIP-sampler's yield-point bias. */
    private threadCpuMs = new Map<number, number>();
    private threadCpuMarkMs = 0;
    /** Per-thread retired guest instructions, folded at the same points as threadCpuMs.
     *  Wall time says which thread holds the worker; this says how much guest WORK each one
     *  does, which a slower host cannot inflate. Totals are doubles fed by 32-bit deltas —
     *  every fold happens well inside one counter wrap. */
    private threadRetiredInsns = new Map<number, number>();
    private threadInsnMark = -1;

    /** Attribute wall time and retired instructions since the last mark to the outgoing current
     *  thread. Wall time is charged only while the engine runs: a yielded or paused worker still
     *  has a current thread, and that thread is not using it. So every stop and every restart
     *  of the engine folds here first. */
    public accumThreadCpu(running = !this.intentionalYield && !System.getInstance().isPaused): void {
        const now = performance.now();
        const cpu = this.getCpu();
        const insns = cpu ? readRetiredInsns(cpu) : -1;
        if (this.currentThreadId !== null) {
            const id = this.currentThreadId;
            const ran = this.bootstrapRan.get(id);
            if (running && this.threadCpuMarkMs > 0) {
                this.threadCpuMs.set(id, (this.threadCpuMs.get(id) ?? 0) + (now - this.threadCpuMarkMs));
                if (ran) ran[0] += now - this.threadCpuMarkMs;
            }
            if (this.threadInsnMark >= 0 && insns >= 0) {
                const delta = (insns - this.threadInsnMark) >>> 0;
                this.threadRetiredInsns.set(id, (this.threadRetiredInsns.get(id) ?? 0) + delta);
                if (ran) ran[1] += delta;
            }
        }
        this.threadCpuMarkMs = now;
        this.threadInsnMark = insns;
    }

    /** Snapshot of per-thread worker-time attribution (ms, monotonic totals). */
    public getThreadCpuMs(): Record<number, number> {
        this.accumThreadCpu(); // fold in the in-progress slice
        const out: Record<number, number> = {};
        for (const [id, ms] of this.threadCpuMs) out[id] = Math.round(ms * 100) / 100;
        return out;
    }

    /** Snapshot of per-thread retired guest instructions (monotonic totals). */
    public getThreadRetiredInsns(): Record<number, number> {
        this.accumThreadCpu();
        const out: Record<number, number> = {};
        for (const [id, n] of this.threadRetiredInsns) out[id] = n;
        return out;
    }
    public fpuSwitchStats = {
        saves: 0,
        savesSkippedClean: 0,
        savesDirty: 0,
        savesNoDirtyFlag: 0,
        savesNoCachedState: 0,
        restores: 0,
        restoresSkippedOwner: 0,
        restoresNoState: 0,
        timerNoFpuWarmupClean: 0,
        timerNoFpuDirty: 0,
        timerNoFpuEligible: 0,
        timerNoFpuRestoreSkipped: 0,
        timerNoFpuBorrowedSave: 0,
        timerNoFpuDisabled: 0,
    };
    private fpuLiveOwnerThreadId: number | null = null;
    private readonly timerNoFpuWarmupCleanRequired = 16;
    private readonly timerNoFpuProfiles = new Map<number, TimerNoFpuProfile>();
    private timerFpuRestoreSkipPending: TimerFpuBorrow | null = null;
    private timerFpuBorrowActive: TimerFpuBorrow | null = null;
    /** Called from tick_hooks_before with the urgentExit decision (current thread WAITING). */
    public noteRoundTripTick(urgentExit: boolean): void {
        this.roundTripStats.ticks++;
        if (urgentExit) {
            this.roundTripStats.urgentTicks++;
            if (this.runQueue.length === 0) this.roundTripStats.urgentNoReady++;
        }
    }
    private callbackStubBase = 0;
    private callbackStubEnd = 0;

    // One-way callbacks to ThunkDispatcher
    public onThreadSwitchCallback: ((oldId: number, newId: number) => void) | null = null;
    public onThreadTerminated: ((threadId: number) => void) | null = null;
    /** Called at tick/thunk boundaries to process pending async restores.
     *  Returns true if a restore was applied (CPU state modified). */
    public onPollAsyncRestores: ((cpu: V86Cpu, source?: string) => boolean) | null = null;
    public onHasPendingAsyncRestores: (() => boolean) | null = null;
    /** GetMessage's promise parks as ASYNC_THUNK, but its queue can be woken by a USER timer. */
    public onHasMessageWaiters: (() => boolean) | null = null;
    /** True when the thread owns a live suspended-thunk frame (a JS-driven pump like
     *  DialogBoxParamA). Lets the spin-loop safety net park such a thread WAITING between
     *  pump callbacks — the pump's next invokeCallback wakes it via
     *  wakeCurrentThreadForCallbackDispatch, so the park has a guaranteed wake source. */
    public onThreadOwnsSuspendedFrame: ((threadId: number) => boolean) | null = null;
    /** Fired once when a thread spins at PF_HALT_TARGET (an unhandled guest access
     *  violation parked at the #PF halt stub). The host turns this into a clean
     *  process crash instead of an infinite scheduler-monopolizing spin. */
    public onUnhandledGuestFault: ((threadId: number, eip: number) => void) | null = null;
    private unhandledFaultFired = false;
    private mainThreadId = 0;

    // Switch request flag
    private switchRequested = false;

    /** Wall-clock bound on the callback pin's power to defer a switch (below). */
    private static readonly PIN_STARVATION_MAX_MS = 8;
    /** When the pin first refused a switch with peers already queued (0 = not deferring). */
    private pinDeferSinceMs = 0;
    private pinDeferThreadId = 0;
    private pinDeferCount = 0;
    public pinStarvationForced = 0;
    /** Virtual ms of the last balance-set pass (see balanceSetScan). */
    private lastBalanceScanMs = 0;
    private switchMode = SwitchMode.NONE;
    /** When the running thread got the CPU, on both quantum clocks (WAKE_PREEMPT_QUANTUM_SHARE). */
    private stintStartMs = 0;
    private stintStartInsn = 0;
    /** A boosted thread waits for the running one to use up its share. */
    private wakePreemptPending = false;
    /** Minimum current priority pickNextRunnable may hand the CPU to (performSwitch sets it). */
    private dispatchFloor = 0;
    private processPriorityClass = NORMAL_PRIORITY_CLASS;
    /** `kept` counts switch requests a RUNNING thread survived because nothing ready was eligible;
     *  keptBy/keptAt name the thread and the guest EIP (bounded) — the poller holding the CPU. */
    public readonly dispatchStats = {
        kept: 0, preemptsRefused: 0, preemptsDeferred: 0, unwaitBoosts: 0, decays: 0,
        keptBy: {} as Record<number, number>, keptAt: new Map<number, number>(),
    };
    public readonly starvationStats = { scans: 0, boosts: 0, expired: 0 };
    /** Why the last tick boundary did NOT switch. Numeric so the hot path stays a store.
     *  1=asyncRestore 2=timerThread 3=yieldPending 4=allBlockedOrSpin 5=switched
     *  6=pinDefer 7=quantumNotExpired 8=nonPreemptible 9=criticalDefer 10=noRunQueue */
    lastTickExit = 0;

    /**
     * Does the callback pin justify skipping THIS switch?
     *
     * The pin exists so a JS-invoked guest callback (WndProc, EnumWindows, …) is not
     * preempted mid-chain. It was never meant to stop OTHER threads: on Windows a
     * synchronous callback runs on the calling thread, it does not make the machine
     * single-threaded. UE1 runs its whole engine tick inside DispatchMessage, so the pin
     * is held for the entire frame — and when guest code inside that callback waits on a
     * peer (Core.dll's `while(lock) Sleep(0)` spinlock), deferring forever is a deadlock:
     * the holder can never be scheduled to release it. Observed on Harry Potter CoS as a
     * hard freeze with runQueue=[3,2] and ZERO context switches.
     *
     * So the deferral is BOUNDED, the same shape as the non-preemptible-stub valve below:
     * a fast callback (microseconds) is never split, while a callback that starves queued
     * peers past PIN_STARVATION_MAX_MS loses the privilege. The switch is safe at this
     * point for the same reason it is safe for a pinned thread that blocked — per-thread
     * context and the frame's own thread-keyed bookkeeping survive the round trip.
     */
    private pinDefersSwitch(current: Thread): boolean {
        if (current.kernelPinCount <= 0 || current.state !== ThreadState.RUNNING) {
            this.pinDeferSinceMs = 0;
            this.pinDeferCount = 0;
            return false;
        }
        const now = performance.now();
        if (this.pinDeferSinceMs === 0 || this.pinDeferThreadId !== current.id) {
            this.pinDeferSinceMs = now;
            this.pinDeferThreadId = current.id;
            this.pinDeferCount = 1;
            return true;
        }
        this.pinDeferCount++;
        if (now - this.pinDeferSinceMs < Scheduler.PIN_STARVATION_MAX_MS) return true;

        Logger.warn(LogCategory.THREAD,
            `PIN_STARVATION: T${current.id} held the callback pin for ` +
            `${(now - this.pinDeferSinceMs).toFixed(1)}ms over ${this.pinDeferCount} deferred switches ` +
            `while ${this.runQueue.length} thread(s) were READY — forcing the switch`);
        this.pinStarvationForced++;
        this.pinDeferSinceMs = 0;
        this.pinDeferCount = 0;
        this.switchMode = SwitchMode.ANY;
        // REQUEST the switch, don't merely permit it. The caller's next test is
        // `switchRequested || quantumExpired`, so returning false alone does nothing on a
        // tick where the quantum has not expired — and this window has just been reset, so
        // the pin defers for another full PIN_STARVATION_MAX_MS. A thread holding the pin
        // continuously (a guest spin-wait inside a callback) then starves READY peers
        // forever while this counter happily ticks up: the bound fires and nothing moves.
        // Observed on HP CoS's boot — pinStarvationForced climbing ~28/5s with realSwitch
        // frozen and window.dll READY the whole time.
        this.switchRequested = true;
        return false;
    }

    /** New threads run until their first blocking wait so SetEvent cannot be missed. */
    private bootstrapUntilFirstWait = new Set<number>();
    private bootstrapRan = new Map<number, [number, number]>();

    // Yield-to-host (duration in ms, consumed by tick boundary)
    private yieldToHostMs = 0;
    public intentionalYield = false;

    // Yield-to-host source telemetry: which call path (Sleep(0), WaitForObject,
    // all-threads-blocked, spin-loop safety net, …) accounts for the worker idle.
    // This is the idle-attribution instrument — the worker idle is yieldToHost time,
    // and this map says WHY we yield. Always-on; one Map.get/set per yield.
    private pendingYieldSource = "req";
    private yieldStats = new Map<string, { count: number; totalMs: number; reqMs: number; maxMs: number }>();
    private yieldStatsSince = performance.now();

    private recordYield(source: string, actualMs: number, requestedMs: number): void {
        let s = this.yieldStats.get(source);
        if (!s) { s = { count: 0, totalMs: 0, reqMs: 0, maxMs: 0 }; this.yieldStats.set(source, s); }
        s.count++;
        s.totalMs += actualMs;
        s.reqMs += requestedMs;
        if (actualMs > s.maxMs) s.maxMs = actualMs;
    }

    /** Idle-attribution report: yieldToHost wall-clock grouped by source. */
    getYieldReport(): ReturnType<typeof buildYieldReport> {
        return buildYieldReport(this.yieldStats, this.yieldStatsSince);
    }

    /** The same counters as numbers to subtract: a window is the difference of two of these. */
    snapshotYieldStats(): Map<string, { count: number; totalMs: number }> {
        return new Map([...this.yieldStats].map(([source, s]) => [source, { count: s.count, totalMs: s.totalMs }]));
    }

    resetYieldStats(): void {
        this.yieldStats.clear();
        this.yieldStatsSince = performance.now();
    }

    // Deadlock detection
    private lastDeadlockCheckMs = 0;

    // Wall-clock anchor for advancing virtual time while fully idle (v86 stopped).
    // 0 = not currently idle; set on first idle poll, advanced incrementally after.
    private idleAnchorWallMs = 0;

    // Critical section owner tracking
    private criticalSectionOwners = new Map<number, number>();
    private csLockSemaphores = new Map<number, number>();

    // ── TEMP DIAGNOSTIC (crash-hunt): watch a guest doubly-linked-list head across
    // context switches. Set via setDebugHeadWatch() from the harness. On every
    // performSwitch we snapshot head[addr]; we log when we switch AWAY from a thread
    // whose resume EIP is inside the list-mutation function [loEip,hiEip) (i.e. we
    // interrupted a splice), or whenever the head reads 0 (the torn state that faults
    // the walker). This discriminates: (A) head goes 0 while ONE thread owns the whole
    // window = exclusion hole; (B) head torn at a switch-out mid-splice = the switch
    // itself corrupted the in-flight mutation. Remove once root-caused.
    private debugHeadWatch: { headAddr: number; loEip: number; hiEip: number } | null = null;
    debugHeadWatchLog: string[] = [];              // switch-time events (read via RPC headWatchDump)
    debugHeadZeroSnaps: string[] = [];             // per-tick "head flipped to 0" snapshots (the writer)
    private debugHeadWatchPrevHead = -1;           // last per-tick head sample (detect the 0-flip edge)
    setDebugHeadWatch(headAddr: number, loEip: number, hiEip: number): void {
        this.debugHeadWatch = headAddr ? { headAddr: headAddr >>> 0, loEip: loEip >>> 0, hiEip: hiEip >>> 0 } : null;
        this.debugHeadWatchLog = [];
        this.debugHeadZeroSnaps = [];
        this.debugHeadWatchPrevHead = -1;
    }
    getDebugHeadWatchLog(): string[] { return this.debugHeadWatchLog; }
    getDebugHeadZeroSnaps(): string[] { return this.debugHeadZeroSnaps; }

    private debugWordWatchAddr = 0;
    private debugWordWatchPrev = -1;
    private debugWordWatchLog: string[] = [];
    setDebugWordWatch(addr: number): void {
        this.debugWordWatchAddr = addr >>> 0;
        this.debugWordWatchPrev = -1;
        this.debugWordWatchLog = [];
    }
    getDebugWordWatchLog(): string[] { return this.debugWordWatchLog; }

    private sampleDebugWordWatch(cpu: V86Cpu): void {
        if (!this.debugWordWatchAddr) return;
        const value = (Mem.readUint32(this.debugWordWatchAddr) ?? 0) >>> 0;
        if (value === this.debugWordWatchPrev) return;
        const prev = this.debugWordWatchPrev;
        this.debugWordWatchPrev = value;
        const eip = readEip(cpu);
        const entry = `0x${(prev >>> 0).toString(16)}->0x${value.toString(16)} ` +
            `T${this.currentThreadId ?? 0}@0x${eip.toString(16)} insn=${this.retiredInsns(cpu) >>> 0}`;
        if (this.debugWordWatchLog.length < 4096) this.debugWordWatchLog.push(entry);
        else {
            this.debugWordWatchLog.copyWithin(0, 1);
            this.debugWordWatchLog[4095] = entry;
        }
    }

    /** Per-tick head sample: record the EDGE where the guest list head flips to/from 0.
     *  The current thread + live EIP at the flip-to-0 IS the corrupting writer. Cheap
     *  (one dword read per ~100k-insn tick). Called at the TOP of preemptAtTickBoundary. */
    private sampleDebugHeadWatch(cpu: V86Cpu): void {
        if (!this.debugHeadWatch) return;
        const head = (Mem.readUint32(this.debugHeadWatch.headAddr) ?? 0) >>> 0;
        if (head === this.debugHeadWatchPrevHead) return;
        const prev = this.debugHeadWatchPrevHead;
        this.debugHeadWatchPrevHead = head;
        if ((head === 0 || prev === 0) && this.debugHeadZeroSnaps.length < 2000) {
            const eip = readEip(cpu);
            this.debugHeadZeroSnaps.push(
                `head 0x${(prev >>> 0).toString(16)}->0x${head.toString(16)} ` +
                `cur=T${this.currentThreadId ?? 0}@0x${eip.toString(16)} insn=${this.retiredInsns(cpu) >>> 0}`);
        }
    }

    // Deferred thread reaping — terminated threads stay until their stack is released
    // (GetExitCodeThread / WaitForSingleObject answer from the kernel object after that).
    private reapQueue: Array<{ threadId: number }> = [];
    private reapHead = 0;
    /** Terminated threads whose stack a canReleaseStack gate still held — retried per pass. */
    private reapRetryQueue: number[] = [];
    private lastReapCheckMs = 0;
    private static readonly REAP_THROTTLE_MS = 250;

    // Sub-ms yields: one host task in flight at a time (see postHostTask)
    private yieldPortResolve: (() => void) | null = null;
    // In-flight setTimeout-based idle yield (allBlocked etc.) — tracked so an async
    // thunk completion can resume it early instead of waiting out the ~50ms timer.
    private idleYieldTimer: ReturnType<typeof setTimeout> | null = null;
    private idleYieldResume: (() => void) | null = null;
    private idleYieldResumeActive = false;

    // Critical runtime isolation (SEH dispatch, etc.)
    private activeCriticalRuntime: { section: CriticalRuntimeSection; ownerThreadId: number; generation: number } | null = null;
    private transientExecRanges = new Map<TransientExecRangeKind, { base: number; end: number }>();
    // Non-preemptible THUNK_CODE critical sections (inline heap/CRT slab stubs). While a
    // guest thread's EIP is inside one of these straight-line stubs, preemptAtTickBoundary
    // defers the switch so two threads can't interleave a non-atomic free-list pop/push/bump
    // → "two owners, one block" (D2 Fog/Storm corruption). Faithful single-core analogue of
    // RtlAllocateHeap's per-heap serialization. Bounded: the stub is ~tens of instrs ≪ 1 quantum.
    private nonPreemptibleRanges: Array<{ base: number; end: number; lockable: boolean }> = [];
    private nonPreemptibleDeferCount = 0;
    private nonPreemptibleDeferEip = 0;
    private nonPreemptibleConsecutive = 0;
    private sehDeferredSwitchCount = 0;
    private sehDeniedRestoreCount = 0;
    private sehUnbalancedExitCount = 0;
    /** Forensic ring for the async park/restore path. Entries are either a formatted line
     *  (the rare, interesting events) or a compact record the hot context-switch path pushes
     *  WITHOUT formatting: performSwitch runs tens of thousands of times a second on an engine
     *  that hands the CPU back and forth (Discworld Noir: ~37k/s), and building five template
     *  strings plus a performance.now() per switch cost more than the switch. Formatted on read
     *  (getAsyncRestoreTrace / the dumps), which is where a human is the only consumer. */
    private readonly asyncRestoreTrace: Array<string | SwitchTraceRecord> = [];
    /** Ordering stamp for the compact records — a clock read per switch is what this avoids. */
    private asyncTraceSeq = 0;

    constructor(config: Partial<SchedulerConfig> = {}) {
        this.config = { ...DEFAULT_SCHEDULER_CONFIG, ...config };
        this.timerWheel.bind(TimerKind.SLEEP_TIMEOUT, (tid) => this.onWaitTimeout(tid));
        hypercallDataManager.setQuitPendingProbe(() => this.hasPendingQuit());
    }

    private readonly onYieldTask = (): void => {
        const resolve = this.yieldPortResolve;
        if (resolve) {
            this.yieldPortResolve = null;
            resolve();
        }
    };

    // ═══════════════════════════════════════════════════════════════════════
    // Initialization
    // ═══════════════════════════════════════════════════════════════════════

    initialize(process: Process): void {
        this.process = process;
        this.writeThreadExitStub();

        // Parked-stack write guard (stack-write-guard.ts): expose every non-running
        // thread's LIVE stack range [savedEsp+4, stackTop) so machinery write-sites can
        // tripwire the "corruption planted into a parked thread's stack" class at write
        // time (0x7c07 escape family). Zero-alloc visitor over the thread table; threads
        // on fiber/alt stacks (ESP outside the registered range) get a 64K window above
        // the saved ESP instead.
        setParkedStackProvider((visit) => {
            for (const t of this.threads.values()) {
                if (t.id === this.currentThreadId) continue;
                if (t.state === ThreadState.RUNNING || t.state === ThreadState.TERMINATED
                    || t.state === ThreadState.CREATED) continue;
                const ctx = t.context;
                if (!ctx) continue;
                const esp = ctx.esp >>> 0;
                if (!esp) continue;
                let top = t.stackTop >>> 0;
                if (!(esp >= (t.stackBase >>> 0) && esp < top)) top = (esp + 0x10000) >>> 0;
                const lo = (esp + 4) >>> 0;
                if (lo < top && visit(t.id, lo, top, esp, THREAD_STATE_NAMES[t.state])) return;
            }
        }, () => this.currentThreadId ?? -1);

        // Relaxed-FPU is a global tag convention over the SHARED x87 register file, so a
        // live mode toggle must re-encode every thread's SAVED snapshot too — the wasm
        // set_relaxed_fpu export reaches only the live registers. Includes the running
        // thread's cached lastFpuState: a clean dirty-bit save promotes it to ctx.fpu
        // without re-snapshotting.
        preemptionManager.setSavedFpuStateProvider((visit) => {
            for (const t of this.threads.values()) {
                if (t.context?.fpu) visit(t.context.fpu);
                if (t.lastFpuState) visit(t.lastFpuState);
            }
        });

        if (process.memory) {
            this.tebManager.initProcess(() => process.getCurrentMemory(), process.memory);
        }

        // Read thunk region bounds from dispatcher
        const dispatcher = process.dispatcher;
        if (dispatcher) {
            const thunkMemMgr = (dispatcher as any).thunkMemoryManager;
            if (thunkMemMgr) {
                const regions = thunkMemMgr.getRegions();
                this.thunkStubBase = regions.thunkGeneratorBase;
                this.thunkStubEnd = regions.thunkGeneratorBase + regions.thunkGeneratorSize;
                this.spinLoopBase = regions.spinLoopAddress;
                this.spinLoopEnd = regions.spinLoopAddress + regions.spinLoopSize;
                this.parkEipArmed = false; // (re)arm lazily at the first tick boundary — wasm
                // exports are not reliably wired yet at initialize() time (a silent miss here
                // costs 2× FPS: the cycle loop keeps honestly executing JMP $ slice tails).
                this.callbackStubBase = regions.callbackStubPoolBase ?? 0;
                this.callbackStubEnd = regions.callbackStubPoolBase
                    ? regions.callbackStubPoolBase + (regions.callbackStubPoolSize ?? 0)
                    : 0;
            }
        }

        this.ensureMainThread();
    }

    setMainStackInfo(stackPointer: number, stackSize: number): void {
        this.mainStackTop = stackPointer;
        this.mainStackBase = stackPointer - stackSize;
    }

    captureState(ref: (obj: unknown, where: string) => number): SchedulerState {
        this.recallAwayThread();
        this.syncObjects.syncFromMirrors();
        this.accumThreadCpu();
        const threads: SavedThread[] = [];
        for (const t of this.threads.values()) {
            if (this.activeOwnedApcs.get(t.id)?.size) throw new Error(`thread ${t.id}: an APC callback is running`);
            if (t.apcQueue.some(a => a.lifetime)) throw new Error(`thread ${t.id}: an APC carries host lifetime hooks`);
            threads.push({
                id: t.id, handle: t.handle, state: t.state,
                kernelObject: t.kernelObject ? ref(t.kernelObject, `thread ${t.id} kernel object`) : -1,
                context: t.context ? { ...t.context } : null,
                lastFpuState: t.lastFpuState ?? null, lastSimdState: t.lastSimdState ?? null,
                stackBase: t.stackBase, stackSize: t.stackSize, stackTop: t.stackTop,
                startAddress: t.startAddress, parameter: t.parameter,
                waitInfo: t.waitInfo ? { ...t.waitInfo } : null,
                exitCode: t.exitCode, tlsValues: [...t.tlsValues], lastError: t.lastError,
                suspendCount: t.suspendCount, priority: t.priority, backgroundMode: t.backgroundMode ?? false, affinity: t.affinity ?? 0,
                tebAddress: t.tebAddress, kernelPinCount: t.kernelPinCount,
                apcQueue: t.apcQueue.map(a => ({ routine: a.routine, arg0: a.arg0, arg1: a.arg1, arg2: a.arg2, arg3: a.arg3 ?? null, kind: a.kind })),
                quitPosted: t.quitPosted, quitExitCode: t.quitExitCode, asyncParkGeneration: t.asyncParkGeneration,
                dllNotify: t.dllNotify ?? DllNotifyPhase.NONE,
            } satisfies SavedThread);
        }
        return {
            threads,
            currentThreadId: this.currentThreadId,
            nextThreadId: this.nextThreadId,
            mainThreadId: this.mainThreadId,
            runQueue: [...this.runQueue],
            bootstrapUntilFirstWait: [...this.bootstrapUntilFirstWait],
            bootstrapRan: [...this.bootstrapRan].map(([id, [ms, insns]]) => [id, ms, insns]),
            tlsSlots: [...this.tlsSlots],
            nextTlsIndex: this.nextTlsIndex,
            criticalSectionOwners: [...this.criticalSectionOwners],
            csLockSemaphores: [...this.csLockSemaphores],
            stackPool: [...this.stackPool].map(([size, bases]) => [size, [...bases]]),
            stackBytesPooled: this.stackBytesPooled,
            stackBytesReserved: this.stackBytesReserved,
            ownedStackBases: [...this.ownedStackBases],
            mainStack: [this.mainStackBase, this.mainStackTop, this.imageStackReserve],
            threadExitStubAddr: this.threadExitStubAddr,
            apcDispatchStub: this.apcDispatchStub,
            apcDispatchGeneration: this.apcDispatchGeneration,
            alertedWaitResults: [...this.alertedWaitResults],
            reapQueue: this.reapQueue.slice(this.reapHead).map(r => r.threadId),
            reapRetryQueue: [...this.reapRetryQueue],
            teb: this.tebManager.captureState(),
            sync: this.syncObjects.captureState(),
            dllNotify: this.dllNotify.captureState(),
            threadStartStubAddr: this.threadStartStubAddr,
            processAffinity: this.processAffinity,
        };
    }

    restoreState(state: SchedulerState, object: (ref: number) => unknown): void {
        this.threads.clear();
        this.stackSpanIndex = null;
        this.waitEngine.reset();
        const insn = this.readInsnCounterForRestore();
        for (const saved of state.threads) {
            const t: Thread = {
                kernelObject: saved.kernelObject >= 0 ? object(saved.kernelObject) as KernelThreadObject : undefined,
                id: saved.id, handle: saved.handle, state: saved.state,
                context: saved.context ? { ...saved.context } : null,
                lastFpuState: saved.lastFpuState ?? undefined, lastSimdState: saved.lastSimdState ?? undefined,
                stackBase: saved.stackBase, stackSize: saved.stackSize, stackTop: saved.stackTop,
                startAddress: saved.startAddress, parameter: saved.parameter,
                waitInfo: saved.waitInfo ? { ...saved.waitInfo } : null,
                exitCode: saved.exitCode, tlsValues: new Map(saved.tlsValues.map(([k, v]) => [k, v])),
                lastError: saved.lastError, suspendCount: saved.suspendCount, priority: saved.priority,
                backgroundMode: saved.backgroundMode || undefined, affinity: saved.affinity || undefined,
                lastSwitchTime: performance.now(), lastSwitchInsn: insn,
                tebAddress: saved.tebAddress, kernelPinCount: saved.kernelPinCount,
                apcQueue: saved.apcQueue.map(a => ({ routine: a.routine, arg0: a.arg0, arg1: a.arg1, arg2: a.arg2, arg3: a.arg3 ?? undefined, kind: a.kind })),
                quitPosted: saved.quitPosted, quitExitCode: saved.quitExitCode, asyncParkGeneration: saved.asyncParkGeneration,
                dllNotify: saved.dllNotify ?? DllNotifyPhase.NONE,
            };
            this.threads.set(t.id, t);
        }
        this.currentThreadId = state.currentThreadId;
        this.nextThreadId = state.nextThreadId;
        this.mainThreadId = state.mainThreadId;
        this.runQueue = [...state.runQueue];
        this.publishRunnablePeers();
        this.bootstrapUntilFirstWait = new Set(state.bootstrapUntilFirstWait);
        this.bootstrapRan = new Map(state.bootstrapUntilFirstWait.map(id => [id, [0, 0]]));
        for (const [id, ms, insns] of state.bootstrapRan ?? []) if (this.bootstrapRan.has(id)) this.bootstrapRan.set(id, [ms, insns]);
        this.threadCpuMarkMs = 0;
        this.threadInsnMark = -1;
        this.tlsSlots = new Set(state.tlsSlots);
        this.nextTlsIndex = state.nextTlsIndex;
        this.criticalSectionOwners = new Map(state.criticalSectionOwners.map(([a, t]) => [a, t]));
        this.csLockSemaphores = new Map(state.csLockSemaphores.map(([a, h]) => [a, h]));
        this.stackPool = new Map(state.stackPool.map(([size, bases]) => [size, [...bases]]));
        this.stackBytesPooled = state.stackBytesPooled;
        this.stackBytesReserved = state.stackBytesReserved;
        this.ownedStackBases = new Set(state.ownedStackBases);
        [this.mainStackBase, this.mainStackTop, this.imageStackReserve] = state.mainStack;
        this.threadExitStubAddr = state.threadExitStubAddr;
        this.apcDispatchStub = state.apcDispatchStub;
        this.apcDispatchGeneration = state.apcDispatchGeneration;
        this.alertedWaitResults.clear();
        for (const [t, r] of state.alertedWaitResults) this.alertedWaitResults.set(t, r);
        this.reapQueue = state.reapQueue.map(threadId => ({ threadId }));
        this.reapHead = 0;
        this.reapRetryQueue = [...state.reapRetryQueue];
        this.tebManager.restoreState(state.teb);
        this.syncObjects.restoreState(state.sync);
        this.dllNotify.restoreState(state.dllNotify);
        this.threadStartStubAddr = state.threadStartStubAddr ?? 0;
        this.processAffinity = state.processAffinity ?? 0;
        this.loaderWaiters = 0;
        for (const t of this.threads.values()) if ((t.dllNotify ?? 0) & DLL_NOTIFY_WAITING) this.loaderWaiters++;
        this.fpuLiveOwnerThreadId = null;
        this.switchRequested = false;
        this.wakePreemptPending = false;
        this.stintStartMs = this.stintStartInsn = 0;
        for (const t of this.threads.values()) {
            if (t.state === ThreadState.WAITING && t.waitInfo) this.waitEngine.registerWait(t);
        }
        // The restored guest may already be about to enter this stub. Its address
        // is saved, but the new worker's dispatcher needs the host handler.
        if (this.apcDispatchStub && this.process) {
            this.registerAlertedApcDispatch(this.process);
        }
    }

    private readInsnCounterForRestore(): number {
        const counter = (this.process?.v86 as { cpu?: { instruction_counter?: Int32Array }; v86?: { cpu?: { instruction_counter?: Int32Array } } } | undefined);
        const c = counter?.cpu?.instruction_counter ?? counter?.v86?.cpu?.instruction_counter;
        return c ? c[0] >>> 0 : 0;
    }

    reset(): void {
        this.recallAwayThread();
        this.assigned = [];
        this.second?.setShared(false);
        this.processAffinity = 0;
        this.lastLoads.clear();
        this.secondChoice = new SecondProcessorChoice();
        this.releaseWwtPark?.();
        this.releaseWwtPark = undefined;
        this.parkEipArmed = false;
        for (const thread of this.threads.values()) {
            this.discardThreadApcs(thread);
            this.resourceProvider.unregisterKernelObject(thread.handle);
        }
        this.syncObjects.reset();
        this.timerWheel.reset();
        this.waitEngine.reset();
        this.callbackCoord.reset();
        this.apcDispatchStub = 0;
        this.apcDispatchGeneration = -1;
        this.alertedWaitResults.clear();
        this.threads.clear();
        this.stackSpanIndex = null;
        this.runQueue = [];
        this.publishRunnablePeers();
        this.currentThreadId = null;
        this.mainThreadId = 0;
        this.nextThreadId = 1;
        this.unhandledFaultFired = false;
        this.tlsSlots.clear();
        this.nextTlsIndex = 0;
        hypercallDataManager.clearTlsSlotsAllocated();
        this.switchRequested = false;
        this.switchMode = SwitchMode.NONE;
        this.wakePreemptPending = false;
        this.stintStartMs = this.stintStartInsn = 0;
        this.lastBalanceScanMs = 0;
        this.processPriorityClass = NORMAL_PRIORITY_CLASS;
        this.bootstrapUntilFirstWait.clear();
        this.bootstrapRan.clear();
        this.idleAnchorWallMs = 0;
        this.criticalSectionOwners.clear();
        this.csLockSemaphores.clear();
        this.reapQueue.length = 0;
        this.reapHead = 0;
        this.lastReapCheckMs = 0;
        // process.reset() rewinds the bump allocator, so every pooled base is about to
        // belong to someone else. Drop the cache; the footprint goes with it.
        this.stackPool.clear();
        this.stackBytesPooled = 0;
        this.stackBytesReserved = 0;
        this.ownedStackBases.clear();
        this.activeCriticalRuntime = null;
        this.transientExecRanges.clear();
        // Stubs are regenerated after reset() (pe-loader re-runs writeHeapSlabStubs), which
        // re-registers the ranges — so drop the stale ones here.
        this.nonPreemptibleRanges.length = 0;
        this.shareRanges();
        this.nonPreemptibleDeferEip = 0;
        this.nonPreemptibleConsecutive = 0;
        this.sehDeferredSwitchCount = 0;
        this.sehDeniedRestoreCount = 0;
        this.sehUnbalancedExitCount = 0;
        this.asyncRestoreTrace.length = 0;
        this.cachedWinmmTimerThreadId = 0;
        this.cachedWinmmTimerWakeEvent = 0;
        this.cachedWinmmModule = null;
        // process.reset() resets the code allocator, so these addresses can be reused.
        this.threadExitStubAddr = 0;
        this.threadStartStubAddr = 0;
        this.dllNotify.reset();
        this.loaderWaiters = 0;
    }

    // ═══════════════════════════════════════════════════════════════════════
    // THE Context Switch Point — called by ThunkDispatcher
    // ═══════════════════════════════════════════════════════════════════════

    /**
     * Unhandled-fault halt: a thread whose unrecoverable #PF found no SEH/UEF
     * handler has its IRET redirected to PF_HALT_TARGET (CLI;HLT;JMP $) and now
     * spins there RUNNING — monopolizing the cooperative scheduler so no other
     * thread runs (a total freeze). On real Windows an unhandled access violation
     * TERMINATES THE PROCESS; mirror that with a clean crash instead of an infinite
     * spin. Fired once; the host stops v86 + tears the process down.
     * PF_HALT_TARGET points at the CLI; the thread then runs CLI;HLT;JMP $-1 and
     * SPINS at the JMP (PF_HALT_TARGET+2), so match the whole 4-byte halt stub.
     * Returns true if the halt fired (the caller must return immediately).
     */
    private handleUnhandledFaultHalt(cpu: V86Cpu, source: string): boolean {
        const eip0 = readEip(cpu);
        if (this.unhandledFaultFired ||
            eip0 < (PF_HALT_TARGET >>> 0) || eip0 > ((PF_HALT_TARGET + 3) >>> 0)) {
            return false;
        }
        this.unhandledFaultFired = true;
        const cur = this.getCurrentThread();
        Logger.error(LogCategory.THREAD,
            `UNHANDLED GUEST FAULT [${source}]: T${cur?.id ?? -1} parked at PF halt stub ` +
            `(0x${eip0.toString(16)}) — unhandled access violation, crashing process ` +
            `(was an infinite scheduler-monopolizing spin)`);
        this.onUnhandledGuestFault?.(cur?.id ?? -1, eip0);
        return true;
    }

    /**
     * v86 retires ~TARGET_INSN_PER_MS instructions per virtual millisecond — the same shared
     * constant the instruction-based virtual-time model uses. Preemption is driven by this
     * RETIRED-INSTRUCTION count, NOT performance.now().
     *
     * Why: a wall-clock quantum makes the preemption point fall on different guest-instruction
     * boundaries on different machines (a fast Mac retires more instructions per wall-ms than a
     * slower PC, and vice-versa), so the moment a thread is switched out — and therefore which
     * JIT block / OUT+RET-N window the switch lands in — is a function of platform speed. That
     * platform-dependent interleaving is the root of the Re-Volt mac wild-ESP/EBP corruption.
     * Measuring the quantum in retired instructions makes the switch point a function of
     * deterministic guest state instead, so Mac and PC switch at the same instruction boundary.
     */
    /** Retired guest instructions (v86 32-bit counter; wraps ~every 42 s at target MIPS, so
     *  callers must use an unsigned `>>> 0` delta over a sub-quantum window). */
    private retiredInsns(cpu: V86Cpu): number {
        if (PROXY_BASELINE.on) return (cpu?.instruction_counter?.[0] ?? 0) >>> 0;
        return readRetiredInsns(cpu);
    }

    /** XP client short-variable quanta use {6, 12, 18}; the foreground separation
     * selects the third entry for every thread in the foreground process, except
     * for the Idle priority class. The background quantum is the configured base. */
    private quantumScale(): number {
        if ((globalThis as { __ntForegroundQuantum?: boolean }).__ntForegroundQuantum !== true ||
            this.processPriorityClass === IDLE_PRIORITY_CLASS || this.legacyDispatch()) return 1;
        return System.getInstance().windowManager.getForegroundHwnd() ? 1 + FOREGROUND_PRIORITY_SEPARATION : 1;
    }

    /** True once `thread` has retired a full quantum's worth of guest instructions since its last
     *  switch. Deterministic — independent of wall-clock and platform speed. */
    private quantumExpired(thread: Thread, cpu: V86Cpu, wallMs = performance.now()): boolean {
        const wallQuantum = (cpu as V86Cpu & { wallClockQuantumMs?: number }).wallClockQuantumMs;
        const scale = this.quantumScale();
        if (wallQuantum !== undefined) return wallMs - thread.lastSwitchTime >= wallQuantum * scale;
        const quantumInsns = (this.config.minQuantumMs * scale * TARGET_INSN_PER_MS) >>> 0;
        if (quantumInsns === 0) return true; // degenerate config → always eligible (matches old <=0 ms)
        const delta = this.insnsSinceSwitch(thread, cpu);
        return delta >= (thread.starvationBoostInsns || quantumInsns);
    }

    private basePri(t: Thread): number {
        return basePriority(this.processPriorityClass, t.priority) ?? 8;
    }

    /** The CURRENT priority dispatch compares: base, a decaying wait boost, or the starvation boost. */
    private effectivePriority(t: Thread): number {
        const base = this.basePri(t);
        if (t.starvationBoostInsns) return Math.max(base, STARVATION_BOOST_PRIORITY);
        return t.dynPriority !== undefined && t.dynPriority > base ? t.dynPriority : base;
    }

    /** Current priority, as NtQueryInformationThread reports it. */
    currentPriorityOf(t: Thread): number {
        return this.effectivePriority(t);
    }

    setProcessPriorityClass(priorityClass: number): void {
        this.processPriorityClass = priorityClass;
        this.forgetAllPriorityMirrors();
    }

    private legacyDispatch(): boolean {
        return (globalThis as { __legacyDispatch?: boolean }).__legacyDispatch === true;
    }

    private setDynPriority(t: Thread, value: number | undefined): void {
        if (t.dynPriority === value) return;
        t.dynPriority = value;
        this.forgetPriorityMirror(t);
    }

    /**
     * KiUnwaitThread's boost: a dynamic-range thread whose wait was satisfied rises to
     * base + increment (+ the foreground separation for a wait on an object), never past 15
     * and never below what it already has.
     */
    private applyUnwaitBoost(t: Thread, increment: number): void {
        if (increment <= 0 || this.legacyDispatch()) return;
        const base = this.basePri(t);
        if (base >= LOW_REALTIME_PRIORITY) return;
        const target = Math.min(LOW_REALTIME_PRIORITY - 1, base + increment + FOREGROUND_PRIORITY_SEPARATION);
        if (target <= this.effectivePriority(t)) return;
        this.setDynPriority(t, target);
        this.dispatchStats.unwaitBoosts++;
    }

    /** The increment the satisfying side of `info` passes to KiUnwaitThread. */
    private unwaitIncrement(info: WaitInfo | null, result: number): number {
        if (!info) return 0;
        if (result === WAIT_TIMEOUT || result === WAIT_IO_COMPLETION) return 0;
        switch (info.reason) {
            case WaitReason.SINGLE_OBJECT:
            case WaitReason.MULTIPLE_OBJECTS: {
                if (info.messageWakeResult !== undefined && result === info.messageWakeResult) return GUI_WAKE_INCREMENT;
                const index = result >= WAIT_ABANDONED && result < WAIT_ABANDONED + 64 ? result - WAIT_ABANDONED : result;
                const kind = (this.resourceProvider.getKernelObject(info.handles[index] ?? 0) as KernelObject | null)?.kind;
                return kind === 'event' || kind === 'semaphore' || kind === 'mutex' ? SYNC_OBJECT_INCREMENT : 0;
            }
            case WaitReason.CRITICAL_SECTION:
            case WaitReason.SRW_LOCK:
                return SYNC_OBJECT_INCREMENT;
            case WaitReason.MESSAGE:
                return GUI_WAKE_INCREMENT;
            case WaitReason.ASYNC_THUNK:
                return ASYNC_COMPLETION_INCREMENT;
            default:
                return 0;
        }
    }

    /** True when a READY thread other than `excludeId` has a current priority >= `floor`. */
    private hasReadyAtOrAbove(floor: number, excludeId: number): boolean {
        for (let i = 0; i < this.runQueue.length; i++) {
            const id = this.runQueue[i];
            if (id === excludeId) continue;
            const t = this.threads.get(id);
            if (this.isRunnable(t) && this.effectivePriority(t) >= floor) return true;
        }
        return false;
    }

    /** KiQuantumEnd: the starvation boost ends with its quantum, a wait boost decays by one,
     *  and the thread starts a fresh quantum whether or not it keeps the CPU. */
    private onQuantumEnd(t: Thread, cpu: V86Cpu): void {
        if (t.starvationBoostInsns) {
            this.chargeStarvationBoost(t, cpu);
            if (!t.starvationBoostInsns) this.setDynPriority(t, undefined);
        } else if (t.dynPriority !== undefined) {
            const next = t.dynPriority - 1;
            this.setDynPriority(t, next > this.basePri(t) ? next : undefined);
            this.dispatchStats.decays++;
        }
        t.lastSwitchInsn = this.retiredInsns(cpu);
        t.lastSwitchTime = performance.now();
    }

    /** The clock ends quanta whether or not anything else is ready: a boosted thread that runs
     *  alone still decays, so it does not hold a stale boost over the next thread readied. */
    private idleQuantumEnd(cpu: V86Cpu): void {
        const current = this.getCurrentThread();
        if (!current || current.state !== ThreadState.RUNNING || this.legacyDispatch()) return;
        if ((current.dynPriority !== undefined || current.starvationBoostInsns) && this.quantumExpired(current, cpu)) {
            this.onQuantumEnd(current, cpu);
        }
    }

    /** A thread became READY: on NT it takes the CPU at once only from a lower-priority thread. */
    requestPreempt(readied: Thread): void {
        if (readied === this.away) return;
        if (this.legacyDispatch()) { this.requestSwitch(); return; }
        const current = this.serving ? this.displaced : this.getCurrentThread();
        const running = !!current && (this.serving || current.state === ThreadState.RUNNING) && current.id !== readied.id;
        if (running && this.effectivePriority(readied) <= this.effectivePriority(current)) {
            this.dispatchStats.preemptsRefused++;
            return;
        }
        if (running && !readied.starvationBoostInsns && this.basePri(readied) <= this.basePri(current) && this.deferWakePreempt()) return;
        this.requestPreemptSwitch();
    }

    private requestPreemptSwitch(): void {
        this.switchRequested = true;
        if (this.switchMode < SwitchMode.PREEMPT) this.switchMode = SwitchMode.PREEMPT;
    }

    /** Milliseconds (of the clock the quantum runs on) before a wait boost may take the CPU. */
    private wakePreemptDelayMs(cpu: V86Cpu): number {
        if ((globalThis as { __noWakePreemptShare?: boolean }).__noWakePreemptShare) return 0;
        const wallQuantum = (cpu as V86Cpu & { wallClockQuantumMs?: number }).wallClockQuantumMs;
        if (wallQuantum !== undefined) return wallQuantum * WAKE_PREEMPT_QUANTUM_SHARE - (performance.now() - this.stintStartMs);
        return this.config.minQuantumMs * WAKE_PREEMPT_QUANTUM_SHARE -
            ((this.retiredInsns(cpu) - this.stintStartInsn) >>> 0) / TARGET_INSN_PER_MS;
    }

    private deferWakePreempt(): boolean {
        const cpu = this.getCpu();
        const delay = cpu ? this.wakePreemptDelayMs(cpu) : 0;
        if (delay <= 0) return false;
        if (!this.wakePreemptPending) {
            this.wakePreemptPending = true;
            // Without this a thread that makes no calls keeps the CPU to the end of its slice.
            (cpu as V86Cpu & { capRunningSlice?(ms: number): void }).capRunningSlice?.(delay);
        }
        this.dispatchStats.preemptsDeferred++;
        return true;
    }

    /** performSwitch looks for a thread above the running one again, so nobody is remembered here. */
    private pollWakePreempt(cpu: V86Cpu): void {
        if (this.wakePreemptDelayMs(cpu) > 0) return;
        this.wakePreemptPending = false;
        this.requestPreemptSwitch();
    }

    /** Yield to any ready thread, whatever its priority. */
    requestSwitchAny(): void {
        this.switchRequested = true;
        this.switchMode = SwitchMode.ANY;
    }

    /**
     * The balance-set manager's anti-starvation pass. Dispatch is by priority, so a thread
     * that never blocks starves every lower-priority READY thread — on NT as well; what
     * bounds the starvation there is this boost, not the quantum. Clocked by virtual time
     * because NT runs it off the clock tick; the boosted quantum, like every quantum, is
     * retired guest instructions.
     */
    private balanceSetScan(now = this.timeService.nowMs()): void {
        if (now - this.lastBalanceScanMs < STARVATION_SCAN_PERIOD_MS) return;
        this.lastBalanceScanMs = now;
        this.starvationStats.scans++;
        const current = this.getCurrentThread();
        const boostInsns = (STARVATION_BOOST_QUANTA * this.config.minQuantumMs * TARGET_INSN_PER_MS) >>> 0;
        let scanned = 0, boosted = 0;
        for (let i = 0; i < this.runQueue.length && scanned < STARVATION_SCAN_COUNT && boosted < STARVATION_BOOST_COUNT; i++) {
            const t = this.threads.get(this.runQueue[i]);
            if (!this.isRunnable(t)) continue;
            scanned++;
            // A thread restored READY from a savestate carries no stamp: its wait starts now.
            if (t.readySinceMs === undefined) { t.readySinceMs = now; continue; }
            if (t.starvationBoostInsns || now - t.readySinceMs < STARVATION_READY_MS) continue;
            if (this.effectivePriority(t) >= STARVATION_BOOST_PRIORITY) continue;
            t.starvationBoostInsns = boostInsns;
            this.forgetPriorityMirror(t);
            boosted++;
            this.starvationStats.boosts++;
            Logger.log(LogCategory.THREAD,
                `STARVATION_BOOST: T${t.id} READY ${Math.round(now - t.readySinceMs)}ms at priority ${t.priority} -> ${STARVATION_BOOST_PRIORITY}`);
            this.requestPreempt(t);
        }
    }

    /** Charge a boosted thread for the slice it just ran; the boost ends when its quantum does. */
    private chargeStarvationBoost(thread: Thread, cpu: V86Cpu): void {
        const left = thread.starvationBoostInsns;
        if (!left) return;
        const used = this.insnsSinceSwitch(thread, cpu);
        if (used >= left) {
            thread.starvationBoostInsns = undefined;
            this.starvationStats.expired++;
        } else {
            thread.starvationBoostInsns = left - used;
        }
    }

    /** Retired guest instructions since `thread`'s last switch, as an unsigned sub-quantum
     *  delta (the v86 counter wraps ~every 42 s, so callers must stay within one quantum). */
    private insnsSinceSwitch(thread: Thread, cpu: V86Cpu): number {
        return (this.retiredInsns(cpu) - (thread.lastSwitchInsn >>> 0)) >>> 0;
    }

    /**
     * Guest instructions the next slice may retire before the earliest pending timer is due,
     * rounded UP to the process's timer resolution; 0 = no timer, no cap. Timers are only
     * polled at a boundary, so without this a thread running pure guest code holds every
     * Sleep(1) for a whole slice even after the app asked for timeBeginPeriod(1). At the NT
     * default (15.6ms) the result always exceeds the normal slice and changes nothing.
     */
    timerSliceBudgetMs(): number {
        const d = this.timerWheel.nextFireIn(this.timeService.nowMs());
        if (!Number.isFinite(d)) return 0;
        const res = this.timeService.timerResolutionMs;
        return Math.max(res, Math.ceil(d / res) * res);
    }

    timerSliceBudgetInsns(): number {
        return Math.ceil(this.timerSliceBudgetMs() * TARGET_INSN_PER_MS);
    }

    /**
     * True once `thread` has retired at least `fraction` of one minimum quantum's worth of
     * guest instructions since its last switch. This is the instruction-based (deterministic,
     * platform-independent) analogue of a `performance.now() - lastSwitchTime >= minQuantumMs`
     * wall-clock gate — used by the ThunkDispatcher time-poll force-switch. Measuring the gate
     * in retired instructions instead of wall-ms keeps the switch point a function of guest
     * state, not host speed (same rationale as quantumExpired / the Re-Volt mac fix).
     *
     * The budget is a FRACTION OF THE QUANTUM, so retuning minQuantumMs retunes every caller
     * with it — a spin-waiter yields at half the quantum whatever that quantum is, which is
     * the intended relation. Callers wanting an absolute latency bound must not use this.
     */
    insnQuantumFraction(thread: Thread, fraction: number): boolean {
        const cpu = this.getCpu();
        if (!cpu) return false;
        const budget = (this.config.minQuantumMs * this.quantumScale() * fraction * TARGET_INSN_PER_MS) >>> 0;
        if (budget === 0) return true;
        return this.insnsSinceSwitch(thread, cpu) >= budget;
    }

    /**
     * Called by ThunkDispatcher on every thunk completion.
     * This is the ONLY place context switches happen.
     */
    onThunkBoundary(cpu: V86Cpu, kind: ThunkBoundaryKind, cleanup: number): void {
        if (!this.process) return;

        // A parked OUT may still execute RET N; keep its redirected stack until the tick boundary.
        if (kind === ThunkBoundaryKind.SPIN_LOOP) return;

        const running = this.currentThreadId !== null ? this.threads.get(this.currentThreadId) : undefined;
        if (running && running.state === ThreadState.RUNNING && !this.legacyDispatch()) {
            running.lastSwitchInsn = (running.lastSwitchInsn - SYSCALL_QUANTUM_CHARGE_INSNS) >>> 0;
            this.stintStartInsn = (this.stintStartInsn - SYSCALL_QUANTUM_CHARGE_INSNS) >>> 0;
        }

        if (this.handleUnhandledFaultHalt(cpu, "onThunkBoundary")) return;
        if (isRecoverableHandlerEip(readEip(cpu))) return;

        // 1. Process pending async restores (highest priority — unblocks spin-loop threads)
        if (this.onPollAsyncRestores?.(cpu, "onThunkBoundary")) return;

        // 2. Poll timers
        const wallMs = this.boundaryAtMs = performance.now();
        const now = this.timeService.nowMs(wallMs);
        this.timerWheel.poll(now);
        this.balanceSetScan(now);

        // 2b. Reap terminated threads (throttled)
        if (now - this.lastReapCheckMs >= Scheduler.REAP_THROTTLE_MS) {
            this.lastReapCheckMs = now;
            this.reapTerminatedThreads();
        }

        // 3a. Dispatch timer thread callback if we ARE the timer thread
        if (this.tryDispatchTimerThreadCallbacks(cpu)) { this.lastTickExit = 2; return; }

        // 3b. Dispatch one queued callback if safe
        this.callbackCoord.dispatchOne();

        // 4. Check quantum expiry → request switch (retired-instruction quantum, not wall-clock)
        if (this.wakePreemptPending) this.pollWakePreempt(cpu);
        if (!this.switchRequested && this.runQueue.length > 0 &&
            !(globalThis as { __noQuantumPreempt?: boolean }).__noQuantumPreempt) {
            const current = this.getCurrentThread();
            if (current && this.quantumExpired(current, cpu, wallMs)) {
                this.requestSwitch();
            }
        } else if (this.runQueue.length === 0) {
            this.idleQuantumEnd(cpu);
        }

        // 5. Perform switch if requested (but respect callback chain pin)
        if (this.switchRequested) {
            const current = this.getCurrentThread();
            // It has a processor of its own: the request is for the thread that the main CPU goes back to.
            if (this.serving && current?.state === ThreadState.RUNNING) return;
            // Pin defers PREEMPTIVE switches mid callback-chain (keeps the callback's
            // stack intact). But a thread that has voluntarily BLOCKED (WAITING) has
            // already yielded the CPU — its peers (e.g. Storm's async-I/O worker that
            // must SetEvent the read-completion event) MUST be allowed to run, or the
            // wait can never complete. Without this, a blocking SFileReadFile inside a
            // pinned WndProc deadlocks: the switch is deferred, WaitForSingleObject's
            // RET resumes guest code on the WAITING thread, and the read returns short
            // → D2 "File Read Error / Archive.cpp:143". Only defer while RUNNING.
            if (current && this.pinDefersSwitch(current)) {
                // Pinned for callback chain — defer preemptive switch until chain completes
                // (bounded: see pinDefersSwitch). Same-thread async restores are handled at
                // step 1 above.
                return;
            }
            if (this.shouldDeferSwitchForCriticalRuntime(cpu, kind)) {
                return;
            }
            this.performSwitch(cpu, kind, cleanup);
            this.switchRequested = false;
            // 5b. If we just switched TO the timer thread, dispatch its callback immediately
            // rather than waiting for the next tick boundary (~5ms latency reduction).
            this.tryDispatchTimerThreadCallbacks(cpu);
        }
    }

    /**
     * Called when entering a thunk (lazy main thread init).
     */
    onThunkEnter(): void {
        if (!this.process) return;
        this.ensureMainThread();
    }

    /**
     * Ensure the main thread has a valid TEB with FS base set.
     * Must be called before game code starts — the CRT prologue does
     * `push fs:[0]; mov fs:[0], esp` to install SEH, which requires
     * FS to point to a valid TEB (otherwise it reads from the null guard page).
     */
    initializeMainThreadTeb(): void {
        if (!this.process) return;
        this.ensureMainThread();
    }

    /**
     * Called from tick_hooks_after — clean instruction boundary.
     */
    preemptAtTickBoundary(cpu: V86Cpu): void {
        if (!this.process) return;

        if (this.debugHeadWatch) this.sampleDebugHeadWatch(cpu); // TEMP crash-hunt
        this.sampleDebugWordWatch(cpu);

        if (this.handleUnhandledFaultHalt(cpu, "preemptAtTickBoundary")) return;
        if (isRecoverableHandlerEip(readEip(cpu))) return;
        this.boundaryAtMs = performance.now();
        this.attendSecondProcessor(cpu);

        // Lazy one-shot: arm the wasm park-exit (see set_park_eip in v86 hypercall.rs).
        // Done here, not in initialize(): wasm exports are not reliably wired that early,
        // and a silent miss costs 2× in-race FPS (measured — the cycle loop honestly
        // executes JMP $ slice tails without it).
        if (!this.parkEipArmed && this.spinLoopBase > 0) {
            const ex = preemptionManager.getWasmExports?.();
            if (ex?.set_wwt_park_exit) {
                this.releaseWwtPark?.();
                this.releaseWwtPark = ex.set_wwt_park_exit(this.spinLoopBase >>> 0);
                this.parkEipArmed = true;
            } else if (ex?.set_park_eip) {
                ex.set_park_eip(this.spinLoopBase >>> 0);
                // E2b safety: indirect-region growth must never pull targets from the
                // thunk/callback/spin bucket (stub pages full of OUT traps → wasm trap
                // when compiled into a guest superblock).
                ex.jit_set_region_exclusion?.(MEM_THUNK_CODE_BASE >>> 0, MEM_ROM_BASE >>> 0);
                this.parkEipArmed = true;
                Logger.log(LogCategory.SYSTEM, `[scheduler] wasm park-exit armed @0x${this.spinLoopBase.toString(16)}`);
            }
        }

        // Spin-residency attribution: each boundary where the current RUNNING thread sits
        // inside the spin-loop page is ~one tick of v86 honestly executing JMP $ (the
        // async-park failure class). The step-6 safety net below only looks when runQueue is EMPTY,
        // so with other threads runnable this is otherwise invisible — measured in-race
        // as 1.8B spin block-execs/15s with zero SAFETY_NET hits. Read via dbg/harness.
        {
            const cur = this.getCurrentThread();
            if (cur && cur.state === ThreadState.RUNNING) {
                const eip = readEip(cpu);
                if (this.spinLoopBase > 0 && eip >= this.spinLoopBase && eip < this.spinLoopEnd) {
                    this.spinBoundaryHits.set(cur.id, (this.spinBoundaryHits.get(cur.id) ?? 0) + 1);
                }
            }
        }

        // 1. Process pending async restores (highest priority — unblocks spin-loop threads)
        if (this.onPollAsyncRestores?.(cpu, "preemptAtTickBoundary")) { this.lastTickExit = 1; return; }

        // 2. Poll timers
        const now = this.timeService.nowMs();
        this.timerWheel.poll(now);
        this.balanceSetScan();

        // 3a. Dispatch timer thread callback if we ARE the timer thread
        if (this.tryDispatchTimerThreadCallbacks(cpu)) return;

        // 3b. Dispatch one queued callback if safe
        this.callbackCoord.dispatchOne();

        // 4. Deadlock detection
        this.detectDeadlock();

        // 5. Handle yield-to-host
        if (this.yieldToHostMs > 0) {
            const ms = this.yieldToHostMs;
            this.yieldToHostMs = 0;
            this.lastTickExit = 3;
            this.yieldToHost(cpu, ms);
            return;
        }

        // 6. Check if all threads are waiting or sole thread stuck at spin loop — yield to browser
        if (this.runQueue.length === 0) {
            const current = this.getCurrentThread();
            if (current && this.leftMainCpu(current)) {
                this.yieldToHost(cpu, this.computeYieldMs(4), "allBlocked");
                return;
            }
            // The current thread has EXITED (TERMINATED, or null after the reaper
            // deleted it) and nothing is runnable. Park the worker instead of letting
            // v86 busy-spin with is_running()===true — a spinning v86 disables the
            // startScheduler restart backstop (it only restarts a *stopped* v86), so a
            // later survivor wake would never be serviced. yieldToHost re-arms that
            // backstop (and wakeEarlyFromIdleYield) so the survivor resumes promptly.
            // (Root of the Re-Volt random hang after a sibling thread terminates.)
            if (!current || current.state === ThreadState.TERMINATED) {
                this.yieldToHost(cpu, this.computeYieldMs(4), "currentExited");
                return;
            }
            // Sole RUNNING thread at spin loop: yield to allow macro-task promises
            // (e.g. GPU readback) to resolve. Without this, v86's microtask chain
            // starves the event loop and async thunk promises never complete.
            //
            // Safety net: the async-thunk parking path is supposed to transition
            // the thread to WAITING (via markThreadAsyncParked). If we find a
            // RUNNING thread at the exact spinLoopBase, someone parked without
            // calling the transition. Retro-mark it when there is a matching
            // pending async restore; otherwise fall back to the 1 ms yield.
            //
            // Strict equality on spinLoopBase — SEH stubs live at +2/+4/+0x200
            // and must keep running, so the wider range check stays yield-only.
            if (current && current.state === ThreadState.RUNNING) {
                const eip = readEip(cpu);
                if (this.spinLoopBase > 0 && eip === this.spinLoopBase) {
                    // A thread that owns a live suspended-thunk frame (dialog pump) lands
                    // here after EVERY intermediate callback return — park it WAITING; the
                    // pump's next invokeCallback / direct-restore is the wake source.
                    // Without this the thread burns a 1 ms host yield per tick boundary
                    // for the dialog's whole lifetime (millions of yields per minute).
                    const ownsFrame = this.onThreadOwnsSuspendedFrame?.(current.id) ?? false;
                    if (!ownsFrame) {
                        this.spinLoopMissedWaitCount++;
                        const nowMs = performance.now();
                        if (nowMs - this.spinLoopLastWarnMs >= 1000) {
                            this.spinLoopLastWarnMs = nowMs;
                            Logger.warn(LogCategory.THREAD,
                                `SAFETY_NET: T${current.id} at spinLoopAddress but state=RUNNING (count=${this.spinLoopMissedWaitCount}) — async park path missed markThreadAsyncParked`);
                        }
                    }
                    if (this.config.asyncHleWaitEnabled &&
                        (ownsFrame || this.onHasPendingAsyncRestores?.())) {
                        if (this.markThreadAsyncParked(current.id, cpu)) {
                            this.yieldToHost(cpu, this.computeYieldMs(4), ownsFrame ? "pumpPark" : "spinLoopPark");
                            return;
                        }
                    }
                    this.lastTickExit = 4;
                    this.yieldToHost(cpu, 1, "spinLoop");
                    return;
                }
                if (this.spinLoopBase > 0 && eip > this.spinLoopBase && eip < this.spinLoopEnd) {
                    // Inside SEH stub range — yield only, never retro-transition.
                    this.yieldToHost(cpu, 1, "spinLoopSEH");
                    return;
                }
            }
        }

        // 7. Check quantum or switchRequested → switch
        if (this.runQueue.length > 0) {
            const current = this.getCurrentThread();
            // The current thread has EXITED (TERMINATED, or null after reap) while a
            // runnable thread is queued — switch to it unconditionally. Without this,
            // the `if (current)` gate below skipped the switch entirely once the dead
            // thread was reaped (currentThreadId still pointed at it → getCurrentThread()
            // null), so a survivor that became READY after a sibling's exit was NEVER
            // scheduled → worker stranded with is_running()===true → 12 s watchdog hang
            // (Re-Volt T3-death). performSwitch already tolerates a null/terminated current.
            if (!current || current.state === ThreadState.TERMINATED) {
                this.switchRequested = false;
                this.performSwitch(cpu, ThunkBoundaryKind.GUEST_CODE, 0);
                this.tryDispatchTimerThreadCallbacks(cpu);
                return;
            }
            // A non-RUNNING current has yielded the CPU and retires 0 instructions at the spin
            // loop, so the retired-instruction quantum below never expires — switch unconditionally
            // (peers are runnable, the parked thread's context is already saved). WAITING: async-
            // parked / blocked: a non-running current must not retain the CPU.
            // READY: the SOLE thread woken WAITING→READY via the wait-engine/timer-wheel path (no
            // async restore) is re-queued but still currentThreadId; with no peer, wakeThread skips
            // requestSwitch() and it's never promoted → frozen at the spin loop with is_running()
            // stuck true. Async-restore wakes are handled at step 1.
            // SUSPENDED: same reasoning — a suspended thread must not be on the CPU at all, and
            // whatever suspended it (a self-suspend, or a peer that suspended it between
            // boundaries) has no other way to take it off.
            if (current.state === ThreadState.WAITING || current.state === ThreadState.READY ||
                current.state === ThreadState.SUSPENDED) {
                this.switchRequested = false;
                this.performSwitch(cpu, ThunkBoundaryKind.GUEST_CODE, 0);
                this.tryDispatchTimerThreadCallbacks(cpu);
                return;
            }
            if (current) {
                // Pin blocks PREEMPTIVE switches during callback chains (EnumTextureFormats,
                // EnumWindows, etc.) to keep the callback's stack intact. Cross-thread async
                // restores are deferred until the chain finishes and releaseFrame unpins the
                // thread. Same-thread async restores (e.g. GetMessage inside a callback) are
                // handled at step 1 (onPollAsyncRestores) which runs before this check.
                // Exception: a thread that voluntarily BLOCKED (WAITING) has yielded the CPU
                // and cannot run — its peers must be allowed to proceed (see onThunkBoundary).
                // The deferral is bounded so a frame-long callback cannot starve them (see
                // pinDefersSwitch).
                if (this.pinDefersSwitch(current)) { this.lastTickExit = 6; return; }
                // Retired-instruction quantum (deterministic), not wall-clock — see quantumExpired().
                // The quantum is measured in RETIRED GUEST INSTRUCTIONS, and a thread sitting
                // on the spin loop's `JMP $` advances cpu.instruction_counter by nothing the
                // scheduler can see — so quantumExpired() is false forever. That is fine for a
                // properly parked thread (WAITING, skipped entirely), but an ORPHAN left
                // RUNNING at the park address (async park that lost its restore) then blocks
                // EVERY switch while peers sit READY: the guest freezes with a non-empty run
                // queue and `lastTickExit=7` on every tick. It is spinning, not working —
                // request the switch so peers run. It stays runnable, so a late restore still
                // resumes it. (HP CoS: froze at the boot splash with window.dll READY.)
                if (this.spinLoopBase > 0 && readEip(cpu) === this.spinLoopBase) {
                    this.requestSwitchAny();
                }
                if (this.wakePreemptPending) this.pollWakePreempt(cpu);
                const quantumExpired = !(globalThis as { __noQuantumPreempt?: boolean }).__noQuantumPreempt &&
                    this.quantumExpired(current, cpu);
                if (!(this.switchRequested || quantumExpired)) this.lastTickExit = 7;
                if (this.switchRequested || quantumExpired) {
                    if (this.shouldDeferSwitchForCriticalRuntime(cpu, ThunkBoundaryKind.GUEST_CODE)) {
                        this.switchRequested = true;
                        return;
                    }
                    // Non-preemptible inline slab-stub critical section: defer the switch so
                    // a guest thread mid free-list pop/push/bump (a non-atomic RMW on shared
                    // slab state) cannot be interleaved by another thread → "two owners, one
                    // block" (D2 Fog/Storm corruption). The stub is straight-line and exits
                    // within a few instructions, so the defer is bounded to the next tick.
                    const eip = readEip(cpu);
                    if (this.isEipNonPreemptible(eip)) {
                        // Safety valve: a straight-line stub leaves the range within a handful
                        // of instructions, so a thread "stuck" at the same EIP across many
                        // deferrals signals a bug — force the switch rather than freeze.
                        if (eip === this.nonPreemptibleDeferEip && this.nonPreemptibleConsecutive >= 256) {
                            Logger.warn(LogCategory.THREAD,
                                `NONPREEMPT_SAFETY: T${current.id} stuck at eip=0x${eip.toString(16)} ` +
                                `in non-preemptible range for ${this.nonPreemptibleConsecutive} defers — forcing switch`);
                            this.nonPreemptibleConsecutive = 0;
                            this.nonPreemptibleDeferEip = 0;
                        } else {
                            this.nonPreemptibleConsecutive = (eip === this.nonPreemptibleDeferEip)
                                ? this.nonPreemptibleConsecutive + 1 : 1;
                            this.nonPreemptibleDeferEip = eip;
                            this.nonPreemptibleDeferCount++;
                            this.switchRequested = true;
                            return;
                        }
                    }
                    this.switchRequested = false;
                    this.lastTickExit = 5;
                    this.performSwitch(cpu, ThunkBoundaryKind.GUEST_CODE, 0);
                    // 7b. If we just switched TO the timer thread, dispatch its callback immediately
                    this.tryDispatchTimerThreadCallbacks(cpu);
                }
            }
        }
    }

    /**
     * Called from onTickHook — WASM hypercall compensation.
     */
    onTickHook(cpu: V86Cpu): void {
        if (this.handleUnhandledFaultHalt(cpu, "onTickHook")) return;
        if (isRecoverableHandlerEip(readEip(cpu))) return;

        // Process pending async restores (highest priority)
        if (this.onPollAsyncRestores?.(cpu, "onTickHook")) return;

        // Timer polling and timeout checks at tick granularity
        const now = this.timeService.nowMs();
        this.timerWheel.poll(now);
    }

    // ═══════════════════════════════════════════════════════════════════════
    // EIP Validation Helpers
    // ═══════════════════════════════════════════════════════════════════════

    /** Returns true if eip is inside the spin loop (async thunk parking spot). */
    isSpinLoopAddress(eip: number): boolean {
        return this.spinLoopBase > 0 && eip >= this.spinLoopBase && eip < this.spinLoopEnd;
    }

    /** True if a thread is READY to run (in the run queue). Used by the idle
     *  scheduler poll to decide whether a stopped v86 must be restarted. */
    hasRunnableThread(): boolean {
        return this.runQueue.length > 0;
    }

    /** True if the current thread is RUNNING **at a valid guest EIP** — it has live guest work, so a
     *  stopped (non-intentional) v86 MUST be restarted to resume it. The current thread is NOT in
     *  runQueue, so hasRunnableThread() misses it: a v86 that exits its cycle loop while a thread is
     *  mid-computation (e.g. DWN's pow-LUT loop in core.dll) with an empty run queue + no pending
     *  restore would otherwise never restart → frozen (the DWN black-screen, masked before by
     *  set_relaxed_fpu(0)).
     *
     *  Note: the EIP gate excludes a thread parked/dormant at the spin loop (e.g. winmm's timer
     *  thread is `createThread(spinLoopAddress)` → it sits at 0x21…0000 doing nothing until triggered).
     *  Restarting v86 for THAT executes the spin-loop/thunk region with an uninitialised context →
     *  guest fault (e.g. Exception 0xee). isValidGuestEip is true only for real guest code (modules/
     *  heap-exec), false for the spin-loop/thunk region — exactly the dormant-vs-working distinction. */
    hasRunningThread(eip: number): boolean {
        const c = this.getCurrentThread();
        return c !== null && c.state === ThreadState.RUNNING &&
            (isValidGuestEip(eip >>> 0) || isRecoverableHandlerEip(eip >>> 0));
    }

    /** Returns true if eip is valid guest code OR inside the spin loop region. */
    private isValidEipForRestore(eip: number): boolean {
        if (isValidGuestEip(eip)) return true;
        if (this.spinLoopBase > 0 && eip >= this.spinLoopBase && eip < this.spinLoopEnd) return true;
        // Stack-based code (SEH unwind trampolines generated by dispatchCxxException)
        const current = this.getCurrentThread();
        if (current && eip >= current.stackBase && eip < current.stackTop) return true;
        return this.isValidRuntimeTransientEip(eip);
    }

    private isValidRuntimeTransientEip(eip: number): boolean {
        for (const range of this.transientExecRanges.values()) {
            if (eip >= range.base && eip < range.end) return true;
        }
        return false;
    }

    private shouldDeferSwitchForCriticalRuntime(cpu: V86Cpu, kind: ThunkBoundaryKind): boolean {
        const rt = this.activeCriticalRuntime;
        if (!rt || rt.section !== 'seh_dispatch') return false;
        const current = this.getCurrentThread();
        if (!current) return false;
        if (current.id !== rt.ownerThreadId) return false;

        // During active SEH dispatch, allow only explicit transient/control boundaries.
        if (kind === ThunkBoundaryKind.GUEST_CODE || kind === ThunkBoundaryKind.THUNK_STUB) {
            const eip = readEip(cpu);
            this.sehDeferredSwitchCount++;
            const kindName = kind === ThunkBoundaryKind.GUEST_CODE ? 'GUEST_CODE' : 'THUNK_STUB';
            Logger.warn(LogCategory.THREAD,
                `SWITCH_DEFERRED_SEH_RUNTIME: kind=${kindName} ` +
                `eip=0x${eip.toString(16)} owner=T${rt.ownerThreadId} gen=${rt.generation}`);
            return true;
        }
        return false;
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Context Save/Restore (inlined from old ContextManager)
    // ═══════════════════════════════════════════════════════════════════════

    private rememberThreadFpuSimdState(thread: Thread | null | undefined, ctx: CpuContext): void {
        if (!thread) return;
        if (ctx.fpu) thread.lastFpuState = ctx.fpu;
        if (ctx.simd) thread.lastSimdState = ctx.simd;
    }

    private ensureContextHasFpuSimdState(thread: Thread, ctx: CpuContext): void {
        if (ctx.fpu && ctx.simd) {
            this.rememberThreadFpuSimdState(thread, ctx);
            return;
        }

        const cpu = this.currentThreadId === thread.id && thread.state === ThreadState.RUNNING ? this.getCpu() : null;
        if (cpu) {
            this.fillContextFpuSimdState(cpu, thread, ctx);
            return;
        }

        ctx.fpu = ctx.fpu ?? thread.lastFpuState ?? createDefaultFpuSnapshot();
        ctx.simd = ctx.simd ?? thread.lastSimdState ?? createDefaultSimdSnapshot();
        this.rememberThreadFpuSimdState(thread, ctx);
    }

    private clearFpuSimdDirtyFlag(cpu: V86Cpu): void {
        clearFpuSimdDirty({ cpu });
    }

    private getTimerNoFpuProfile(callbackAddr: number): TimerNoFpuProfile {
        const addr = callbackAddr >>> 0;
        let profile = this.timerNoFpuProfiles.get(addr);
        if (!profile) {
            profile = { clean: 0, dirty: 0, eligible: false, disabled: false };
            this.timerNoFpuProfiles.set(addr, profile);
        }
        return profile;
    }

    private noteTimerNoFpuProfile(callbackAddr: number, dirty: boolean): void {
        const profile = this.getTimerNoFpuProfile(callbackAddr);
        if (dirty) {
            profile.dirty++;
            this.fpuSwitchStats.timerNoFpuDirty++;
            if (!profile.disabled) {
                profile.disabled = true;
                profile.eligible = false;
                this.fpuSwitchStats.timerNoFpuDisabled++;
                this.traceTimerThread(`noFpu disabled cb=0x${(callbackAddr >>> 0).toString(16)}`);
            }
            return;
        }

        if (profile.disabled) return;
        profile.clean++;
        this.fpuSwitchStats.timerNoFpuWarmupClean++;
        if (!profile.eligible && profile.clean >= this.timerNoFpuWarmupCleanRequired) {
            profile.eligible = true;
            this.fpuSwitchStats.timerNoFpuEligible++;
            this.traceTimerThread(
                `noFpu eligible cb=0x${(callbackAddr >>> 0).toString(16)} clean=${profile.clean}`);
        }
    }

    private isTimerNoFpuEligible(callbackAddr: number): boolean {
        const profile = this.timerNoFpuProfiles.get(callbackAddr >>> 0);
        return !!profile && profile.eligible && !profile.disabled;
    }

    private tryArmTimerNoFpuRestoreSkip(cpu: V86Cpu, thread: Thread, ctx: CpuContext): void {
        this.timerFpuRestoreSkipPending = null;
        if (this.timerFpuBorrowActive) return;
        if (this.fpuLiveOwnerThreadId === null || this.fpuLiveOwnerThreadId === thread.id) return;
        if (!hasFpuSimdDirtyFlag({ cpu }) || isFpuSimdDirty({ cpu })) return;
        if (this.spinLoopBase <= 0 || ctx.eip < this.spinLoopBase || ctx.eip >= this.spinLoopEnd) return;

        const winmm = this.process?.getModule('winmm') as import('../../modules/winmm').WinMM | undefined;
        if (!winmm || thread.id !== winmm.timerThreadId) return;
        const cb = winmm.peekPendingCallback?.();
        const callbackAddr = (cb?.callbackAddr ?? 0) >>> 0;
        if (!callbackAddr || !this.isTimerNoFpuEligible(callbackAddr)) return;

        this.timerFpuRestoreSkipPending = {
            threadId: thread.id,
            callbackAddr,
            previousOwnerThreadId: this.fpuLiveOwnerThreadId,
        };
    }

    private trySaveBorrowedTimerFpuState(cpu: V86Cpu, thread: Thread | null, ctx: CpuContext): boolean {
        const borrow = this.timerFpuBorrowActive;
        if (!borrow || !thread || thread.id !== borrow.threadId) return false;

        this.timerFpuBorrowActive = null;
        const dirtyFlagAvailable = hasFpuSimdDirtyFlag({ cpu });
        const dirty = dirtyFlagAvailable ? isFpuSimdDirty({ cpu }) : true;

        ctx.fpu = ctx.fpu ?? thread.lastFpuState ?? createDefaultFpuSnapshot();
        ctx.simd = ctx.simd ?? thread.lastSimdState ?? createDefaultSimdSnapshot();
        this.rememberThreadFpuSimdState(thread, ctx);
        this.fpuSwitchStats.timerNoFpuBorrowedSave++;

        if (!dirtyFlagAvailable || dirty) {
            const profile = this.getTimerNoFpuProfile(borrow.callbackAddr);
            if (!profile.disabled) this.noteTimerNoFpuProfile(borrow.callbackAddr, true);
            this.fpuLiveOwnerThreadId = null;
            if (dirtyFlagAvailable) this.clearFpuSimdDirtyFlag(cpu);
            this.traceTimerThread(
                `noFpu violation cb=0x${borrow.callbackAddr.toString(16)} dirty=${dirty ? 1 : 0}`);
            return true;
        }

        this.fpuLiveOwnerThreadId = borrow.previousOwnerThreadId;
        return true;
    }

    private fillContextFpuSimdState(cpu: V86Cpu, thread: Thread | null, ctx: CpuContext): void {
        if (ctx.fpu && ctx.simd) {
            this.rememberThreadFpuSimdState(thread, ctx);
            return;
        }

        if (this.trySaveBorrowedTimerFpuState(cpu, thread, ctx)) return;

        const dirtyFlagAvailable = hasFpuSimdDirtyFlag({ cpu });
        const dirty = dirtyFlagAvailable ? isFpuSimdDirty({ cpu }) : true;
        const ownerMatches = thread !== null && this.fpuLiveOwnerThreadId === thread.id;

        if (dirtyFlagAvailable && ownerMatches && !dirty && thread?.lastFpuState && thread.lastSimdState) {
            ctx.fpu = thread.lastFpuState;
            ctx.simd = thread.lastSimdState;
            this.fpuSwitchStats.savesSkippedClean++;
            return;
        }

        if (!dirtyFlagAvailable) this.fpuSwitchStats.savesNoDirtyFlag++;
        else if (dirty) this.fpuSwitchStats.savesDirty++;
        else this.fpuSwitchStats.savesNoCachedState++;

        ctx.fpu = fpuSnapshot({ cpu }) ?? ctx.fpu;
        ctx.simd = simdSnapshot({ cpu }) ?? ctx.simd;
        if (ctx.fpu || ctx.simd) this.fpuSwitchStats.saves++;
        this.rememberThreadFpuSimdState(thread, ctx);
        if (dirtyFlagAvailable) this.clearFpuSimdDirtyFlag(cpu);
    }

    private saveCurrentThreadContext(
        cpu: V86Cpu,
        domain: CpuContext["domain"] = 'guest',
        domainGen: number = 0,
    ): CpuContext {
        const ctx = saveCpuContext(cpu, domain, domainGen, { snapshotFpuSimd: false });
        this.fillContextFpuSimdState(cpu, this.getCurrentThread(), ctx);
        return ctx;
    }

    private restoreFpuSimdState(cpu: V86Cpu, ctx: CpuContext, ownerThreadId?: number): void {
        const pendingTimerSkip = this.timerFpuRestoreSkipPending;
        if (pendingTimerSkip && ownerThreadId === pendingTimerSkip.threadId) {
            this.timerFpuRestoreSkipPending = null;
            if (
                (ctx.fpu || ctx.simd) &&
                hasFpuSimdDirtyFlag({ cpu }) &&
                !isFpuSimdDirty({ cpu }) &&
                this.isTimerNoFpuEligible(pendingTimerSkip.callbackAddr)
            ) {
                this.timerFpuBorrowActive = pendingTimerSkip;
                this.fpuSwitchStats.timerNoFpuRestoreSkipped++;
                this.traceTimerThread(
                    `noFpu restore skipped T${ownerThreadId} cb=0x${pendingTimerSkip.callbackAddr.toString(16)} ` +
                    `owner=T${pendingTimerSkip.previousOwnerThreadId}`);
                return;
            }
        } else if (pendingTimerSkip) {
            this.timerFpuRestoreSkipPending = null;
        }

        if (!ctx.fpu && !ctx.simd) {
            this.fpuLiveOwnerThreadId = null;
            this.fpuSwitchStats.restoresNoState++;
            return;
        }

        if (
            ownerThreadId !== undefined &&
            hasFpuSimdDirtyFlag({ cpu }) &&
            this.fpuLiveOwnerThreadId === ownerThreadId
        ) {
            this.fpuSwitchStats.restoresSkippedOwner++;
            return;
        }

        let restored = false;
        if (ctx.fpu) restored = fpuRestore({ cpu }, ctx.fpu) || restored;
        if (ctx.simd) restored = simdRestore({ cpu }, ctx.simd) || restored;
        if (!restored) {
            this.fpuLiveOwnerThreadId = null;
            this.fpuSwitchStats.restoresNoState++;
            return;
        }

        this.fpuSwitchStats.restores++;
        this.fpuLiveOwnerThreadId = ownerThreadId ?? null;
        if (hasFpuSimdDirtyFlag({ cpu })) this.clearFpuSimdDirtyFlag(cpu);
    }

    private saveContext(cpu: V86Cpu, kind: ThunkBoundaryKind, cleanup: number): CpuContext | null {
        switch (kind) {
            case ThunkBoundaryKind.THUNK_STUB: {
                // Between OUT and RET N → construct post-return context
                const mem = this.process!.getCurrentMemory();
                const esp = readEsp(cpu);
                if (esp < 4 || esp + 4 > mem.length) return this.saveCurrentThreadContext(cpu, 'thunk_stub');

                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                const returnAddr = view.getUint32(esp, true);

                if (!isValidGuestEip(returnAddr)) {
                    return this.saveCurrentThreadContext(cpu, 'thunk_stub');
                }

                // Same live register/FPU/SSE snapshot as any save, but resumed at the
                // RET target with ESP past the popped args + caller cleanup.
                const ctx = this.saveCurrentThreadContext(cpu, 'thunk_stub');
                ctx.eip = returnAddr;
                ctx.esp = (esp + 4 + cleanup) >>> 0;
                return ctx;
            }

            case ThunkBoundaryKind.SPIN_LOOP:
            case ThunkBoundaryKind.CALLBACK_STUB:
                // Valid resume points — just save raw CPU state
                return this.saveCurrentThreadContext(cpu, kind === ThunkBoundaryKind.SPIN_LOOP ? 'spin' : 'callback');

            case ThunkBoundaryKind.GUEST_CODE: {
                // Normal guest code — validate EIP range
                const eip = readEip(cpu);
                if (isValidGuestEip(eip)) {
                    return this.saveCurrentThreadContext(cpu, 'guest');
                }

                // Accept EIPs on current thread's stack (SEH unwind trampoline code).
                // x86-32 without NX can execute code on stack — this is intentional for
                // trampolines generated by dispatchCxxException in seh-dispatch.ts.
                const current = this.getCurrentThread();
                if (current && eip >= current.stackBase && eip < current.stackTop) {
                    Logger.verbose(LogCategory.THREAD,
                        `saveContext: EIP=0x${eip.toString(16)} on stack of T${current.id} (trampoline)`);
                    return this.saveCurrentThreadContext(cpu, 'guest');
                }

                const rt = this.activeCriticalRuntime;
                if (this.isValidRuntimeTransientEip(eip) && rt?.section === 'seh_dispatch') {
                    return this.saveCurrentThreadContext(cpu, 'transient_seh', rt.generation);
                }

                Logger.error(LogCategory.THREAD,
                    `saveContext: invalid guest EIP=0x${eip.toString(16)}`);
                return null;
            }
        }
    }

    private restoreContext(cpu: V86Cpu, ctx: CpuContext, ownerThreadId?: number): boolean {
        const domain = ctx.domain ?? 'guest';
        if (domain === 'transient_seh') {
            const rt = this.activeCriticalRuntime;
            const ctxGen = (ctx.domainGen ?? 0) >>> 0;
            if (!rt || rt.section !== 'seh_dispatch' || ctxGen !== (rt.generation >>> 0)) {
                this.sehDeniedRestoreCount++;
                Logger.error(LogCategory.THREAD,
                    `RESTORE_DENIED_DOMAIN_MISMATCH: eip=0x${ctx.eip.toString(16)} ` +
                    `ctxGen=${ctxGen} rtGen=${rt?.generation ?? 0}`);
                return false;
            }
        }

        if (!this.isValidEipForRestore(ctx.eip)) {
            Logger.error(LogCategory.THREAD,
                `restoreContext: invalid EIP=0x${ctx.eip.toString(16)}`);
            return false;
        }

        this.applyContextState(cpu, ctx, ctx.esp, ownerThreadId);
        cpuViews(cpu).instructionPointer[0] = ctx.eip;
        if (cpu.is_jumping !== undefined) cpu.is_jumping = true;

        return true;
    }

    /**
     * Apply a saved context's GPRs (with the given ESP), EFLAGS, x87 FPU and SSE
     * (XMM+MXCSR) to the live CPU. Shared by both restore mechanisms —
     * restoreContext (direct write, esp = ctx.esp) and stackBasedRestore (RET-trick,
     * esp = adjustedEsp) — so the full register set (incl. FPU/SSE)
     * is restored identically on either path. EIP + is_jumping are the caller's job:
     * the direct path writes EIP, the stack path lets RET N pop it off the stack.
     */
    private applyContextState(cpu: V86Cpu, ctx: CpuContext, esp: number, ownerThreadId?: number): void {
        if (PROXY_BASELINE.on) { this.applyContextStateViaProxy(cpu, ctx, esp, ownerThreadId); return; }
        const v = cpuViews(cpu);
        const reg = v.reg32;
        reg[0] = ctx.eax; reg[1] = ctx.ecx; reg[2] = ctx.edx; reg[3] = ctx.ebx;
        reg[4] = esp; reg[5] = ctx.ebp; reg[6] = ctx.esi; reg[7] = ctx.edi;
        v.flags[0] = ctx.eflags;
        // Mirror v86's update_eflags/popf: the written EFLAGS is authoritative —
        // clear the lazy-flags dirty mask so the resumed thread does NOT recompute
        // arithmetic flags from the OUTGOING thread's last ALU result (shared
        // register file, same hazard class as fpu/simd below).
        if (v.flagsChanged.length !== 0) v.flagsChanged[0] = 0;
        this.restoreFpuSimdState(cpu, ctx, ownerThreadId);
    }

    /** A/B arm only: the pre-conversion register-file write, through v86's Proxy. */
    private applyContextStateViaProxy(cpu: V86Cpu, ctx: CpuContext, esp: number, ownerThreadId?: number): void {
        const reg = cpu.reg32;
        reg[0] = ctx.eax; reg[1] = ctx.ecx; reg[2] = ctx.edx; reg[3] = ctx.ebx;
        reg[4] = esp; reg[5] = ctx.ebp; reg[6] = ctx.esi; reg[7] = ctx.edi;
        cpu.flags[0] = ctx.eflags;
        if (cpu.flags_changed) cpu.flags_changed[0] = 0;
        this.restoreFpuSimdState(cpu, ctx, ownerThreadId);
    }

    private handleUnsaveableCurrentThread(thread: Thread, cpu: V86Cpu, kind: ThunkBoundaryKind, cleanup: number, source: string): boolean {
        const eip = readEip(cpu);
        const esp = readEsp(cpu);
        const detail =
            `cannot-save T${thread.id},state=${THREAD_STATE_NAMES[thread.state]},` +
            `eip=${hx(eip)},esp=${hx(esp)},cleanup=${cleanup}`;
        this.traceAsyncRestore(source, cpu, detail);
        this.dumpSchedulerAsyncState(source, cpu, kind, detail, 'error');

        if (this.isMainThread(thread.id)) {
            Logger.error(LogCategory.THREAD,
                `performSwitch: cannot save MAIN T${thread.id} at EIP=${hx(eip)} ESP=${hx(esp)}; fatal guard`);
            this.reportFatalGuard(0x4100, eip, thread.id);
            return false;
        }

        Logger.error(LogCategory.THREAD,
            `performSwitch: cannot save worker T${thread.id} at EIP=${hx(eip)} ESP=${hx(esp)}; terminating thread to stop scheduler death spiral`);
        this.terminateThread(thread.id, 0xC0000005);
        return true;
    }


    // ═══════════════════════════════════════════════════════════════════════
    // Context Switch
    // ═══════════════════════════════════════════════════════════════════════

    private performSwitch(cpu: V86Cpu, kind: ThunkBoundaryKind, cleanup: number): boolean {
        this.accumThreadCpu();
        let current = this.getCurrentThread();
        this.recordSwitchTrace(cpu, kind, cleanup);

        if ((globalThis as { __pinRunningMainThread?: boolean }).__pinRunningMainThread &&
            current?.id === this.mainThreadId && current.state === ThreadState.RUNNING) {
            return false;
        }

        // NT uniprocessor dispatch: a RUNNING thread gives the CPU up only to a thread its
        // request allows; one that has not blocked keeps it otherwise.
        const mode = this.switchMode;
        this.switchMode = SwitchMode.NONE;
        this.dispatchFloor = 0;
        const faithful = !this.legacyDispatch();
        let quantumEnd = false;
        if (current && current.state === ThreadState.RUNNING && faithful) {
            quantumEnd = this.quantumExpired(current, cpu);
            if (quantumEnd) this.onQuantumEnd(current, cpu);
            if (mode !== SwitchMode.ANY) {
                const floor = this.effectivePriority(current) + (mode === SwitchMode.PREEMPT && !quantumEnd ? 1 : 0);
                if (!this.hasReadyAtOrAbove(floor, current.id)) {
                    this.dispatchStats.kept++;
                    const stats = this.dispatchStats;
                    stats.keptBy[current.id] = (stats.keptBy[current.id] ?? 0) + 1;
                    const eip = readEip(cpu);
                    const n = stats.keptAt.get(eip);
                    if (n !== undefined || stats.keptAt.size < 64) stats.keptAt.set(eip, (n ?? 0) + 1);
                    return false;
                }
                this.dispatchFloor = floor;
            }
        }

        // Save current thread context if RUNNING
        if (current && current.state === ThreadState.RUNNING) {
            this.chargeStarvationBoost(current, cpu);
            // A preempted thread keeps the rest of its quantum; a spent one starts afresh.
            if (faithful && !quantumEnd && !current.starvationBoostInsns) {
                current.quantumUsedInsns = this.insnsSinceSwitch(current, cpu);
                current.quantumUsedMs = performance.now() - current.lastSwitchTime;
            } else {
                current.quantumUsedInsns = current.quantumUsedMs = undefined;
            }
            const context = this.saveContext(cpu, kind, cleanup);
            if (!context) {
                const canContinue = this.handleUnsaveableCurrentThread(current, cpu, kind, cleanup, "performSwitch");
                if (!canContinue) return false;
                current = this.getCurrentThread();
                if (current?.state === ThreadState.TERMINATED) current = null;
            } else {
                this.transitionTo(current, ThreadState.READY, null, context);
                // Preempted, it goes to the head of its priority's ready queue (KiReadyThread).
                if (faithful && mode === SwitchMode.PREEMPT && !quantumEnd) {
                    this.enqueueReady(current.id, true);
                }
            }
        } else if (current && this.currentThreadId === current.id && current.context === null &&
                   current.state === ThreadState.SUSPENDED) {
            // The current thread suspended ITSELF (SuspendThread(self)) while running — its
            // live CPU context was nulled when it went RUNNING and never re-saved, because
            // suspendThread sets the state directly, bypassing the RUNNING save above.
            // Capture it now (keep it SUSPENDED) so a later ResumeThread can restore it.
            // Without this the thread re-enters the run queue with no context and
            // performSwitch spins "T<id> has no context". (WAITING/async-park threads manage
            // their own resume via the async-restore path, so they're intentionally excluded.)
            const context = this.saveContext(cpu, kind, cleanup);
            if (context) current.context = context;
        }

        // Pick next thread
        const next = this.pickNextRunnable(current?.id, cpu);
        if (!next) {
            this.roundTripStats.noRunnable++;
            if (current && (current.state === ThreadState.SUSPENDED || current === this.away) && this.spinLoopBase > 0) {
                // A self-suspend must stop caller code even when every peer is blocked.
                // Keep its saved continuation intact; only the live CPU enters the park.
                if (kind === ThunkBoundaryKind.THUNK_STUB) {
                    const esp = readEsp(cpu);
                    guardStackWrite(esp, 4, 'sched:selfSuspendPark', this.spinLoopBase);
                    Mem.writeUint32(esp, this.spinLoopBase);
                }
                cpuViews(cpu).instructionPointer[0] = this.spinLoopBase;
                if (cpu.is_jumping !== undefined) cpu.is_jumping = true;
                preemptionManager.requestImmediateExit();
            }
            return false;
        }

        // ── TEMP DIAGNOSTIC (crash-hunt): see setDebugHeadWatch/debugHeadWatchLog above.
        // Hot path is cheap: compute midMutation from outEip (no mem), read one dword for
        // `torn`. Build a string + push ONLY on the rare discriminating events (torn or
        // switching out mid-splice) — nothing on ordinary switches, so timing is undisturbed.
        if (this.debugHeadWatch) {
            const outEip = (current?.context?.eip ?? cpuViews(cpu).instructionPointer[0]) >>> 0;
            const midMutation = outEip >= this.debugHeadWatch.loEip && outEip < this.debugHeadWatch.hiEip;
            const head = (Mem.readUint32(this.debugHeadWatch.headAddr) ?? 0) >>> 0;
            if ((head === 0 || midMutation) && this.debugHeadWatchLog.length < 4000) {
                const c = current?.context;
                const gpr = c ? ` OUT{esi=0x${(c.esi >>> 0).toString(16)} esp=0x${(c.esp >>> 0).toString(16)} edi=0x${(c.edi >>> 0).toString(16)} ebx=0x${(c.ebx >>> 0).toString(16)}}` : "";
                this.debugHeadWatchLog.push(
                    `T${current?.id ?? 0}@0x${outEip.toString(16)}->T${next.id} head=0x${head.toString(16)}` +
                    `${head === 0 ? " *TORN*" : ""}${midMutation ? " *MID-SPLICE*" : ""} bnd=${boundaryKindName(kind)}${gpr}`);
            }
        }

        // Self-restore optimization
        if (current && next.id === current.id) {
            // If at spin loop with saved context pointing elsewhere, must restore
            const eip = readEip(cpu);
            const atSpinLoop = this.spinLoopBase > 0 && eip >= this.spinLoopBase && eip < this.spinLoopEnd;
            if (atSpinLoop && next.context && next.context.eip !== eip) {
                // Fall through to full restore
            } else {
                // CPU state is correct, just mark as RUNNING — the whole round-trip was a no-op switch.
                this.roundTripStats.selfReschedule++;
                this.transitionTo(next, ThreadState.RUNNING, null, null);
                return false;
            }
        }
        this.roundTripStats.realSwitch++;

        // Full context restore
        if (!next.context) {
            Logger.error(LogCategory.THREAD, `performSwitch: T${next.id} has no context`);
            return false;
        }

        const savedCtx = next.context;
        this.ensureContextHasFpuSimdState(next, savedCtx);
        this.tryArmTimerNoFpuRestoreSkip(cpu, next, savedCtx);
        this.transitionTo(next, ThreadState.RUNNING, null, null);

        // HLE image exports also have a pending RET, outside the generator arena.
        const stackRestore = kind === ThunkBoundaryKind.THUNK_STUB &&
            !(globalThis as { __noStackBasedRestore?: boolean }).__noStackBasedRestore;
        if (stackRestore) {
            // Stack-based restore: compute adjusted ESP, write target EIP, let RET N pop naturally
            this.stackBasedRestore(cpu, savedCtx, cleanup, next.id);
        } else {
            // Direct restore
            this.restoreContext(cpu, savedCtx, next.id);
        }

        // ── TEMP DIAGNOSTIC (crash-hunt): restore-IN into the splice function. Compare the
        // SAVED context GPRs against the LIVE cpu regs after restore — a mismatch is our
        // save/restore losing a register (esi=0 hypothesis). Method = which restore path ran.
        if (this.debugHeadWatch && savedCtx.eip >= this.debugHeadWatch.loEip && savedCtx.eip < this.debugHeadWatch.hiEip) {
            const r = cpuViews(cpu).reg32;
            const method = stackRestore ? "stack" : "direct";
            const mism = ((r[6] >>> 0) !== (savedCtx.esi >>> 0)) || ((r[4] >>> 0) !== (savedCtx.esp >>> 0)) ||
                         ((r[7] >>> 0) !== (savedCtx.edi >>> 0)) || ((r[3] >>> 0) !== (savedCtx.ebx >>> 0));
            if (this.debugHeadZeroSnaps.length < 2000) {
                this.debugHeadZeroSnaps.push(
                    `IN T${next.id}@0x${(savedCtx.eip >>> 0).toString(16)} [${method}] ` +
                    `saved{esi=0x${(savedCtx.esi >>> 0).toString(16)} esp=0x${(savedCtx.esp >>> 0).toString(16)} edi=0x${(savedCtx.edi >>> 0).toString(16)} ebx=0x${(savedCtx.ebx >>> 0).toString(16)}} ` +
                    `live{esi=0x${(r[6] >>> 0).toString(16)} esp=0x${(r[4] >>> 0).toString(16)} edi=0x${(r[7] >>> 0).toString(16)} ebx=0x${(r[3] >>> 0).toString(16)}}` +
                    `${mism ? " *** REG MISMATCH ***" : ""}${(savedCtx.esi >>> 0) === 0 ? " [saved esi=0]" : ""}`);
            }
        }

        this.enterThread(cpu, next, current?.id ?? 0);
        this.stintStartMs = performance.now();
        this.stintStartInsn = this.retiredInsns(cpu);
        this.wakePreemptPending = false;
        // An urgent exit requested for the outgoing thread must not starve the incoming one.
        const park = this.spinLoopBase >>> 0;
        if ((savedCtx.eip >>> 0) !== park && readEip(cpu) !== park) preemptionManager.resumeSliceForIncomingThread();
        return true;
    }

    /** `thread` has the register file now. The rest of a switch: FS, the dispatcher, the quantum. */
    private enterThread(cpu: V86Cpu, thread: Thread, previousId: number): void {
        if (thread.tebAddress > 0) setFsBase(cpu, thread.tebAddress);
        this.onThreadSwitchCallback?.(previousId, thread.id);
        // Deterministic quantum baseline, minus what the thread used before a preemption.
        thread.lastSwitchTime = performance.now() - (thread.quantumUsedMs ?? 0);
        thread.lastSwitchInsn = (this.retiredInsns(cpu) - (thread.quantumUsedInsns ?? 0)) >>> 0;
        thread.quantumUsedInsns = thread.quantumUsedMs = undefined;
    }

    /**
     * Stack-based restore: works around v86 JIT is_jumping unreliability.
     * Write target EIP at adjusted ESP position, let RET N pop it naturally.
     */
    private stackBasedRestore(cpu: V86Cpu, target: CpuContext, cleanup: number, ownerThreadId?: number): void {
        // Validate target EIP before writing it to the stack.
        // restoreContext() validates via isValidEipForRestore, but stackBasedRestore
        // writes blindly — a bad target.eip would be pushed onto the stack and then
        // popped by RET N, sending the CPU to an invalid/dangerous address.
        if (!this.isValidEipForRestore(target.eip)) {
            Logger.error(LogCategory.THREAD,
                `stackBasedRestore: target EIP=0x${target.eip.toString(16)} out of valid range, ` +
                `target.esp=0x${target.esp.toString(16)}, cleanup=${cleanup} — falling back to restoreContext`);
            this.restoreContext(cpu, target, ownerThreadId);
            return;
        }

        const mem = this.process!.getCurrentMemory();
        const adjustedEsp = (target.esp - 4 - cleanup) >>> 0;

        if (adjustedEsp < 4 || adjustedEsp + 4 > mem.length) {
            // Fallback to direct restore
            this.restoreContext(cpu, target, ownerThreadId);
            return;
        }

        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        // Tripwire: this write belongs in the TARGET thread's dead zone (below its saved
        // ESP). Hitting another parked thread's live range = the stale-ESP corruption class.
        guardStackWrite(adjustedEsp, 4, 'sched:stackBasedRestore', target.eip);
        view.setUint32(adjustedEsp, target.eip, true);

        // GPRs (ESP = adjustedEsp, RET N pops EIP off the stack) + EFLAGS + FPU + SSE.
        // EIP is delivered via the stack; don't set is_jumping — let RET N execute naturally.
        this.applyContextState(cpu, target, adjustedEsp, ownerThreadId);
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Second Processor
    // ═══════════════════════════════════════════════════════════════════════

    private second: SecondProcessor | null = null;
    /** Where a thread that was blocked on a critical section tries again, 0 if the section is handed over to it. */
    private sectionRetry = 0;
    /** The same for an SRW lock. */
    private srwRetry = { exclusive: 0, shared: 0 };
    /** The threads that may run there, one at a time. */
    private assigned: readonly number[] = [];
    /** The one that the processor has: READY for everybody else, and in no run queue. */
    private away: Thread | null = null;
    /** `away` still has its registers in its context: the processor has yet to take it. */
    private awayOffered = false;
    /** `away` is current on the main CPU while the host does what it asked for. */
    private serving = false;
    /** The thread that the main CPU left for that, null if it idled. */
    private displaced: Thread | null = null;
    private loadsAtMs = 0;
    /** performance.now() of the last thunk or tick boundary, for what may be that much late. */
    private boundaryAtMs = 0;
    /** How long each thread had run when the loads were last compared. */
    private lastLoads = new Map<number, number>();
    private secondChoice = new SecondProcessorChoice();

    /** The threads that the second processor may run. */
    get secondProcessorThreads(): readonly number[] { return this.assigned; }

    attachSecondProcessor(second: SecondProcessor): void {
        this.second = second;
        this.shareRanges();
    }

    private shareRanges(): void {
        this.second?.clearRanges();
        // The write-buffer trampolines are there too.
        if (this.spinLoopBase > 0) this.second?.addHomeRange(this.spinLoopBase, this.spinLoopEnd);
        for (const { base, end, lockable } of this.nonPreemptibleRanges) this.shareRange(base, end, lockable);
    }

    private shareRange(base: number, end: number, lockable: boolean): void {
        if (lockable) this.second?.addLockedRange(base, end);
        else this.second?.addHomeRange(base, end);
    }

    setContendedEnter({ trap, retry, blockedRetry, srwRetry }: {
        trap: number; retry: number; blockedRetry: number; srwRetry: { exclusive: number; shared: number };
    }): void {
        if (!this.second) return;
        this.second.setContendedEnter(trap, retry);
        this.sectionRetry = blockedRetry;
        this.srwRetry = srwRetry;
    }

    /** The main CPU is between two guest instructions, with the current thread in its registers. */
    attendSecondProcessor(cpu: V86Cpu | null = this.getCpu()): void {
        const second = this.second;
        if (!second || !cpu || this.serving) return;
        if (second.signalled) {
            this.takeSignals();
            this.hurryRequestedSwitch(cpu);
        }
        if (this.boundaryAtMs - this.loadsAtMs >= LOAD_WINDOW_MS) this.assignSecondProcessor(second, performance.now());
        const current = this.getCurrentThread();
        if (second.idle && !this.away) this.offerWaitingThread();
        if (second.idle && this.awayOffered) {
            this.startOffered(cpu, second, this.away!);
        } else if (second.idle && current && this.assigned.includes(current.id) && current.state === ThreadState.RUNNING
            && this.canLeaveCurrent(cpu) && this.canLend(current, readEip(cpu))) {
            this.accumThreadCpu();
            this.sendAway(current);
            second.start(readEip(cpu), current.id);
            this.switchMainCpu(cpu);
        }
        if (second.calling && this.canLeaveCurrent(cpu)) this.serveSecondProcessor(cpu, second, this.away!);
    }

    /**
     * Wakes a thread for each event that the thread on the second processor signalled. Before anything
     * else is done with events: that thread did it earlier.
     */
    private takeSignals(): void {
        if (!this.second?.signalled) return;
        for (const handle of this.second.takeSignals()) this.wakeWaitingThreadsForHandle(handle);
    }

    private hurryRequestedSwitch(cpu: V86Cpu): void {
        if (this.switchRequested) (cpu as V86Cpu & { capRunningSlice?(ms: number): void }).capRunningSlice?.(0);
    }

    private switchMainCpu(cpu: V86Cpu): void {
        this.performSwitch(cpu, ThunkBoundaryKind.GUEST_CODE, 0);
        this.tryDispatchTimerThreadCallbacks(cpu);
    }

    /** `thread` does not run on the main CPU, even if that has no other thread since. */
    private leftMainCpu(thread: Thread): boolean {
        return thread.state === ThreadState.WAITING || thread.state === ThreadState.SUSPENDED || thread === this.away;
    }

    private canLeaveCurrent(cpu: V86Cpu): boolean {
        const current = this.getCurrentThread();
        if (current?.state !== ThreadState.RUNNING) return true;
        const eip = readEip(cpu);
        return isValidGuestEip(eip) && !this.isEipNonPreemptible(eip) && this.activeCriticalRuntime?.ownerThreadId !== current.id;
    }

    /** Whether `thread` can go on at `eip` in the other worker, which has no scheduler, timers or callback frames. */
    private canLend(thread: Thread, eip: number): boolean {
        const phase = thread.dllNotify ?? DllNotifyPhase.NONE;
        return this.assigned.includes(thread.id) && thread.suspendCount === 0 && thread.kernelPinCount === 0
            && thread.apcQueue.length === 0 && (phase === DllNotifyPhase.NONE || phase === DllNotifyPhase.RUNNING)
            && !this.bootstrapUntilFirstWait.has(thread.id) && this.activeCriticalRuntime?.ownerThreadId !== thread.id
            && isValidGuestEip(eip) && this.second!.canRun(eip);
    }

    private sendAway(thread: Thread): void {
        this.setThreadState(thread, ThreadState.READY);
        this.away = thread;
        this.awayOffered = false;
        this.fpuLiveOwnerThreadId = null;
    }

    /** An assigned thread became READY. Returns whether it waits for the second processor instead of the main CPU. */
    private offerToSecondProcessor(threadId: number): boolean {
        const thread = this.threads.get(threadId);
        if (!thread) return false;
        if (thread === this.away) return true;
        if (this.away || !this.second?.idle || !thread.context || !this.canLend(thread, thread.context.eip)) return false;
        this.away = thread;
        this.awayOffered = true;
        return true;
    }

    /** The processor has room: for one that became READY while another thread was there. */
    private offerWaitingThread(): void {
        if (this.assigned.length === 0) return;
        for (const id of this.runQueue) {
            if (!this.assigned.includes(id) || !this.isRunnable(this.threads.get(id)) || !this.offerToSecondProcessor(id)) continue;
            this.removeFromRunQueue(id);
            return;
        }
    }

    private startOffered(cpu: V86Cpu, second: SecondProcessor, thread: Thread): void {
        const context = thread.context!, owner = this.fpuLiveOwnerThreadId;
        second.saveRegisters();
        this.fpuLiveOwnerThreadId = null;
        this.restoreContext(cpu, context);
        cpuViews(cpu).segmentOffsets[4] = thread.tebAddress;
        thread.context = null;
        this.awayOffered = false;
        second.start(context.eip, thread.id);
        second.restoreRegisters();
        this.fpuLiveOwnerThreadId = owner;
    }

    /** Takes the thread back into the run queue. It may be in the middle of translated code. */
    private recallAwayThread(): void {
        const thread = this.away, second = this.second, cpu = this.getCpu();
        if (!thread || !second || !cpu) return;
        if (!this.awayOffered) {
            const eip = second.stop();
            this.takeSignals();
            second.saveRegisters();
            second.load(eip);
            thread.context = saveCpuContext(cpu);
            second.restoreRegisters();
        }
        this.away = null;
        this.awayOffered = false;
        this.queueReady(thread.id, false);
    }

    /**
     * Does what the thread on the second processor asked for. It is current meanwhile, and the main
     * CPU's own thread is first in the run queue, so host functions find what they find on one processor.
     */
    private serveSecondProcessor(cpu: V86Cpu, second: SecondProcessor, thread: Thread): void {
        this.takeSignals();
        const previousId = this.currentThreadId, previous = this.getCurrentThread();
        this.accumThreadCpu();
        const displaced = this.displaced = previous?.state === ThreadState.RUNNING ? previous : null;
        if (displaced) {
            const context = this.saveCurrentThreadContext(cpu);
            this.transitionTo(displaced, ThreadState.READY, null, context);
            this.queueReady(displaced.id, true);
            displaced.quantumUsedInsns = this.insnsSinceSwitch(displaced, cpu);
            displaced.quantumUsedMs = performance.now() - displaced.lastSwitchTime;
        } else {
            second.saveRegisters();
        }
        const { switchRequested, switchMode, yieldToHostMs } = this;
        this.switchRequested = false;
        this.switchMode = SwitchMode.NONE;
        this.away = null;
        this.fpuLiveOwnerThreadId = null;
        this.transitionTo(thread, ThreadState.RUNNING, null, null);
        this.enterThread(cpu, thread, previousId ?? 0);

        this.serving = true;
        let eip: number;
        try {
            eip = second.serve();
        } finally {
            this.serving = false;
            this.displaced = null;
        }
        this.accumThreadCpu();
        // Of what was requested meanwhile, only a readied thread concerns the main CPU.
        if ((this.switchMode as SwitchMode) !== SwitchMode.PREEMPT) {
            this.switchRequested = switchRequested;
            this.switchMode = switchMode;
        }
        this.yieldToHostMs = yieldToHostMs;

        if (this.currentThreadId !== thread.id || thread.state !== ThreadState.RUNNING) {
            second.release();
            this.offerWaitingThread();
            if (this.awayOffered) this.startOffered(cpu, second, this.away!);
            if (this.getCurrentThread()?.state !== ThreadState.RUNNING && this.runQueue.length > 0) this.switchMainCpu(cpu);
            return;
        }
        if (!this.canLend(thread, eip)) {
            second.load(eip);
            this.stintStartMs = performance.now();
            this.stintStartInsn = this.retiredInsns(cpu);
            return;
        }
        this.sendAway(thread);
        second.resume(eip);
        if (displaced && this.isRunnable(displaced) && displaced.context) {
            const { context } = displaced;
            this.transitionTo(displaced, ThreadState.RUNNING, null, null);
            this.restoreContext(cpu, context, displaced.id);
            this.enterThread(cpu, displaced, thread.id);
            preemptionManager.resumeSliceForIncomingThread();
            this.hurryRequestedSwitch(cpu);
        } else if (displaced) {
            this.switchMainCpu(cpu);
        } else {
            this.currentThreadId = previousId;
            second.restoreRegisters();
            if (previous) this.enterThread(cpu, previous, thread.id);
        }
    }

    /** Serves the second processor in place of a turn of the event loop, for up to a millisecond. */
    private serveWhileIdle(cpu: V86Cpu): void {
        const second = this.second;
        if (!second) return;
        const end = performance.now() + Math.min(1, this.timerWheel.nextFireIn(this.timeService.nowMs()));
        while (this.getCurrentThread()?.state !== ThreadState.RUNNING) {
            this.attendSecondProcessor(cpu);
            if (this.getCurrentThread()?.state === ThreadState.RUNNING) return;
            if (this.runQueue.length > 0) return this.switchMainCpu(cpu);
            const left = end - performance.now();
            if (!this.away || left <= 0) return;
            second.wait(left);
            this.accumThreadCpu(false);
        }
    }

    private assignSecondProcessor(second: SecondProcessor, now: number): void {
        const windowMs = now - this.loadsAtMs;
        this.loadsAtMs = now;
        this.accumThreadCpu();
        const away = second.takeLoads();
        const loads: ThreadLoad[] = [], lastLoads = this.lastLoads;
        this.lastLoads = new Map();
        for (const t of this.threads.values()) {
            const ms = this.threadCpuMs.get(t.id) ?? 0, last = lastLoads.get(t.id);
            this.lastLoads.set(t.id, ms);
            if (last === undefined || t.state === ThreadState.TERMINATED || t.id === this.cachedWinmmTimerThreadId) continue;
            loads.push({ id: t.id, ms: ms - last + (away.get(t.id)?.ms ?? 0), bound: this.sharesItsProcessor(t) });
        }
        this.assignThreads(this.secondChoice.choose(loads, windowMs, now, this.assigned, away));
    }

    private assignThreads(chosen: readonly number[]): void {
        const { assigned } = this;
        if (chosen.length === assigned.length && chosen.every(id => assigned.includes(id))) return;
        const shared = chosen.length > 1;
        // One that had the processor to itself may be asleep there.
        if (this.away && (!chosen.includes(this.away.id) || (shared && assigned.length === 1))) this.recallAwayThread();
        this.assigned = chosen;
        this.second?.setShared(shared);
        Logger.log(LogCategory.THREAD, `Second processor: ${chosen.map(id => `T${id}`).join(" ") || "nobody"}`);
    }

    /** What SetProcessAffinityMask allowed, 0 for all processors. */
    private processAffinity = 0;

    getProcessAffinity(): number { return this.processAffinity || guestProcessorMask(); }

    private affinityOf(thread: Thread): number { return thread.affinity ?? this.getProcessAffinity(); }

    /** Applies to every thread, whatever was set for it before. Returns false for a mask that names no processor or an unknown one. */
    setProcessAffinity(mask: number): boolean {
        if (mask === 0 || (mask & ~guestProcessorMask()) !== 0) return false;
        this.processAffinity = mask;
        for (const thread of this.threads.values()) {
            thread.affinity = undefined;
            this.forgetPriorityMirror(thread);
        }
        this.obeyAffinity();
        return true;
    }

    /** Returns the previous mask, 0 if the process may not use one of the processors. */
    setThreadAffinity(threadId: number, mask: number): number {
        const thread = this.threads.get(threadId);
        if (!thread || mask === 0 || (mask & ~this.getProcessAffinity()) !== 0) return 0;
        const previous = this.affinityOf(thread);
        thread.affinity = mask;
        this.forgetPriorityMirror(thread);
        this.obeyAffinity();
        // Its processor number is set when it starts there.
        if (thread === this.away) this.recallAwayThread();
        return previous;
    }

    getThreadAffinity(threadId: number): number {
        const thread = this.threads.get(threadId);
        return thread ? this.affinityOf(thread) : 0;
    }

    /** The one that the current thread runs on. */
    getProcessorNumber(): number { return this.processorNumberOn(this.serving); }

    /** What the thread on the main CPU or on the second processor takes for its processor. A bound thread may run on the other one. */
    processorNumberOn(second: boolean): number {
        const thread = (second && this.away) || this.getCurrentThread(), mask = thread ? this.affinityOf(thread) : 1;
        return (mask & (mask - 1)) === 0 ? 31 - Math.clz32(mask) : Number(second);
    }

    /** Bound to one processor together with another thread, which it then never runs at the same time as. */
    private sharesItsProcessor(thread: Thread): boolean {
        const mask = this.affinityOf(thread);
        if ((mask & (mask - 1)) !== 0) return false;
        for (const other of this.threads.values()) {
            if (other !== thread && other.state !== ThreadState.TERMINATED && this.affinityOf(other) === mask) return true;
        }
        return false;
    }

    private obeyAffinity(): void {
        this.assignThreads(this.assigned.filter(id => {
            const thread = this.threads.get(id);
            return !thread || !this.sharesItsProcessor(thread);
        }));
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Thread Lifecycle
    // ═══════════════════════════════════════════════════════════════════════

    /** Make the page below a thread stack unmapped, so an overflow faults instead of
     *  silently overwriting the neighbour. No-op before paging comes up — the page is
     *  still reserved, so nothing else is handed that address either way. */
    private protectStackGuardPage(guardBase: number): void {
        const ptm = this.process?.pageTableManager;
        if (!ptm?.isPagingEnabled?.()) return;
        try {
            ptm.setProtection(guardBase, Scheduler.STACK_GUARD, 0x01 /* PAGE_NOACCESS */);
        } catch (e) {
            Logger.warn(LogCategory.THREAD, `stack guard page at 0x${guardBase.toString(16)}: ${e}`);
        }
    }

    /** Undo protectStackGuardPage, so a block leaving the stack pool does not carry a
     *  not-present page into the middle of whatever the allocator hands it to next (the
     *  region map would report that allocation `rw` while the PTE says otherwise). */
    private unprotectStackGuardPage(guardBase: number): void {
        const ptm = this.process?.pageTableManager;
        if (!ptm?.isPagingEnabled?.()) return;
        try {
            ptm.setProtection(guardBase, Scheduler.STACK_GUARD, 0x04 /* PAGE_READWRITE */);
        } catch (e) {
            Logger.warn(LogCategory.THREAD, `stack guard page reset at 0x${guardBase.toString(16)}: ${e}`);
        }
    }

    /**
     * Guard-page-included alloc base for a stack of `size` bytes: a pooled block when one
     * of that exact size is idle, otherwise fresh VA from MemoryManager (which may throw).
     *
     * A pooled block's guard page is still PAGE_NOACCESS from its previous tenant — that is
     * the protection the next tenant wants at exactly that address, so it is deliberately
     * left in place.
     */
    private acquireStack(size: number): { allocBase: number; reused: boolean } {
        const total = size + Scheduler.STACK_GUARD;
        const free = this.stackPool.get(size);
        const pooled = free?.pop();
        if (pooled !== undefined) {
            if (free!.length === 0) this.stackPool.delete(size);
            this.stackBytesPooled -= total;
            this.ownedStackBases.add((pooled + Scheduler.STACK_GUARD) >>> 0);
            this.stackPoolStats.reused++;
            return { allocBase: pooled, reused: true };
        }
        const allocBase = this.process!.memory.alloc(total, undefined, undefined, Scheduler.STACK_GUARD);
        this.protectStackGuardPage(allocBase);
        this.stackBytesReserved += total;
        this.ownedStackBases.add((allocBase + Scheduler.STACK_GUARD) >>> 0);
        this.stackPoolStats.fresh++;
        return { allocBase, reused: false };
    }

    /**
     * May the reaper take `thread`'s stack back?
     *
     * Freeing a stack introduces address REUSE, and the leak it replaces was accidentally
     * protective: nothing else could ever be handed those bytes. Every refusal below is a
     * live reference we cannot prove dead; the reaper retries a refused stack on later
     * passes rather than leaking it, so a refusal costs a retry, not the VA.
     */
    private canReleaseStack(thread: Thread): boolean {
        const s = this.stackPoolStats;
        if (thread.id === this.currentThreadId) { s.heldCurrent++; return false; }

        // An async thunk parked on this thread holds guest pointers INTO its frame (the
        // out-params the handler will write) and completes on a later turn; termination
        // does not cancel the in-flight JS work, only the restore that would have followed.
        // Typed, not duck-typed: a rename on the dispatcher must be a compile error here,
        // not a gate that silently stops holding anything.
        if (this.process?.dispatcher?.hasActiveAsyncThunkForThread(thread.id)) {
            s.heldAsyncInFlight++;
            return false;
        }

        // A live suspended-thunk frame (a JS-driven pump) is resumed from its own saved
        // ESP on this stack.
        if (this.onThreadOwnsSuspendedFrame?.(thread.id)) { s.heldSuspendedFrame++; return false; }

        const base = thread.stackBase >>> 0;
        const top = thread.stackTop >>> 0;

        // FS still selects this thread's TEB, whose StackBase/StackLimit name the range we
        // are about to hand out — the guest has not left this context yet.
        const cpu = this.getCpu();
        const fsBase = cpu ? (cpuViews(cpu).segmentOffsets[4] ?? 0) >>> 0 : 0;
        if (fsBase !== 0 && thread.tebAddress > 0 && fsBase === (thread.tebAddress >>> 0)) {
            s.heldLiveFsBase++;
            return false;
        }

        // Guests switch ESP onto stacks they did not allocate (fibers, coroutine runtimes).
        // A surviving thread parked on the dead thread's stack must keep it. The RUNNING
        // thread's ESP is in the register file, not in its saved context (which is stale
        // while it runs), so it is read live rather than from the loop below.
        if (this.espInStackSpan(base, top, thread.id)) { s.heldForeignEsp++; return false; }
        return true;
    }

    /** Does the live ESP, or the saved ESP of any other live thread, point into [base, top)? */
    private espInStackSpan(base: number, top: number, exceptThreadId: number): boolean {
        const cpu = this.getCpu();
        const liveEsp = cpu ? readEsp(cpu) : 0;
        if (liveEsp >= base && liveEsp < top) return true;
        for (const other of this.threads.values()) {
            if (other.id === exceptThreadId || other.state === ThreadState.TERMINATED) continue;
            const esp = (other.context?.esp ?? 0) >>> 0;
            if (esp >= base && esp < top) return true;
        }
        return false;
    }

    /**
     * Give a reaped thread's stack back — to the stack pool, or (past the pool ceiling)
     * to MemoryManager. Windows deallocates the stack when the thread terminates; holding
     * it forever is the deviation, and at 8 MB of SizeOfStackReserve a handful of dead
     * threads exhaust the heap.
     */
    private releaseStack(thread: Thread): void {
        const size = thread.stackSize >>> 0;
        const base = thread.stackBase >>> 0;
        if (size === 0 || !this.ownedStackBases.has(base)) return;
        if (!this.canReleaseStack(thread)) return;
        this.returnStackBlock(base, size);
    }

    /** Pool (or, past the pool ceiling, free) an owned stack whose release gates passed. */
    private returnStackBlock(base: number, size: number): void {
        this.ownedStackBases.delete(base);
        const allocBase = base - Scheduler.STACK_GUARD;
        const total = size + Scheduler.STACK_GUARD;
        if (this.stackBytesPooled + total > Scheduler.STACK_POOL_MAX_BYTES) {
            this.unprotectStackGuardPage(allocBase);
            // Leaving the pool means the general allocator may carve this VA for anything,
            // and the next tenant is filled by a JS write the JIT cannot see. Drop the
            // blocks v86 compiled from what ran on this stack here, where we still know
            // the extent (§3.1 coherence) — MemoryManager.free does not.
            invalidateGuestCode(allocBase, total);
            this.process?.memory.free(allocBase);
            this.stackBytesReserved -= total;
            this.stackPoolStats.released++;
            return;
        }
        let free = this.stackPool.get(size);
        if (!free) { free = []; this.stackPool.set(size, free); }
        free.push(allocBase);
        this.stackBytesPooled += total;
        this.stackPoolStats.pooled++;
    }

    /**
     * A stack of `size` bytes outside any thread record (kernel32 fiber stacks), from the
     * same guarded pool as thread stacks. Returns its lowest usable byte — the NOACCESS
     * guard page sits just below — or 0 when the VA is exhausted.
     */
    allocateStack(size: number): number {
        let acquired: { allocBase: number; reused: boolean };
        try {
            acquired = this.acquireStack(size);
        } catch {
            // A burst of spawns inside one reap-throttle window can pin released-eligible
            // dead stacks past heap exhaustion; reap now (failure path — no throttle) and
            // retry once before reporting the guest-visible failure.
            this.reapTerminatedThreads();
            try { acquired = this.acquireStack(size); } catch { return 0; }
        }
        const stackBase = (acquired.allocBase + Scheduler.STACK_GUARD) >>> 0;
        // A fresh stack comes from MemoryManager.alloc, which hands out zeroed memory (and
        // writes only pages something dirtied — guest-page-dirty.ts). Re-zeroing it would
        // make the whole reserve resident on creation, where Windows commits a stack lazily
        // behind its guard page. A pooled stack still carries its previous tenant's frames.
        // Guests run code on their own stacks (the SEH trampoline this dispatcher writes
        // into the dead zone below ESP is ours), so a recycled stack can still carry v86
        // blocks compiled from its previous tenant. The zero-fill is a JS write and is
        // invisible to the JIT — same turn, no await between (see §3.1 coherence).
        if (acquired.reused) {
            this.process!.getCurrentMemory().fill(0, stackBase, stackBase + size);
            invalidateGuestCode(stackBase, size);
        }
        return stackBase;
    }

    /**
     * Give back a stack from allocateStack. Refused (false, the block stays owned) while
     * the live ESP or another thread's saved ESP still points into it. The current
     * thread's saved context is stale while it runs, so only its live ESP counts.
     */
    releaseStackBlock(stackBase: number, size: number): boolean {
        const base = stackBase >>> 0;
        size >>>= 0;
        if (size === 0 || !this.ownedStackBases.has(base)) return false;
        if (this.espInStackSpan(base, base + size, this.currentThreadId ?? -1)) { this.stackPoolStats.heldForeignEsp++; return false; }
        this.returnStackBlock(base, size);
        return true;
    }

    /** Stack footprint + lifecycle ledger (harness `threads` state, CreateThread failures).
     *  The three quantities partition `reservedBytes`: what threads that still exist hold,
     *  what is idle in the pool, and what a refused release leaked (see canReleaseStack) —
     *  summing live+pooled would otherwise bury the leak the refusals pay for. */
    getStackFootprint(): {
        reservedBytes: number; pooledBytes: number; liveBytes: number; heldBytes: number;
        pooledBlocks: number; stats: Scheduler['stackPoolStats'];
    } {
        let pooledBlocks = 0;
        for (const free of this.stackPool.values()) pooledBlocks += free.length;
        let liveBytes = 0;
        for (const t of this.threads.values()) {
            if (this.ownedStackBases.has(t.stackBase >>> 0)) liveBytes += (t.stackSize >>> 0) + Scheduler.STACK_GUARD;
        }
        return {
            reservedBytes: this.stackBytesReserved,
            pooledBytes: this.stackBytesPooled,
            liveBytes,
            heldBytes: this.stackBytesReserved - this.stackBytesPooled - liveBytes,
            pooledBlocks,
            stats: { ...this.stackPoolStats },
        };
    }

    /** Publish the image's SizeOfStackReserve (see the sizing rule in createThread). */
    setImageStackReserve(bytes: number): void {
        this.imageStackReserve = Math.max(0, bytes | 0);
    }

    getImageStackReserve(): number {
        return this.imageStackReserve;
    }

    createThread(
        startAddress: number, parameter: number, stackSize: number,
        creationFlags: number, outThreadId: number, memory: Uint8Array,
        notifyDlls = false,
    ): number {
        if (!this.process) return 0;
        this.writeThreadExitStub();
        if (notifyDlls) this.writeThreadStartStub();
        const notify = notifyDlls && this.threadStartStubAddr !== 0;

        const size = threadStackReserve(stackSize, creationFlags, this.imageStackReserve, this.defaultStackSize);
        // Windows puts a PAGE_GUARD page below every thread stack, so an overflow raises
        // STATUS_STACK_OVERFLOW at the moment it happens. Without one the overflow is
        // silent and lands in whatever the allocator placed underneath — the corruption
        // then detonates in an unrelated subsystem with nothing pointing back here.
        const stackBase = this.allocateStack(size);
        if (!stackBase) {
            const f = this.getStackFootprint();
            Logger.error(LogCategory.THREAD,
                `CreateThread failed: out of VA (wanted ${size} bytes; dwStackSize=${stackSize}, ` +
                `image reserve=${this.imageStackReserve}, ${this.threads.size} thread(s) hold ` +
                `${f.liveBytes} of ${f.reservedBytes} bytes of stack, ${f.pooledBytes} idle in ` +
                `the stack pool, ${f.heldBytes} leaked by a refused release)`);
            return 0;
        }
        const stackTop = stackBase + size;

        const threadId = this.nextThreadId;
        const handle = this.resourceProvider.registerKernelObject({
            kind: 'thread', threadId,
        } as KernelThreadObject);
        if (!handle) {
            // Nothing of the thread may outlive a refused handle: no record, no TEB, no stack.
            this.releaseStackBlock(stackBase, size);
            this.setLastError(ERROR_NO_SYSTEM_RESOURCES);
            Logger.error(LogCategory.THREAD, `CreateThread failed: kernel handle table full`);
            return 0;
        }
        this.nextThreadId++;

        // Set up stack: [parameter, exitStubAddr]
        const view = new DataView(memory.buffer, memory.byteOffset, memory.byteLength);
        let esp = stackTop;
        esp -= 4; view.setUint32(esp, parameter >>> 0, true);
        esp -= 4; view.setUint32(esp, this.threadExitStubAddr >>> 0, true);

        const isSuspended = (creationFlags & CREATE_SUSPENDED) !== 0;
        // A guest-created thread enters through the start stub, which runs its DLL_THREAD_ATTACH
        // calls once it gets the loader (and only then picks the DLLs), then the start routine
        // with the frame above. Host-created threads (winmm timer, callback queue) start directly.
        const context = createInitialContext(notify ? this.threadStartStubAddr : startAddress, esp);

        let tebAddress = 0;
        if (this.process.memory) {
            tebAddress = this.tebManager.allocateTeb(threadId, stackBase, stackTop, this.process.memory);
        }

        const thread: Thread = {
            id: threadId, handle,
            state: isSuspended ? ThreadState.SUSPENDED : ThreadState.READY,
            kernelObject: this.resourceProvider.getKernelObject(handle) as KernelThreadObject,
            context,
            stackBase, stackSize: size, stackTop,
            startAddress, parameter,
            waitInfo: null, exitCode: null,
            tlsValues: new Map(), lastError: 0,
            suspendCount: isSuspended ? 1 : 0,
            priority: 0, lastSwitchTime: 0, lastSwitchInsn: 0,
            tebAddress, kernelPinCount: 0,
            apcQueue: [],
            quitPosted: false, quitExitCode: 0,
            asyncParkGeneration: 0,
            dllNotify: notify ? DllNotifyPhase.START : DllNotifyPhase.NONE,
        };

        this.threads.set(threadId, thread);
        this.stackSpanIndex = null;
        this.publishSuspendCount(thread);
        if (!isSuspended) this.enqueueReady(threadId);

        // Initialize implicit TLS data for the new thread.
        // Each PE module with __declspec(thread) vars needs its own TLS data copy.
        this.initImplicitTlsForThread(threadId, thread, memory);

        Logger.log(LogCategory.THREAD,
            `CreateThread: id=${threadId} start=0x${startAddress.toString(16)} stack=0x${stackBase.toString(16)} state=${isSuspended ? 'SUSPENDED' : 'READY'}`);

        if (outThreadId && outThreadId + 4 <= memory.length) {
            view.setUint32(outThreadId, threadId >>> 0, true);
        }

        this.updateMultiThreadMode();
        // Don't requestSwitch here — on real Windows, CreateThread does NOT
        // preempt the calling thread. The new thread is queued and scheduled
        // when the creator yields or its quantum expires. Eager switching
        // causes races (e.g. a counter thread exits because activeFlag
        // isn't set yet by the creating thread).
        //
        // Prefer bootstrap threads at the next natural switch; manual-reset
        // SetEvent-before-wait is covered by pendingWake in sync-objects.
        if (!isSuspended) {
            this.enqueueBootstrapToFirstWait(threadId);
        }

        return handle;
    }

    /**
     * Prefer scheduling a new thread until it blocks at its first wait/sleep.
     * Does not preempt the creator (CreateThread invariant); the child runs at
     * the next quantum, yield, or voluntary wait on the creator thread.
     */
    enqueueBootstrapToFirstWait(threadId: number): void {
        if (!this.threads.has(threadId)) return;
        this.bootstrapUntilFirstWait.add(threadId);
        this.bootstrapRan.set(threadId, [0, 0]);
        this.enqueueReady(threadId, true);
    }

    exitThread(exitCode: number): void {
        const thread = this.getCurrentThread();
        if (!thread) return;
        this.terminateThread(thread.id, exitCode);
        this.requestSwitch();
    }

    /**
     * Unhandled CPU exception (#GP/#UD) on a worker thread: terminate ONLY the
     * faulting thread (exit code = NT status) and reschedule. The dispatcher has
     * already redirected the fault frame's IRET to the spin loop, so the dead
     * thread never executes guest code again; performSwitch skips a TERMINATED
     * current and picks the next runnable at the next boundary.
     */
    terminateCurrentThreadForFault(exitCode: number, detail: string): void {
        const thread = this.getCurrentThread();
        if (!thread || thread.state === ThreadState.TERMINATED) return;
        Logger.error(LogCategory.THREAD,
            `terminateCurrentThreadForFault: T${thread.id} ${detail} — ` +
            `terminating with exit code 0x${(exitCode >>> 0).toString(16)}`);
        this.terminateThread(thread.id, exitCode);
        this.requestSwitch();
    }

    /**
     * Terminate EVERY thread of the process — the faithful Win32 ExitProcess
     * semantics. ExitProcess (unlike ExitThread) tears down the whole process:
     * all threads stop, not just the caller. Without this the worker-pool /
     * winmm-timer / audio threads keep running after the main thread exits,
     * leaving the worker spinning a frozen frame (a pseudo-hang) instead of a
     * clean shutdown. With no runnable threads left, v86 leaves its run loop.
     */
    terminateAllThreads(exitCode: number): void {
        for (const id of Array.from(this.threads.keys())) {
            this.terminateThread(id, exitCode);
        }
        this.requestSwitch();
    }

    private terminateThread(threadId: number, exitCode: number): void {
        const thread = this.threads.get(threadId);
        if (!thread || thread.state === ThreadState.TERMINATED) return;
        if (thread === this.away) this.recallAwayThread();

        Logger.log(LogCategory.THREAD,
            `terminateThread: T${threadId} ${THREAD_STATE_NAMES[thread.state]} -> TERMINATED`);

        // Unregister from wait engine if waiting
        if (thread.state === ThreadState.WAITING) {
            this.waitEngine.unregisterWait(thread);
        }

        const safeExitCode = exitCode >>> 0;
        // A terminated thread leaves the shared table: its handle can be handed to a new
        // thread, and the WASM handler must not answer for the dead one.
        if (this.creationHandleNamesThread(thread)) hypercallDataManager.forgetThreadSuspendCount(thread.handle >>> 0);
        if ((thread.dllNotify ?? 0) & DLL_NOTIFY_WAITING) this.loaderWaiters--;
        thread.dllNotify = DllNotifyPhase.NONE;
        this.setThreadState(thread, ThreadState.TERMINATED);
        // Whatever loader serialization it held is free: a terminated owner can never return it.
        this.dllNotify.releaseThread(threadId);
        thread.exitCode = safeExitCode;
        thread.waitInfo = null;
        thread.context = null;
        this.discardThreadApcs(thread);
        this.alertedWaitResults.delete(thread.id);

        this.removeFromRunQueue(threadId);

        // Persist exit metadata into the kernel object so GetExitCodeThread /
        // WaitForSingleObject can still work after the Thread record is reaped.
        const kobj = thread.kernelObject ?? this.resourceProvider.getKernelObject(thread.handle) as KernelThreadObject | null;
        if (kobj && kobj.kind === 'thread') {
            kobj.terminated = true;
            kobj.exitCode = safeExitCode;
            kobj.basicInformation = { tebAddress: thread.tebAddress, relativePriority: thread.priority };
        }

        // Release owned mutexes
        const releasedMutexes = this.syncObjects.releaseAllMutexesForThread(threadId);
        for (const h of releasedMutexes) this.wakeWaitingThreadsForHandle(h);

        // Release owned critical sections
        this.releaseAllCriticalSectionsForThread(threadId);

        // Clean up per-thread SEH active exception state (re-throw support).
        // Thread teardown must drop the full nested-exception stack for this TEB.
        if (thread.tebAddress > 0) {
            clearAllActiveExceptions(thread.tebAddress);
        }

        this.onThreadTerminated?.(threadId);

        // Wake threads waiting on this thread handle
        this.wakeWaitingThreadsForHandle(thread.handle);

        // Enqueue for deferred reaping (preserves the Thread record until the stack is out)
        this.reapQueue.push({ threadId });

        this.updateMultiThreadMode();
    }

    /** Reap terminated threads: release the stack, then drop the record. NT frees a dead
     *  thread's stack at object teardown (PspThreadDelete → MmDeleteKernelStack); a timed
     *  hold is a deviation that a spawn storm of short-lived task threads converts into
     *  guest-visible exhaustion — with each dead thread's SizeOfStackReserve pinned, a
     *  loader that spawns one task thread per work item runs out mid-load and CreateThread
     *  fails. Protection against re-handing-out a dying stack's address is canReleaseStack
     *  (every refusal there is a provably-live reference), not elapsed time; a refused
     *  thread is retried on later passes so a transient gate does not cost a leaked stack.
     *  Uses index-based head to avoid Array.shift() overhead. */
    private reapTerminatedThreads(): void {
        // Retry pass FIRST: entries refused here get another attempt on the next pass,
        // not twice within this one.
        for (let i = this.reapRetryQueue.length - 1; i >= 0; i--) {
            if (this.tryReap(this.reapRetryQueue[i])) {
                this.reapRetryQueue.splice(i, 1);
            }
        }
        const q = this.reapQueue;
        while (this.reapHead < q.length) {
            const entry = q[this.reapHead];
            if (this.tryReap(entry.threadId)) {
                this.reapHead++;
            } else {
                // Still held (a gate, or the scheduler's current thread until a switch
                // moves `current` on) — queued for the next pass; skip past it so it
                // does not block releasable threads behind it.
                this.reapRetryQueue.push(entry.threadId);
                this.reapHead++;
            }
        }
        // Compact: once head reaches a reasonable threshold, trim consumed entries
        if (this.reapHead > 32) {
            this.reapQueue = q.slice(this.reapHead);
            this.reapHead = 0;
        }
    }

    /** One reap attempt: release `threadId`'s stack and, once it is out of
     *  ownedStackBases, drop the record. False = still held, retry later. */
    private tryReap(threadId: number): boolean {
        const thread = this.threads.get(threadId);
        if (!thread) return true;
        if (thread.state !== ThreadState.TERMINATED) return false;
        // Never reap the thread the scheduler still considers current — currentThreadId
        // is only reassigned when another thread goes RUNNING, so until a switch happens
        // it points here. Deleting it would make getCurrentThread() return null and the
        // step-7 switch path (gated on a non-null current historically) strand a later
        // survivor wake. This guard must sit BEFORE the release: canReleaseStack only
        // reaches the current-thread check through a stack we own, so a foreign-stack
        // current thread would otherwise fall straight through to deletion.
        if (threadId === this.currentThreadId) return false;
        // Release before the record goes: releaseStack reads stackBase/stackSize
        // and the gate walks the live threads for a foreign ESP in this span.
        this.releaseStack(thread);
        if (this.ownedStackBases.has(thread.stackBase >>> 0)) return false;
        if (!this.releaseTeb(thread)) return false;
        this.threads.delete(threadId);
        this.stackSpanIndex = null;
        return true;
    }

    /**
     * Give a reaped thread's TEB and TLS array back, at the same point and behind the same
     * gates as its stack (tryReap runs this only once the stack is out): NT frees the TEB at
     * thread teardown too. Still held (false = retry on a later pass) while FS or the
     * hypercall page still name this TEB — the guest has not left the context. Kept for
     * good: the main thread's, and every TEB once the process is exiting, so the exit report
     * and post-mortem diagnostics read what they always did.
     * Nothing runs in a dead thread after terminateThread (no DLL_THREAD_DETACH or FLS
     * callbacks are delivered) and its SEH state keyed by TEB address is cleared there. The
     * kernel object outlives the record for GetExitCodeThread/waits, which need no TEB; its
     * ThreadBasicInformation TebBaseAddress becomes 0 here, as NT clears Tcb.Teb when it
     * deletes the TEB — the freed address may already be another thread's TEB.
     */
    private releaseTeb(thread: Thread): boolean {
        const teb = thread.tebAddress >>> 0;
        if (teb === 0 || thread.id === this.mainThreadId || System.getInstance().isExiting) return true;
        const cpu = this.getCpu();
        const fsBase = cpu ? (cpuViews(cpu).segmentOffsets[4] ?? 0) >>> 0 : 0;
        if (fsBase === teb || hypercallDataManager.readTebBase() === teb) return false;
        const memory = this.process?.memory;
        if (!memory) return true;
        if (this.tebManager.releaseTeb(thread.id, memory)) {
            const kobj = thread.kernelObject ?? this.resourceProvider.getKernelObject(thread.handle) as KernelThreadObject | null;
            if (kobj?.kind === 'thread' && kobj.basicInformation) kobj.basicInformation = { ...kobj.basicInformation, tebAddress: 0 };
        }
        return true;
    }

    terminateThreadByHandle(handle: number, exitCode: number): boolean {
        const thread = this.threadFromHandle(handle);
        if (!thread) return false;
        this.terminateThread(thread.id, exitCode);
        if (this.currentThreadId === thread.id) this.requestSwitch();
        return true;
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Sleep / Wait / Yield
    // ═══════════════════════════════════════════════════════════════════════

    /**
     * Sole-runnable short Sleep: thread stays RUNNING while v86 yields to host, so no insn-based
     * virtual-time tick. Credit the requested sleep in guest-ms (A/B: __noSleepVirtualCredit).
     * Polls the timer wheel immediately so due waiters wake before guest resumes.
     */
    private creditVirtualTimeForSoleRunnableSleep(ms: number): void {
        if (ms <= 0 || ms === INFINITE) return;
        if ((globalThis as any).__noSleepVirtualCredit) return;
        if (!this.timeService.isVirtualTimeActive()) return;
        // Clamp against wall (creditIdleMs) rather than raw advanceVirtualTime: a game
        // that pumps Sleep(1-2) thousands of times/sec would otherwise run virtual time
        // unbounded-ly ahead of wall, then updateTimeData's own clamp zeroes the
        // instruction clock → slow-motion + audio desync (Sea Dogs). See creditIdleMs.
        const credited = this.timeService.creditIdleMs(ms);
        this.timerWheel.poll(this.timeService.nowMs());
        this.soleRunnableSleepStats.credits++;
        this.soleRunnableSleepStats.msCredited += credited;
    }

    sleepWithContext(
        ms: number, returnAddr: number, postReturnEsp: number,
        callerCtx: { ecx: number; edx: number; ebx: number; ebp: number; esi: number; edi: number; eflags: number },
        alertable: boolean = false
    ): number {
        const thread = this.getCurrentThread();
        if (!thread) return 0;

        // Alertable: check pending APCs
        if (alertable && thread.apcQueue.length > 0) {
            return WAIT_IO_COMPLETION;
        }

        // Validate returnAddr before saving as resume EIP.
        if (!isValidGuestEip(returnAddr)) {
            Logger.error(LogCategory.THREAD,
                `sleepWithContext: invalid returnAddr=0x${returnAddr.toString(16)} T${thread.id}`);
            return 0; // Return immediately without blocking — caller continues from bad address anyway
        }

        if (ms === 0) {
            if (!this.hasOtherRunnableThreads(thread.id)) {
                this.requestYieldToHost(this.computeYieldMs(1), "sleep0");
                return 0;
            }
            // Sleep(0) gives the rest of the quantum only to a ready thread of equal or higher priority.
            if (!this.legacyDispatch() && !this.hasReadyAtOrAbove(this.effectivePriority(thread), thread.id)) {
                return 0;
            }
            const context = createPostReturnContext(returnAddr, postReturnEsp, callerCtx, 0);
            this.transitionTo(thread, ThreadState.READY, null, context);
            this.requestSwitch();
            return 0;
        }

        if (!this.hasOtherRunnableThreads(thread.id)) {
            // A Sleep is an NT delay wait even when it is the last runnable thread, so the
            // DEFAULT for every duration is blockThread + the timer wheel. That includes
            // Sleep(INFINITE), which parks with no timeout and nothing left to wake it —
            // faithful, since a sole thread sleeping forever is exactly what NT does.
            //
            // Setting __noSoleRunnableSleepBlock takes the host-yield path for short sleeps
            // instead: stay RUNNING, credit virtual time, yield. That credit exists because
            // a yield retires no guest instructions, so updateTimeData() never ticks and a
            // timeGetTime-paced loop sees a frozen clock; pollTimeouts()' idle pump is gated
            // off while any thread is RUNNING. It is capped at SOLE_RUNNABLE_SLEEP_CREDIT_MAX_MS
            // because crediting a full long `ms` against a host yield capped at 50ms would
            // fast-forward virtual time.
            // A/B kill-switches: __noSoleRunnableSleepBlock (path), __noSleepVirtualCredit (credit)
            if (ms !== INFINITE && ms <= SOLE_RUNNABLE_SLEEP_CREDIT_MAX_MS
                && (globalThis as { __noSoleRunnableSleepBlock?: boolean }).__noSoleRunnableSleepBlock) {
                this.sleepPathStats.soleRunnableYield++;
                this.creditVirtualTimeForSoleRunnableSleep(ms);
                this.requestYieldToHost(ms, "sleepN");
                return 0;
            }
            const context = createPostReturnContext(returnAddr, postReturnEsp, callerCtx, 0);
            this.sleepPathStats.blockedWait++;
            this.blockThread(thread, WaitReason.SLEEP, [], false,
                ms === INFINITE ? null : ms, alertable, 0, context);
            this.requestYieldToHost(this.computeYieldMs(ms === INFINITE ? 50 : ms), "sleepNLong");
            return WAIT_BLOCKED_NO_SWITCH;
        }

        const context = createPostReturnContext(returnAddr, postReturnEsp, callerCtx, 0);
        this.sleepPathStats.blockedWait++;
        this.blockThread(thread, WaitReason.SLEEP, [], false, ms === INFINITE ? null : ms, alertable, 0, context);
        this.requestSwitch();
        return WAIT_BLOCKED_NO_SWITCH;
    }

    waitForMessage(
        returnAddr: number,
        postReturnEsp: number,
        callerCtx: { ecx: number; edx: number; ebx: number; ebp: number; esi: number; edi: number; eflags: number },
    ): boolean {
        const thread = this.getCurrentThread();
        if (!thread) return false;

        if (!isValidGuestEip(returnAddr)) {
            Logger.error(LogCategory.THREAD,
                `waitForMessage: invalid returnAddr=0x${returnAddr.toString(16)} T${thread.id}`);
            return false;
        }

        const context = createPostReturnContext(returnAddr, postReturnEsp, callerCtx, 1);
        this.blockThread(thread, WaitReason.MESSAGE, [], false, null, false, 0, context);
        if (this.hasOtherRunnableThreads(thread.id)) {
            this.requestSwitch();
        } else {
            // Sole thread: yield to host so input/timers/posted messages can arrive.
            this.requestYieldToHost(this.computeYieldMs(50), "waitMsg");
        }
        return true;
    }

    wakeMessageWaiters(targetThreadId?: number): void {
        for (const thread of this.threads.values()) {
            if (thread.state !== ThreadState.WAITING) continue;
            const info = thread.waitInfo;
            // WaitMessage parks with reason MESSAGE; MsgWaitForMultipleObjects parks on
            // its handles with the queue as an extra slot, so its reason is a handle one.
            if (!info || (info.reason !== WaitReason.MESSAGE && info.messageWakeResult === undefined)) continue;
            if (targetThreadId !== undefined && thread.id !== targetThreadId) continue;
            // bWaitAll means ALL the handles AND input; input alone does not end that wait.
            if (info.waitAll && info.handles.length > 0) {
                const decision = this.syncObjects.checkWait(
                    info.handles, true, thread.id, (tid) => this.threads.get(tid) ?? null);
                if (!decision.ready) continue;
            }
            this.wakeThread(thread, info.messageWakeResult ?? 1); // TRUE — WaitMessage return value
        }
    }

    /** PostQuitMessage sets the per-thread quit flag (Windows semantics). */
    postQuitForCurrentThread(exitCode: number): void {
        const thread = this.getCurrentThread();
        if (!thread) return;
        thread.quitPosted = true;
        thread.quitExitCode = exitCode;
        Logger.log(LogCategory.THREAD, `T${thread.id} PostQuitMessage(${exitCode}) - per-thread flag set`);
    }

    /** Check quit state for a thread. Returns null if thread not found. */
    getQuitState(threadId: number): { posted: boolean; exitCode: number } | null {
        const thread = this.threads.get(threadId);
        if (!thread) return null;
        return { posted: thread.quitPosted, exitCode: thread.quitExitCode };
    }

    /** True when `threadId` (or, with no id, any live thread) has an unconsumed PostQuitMessage. */
    hasPendingQuit(threadId?: number): boolean {
        if (threadId !== undefined) return this.threads.get(threadId)?.quitPosted === true;
        for (const thread of this.threads.values()) {
            if (thread.quitPosted && thread.state !== ThreadState.TERMINATED) return true;
        }
        return false;
    }

    /** Clear the quit flag after WM_QUIT has been consumed by GetMessage/PeekMessage. */
    clearQuitFlag(threadId: number): void {
        const thread = this.threads.get(threadId);
        if (thread) {
            thread.quitPosted = false;
            thread.quitExitCode = 0;
        }
    }

    waitForObjectsWithContext(
        handles: number[], waitAll: boolean, timeoutMs: number,
        returnAddr: number, postReturnEsp: number,
        callerCtx: { ecx: number; edx: number; ebx: number; ebp: number; esi: number; edi: number; eflags: number },
        alertable: boolean = false,
        onWake?: WaitCompletion,
    ): number {
        const thread = this.getCurrentThread();
        if (!thread) return WAIT_FAILED;
        this.takeSignals();

        const resolved = this.resolveHandles(handles, thread);
        if (!this.syncObjects.validateHandles(resolved)) { this.setLastError(6); return WAIT_FAILED; }
        // NtWaitForMultipleObjects(WaitAll) refuses one object twice: STATUS_INVALID_PARAMETER_MIX.
        if (waitAll && this.syncObjects.hasDuplicateObjects(resolved)) { this.setLastError(87); return WAIT_FAILED; }

        const decision = this.syncObjects.tryWait(resolved, waitAll, thread.id, (tid) => this.threads.get(tid) ?? null);
        if (decision.ready) return decision.result;

        if (alertable && thread.apcQueue.length > 0) return WAIT_IO_COMPLETION;
        if (timeoutMs === 0) {
            // A zero-timeout wait is only a probe: preserve WAIT_TIMEOUT and never
            // park the caller.  On Windows the polling thread is still preemptible,
            // though.  In the emulator a tight loop of WFSO(event, 0) can otherwise
            // cross thousands of thunk boundaries without retiring enough guest
            // instructions to expire its quantum, starving the READY thread that is
            // supposed to SetEvent (TLJ's loader/audio workers are one such pattern).
            // Requesting the normal thunk-boundary switch restores that fairness; it
            // does not consume/signals the object or change the observable result.
            if (this.hasOtherRunnableThreads(thread.id)) this.requestSwitch();
            return WAIT_TIMEOUT;
        }

        // Debug: Log when a thread blocks on INFINITE wait (helps trace unsignaled events)
        if (timeoutMs === INFINITE) {
            const handleDescs = resolved.map(h => {
                const obj = this.syncObjects.describeHandle(h);
                return `0x${h.toString(16)}(${obj})`;
            });
            Logger.verbose(LogCategory.THREAD,
                `T${thread.id} BLOCKING INFINITE on ${handleDescs.join(',')} ret=0x${returnAddr.toString(16)}`);
        }

        // Validate returnAddr before saving it as the thread's resume EIP.
        // A bad returnAddr (e.g. bootloader address, null) would cause a crash when
        // the thread is later restored and stackBasedRestore writes it to the stack.
        if (!isValidGuestEip(returnAddr)) {
            Logger.error(LogCategory.THREAD,
                `waitForObjectsWithContext: invalid returnAddr=0x${returnAddr.toString(16)} T${thread.id} — returning WAIT_FAILED`);
            return WAIT_FAILED;
        }

        const context = createPostReturnContext(returnAddr, postReturnEsp, callerCtx, WAIT_OBJECT_0);

        // Nothing else can run: park on the timer wheel anyway. A finite timeout must be
        // CONSUMED, not answered — WAIT_TIMEOUT before the deadline is guest-measurable.
        // Blade of Darkness derives its whole game clock from the RDTSC delta across
        // WaitForSingleObject(sem, 100) and scales every frame by it. While parked no
        // thread is READY/RUNNING, so pollTimeouts' idle pump paces virtual time in wall
        // time and the wheel entry blockThread registers delivers the WAIT_TIMEOUT.
        if (!this.hasOtherRunnableThreads(thread.id)) {
            this.blockThread(thread, waitAll ? WaitReason.MULTIPLE_OBJECTS : WaitReason.SINGLE_OBJECT,
                resolved, waitAll, timeoutMs === INFINITE ? null : timeoutMs, alertable, 0, context,
                false, false, false, undefined, onWake);
            this.requestYieldToHost(this.computeYieldMs(timeoutMs), "waitObj");
            return WAIT_BLOCKED_NO_SWITCH;
        }

        this.blockThread(thread, waitAll ? WaitReason.MULTIPLE_OBJECTS : WaitReason.SINGLE_OBJECT,
            resolved, waitAll, timeoutMs === INFINITE ? null : timeoutMs, alertable, 0, context,
            false, false, false, undefined, onWake);
        this.requestSwitch();
        // Must NOT return WAIT_OBJECT_0 to the sync thunk — the thread is WAITING with a
        // saved post-return context; stub RET would resume guest code on a parked thread
        // (SS2 boot: T2 WFSO + T1 continues → stack corruption → 0x7c07).
        return WAIT_BLOCKED_NO_SWITCH;
    }

    /**
     * MsgWaitForMultipleObjects*: wait on `handles` OR on this thread's message queue,
     * the queue being one more wait slot whose leg reports `messageResult`
     * (WAIT_OBJECT_0 + nCount). Win32 models it exactly that way — the queue is a real
     * waitable handle appended to the array — so the handle legs, the timeout and the
     * return mapping stay identical to WaitForMultipleObjects.
     *
     * `handles` may be empty (the pure "wait for input" form), in which case the queue
     * is the only slot and this degenerates into waitForMessage with a timeout.
     */
    waitForObjectsOrMessageWithContext(
        handles: number[], waitAll: boolean, timeoutMs: number, messageResult: number,
        returnAddr: number, postReturnEsp: number,
        callerCtx: { ecx: number; edx: number; ebx: number; ebp: number; esi: number; edi: number; eflags: number },
        alertable: boolean = false
    ): number {
        const thread = this.getCurrentThread();
        if (!thread) return WAIT_FAILED;
        this.takeSignals();

        let resolved: number[] = [];
        if (handles.length > 0) {
            resolved = this.resolveHandles(handles, thread);
            if (!this.syncObjects.validateHandles(resolved)) { this.setLastError(6); return WAIT_FAILED; }
            if (waitAll && this.syncObjects.hasDuplicateObjects(resolved)) { this.setLastError(87); return WAIT_FAILED; }
            const decision = this.syncObjects.tryWait(
                resolved, waitAll, thread.id, (tid) => this.threads.get(tid) ?? null);
            if (decision.ready) return decision.result;
        }

        if (alertable && thread.apcQueue.length > 0) return WAIT_IO_COMPLETION;
        if (timeoutMs === 0) {
            // Same as waitForObjectsWithContext: a zero timeout is a probe, never a park.
            if (this.hasOtherRunnableThreads(thread.id)) this.requestSwitch();
            return WAIT_TIMEOUT;
        }

        if (!isValidGuestEip(returnAddr)) {
            Logger.error(LogCategory.THREAD,
                `waitForObjectsOrMessageWithContext: invalid returnAddr=0x${returnAddr.toString(16)} T${thread.id} — returning WAIT_FAILED`);
            return WAIT_FAILED;
        }

        const context = createPostReturnContext(returnAddr, postReturnEsp, callerCtx, WAIT_OBJECT_0);
        const reason = resolved.length === 0
            ? WaitReason.MESSAGE
            : (waitAll ? WaitReason.MULTIPLE_OBJECTS : WaitReason.SINGLE_OBJECT);
        this.blockThread(thread, reason, resolved, waitAll,
            timeoutMs === INFINITE ? null : timeoutMs, alertable, 0, context,
            false, false, false, messageResult);
        if (this.hasOtherRunnableThreads(thread.id)) {
            this.requestSwitch();
        } else {
            this.requestYieldToHost(this.computeYieldMs(timeoutMs), "msgWaitObj");
        }
        return WAIT_BLOCKED_NO_SWITCH;
    }

    waitForObjectsExWithContext(
        handles: number[], waitAll: boolean, timeoutMs: number, alertable: boolean,
        returnAddr: number, postReturnEsp: number,
        callerCtx: { ecx: number; edx: number; ebx: number; ebp: number; esi: number; edi: number; eflags: number }
    ): number {
        return this.waitForObjectsWithContext(handles, waitAll, timeoutMs, returnAddr, postReturnEsp, callerCtx, !!alertable);
    }

    waitForSingleObjectWithContext(
        handle: number, timeoutMs: number,
        returnAddr: number, postReturnEsp: number,
        callerCtx: { ecx: number; edx: number; ebx: number; ebp: number; esi: number; edi: number; eflags: number },
        alertable: boolean = false
    ): number {
        return this.waitForObjectsWithContext([handle], false, timeoutMs, returnAddr, postReturnEsp, callerCtx, alertable);
    }

    waitForSingleObjectExWithContext(
        handle: number, timeoutMs: number, alertable: boolean,
        returnAddr: number, postReturnEsp: number,
        callerCtx: { ecx: number; edx: number; ebx: number; ebp: number; esi: number; edi: number; eflags: number }
    ): number {
        return this.waitForObjectsWithContext([handle], false, timeoutMs, returnAddr, postReturnEsp, callerCtx, !!alertable);
    }

    yield(cpu: V86Cpu): void {
        const thread = this.getCurrentThread();
        if (!thread || !this.hasOtherRunnableThreads(thread.id)) return;
        this.requestSwitch();
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Timer Thread Support (WinMM dedicated timer thread)
    // ═══════════════════════════════════════════════════════════════════════

    /**
     * Block the timer thread on its wake event. Called by WinMM after creation
     * and by dispatchTimerThreadCallbacks when no more work.
     */
    blockTimerThread(timerThreadId: number, wakeEvent: number): void {
        const thread = this.threads.get(timerThreadId);
        if (!thread) return;

        // Check if event is already signaled (race: setEvent fired while T was not WAITING).
        // If so, consume the signal (auto-reset) and don't block — stay runnable.
        const decision = this.syncObjects.tryWait(
            [wakeEvent], false, thread.id,
            (tid) => this.threads.get(tid) ?? null
        );
        if (decision.ready) {
            this.traceTimerThread(`blockTimer T${thread.id}: wake event pre-signaled, staying runnable`);
            return;
        }

        // If the thread is RUNNING (current), save CPU state
        if (thread.state === ThreadState.RUNNING) {
            const cpu = this.getCpu();
            if (!cpu) return;
            const ctx = this.saveCurrentThreadContext(cpu);
            this.traceTimerThread(
                `blockTimer T${thread.id} savedEip=0x${ctx.eip.toString(16)} → WAITING on 0x${wakeEvent.toString(16)}`);
            this.blockThread(thread, WaitReason.SINGLE_OBJECT, [wakeEvent], false, null, false, 0, ctx);
            this.requestSwitch();
        } else if (thread.state === ThreadState.READY && thread.context) {
            // Thread is READY (just created, not yet scheduled) — block it directly
            this.blockThread(thread, WaitReason.SINGLE_OBJECT, [wakeEvent], false, null, false, 0, thread.context);
        }
    }

    /**
     * WinMM calls this when the dedicated timer thread is created or torn down.
     * Keeps a hot-path cache so non-timer threads skip getModule() on every boundary.
     */
    notifyWinmmTimerThread(timerThreadId: number, wakeEvent: number): void {
        this.cachedWinmmTimerThreadId = timerThreadId >>> 0;
        this.cachedWinmmTimerWakeEvent = wakeEvent >>> 0;
        if (timerThreadId === 0) {
            this.cachedWinmmModule = null;
        } else {
            this.cachedWinmmModule = (this.process?.getModule('winmm') as import('../../modules/winmm').WinMM | undefined) ?? null;
        }
    }

    /**
     * Cheap pre-guard before timer-thread dispatch. ~98% of historical calls were on
     * non-timer threads and only incremented notTimerThread after getModule().
     */
    private tryDispatchTimerThreadCallbacks(cpu: V86Cpu): boolean {
        this.timerDispatchStats.gateCalls++;
        const tid = this.cachedWinmmTimerThreadId;
        if (tid === 0) {
            this.timerDispatchStats.gateNoTimerThread++;
            return false;
        }
        if (this.currentThreadId !== tid) {
            this.timerDispatchStats.gateNotTimerThread++;
            return false;
        }
        return this.dispatchTimerThreadCallbacks(cpu);
    }

    /**
     * Dispatch a pending timer callback if the current thread is the WinMM timer thread.
     * Returns true if a callback was dispatched (CPU state modified).
     */
    private dispatchTimerThreadCallbacks(cpu: V86Cpu): boolean {
        const winmm = this.cachedWinmmModule;
        if (!winmm || winmm.timerThreadId === 0) return false;
        if (winmm.timerThreadId !== this.cachedWinmmTimerThreadId) {
            this.notifyWinmmTimerThread(winmm.timerThreadId, winmm.timerWakeEvent);
        }
        this.timerDispatchStats.calls++;

        const currentThread = this.getCurrentThread();
        if (!currentThread || currentThread.id !== this.cachedWinmmTimerThreadId) {
            this.timerDispatchStats.gateCacheMismatch++;
            return false;
        }

        // Dispatch ONLY on a RUNNING timer thread. The timer thread can still be
        // "current" at a boundary right after blockTimerThread parked it (WAITING), or
        // right after a same-boundary timer fire setEvent-woke it (READY — switch not
        // yet performed). Invoking a callback then writes the callback EIP into the
        // live CPU of a thread performSwitch will NOT re-save (only RUNNING current
        // threads are saved) — the next thread's restore overwrites it, the callback
        // never executes, and its slot leaks permanently. ~0.5% of dispatches under
        // load → 256 slots → "CallbackError: Pending callback slots exhausted".
        // Caught live via dbg.timers().trace:
        // invoke#N with NO cbReturn, then empty→block with inFlight incremented, with
        // asyncParkTimer=0 and pendRestore=0. Returning false is safe and lossless —
        // a READY timer thread is in the runQueue; performSwitch runs it and the
        // post-switch dispatch (5b/7b) re-enters here with the thread properly RUNNING.
        if (currentThread.state !== ThreadState.RUNNING) {
            this.timerDispatchStats.notRunning++;
            return false;
        }

        // Fairness guard: if other threads are runnable and this timer thread has
        // already consumed its budget, do not dispatch another timer callback on this
        // boundary. Let regular switch logic run first, otherwise repeated timer
        // callbacks can starve the game thread. The budget is WINMM_TIMER_QUANTUM_MS,
        // which is never below the general quantum, so the software audio mixer can
        // finish a tick's drain before yielding — deferring mid-drain fragments PCM
        // production into bursts and underruns the audio SAB (audible crackle).
        if (this.hasOtherRunnableThreads(currentThread.id)) {
            // Instruction-based budget (deterministic, platform-independent) — this gate steers
            // the T3-audio-timer vs game-thread interleaving, so a wall-clock (performance.now)
            // measure would fragment the interleaving differently per host speed. Mirror
            // quantumExpired: budget = WINMM_TIMER_QUANTUM_MS worth of retired instructions.
            const budgetInsns = (WINMM_TIMER_QUANTUM_MS * TARGET_INSN_PER_MS) >>> 0;
            const elapsedInsns = this.insnsSinceSwitch(currentThread, cpu);
            if (elapsedInsns >= budgetInsns) {
                Logger.verbose(
                    LogCategory.THREAD,
                    `dispatchTimerCallback: defer on T${currentThread.id} for fairness ` +
                    `(insns=${elapsedInsns}, budget=${budgetInsns})`
                );
                this.requestSwitchAny();
                this.timerDispatchStats.deferred++;
                this.timerDispatchStats.deferStreak++;
                if (this.timerDispatchStats.deferStreak > this.timerDispatchStats.maxDeferStreak) {
                    this.timerDispatchStats.maxDeferStreak = this.timerDispatchStats.deferStreak;
                }
                return false;
            }
        }

        // Only dispatch when timer thread is at spin loop (not mid-callback).
        // Without this guard, tick boundaries fire timerWheel.poll() → onTimerFire
        // → dispatchTimerThreadCallbacks while a previous callback is still executing,
        // causing nested callbacks that defer the counter-incrementing epilogue.
        const eip = readEip(cpu);
        if (this.spinLoopBase > 0 && (eip < this.spinLoopBase || eip >= this.spinLoopEnd)) {
            this.timerDispatchStats.eipGuard++;
            return false;
        }

        const cbMgr = this.process!.dispatcher?.callbackManager;
        if (!cbMgr) return false;

        // SAFETY NET for the timer-callback pin: we are at the spin loop (eipGuard passed),
        // so no winmm callback is mid-execution. If the pin is still held yet nothing is
        // in flight, a previous unpin path was missed — force-clear it now so a stale pin
        // can never permanently defer switches (starvation). Self-heals within one cycle.
        if (this.timerCallbackPinActive && (cbMgr.getWinmmInFlight?.() ?? 0) === 0) {
            this.unpinTimerCallbackThread();
            this.timerDispatchStats.timerStalePinCleared++;
            Logger.warn(LogCategory.THREAD,
                `[winmm] stale timer-callback pin cleared (count=${this.timerDispatchStats.timerStalePinCleared})`);
        }

        // Non-blocking telemetry: the timer thread is at the spin loop while it still
        // holds an in-flight callback — the abandonment signature. We must NOT block
        // dispatch on this: the abandoned callback is NOT resumed by the async-restore
        // machinery (live data: no pending restore exists; the thread is RUNNING at the
        // spin loop with the slot still held). Blocking deadlocks the whole timer
        // subsystem — observed as startup freeze during a perf-calibration timer storm
        // (winmmInFlight stuck at 1, this counter climbing, only the cursor rendering).
        // The real bug is on the context-SAVE side: the timer thread must not be saved
        // with EIP=spinLoop while mid-callback (so it resumes mid-callback and RETs
        // through its return stub → releaseCallback). This counter measures how often
        // the abandonment signature occurs.
        if (cbMgr.hasInFlightCallbacksForThread(currentThread.id)) {
            this.timerDispatchStats.spinInFlight++;
        }

        // A pending async restore for this thread means it is parked MID-CALLBACK at the
        // spin loop (the async-park context saves EIP=spinLoop) and was woken to RESUME
        // the in-flight callback — not for new timer work. Do not dispatch a new callback
        // on top of the parked frame, and above all do not re-block on the wake event:
        // that strands the restore — every thread goes WAITING, virtual time freezes, the
        // next timer tick never fires, and the wake event is never signaled again. Reachable via
        // the post-performSwitch dispatch call sites, before the next boundary's
        // onPollAsyncRestores.
        // Returning false lets that step-1 apply the restore at the very next boundary —
        // canApply is unconditionally true at the spin loop, so unlike a reverted in-flight
        // guard this defer is bounded and cannot deadlock the timer subsystem.
        if (this.process?.dispatcher?.hasPendingAsyncRestoreForThread?.(currentThread.id)) {
            this.timerDispatchStats.pendRestoreDeferred++;
            this.traceTimerThread(`dispatch deferred: pending async restore for T${currentThread.id}`);
            return false;
        }

        // Dispatch one pending callback
        const cb = winmm.shiftPendingCallback();
        if (!cb) {
            // No more work — re-block on wake event
            this.timerDispatchStats.empty++;
            const inFlight = cbMgr.getWinmmInFlight?.() ?? 0;
            if (inFlight > 0 || this.process?.dispatcher?.hasPendingAsyncRestoreForThread?.(currentThread.id)) {
                this.traceTimerThread(
                    `empty→block T${currentThread.id} eip=0x${eip.toString(16)} inFlight=${inFlight} ` +
                    `pendRestore=${this.process?.dispatcher?.hasPendingAsyncRestoreForThread?.(currentThread.id) ? 1 : 0}`);
            }
            this.blockTimerThread(currentThread.id, this.cachedWinmmTimerWakeEvent || winmm.timerWakeEvent);
            return false;
        }
        this.timerDispatchStats.invoked++;
        this.traceTimerThread(
            `invoke#${this.timerDispatchStats.invoked} cb=0x${cb.callbackAddr.toString(16)} ` +
            `esp=0x${readEsp(cpu).toString(16)} inFlight=${cbMgr.getWinmmInFlight?.() ?? 0}`);
        this.timerDispatchStats.deferStreak = 0;

        Logger.verbose(LogCategory.THREAD,
            `dispatchTimerCallback: T${currentThread.id} cb=0x${cb.callbackAddr.toString(16)} timerId=${cb.timerId} EIP=0x${readEip(cpu).toString(16)} ESP=0x${readEsp(cpu).toString(16)}`);

        // Track the peak in-flight winmm_timer count (cheap). With the atomic-execution pin
        // the previous callback always returns before we dispatch here, so this stays ~0-1;
        // a climbing value is the signature of a residual abandonment leak.
        {
            const inFlightBefore = cbMgr.getWinmmInFlight?.() ?? 0;
            if (inFlightBefore > this.timerDispatchStats.maxInflightSeen) {
                this.timerDispatchStats.maxInflightSeen = inFlightBefore;
            }
        }

        // Pin the timer thread so the callback runs atomically: its internal SetEvent wakes
        // the waiter and requests a switch, but the pin defers that switch until the callback
        // RETs through its return stub (→ handleCallbackReturn → releaseCallback + unpin).
        // This removes the fragile mid-callback save/restore that leaked slots. Unpin on a
        // thrown invoke so a failed dispatch never leaks the pin.
        this.pinTimerCallbackThread();
        try {
            cbMgr.invokeCallback(
                cb.callbackAddr,
                cb.args || [cb.timerId, 0, cb.dwUser, 0, 0],
                0,                          // callerCleanup (stdcall timer callback cleans own args)
                undefined,                  // no completeThunk
                false,                      // not cdecl
                'winmm_timer',             // source
                undefined,                  // no frameId
                { forceSyntheticReturnEip: true }  // return to spin loop after callback
            );
        } catch (e) {
            this.unpinTimerCallbackThread();
            throw e;
        }
        return true;  // callback dispatched, let v86 execute it
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Critical Sections
    // ═══════════════════════════════════════════════════════════════════════

    enterCriticalSectionWithContext(
        lpCriticalSection: number,
        lockSemHandle: number,
        returnAddr: number, postReturnEsp: number,
        callerCtx: { ecx: number; edx: number; ebx: number; ebp: number; esi: number; edi: number; eflags: number }
    ): boolean {
        const thread = this.getCurrentThread();
        if (!thread) return false;

        // In our cooperative model, no other thread runs between JS statements.
        // Check if event is already signaled before blocking (avoids RUNNING→WAITING→READY→RUNNING dance).
        const decision = this.syncObjects.tryWait(
            [lockSemHandle], false, thread.id,
            (tid) => this.threads.get(tid) ?? null
        );
        if (decision.ready) {
            // Event already signaled — acquire CS directly, no state transitions needed
            this.takeCriticalSection(lpCriticalSection, thread.id);
            return true;
        }

        // Event not signaled — block and wait
        if (!isValidGuestEip(returnAddr)) {
            Logger.error(LogCategory.THREAD,
                `enterCriticalSectionWithContext: invalid returnAddr=0x${returnAddr.toString(16)} T${thread.id}`);
            return false; // Caller (EnterCriticalSection) treats false as "use spin loop"
        }
        const context = createPostReturnContext(returnAddr, postReturnEsp, callerCtx, 0);
        return this.blockOnCriticalSection(thread, lockSemHandle, lpCriticalSection, context);
    }

    /**
     * With a second processor: blocks the current thread, which called EnterCriticalSection, until
     * the section's owner has left it. Then it tries again. To hand the section over to it, as on
     * one processor, would let nobody in until it runs, and the thread that left would wait for it
     * at its next try, and so on in turns. Returns false on one processor.
     */
    waitForCriticalSection(lockSemHandle: number, returnAddr: number, call: Omit<CpuContext, "eip" | "domain">): boolean {
        const thread = this.getCurrentThread();
        if (!thread || !this.sectionRetry) return false;
        const esp = (call.esp - 4) >>> 0;
        guardStackWrite(esp, 4, 'sched:sectionRetry', returnAddr);
        Mem.writeUint32(esp, returnAddr);
        const { eax, ecx, edx, ebx, ebp, esi, edi, eflags } = call;
        // The section has an owner, so a signal from before means nothing now.
        this.resetEvent(lockSemHandle);
        this.blockOnCriticalSection(thread, lockSemHandle, 0,
            { eax, ecx, edx, ebx, esp, ebp, esi, edi, eflags, eip: this.sectionRetry, domain: "guest" });
        return true;
    }

    private blockOnCriticalSection(thread: Thread, lockSemHandle: number, handOver: number, context: CpuContext): boolean {
        this.blockThread(thread, WaitReason.CRITICAL_SECTION, [lockSemHandle], false, null, false, handOver, context);

        if (!this.hasOtherRunnableThreads(thread.id)) {
            // No runnable peers (CS owner is sleeping) — yield to browser so
            // the sleep timer can fire, wake the owner, and release the CS.
            // Return false so EnterCriticalSection redirects EIP to spin loop
            // instead of resuming guest code while this thread is WAITING.
            this.requestYieldToHost(this.computeYieldMs(50), "enterCS");
            return false;
        }

        this.requestSwitch();
        return true;
    }

    waitOnAddress(cpu: V86Cpu, address: number): boolean {
        const thread = this.getCurrentThread();
        if (!thread) return false;

        const eip = readEip(cpu);
        if (!this.isValidEipForRestore(eip)) return false;
        const context = this.saveCurrentThreadContext(cpu);

        this.blockThread(thread, WaitReason.CRITICAL_SECTION, [], false, null, false, address, context);
        this.requestSwitch();
        return true;
    }

    /**
     * For a lock found taken. True: it is this thread's now. False: the thread is parked until it is, or,
     * with a second processor, until it tries again: see waitForCriticalSection.
     */
    enterSrwLockWithContext(
        lockPtr: number,
        wantExclusive: boolean,
        waitEvent: number,
        returnAddr: number, postReturnEsp: number,
        callerCtx: { ecx: number; edx: number; ebx: number; ebp: number; esi: number; edi: number; eflags: number }
    ): boolean {
        const thread = this.getCurrentThread();
        if (!thread) return false;

        // A signal nobody took would only wake this thread for another look at the lock.
        this.syncObjects.tryWait([waitEvent], false, thread.id, (tid) => this.threads.get(tid) ?? null);
        if (acquireSrwLockOrQueue(lockPtr, wantExclusive)) return true;

        if (!isValidGuestEip(returnAddr)) {
            Logger.error(LogCategory.THREAD,
                `enterSrwLockWithContext: invalid returnAddr=0x${returnAddr.toString(16)} T${thread.id}`);
            return false;
        }

        const context = createPostReturnContext(returnAddr, postReturnEsp, callerCtx, 0);
        const retry = wantExclusive ? this.srwRetry.exclusive : this.srwRetry.shared;
        if (retry) {
            // Below the call's own return address, whose slot the thread parks through.
            context.eip = retry;
            context.esp = (postReturnEsp - 12) >>> 0;
            guardStackWrite(context.esp, 4, 'sched:srwRetry', returnAddr);
            Mem.writeUint32(context.esp, returnAddr);
        }
        this.blockThread(
            thread, WaitReason.SRW_LOCK, [waitEvent], false, null, false, retry ? 0 : lockPtr, context, wantExclusive,
        );

        if (!this.hasOtherRunnableThreads(thread.id)) {
            this.requestYieldToHost(this.computeYieldMs(50), "enterSRW");
            return false;
        }

        this.requestSwitch();
        return false;
    }

    sleepConditionVariableSrwWithContext(
        cvEvent: number,
        lockPtr: number,
        sharedHeld: boolean,
        timeoutMs: number,
        returnAddr: number, postReturnEsp: number,
        callerCtx: { ecx: number; edx: number; ebx: number; ebp: number; esi: number; edi: number; eflags: number },
    ): number {
        return this.sleepConditionVariable(
            cvEvent, WaitReason.SRW_LOCK, lockPtr, !sharedHeld, timeoutMs, returnAddr, postReturnEsp, callerCtx);
    }

    sleepConditionVariableCsWithContext(
        cvEvent: number,
        csPtr: number,
        timeoutMs: number,
        returnAddr: number, postReturnEsp: number,
        callerCtx: { ecx: number; edx: number; ebx: number; ebp: number; esi: number; edi: number; eflags: number },
    ): number {
        return this.sleepConditionVariable(
            cvEvent, WaitReason.CRITICAL_SECTION, csPtr, false, timeoutMs, returnAddr, postReturnEsp, callerCtx);
    }

    /**
     * Block on the CV event after the caller released its lock, and return only with that lock
     * re-taken: 1 (TRUE) on a signal, 0 with ERROR_TIMEOUT on a timeout, WAIT_BLOCKED_NO_SWITCH
     * when parked. The lock may be busy by then: the usual waker still holds it.
     */
    private sleepConditionVariable(
        cvEvent: number,
        lockKind: ConditionLock, lockPtr: number, exclusive: boolean,
        timeoutMs: number,
        returnAddr: number, postReturnEsp: number,
        callerCtx: { ecx: number; edx: number; ebx: number; ebp: number; esi: number; edi: number; eflags: number },
    ): number {
        const thread = this.getCurrentThread();
        if (!thread) return 0;

        const decision = this.syncObjects.tryWait(
            [cvEvent], false, thread.id,
            (tid) => this.threads.get(tid) ?? null,
        );
        let result: number | undefined;
        if (decision.ready) {
            result = 1;
        } else if (timeoutMs === 0) {
            this.setThreadLastError(thread, ERROR_TIMEOUT);
            result = 0;
        }
        if (result !== undefined && this.retakeLock(lockKind, lockPtr, exclusive, thread.id)) return result;

        if (!isValidGuestEip(returnAddr)) {
            Logger.error(LogCategory.THREAD,
                `sleepConditionVariable: invalid returnAddr=0x${returnAddr.toString(16)} T${thread.id}`);
            this.retakeLock(lockKind, lockPtr, exclusive, thread.id);
            return 0;
        }

        const context = createPostReturnContext(returnAddr, postReturnEsp, callerCtx, 0);
        if (result === undefined) {
            this.blockThread(
                thread, WaitReason.SINGLE_OBJECT, [cvEvent], false,
                timeoutMs === INFINITE ? null : timeoutMs,
                false, lockPtr, context, exclusive, true, lockKind === WaitReason.CRITICAL_SECTION,
            );
        } else {
            // Releasing the lock handed it to a queued thread: only that wait is left.
            this.blockThread(
                thread, lockKind, [this.lockWaitEvent(lockKind, lockPtr)], false, null,
                false, lockPtr, context, exclusive, false, false, undefined, undefined, result,
            );
        }

        if (!this.hasOtherRunnableThreads(thread.id)) {
            // The thread is already parked (blockThread above) — the guest must NOT
            // keep executing past the wait, or the eventual wake would rewind it onto
            // a stack it has since overwritten. Always report the park; the timeout
            // wheel delivers the timed-out wake.
            this.requestYieldToHost(this.computeYieldMs(result === undefined ? timeoutMs : 50), "sleepCV");
            return WAIT_BLOCKED_NO_SWITCH;
        }

        this.requestSwitch();
        return WAIT_BLOCKED_NO_SWITCH;
    }

    private lockWaitEvent(kind: ConditionLock, lockPtr: number): number {
        return kind === WaitReason.CRITICAL_SECTION
            ? this.ensureCsLockSemaphore(lockPtr) : ensureSrwWaitEvent(lockPtr, this);
    }

    /** Take the lock back for a finished CV wait; false while another thread holds it, whose release then wakes a waiter. */
    private retakeLock(kind: ConditionLock, lockPtr: number, exclusive: boolean, threadId: number): boolean {
        if (!lockPtr) return true;
        if (kind === WaitReason.SRW_LOCK) return acquireSrwLockOrQueue(lockPtr, exclusive);
        const locked = lockGuestStubs();
        try {
            return this.retakeCriticalSection(lockPtr, threadId);
        } finally {
            unlockGuestStubs(locked);
        }
    }

    private retakeCriticalSection(lockPtr: number, threadId: number): boolean {
        const owner = Mem.readUint32((lockPtr + 12) >>> 0) ?? 0;
        if (owner !== 0 && this.isThreadAlive(owner)) {
            // A release that found only suspended waiters keeps the old owner in the section and
            // leaves the event signalled: that section is free to whoever consumes the signal.
            const handover = this.syncObjects.tryWait(
                [this.ensureCsLockSemaphore(lockPtr)], false, threadId, (tid) => this.threads.get(tid) ?? null);
            if (!handover.ready && owner !== threadId) return false;
        }
        this.takeCriticalSection(lockPtr, threadId);
        return true;
    }

    /**
     * Wake condition-variable waiters blocked on `cvEvent`. `all=false` wakes one
     * (WakeConditionVariable); `all=true` wakes every current waiter
     * (WakeAllConditionVariable) — a real broadcast the single auto-reset setEvent path
     * cannot do. Each woken thread re-acquires its associated SRW lock / CS via wakeThread's
     * reason-specific branch. The CV carries no persistent state, so the event is left
     * unsignaled (a wake with no waiter is correctly lost, per the CV contract).
     */
    wakeConditionVariable(cvEvent: number, all: boolean): number {
        const waiterIds = this.waitEngine.getHandleWaiters(cvEvent);
        let woken = 0;
        for (const tid of waiterIds) {
            const t = this.threads.get(tid);
            if (!t || t.state !== ThreadState.WAITING || !t.waitInfo) continue;
            if (!t.waitInfo.handles.includes(cvEvent)) continue;
            this.wakeThread(t, WAIT_OBJECT_0);
            woken++;
            if (!all) break;
        }
        this.syncObjects.resetEvent(cvEvent);
        return woken;
    }

    /** Ensure the shared timer-pump thread exists (created in a thunk context). */
    ensureTimerPumpThread(): void {
        const winmm = this.process?.getModule('winmm') as WinMM | undefined;
        winmm?.ensureCallbackPumpThread();
    }

    /**
     * Route a guest timer/thread-pool callback (WAITORTIMERCALLBACK / PTP_TIMER_CALLBACK)
     * onto the shared timer-pump thread so it runs as real guest code, decoupled from the
     * wheel-fire JS context. Reuses the WinMM timer thread + queue + dispatch machinery.
     */
    postTimerCallback(callbackAddr: number, args: number[], onReturn?: () => void): boolean {
        if (!callbackAddr) return false;
        const winmm = this.process?.getModule('winmm') as WinMM | undefined;
        return winmm?.postGuestCallback(callbackAddr, args, onReturn) ?? false;
    }

    /** Drop posted timer callbacks that have not started yet; returns how many were removed. */
    cancelTimerCallbacks(match: (cb: PostedTimerCallback) => boolean): number {
        const winmm = this.process?.getModule('winmm') as WinMM | undefined;
        return winmm?.cancelPostedGuestCallbacks(match).length ?? 0;
    }

    /** True while a posted timer callback is still queued or running on a live pump thread. */
    isTimerCallbackPending(match: (cb: PostedTimerCallback) => boolean): boolean {
        const winmm = this.process?.getModule('winmm') as WinMM | undefined;
        return winmm?.hasPostedGuestCallback(match) ?? false;
    }

    /** @deprecated Use setEvent on the CS LockSemaphore handle instead */
    wakeAddress(_address: number): boolean {
        // No-op — CS wake is now handled via LockSemaphore events.
        // Kept as stub for any leftover callers during transition.
        return false;
    }

    registerCriticalSectionOwner(address: number, ownerThreadId: number): void {
        this.criticalSectionOwners.set(address >>> 0, ownerThreadId >>> 0);
    }

    /** `threadId` owns the section from here on, entered once. */
    private takeCriticalSection(address: number, threadId: number): void {
        Mem.writeUint32((address + 4) >>> 0, 0);                // LockCount = 0 (locked)
        Mem.writeUint32((address + 8) >>> 0, 1);                // RecursionCount = 1
        Mem.writeUint32((address + 12) >>> 0, threadId >>> 0);  // OwningThread
        this.registerCriticalSectionOwner(address, threadId);
    }

    /** Lazily create or get the auto-reset event stored at CS+16 (LockSemaphore). It is there
     *  only while a thread may be waiting: see releaseCriticalSection (kernel32/sync.ts). */
    ensureCsLockSemaphore(address: number): number {
        const field = (address + 16) >>> 0;
        const valid = (handle: number): boolean =>
            handle !== 0 && handle !== 0xffffffff && this.resourceProvider.isValidHandle(handle);
        // Uninitialized CS memory (e.g. 0xAAAAAAAA) is not a kernel handle.
        let handle = Mem.readUint32(field) ?? 0;
        if (!valid(handle)) {
            const kept = this.getCsLockSemaphore(address);
            handle = valid(kept) ? kept : this.createEvent(false, false);
            Mem.writeUint32(field, handle >>> 0);
        }
        // Registered so the thread-termination sweep finds WASM-acquired ownership of this CS.
        this.registerCsLockSemaphore(address, handle);
        return handle;
    }

    /** Track every CS that ever grew a LockSemaphore (i.e. ever had contention).
     *  Needed because the WASM EnterCriticalSection fast path acquires ownership by
     *  writing guest memory only — criticalSectionOwners doesn't see it. On thread
     *  termination we sweep these by reading the owner field from guest memory. */
    registerCsLockSemaphore(address: number, semHandle: number): void {
        this.csLockSemaphores.set(address >>> 0, semHandle >>> 0);
    }

    unregisterCsLockSemaphore(address: number): void {
        this.csLockSemaphores.delete(address >>> 0);
    }

    /** The event a section got at its first contention, on the section or kept for the next one; 0 if none. */
    getCsLockSemaphore(address: number): number {
        return this.csLockSemaphores.get(address >>> 0) ?? 0;
    }

    /** True if the thread exists and is not TERMINATED. Thread ids are never reused. */
    isThreadAlive(threadId: number): boolean {
        const t = this.threads.get(threadId);
        return t !== undefined && t.state !== ThreadState.TERMINATED;
    }

    getCriticalSectionOwner(address: number): number | null {
        const owner = this.criticalSectionOwners.get(address >>> 0);
        return owner === undefined ? null : (owner >>> 0);
    }

    clearCriticalSectionOwner(address: number, expectedOwnerThreadId?: number): boolean {
        const addr = address >>> 0;
        const existing = this.criticalSectionOwners.get(addr);
        if (existing === undefined) return expectedOwnerThreadId === undefined;
        if (expectedOwnerThreadId !== undefined && existing !== (expectedOwnerThreadId >>> 0)) return false;
        this.criticalSectionOwners.delete(addr);
        return true;
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Sync Object Delegation
    // ═══════════════════════════════════════════════════════════════════════

    createEvent(manualReset: boolean, initialState: boolean): number {
        return this.syncObjects.createEvent(manualReset, initialState);
    }

    setEvent(handle: number): boolean {
        this.takeSignals();
        const ok = this.syncObjects.setEvent(handle);
        const waiters = ok ? this.syncObjects.getEventAliases(handle).flatMap(alias => this.waitEngine.getHandleWaiters(alias)) : [];
        recordSyncEvent("setBy", handle, this.currentThreadId ?? 0, `ok=${ok} waiters=${waiters.length}`);
        if (ok && waiters.length > 0) {
            this.wakeWaitingThreadsForHandle(handle);
        }
        return ok;
    }

    resetEvent(handle: number): boolean {
        this.takeSignals();
        return this.syncObjects.resetEvent(handle);
    }

    /** An object outside the kernel-object table (registerExternalWaitable) became signalled. */
    signalExternalWaitable(handle: number): void {
        if (this.waitEngine.getHandleWaiters(handle >>> 0).length > 0) this.wakeWaitingThreadsForHandle(handle >>> 0);
    }

    /** PulseEvent: signal, wake waiters while signaled, then reset — single JS orchestration. */
    pulseEvent(handle: number): boolean {
        this.takeSignals();
        const ok = this.syncObjects.setEvent(handle);
        if (!ok) return false;
        if (this.syncObjects.getEventAliases(handle).some(alias => this.waitEngine.getHandleWaiters(alias).length > 0)) {
            this.wakeWaitingThreadsForHandle(handle);
        }
        // It was waiting at the pulse, so what is left of that is for it.
        if (this.second?.waitsFor(handle)) return true;
        return this.syncObjects.resetEvent(handle);
    }

    isWaitable(handle: number): boolean {
        return this.syncObjects.validateHandles([handle >>> 0]);
    }

    /**
     * Satisfy a wait on `handle` for `threadId` without parking anyone — a thread-pool wait
     * object's check. Consumes the signal exactly as a real wait would (auto-reset, semaphore
     * count, mutex ownership); null when the handle is not a waitable object.
     */
    tryConsumeWait(handle: number, threadId: number): boolean | null {
        if (!this.syncObjects.validateHandles([handle >>> 0])) return null;
        return this.syncObjects.tryWait([handle >>> 0], false, threadId, (tid) => this.threads.get(tid) ?? null).ready;
    }

    /** Check if any threads are currently waiting on the given handle. */
    hasWaitersForHandle(handle: number): boolean {
        const aliases = this.syncObjects.getEventAliases(handle);
        return (aliases.length ? aliases : [handle]).some(alias => this.waitEngine.getHandleWaiters(alias).length > 0);
    }

    /** Whether the thread that the event of an SRW lock wakes next wants the lock shared. */
    nextSrwWaiterShares(handle: number): boolean {
        const next = this.waitEngine.getHandleWaiters(handle).map(id => this.threads.get(id))
            .find(thread => thread?.state === ThreadState.WAITING && thread.suspendCount === 0);
        return next?.waitInfo?.srwWantExclusive === false;
    }

    createSemaphore(initialCount: number, maxCount: number): number {
        return this.syncObjects.createSemaphore(initialCount, maxCount);
    }

    releaseSemaphore(handle: number, releaseCount: number): { ok: boolean; previousCount: number } {
        const result = this.syncObjects.releaseSemaphore(handle, releaseCount);
        if (result.ok) this.wakeWaitingThreadsForHandle(handle);
        return result;
    }

    createMutex(initialOwner: boolean): number {
        const thread = this.getCurrentThread();
        return this.syncObjects.createMutex(initialOwner, thread?.id ?? 0);
    }

    releaseMutex(handle: number): boolean {
        const thread = this.getCurrentThread();
        if (!thread) return false;
        const ok = this.syncObjects.releaseMutex(handle, thread.id);
        if (ok) this.wakeWaitingThreadsForHandle(handle);
        return ok;
    }

    /**
     * The first half of SignalObjectAndWait: sets an event, releases a mutex, or releases a semaphore by
     * one. Returns the Win32 error. Without an object to wait for, nothing is signalled.
     */
    signalBeforeWait(handle: number, waitHandle: number): number {
        const thread = this.getCurrentThread();
        if (!thread || !this.syncObjects.validateHandles(this.resolveHandles([waitHandle], thread))) return ERROR_INVALID_HANDLE;
        switch (this.syncObjects.kindOf(handle)) {
            case 'event': return this.setEvent(handle) ? ERROR_SUCCESS : ERROR_INVALID_HANDLE;
            case 'mutex': return this.releaseMutex(handle) ? ERROR_SUCCESS : ERROR_NOT_OWNER;
            case 'semaphore': return this.releaseSemaphore(handle, 1).ok ? ERROR_SUCCESS : ERROR_TOO_MANY_POSTS;
            default: return ERROR_INVALID_HANDLE;
        }
    }

    /** Why a release of this mutex or semaphore failed. */
    releaseError(handle: number, kind: 'mutex' | 'semaphore'): number {
        if (this.syncObjects.kindOf(handle) !== kind) return ERROR_INVALID_HANDLE;
        return kind === 'mutex' ? ERROR_NOT_OWNER : ERROR_TOO_MANY_POSTS;
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Thread Management
    // ═══════════════════════════════════════════════════════════════════════

    resumeThread(handle: number): number {
        const thread = this.threadFromHandle(handle);
        if (!thread) return 0xFFFFFFFF;

        const prev = thread.suspendCount;
        if (thread.suspendCount > 0) thread.suspendCount--;
        if (prev !== thread.suspendCount) this.publishSuspendCount(thread);
        if (thread.suspendCount > 0) return prev;

        if (thread.state === ThreadState.SUSPENDED) {
            // SUSPENDED means "nothing left to wait for" — either it never waited, or its
            // wait was satisfied while suspended and wakeThread parked the result in EAX.
            this.setThreadState(thread, ThreadState.READY);
            this.enqueueReady(thread.id);
            // The same event wakeThread reports, and it asks for a switch for the same reason:
            // the resumed thread is what the resumer just made runnable, and on real hardware it
            // would already be running on another core. Only the transition asks — a resume of
            // an ALREADY runnable thread is a no-op, and engines that call one per main-loop
            // iteration (Discworld Noir, ~11k/frame) would otherwise switch on every one.
            if (this.currentThreadId !== null && this.currentThreadId !== thread.id) {
                this.requestPreempt(thread);
            }
        } else if (thread.state === ThreadState.WAITING && prev > 0) {
            // `prev > 0`: only a call that actually RELEASED the last suspend re-evaluates.
            // A stray Resume on a thread that was never suspended must stay free (engines that
            // spin Suspend/Resume issue millions of them).
            this.reevaluateWaitAfterResume(thread);
        }

        return prev;
    }

    /**
     * Last resume of a thread whose wait is still outstanding. While suspended it was skipped
     * by wakeWaitingThreadsForHandle, so a signal may have arrived and been taken by nobody;
     * re-evaluate now — NT re-enters the wait when the suspend APC returns, which re-reads the
     * object state. A wait with no object predicate (SLEEP/MESSAGE/ASYNC_THUNK) is left alone:
     * its own waker (timer wheel / message post / async-restore FIFO) still owns it, and those
     * wakes are delivered while suspended rather than skipped.
     */
    private reevaluateWaitAfterResume(thread: Thread): void {
        const info = thread.waitInfo;
        if (!info || info.handles.length === 0) return;
        if (info.reason === WaitReason.SLEEP || info.reason === WaitReason.MESSAGE) return;

        this.suspendWaitStats.reevalOnResume++;
        const decision = this.syncObjects.tryWait(
            info.handles, info.waitAll, thread.id, (tid) => this.threads.get(tid) ?? null);
        if (!decision.ready) return;
        this.suspendWaitStats.reevalSatisfied++;
        this.wakeThread(thread, decision.result);
    }

    /**
     * Mirror one thread's suspend count into the hypercall page.
     *
     * The WASM ResumeThread handler answers the no-op case (target not suspended) from this
     * table, so it must be republished on EVERY count change — a stale 0 would let a real
     * resume be answered as a no-op and the thread would never wake. Everything the handler
     * cannot answer falls through to this class, which stays the only owner of the state
     * machine.
     */
    private publishSuspendCount(thread: Thread): void {
        if (!this.creationHandleNamesThread(thread)) return;
        hypercallDataManager.setThreadSuspendCount(thread.handle >>> 0, thread.suspendCount);
    }

    /** The suspend table is keyed by the creation handle's VALUE, which stays meaningful only
     *  while that handle is open and still names this thread; once closed the value can be
     *  handed to any new object, and the table must not answer for it. */
    private creationHandleNamesThread(thread: Thread): boolean {
        const kobj = this.resourceProvider.getKernelObject(thread.handle >>> 0) as KernelThreadObject | null;
        return kobj?.kind === 'thread' && kobj.threadId === thread.id;
    }

    /** Win32 SuspendThread: previous suspend count, or 0xFFFFFFFF on failure (last error set
     *  here, since the caller cannot tell an invalid handle from a refused signal). */
    suspendThread(handle: number): number {
        const thread = this.threadFromHandle(handle);
        if (!thread || thread.state === ThreadState.TERMINATED) {
            this.setLastError(ERROR_INVALID_HANDLE);
            return 0xFFFFFFFF;
        }

        const prev = thread.suspendCount;
        if (prev >= MAXIMUM_SUSPEND_COUNT) {
            this.suspendWaitStats.suspendRefused++;
            this.setLastError(ERROR_SIGNAL_REFUSED);
            return 0xFFFFFFFF;
        }
        thread.suspendCount++;
        this.publishSuspendCount(thread);

        if (thread.state === ThreadState.READY || thread.state === ThreadState.RUNNING) {
            if (thread === this.away) this.recallAwayThread();
            this.setThreadState(thread, ThreadState.SUSPENDED);
            this.removeFromRunQueue(thread.id);
            // Suspending YOURSELF yields the CPU at that instruction — NT parks the thread on
            // its suspend semaphore inside the call and never returns until someone resumes it.
            // Marking the state without asking for a switch leaves the thread running to the
            // next quantum, and an engine that self-suspends as a handshake (Tin3/Discworld
            // Noir: the worker yields to the driver thread this way) spends that whole quantum
            // calling SuspendThread again — ~450k calls/s, the count ratchets to
            // MAXIMUM_SUSPEND_COUNT, and from then on EVERY call is refused while the loop
            // still spins. Measured: half the worker's time in a refused suspend, 3–15 FPS.
            if (thread.id === this.currentThreadId) this.switchRequested = true;
        } else if (thread.state === ThreadState.WAITING &&
                   thread.waitInfo?.reason === WaitReason.ASYNC_THUNK) {
            this.suspendWaitStats.suspendOnAsyncPark++;
            // An async park is not a guest wait — it is resumed by the dispatcher's
            // pendingAsyncRestores FIFO, which retries until the thread is runnable and so
            // cannot lose a completion. Keep the historical flip; the FIFO's own guards
            // (isThreadAsyncParked, canApplyCurrentThreadRestore) are written against it.
            this.setThreadState(thread, ThreadState.SUSPENDED);
        } else if (thread.state === ThreadState.WAITING) {
            this.suspendWaitStats.suspendOnWaiting++;
        }
        // A real wait stays WAITING, with its waitInfo, its timeout timer and its WaitEngine
        // registration intact: suspension is a SEPARATE condition from the wait (NT carries it
        // on the suspend APC, and the object still satisfies the wait underneath). suspendCount
        // alone keeps the thread off the CPU — wakeThread parks a satisfied wait in SUSPENDED,
        // and resumeThread re-evaluates one that is still outstanding.

        return prev;
    }

    /**
     * Fast-path SuspendThread for the kernel32 FastPath dispatch tier. Some engines use
     * SuspendThread/ResumeThread of a worker thread as a spin-sync primitive (Tin3/Discworld
     * Noir: ~1.4M calls/s) — the cost is entirely in the generic slow-dispatch swarm, not in
     * this cheap state flip. Returns the previous suspend count, or NULL to signal "defer to
     * the slow path" for the cases the inline fast path must NOT handle: a self-suspend (the
     * current thread must context-switch away), a non-scheduler handle (manager-owned → slow
     * path tries the virtual process manager), or a terminated/unknown thread (slow path sets
     * last error). See registerFastPathProcessFunctions.
     */
    suspendThreadFast(handle: number): number | null {
        const thread = this.threadFromHandle(handle);
        if (!thread || thread.state === ThreadState.TERMINATED) return null;
        // A refusal at MAXIMUM_SUSPEND_COUNT is answered HERE, not deferred: suspendThread
        // sets the last error itself and setLastError syncs the hypercall page GetLastError
        // is served from, so nothing about the failure needs the slow path. Deferring it put
        // an engine that spins Suspend/Resume — which is exactly the engine that saturates the
        // count — permanently into the slow-dispatch swarm this fast path exists to avoid,
        // at ~1.4M calls/s (Discworld Noir, with a NORMAL log line each).
        // Self-suspend (the Tin3 handshake: thread suspends ITSELF to yield to the driver
        // thread) is handled here too: suspendThread() flips the current thread RUNNING→
        // SUSPENDED, and the FastPath's NON-deferred thunk boundary then runs performSwitch,
        // which detects the self-suspend (scheduler.ts self-suspend branch) and saves/switches
        // away exactly as the slow path would. EAX (prev count) is set by the dispatcher before
        // the boundary, so it's captured in the saved context. The SuspendThread FastPath MUST
        // be registered non-trivial so the boundary is not deferred (else a SUSPENDED thread
        // keeps running). Non-scheduler / terminated handles still fall through (null).
        return this.suspendThread(handle);
    }

    /** Fast-path ResumeThread companion to suspendThreadFast. NULL → defer to slow path
     *  (non-scheduler handle / terminated). Resuming another thread needs no context switch. */
    resumeThreadFast(handle: number): number | null {
        const thread = this.threadFromHandle(handle);
        if (!thread || thread.state === ThreadState.TERMINATED) return null;
        return this.resumeThread(handle);
    }

    setThreadPriority(handle: number, priority: number): boolean {
        const thread = this.threadFromHandle(handle);
        if (!thread) return false;
        thread.priority = priority;
        thread.dynPriority = undefined;
        this.forgetPriorityMirror(thread);
        return true;
    }

    /** The NtQueryInformationThread stub answers priorities from a per-TEB mirror that the JS
     *  handler publishes; any change to its inputs returns the thread to the JS handler. */
    forgetPriorityMirror(thread: Thread): void {
        if (thread.tebAddress) Mem.writeUint32(thread.tebAddress + TEB_OFFSETS.priorityEffective, 0);
    }

    /** The stub writes into the stack span its proof was established for without probing;
     *  any protection, release or decommit touching that span withdraws the proof until the
     *  JS handler re-establishes it for the whole stack. */
    forgetPriorityMirrorsOverlapping(base: number, size: number): void {
        const end = base + size;
        for (const t of this.threads.values()) {
            if (!t.tebAddress) continue;
            const stackBase = (Mem.readUint32(t.tebAddress + TEB_OFFSETS.provenStackBase) ?? 0) >>> 0;
            const stackLimit = (Mem.readUint32(t.tebAddress + TEB_OFFSETS.provenStackLimit) ?? 0) >>> 0;
            if (base < stackBase && stackLimit < end) this.forgetPriorityMirror(t);
        }
    }

    /** SetPriorityClass changes every thread's effective priority. */
    forgetAllPriorityMirrors(): void {
        for (const t of this.threads.values()) this.forgetPriorityMirror(t);
    }

    getThreadPriority(handle: number): number | null {
        const thread = this.threadFromHandle(handle);
        if (!thread) return null;
        return thread.priority;
    }

    getThreadContext(handle: number): CpuContext | null {
        const thread = this.threadFromHandle(handle);
        if (!thread) return null;
        if (thread === this.away) this.recallAwayThread();

        // If this is the currently running thread, read live CPU registers
        if (thread.state === ThreadState.RUNNING) {
            const cpu = this.getCpu();
            if (!cpu) return null;
            return saveCpuContext(cpu);
        }

        // Non-running threads have saved context
        return thread.context;
    }

    setThreadContext(handle: number, ctx: Partial<CpuContext>, flags: number): boolean {
        const thread = this.threadFromHandle(handle);
        if (!thread) return false;
        if (thread === this.away) this.recallAwayThread();

        // Can only set context on suspended/waiting threads (not running)
        if (thread.state === ThreadState.RUNNING) return false;
        if (!thread.context) return false;

        const CONTEXT_INTEGER = 0x00010002;
        const CONTEXT_CONTROL = 0x00010001;

        if (flags & CONTEXT_INTEGER) {
            if (ctx.eax !== undefined) thread.context.eax = ctx.eax;
            if (ctx.ecx !== undefined) thread.context.ecx = ctx.ecx;
            if (ctx.edx !== undefined) thread.context.edx = ctx.edx;
            if (ctx.ebx !== undefined) thread.context.ebx = ctx.ebx;
            if (ctx.esi !== undefined) thread.context.esi = ctx.esi;
            if (ctx.edi !== undefined) thread.context.edi = ctx.edi;
        }
        if (flags & CONTEXT_CONTROL) {
            if (ctx.ebp !== undefined) thread.context.ebp = ctx.ebp;
            if (ctx.esp !== undefined) thread.context.esp = ctx.esp;
            if (ctx.eip !== undefined) thread.context.eip = ctx.eip;
            if (ctx.eflags !== undefined) thread.context.eflags = ctx.eflags;
        }

        return true;
    }

    getThreadInfoByHandle(handle: number): { state: ThreadState; exitCode: number | null } | null {
        const resolved = this.resolveHandle(handle);
        const thread = this.threadFromHandle(handle);
        if (thread) return { state: thread.state, exitCode: thread.exitCode };

        // Thread already reaped from scheduler — check kernel object for exit metadata
        const kobj = this.resourceProvider.getKernelObject(resolved) as KernelThreadObject | null;
        if (kobj && kobj.kind === 'thread' && kobj.terminated) {
            return { state: ThreadState.TERMINATED, exitCode: kobj.exitCode ?? 0 };
        }
        return null;
    }

    /** Native query snapshot; aliases resolve by kernel-object identity, closed handles fail. */
    getThreadBasicInformation(handle: number): { id: number; tebAddress: number; exitStatus: number; relativePriority: number; currentPriority?: number; affinity?: number } | null {
        const h = handle >>> 0;
        if (h === 0xfffffffe) {
            const thread = this.getCurrentThread();
            return thread ? { id: thread.id, tebAddress: thread.tebAddress,
                exitStatus: thread.exitCode ?? 259, relativePriority: thread.priority,
                currentPriority: this.effectivePriority(thread), affinity: this.affinityOf(thread) } : null;
        }
        const object = this.resourceProvider.getKernelObject(h) as KernelThreadObject | null;
        if (!object || object.kind !== 'thread') return null;
        const thread = this.threads.get(object.threadId);
        if (thread) return { id: thread.id, tebAddress: thread.tebAddress,
            exitStatus: thread.exitCode ?? 259, relativePriority: thread.priority,
            currentPriority: this.effectivePriority(thread), affinity: this.affinityOf(thread) };
        if (object.terminated && object.basicInformation && object.exitCode !== undefined) {
            return { id: object.threadId, ...object.basicInformation, exitStatus: object.exitCode };
        }
        return null;
    }

    getAllThreadInfo(): Array<{ id: number; priority: number }> {
        const result: Array<{ id: number; priority: number }> = [];
        for (const t of this.threads.values()) {
            if (t.state !== ThreadState.TERMINATED) result.push({ id: t.id, priority: t.priority });
        }
        return result;
    }

    getThreadSummary(): { total: number; running: number; ready: number; waiting: number; suspended: number; terminated: number; created: number } {
        let running = 0, ready = 0, waiting = 0, suspended = 0, terminated = 0, created = 0;
        for (const t of this.threads.values()) {
            switch (t.state) {
                case ThreadState.CREATED: created++; break;
                case ThreadState.RUNNING: running++; break;
                case ThreadState.READY: ready++; break;
                case ThreadState.WAITING: waiting++; break;
                case ThreadState.SUSPENDED: suspended++; break;
                case ThreadState.TERMINATED: terminated++; break;
            }
        }
        return { total: this.threads.size, running, ready, waiting, suspended, terminated, created };
    }

    getThreadCount(): number {
        let count = 0;
        for (const t of this.threads.values()) {
            if (t.state !== ThreadState.TERMINATED) count++;
        }
        return count;
    }

    getCurrentThreadId(): number {
        const t = this.getCurrentThread();
        return t ? t.id : 1;
    }

    getCurrentThreadHandle(): number { return 0xFFFFFFFE; }

    /** Id of the live thread a handle (or the GetCurrentThread pseudo-handle) names; null if none. */
    getThreadIdByHandle(handle: number): number | null {
        const t = this.threadFromHandle(handle >>> 0);
        return t ? t.id : null;
    }

    getThreadStateById(threadId: number): { state: ThreadState; stateName: string } | null {
        const t = this.threads.get(threadId);
        if (!t) return null;
        return { state: t.state, stateName: THREAD_STATE_NAMES[t.state] };
    }

    // ═══════════════════════════════════════════════════════════════════════
    // TLS
    // ═══════════════════════════════════════════════════════════════════════

    /** NT hands out the LOWEST free index (RtlFindClearBitsAndSet over the TLS bitmap): 0..63,
     *  the WASM-served range, and the expansion range only while all 64 are live. Resuming
     *  after the last index instead walked an allocator that only churns (TlsAlloc/TlsFree
     *  pairs) out of that range with one live slot. Every index below TLS_INDEX_LIMIT is held
     *  in native inline/expansion storage (teb-manager.ts). nextTlsIndex is no longer consulted;
     *  it stays in the savestate shape. */
    tlsAlloc(): number {
        for (let index = 0; index < TLS_INDEX_LIMIT; index++) {
            if (this.tlsSlots.has(index)) continue;
            this.tlsSlots.add(index);
            this.nextTlsIndex = index + 1;
            hypercallDataManager.setTlsSlotAllocated(index, true);
            return index;
        }
        return 0xFFFFFFFF;   // TLS_OUT_OF_INDEXES
    }

    tlsFree(index: number): boolean {
        if (!this.tlsSlots.has(index)) return false;
        this.tlsSlots.delete(index);
        hypercallDataManager.setTlsSlotAllocated(index, false);
        for (const t of this.threads.values()) t.tlsValues.delete(index);
        this.tebManager.clearTlsSlotAllThreads(index);
        return true;
    }

    tlsGetValue(index: number): number {
        const t = this.getCurrentThread();
        if (!t) return 0;
        return this.tebManager.readTlsSlot(t.id, index) ?? t.tlsValues.get(index) ?? 0;
    }

    /** Native dynamic TLS is shared with guest stubs and WASM fast paths;
     *  the fallback map only serves a thread without a TEB. */
    private storeTlsValue(threadId: number, thread: Thread, index: number, value: number): boolean {
        if (this.tebManager.getTebAddress(threadId) !== undefined) {
            if (!this.tebManager.syncTlsSlot(threadId, index, value)) return false;
            thread.tlsValues.delete(index);
        } else thread.tlsValues.set(index, value);
        return true;
    }

    tlsIsAllocated(index: number): boolean {
        return this.tlsSlots.has(index);
    }

    /** As NT: any index below TLS_INDEX_LIMIT is stored, allocated or not; only an index past
     *  the expansion range fails (ERROR_INVALID_PARAMETER, set by the caller). */
    tlsSetValue(index: number, value: number): boolean {
        const t = this.getCurrentThread();
        if (!t || (index >>> 0) >= TLS_INDEX_LIMIT) return false;
        return this.storeTlsValue(t.id, t, index >>> 0, value >>> 0);
    }

    // ═══ FLS — values live in the thread's RTL_FLS_DATA (TEB+0xFB4), the block the guest
    // stubs read; the hypercall page's FLS table is a cache of it for the WASM FlsGetValue.

    /** undefined = ERROR_INVALID_PARAMETER: index 0 / past FLS_MAXIMUM_AVAILABLE, or no block
     *  yet (NT allocates it on the thread's first FlsSetValue). */
    flsGetValue(index: number): number | undefined {
        const t = this.getCurrentThread();
        return t ? this.tebManager.readFlsSlot(t.id, index >>> 0) : undefined;
    }

    flsSetValue(index: number, value: number): boolean {
        const t = this.getCurrentThread();
        const memory = this.process?.memory;
        if (!t || !memory) return false;
        return this.tebManager.writeFlsSlot(t.id, index >>> 0, value >>> 0, memory);
    }

    /** RtlFlsAlloc gives the CALLING thread its block, so its FlsGetValue succeeds at once. */
    flsEnsureData(): boolean {
        const t = this.getCurrentThread();
        const memory = this.process?.memory;
        return !!t && !!memory && this.tebManager.ensureFlsData(t.id, memory) !== 0;
    }

    flsClearSlotAllThreads(index: number): void {
        this.tebManager.clearFlsSlotAllThreads(index >>> 0);
    }

    /** The loader's `_tls_index` for a module with a TLS directory: the lowest index of the
     *  implicit range no registered module holds (see IMPLICIT_TLS_FIRST in teb-manager). */
    implicitTlsAlloc(): number {
        const used = new Set(System.getInstance().implicitTlsEntries.map(e => e.tlsIndex));
        for (let index = IMPLICIT_TLS_FIRST; index < IMPLICIT_TLS_LIMIT; index++) {
            if (!used.has(index)) return index;
        }
        return 0xFFFFFFFF;
    }

    /** Give ONE thread its private copy of ONE module's TLS template. */
    private materializeTlsEntry(
        threadId: number,
        thread: Thread,
        entry: ImplicitTlsEntry,
        memory: Uint8Array,
        memManager: { alloc(size: number): number },
    ): void {
        const totalSize = entry.templateSize + entry.zeroFillSize;
        const tlsDataAddr = memManager.alloc(Math.max(totalSize, 16));

        // Copy template data
        if (entry.templateSize > 0 && entry.templateStart > 0) {
            memory.copyWithin(tlsDataAddr, entry.templateStart, entry.templateStart + entry.templateSize);
        }
        // Zero fill
        if (entry.zeroFillSize > 0) {
            memory.fill(0, tlsDataAddr + entry.templateSize, tlsDataAddr + totalSize);
        }

        if (!this.tebManager.syncImplicitTlsSlot(threadId, entry.tlsIndex, tlsDataAddr >>> 0)) {
            thread.tlsValues.set(entry.tlsIndex, tlsDataAddr >>> 0);
        }

        Logger.log(LogCategory.THREAD,
            `  TLS slot ${entry.tlsIndex} (${entry.moduleName}): data=0x${tlsDataAddr.toString(16)} ` +
            `(${totalSize} bytes, template@0x${entry.templateStart.toString(16)}) for T${threadId}`);
    }

    /**
     * A module with static TLS just loaded — give every ALREADY-RUNNING thread its copy.
     *
     * Registering the entry only serves threads created later, and a DLL loaded through
     * LoadLibrary (every mod/plugin DLL) arrives when the threads that will run its code
     * already exist. Windows' loader allocates the block for all of them at load time; skip
     * it and `ThreadLocalStoragePointer[index]` stays NULL, so the module's first
     * `__declspec(thread)` access — which MSVC also emits for C++ magic statics, i.e. almost
     * immediately — dereferences a small offset off zero.
     */
    initImplicitTlsEntryForExistingThreads(entry: ImplicitTlsEntry): void {
        const memManager = System.getInstance().process?.memory;
        const memory = System.getInstance().process?.getCurrentMemory?.();
        if (!memManager || !memory) return;
        for (const [threadId, thread] of this.threads) {
            // A materialized block is never at 0, so a nonzero array slot means "already has it".
            const held = this.tebManager.readImplicitTlsSlot(threadId, entry.tlsIndex);
            if (held !== undefined ? held !== 0 : thread.tlsValues.has(entry.tlsIndex)) continue;
            this.materializeTlsEntry(threadId, thread, entry, memory, memManager);
        }
    }

    private initImplicitTlsForThread(threadId: number, thread: Thread, memory: Uint8Array): void {
        const system = System.getInstance();
        const entries = system.implicitTlsEntries;
        if (entries.length === 0) {
            Logger.warn(LogCategory.THREAD, `Thread ${threadId}: initImplicitTls — no entries`);
            return;
        }

        const memManager = system.process?.memory;
        if (!memManager) {
            Logger.warn(LogCategory.THREAD, `Thread ${threadId}: initImplicitTls — no memManager`);
            return;
        }

        const tebAddr = this.tebManager.getTebAddress(threadId);
        const tlsArrayAddr = this.tebManager.getTlsArrayAddress(threadId);
        Logger.log(LogCategory.THREAD,
            `Thread ${threadId}: initImplicitTls — ${entries.length} entries, ` +
            `TEB=0x${(tebAddr ?? 0).toString(16)}, TLS array=0x${(tlsArrayAddr ?? 0).toString(16)}`);

        for (const entry of entries) {
            this.materializeTlsEntry(threadId, thread, entry, memory, memManager);
        }

        // Verify: read back FS:[0x2C] equivalent (TEB+0x2C) and TLS slot values
        if (tebAddr && tebAddr > 0) {
            try {
                const view = new DataView(memory.buffer, memory.byteOffset, memory.byteLength);
                const storedTlsPtr = view.getUint32(tebAddr + 0x2C, true);
                Logger.log(LogCategory.THREAD,
                    `  Verify: TEB+0x2C (FS:[0x2C]) = 0x${storedTlsPtr.toString(16)} ` +
                    `(expected 0x${(tlsArrayAddr ?? 0).toString(16)})`);
                if (storedTlsPtr && storedTlsPtr > 0) {
                    for (const entry of entries) {
                        const slotVal = view.getUint32(storedTlsPtr + entry.tlsIndex * 4, true);
                        Logger.log(LogCategory.THREAD,
                            `  Verify: TLS[${entry.tlsIndex}] @ 0x${(storedTlsPtr + entry.tlsIndex * 4).toString(16)} = 0x${slotVal.toString(16)}`);
                    }
                }
            } catch (e) {
                Logger.warn(LogCategory.THREAD, `  Verify failed: ${e}`);
            }
        }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Error / Pin / APC
    // ═══════════════════════════════════════════════════════════════════════

    setLastError(code: number): void {
        const t = this.getCurrentThread();
        if (t) {
            t.lastError = code >>> 0;
            if (t.tebAddress > 0) this.tebManager.syncLastError(t.id, code >>> 0);
        }
        if (this.process) this.process.lastError = code >>> 0;
        else this.detachedLastError = code >>> 0;
        // Keep the WASM hypercall page in sync: GetLastError is served from that
        // page (hpBase+OFF_HC_LAST_ERROR), which is otherwise only refreshed on a
        // context switch. A JS thunk that fails and then the guest immediately
        // calls GetLastError (no switch) would otherwise read a stale code.
        if (hypercallDataManager.isInitialized()) {
            hypercallDataManager.writeLastError(code >>> 0);
        }
    }

    /** Publish a host completion's error to its issuing thread, without rebinding the CPU. */
    setLastErrorForThread(threadId: number, code: number): void {
        const thread = this.threads.get(threadId >>> 0);
        if (thread && thread.state !== ThreadState.TERMINATED) this.setThreadLastError(thread, code);
    }

    /** The last-error setter for an API that completes after an await: it targets the thread
     *  that made the call (this thread object, not a possibly reused id), and does nothing
     *  once that thread or the process is gone. */
    captureLastError(): (code: number) => void {
        const caller = this.getCurrentThread();
        const process = this.process;
        return (code: number): void => {
            if (this.process !== process) return;
            if (!caller) {
                if (!this.getCurrentThread()) this.setLastError(code);
                return;
            }
            if (this.threads.get(caller.id) !== caller || caller.state === ThreadState.TERMINATED) return;
            this.setThreadLastError(caller, code);
        };
    }

    /** Last error of a thread that may not be current: a wait completed at its wake. */
    private setThreadLastError(t: Thread, code: number): void {
        if (t.id === this.currentThreadId) {
            this.setLastError(code);
            return;
        }
        t.lastError = code >>> 0;
        if (t.tebAddress > 0) this.tebManager.syncLastError(t.id, code >>> 0);
    }

    /**
     * TEB+0x34 is the one LastError store: the trap-free guest stubs (kernel32/teb-stubs.ts),
     * the WASM SetLastError/TlsGetValue and every JS setter write it. thread.lastError and the
     * hypercall page are caches of it, authoritative only for a thread that has no TEB.
     */
    /** LastError before a process is attached (no thread, no Process): host-side callers only. */
    private detachedLastError = 0;

    private tebLastError(t: Thread): number | undefined {
        return this.tebManager.getTebAddress(t.id) !== undefined
            ? this.tebManager.readLastError(t.id) >>> 0 : undefined;
    }

    getLastError(): number {
        const t = this.getCurrentThread();
        const fromTeb = t ? this.tebLastError(t) : undefined;
        if (fromTeb !== undefined) return fromTeb;
        // The WASM fast SetLastError does not enter JS; the live owner reads its
        // hypercall slot until parking snapshots it into the Thread record.
        if (t?.state === ThreadState.RUNNING && hypercallDataManager.isInitialized()) {
            return hypercallDataManager.readLastError();
        }
        return t ? t.lastError >>> 0 : (this.process ? this.process.lastError >>> 0 : this.detachedLastError);
    }

    pinCurrentThread(): void {
        const t = this.getCurrentThread();
        if (t) t.kernelPinCount++;
    }

    unpinCurrentThread(): void { this.unpin(this.getCurrentThread()); }

    private unpin(thread: Thread | null | undefined): void {
        if (!thread || thread.kernelPinCount <= 0 || --thread.kernelPinCount > 0) return;
        // The next callback has its own time (pinDefersSwitch).
        if (thread.id === this.pinDeferThreadId) this.pinDeferSinceMs = 0;
    }

    /** Release a pin taken by a specific thread. Callers that pin a thread and release the
     *  pin later MUST use this: the current thread at release time is not necessarily the
     *  one that was pinned (a pinned thread that blocks still switches away), and unpinning
     *  "current" then leaves the owner pinned for the rest of its life — permanently
     *  unpreemptible, which starves every peer. */
    unpinThread(threadId: number): void { this.unpin(this.threads.get(threadId >>> 0)); }

    /**
     * Pin the WinMM timer thread for the duration of ONE timer callback so it runs
     * atomically: an internal SetEvent (which wakes the waiter and requests a switch)
     * is DEFERRED until the callback RETs through its return stub and unpins — bringing
     * the timer callback into conformance with the "JS-invoked guest callbacks run
     * pinned" invariant (the same pin the suspended-frame path takes for Enum APIs / WndProc).
     * Without this the callback is preempted mid-flight at its SetEvent thunk and ~0.5%
     * of resumes land at the spin loop without releasing the slot → 256-slot exhaustion.
     * Idempotent single-token pin → exactly one kernelPinCount increment over its life,
     * so it composes additively with any nested suspended-frame/SEH pin.
     */
    pinTimerCallbackThread(): void {
        if (this.timerCallbackPinActive) return;
        const t = this.getCurrentThread();
        if (!t) return;
        this.timerCallbackPinActive = true;
        t.kernelPinCount++;
    }

    /** Release the timer-callback pin (idempotent). Resolves the timer thread by id so it
     *  is correct whether called from handleCallbackReturn (timer thread is current) or the
     *  dispatch-time safety net. */
    unpinTimerCallbackThread(): void {
        if (!this.timerCallbackPinActive) return;
        this.timerCallbackPinActive = false;
        const tid = this.getTimerThreadId();
        this.unpin(tid ? this.threads.get(tid) : this.getCurrentThread());
    }

    private apcDispatchStub = 0;
    private apcDispatchGeneration = -1;

    private registerAlertedApcDispatch(process: Process): void {
        this.apcDispatchGeneration = process.resetGeneration;
        process.dispatcher.register('bottleship.runtime', 'DispatchAlertedApcs', ctx => {
            const tid = this.getCurrentThreadId();
            const result = this.alertedWaitResults.get(tid) ?? WAIT_IO_COMPLETION;
            this.alertedWaitResults.delete(tid);
            return dispatchThreadApcs(this, process.dispatcher.callbackManager,
                ctx, 'AlertedWait:APC', 0, () => result) ?? result;
        });
    }

    /**
     * An APC arriving after a wait has parked must execute before the wait returns.
     * Redirect only the saved owner context to an ordinary zero-argument thunk;
     * no guest callback runs on the host event's current/foreign thread.
     */
    private wakeAlertableThreadForApc(thread: Thread): void {
        if (thread.state !== ThreadState.WAITING || !thread.waitInfo?.alertable || !thread.context) return;
        const process = this.process;
        if (!process?.dispatcher?.callbackManager) return;
        if (this.apcDispatchGeneration !== process.resetGeneration || !this.apcDispatchStub) {
            const stub = process.thunkGenerator.generateStubDll('bottleship.runtime', [
                { name: 'DispatchAlertedApcs', argCount: 0 },
            ]);
            if (Mem.writeBytes(stub.baseAddress, stub.stubCode) !== stub.stubCode.length) return;
            this.apcDispatchStub = stub.exportTable.get('dispatchalertedapcs') ?? 0;
            this.registerAlertedApcDispatch(process);
        }
        if (!this.apcDispatchStub) return;
        const context = thread.context;
        const entryEsp = context.esp - 4;
        if (!process.addressSpace.validateRange(entryEsp, 4, 'w')) return;
        // This word belongs to the blocked owner, immediately below its post-RET ESP.
        guardStackWrite(entryEsp, 4, 'sched:alertedApcReturn', context.eip);
        if (!Mem.writeUint32(entryEsp, context.eip)) return;
        this.wakeThread(thread, WAIT_IO_COMPLETION);
        // wakeThread applies the API-specific mapping (e.g. GetOverlappedResultEx BOOL).
        this.alertedWaitResults.set(thread.id, context.eax);
        context.esp = entryEsp;
        context.eip = this.apcDispatchStub;
    }

    private readonly alertedWaitResults = new Map<number, number>();
    private readonly activeOwnedApcs = new Map<number, Set<PendingApc>>();

    /** prepare is invoked only after the owning thread and address space are restored. */
    preparePendingApc(threadId: number, apc: PendingApc, args: readonly number[]): readonly number[] | null {
        if (!apc.lifetime) return args;
        const thread = this.threads.get(threadId);
        if (!thread || thread.state === ThreadState.TERMINATED) { apc.lifetime.onDiscard?.(); return null; }
        let active = this.activeOwnedApcs.get(threadId);
        if (!active) this.activeOwnedApcs.set(threadId, active = new Set());
        active.add(apc);
        try {
            const prepared = apc.lifetime.prepare ? apc.lifetime.prepare(args) : args;
            if (prepared === null) this.finishPendingApc(threadId, apc, false);
            return prepared;
        } catch (error) { this.finishPendingApc(threadId, apc, false); throw error; }
    }

    finishPendingApc(threadId: number, apc: PendingApc, returned: boolean): void {
        const active = this.activeOwnedApcs.get(threadId);
        if (!active?.delete(apc)) return;
        if (!active.size) this.activeOwnedApcs.delete(threadId);
        if (returned) apc.lifetime?.onReturn?.(); else apc.lifetime?.onDiscard?.();
    }

    private discardThreadApcs(thread: Thread): void {
        const queued = thread.apcQueue.splice(0), active = this.activeOwnedApcs.get(thread.id);
        this.activeOwnedApcs.delete(thread.id);
        for (const apc of queued) apc.lifetime?.onDiscard?.();
        for (const apc of active ?? []) apc.lifetime?.onDiscard?.();
    }

    queueUserApcByHandle(threadHandle: number, routine: number, arg0: number): boolean {
        const thread = this.threadFromHandle(threadHandle >>> 0);
        if (!thread || thread.state === ThreadState.TERMINATED || !routine) return false;
        thread.apcQueue.push({ routine: routine >>> 0, arg0: arg0 >>> 0, arg1: 0, arg2: 0, kind: ApcKind.USER32_QUEUE_USER_APC });
        this.wakeAlertableThreadForApc(thread);
        return true;
    }

    /**
     * Queue a FILE_IO_COMPLETION_ROUTINE on the thread that issued the overlapped read.
     * Windows runs it only while that thread is in an ALERTABLE wait, which is exactly
     * where the caller then drains it. The routine carries the completion status and byte count
     * back to the issuing code.
     */
    queueIoCompletionApc(threadId: number, routine: number, errorCode: number, bytes: number, lpOverlapped: number): boolean {
        const thread = this.threads.get(threadId >>> 0);
        if (!thread || thread.state === ThreadState.TERMINATED || !routine) return false;
        thread.apcQueue.push({
            routine: routine >>> 0, arg0: errorCode >>> 0, arg1: bytes >>> 0, arg2: lpOverlapped >>> 0,
            kind: ApcKind.IO_COMPLETION,
        });
        this.wakeAlertableThreadForApc(thread);
        return true;
    }

    queueWsaCompletionApc(threadId: number, routine: number, errorCode: number,
        bytes: number, lpOverlapped: number, flags: number, lifetime?: ApcCallbackLifetime): boolean {
        const thread = this.threads.get(threadId >>> 0);
        if (!thread || thread.state === ThreadState.TERMINATED || !routine) { lifetime?.onDiscard?.(); return false; }
        thread.apcQueue.push({
            lifetime, routine: routine >>> 0, arg0: errorCode >>> 0, arg1: bytes >>> 0,
            arg2: lpOverlapped >>> 0, arg3: flags >>> 0, kind: ApcKind.WSA_COMPLETION,
        });
        this.wakeAlertableThreadForApc(thread);
        return true;
    }

    /** Put an APC back at the head of the queue — for a delivery that could not start. */
    restorePendingApc(threadId: number, apc: PendingApc): void {
        const thread = this.threads.get(threadId >>> 0);
        if (thread && thread.state !== ThreadState.TERMINATED) thread.apcQueue.unshift(apc);
        else apc.lifetime?.onDiscard?.();
    }

    /** Pop the next pending APC for a thread (null when the queue is empty). */
    takePendingApc(threadId: number): PendingApc | null {
        const thread = this.threads.get(threadId >>> 0);
        if (!thread || thread.apcQueue.length === 0) return null;
        return thread.apcQueue.shift() ?? null;
    }

    queueNtApcByHandle(threadHandle: number, routine: number, arg0: number, arg1: number, arg2: number): number {
        const thread = this.threadFromHandle(threadHandle >>> 0);
        if (!thread || thread.state === ThreadState.TERMINATED) return 0xC0000008; // STATUS_INVALID_HANDLE
        if (!routine) return 0xC0000001; // STATUS_UNSUCCESSFUL
        thread.apcQueue.push({ routine: routine >>> 0, arg0: arg0 >>> 0, arg1: arg1 >>> 0, arg2: arg2 >>> 0, kind: ApcKind.NTDLL_NT_QUEUE_APC });
        this.wakeAlertableThreadForApc(thread);
        return 0; // STATUS_SUCCESS
    }

    hasPendingApcForThread(threadId: number): boolean {
        const t = this.threads.get(threadId);
        return t ? t.apcQueue.length > 0 : false;
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Async Completion (ThunkDispatcher interface)
    // ═══════════════════════════════════════════════════════════════════════

    wakeThreadForAsyncCompletion(threadId: number): boolean {
        const thread = this.threads.get(threadId);
        if (!thread) return false;
        if (thread.state !== ThreadState.WAITING) {
            return thread.state === ThreadState.READY || thread.state === ThreadState.RUNNING;
        }
        if (!thread.context) return false;

        this.traceTimerEvent(threadId,
            `asyncWake T${threadId} reason=${thread.waitInfo?.reason ?? -1} ` +
            `ctxEip=0x${(thread.context.eip >>> 0).toString(16)}`);
        this.traceAsyncRestore("onPollAsyncRestores", null,
            `wake T${threadId},state=${THREAD_STATE_NAMES[thread.state]},gen=${thread.asyncParkGeneration >>> 0},` +
            `savedEip=${hx(thread.context.eip)},savedEsp=${hx(thread.context.esp)}`);
        this.wakeThread(thread, 0);
        return true;
    }

    /**
     * Transition the current thread to WAITING because an async thunk parked
     * its EIP at `spinLoopAddress`. After this call the scheduler will not
     * pick the thread for execution; the paired `wakeThreadForAsyncCompletion`
     * (from `_onAsyncComplete` → `pendingAsyncRestores` drain) flips it back
     * to READY when the Promise resolves.
     *
     * Must be followed by `preemptionManager.requestImmediateExit()` so v86
     * leaves its current cycle loop instead of burning the quantum at JMP $.
     *
     * Returns false on guard failures (feature disabled, unexpected state,
     * etc.) so the caller can keep the legacy spin behaviour as a fallback.
     */
    /** Current winmm timer thread id (0 if none). Used by the timer-callback pin helpers. */
    private getTimerThreadId(): number {
        if (this.cachedWinmmTimerThreadId !== 0) return this.cachedWinmmTimerThreadId;
        const w = this.process?.getModule?.('winmm') as any;
        return (w?.timerThreadId ?? 0) >>> 0;
    }

    /** True when the thread is parked WAITING on an async thunk (markThreadAsyncParked).
     *  Such a thread is not executing — its live-CPU EIP is residue of the OUT that
     *  started the async (often inside a thunk/callback stub), not an active frame. */
    isThreadAsyncParked(threadId: number): boolean {
        const t = this.threads.get(threadId);
        return !!t && t.state === ThreadState.WAITING && t.waitInfo?.reason === WaitReason.ASYNC_THUNK;
    }

    markThreadAsyncParked(threadId: number, cpu: V86Cpu): boolean {
        if (!this.config.asyncHleWaitEnabled) return false;
        const thread = this.threads.get(threadId);
        if (!thread) return false;
        if (thread.state === ThreadState.SUSPENDED) {
            if (this.config.debugLogging) {
                Logger.log(LogCategory.THREAD, `markThreadAsyncParked: T${threadId} is SUSPENDED, skipping`);
            }
            return false;
        }
        if (thread.state === ThreadState.WAITING) {
            Logger.warn(LogCategory.THREAD,
                `markThreadAsyncParked: T${threadId} already WAITING (nested async park?) — skipping`);
            return false;
        }
        if (thread.state !== ThreadState.RUNNING) {
            Logger.error(LogCategory.THREAD,
                `markThreadAsyncParked: T${threadId} unexpected state ${THREAD_STATE_NAMES[thread.state]}`);
            return false;
        }

        // Diagnostic: the winmm timer thread should NEVER be async-parked (the storm callback
        // has no async thunk; the atomic-execution pin keeps it non-preemptible mid-callback).
        // A nonzero asyncParkTimer means a new async path appeared on the timer thread.
        if (threadId === this.getTimerThreadId()) {
            this.timerDispatchStats.asyncParkTimer++;
            this.traceTimerThread(
                `asyncPark T${threadId} eip=0x${readEip(cpu).toString(16)} ` +
                `esp=0x${readEsp(cpu).toString(16)}`);
        }

        const waitInfo: WaitInfo = {
            reason: WaitReason.ASYNC_THUNK,
            handles: [],
            waitAll: false,
            timeoutTimerId: 0,
            alertable: false,
            csAddress: 0,
            srwWantExclusive: false,
        };
        const context = this.saveCurrentThreadContext(cpu, 'spin');
        // Override EIP/ESP to the "post-RET" state: when the thunk handler's
        // RET pops spinLoopAddress off the guest stack, execution will land
        // at spinLoopBase with ESP advanced by 4. Saving this state means a
        // later restoreContext puts the CPU exactly where RET would have.
        // Skip when EIP is ALREADY at the spin loop (retro-park from the tick-boundary
        // safety net) — the RET has executed and ESP is final; +4 would skew it.
        if (this.spinLoopBase > 0 && readEip(cpu) !== this.spinLoopBase) {
            context.eip = this.spinLoopBase >>> 0;
            context.esp = (cpuViews(cpu).reg32[4] + 4) >>> 0;
        }

        const nextAsyncParkGeneration = (((thread.asyncParkGeneration >>> 0) + 1) >>> 0) || 1;
        const result = this.transitionTo(thread, ThreadState.WAITING, waitInfo, context);
        if (!result.success) {
            Logger.error(LogCategory.THREAD,
                `markThreadAsyncParked: transitionTo failed for T${threadId}: ${result.error ?? 'unknown'}`);
            return false;
        }
        thread.asyncParkGeneration = nextAsyncParkGeneration;
        this.traceAsyncRestore("parkThreadAsync", cpu,
            `parked T${threadId},gen=${nextAsyncParkGeneration},savedEip=${hx(context.eip)},savedEsp=${hx(context.esp)}`);
        // NOTE: intentionally no waitEngine.registerWait — async thunks are
        // woken by the pendingAsyncRestores FIFO, not by handle signals.
        return true;
    }

    /**
     * Wake the current thread from a pump park (spin-loop safety net parked it WAITING
     * while its suspended-thunk frame idled) so a callback can be dispatched onto its
     * live registers. WAITING(ASYNC_THUNK) → READY → RUNNING with no context restore —
     * the caller (invokeCallback / direct-restore) overwrites EIP/ESP immediately after.
     * Also resumes an in-flight idle yield so v86 restarts within a microtask.
     */
    wakeCurrentThreadForCallbackDispatch(): boolean {
        const thread = this.getCurrentThread();
        if (!thread) return false;
        if (thread.state === ThreadState.RUNNING) return true;
        if (thread.state !== ThreadState.WAITING || thread.waitInfo?.reason !== WaitReason.ASYNC_THUNK) {
            return false;
        }
        const toReady = this.transitionTo(thread, ThreadState.READY, null, thread.context);
        if (!toReady.success) return false;
        const toRunning = this.transitionTo(thread, ThreadState.RUNNING, null, null);
        if (!toRunning.success) return false;
        this.traceAsyncRestore("wakeCurrentThreadForCallbackDispatch", null,
            `woke T${thread.id} for pump callback dispatch`);
        this.wakeEarlyFromIdleYield();
        return true;
    }

    /** Times the async-wake resume found the live register file was NOT the resuming
     *  thread's own — i.e. the "registers are still live" assumption had been violated and
     *  the parked context repaired it. Stays 0 on a run where nothing ran in between. */
    public asyncWakeRegisterRepairs = 0;
    private lastAsyncWakeRepairWarnMs = 0;

    /**
     * Same-thread fast path for async restore. `wakeThreadForAsyncCompletion` first
     * flips WAITING → READY; this brings the current thread to RUNNING and, when a
     * CPU is supplied, restores its parked GPR/EFLAGS/FPU/SIMD state before the
     * completion path overwrites EIP/ESP/EAX. Callback-chain and DllMain-chain
     * consumers therefore start from the parked caller context, not from residue
     * left in the shared CPU register file.
     */
    markThreadRunningAfterAsyncWake(threadId: number, cpu?: V86Cpu): boolean {
        const thread = this.threads.get(threadId);
        if (!thread) return false;
        if (thread.state !== ThreadState.READY) return false;
        if (this.currentThreadId !== thread.id) return false;
        // Restore the parked context before patching completion registers; callee-saved lanes
        // must match the waking thread rather than stale shared-CPU state.
        const parked = thread.context;
        const result = this.transitionTo(thread, ThreadState.RUNNING, null, null);
        if (result.success && cpu && parked) {
            const reg = cpuViews(cpu).reg32;
            const live = {
                ebx: reg[3] >>> 0,
                ebp: reg[5] >>> 0,
                esi: reg[6] >>> 0,
                edi: reg[7] >>> 0,
            };
            const diverged = live.ebx !== (parked.ebx >>> 0) || live.ebp !== (parked.ebp >>> 0)
                || live.esi !== (parked.esi >>> 0) || live.edi !== (parked.edi >>> 0);
            this.applyContextState(cpu, parked, parked.esp, thread.id);
            if (diverged) {
                this.asyncWakeRegisterRepairs++;
                const now = performance.now();
                if (now - this.lastAsyncWakeRepairWarnMs > 1000) {
                    this.lastAsyncWakeRepairWarnMs = now;
                    Logger.warn(LogCategory.THREAD,
                        `async wake T${thread.id}: live registers were not this thread's ` +
                        `(ebx/ebp/esi/edi ${hx(live.ebx)}/${hx(live.ebp)}/${hx(live.esi)}/${hx(live.edi)} ` +
                        `→ ${hx(parked.ebx)}/${hx(parked.ebp)}/${hx(parked.esi)}/${hx(parked.edi)}); ` +
                        `restored from the parked context (${this.asyncWakeRegisterRepairs} so far)`);
                }
            }
        }
        return result.success;
    }

    applyAsyncRestoreCpuState(
        cpu: V86Cpu,
        eip: number,
        esp: number,
        eax: number,
        source: string,
        target?: {
            threadId: number;
            asyncParkGeneration: number;
            completionName?: string;
            functionId?: number;
            cleanupBytes?: number;
        },
    ): boolean {
        if (target) {
            const valid = this.validateAsyncRestoreTarget({
                threadId: target.threadId,
                asyncParkGeneration: target.asyncParkGeneration,
                returnAddr: eip,
                newEsp: esp,
                source,
                completionName: target.completionName,
                functionId: target.functionId,
                cleanupBytes: target.cleanupBytes,
            });
            if (!valid.ok) {
                this.rejectAsyncRestore(
                    target.threadId,
                    valid.reason ?? 'invalid-async-restore',
                    source,
                    cpu,
                    `name=${target.completionName ?? '?'},fn=${hx(target.functionId)},ret=${hx(eip)},newEsp=${hx(esp)},cleanup=${target.cleanupBytes ?? 0}`,
                );
                return false;
            }
        }

        this.traceAsyncRestore(source, cpu,
            `apply eip=${hx(eip)},esp=${hx(esp)},eax=${hx(eax)},target=T${target?.threadId ?? this.currentThreadId ?? 0}/g${target?.asyncParkGeneration ?? 0}`);
        const v = cpuViews(cpu);
        v.reg32[0] = eax >>> 0;
        v.reg32[4] = esp >>> 0;
        if (cpu.is_jumping !== undefined) cpu.is_jumping = true;
        v.instructionPointer[0] = eip >>> 0;
        if (target) this.consumeAsyncParkGeneration(target.threadId, target.asyncParkGeneration, source, cpu);
        // The park's urgent exit is spent: the thread now resumes real code.
        if ((eip >>> 0) !== (this.spinLoopBase >>> 0)) preemptionManager.resumeSliceForIncomingThread();
        return true;
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Thread Exit Stub
    // ═══════════════════════════════════════════════════════════════════════

    isThreadExitId(functionId: number): boolean {
        return functionId === this.threadExitFunctionId;
    }

    isThreadStartId(functionId: number): boolean {
        return functionId === this.threadStartFunctionId || functionId === this.threadAttachedFunctionId;
    }

    /**
     * The exit stub: the start routine returned, or ExitThread / _endthreadex came here with
     * the exit code on top of the stack. A thread that is owed DLL_THREAD_DETACH (whether or not
     * it got DLL_THREAD_ATTACH: the initial thread and DLLs loaded after the thread started are
     * notified too) waits for the loader, then runs the detach calls in reverse initialization
     * order; the chain returns past the stub's PUSH EAX with the exit code on top again, and the
     * second pass ends the thread. Returns "chain" when EIP/ESP now point at the first entry
     * point, "parked" when the thread waits for the loader, "ended" when it terminated.
     */
    handleThreadExitStub(cpu: V86Cpu, mem: Uint8Array): "chain" | "parked" | "ended" {
        const thread = this.getCurrentThread();
        if (!thread || thread.state === ThreadState.TERMINATED) return "ended";

        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const esp = readEsp(cpu);
        if (esp + 4 > mem.length) return "ended";
        const exitCode = view.getUint32(esp, true);

        const phase = (thread.dllNotify ?? 0) & ~DLL_NOTIFY_WAITING;
        if (phase === DllNotifyPhase.DETACHING) {
            this.dllNotify.release(thread.id);
        } else if (phase !== DllNotifyPhase.NONE && this.process?.moduleRegistry) {
            const retry = (this.threadExitStubAddr + 1) >>> 0;
            if (this.dllNotify.loaderBusyFor(thread.id)) {
                this.parkForLoader(thread, cpu, retry);
                return "parked";
            }
            const targets = this.dllNotify.targets(this.process.moduleRegistry).reverse();
            if (targets.length > 0) {
                if (this.notifyChainFits(thread, esp, notifyChainBytes(targets.length), mem.length)) {
                    const chain = layNotifyChain(view, esp, targets, DLL_THREAD_DETACH, retry);
                    this.dllNotify.acquire(thread.id);
                    thread.dllNotify = DllNotifyPhase.DETACHING;
                    this.enterNotifyChain(cpu, targets[0]!.entry, chain);
                    return "chain";
                }
                Logger.warn(LogCategory.THREAD,
                    `T${thread.id}: no room for DLL_THREAD_DETACH below esp=0x${esp.toString(16)}; ending without it`);
            }
        }
        Logger.log(LogCategory.THREAD, `Thread ${thread.id} returned via exitStub, exitCode=0x${exitCode.toString(16)}`);
        this.terminateThread(thread.id, exitCode);
        this.requestSwitch();
        return "ended";
    }

    /**
     * ExitThread / _endthreadex / _endthread of a thread that is owed DLL_THREAD_DETACH: return
     * into the exit stub with the exit code in EAX instead of ending here, so the detach calls run
     * in the thread (after waiting for the loader if needed). `cleanup` is the thunk's own stack
     * cleanup. Returns the thunk result to use, or null to end the thread directly as before.
     */
    exitThreadThroughStub(esp: number, exitCode: number, cleanup: number, mem: Uint8Array): { value: number; stackCleanup: number } | null {
        const thread = this.getCurrentThread();
        if (!thread || !this.process?.moduleRegistry) return null;
        const phase = (thread.dllNotify ?? 0) & ~DLL_NOTIFY_WAITING;
        if (phase === DllNotifyPhase.NONE || phase === DllNotifyPhase.DETACHING) return null;
        if (!this.dllNotify.loaderBusyFor(thread.id)
            && this.dllNotify.targets(this.process.moduleRegistry).length === 0) return null;
        // The stub pushes EAX into the slot above the popped arguments, the one ExitThread's
        // caller pushed its return address or first argument into: that word is stack the
        // caller owns. Check it and the return slot before touching either.
        const slot = esp >>> 0;
        const pushAt = (esp + 4 + cleanup - 4) >>> 0;
        if (!this.notifyChainFits(thread, (slot + 4) >>> 0, 4, mem.length)
            || !this.notifyChainFits(thread, (pushAt + 4) >>> 0, 4, mem.length)) return null;
        this.writeThreadExitStub();
        new DataView(mem.buffer, mem.byteOffset, mem.byteLength).setUint32(slot, this.threadExitStubAddr >>> 0, true);
        return { value: exitCode >>> 0, stackCleanup: cleanup };
    }

    /**
     * The start stubs. At +0 a new guest thread takes the loader (waiting while another thread
     * holds it), picks the DLLs to notify now, and runs their DLL_THREAD_ATTACH calls; the chain
     * returns into +16, which gives the loader back and enters the start routine with
     * [exit stub, parameter] on top, the frame CreateThread laid. Returns "chain" when EIP/ESP
     * point at guest code to run, "parked" when the thread waits for the loader.
     */
    handleThreadStartStub(functionId: number, cpu: V86Cpu, mem: Uint8Array): "chain" | "parked" {
        const thread = this.getCurrentThread();
        if (!thread) return "parked";
        const esp = readEsp(cpu);
        const phase = (thread.dllNotify ?? 0) & ~DLL_NOTIFY_WAITING;
        if (functionId === this.threadAttachedFunctionId) {
            if (phase === DllNotifyPhase.ATTACHING) this.dllNotify.release(thread.id);
            thread.dllNotify = DllNotifyPhase.RUNNING;
            this.enterNotifyChain(cpu, thread.startAddress, esp);
            return "chain";
        }
        if (phase === DllNotifyPhase.START && this.process?.moduleRegistry) {
            if (this.dllNotify.loaderBusyFor(thread.id)) {
                this.parkForLoader(thread, cpu, this.threadStartStubAddr);
                return "parked";
            }
            const targets = this.dllNotify.targets(this.process.moduleRegistry);
            if (targets.length > 0 && this.notifyChainFits(thread, esp, notifyChainBytes(targets.length), mem.length)) {
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                const chain = layNotifyChain(view, esp, targets, DLL_THREAD_ATTACH,
                    (this.threadStartStubAddr + 16) >>> 0);
                this.dllNotify.acquire(thread.id);
                thread.dllNotify = DllNotifyPhase.ATTACHING;
                this.enterNotifyChain(cpu, targets[0]!.entry, chain);
                return "chain";
            }
        }
        thread.dllNotify = DllNotifyPhase.RUNNING;
        this.enterNotifyChain(cpu, thread.startAddress, esp);
        return "chain";
    }

    /** [top - bytes, top) is stack the thread may write: its own stack, or writable committed memory. */
    private notifyChainFits(thread: Thread, top: number, bytes: number, memLength: number): boolean {
        const hi = top >>> 0;
        if (bytes > hi) return false;
        const lo = (hi - bytes) >>> 0;
        if (hi > memLength) return false;
        if (lo >= (thread.stackBase >>> 0) && hi <= (thread.stackTop >>> 0)) return true;
        const region = this.process?.addressSpace?.getRegion(lo);
        return !!region && region.base <= lo && region.base + region.size >= hi
            && region.perms.includes("w") && region.protection !== 0x01;
    }

    private enterNotifyChain(cpu: V86Cpu, eip: number, esp: number): void {
        const v = cpuViews(cpu);
        v.reg32[4] = esp >>> 0;
        if (cpu.is_jumping !== undefined) cpu.is_jumping = true;
        v.instructionPointer[0] = eip >>> 0;
    }

    /** Park the running thread until the loader is free for it; it then resumes at `retryEip`. */
    private parkForLoader(thread: Thread, cpu: V86Cpu, retryEip: number): void {
        const ctx = this.saveCurrentThreadContext(cpu);
        ctx.eip = retryEip >>> 0;
        thread.dllNotify = (thread.dllNotify ?? 0) | DLL_NOTIFY_WAITING;
        this.loaderWaiters++;
        this.blockThread(thread, WaitReason.SLEEP, [], false, null, false, 0, ctx);
        this.requestSwitch();
    }

    /** The loader may be free: wake every parked thread it is free for (each retries its stub). */
    private wakeLoaderWaiters(): void {
        if (this.loaderWaiters <= 0) return;
        for (const t of this.threads.values()) {
            if (!((t.dllNotify ?? 0) & DLL_NOTIFY_WAITING) || this.dllNotify.loaderBusyFor(t.id)) continue;
            if (t.state !== ThreadState.WAITING || t.waitInfo?.reason !== WaitReason.SLEEP) continue;
            t.dllNotify = (t.dllNotify ?? 0) & ~DLL_NOTIFY_WAITING;
            this.loaderWaiters--;
            this.wakeThread(t, 0);
        }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Request / Yield / Diagnostics
    // ═══════════════════════════════════════════════════════════════════════

    enterCriticalRuntime(section: CriticalRuntimeSection, ownerThreadId: number, generation: number): boolean {
        const owner = ownerThreadId >>> 0;
        const gen = generation >>> 0;
        if (owner === 0) return false;

        const active = this.activeCriticalRuntime;
        if (active) {
            if (active.section === section && active.ownerThreadId === owner && active.generation === gen) {
                return true;
            }
            this.sehUnbalancedExitCount++;
            Logger.error(LogCategory.THREAD,
                `SEH_RUNTIME_LEAK_DETECTED: replacing active runtime section=${active.section} ` +
                `owner=T${active.ownerThreadId} gen=${active.generation}`);
        }

        this.activeCriticalRuntime = { section, ownerThreadId: owner, generation: gen };
        Logger.log(LogCategory.THREAD, `SEH_RUNTIME_ENTER: section=${section} owner=T${owner} gen=${gen}`);
        return true;
    }

    exitCriticalRuntime(section: CriticalRuntimeSection, ownerThreadId: number, generation: number, reason: string): boolean {
        const active = this.activeCriticalRuntime;
        const owner = ownerThreadId >>> 0;
        const gen = generation >>> 0;
        if (!active) return false;

        if (active.section !== section || active.ownerThreadId !== owner || active.generation !== gen) {
            this.sehUnbalancedExitCount++;
            Logger.error(LogCategory.THREAD,
                `SEH_RUNTIME_LEAK_DETECTED: unbalanced exit section=${section} owner=T${owner} gen=${gen} ` +
                `(active section=${active.section} owner=T${active.ownerThreadId} gen=${active.generation})`);
            this.activeCriticalRuntime = null;
            return false;
        }

        this.activeCriticalRuntime = null;
        Logger.log(LogCategory.THREAD,
            `SEH_RUNTIME_EXIT: section=${section} owner=T${owner} gen=${gen} reason=${reason}`);
        return true;
    }

    registerTransientExecRange(kind: TransientExecRangeKind, base: number, end: number): void {
        const lo = base >>> 0;
        const hi = end >>> 0;
        if (hi <= lo) return;
        this.transientExecRanges.set(kind, { base: lo, end: hi });
    }

    unregisterTransientExecRange(kind: TransientExecRangeKind): void {
        this.transientExecRanges.delete(kind);
    }

    /**
     * Register a THUNK_CODE region as a non-preemptible critical section. While a guest
     * thread's EIP is inside, preemptAtTickBoundary defers the thread switch (see field
     * doc). Used for the inline heap/CRT slab stubs whose free-list pop/push/bump are
     * multi-instruction non-atomic RMWs on shared slab state. Idempotent.
     *
     * `lockable`: host code changes the same data only under lockGuestStubs, so a second
     * processor may run the region too. It leaves any other one to the main CPU.
     */
    registerNonPreemptibleRange(base: number, end: number, lockable = false): void {
        const lo = base >>> 0, hi = end >>> 0;
        if (hi <= lo) return;
        if (this.nonPreemptibleRanges.some(r => r.base === lo && r.end === hi)) return;
        this.nonPreemptibleRanges.push({ base: lo, end: hi, lockable });
        this.shareRange(lo, hi, lockable);
        Logger.log(LogCategory.THREAD,
            `Registered non-preemptible range [0x${lo.toString(16)}, 0x${hi.toString(16)})`);
    }

    /** True iff eip is inside a registered non-preemptible stub region. */
    private isEipNonPreemptible(eip: number): boolean {
        for (let i = 0; i < this.nonPreemptibleRanges.length; i++) {
            const r = this.nonPreemptibleRanges[i];
            if (eip >= r.base && eip < r.end) return true;
        }
        return false;
    }

    /** Diagnostic: how many preemptions have been deferred for slab-stub atomicity. */
    getNonPreemptibleDeferCount(): number { return this.nonPreemptibleDeferCount; }

    getCriticalRuntimeSnapshot(): {
        active: boolean;
        section: CriticalRuntimeSection | null;
        ownerThreadId: number;
        generation: number;
        deferredSwitchCount: number;
        deniedRestoreCount: number;
        unbalancedExitCount: number;
    } {
        const rt = this.activeCriticalRuntime;
        return {
            active: !!rt,
            section: rt?.section ?? null,
            ownerThreadId: rt?.ownerThreadId ?? 0,
            generation: rt?.generation ?? 0,
            deferredSwitchCount: this.sehDeferredSwitchCount,
            deniedRestoreCount: this.sehDeniedRestoreCount,
            unbalancedExitCount: this.sehUnbalancedExitCount,
        };
    }

    requestSwitch(): void {
        this.switchRequested = true;
        if (this.switchMode < SwitchMode.QUANTUM) this.switchMode = SwitchMode.QUANTUM;
    }

    /** A thread an async completion readied: it preempts like any other readied thread. */
    requestSwitchToThread(threadId: number): void {
        const thread = this.threads.get(threadId);
        if (thread) this.requestPreempt(thread);
        else this.requestSwitch();
    }

    requestYieldToHost(ms: number = 1, source: string = "req"): void {
        if (ms > this.yieldToHostMs) this.pendingYieldSource = source;
        this.yieldToHostMs = Math.max(this.yieldToHostMs, ms);
    }

    pollTimeouts(): void {
        // When every thread is blocked, v86 is stopped, so updateTimeData() never advances
        // instruction-based virtual time. Timer deadlines (Sleep / WaitFor) live in virtual
        // time, so a frozen clock means they NEVER come due and the game hangs (e.g. a thread
        // sleeps while holding a CS another is blocked on). Advance virtual time by real
        // wall-clock elapsed — but only while genuinely idle (shouldPumpIdleVirtualTime),
        // since while v86 runs updateTimeData() owns the clock and wall-clock dt would make
        // games accelerate.
        let pumpedIdle = false;
        if (this.timeService.isVirtualTimeActive() && this.shouldPumpIdleVirtualTime()) {
            pumpedIdle = true;
            const wallNow = performance.now();
            if (this.idleAnchorWallMs === 0) {
                this.idleAnchorWallMs = wallNow;
            } else {
                // Clamp per pump: a real idle advances ~1ms/pump (this runs every ~1ms) and
                // never clamps. The clamp only bites when the anchor went stale across a gap
                // where this poll stopped — tab paused (the `isPaused` early-return skips
                // this) or backgrounded (setInterval throttled). Without it, the first pump
                // after such a gap would leap virtual time by the whole gap, defeating
                // notifyPauseResume()'s re-anchor; the deficit instead drains over a few pumps.
                const elapsed = Math.min(wallNow - this.idleAnchorWallMs, IDLE_PUMP_MAX_MS);
                if (elapsed > 0) {
                    if (this.onHasPendingAsyncRestores?.()) this.timeService.creditIdleMs(elapsed);
                    else this.timeService.advanceVirtualTime(elapsed);
                    frameVarianceDiagnostics.recordIdleTime('hlt', elapsed);
                }
                // Re-anchor unconditionally so a stale anchor can't accumulate a later jump.
                this.idleAnchorWallMs = wallNow;
            }
        } else {
            this.idleAnchorWallMs = 0;
        }

        const now = this.timeService.nowMs();
        // Telemetry: count timeSetEvent timers (TimerKind.WINMM_TIMER only; joystick and waveOut
        // polls have their own kinds) fired by a wall-paced idle pump.
        const winmmFiredBefore = this.timerWheel.firedByKind[TimerKind.WINMM_TIMER];
        this.timerWheel.poll(now);
        if (pumpedIdle) {
            this.idlePumpStats.pumps++;
            this.idlePumpStats.winmmFires += this.timerWheel.firedByKind[TimerKind.WINMM_TIMER] - winmmFiredBefore;
            this.idlePumpStats.lastNextFireInMs = this.timerWheel.nextFireIn(now);
        }
    }

    /**
     * True when no thread can make progress on its own (nothing READY/RUNNING) yet at
     * least one non-async waiter has a pending timeout that a clock advance would fire.
     * Gates idle virtual-time pumping in pollTimeouts() — see there for the rationale.
     */
    private shouldPumpIdleVirtualTime(): boolean {
        // A pending async restore (a Present held for vsync) does not stop time for the
        // threads beside it: a Sleep(1) there must end after a millisecond, not when the
        // Present returns a frame later. pollTimeouts credits that case clamped to wall,
        // so the async path's own deficit credit cannot count the same time twice.
        if ((globalThis as { __noAsyncIdlePump?: boolean }).__noAsyncIdlePump
            && this.onHasPendingAsyncRestores?.()) return false;
        let needsIdlePump = false;
        let anyNonAsyncWaiter = false;
        for (const t of this.threads.values()) {
            if (t.state === ThreadState.READY || t.state === ThreadState.RUNNING) return false;
            if (t.state === ThreadState.WAITING && t.waitInfo) {
                if (t.waitInfo.reason === WaitReason.ASYNC_THUNK) continue;
                anyNonAsyncWaiter = true;
                // MESSAGE waits have no per-wait timeout, but USER32 SetTimer callbacks
                // are driven by virtual time — pump while blocked in WaitMessage/GetMessage
                // idle so WM_TIMER can post and wake the waiter (GOG video player, modals).
                if (t.waitInfo.timeoutTimerId || t.waitInfo.reason === WaitReason.MESSAGE) {
                    needsIdlePump = true;
                }
            }
        }
        // Reaching here means every thread is blocked (we never returned early on a
        // READY/RUNNING thread). If the timer wheel still holds active entries, those
        // periodic pumps — winmm waveOut completion, dsound IDirectSoundNotify, MSS
        // mixer/heartbeat — are the ONLY source of forward progress: they SetEvent the
        // very objects these threads wait on (INFINITE, no timeoutTimerId, so the clauses
        // above miss them). They used to run on a host setInterval (real wall-clock) and
        // fired regardless of guest virtual time; now they live on the virtual-time wheel,
        // so a fully-idle guest freezes virtual time → the wheel never advances → the
        // completion event never fires → permanent deadlock. detectDeadlock() trusts
        // activeCount>0 to break it, so the hang would be silent. Pump wall-clock virtual
        // time so the wheel fires at native cadence — faithful, since these pumps are
        // wall-clock-paced on real Windows.
        // GetMessage's async slow path waits on the message queue rather than WaitEngine.
        // Its ASYNC_THUNK park still needs wall-paced time for SetTimer to deliver WM_TIMER.
        // Other async operations retain their own clock/restore ownership.
        if (this.timerWheel.activeCount > 0 && (anyNonAsyncWaiter || this.onHasMessageWaiters?.())) {
            needsIdlePump = true;
        }
        return needsIdlePump;
    }

    getSwitchIntentSnapshot(): { active: boolean; targetThreadId: number | null; ageMs: number; deferrals: number; lastBlockReason: string } {
        const rt = this.activeCriticalRuntime;
        const reason = rt ? `critical:${rt.section}` : 'none';
        return {
            active: this.switchRequested,
            targetThreadId: rt?.ownerThreadId ?? null,
            ageMs: 0,
            deferrals: this.sehDeferredSwitchCount,
            lastBlockReason: reason,
        };
    }
    reportFatalGuard(code: number, arg: number = 0, threadId: number = 0): void {
        Logger.error(LogCategory.THREAD, `FATAL GUARD: code=0x${code.toString(16)} arg=0x${arg.toString(16)} thread=${threadId}`);
        const sys = System.getInstance();
        const cpu = this.getCpu();
        const eip = cpu ? readEip(cpu) : (arg >>> 0);
        this.dumpSchedulerAsyncState(`fatalGuard:0x${code.toString(16)}`, cpu, undefined,
            `code=${hx(code)},arg=${hx(arg)},thread=T${threadId}`, 'error');
        sys.reportGuestCrash({
            reason: `Scheduler fatal guard 0x${code.toString(16)}`,
            eip,
            threadId: threadId || this.currentThreadId,
            fault: {
                faultAddr: arg >>> 0,
                errorCode: code >>> 0,
            },
        });
    }
    reportCallbackReturnFatal(returnAddr: number, threadId: number): void {
        this.reportFatalGuard(0x3002, returnAddr, threadId);
    }
    reportCallbackFrameFatal(callbackId: number, threadId: number): void {
        this.reportFatalGuard(0x3003, callbackId, threadId);
    }
    /** True if any NON-RUNNING thread's saved EIP falls inside [lo, hi).
     *  Used by the thunk dispatcher's WBUF drain: a thread preempted MID-TRAMPOLINE
     *  (ring entry written, head not yet bumped) holds a stale head in a register —
     *  resetting the guest head under it would orphan its entry (lost SetTexture/
     *  SetRenderState → one-frame surface flicker) and desync the ring. The RUNNING
     *  thread is excluded: it is at an OUT trap and its stored context may be stale. */
    hasParkedThreadInRange(lo: number, hi: number): boolean {
        // Asked on every drained WBUF ring: a Map iterator here was a per-drain allocation.
        this.parkedProbeLo = lo;
        this.parkedProbeHi = hi;
        this.parkedProbeHit = false;
        this.threads.forEach(this.parkedProbe);
        return this.parkedProbeHit;
    }
    private parkedProbeLo = 0;
    private parkedProbeHi = 0;
    private parkedProbeHit = false;
    private readonly parkedProbe = (t: Thread): void => {
        if (this.parkedProbeHit || t.state === ThreadState.RUNNING || t.state === ThreadState.TERMINATED) return;
        const eip = t.context ? (t.context.eip >>> 0) : 0;
        if (eip >= this.parkedProbeLo && eip < this.parkedProbeHi) this.parkedProbeHit = true;
    };

    /** Stack bounds [base, top) for a thread, or null if unknown. Used by the thunk
     *  dispatcher's ESP-sanity tripwire (cached per thread switch, not hot-path). */
    getThreadStackBounds(threadId: number): { base: number; top: number } | null {
        const t = this.threads.get(threadId);
        if (!t || !(t.stackTop > t.stackBase)) return null;
        return { base: t.stackBase >>> 0, top: t.stackTop >>> 0 };
    }

    /** The thread-stack reservation containing `addr`, or null. VirtualQuery needs this:
     *  Win32 reports a stack as ONE region whose AllocationBase is the reservation base,
     *  and stack-bounds helpers (Delphi's, a scanning GC's, a guard-page grower's) derive
     *  their bounds from exactly those two fields. Called from a VirtualQuery storm, so it
     *  answers from a sorted span index (reservations are disjoint) rather than a sweep. */
    findStackReservation(addr: number): { base: number; top: number } | null {
        const a = addr >>> 0;
        let spans = this.stackSpanIndex;
        if (!spans) {
            spans = [];
            for (const t of this.threads.values()) {
                const base = t.stackBase >>> 0;
                const top = t.stackTop >>> 0;
                if (top > base) spans.push({ base, top });
            }
            spans.sort((x, y) => x.base - y.base);
            this.stackSpanIndex = spans;
        }
        let lo = 0, hi = spans.length - 1, last = -1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (spans[mid]!.base <= a) { last = mid; lo = mid + 1; } else { hi = mid - 1; }
        }
        if (last < 0) return null;
        const s = spans[last]!;
        return a < s.top ? s : null;
    }

    getDetailedThreadInfo(): string {
        return formatDetailedThreadInfo(
            this.threads, this.currentThreadId, this.runQueue, this.process?.getCurrentMemory());
    }

    /** The hot half of traceAsyncRestore: same ring, no strings and no clock read. */
    private recordSwitchTrace(cpu: V86Cpu | null, kind: ThunkBoundaryKind, cleanup: number): void {
        const current = this.getCurrentThread();
        this.pushTrace({
            seq: ++this.asyncTraceSeq,
            eip: cpu ? readEip(cpu) : 0,
            esp: cpu ? readEsp(cpu) : 0,
            threadId: current?.id ?? 0,
            state: current?.state ?? -1,
            kind,
            cleanup,
        });
    }

    private pushTrace(entry: string | SwitchTraceRecord): void {
        this.asyncRestoreTrace.push(entry);
        if (this.asyncRestoreTrace.length > 128) this.asyncRestoreTrace.splice(0, 64);
    }

    /** Compact record -> the line it always used to be. */
    private formatTraceEntry(e: string | SwitchTraceRecord): string {
        if (typeof e === 'string') return e;
        return `#${e.seq} source=performSwitch liveEip=${hx(e.eip)},liveEsp=${hx(e.esp)} ` +
            `T${e.threadId}:${THREAD_STATE_NAMES[e.state as ThreadState] ?? '?'} ` +
            `boundary=${boundaryKindName(e.kind)},cleanup=${e.cleanup}`;
    }

    traceAsyncRestore(source: string, cpu?: V86Cpu | null, detail: string = ''): void {
        const current = this.getCurrentThread();
        const live = cpu
            ? `liveEip=${hx(cpuViews(cpu).instructionPointer[0])},liveEsp=${hx(cpuViews(cpu).reg32[4])}`
            : 'live=?';
        const entry = `t=${Math.round(performance.now())} source=${source} ${live} ${formatThreadSnapshot(current)} ${detail}`.trim();
        this.pushTrace(entry);
        Logger.verbose(LogCategory.THREAD, `[ASYNC-SCHED] ${entry}`);
    }

    getAsyncRestoreTrace(): string[] {
        return this.asyncRestoreTrace.map((e) => this.formatTraceEntry(e));
    }

    private dumpSchedulerAsyncState(source: string, cpu: V86Cpu | null, kind?: ThunkBoundaryKind, detail: string = '', level: 'warn' | 'error' = 'error'): void {
        const current = this.getCurrentThread();
        const live = cpu
            ? `liveEip=${hx(cpuViews(cpu).instructionPointer[0])},liveEsp=${hx(cpuViews(cpu).reg32[4])}`
            : 'live=?';
        const message =
            `[ASYNC-SCHED-DUMP] source=${source},boundary=${boundaryKindName(kind)},${live},` +
            `${formatThreadSnapshot(current)},detail=${detail},pending=${formatPendingAsyncRestoreQueue(this.process?.dispatcher)},` +
            `threads=${this.getDetailedThreadInfo()},traceTail=${this.asyncRestoreTrace.slice(-8).map((e) => this.formatTraceEntry(e)).join(' || ')}`;
        if (level === 'warn') Logger.warn(LogCategory.THREAD, message);
        else Logger.error(LogCategory.THREAD, message);
    }

    lazyFpuOwnerThreadId(): number | null {
        return this.fpuLiveOwnerThreadId;
    }

    getAsyncParkGeneration(threadId: number): number {
        return (this.threads.get(threadId)?.asyncParkGeneration ?? 0) >>> 0;
    }

    private consumeAsyncParkGeneration(threadId: number, generation: number, source: string, cpu?: V86Cpu | null): void {
        const thread = this.threads.get(threadId >>> 0);
        if (!thread) return;
        const expected = generation >>> 0;
        if ((thread.asyncParkGeneration >>> 0) !== expected) return;
        thread.asyncParkGeneration = (((expected + 1) >>> 0) || 1) >>> 0;
        this.traceAsyncRestore(source, cpu ?? null,
            `consume T${threadId}/g${expected}->g${thread.asyncParkGeneration >>> 0}`);
    }

    isMainThread(threadId: number): boolean {
        return threadId === this.mainThreadId || (this.mainThreadId === 0 && threadId === 1);
    }

    validateAsyncRestoreTarget(args: {
        threadId: number;
        asyncParkGeneration: number;
        returnAddr: number;
        newEsp: number;
        source: string;
        completionName?: string;
        functionId?: number;
        cleanupBytes?: number;
    }): { ok: boolean; reason?: string } {
        const thread = this.threads.get(args.threadId >>> 0);
        if (!thread) return { ok: false, reason: `missing-thread T${args.threadId}` };
        if (thread.state === ThreadState.TERMINATED) return { ok: false, reason: `terminated-thread T${thread.id}` };

        const expectedGen = args.asyncParkGeneration >>> 0;
        const actualGen = thread.asyncParkGeneration >>> 0;
        if (expectedGen !== actualGen) {
            return { ok: false, reason: `stale-generation expected=${expectedGen} actual=${actualGen} T${thread.id}` };
        }

        const returnAddr = args.returnAddr >>> 0;
        if (!this.isValidEipForRestore(returnAddr)) {
            return { ok: false, reason: `invalid-returnAddr ${hx(returnAddr)} T${thread.id}` };
        }

        const newEsp = args.newEsp >>> 0;
        if ((newEsp & 3) !== 0) {
            return { ok: false, reason: `unaligned-newEsp ${hx(newEsp)} T${thread.id}` };
        }

        // ESP need not stay inside the thread's *registered* stack: guests run on
        // alternate stacks (fibers, VM/coroutine stacks, the Watcom runtime stack)
        // carved from their own heap and switch ESP to them. Validate against
        // committed writable memory instead — a real wild ESP (Re-Volt 0x3f6418f8)
        // lands in unmapped/RO memory and is still rejected.
        if (!this.isEspInWritableMemory(newEsp)) {
            const lo = thread.stackBase >>> 0;
            const hi = thread.stackTop >>> 0;
            return {
                ok: false,
                reason: `newEsp-not-writable ${hx(newEsp)} stack=[${hx(lo)},${hx(hi)}) T${thread.id}`,
            };
        }

        return { ok: true };
    }

    // A plausible stack pointer points into committed writable guest memory. The
    // registered thread stack is only a sub-range of that (guests switch stacks).
    // No address space (very early boot) → don't block.
    private isEspInWritableMemory(esp: number): boolean {
        const as = this.process?.addressSpace;
        if (!as) return true;
        return as.validateRange(esp >>> 0, 4, "rw");
    }

    rejectAsyncRestore(threadId: number, reason: string, source: string, cpu?: V86Cpu | null, detail: string = ''): void {
        const thread = this.threads.get(threadId >>> 0) ?? null;
        this.traceAsyncRestore(source, cpu ?? null, `reject T${threadId} reason=${reason} ${detail}`);
        this.dumpSchedulerAsyncState(source, cpu ?? null, undefined, `reject T${threadId}: ${reason} ${detail}`, 'error');

        if (!thread) return;
        if (reason.startsWith('stale-generation') || reason.startsWith('terminated-thread')) return;
        if (thread.waitInfo?.reason !== WaitReason.ASYNC_THUNK && thread.state !== ThreadState.RUNNING) return;

        if (this.isMainThread(thread.id)) {
            this.reportFatalGuard(0x4101, thread.id, thread.id);
            return;
        }

        Logger.error(LogCategory.THREAD,
            `ASYNC_RESTORE_REJECT: terminating worker T${thread.id} after invalid async restore (${reason})`);
        this.terminateThread(thread.id, 0xC0000005);
        if (this.currentThreadId === thread.id) this.requestSwitch();
    }

    getApcTelemetry(): { pendingApcTotal: number; pendingApcByCurrent: number; apcDispatchOnResume: number; pendingApcTargetThreadId: number } {
        const cur = this.getCurrentThread();
        return {
            pendingApcTotal: 0,
            pendingApcByCurrent: cur ? cur.apcQueue.length : 0,
            apcDispatchOnResume: 0,
            pendingApcTargetThreadId: 0,
        };
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Internal Helpers
    // ═══════════════════════════════════════════════════════════════════════

    getCurrentThread(): Thread | null {
        if (this.currentThreadId === null) return null;
        return this.threads.get(this.currentThreadId) ?? null;
    }

    /** Read-only wait diagnosis for the freeze watchdog — see scheduler-diagnostics.ts. */
    diagnoseWaiters(): Array<{ id: number; reason: string; handles: string[]; satisfiable: boolean; result: number }> {
        return diagnoseWaitersDiag(this.threads, this.syncObjects);
    }

    private blockThread(
        thread: Thread, reason: WaitReason, handles: number[],
        waitAll: boolean, timeoutMs: number | null,
        alertable: boolean, csAddress: number, context: CpuContext,
        srwWantExclusive = false,
        boolReturn = false,
        cvReacquireCs = false,
        messageWakeResult?: number,
        onWake?: WaitCompletion,
        pendingEax?: number,
    ): void {
        // Create timeout timer if needed
        let timerId = 0;
        if (timeoutMs !== null) {
            timerId = this.timerWheel.add(timeoutMs, false, TimerKind.SLEEP_TIMEOUT, thread.id, this.timeService.nowMs());
        }

        const waitInfo: WaitInfo = {
            reason, handles, waitAll,
            timeoutTimerId: timerId,
            alertable, csAddress,
            srwWantExclusive,
            boolReturn: boolReturn || undefined,
            cvReacquireCs: cvReacquireCs || undefined,
            messageWakeResult,
            onWake,
            pendingEax,
        };

        this.transitionTo(thread, ThreadState.WAITING, waitInfo, context);
        this.waitEngine.registerWait(thread);

        // ── Lost-wakeup guard (auto-reset event SetEvent/Wait race) ─────────────────
        // The caller pre-checked the wait (checkWait) and found it not ready, THEN we
        // registered. In the window between those two steps EVT_HAS_WAITERS was not yet
        // set, so a SetEvent arriving there is handled entirely in WASM (hypercall.rs
        // handle_set_event latches EVT_SIGNALED and returns true — no JS fall-through,
        // hence no wake). Now that registerWait has set EVT_HAS_WAITERS (so every FUTURE
        // SetEvent falls through to JS), re-evaluate ONCE: checkWait reads the live WASM
        // mirror (_getEventState → readEventMirrorState), so it sees that latched signal.
        // If satisfied, consume + wake instead of blocking forever on an already-signalled
        // object. Same primitives as wakeWaitingThreadsForHandle, so consume/CS-ownership
        // semantics are identical. SLEEP/MESSAGE waits carry no handles → skipped.
        if (handles.length > 0 &&
            reason !== WaitReason.SLEEP && reason !== WaitReason.MESSAGE) {
            const recheck = this.syncObjects.tryWait(
                handles, waitAll, thread.id, (tid) => this.threads.get(tid) ?? null);
            if (recheck.ready) {
                this.wakeThread(thread, recheck.result);
            }
        }
    }

    private onWaitTimeout(tid: number): void {
        const t = this.threads.get(tid);
        if (t && t.state === ThreadState.WAITING) {
            const wakeResult = t.waitInfo?.reason === WaitReason.SLEEP ? 0 : WAIT_TIMEOUT;
            this.wakeThread(t, wakeResult);
        }
    }

    /** A woken thread whose lock is contended stays WAITING, re-registered on the lock's
     *  wait event; the eventual release wakes it again. `pendingEax` preserves a CV BOOL
     *  result across the second wait. */
    private requeueForLock(thread: Thread, kind: ConditionLock, lockPtr: number, exclusive: boolean, pendingEax?: number): void {
        this.waitEngine.unregisterWait(thread);
        thread.waitInfo = {
            reason: kind,
            handles: [this.lockWaitEvent(kind, lockPtr)],
            waitAll: false,
            timeoutTimerId: 0,
            alertable: false,
            csAddress: lockPtr,
            srwWantExclusive: exclusive,
            pendingEax: pendingEax ?? thread.waitInfo?.pendingEax,
        };
        this.waitEngine.registerWait(thread);
        Logger.verbose(LogCategory.THREAD,
            `wakeThread: ${WAIT_REASON_NAMES[kind]} contended on wake — T${thread.id} requeued on lock=0x${lockPtr.toString(16)} (exclusive=${exclusive})`);
    }

    private wakeThread(thread: Thread, result: number): void {
        if (!thread.context) {
            Logger.error(LogCategory.THREAD, `wakeThread: T${thread.id} has no context`);
            return;
        }
        const increment = this.unwaitIncrement(thread.waitInfo, result);

        // Cancel timeout timer
        if (thread.waitInfo?.timeoutTimerId) {
            this.timerWheel.cancel(thread.waitInfo.timeoutTimerId);
        }

        // Transfer CS ownership BEFORE unregistering wait
        const reason = thread.waitInfo?.reason;
        if (reason === WaitReason.CRITICAL_SECTION && thread.waitInfo?.csAddress) {
            this.takeCriticalSection(thread.waitInfo.csAddress, thread.id);
            if (thread.waitInfo.pendingEax !== undefined) result = thread.waitInfo.pendingEax;
        } else if (reason === WaitReason.SRW_LOCK && thread.waitInfo?.csAddress) {
            const lockPtr = thread.waitInfo.csAddress;
            const exclusive = thread.waitInfo.srwWantExclusive;
            if (!acquireSrwLockOrQueue(lockPtr, exclusive)) {
                this.requeueForLock(thread, reason, lockPtr, exclusive);
                return;
            }
            if (thread.waitInfo.pendingEax !== undefined) result = thread.waitInfo.pendingEax;
        } else if (thread.waitInfo?.boolReturn) {
            // SleepConditionVariable* returns only WITH its lock re-taken: under contention the
            // CV wake turns into a wait for the lock, carrying the BOOL.
            const { csAddress: lockPtr, srwWantExclusive: exclusive, cvReacquireCs } = thread.waitInfo;
            const kind = cvReacquireCs ? WaitReason.CRITICAL_SECTION : WaitReason.SRW_LOCK;
            if (result !== WAIT_OBJECT_0) this.setThreadLastError(thread, ERROR_TIMEOUT);
            result = result === WAIT_OBJECT_0 ? 1 : 0;
            if (!this.retakeLock(kind, lockPtr, exclusive, thread.id)) {
                this.requeueForLock(thread, kind, lockPtr, exclusive, result);
                return;
            }
        }

        const onWake = thread.waitInfo?.onWake;
        if (onWake) {
            const done = completeWait(onWake, result);
            result = done.value;
            if (done.lastError !== undefined) this.setThreadLastError(thread, done.lastError);
        }

        // Unregister from wait engine
        this.waitEngine.unregisterWait(thread);

        // Set return value
        thread.context.eax = result >>> 0;
        this.applyUnwaitBoost(thread, increment);

        // A suspended thread's wait is satisfied exactly like anyone else's — it just does not
        // get to run yet. Park it in SUSPENDED with the result already in EAX; the last
        // ResumeThread releases it to READY. Nothing became runnable, so no switch is requested.
        if (thread.suspendCount > 0) {
            this.suspendWaitStats.wakeWhileSuspended++;
            this.transitionTo(thread, ThreadState.SUSPENDED, null, thread.context);
            Logger.verbose(LogCategory.THREAD,
                `wakeThread: T${thread.id} ${reason !== undefined ? WAIT_REASON_NAMES[reason] : '?'} satisfied while suspended ` +
                `(count=${thread.suspendCount}) -> SUSPENDED, result=0x${result.toString(16)}`);
            return;
        }

        this.transitionTo(thread, ThreadState.READY, null, thread.context);

        Logger.verbose(LogCategory.THREAD,
            `wakeThread: T${thread.id} ${reason !== undefined ? WAIT_REASON_NAMES[reason] : '?'} -> READY, result=0x${result.toString(16)}`);

        if (this.currentThreadId !== null && this.currentThreadId !== thread.id &&
            !(globalThis as { __noWakePreempt?: boolean }).__noWakePreempt) {
            this.requestPreempt(thread);
        }
        // If the worker is parked in a setTimeout idle-yield (all threads were blocked)
        // and this wake came from a host-event callback — event/mutex/semaphore signal,
        // thread-exit waiter wake, overlapped-I/O completion — none of which otherwise
        // kick the run loop, resume promptly instead of waiting out the ~50 ms idle timer.
        // No-op when v86 is running or a resume is already in flight (guarded internally).
        this.wakeEarlyFromIdleYield();
    }

    private wakeWaitingThreadsForHandle(triggerHandle: number): void {
        const aliases = this.syncObjects.getEventAliases(triggerHandle);
        const waiterIds = aliases.length > 1
            ? [...new Set(aliases.flatMap(handle => this.waitEngine.getHandleWaiters(handle)))]
            : this.waitEngine.getHandleWaiters(triggerHandle);
        for (const threadId of waiterIds) {
            const thread = this.threads.get(threadId);
            if (!thread || thread.state !== ThreadState.WAITING || !thread.waitInfo) continue;
            if (thread.waitInfo.reason === WaitReason.SLEEP) continue;
            // A suspended waiter cannot act on the signal, and these decisions CONSUME it
            // (auto-reset event, semaphore count, mutex, CS lock semaphore). NT unlinks a
            // suspended thread's wait block for exactly that reason, so the signal reaches a
            // waiter that can use it; the last ResumeThread re-evaluates instead.
            if (thread.suspendCount > 0) { this.suspendWaitStats.skippedSuspendedWaiter++; continue; }

            const decision = this.syncObjects.tryWait(
                thread.waitInfo.handles, thread.waitInfo.waitAll, thread.id,
                (tid) => this.threads.get(tid) ?? null
            );

            if (decision.ready) {
                this.wakeThread(thread, decision.result);
                if (decision.consumeAutoReset.length > 0) break;
            }
        }
    }

    private transitionTo(thread: Thread, newState: ThreadState, waitInfo: WaitInfo | null, context: CpuContext | null): { success: boolean; error?: string } {
        if (!isValidTransition(thread.state, newState)) {
            const err = `Invalid transition: T${thread.id} ${THREAD_STATE_NAMES[thread.state]} -> ${THREAD_STATE_NAMES[newState]}`;
            Logger.error(LogCategory.THREAD, err);
            return { success: false, error: err };
        }

        const oldState = thread.state;
        if (context) this.ensureContextHasFpuSimdState(thread, context);

        // Remove from run queue if leaving READY
        if (oldState === ThreadState.READY && newState !== ThreadState.READY) {
            this.removeFromRunQueue(thread.id);
        }

        this.setThreadState(thread, newState);
        thread.waitInfo = waitInfo;

        if (newState === ThreadState.WAITING || newState === ThreadState.TERMINATED) {
            this.bootstrapUntilFirstWait.delete(thread.id);
            this.bootstrapRan.delete(thread.id);
        }
        if (newState === ThreadState.TERMINATED && this.fpuLiveOwnerThreadId === thread.id) {
            this.fpuLiveOwnerThreadId = null;
        }

        if (newState === ThreadState.RUNNING) {
            thread.context = null; // Context is in CPU now
            this.currentThreadId = thread.id;
            // Async wake and ordinary switches publish the same owner metadata.
            if (hypercallDataManager.isInitialized()) {
                hypercallDataManager.syncThreadData(
                    thread.id, this.tebLastError(thread) ?? thread.lastError, thread.tebAddress);
            }
        } else if (context) {
            thread.context = context;
        }

        // Add to run queue if becoming READY
        if (newState === ThreadState.READY) this.enqueueReady(thread.id);

        return { success: true };
    }

    /**
     * The single place `thread.state` is ever assigned. Asserts the transition is
     * legal (isValidTransition) and logs a loud error on violation, but still
     * performs the write so behavior matches a raw `thread.state =` assignment.
     * transitionTo() delegates its post-validation write here too, so every
     * state change flows through one validated chokepoint — the
     * state-machine invariant is enforced by code, not discipline
     * (tools/tests/scheduler-state-machine.test.ts).
     *
     * Paths that bypass transitionTo (suspend/resume/terminate) do so to manage
     * their own side effects (runQueue/context/wait teardown) — they still route
     * the state write through here for validation.
     */
    private setThreadState(thread: Thread, newState: ThreadState): void {
        // SetLastError can execute entirely in WASM. Save its live value before
        // any park/suspend relinquishes CPU ownership, including blocking waits.
        if (thread.state === ThreadState.RUNNING && newState !== ThreadState.RUNNING &&
            thread.id === this.currentThreadId && hypercallDataManager.isInitialized()) {
            thread.lastError = this.tebLastError(thread) ?? hypercallDataManager.readLastError();
        }
        if (!isValidTransition(thread.state, newState)) {
            Logger.error(LogCategory.THREAD,
                `Illegal state write: T${thread.id} ${THREAD_STATE_NAMES[thread.state]} -> ${THREAD_STATE_NAMES[newState]}`);
        }
        if (newState === ThreadState.READY) {
            if (thread.state !== ThreadState.READY) thread.readySinceMs = this.timeService.nowMs();
        } else {
            thread.readySinceMs = undefined;
            // A boost lasts one quantum of running; a thread that blocks gives the rest up.
            if (newState !== ThreadState.RUNNING) {
                thread.starvationBoostInsns = undefined;
                thread.quantumUsedInsns = thread.quantumUsedMs = undefined;
            }
        }
        thread.state = newState;
    }

    /** Runnable ⇔ READY *and* not suspended. suspendCount is the authority on whether a
     *  thread may execute — state alone is not, now that a suspended thread can sit in
     *  WAITING with a live wait (see suspendThread). */
    private isRunnable(t: Thread | undefined): t is Thread {
        return !!t && t.state === ThreadState.READY && t.suspendCount === 0 && t !== this.away;
    }

    private bootstrapPreferenceSpent(t: Thread, cpu: V86Cpu): boolean {
        const wallQuantum = (cpu as V86Cpu & { wallClockQuantumMs?: number } | undefined)?.wallClockQuantumMs;
        const ran = this.bootstrapRan.get(t.id) ?? [0, 0];
        if (wallQuantum !== undefined) return ran[0] >= BOOTSTRAP_PREFERENCE_QUANTA * wallQuantum;
        const budget = BOOTSTRAP_PREFERENCE_QUANTA * this.config.minQuantumMs * TARGET_INSN_PER_MS;
        return ran[1] >= budget;
    }

    private pickNextRunnable(excludeId: number | undefined, cpu: V86Cpu): Thread | null {
        if (this.runQueue.length === 0) return null;

        const floor = this.dispatchFloor;
        // Bootstrap threads must reach their first wait before the creator can monopolize CPU
        // during a long initialization thunk.
        for (const id of this.bootstrapUntilFirstWait) {
            if (id !== excludeId) {
                const t = this.threads.get(id);
                if (t && this.bootstrapPreferenceSpent(t, cpu)) {
                    this.bootstrapUntilFirstWait.delete(id);
                    this.bootstrapRan.delete(id);
                    continue;
                }
                if (this.isRunnable(t) && this.effectivePriority(t) >= floor) return t;
            }
        }

        // Prefer a different thread than excludeId: the highest priority, FIFO among equals.
        // NT dispatches a readied TIME_CRITICAL audio thread ahead of the normal-priority
        // threads queued before it; a latency-sensitive pump depends on exactly that.
        const byPriority = !(globalThis as { __noPriorityPick?: boolean }).__noPriorityPick;
        let best: Thread | null = null;
        for (let i = 0; i < this.runQueue.length; i++) {
            const id = this.runQueue[i];
            if (id !== excludeId) {
                const t = this.threads.get(id);
                if (!this.isRunnable(t) || this.effectivePriority(t) < floor) continue;
                if (!byPriority) return t;
                if (!best || this.effectivePriority(t) > this.effectivePriority(best)) best = t;
            }
        }
        if (best) return best;

        // No different thread — return any ready thread
        for (let i = 0; i < this.runQueue.length; i++) {
            const t = this.threads.get(this.runQueue[i]);
            if (this.isRunnable(t)) return t;
        }

        return null;
    }

    private removeFromRunQueue(threadId: number): void {
        const idx = this.runQueue.indexOf(threadId);
        if (idx < 0) return;
        this.runQueue.splice(idx, 1);
        this.publishRunnablePeers();
    }

    /** Queues a READY thread once; `first` moves it to the head. */
    private enqueueReady(threadId: number, first = false): void {
        if (this.assigned.includes(threadId) && this.offerToSecondProcessor(threadId)) return;
        this.queueReady(threadId, first);
    }

    private queueReady(threadId: number, first: boolean): void {
        if (first) this.removeFromRunQueue(threadId);
        else if (this.runQueue.includes(threadId)) return;
        if (first) this.runQueue.unshift(threadId); else this.runQueue.push(threadId);
        this.publishRunnablePeers();
    }

    /** The WASM Sleep(0) handler answers without a yield while this says nobody is ready. */
    private publishRunnablePeers(): void {
        hypercallDataManager.updateRunnablePeersFlag(this.runQueue.length > 0);
    }

    hasOtherRunnableThreads(excludeId: number): boolean {
        for (const t of this.threads.values()) {
            if (t.id === excludeId || t === this.away) continue;
            if (t.state === ThreadState.READY || t.state === ThreadState.RUNNING) return true;
        }
        return false;
    }

    private resolveHandles(handles: number[], thread: Thread): number[] {
        return handles.map(h => h === 0xFFFFFFFE ? thread.handle : h);
    }

    private resolveHandle(handle: number): number {
        if (handle === 0xFFFFFFFE) {
            const t = this.getCurrentThread();
            return t ? t.handle : handle;
        }
        return handle;
    }

    /** A thread is named by what the handle refers to NOW, never by the value its creation
     *  handle once had: a closed handle's value can come back for any other object. The
     *  current-thread pseudo handle needs no handle table entry at all. */
    threadFromHandle(handle: number): Thread | null {
        const h = handle >>> 0;
        if (h === 0xFFFFFFFE) return this.getCurrentThread();
        const kobj = this.resourceProvider.getKernelObject(h) as KernelThreadObject | null;
        return kobj?.kind === 'thread' ? this.threads.get(kobj.threadId) ?? null : null;
    }

    private computeYieldMs(requestedMs: number, maxMs = 50): number {
        const nextTimer = this.timerWheel.nextFireIn(this.timeService.nowMs());
        if (nextTimer < Infinity) return Math.min(nextTimer, maxMs);
        return Math.min(requestedMs, maxMs);
    }

    detectDeadlock(): void {
        const now = performance.now();
        if (now - this.lastDeadlockCheckMs < 2000) return;
        this.lastDeadlockCheckMs = now;

        detectDeadlockDiag({
            threads: this.threads,
            mem: this.process?.getCurrentMemory(),
            hasPendingAsyncRestores: this.onHasPendingAsyncRestores,
            timerActiveCount: this.timerWheel.activeCount,
            wakeThread: (thread, result) => this.wakeThread(thread, result),
        });
    }

    private updateMultiThreadMode(): void {
        let alive = 0;
        for (const t of this.threads.values()) {
            if (t.state !== ThreadState.TERMINATED) alive++;
        }
        preemptionManager.setMultiThread(alive > 1);
    }

    // The yield in flight, read back by resumeFromYield. One resume function for every
    // yield rather than a closure per call: yields run thousands of times a second, and a
    // closure each is steady garbage for the worker's GC.
    private yieldCpu: V86Cpu | null = null;
    private yieldMs = 0;
    private yieldStartMs = 0;
    private yieldSourceName = "req";
    private yieldEngine: any = null;

    private yieldToHost(cpu: V86Cpu, ms: number, source?: string): void {
        if (ms <= 0) return;
        // The thread on the second processor may ask for something at any moment.
        if (this.away) ms = Math.min(ms, 1);
        const yieldSource = source ?? this.pendingYieldSource;
        this.pendingYieldSource = "req";
        this.accumThreadCpu();
        this.intentionalYield = true;
        const yieldStartMs = performance.now();
        // Use the INNER engine, not the V86 starter wrapper: starter.stop() registers a
        // one-shot "emulator-stopped" bus listener per call, and on the short-yield path
        // resume()/run() lands before do_tick processes the stop — the event never fires
        // and the listener leaks. Millions of spin-loop yields → a multi-million listener
        // list → the first real emulator-stop iterates it with O(n) unregisters (O(n²))
        // and wedges the worker. engine.stop() just sets the stopping flag.
        const starter = this.process?.v86;
        const v86 = starter?.v86 ?? starter;
        if (v86?.stop) v86.stop();

        this.yieldCpu = cpu;
        this.yieldMs = ms;
        this.yieldStartMs = yieldStartMs;
        this.yieldSourceName = yieldSource;
        this.yieldEngine = v86;
        const resume = this.resumeFromYield;

        // Very short yields (≤1ms) go out as a host task, which has no 4ms
        // setTimeout floor (see postHostTask).
        if (ms <= 1 && !this.yieldPortResolve) {
            this.yieldPortResolve = resume;
            postHostTask(this.onYieldTask);
        } else {
            // Track the timer + resume so an async-thunk completion (which queues a
            // restore that makes a thread runnable) can resume immediately instead of
            // sleeping out the full idle interval — see wakeEarlyFromIdleYield().
            // Clear any prior in-flight timer first so its handle isn't leaked (the
            // v86.stop() window can re-enter yieldToHost before the first resume fires).
            if (this.idleYieldTimer !== null) clearTimeout(this.idleYieldTimer);
            this.idleYieldResume = resume;
            this.idleYieldTimer = setTimeout(this.onIdleYieldTimer, ms);
        }
    }

    private readonly onIdleYieldTimer = (): void => {
        this.idleYieldTimer = null;
        this.idleYieldResume = null;
        this.resumeFromYield();
    };

    private readonly resumeFromYield = (): void => {
        const cpu = this.yieldCpu!;
        const ms = this.yieldMs;
        const yieldStartMs = this.yieldStartMs;
        const yieldSource = this.yieldSourceName;
        const v86 = this.yieldEngine;
        if (this.idleYieldResumeActive) {
            this.traceAsyncRestore("wakeEarlyFromIdleYield", cpu, "resume re-entry suppressed");
            return;
        }
        this.idleYieldResumeActive = true;
        // Clear the yield flag BEFORE the diagnostics below (which could throw). If
        // intentionalYield stayed true, the startScheduler restart backstop (gated on
        // !intentionalYield) and the heartbeat "v86 not running" warn are permanently
        // disabled → silent hang. A reYield re-sets it via the nested yieldToHost.
        const yielded = this.intentionalYield;
        this.intentionalYield = false;
        const actual = performance.now() - yieldStartMs;
        try {
            // A second yield's resume can find the engine already running again.
            this.accumThreadCpu(yielded ? false : undefined);
            // A pause taken during the yield owns the CPU and resumeEmulator restarts it.
            // The engine was not running, so the pause had nothing to stop: restarting it
            // here runs the guest while paused.
            if (System.getInstance().isPaused) return;
            frameVarianceDiagnostics.recordIdleTime('yield', actual);
            this.recordYield(yieldSource, actual, ms);
            // Drain pending async restores BEFORE restarting v86. Without this,
            // v86 resumes at spinLoopAddress and spins for a full quantum
            // (~5 ms / 500K cycles) until tick_hooks_after eventually fires.
            // Applying here moves EIP to returnAddr so resume is productive.
            if (this.onPollAsyncRestores) {
                // May need multiple passes if several restores queued for current thread.
                // Cap the loop to avoid any unexpected reentry.
                for (let i = 0; i < 8; i++) {
                    if (!this.onPollAsyncRestores(cpu, "yieldToHost.resume")) break;
                }
            }
            // Time passes while the CPU idles: a thread asleep beside one parked in an
            // async wait (a Present held for vsync) must still wake on its deadline.
            // The host setInterval pump is clamped to ~4ms, which alone would hold
            // every Sleep(1) until the parked thread returns.
            if (!(globalThis as { __noYieldResumePoll?: boolean }).__noYieldResumePoll) {
                this.pollTimeouts();
            }
            this.serveWhileIdle(cpu);
            // If after draining the current thread is still WAITING and no
            // other thread can run, re-yield instead of restarting v86 — its
            // only runnable target would be the spin loop. Each iteration is
            // scheduled via setTimeout or a host task (a macrotask), so this
            // cannot blow the stack.
            const current = this.getCurrentThread();
            if (current && this.leftMainCpu(current) && this.runQueue.length === 0) {
                // Clamp to ≥1: a 0 from computeYieldMs (overdue timer) would make the
                // nested yieldToHost early-return with v86 stopped and NO resume scheduled.
                this.yieldToHost(cpu, Math.max(1, this.computeYieldMs(4)), "reYield");
                return;
            }
            if (v86?.run && !System.getInstance().isExiting) v86.run();
        } finally {
            this.idleYieldResumeActive = false;
        }
    };

    /**
     * Resume an in-flight setTimeout-based idle yield (e.g. "allBlocked") right now.
     *
     * When every thread is blocked the scheduler parks the worker in a yieldToHost
     * setTimeout that computeYieldMs caps at ~50ms (the next guest timer). But an
     * async thunk (e.g. a video-decode wait) can complete at any moment and queue a
     * restore that makes a thread runnable; without this, that completion waits out
     * the full ~50ms timer (observed on a Smacker-driven menu: ~95% of wall-clock
     * stuck in ~50ms allBlocked yields → single-digit FPS). The dispatcher's
     * async-completion path calls this so the worker resumes within a microtask of
     * the Promise resolving.
     * No-op (returns false) for the sub-ms host-task fast path, which already resumes
     * in ~0.1ms, or when no setTimeout yield is in flight.
     */
    wakeEarlyFromIdleYield(): boolean {
        if (this.idleYieldTimer === null || !this.idleYieldResume) return false;
        if (this.idleYieldResumeActive) {
            this.traceAsyncRestore("wakeEarlyFromIdleYield", null, "early wake ignored: resume active");
            return false;
        }
        const resume = this.idleYieldResume;
        clearTimeout(this.idleYieldTimer);
        this.idleYieldTimer = null;
        this.idleYieldResume = null;
        this.traceAsyncRestore("wakeEarlyFromIdleYield", null, "early wake resume");
        resume();
        return true;
    }

    private releaseAllCriticalSectionsForThread(threadId: number): void {
        const mem = this.process?.getCurrentMemory();
        if (!mem) return;

        // Candidates come from BOTH maps: criticalSectionOwners only sees JS-path
        // acquisitions — the WASM EnterCriticalSection fast path writes ownership
        // straight into guest memory. csLockSemaphores tracks every CS that ever
        // had contention (the only ones that can have parked waiters), so sweeping
        // it by guest-memory owner catches WASM-acquired CSes too. Missing one
        // leaves a waiter parked forever on a dead thread's CS (boot deadlock).
        const candidates = new Set<number>();
        for (const [addr, ownerId] of this.criticalSectionOwners) {
            if (ownerId === threadId) candidates.add(addr);
        }
        for (const addr of this.csLockSemaphores.keys()) candidates.add(addr);

        for (const addr of candidates) {
            if (addr + 24 > mem.length) continue;

            const memOwner = Mem.readUint32((addr + 12) >>> 0);
            if (memOwner !== null && memOwner === threadId) {
                const lockSem = Mem.readUint32((addr + 16) >>> 0) ?? 0;
                const hasWaiters = lockSem !== 0 && this.hasWaitersForHandle(lockSem);
                if (hasWaiters) {
                    // Active waiters — keep locked. wakeThread handles ownership transfer.
                    Mem.writeUint32((addr + 8) >>> 0, 0);
                    this.clearCriticalSectionOwner(addr, threadId);
                    this.setEvent(lockSem);
                    Logger.warn(LogCategory.THREAD,
                        `releaseAllCriticalSectionsForThread: T${threadId} died owning CS 0x${addr.toString(16)} — transferred to waiter`);
                } else {
                    // No waiters — fully release
                    Mem.writeUint32((addr + 4) >>> 0, 0xffffffff);
                    Mem.writeUint32((addr + 8) >>> 0, 0);
                    Mem.writeUint32((addr + 12) >>> 0, 0);
                    this.clearCriticalSectionOwner(addr, threadId);
                }
            }
        }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Initialization Helpers
    // ═══════════════════════════════════════════════════════════════════════

    private ensureMainThread(): void {
        if (!this.process) return;
        if (this.currentThreadId !== null && this.threads.has(this.currentThreadId)) return;

        const cpu = this.getCpu();
        if (!cpu) return;

        const threadId = this.nextThreadId++;
        const handle = this.resourceProvider.registerKernelObject({
            kind: 'thread', threadId,
        } as KernelThreadObject);

        const stackBase = this.mainStackBase || 0;
        const stackSize = this.mainStackTop > 0 ? this.mainStackTop - stackBase : 0;
        const stackTop = this.mainStackTop || readEsp(cpu);

        let tebAddress = 0;
        if (this.process.memory && stackTop > 0) {
            tebAddress = this.tebManager.allocateTeb(threadId, stackBase, stackTop, this.process.memory);
            if (tebAddress > 0) {
                setFsBase(cpu, tebAddress);
            }
        }

        const thread: Thread = {
            id: threadId, handle,
            state: ThreadState.RUNNING,
            kernelObject: this.resourceProvider.getKernelObject(handle) as KernelThreadObject,
            context: null,
            stackBase, stackSize, stackTop,
            startAddress: readEip(cpu),
            parameter: 0,
            waitInfo: null, exitCode: null,
            tlsValues: new Map(), lastError: 0,
            suspendCount: 0, priority: 0,
            lastSwitchTime: performance.now(),
            lastSwitchInsn: readRetiredInsns(cpu),
            tebAddress, kernelPinCount: 0,
            apcQueue: [],
            quitPosted: false, quitExitCode: 0,
            asyncParkGeneration: 0,
            // The initial process thread gets no DLL_THREAD_ATTACH but owes DLL_THREAD_DETACH
            // if it ends with ExitThread while the process lives on.
            dllNotify: DllNotifyPhase.RUNNING,
        };

        this.threads.set(threadId, thread);
        this.stackSpanIndex = null;
        this.currentThreadId = threadId;
        this.mainThreadId = threadId;

        // Initialize implicit TLS data for the main thread.
        // PE loader recorded TLS entries during loading, but the TLS array may have
        // been recreated since then (ensureMainThread creates a fresh TEB/TLS array).
        {
            const mem = this.process.getCurrentMemory();
            if (mem && mem.length > 0) {
                this.initImplicitTlsForThread(threadId, thread, mem);
            } else {
                Logger.warn(LogCategory.THREAD, `ensureMainThread: cannot get memory for TLS init`);
            }
        }

        if (hypercallDataManager.isInitialized()) {
            hypercallDataManager.syncThreadData(threadId, 0, tebAddress);
        }

        Logger.log(LogCategory.THREAD, `Main thread initialized (id=${threadId}, TEB=0x${tebAddress.toString(16)})`);
    }

    private getCpu(): V86Cpu | null {
        if (!this.process) return null;
        return this.process.v86?.cpu || this.process.v86?.v86?.cpu;
    }

    /** Guest address that ends the calling thread with EAX as exit code (a start routine's return address). */
    getThreadExitStubAddress(): number {
        this.writeThreadExitStub();
        return this.threadExitStubAddr >>> 0;
    }

    private writeThreadExitStub(): void {
        if (!this.process) return;
        if (this.threadExitStubAddr === 0) {
            try {
                this.threadExitStubAddr = this.process.memory.alloc(this.threadExitStubSize, 'THUNK_CODE', 'rx') >>> 0;
            } catch (e) {
                Logger.error(LogCategory.THREAD, `Failed to allocate thread-exit stub: ${e}`);
                return;
            }
            Logger.log(LogCategory.THREAD, `Thread-exit stub allocated at 0x${this.threadExitStubAddr.toString(16)} (THUNK_CODE)`);
        }
        const mem = this.process.getCurrentMemory();
        if (this.threadExitStubAddr + this.threadExitStubSize > mem.length) return;

        let off = 0;
        mem[this.threadExitStubAddr + off++] = 0x50; // PUSH EAX
        mem[this.threadExitStubAddr + off++] = 0xB8; // MOV EAX, imm32
        mem[this.threadExitStubAddr + off++] = this.threadExitFunctionId & 0xFF;
        mem[this.threadExitStubAddr + off++] = (this.threadExitFunctionId >> 8) & 0xFF;
        mem[this.threadExitStubAddr + off++] = (this.threadExitFunctionId >> 16) & 0xFF;
        mem[this.threadExitStubAddr + off++] = (this.threadExitFunctionId >> 24) & 0xFF;
        mem[this.threadExitStubAddr + off++] = 0xBA; // MOV EDX, imm32
        mem[this.threadExitStubAddr + off++] = 0x77;
        mem[this.threadExitStubAddr + off++] = 0xB0;
        mem[this.threadExitStubAddr + off++] = 0x00;
        mem[this.threadExitStubAddr + off++] = 0x00;
        mem[this.threadExitStubAddr + off++] = 0xEF; // OUT DX, EAX
        while (off < this.threadExitStubSize) mem[this.threadExitStubAddr + off++] = 0x90; // NOP
        invalidateGuestCode(this.threadExitStubAddr, this.threadExitStubSize);
    }

    /** +0: enter a new thread's DLL_THREAD_ATTACH calls; +16: the last of them returns here. */
    private writeThreadStartStub(): void {
        if (!this.process) return;
        if (this.threadStartStubAddr === 0) {
            try {
                this.threadStartStubAddr = this.process.memory.alloc(Scheduler.THREAD_START_STUB_SIZE, 'THUNK_CODE', 'rx') >>> 0;
            } catch (e) {
                Logger.error(LogCategory.THREAD, `Failed to allocate thread-start stub: ${e}`);
                return;
            }
        }
        const mem = this.process.getCurrentMemory();
        const base = this.threadStartStubAddr;
        if (base + Scheduler.THREAD_START_STUB_SIZE > mem.length) return;
        const put = (at: number, id: number): void => {
            const b = [0xB8, id & 0xFF, (id >>> 8) & 0xFF, (id >>> 16) & 0xFF, (id >>> 24) & 0xFF,  // MOV EAX, id
                0xBA, 0x77, 0xB0, 0x00, 0x00,                                                    // MOV EDX, 0xB077
                0xEF];                                                                            // OUT DX, EAX
            for (let i = 0; i < 16; i++) mem[base + at + i] = i < b.length ? b[i]! : 0x90;
        };
        put(0, this.threadStartFunctionId);
        put(16, this.threadAttachedFunctionId);
        invalidateGuestCode(base, Scheduler.THREAD_START_STUB_SIZE);
    }
}
