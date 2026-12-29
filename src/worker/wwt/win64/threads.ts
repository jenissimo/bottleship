import { EmulatorConfig } from "../../core/emulator-config-manager";
import { ReadyQueue } from "../../core/scheduler/ready-queue";
import { SyncObjectManager } from "../../core/scheduler/sync-objects";
import { basePriority, isValidThreadPriority, NORMAL_PRIORITY_CLASS } from "../../core/scheduler/thread-priority";
import { TimerWheel } from "../../core/scheduler/timer-wheel";
import {
    INFINITE, THREAD_STATE_NAMES, ThreadState, TimerKind, WAIT_FAILED, WAIT_TIMEOUT, WaitReason, type KernelThreadObject, type WaitInfo,
} from "../../core/scheduler/types";
import { WaitEngine } from "../../core/scheduler/wait-engine";
import { TimeService } from "../../runtime/time";
import { PARKED, type GuestKernel } from "../../winapi/guest";
import { CRITICAL_SECTION_EXPORTS, takeCriticalSection } from "../../winapi/kernel32/critical-section";
import { CURRENT_THREAD, HANDLE_EXPORTS, standardHandles, type HandleGuest } from "../../winapi/kernel32/handles";
import { resetEvent, setEvent, SYNC_EXPORTS } from "../../winapi/kernel32/sync";
import { getTickCount, TIME_EXPORTS } from "../../winapi/kernel32/time";
import { WWT_WALL_QUANTUM_MS, wwtSliceMs } from "../wall-clock";
import type { Win64Call, Win64Handler } from "./abi";
import type { Win64Handles } from "./handles";
import type { Win64Context, Win64Machine } from "./machine";
import { WRITE } from "./memory";
import { defineShared } from "./shared";

const INVALID_HANDLE = 6, INVALID_PARAMETER = 87, FIRST_TID = 0x14;
const BACKGROUND_BEGIN = 0x10000, BACKGROUND_END = 0x20000;
const error = (c: Win64Call, code: number, result = 0) => {
    c.memory.set32(c.teb + 0x68n, code);
    return result;
};

interface Thread {
    readonly id: number;
    readonly context: Win64Context;
    /** What the thread's handles name. It outlives the thread. */
    readonly object: KernelThreadObject & { data: Thread };
    handle: number;
    suspended: number;
    state: ThreadState;
    priority: number;
    waitInfo: WaitInfo | null;
    remainingMs?: number;
    background?: boolean;
    timer?: number;
    notify?: (result: number) => void;
}

/** All native register blocks live in the same WWT memory. Switch only after Wasm has unwound. */
export class Win64Threads implements GuestKernel {
    private readonly threads = new Map<number, Thread>();
    private readonly ready = new ReadyQueue<Thread>(id => {
        const t = this.threads.get(id);
        return t?.state === ThreadState.READY && !t.suspended ? t : undefined;
    }, t => basePriority(NORMAL_PRIORITY_CLASS, t.priority)!);
    private readonly clock = TimeService.getInstance();
    private readonly timers = new TimerWheel();
    readonly syncObjects = new SyncObjectManager();
    private readonly waits = new WaitEngine();
    private readonly sectionOwners = new Map<number, number>();
    private readonly sectionEvents = new Map<number, number>();
    /** The running program as WinAPI behaviour shared with i386 sees it. */
    readonly guest: HandleGuest;
    private started = false;
    private continuation?: Thread;
    private quantumEnd = 0;
    private expiredWait = false;
    private tid = FIRST_TID + 4;
    private disposed = false;
    private asyncError?: Error;
    /** Runs while the thread can still be looked at. Not for the end of the process. */
    onExit?: (tid: number) => void;
    readonly stats = { created: 0, exited: 0, switches: 0, asyncCalls: 0, preemptions: 0, sleeps: 0, eventWaits: 0 };

    constructor(private readonly machine: Win64Machine, private readonly handles: Win64Handles,
        private readonly wake: () => void, private readonly wallNow = () => performance.now()) {
        const { imports, memory } = machine;
        this.guest = {
            memory, kernel: this, processors: 1, upper: 0, handles, standard: standardHandles(),
            park: work => {
                machine.suspendAsync(work);
                return PARKED;
            },
            fault(address, size) {
                memory.usable(address, size);
                return 0;
            },
            wait: (objects, all, ms, alertable) => this.wait(objects, all, ms, alertable),
            waitForSection: (section, event) => this.park(WaitReason.CRITICAL_SECTION, [event], false, INFINITE, false, section),
        };
        handles.threads = this;
        this.timers.bind(TimerKind.SLEEP_TIMEOUT, (tid, _arg, id) => {
            const t = this.threads.get(tid);
            if (!t || t.timer !== id) return;
            t.timer = undefined;
            if (t.notify) {
                this.expiredWait = true;
                t.notify(WAIT_TIMEOUT);
            } else this.makeReady(t);
        });
        const api = (name: string, fn: Win64Handler) => imports.define("kernel32.dll", name, fn);
        const getThread = (c: Win64Call) => {
            const handle = c.handle(0);
            return handle === CURRENT_THREAD ? this.current() : handles.data<Thread>(handle, "thread");
        };
        api("CreateThread", c => {
            this.current();
            const out = c.arg(5);
            if (out && !memory.valid(out, 4, WRITE)) return error(c, 998);
            if (c.u32(4) & ~0x10004) return error(c, 87);
            const tid = this.tid;
            let context: Win64Context;
            try { context = machine.createThread(tid, c.arg(2), c.arg(3), Number(c.arg(1)), !!(c.u32(4) & 0x10000)); }
            catch (e) { if (e instanceof RangeError) return error(c, 8); throw e; }
            this.tid += 4;
            const thread = this.add(context, (c.u32(4) >> 2) & 1);
            if (out) memory.set32(out, tid);
            return thread.handle = handles.add(thread.object);
        });
        api("ResumeThread", c => {
            const t = getThread(c);
            if (!t) return error(c, INVALID_HANDLE, INFINITE);
            const previous = t.suspended;
            if (previous) --t.suspended;
            if (!t.suspended && t.state === ThreadState.SUSPENDED) this.makeReady(t);
            return previous;
        });
        api("GetThreadPriority", c => getThread(c)?.priority ?? error(c, INVALID_HANDLE, 0x7fffffff));
        api("SetThreadPriority", c => {
            const priority = c.i32(1);
            if ((priority === BACKGROUND_BEGIN || priority === BACKGROUND_END) && EmulatorConfig.getInstance().osAtLeast(6, 0)) {
                const t = getThread(c);
                if (!t) return error(c, INVALID_HANDLE);
                if (t.context !== machine.activeContext) return error(c, INVALID_PARAMETER);
                const begin = priority === BACKGROUND_BEGIN;
                if (!!t.background === begin) return error(c, begin ? 400 : 401);
                t.background = begin;
                return 1;
            }
            if (!isValidThreadPriority(NORMAL_PRIORITY_CLASS, priority)) return error(c, INVALID_PARAMETER);
            const t = getThread(c);
            if (!t) return error(c, INVALID_HANDLE);
            t.priority = priority;
            return 1;
        });
        api("GetExitCodeThread", c => {
            const t = getThread(c);
            if (!t) return error(c, INVALID_HANDLE);
            memory.set32(c.arg(1), t.object.exitCode ?? 259);
            return 1;
        });
        api("ExitThread", c => machine.suspend({ kind: "thread-exit", exitCode: c.u32(0) }));
        defineShared(imports, "kernel32.dll", this.guest, {
            ...SYNC_EXPORTS, ...CRITICAL_SECTION_EXPORTS, ...TIME_EXPORTS, ...HANDLE_EXPORTS, SetEvent: ["h:u", setEvent], ResetEvent: ["h:u", resetEvent],
        });
        defineShared(imports, "winmm.dll", this.guest, { timeGetTime: [":u", getTickCount] });
    }

    /** Who waits for a message waits for the queue, not here. */
    wakeMessageWaiters(): void {}
    get handsSectionsOver(): boolean { return true; }
    setLastError(code: number): void { this.machine.memory.set32(this.machine.call.teb + 0x68n, code); }
    captureLastError(): (code: number) => void {
        const { machine } = this, { teb } = machine.call;
        return code => { machine.memory.set32(teb + 0x68n, code); };
    }
    getCurrentThreadId(): number { return this.machine.activeContext.tid; }
    isThreadAlive(id: number): boolean { return this.threads.has(id); }
    /** Ids are never given out twice, so one below the next that is not running has ended. */
    getThreadStateById(id: number) {
        const ended = id >= FIRST_TID && id < this.tid && id % 4 === 0;
        const state = this.threads.get(id)?.state ?? (ended ? ThreadState.TERMINATED : undefined);
        return state === undefined ? null : { state, stateName: THREAD_STATE_NAMES[state] };
    }
    reportFatalGuard(code: number, at = 0): void { throw new Error(`Win64 fatal guard 0x${code.toString(16)} at 0x${at.toString(16)}`); }

    createEvent(manualReset: boolean, initialState: boolean): number { return this.syncObjects.createEvent(manualReset, initialState); }
    setEvent(handle: number): boolean {
        if (this.disposed) return false;
        // An external producer (waveOut) can signal before a delayed host tick.
        this.timers.poll(this.clock.nowMs());
        return this.signalled(handle, this.syncObjects.setEvent(handle));
    }
    resetEvent(handle: number): boolean { return this.syncObjects.resetEvent(handle); }
    pulseEvent(handle: number): boolean { return this.setEvent(handle) && this.resetEvent(handle); }
    createMutex(owned: boolean): number { return this.syncObjects.createMutex(owned, this.getCurrentThreadId()); }
    releaseMutex(handle: number): boolean { return this.signalled(handle, this.syncObjects.releaseMutex(handle, this.getCurrentThreadId())); }
    createSemaphore(count: number, max: number): number { return this.syncObjects.createSemaphore(count, max); }
    releaseSemaphore(handle: number, count: number) {
        const result = this.syncObjects.releaseSemaphore(handle, count);
        this.signalled(handle, result.ok);
        return result;
    }
    hasWaitersForHandle(handle: number): boolean { return this.waitersOf(handle).length > 0; }

    registerCriticalSectionOwner(section: number, threadId: number): void { this.sectionOwners.set(section, threadId); }
    getCriticalSectionOwner(section: number): number | null { return this.sectionOwners.get(section) ?? null; }
    clearCriticalSectionOwner(section: number): boolean { return this.sectionOwners.delete(section); }
    registerCsLockSemaphore(section: number, event: number): void { this.sectionEvents.set(section, event); }
    unregisterCsLockSemaphore(section: number): void { this.sectionEvents.delete(section); }
    getCsLockSemaphore(section: number): number { return this.sectionEvents.get(section) ?? 0; }

    /** Who waits through any handle of the object that `handle` names. */
    private waitersOf(handle: number): number[] {
        return this.syncObjects.aliasesOf(handle).flatMap(alias => this.waits.getHandleWaiters(alias));
    }

    /** After a change of the object, completes the waits that it now satisfies. */
    private signalled(handle: number, changed = true): boolean {
        if (changed) this.completeWaits(this.waitersOf(handle));
        return changed;
    }

    private completeWaits(ids: Iterable<number>): void {
        for (const id of ids) {
            const t = this.threads.get(id);
            if (!t?.waitInfo) continue;
            const decision = this.syncObjects.tryWait(t.waitInfo.handles, t.waitInfo.waitAll, id, this.threadOf);
            if (decision.ready) t.notify!(decision.result);
        }
    }

    private readonly threadOf = (id: number) => this.threads.get(id) ?? null;

    private wait(handles: number[], all: boolean, ms: number, alertable: boolean): number {
        ++this.stats.eventWaits;
        const objects = handles.map(handle => handle === CURRENT_THREAD ? this.handleOf(this.current()) : handle);
        if (!this.syncObjects.validateHandles(objects)) {
            this.setLastError(INVALID_HANDLE);
            return WAIT_FAILED;
        }
        if (all && this.syncObjects.hasDuplicateObjects(objects)) {
            this.setLastError(INVALID_PARAMETER);
            return WAIT_FAILED;
        }
        const decision = this.syncObjects.tryWait(objects, all, this.current().id, this.threadOf);
        if (decision.ready) return decision.result;
        return ms ? this.park(all ? WaitReason.MULTIPLE_OBJECTS : WaitReason.SINGLE_OBJECT, objects, all, ms, alertable, 0) : WAIT_TIMEOUT;
    }

    /** The handle from the thread's creation may be closed, and the first thread never had one. */
    private handleOf(t: Thread): number {
        if (this.handles.data<Thread>(t.handle, "thread") !== t) t.handle = this.handles.add(t.object);
        return t.handle;
    }

    /** The wait ends with the signal, the timeout or the process. It then hands over the section `csAddress`, if there is one. */
    private park(reason: WaitReason, handles: number[], waitAll: boolean, ms: number, alertable: boolean, csAddress: number): number {
        const t = this.current();
        this.machine.suspendAsync(new Promise<number>(resolve => {
            t.waitInfo = { reason, handles, waitAll, timeoutTimerId: 0, alertable, csAddress, srwWantExclusive: false };
            this.waits.registerWait(t);
            t.notify = result => {
                if (t.timer !== undefined) this.timers.cancel(t.timer);
                this.waits.unregisterWait(t);
                t.waitInfo = null;
                t.timer = t.notify = undefined;
                if (csAddress && result !== WAIT_FAILED) takeCriticalSection(this.guest.memory, this, csAddress, t.id);
                resolve(result);
            };
            if (ms !== INFINITE) t.timer = this.timers.add(ms, false, TimerKind.SLEEP_TIMEOUT, t.id, this.clock.nowMs());
        }));
        return PARKED;
    }

    /** An async import may finish from external I/O or from this thread's guest deadline. */
    deadline(ms: number, expire: () => void): () => void {
        const t = this.current();
        if (t.timer !== undefined || t.notify) throw new Error("Thread already waiting");
        const timer = this.timers.add(ms, false, TimerKind.SLEEP_TIMEOUT, t.id, this.clock.nowMs());
        t.timer = timer;
        t.notify = result => {
            t.notify = undefined;
            if (result === WAIT_TIMEOUT) expire();
        };
        return () => {
            if (t.timer !== timer) return;
            this.timers.cancel(timer);
            t.timer = t.notify = undefined;
        };
    }

    snapshot() {
        return { ...this.stats, active: Array.from(this.threads.values(), t => ({
            tid: t.id, suspended: t.suspended, blocked: t.state === ThreadState.WAITING,
            pc: "0x" + (t.context === this.machine.activeContext ? this.machine.resumeAddress : t.context.pc).toString(16),
        })) };
    }

    private add(context: Win64Context, suspended: number): Thread {
        const id = context.tid, object = { kind: "thread", threadId: id } as Thread["object"];
        const t: Thread = { id, context, object, handle: 0, suspended, priority: 0, state: ThreadState.SUSPENDED, waitInfo: null };
        object.data = t;
        this.threads.set(id, t);
        if (!suspended) this.makeReady(t);
        ++this.stats.created;
        return t;
    }

    currentObject(): Thread["object"] { return this.current().object; }

    private current(): Thread {
        const context = this.machine.activeContext;
        if (!this.stats.created) return this.add(context, 0);
        return this.threads.get(context.tid)!;
    }

    private makeReady(t: Thread, first = false): void {
        t.state = ThreadState.READY;
        this.ready.enqueue(t.id, first);
    }

    run() {
        if (this.disposed) return { kind: "sleep", milliseconds: INFINITE } as const;
        if (this.asyncError) throw this.asyncError;
        const machine = this.machine;
        this.expiredWait = false;
        const now = this.clock.nowMs();
        this.timers.poll(now);
        // A timed-out import publishes its return register in a microtask. Let it
        // compete with all other ready threads before picking a lower-priority peer.
        if (this.expiredWait) return this.nextDelay();
        // Check again after the host queue delay. A higher priority still wins
        // over the thread with time remaining in its quantum.
        const wall = this.wallNow();
        const continuing = wall < this.quantumEnd ? this.continuation : undefined;
        if (this.continuation) this.makeReady(this.continuation, !!continuing);
        this.continuation = undefined;
        // The initial slice sets up the image entry frame, even if a TLS callback
        // created a higher-priority worker before the first runSlice.
        const t = this.started ? this.ready.pick() : this.current();
        if (t) {
            this.started = true;
            this.ready.remove(t.id);
            t.state = ThreadState.RUNNING;
            if (t.context !== machine.activeContext) ++this.stats.switches;
            if (t !== continuing) {
                if (continuing) continuing.remainingMs = this.quantumEnd - wall;
                this.quantumEnd = wall + (t.remainingMs ?? WWT_WALL_QUANTUM_MS);
                t.remainingMs = undefined;
            }
            const budget = this.timers.sliceBudgetMs(now, this.clock.timerResolutionMs);
            const edge = machine.runSlice(t.context, Math.min(wwtSliceMs(budget), this.quantumEnd - wall));
            if (edge.kind === "exit") return edge;
            if (edge.kind === "thread-exit") {
                ++this.stats.exited;
                t.object.exitCode = edge.exitCode;
                t.object.terminated = true;
                t.state = ThreadState.TERMINATED;
                this.timers.poll(this.clock.nowMs());
                this.onExit?.(t.id);
                for (const mutex of this.syncObjects.releaseAllMutexesForThread(t.id)) this.signalled(mutex);
                this.completeWaits(this.waits.waitersFor(handle => this.handles.get(handle) === t.object));
                this.threads.delete(t.id);
                machine.releaseThread(t.context);
                if (!this.threads.size) return { kind: "exit", exitCode: edge.exitCode } as const;
            } else if (edge.kind === "async") {
                ++this.stats.asyncCalls;
                t.state = ThreadState.WAITING;
                const complete = (result: number | bigint | void) => {
                    if (this.disposed) return;
                    if (result !== undefined) t.context.call.setReg(0, typeof result === "bigint" ? result : BigInt(result >>> 0));
                    this.makeReady(t);
                    this.wake();
                };
                void edge.work.then(complete, e => {
                    if (this.disposed) return;
                    this.asyncError = e instanceof Error ? e : new Error(String(e));
                    complete();
                });
            } else if (edge.kind === "sleep") {
                ++this.stats.sleeps;
                if (edge.milliseconds === 0) this.makeReady(t);
                else {
                    t.state = ThreadState.WAITING;
                    if (edge.milliseconds !== INFINITE) {
                        t.timer = this.timers.add(edge.milliseconds, false, TimerKind.SLEEP_TIMEOUT, t.id, this.clock.nowMs());
                    }
                }
            } else {
                this.continuation = t;
                ++this.stats.preemptions;
            }
        }
        return this.nextDelay();
    }

    private nextDelay() {
        const delay = this.continuation || this.ready.ids.length ? 0 : this.timers.nextFireIn(this.clock.nowMs());
        return { kind: "sleep", milliseconds: delay === Infinity ? INFINITE : delay } as const;
    }

    dispose() {
        this.disposed = true;
        for (const t of this.threads.values()) t.notify?.(WAIT_FAILED);
        this.syncObjects.reset();
        this.timers.reset();
        this.continuation = undefined;
        this.ready.ids.length = 0;
        this.threads.clear();
        this.sectionOwners.clear();
        this.sectionEvents.clear();
    }
}
