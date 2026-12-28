import { EmulatorConfig } from "../../core/emulator-config-manager";
import { ReadyQueue } from "../../core/scheduler/ready-queue";
import { basePriority, isValidThreadPriority, NORMAL_PRIORITY_CLASS } from "../../core/scheduler/thread-priority";
import { TimerWheel } from "../../core/scheduler/timer-wheel";
import { INFINITE, ThreadState, TimerKind, WAIT_FAILED, WAIT_TIMEOUT } from "../../core/scheduler/types";
import { TimeService } from "../../runtime/time";
import { WWT_WALL_QUANTUM_MS, wwtSliceMs } from "../wall-clock";
import type { Win64Call, Win64Handler } from "./abi";
import type { Win64Handles } from "./handles";
import type { Win64Context, Win64Machine } from "./machine";
import { WRITE } from "./memory";

const INVALID_HANDLE = 6, INVALID_PARAMETER = 87, CURRENT_THREAD = 0xfffffffffffffffen;
const BACKGROUND_BEGIN = 0x10000, BACKGROUND_END = 0x20000;
const error = (c: Win64Call, code: number, result = 0) => {
    c.memory.set32(c.teb + 0x68n, code);
    return result;
};

class Signal {
    private readonly waiters = new Set<(result: number) => void>();
    constructor(readonly manual: boolean, public signaled = false) {}
    set() {
        this.signaled = true;
        for (const notify of this.waiters) {
            notify(0);
            if (!this.manual) { this.signaled = false; break; }
        }
    }
    wait(machine: Win64Machine, ms: number, thread: Thread, timers: TimerWheel, clock: TimeService) {
        if (this.signaled) {
            if (!this.manual) this.signaled = false;
            return 0;
        }
        if (!ms) return WAIT_TIMEOUT;
        machine.suspendAsync(new Promise<number>(resolve => {
            const notify = (result: number) => {
                if (thread.timer !== undefined) timers.cancel(thread.timer);
                thread.timer = undefined;
                thread.notify = undefined;
                this.waiters.delete(notify);
                resolve(result);
            };
            this.waiters.add(notify);
            thread.notify = notify;
            if (ms !== INFINITE) thread.timer = timers.add(ms, false, TimerKind.SLEEP_TIMEOUT, thread.context.tid, clock.nowMs());
        }));
    }
    cancel() {
        for (const wake of this.waiters) wake(WAIT_FAILED);
    }
}

interface Thread {
    context: Win64Context;
    suspended: number;
    state: ThreadState;
    priority: number;
    remainingMs?: number;
    background?: boolean;
    timer?: number;
    notify?: (result: number) => void;
    done: Signal;
    code?: number;
}
interface Critical {
    owner: number;
    recursion: number;
    waiters: { tid: number; ready: () => void }[];
}

/** All native register blocks live in the same WWT memory. Switch only after Wasm has unwound. */
export class Win64Threads {
    private readonly threads = new Map<number, Thread>();
    private readonly ready = new ReadyQueue<Thread>(id => {
        const t = this.threads.get(id);
        return t?.state === ThreadState.READY && !t.suspended ? t : undefined;
    }, t => basePriority(NORMAL_PRIORITY_CLASS, t.priority)!);
    private readonly clock = TimeService.getInstance();
    private readonly timers = new TimerWheel();
    private readonly events = new Set<Signal>();
    private readonly critical = new Map<bigint, Critical>();
    private readonly named = new Map<string, { signal: Signal; refs: number }>();
    private started = false;
    private continuation?: Thread;
    private quantumEnd = 0;
    private expiredWait = false;
    private tid = 0x18;
    private disposed = false;
    private asyncError?: Error;
    readonly stats = { created: 0, exited: 0, switches: 0, asyncCalls: 0, preemptions: 0, sleeps: 0, eventWaits: 0 };

    constructor(private readonly machine: Win64Machine, private readonly handles: Win64Handles,
        private readonly wake: () => void, private readonly wallNow = () => performance.now()) {
        const { imports, memory } = machine;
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
        const getThread = (c: Win64Call) => c.arg(0) === CURRENT_THREAD
            ? this.current() : handles.get<Thread>(c.arg(0), "thread");
        const event = (c: Win64Call) => handles.get<Signal>(c.arg(0), "event");
        api("CloseHandle", c => handles.close(c.arg(0)) ? 1 : error(c, INVALID_HANDLE));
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
            return handles.create("thread", thread);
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
            memory.set32(c.arg(1), t.code ?? 259);
            return 1;
        });
        api("ExitThread", c => machine.suspend({ kind: "thread-exit", exitCode: c.u32(0) }));
        for (const wide of [false, true]) api(wide ? "CreateEventW" : "CreateEventA", c => {
            let name = "";
            const ptr = c.arg(3);
            if (ptr) for (let i = 0; i <= 260; ++i) {
                const v = wide ? memory.view(ptr + BigInt(2 * i), 2).getUint16(0, true)
                    : memory.view(ptr + BigInt(i), 1).getUint8(0);
                if (!v) break;
                if (i === 260) return error(c, 123);
                name += String.fromCharCode(v);
            }
            let record = name ? this.named.get(name) : undefined;
            if (!record) {
                record = { signal: new Signal(!!c.u32(1), !!c.u32(2)), refs: 0 };
                if (name) this.named.set(name, record);
                this.events.add(record.signal);
            }
            memory.set32(c.teb + 0x68n, record.refs++ ? 183 : 0);
            return handles.create("event", record.signal, () => {
                if (--record.refs === 0) {
                    if (name) this.named.delete(name);
                    this.events.delete(record.signal);
                }
            });
        });
        api("SetEvent", c => this.signal(c.arg(0)) ? 1 : error(c, INVALID_HANDLE));
        api("ResetEvent", c => {
            const e = event(c);
            if (!e) return error(c, INVALID_HANDLE);
            e.signaled = false;
            return 1;
        });
        api("WaitForSingleObject", c => {
            const signal = event(c) ?? getThread(c)?.done;
            if (!signal) return error(c, INVALID_HANDLE, INFINITE);
            ++this.stats.eventWaits;
            return signal.wait(machine, c.u32(1), this.current(), this.timers, this.clock);
        });
        const update = (ptr: bigint, cs: Critical) => {
            memory.set32(ptr + 8n, cs.recursion + cs.waiters.length - 1);
            memory.set32(ptr + 12n, cs.recursion);
            memory.set64(ptr + 16n, BigInt(cs.owner));
        };
        api("InitializeCriticalSection", c => {
            const ptr = c.arg(0);
            memory.bytes(ptr, 40, WRITE).fill(0);
            const cs = { owner: 0, recursion: 0, waiters: [] };
            this.critical.set(ptr, cs);
            update(ptr, cs);
        });
        api("DeleteCriticalSection", c => { this.critical.delete(c.arg(0)); });
        for (const attempt of [false, true]) api(attempt ? "TryEnterCriticalSection" : "EnterCriticalSection", c => {
            const ptr = c.arg(0), cs = this.critical.get(ptr);
            if (!cs) throw new Error("Invalid CRITICAL_SECTION");
            const tid = memory.u32(c.teb + 0x48n);
            if (!cs.owner || cs.owner === tid) {
                cs.owner = tid;
                ++cs.recursion;
                update(ptr, cs);
                return attempt ? 1 : undefined;
            }
            if (attempt) return 0;
            machine.suspendAsync(new Promise<void>(ready => cs.waiters.push({ tid, ready })));
            update(ptr, cs);
        });
        api("LeaveCriticalSection", c => {
            const ptr = c.arg(0), cs = this.critical.get(ptr);
            if (!cs || cs.owner !== memory.u32(c.teb + 0x48n)) throw new Error("Invalid critical section owner");
            if (!--cs.recursion) {
                const next = cs.waiters.shift();
                cs.owner = next?.tid ?? 0;
                if (next) { cs.recursion = 1; next.ready(); }
            }
            update(ptr, cs);
        });
    }

    signal(handle: bigint): boolean {
        const event = this.handles.get<Signal>(handle, "event");
        if (!event || this.disposed) return false;
        // An external producer (waveOut) can signal before a delayed host tick.
        this.timers.poll(this.clock.nowMs());
        event.set();
        return true;
    }

    /** An async import may finish from external I/O or from this thread's guest deadline. */
    deadline(ms: number, expire: () => void): () => void {
        const t = this.current();
        if (t.timer !== undefined || t.notify) throw new Error("Thread already waiting");
        const timer = this.timers.add(ms, false, TimerKind.SLEEP_TIMEOUT, t.context.tid, this.clock.nowMs());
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
            tid: t.context.tid, suspended: t.suspended, blocked: t.state === ThreadState.WAITING,
            pc: "0x" + (t.context === this.machine.activeContext ? this.machine.resumeAddress : t.context.pc).toString(16),
        })) };
    }

    private add(context: Win64Context, suspended: number): Thread {
        const t: Thread = { context, suspended, priority: 0, state: ThreadState.SUSPENDED, done: new Signal(true) };
        this.threads.set(context.tid, t);
        if (!suspended) this.makeReady(t);
        ++this.stats.created;
        return t;
    }

    private current(): Thread {
        const context = this.machine.activeContext;
        if (!this.stats.created) return this.add(context, 0);
        return this.threads.get(context.tid)!;
    }

    private makeReady(t: Thread, first = false): void {
        t.state = ThreadState.READY;
        this.ready.enqueue(t.context.tid, first);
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
            this.ready.remove(t.context.tid);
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
                t.code = edge.exitCode;
                t.state = ThreadState.TERMINATED;
                this.timers.poll(this.clock.nowMs());
                t.done.set();
                this.threads.delete(t.context.tid);
                machine.releaseThread(t.context);
                if (!this.threads.size) return { kind: "exit", exitCode: t.code } as const;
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
                        t.timer = this.timers.add(edge.milliseconds, false, TimerKind.SLEEP_TIMEOUT, t.context.tid, this.clock.nowMs());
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
        for (const t of this.threads.values()) {
            t.notify?.(WAIT_FAILED);
            t.done.cancel();
        }
        for (const e of this.events) e.cancel();
        this.timers.reset();
        this.continuation = undefined;
        this.ready.ids.length = 0;
        this.threads.clear();
        this.critical.clear();
        this.events.clear();
        this.named.clear();
    }
}
