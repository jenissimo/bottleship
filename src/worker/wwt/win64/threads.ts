import type { Win64Call, Win64Handler } from "./abi";
import type { Win64Handles } from "./handles";
import type { Win64Context, Win64Machine } from "./machine";
import { WRITE } from "./memory";

const INFINITE = 0xffffffff, TIMEOUT = 258, INVALID_HANDLE = 6;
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
    wait(machine: Win64Machine, ms: number) {
        if (this.signaled) {
            if (!this.manual) this.signaled = false;
            return 0;
        }
        if (!ms) return TIMEOUT;
        machine.suspendAsync(new Promise<number>(resolve => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const notify = (result: number) => {
                if (timer !== undefined) clearTimeout(timer);
                this.waiters.delete(notify);
                resolve(result);
            };
            this.waiters.add(notify);
            if (ms !== INFINITE) timer = setTimeout(notify, Math.min(ms, 0x7fffffff), TIMEOUT);
        }));
    }
    cancel() {
        for (const wake of this.waiters) wake(INFINITE);
    }
}

interface Thread {
    context: Win64Context;
    suspended: number;
    wakeAt: number;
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
    private readonly threads: Thread[] = [];
    private readonly events = new Set<Signal>();
    private readonly critical = new Map<bigint, Critical>();
    private readonly named = new Map<string, { signal: Signal; refs: number }>();
    private index = -1;
    private tid = 0x18;
    private disposed = false;
    private asyncError?: Error;
    readonly stats = { created: 0, exited: 0, switches: 0, asyncCalls: 0, preemptions: 0, sleeps: 0, eventWaits: 0 };

    constructor(private readonly machine: Win64Machine, private readonly handles: Win64Handles,
        private readonly wake: () => void) {
        const { imports, memory } = machine;
        const api = (name: string, fn: Win64Handler) => imports.define("kernel32.dll", name, fn);
        const getThread = (c: Win64Call) => handles.get<Thread>(c.arg(0), "thread");
        const event = (c: Win64Call) => handles.get<Signal>(c.arg(0), "event");
        api("CloseHandle", c => handles.close(c.arg(0)) ? 1 : error(c, INVALID_HANDLE));
        api("CreateThread", c => {
            this.ensurePrimary();
            const out = c.arg(5);
            if (out && !memory.valid(out, 4, WRITE)) return error(c, 998);
            if (c.u32(4) & ~0x10004) return error(c, 87);
            const tid = this.tid;
            let context: Win64Context;
            try { context = machine.createThread(tid, c.arg(2), c.arg(3), Number(c.arg(1)), !!(c.u32(4) & 0x10000)); }
            catch (e) { if (e instanceof RangeError) return error(c, 8); throw e; }
            this.tid += 4;
            const thread: Thread = { context, suspended: (c.u32(4) >> 2) & 1, wakeAt: 0, done: new Signal(true) };
            this.threads.push(thread);
            ++this.stats.created;
            if (out) memory.set32(out, tid);
            return handles.create("thread", thread);
        });
        api("ResumeThread", c => {
            const t = getThread(c);
            if (!t) return error(c, INVALID_HANDLE, INFINITE);
            const previous = t.suspended;
            if (previous) --t.suspended;
            return previous;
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
        api("SetEvent", c => {
            const e = event(c);
            if (!e) return error(c, INVALID_HANDLE);
            e.set();
            return 1;
        });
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
            return signal.wait(machine, c.u32(1));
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
        event?.set();
        return !!event;
    }

    snapshot() {
        return { ...this.stats, active: this.threads.map(t => ({
            tid: t.context.tid, suspended: t.suspended, blocked: t.wakeAt === Infinity,
            pc: "0x" + (t.context === this.machine.activeContext ? this.machine.resumeAddress : t.context.pc).toString(16),
        })) };
    }

    private ensurePrimary() {
        if (this.stats.created) return;
        this.threads.push({ context: this.machine.activeContext, wakeAt: 0, suspended: 0, done: new Signal(true) });
        ++this.stats.created;
    }

    run() {
        if (this.asyncError) throw this.asyncError;
        const machine = this.machine;
        this.ensurePrimary();
        const now = performance.now();
        for (let i = 0; i < this.threads.length; ++i) {
            this.index = (this.index + 1) % this.threads.length;
            const t = this.threads[this.index];
            if (t.suspended || t.wakeAt > now) continue;
            if (t.context !== machine.activeContext) ++this.stats.switches;
            const edge = machine.runSlice(t.context);
            if (edge.kind === "exit") return edge;
            if (edge.kind === "thread-exit") {
                ++this.stats.exited;
                t.code = edge.exitCode;
                t.done.set();
                this.threads.splice(this.index--, 1);
                machine.releaseThread(t.context);
                if (!this.threads.length) return { kind: "exit", exitCode: t.code } as const;
            } else if (edge.kind === "async") {
                ++this.stats.asyncCalls;
                t.wakeAt = Infinity;
                const complete = (result: number | bigint | void) => {
                    if (this.disposed) return;
                    if (result !== undefined) t.context.call.setReg(0, typeof result === "bigint" ? result : BigInt(result >>> 0));
                    t.wakeAt = 0;
                    this.wake();
                };
                void edge.work.then(complete, e => {
                    this.asyncError = e instanceof Error ? e : new Error(String(e));
                    complete();
                });
            } else if (edge.kind === "sleep") {
                ++this.stats.sleeps;
                t.wakeAt = edge.milliseconds === INFINITE ? Infinity : performance.now() + edge.milliseconds;
            } else ++this.stats.preemptions;
            break;
        }
        let earliest = Infinity;
        for (const t of this.threads) if (!t.suspended && t.wakeAt < earliest) earliest = t.wakeAt;
        return { kind: "sleep", milliseconds: earliest === Infinity ? INFINITE : Math.max(0, earliest - performance.now()) } as const;
    }

    dispose() {
        this.disposed = true;
        for (const t of this.threads) t.done.cancel();
        for (const e of this.events) e.cancel();
        this.threads.length = 0;
        this.critical.clear();
        this.events.clear();
        this.named.clear();
    }
}
