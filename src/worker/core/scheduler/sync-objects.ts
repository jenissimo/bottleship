/**
 * SyncObjectManager — Event/Mutex/Semaphore management.
 * Provides create/signal/check/consume for kernel synchronization objects.
 */

import { Logger, LogCategory } from '../logger';
import { SystemResourceProvider } from '../resources/system-resource-provider';
import { hypercallDataManager } from '../cpu/hypercall-data';
import { lockGuestStubs, unlockGuestStubs } from '../guest-stub-lock';
import {
    KernelEventObject,
    KernelSemaphoreObject,
    KernelMutexObject,
    KernelThreadObject,
    KernelObject,
    KernelSyncObject,
    WaitDecision,
    ThreadState,
    WAIT_OBJECT_0,
    WAIT_ABANDONED,
    WAIT_FAILED,
} from './types';

export type ThreadLookupFn = (threadId: number) => { state: ThreadState } | null;

/** A waitable object outside the kernel-object table: its signal state for `handle`, or
 *  null when the handle is not one of its objects. */
export type ExternalWaitable = (handle: number) => boolean | null;

/** NtCurrentProcess(). A process is signalled when it exits, which it cannot observe of itself. */
const CURRENT_PROCESS_PSEUDO_HANDLE = 0xFFFFFFFF;
// @transient(stateless owner predicates registered at module load; the state they read is the owner's)
const externalWaitables = new Map<string, ExternalWaitable>([['process', (h) => (h === CURRENT_PROCESS_PSEUDO_HANDLE ? false : null)]]);

/** Register the owner of waitable handles kept outside the kernel-object table (console input). */
export function registerExternalWaitable(name: string, waitable: ExternalWaitable): void {
    externalWaitables.set(name, waitable);
}

/** A thread handle is signaled once its thread exits, and stays so after the scheduler
 *  reaps the Thread record: the kernel object remembers the exit. */
function threadExited(obj: KernelThreadObject, threadLookup: ThreadLookupFn): boolean {
    return obj.terminated === true || threadLookup(obj.threadId)?.state === ThreadState.TERMINATED;
}

/**
 * Ring of signal/wait transitions on kernel sync objects.
 *
 * A deadlock's state — "T1 waits on an unsignalled event" — never says WHY: the signal may
 * have been lost, consumed by the wrong waiter, or reset from under the waiter. Only the
 * ORDER answers that, and by the time the hang is observable the order is gone. Costs one
 * array store per recorded transition; the ring is fixed-size and never grows.
 *
 * NOT A COMPLETE HISTORY, and it says so in its own readout: SetEvent on an event with no
 * waiters, and an auto-reset consume, are served entirely inside the WASM hypercall tier and
 * never reach JS. That is exactly the lost-signal shape (signal before the waiter parks), so
 * an ABSENT entry must never be read as "the signal was never sent". The same holds for
 * mux-acq/mux-rel: an uncontended mutex is taken and dropped entirely in WASM, so a mutex
 * with no entries here is the NORMAL case, not a leak. Read the owner from the mirror
 * (describeAll) and use this ring only for the order of the ops JS did handle.
 */
export const SYNC_RING_NOTE =
    "incomplete by construction: SetEvent with no waiters, auto-reset consumes and every "
    + "UNCONTENDED mutex acquire/release are served in the WASM hypercall tier and never reach "
    + "JS — a missing entry is not proof that the op did not happen";
const SYNC_RING_SIZE = 512;
interface SyncRingEntry { t: number; op: string; handle: number; tid: number; detail?: string; repeat?: number }
const syncRing: SyncRingEntry[] = [];
let syncRingWrite = 0;

export function recordSyncEvent(op: string, handle: number, tid: number, detail?: string): void {
    // Coalesce an immediately-repeating transition into a count. A guest that polls an event
    // in a 10 Hz reset+timed-wait loop otherwise floods the ring within seconds and scrolls
    // out the one submission that explains the hang — the repetition is the least
    // informative part of the history and must not cost the most space.
    const prevIdx = (syncRingWrite - 1 + SYNC_RING_SIZE) % SYNC_RING_SIZE;
    const prev = syncRing.length > 0 ? syncRing[Math.min(prevIdx, syncRing.length - 1)] : undefined;
    if (prev && prev.op === op && prev.handle === (handle >>> 0) && prev.tid === (tid >>> 0) && prev.detail === detail) {
        prev.repeat = (prev.repeat ?? 1) + 1;
        prev.t = performance.now();
        return;
    }
    const entry: SyncRingEntry = { t: performance.now(), op, handle: handle >>> 0, tid: tid >>> 0, detail };
    if (syncRing.length < SYNC_RING_SIZE) syncRing.push(entry);
    else syncRing[syncRingWrite] = entry;
    syncRingWrite = (syncRingWrite + 1) % SYNC_RING_SIZE;
}

/** Oldest-first copy of the sync ring. */
export function describeSyncRing(limit = SYNC_RING_SIZE): SyncRingEntry[] {
    const ordered = syncRing.length < SYNC_RING_SIZE
        ? syncRing.slice()
        : syncRing.slice(syncRingWrite).concat(syncRing.slice(0, syncRingWrite));
    return ordered.slice(-limit);
}

/** Objects that other processes hold too. */
export interface SharedSyncObjects {
    /** Runs `step` while no other process changes an object. */
    whole<T>(step: () => T): T;
    /** Threads of other processes may be waiting for it. */
    signalled(object: KernelSyncObject): void;
}

export class SyncObjectManager {
    /** Null while this process is the only one of its session. */
    shared: SharedSyncObjects | null = null;
    private resourceProvider = SystemResourceProvider.getInstance();
    private eventHandles = new Set<number>();
    private semaphoreHandles = new Set<number>();
    private mutexHandles = new Set<number>();
    /** The handles of an object that has more than one, or that has none of its state in the mirrors. */
    private aliases = new WeakMap<KernelSyncObject, Set<number>>();
    private released: KernelSyncObject | null = null;

    private externalSignalState(handle: number): boolean | null {
        for (const waitable of externalWaitables.values()) {
            const state = waitable(handle >>> 0);
            if (state !== null) return state;
        }
        return null;
    }

    /**
     * Every event/semaphore/mutex with its live state — the other half of a thread dump's
     * waitHandles. A deadlock is only readable as the PAIR: who waits on which handle, and
     * whether that handle is signalled.
     */
    describeAll(): Array<Record<string, unknown>> {
        const out: Array<Record<string, unknown>> = [];
        for (const h of this.eventHandles) {
            const e = this._getEvent(h);
            if (e) out.push({ handle: h, kind: "event", manualReset: e.manualReset, signaled: e.signaled, pendingWake: e.pendingWake ?? false });
        }
        for (const h of this.semaphoreHandles) {
            const s = this._getSemaphore(h);
            if (s) out.push({ handle: h, kind: "semaphore", count: s.count, max: s.max });
        }
        for (const h of this.mutexHandles) {
            const m = this._getMutex(h);
            if (!m) continue;
            // The WASM tier serves every uncontended acquire/release, so `m.ownerThreadId`
            // is only as fresh as the last op JS happened to handle. The mirror is the live
            // state, and in a deadlock dump the owner is the entire answer.
            const mirrored = hypercallDataManager.readMutexMirrorState(h);
            out.push({
                handle: h, kind: "mutex",
                owner: mirrored ? mirrored.owner : m.ownerThreadId,
                recursion: mirrored ? mirrored.recursion : m.recursion,
                abandoned: this._mutexAbandoned(m, h),
                hasWaiters: mirrored ? mirrored.hasWaiters : undefined,
                source: mirrored ? "mirror" : "js",
            });
        }
        return out;
    }

    // ─── Events ─────────────────────────────────────────────────────────────

    createEvent(manualReset: boolean, initialState: boolean): number {
        const handle = this.resourceProvider.registerKernelObject({
            kind: 'event', manualReset, signaled: initialState,
        } as KernelEventObject);
        if (!handle) return 0;
        this.eventHandles.add(handle);
        hypercallDataManager.registerEventMirror(handle, manualReset, initialState);
        return handle;
    }

    /** Another handle for an event, a mutex or a semaphore. Null when `handle` is none. */
    duplicate(handle: number): number | null {
        const object = this.keepInJs(handle);
        if (!object) return null;
        const duplicate = this.resourceProvider.registerKernelObject(object);
        if (!duplicate) return null;
        this.addAlias(object, duplicate);
        return duplicate;
    }

    /**
     * From now on the state is in the JS object only: a mirror of the WASM tier belongs to one
     * handle in one process, so it cannot serve an object with several. Objects that were never
     * duplicated or shared keep the fast path. Returns the object, or null.
     */
    keepInJs(handle: number): KernelSyncObject | null {
        const object = this.getSyncObject(handle);
        if (!object || this.aliases.has(object)) return object;
        const locked = lockGuestStubs();
        if (object.kind === 'event') {
            const { signaled, pendingWake } = this._getEventState(object, handle);
            object.signaled = signaled;
            object.pendingWake = pendingWake;
        } else if (object.kind === 'mutex') {
            const live = hypercallDataManager.readMutexMirrorState(handle);
            if (live) { object.ownerThreadId = live.owner; object.recursion = live.recursion; object.abandoned = live.abandoned; }
        }
        this.addAlias(object, handle);
        unlockGuestStubs(locked);
        return object;
    }

    /** Installs an object at a handle value that the parent process chose. */
    adoptAt(handle: number, object: KernelSyncObject, attributes?: { grantedAccess: number; flags: number }): boolean {
        if (!this.resourceProvider.registerKernelObjectAt(handle, object, attributes)) return false;
        this.addAlias(object, handle >>> 0);
        return true;
    }

    /** A handle for an object whose state other processes change. */
    adopt(object: KernelSyncObject): number {
        const handle = this.resourceProvider.registerKernelObject(object);
        if (handle) this.addAlias(object, handle);
        return handle;
    }

    private addAlias(object: KernelSyncObject, handle: number): void {
        this.handlesOfKind(object.kind).add(handle);
        const aliases = this.aliases.get(object) ?? new Set<number>();
        this.aliases.set(object, aliases.add(handle));
        hypercallDataManager.unregisterEventMirror(handle);
        hypercallDataManager.unregisterMutexMirror(handle);
    }

    private handlesOfKind(kind: KernelSyncObject['kind']): Set<number> {
        return kind === 'event' ? this.eventHandles : kind === 'mutex' ? this.mutexHandles : this.semaphoreHandles;
    }

    /** Every handle of this process for the object that `handle` names. */
    aliasesOf(handle: number): number[] {
        const object = this.getSyncObject(handle);
        if (!object) return [];
        return this.aliases.has(object) ? this.handlesOf(object) : [handle];
    }

    /** The handles of this process for an object that has aliases or other holders. */
    handlesOf(object: KernelSyncObject): number[] {
        const group = this.aliases.get(object);
        if (!group) return [];
        for (const alias of group) {
            if (this.resourceProvider.getKernelObject(alias) === object) continue;
            group.delete(alias);
            this.handlesOfKind(object.kind).delete(alias);
        }
        return [...group];
    }

    /**
     * Runs `wake` as if the event were set: SetEvent of another process released every thread that
     * waited then, even if it has reset the event since.
     */
    whileReleased(event: KernelEventObject, wake: () => void): void {
        this.released = event;
        try { wake(); } finally { this.released = null; }
    }

    closeEvent(handle: number): boolean {
        const event = this._getEvent(handle); if (!event) return false;
        this.aliases.get(event)?.delete(handle);
        this.eventHandles.delete(handle);
        hypercallDataManager.unregisterEventMirror(handle);
        this.resourceProvider.unregisterKernelObject(handle);
        return true;
    }

    setEvent(handle: number): boolean {
        const event = this._getEvent(handle);
        if (!event) return false;
        event.signaled = true;
        if (event.manualReset) {
            event.pendingWake = true;
        }
        hypercallDataManager.writeEventMirrorSignaled(handle, true, event.manualReset);
        this.shared?.signalled(event);
        return true;
    }

    resetEvent(handle: number): boolean {
        const event = this._getEvent(handle);
        if (!event) return false;
        event.signaled = false;
        event.pendingWake = false;
        hypercallDataManager.writeEventMirrorSignaled(handle, false, event.manualReset);
        return true;
    }

    // ─── Semaphores ─────────────────────────────────────────────────────────

    createSemaphore(initialCount: number, maxCount: number): number {
        const count = Math.max(0, initialCount | 0);
        const max = Math.max(1, maxCount | 0);
        const handle = this.resourceProvider.registerKernelObject({
            kind: 'semaphore', count: Math.min(count, max), max,
        } as KernelSemaphoreObject);
        if (!handle) return 0;
        this.semaphoreHandles.add(handle);
        return handle;
    }

    releaseSemaphore(handle: number, releaseCount: number): { ok: boolean; previousCount: number } {
        return this.shared ? this.shared.whole(() => this.releaseSemaphoreHere(handle, releaseCount)) : this.releaseSemaphoreHere(handle, releaseCount);
    }

    private releaseSemaphoreHere(handle: number, releaseCount: number): { ok: boolean; previousCount: number } {
        const sem = this._getSemaphore(handle);
        if (!sem) return { ok: false, previousCount: 0 };
        const rc = releaseCount | 0;
        if (rc <= 0) return { ok: false, previousCount: sem.count };
        const prev = sem.count;
        if (sem.count + rc > sem.max) return { ok: false, previousCount: prev };
        sem.count += rc;
        this.shared?.signalled(sem);
        return { ok: true, previousCount: prev };
    }

    // ─── Mutexes ────────────────────────────────────────────────────────────

    createMutex(initialOwner: boolean, ownerThreadId: number): number {
        const handle = this.resourceProvider.registerKernelObject({
            kind: 'mutex',
            ownerThreadId: initialOwner ? ownerThreadId : null,
            recursion: initialOwner ? 1 : 0,
            abandoned: false,
        } as KernelMutexObject);
        if (!handle) return 0;
        this.mutexHandles.add(handle);
        hypercallDataManager.registerMutexMirror(
            handle,
            initialOwner ? ownerThreadId : null,
            initialOwner ? 1 : 0,
        );
        return handle;
    }

    releaseMutex(handle: number, ownerThreadId: number): boolean {
        return this.shared ? this.shared.whole(() => this.releaseMutexHere(handle, ownerThreadId)) : this.releaseMutexHere(handle, ownerThreadId);
    }

    private releaseMutexHere(handle: number, ownerThreadId: number): boolean {
        const locked = lockGuestStubs();
        const released = this.releaseMutexLocked(handle, ownerThreadId);
        unlockGuestStubs(locked);
        return released;
    }

    private releaseMutexLocked(handle: number, ownerThreadId: number): boolean {
        const mutex = this._getMutex(handle);
        if (!mutex) {
            recordSyncEvent("mux-rel", handle, ownerThreadId, "REFUSED no-such-mutex");
            return false;
        }
        const mirrored = hypercallDataManager.readMutexMirrorState(handle);
        // A valid mirror with owner === null means the mutex is FREE (e.g. a WASM
        // fast-path Release already ran) — `mirrored?.owner ?? ...` would misread
        // that as "no mirror" and fall back to the stale JS owner, letting a
        // second Release succeed on an already-free mutex.
        const owner = mirrored ? mirrored.owner : mutex.ownerThreadId;
        if (owner !== ownerThreadId) {
            Logger.warn(LogCategory.KERNEL32,
                `ReleaseMutex: T${ownerThreadId} not owner (owner=${owner === null ? 'none' : `T${owner}`})`);
            recordSyncEvent("mux-rel", handle, ownerThreadId,
                `REFUSED not-owner (owner=${owner === null ? "none" : `T${owner}`})`);
            return false;
        }
        const recursion = mirrored ? mirrored.recursion : mutex.recursion;
        // Adopt the verified owner before writing back: the fast path takes and drops the
        // mutex without touching this object, so its owner field can name whoever JS last
        // granted it to — and a partial release would hand the mutex to that thread.
        mutex.ownerThreadId = owner;
        mutex.recursion = recursion > 0 ? recursion - 1 : 0;
        if (mutex.recursion === 0) {
            mutex.ownerThreadId = null;
            this.shared?.signalled(mutex);
        }
        this.mirrorMutex(handle, mutex);
        // `rec` that does not continue the previous entry's means a WASM-tier op ran between
        // the two — the only way to see the fast path's effect from here.
        recordSyncEvent("mux-rel", handle, ownerThreadId, `rec=${recursion}->${mutex.recursion}`);
        return true;
    }

    releaseAllMutexesForThread(ownerThreadId: number): number[] {
        return this.shared ? this.shared.whole(() => this.releaseAllMutexesHere(ownerThreadId)) : this.releaseAllMutexesHere(ownerThreadId);
    }

    private releaseAllMutexesHere(ownerThreadId: number): number[] {
        const released: number[] = [];
        for (const handle of this.mutexHandles) {
            const mutex = this._getMutex(handle);
            if (!mutex) continue;
            const owner = this._mutexOwner(mutex, handle);
            if (owner !== ownerThreadId) continue;
            mutex.ownerThreadId = null;
            mutex.recursion = 0;
            mutex.abandoned = true;
            // Preserve the live has-waiters bit (pass undefined, not false): an abandoned mutex
            // may still have real waiters, and clearing the bit would let a later WASM fast-path
            // ReleaseMutex skip the JS wake. syncHandleWaiters keeps the bit accurate otherwise.
            this.mirrorMutex(handle, mutex, true);
            this.shared?.signalled(mutex);
            released.push(handle);
        }
        return released;
    }

    /** Writing a mirror would also make one, which an object with aliases must not have. */
    private mirrorMutex(handle: number, mutex: KernelMutexObject, abandoned?: boolean): void {
        if (!this.aliases.has(mutex)) hypercallDataManager.writeMutexMirror(handle, mutex.ownerThreadId, mutex.recursion, undefined, abandoned);
    }

    // ─── Wait checking ──────────────────────────────────────────────────────

    kindOf(handle: number): string | undefined {
        return (this.resourceProvider.getKernelObject(handle) as KernelObject | null)?.kind;
    }

    validateHandles(handles: number[]): boolean {
        if (handles.length === 0) return false;
        for (const h of handles) {
            const obj = this.resourceProvider.getKernelObject(h) as KernelObject | null;
            if (!obj) {
                if (this.externalSignalState(h) !== null) continue;
                return false;
            }
            if (obj.kind !== 'thread' && obj.kind !== 'event' &&
                obj.kind !== 'semaphore' && obj.kind !== 'mutex') return false;
        }
        return true;
    }

    /** True when two handles name the same object (aliases from DuplicateHandle included). */
    hasDuplicateObjects(handles: number[]): boolean {
        const seen = new Set<unknown>();
        for (const h of handles) {
            const identity = this.resourceProvider.getKernelObject(h) ?? (h >>> 0);
            if (seen.has(identity)) return true;
            seen.add(identity);
        }
        return false;
    }

    checkWait(handles: number[], waitAll: boolean, threadId: number, threadLookup: ThreadLookupFn): WaitDecision {
        if (handles.length === 0) {
            return { ready: true, result: WAIT_FAILED, consumeAutoReset: [], consumeSemaphores: [], consumeMutexes: [] };
        }
        return waitAll
            ? this._checkWaitAll(handles, threadId, threadLookup)
            : this._checkWaitAny(handles, threadId, threadLookup);
    }

    /**
     * Takes what the wait needs if all of it is there. In one step, since native handlers of
     * another processor take and signal the same events and mutexes.
     */
    tryWait(handles: number[], waitAll: boolean, threadId: number, threadLookup: ThreadLookupFn): WaitDecision {
        return this.shared ? this.shared.whole(() => this.tryWaitHere(handles, waitAll, threadId, threadLookup))
            : this.tryWaitHere(handles, waitAll, threadId, threadLookup);
    }

    private tryWaitHere(handles: number[], waitAll: boolean, threadId: number, threadLookup: ThreadLookupFn): WaitDecision {
        const locked = lockGuestStubs();
        const decision = this.checkWait(handles, waitAll, threadId, threadLookup);
        if (decision.ready) this.consumeWait(decision, threadId);
        unlockGuestStubs(locked);
        return decision;
    }

    private consumeWait(decision: WaitDecision, threadId: number): void {
        for (const h of decision.consumeAutoReset) {
            const e = this._getEvent(h);
            if (e && !e.manualReset) {
                recordSyncEvent("consume", h, threadId);
                e.signaled = false;
                hypercallDataManager.writeEventMirrorSignaled(h, false, false);
            }
        }
        for (const h of decision.consumePendingWake ?? []) {
            const e = this._getEvent(h);
            if (e?.manualReset) {
                e.pendingWake = false;
                hypercallDataManager.clearEventMirrorPendingWake(h);
            }
        }
        for (const h of decision.consumeSemaphores) {
            const s = this._getSemaphore(h);
            if (s && s.count > 0) s.count--;
        }
        for (const h of decision.consumeMutexes) {
            const m = this._getMutex(h);
            if (m) {
                const mirrored = hypercallDataManager.readMutexMirrorState(h);
                if (mirrored) {
                    m.ownerThreadId = mirrored.owner;
                    m.recursion = mirrored.recursion;
                }
                m.abandoned = false;
                const wasOwner = m.ownerThreadId;
                const wasRec = m.recursion;
                if (m.ownerThreadId === null) { m.ownerThreadId = threadId; m.recursion = 1; }
                else if (m.ownerThreadId === threadId) m.recursion++;
                this.mirrorMutex(h, m, false);
                recordSyncEvent("mux-acq", h, threadId,
                    `owner=${wasOwner ?? "none"} rec=${wasRec}->${m.recursion}`);
            }
        }
    }

    isSignaled(handle: number, threadId: number, threadLookup: ThreadLookupFn): boolean {
        const obj = this.resourceProvider.getKernelObject(handle) as KernelObject | null;
        if (!obj) return this.externalSignalState(handle) === true;
        switch (obj.kind) {
            case 'thread': return threadExited(obj as KernelThreadObject, threadLookup);
            case 'event': return this._eventReady(obj as KernelEventObject, handle);
            case 'semaphore': return (obj as KernelSemaphoreObject).count > 0;
            case 'mutex': { const m = obj as KernelMutexObject; const owner = this._mutexOwner(m, handle); return owner === null || owner === threadId; }
        }
        return false;
    }

    describeHandle(handle: number): string {
        const obj = this.resourceProvider.getKernelObject(handle) as KernelObject | null;
        if (!obj) {
            const external = this.externalSignalState(handle);
            return external === null ? 'INVALID' : `external(sig=${external ? 1 : 0})`;
        }
        switch (obj.kind) {
            case 'event': { const e = obj as KernelEventObject; return `event(sig=${e.signaled ? 1 : 0},manual=${e.manualReset ? 1 : 0},wake=${e.pendingWake ? 1 : 0})`; }
            case 'semaphore': { const s = obj as KernelSemaphoreObject; return `sem(${s.count}/${s.max})`; }
            case 'mutex': {
                const m = obj as KernelMutexObject;
                const owner = this._mutexOwner(m, handle);
                return `mutex(owner=${owner ?? 'none'},rec=${hypercallDataManager.readMutexMirrorState(handle)?.recursion ?? m.recursion})`;
            }
            case 'thread': return `thread(${(obj as KernelThreadObject).threadId})`;
        }
    }

    captureState(): { events: number[]; semaphores: number[]; mutexes: number[] } {
        return { events: [...this.eventHandles], semaphores: [...this.semaphoreHandles], mutexes: [...this.mutexHandles] };
    }

    restoreState(state: { events: number[]; semaphores: number[]; mutexes: number[] }): void {
        this.eventHandles = new Set(state.events);
        this.semaphoreHandles = new Set(state.semaphores);
        this.mutexHandles = new Set(state.mutexes);
        this.aliases = new WeakMap();
        const first = new Map<KernelSyncObject, number>();
        for (const h of [...state.events, ...state.semaphores, ...state.mutexes]) {
            const object = this.getSyncObject(h);
            if (!object) continue;
            const known = first.get(object);
            if (known === undefined) { first.set(object, h); continue; }
            this.addAlias(object, known);
            this.addAlias(object, h);
        }
    }

    syncFromMirrors(): void {
        for (const h of this.eventHandles) {
            const event = this.resourceProvider.getKernelObject(h) as KernelEventObject | null;
            const live = hypercallDataManager.readEventMirrorState(h);
            if (event && live) { event.signaled = live.signaled; event.pendingWake = live.pendingWake; }
        }
        for (const h of this.mutexHandles) {
            const mutex = this.resourceProvider.getKernelObject(h) as KernelMutexObject | null;
            const live = hypercallDataManager.readMutexMirrorState(h);
            if (mutex && live) { mutex.ownerThreadId = live.owner; mutex.recursion = live.recursion; mutex.abandoned = live.abandoned; }
        }
    }

    reset(): void {
        for (const h of this.eventHandles) this.resourceProvider.unregisterKernelObject(h);
        for (const h of this.semaphoreHandles) this.resourceProvider.unregisterKernelObject(h);
        for (const h of this.mutexHandles) this.resourceProvider.unregisterKernelObject(h);
        this.eventHandles.clear();
        this.aliases = new WeakMap();
        this.semaphoreHandles.clear();
        this.mutexHandles.clear();
        hypercallDataManager.clearEventMirrors();
    }

    private _mutexOwner(m: KernelMutexObject, handle: number): number | null {
        const mirrored = hypercallDataManager.readMutexMirrorState(handle);
        if (mirrored) return mirrored.owner;
        return m.ownerThreadId;
    }

    private _mutexAbandoned(m: KernelMutexObject, handle: number): boolean {
        const mirrored = hypercallDataManager.readMutexMirrorState(handle);
        if (mirrored) return mirrored.abandoned;
        return m.abandoned;
    }

    // ─── Private ────────────────────────────────────────────────────────────

    private getSyncObject(h: number): KernelSyncObject | null {
        const o = this.resourceProvider.getKernelObject(h) as KernelObject | null;
        return o && (o.kind === 'event' || o.kind === 'mutex' || o.kind === 'semaphore') ? o : null;
    }
    private _getEvent(h: number): KernelEventObject | null {
        const o = this.resourceProvider.getKernelObject(h) as KernelObject | null;
        return o && o.kind === 'event' ? o as KernelEventObject : null;
    }
    private _getSemaphore(h: number): KernelSemaphoreObject | null {
        const o = this.resourceProvider.getKernelObject(h) as KernelObject | null;
        return o && o.kind === 'semaphore' ? o as KernelSemaphoreObject : null;
    }
    private _getMutex(h: number): KernelMutexObject | null {
        const o = this.resourceProvider.getKernelObject(h) as KernelObject | null;
        return o && o.kind === 'mutex' ? o as KernelMutexObject : null;
    }

    private _eventReady(e: KernelEventObject, handle: number): boolean {
        const st = this._getEventState(e, handle);
        return st.signaled || !!(st.manualReset && st.pendingWake);
    }

    private _getEventState(e: KernelEventObject, handle: number): { signaled: boolean; manualReset: boolean; pendingWake: boolean } {
        const mirrored = hypercallDataManager.readEventMirrorState(handle);
        if (mirrored) return mirrored;
        return { signaled: e.signaled || e === this.released, manualReset: e.manualReset, pendingWake: !!e.pendingWake };
    }

    private _eventWaitConsume(h: number, e: KernelEventObject): { consumeAutoReset: number[]; consumePendingWake?: number[] } {
        const st = this._getEventState(e, h);
        if (!st.manualReset) return { consumeAutoReset: [h] };
        if (st.pendingWake) return { consumeAutoReset: [], consumePendingWake: [h] };
        return { consumeAutoReset: [] };
    }

    private _checkWaitAll(handles: number[], threadId: number, tl: ThreadLookupFn): WaitDecision {
        const autoReset: number[] = [];
        const pendingWake: number[] = [];
        const sems: number[] = [];
        const mutexes: number[] = [];
        let anyAbandoned = false;
        for (const h of handles) {
            const obj = this.resourceProvider.getKernelObject(h) as KernelObject | null;
            if (!obj) {
                const external = this.externalSignalState(h);
                if (external === null) return { ready: true, result: WAIT_FAILED, consumeAutoReset: [], consumeSemaphores: [], consumeMutexes: [] };
                if (!external) return _notReady;
                continue;
            }
            switch (obj.kind) {
                case 'thread': if (!threadExited(obj as KernelThreadObject, tl)) return _notReady; break;
                case 'event': {
                    const e = obj as KernelEventObject;
                    const st = this._getEventState(e, h);
                    if (!this._eventReady(e, h)) return _notReady;
                    if (!st.manualReset) autoReset.push(h);
                    else if (st.pendingWake) pendingWake.push(h);
                    break;
                }
                case 'semaphore': { const s = obj as KernelSemaphoreObject; if (s.count <= 0) return _notReady; sems.push(h); break; }
                case 'mutex': { const m = obj as KernelMutexObject; const owner = this._mutexOwner(m, h); if (owner !== null && owner !== threadId) return _notReady; if (this._mutexAbandoned(m, h)) anyAbandoned = true; mutexes.push(h); break; }
            }
        }
        return {
            ready: true,
            result: anyAbandoned ? WAIT_ABANDONED : WAIT_OBJECT_0,
            consumeAutoReset: autoReset,
            consumePendingWake: pendingWake.length ? pendingWake : undefined,
            consumeSemaphores: sems,
            consumeMutexes: mutexes,
        };
    }

    private _checkWaitAny(handles: number[], threadId: number, tl: ThreadLookupFn): WaitDecision {
        for (let i = 0; i < handles.length; i++) {
            const h = handles[i];
            const obj = this.resourceProvider.getKernelObject(h) as KernelObject | null;
            if (!obj) {
                const external = this.externalSignalState(h);
                if (external === null) return { ready: true, result: WAIT_FAILED, consumeAutoReset: [], consumeSemaphores: [], consumeMutexes: [] };
                if (external) return { ready: true, result: WAIT_OBJECT_0 + i, consumeAutoReset: [], consumeSemaphores: [], consumeMutexes: [] };
                continue;
            }
            switch (obj.kind) {
                case 'thread': if (threadExited(obj as KernelThreadObject, tl)) return { ready: true, result: WAIT_OBJECT_0 + i, consumeAutoReset: [], consumeSemaphores: [], consumeMutexes: [] }; break;
                case 'event': {
                    const e = obj as KernelEventObject;
                    if (this._eventReady(e, h)) {
                        const consume = this._eventWaitConsume(h, e);
                        return {
                            ready: true,
                            result: WAIT_OBJECT_0 + i,
                            consumeAutoReset: consume.consumeAutoReset ?? [],
                            consumePendingWake: consume.consumePendingWake,
                            consumeSemaphores: [],
                            consumeMutexes: [],
                        };
                    }
                    break;
                }
                case 'semaphore': { const s = obj as KernelSemaphoreObject; if (s.count > 0) return { ready: true, result: WAIT_OBJECT_0 + i, consumeAutoReset: [], consumeSemaphores: [h], consumeMutexes: [] }; break; }
                case 'mutex': { const m = obj as KernelMutexObject; const owner = this._mutexOwner(m, h); if (owner === null || owner === threadId) return { ready: true, result: (this._mutexAbandoned(m, h) ? WAIT_ABANDONED : WAIT_OBJECT_0) + i, consumeAutoReset: [], consumeSemaphores: [], consumeMutexes: [h] }; break; }
            }
        }
        return _notReady;
    }
}

const _notReady: WaitDecision = { ready: false, result: 0, consumeAutoReset: [], consumeSemaphores: [], consumeMutexes: [] };
