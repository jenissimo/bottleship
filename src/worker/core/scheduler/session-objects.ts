/**
 * Events, mutexes and semaphores that several processes hold, and their names.
 *
 * Each process is a worker of its own, so the state lives in shared memory: every holder reads and
 * changes the same words, and a name is found by all of them at once. A step that needs more than
 * one word runs under `whole`. Only the threads that wait are private to their process: whoever
 * changes a state tells the other `holders` to look at theirs again.
 */
import { noteSharedBuffer } from '../../../utils/shared-buffer-census';
import type { KernelSyncObject } from './types';

const KINDS = ['event', 'mutex', 'semaphore'] as const;

const SLOTS = 512;
const HOLDERS = 16;
/** MAX_PATH. */
export const MAX_SHARED_NAME = 260;

// Words of a slot. A slot without a kind is free.
const KIND = 0, VALUE = 1, SETTING = 2, OWNER_PID = 3, OWNER_THREAD = 4, NAME_LENGTH = 5, HOLDER = 6;
const NAME = HOLDER + HOLDERS;
const SLOT_WORDS = NAME + MAX_SHARED_NAME / 2;
const LOCK = 0, TURN = 1, HEAD_WORDS = 2;
const BYTES = 4 * (HEAD_WORDS + SLOTS * SLOT_WORDS);

/** A worker can be terminated in the middle of a step, which takes microseconds. */
const LOCK_PATIENCE_MS = 250;

export class SessionObjects {
    readonly buffer: SharedArrayBuffer;
    private readonly words: Int32Array;
    private readonly units: Uint16Array;
    private depth = 0;

    constructor(private readonly pid: number, buffer?: SharedArrayBuffer) {
        this.buffer = buffer ?? noteSharedBuffer('session-objects', new SharedArrayBuffer(BYTES));
        if (this.buffer.byteLength !== BYTES) throw new Error('Invalid table of session objects');
        this.words = new Int32Array(this.buffer);
        this.units = new Uint16Array(this.buffer);
    }

    /** Runs `step` while no other process changes the table. */
    whole<T>(step: () => T): T {
        if (this.depth++ === 0) this.lock();
        try {
            return step();
        } finally {
            if (--this.depth === 0) {
                Atomics.compareExchange(this.words, LOCK, this.pid, 0);
                Atomics.notify(this.words, LOCK, 1);
            }
        }
    }

    private lock(): void {
        const { words, pid } = this;
        for (let tries = 0; ; tries++) {
            const turn = Atomics.load(words, TURN), holder = Atomics.compareExchange(words, LOCK, 0, pid);
            if (holder === 0) break;
            if (tries < 200) continue;
            if (Atomics.wait(words, LOCK, holder, LOCK_PATIENCE_MS) === 'timed-out' && Atomics.load(words, TURN) === turn &&
                Atomics.compareExchange(words, LOCK, holder, pid) === holder) break;
        }
        Atomics.add(words, TURN, 1);
    }

    private at(slot: number): number { return HEAD_WORDS + slot * SLOT_WORDS; }

    kindOf(slot: number): KernelSyncObject['kind'] | undefined { return KINDS[this.words[this.at(slot) + KIND]! - 1]; }

    /** The slot with this name, or -1. */
    find(name: string): number {
        for (let slot = 0; slot < SLOTS; slot++) if (this.hasName(slot, name)) return slot;
        return -1;
    }

    private hasName(slot: number, name: string): boolean {
        const at = this.at(slot), text = 2 * (at + NAME);
        if (this.words[at + KIND] === 0 || this.words[at + NAME_LENGTH] !== name.length || !name) return false;
        for (let i = 0; i < name.length; i++) if (this.units[text + i] !== name.charCodeAt(i)) return false;
        return true;
    }

    /** Moves the state of `object` into a free slot, held by this process. -1 when there is none. */
    add(object: KernelSyncObject, name = ''): number {
        if (name.length > MAX_SHARED_NAME) return -1;
        return this.whole(() => {
            const { words } = this;
            let slot = 0;
            while (slot < SLOTS && words[this.at(slot) + KIND] !== 0) slot++;
            if (slot === SLOTS) return -1;
            const at = this.at(slot);
            words.fill(0, at, at + SLOT_WORDS);
            words[at + KIND] = KINDS.indexOf(object.kind) + 1;
            words[at + NAME_LENGTH] = name.length;
            for (let i = 0; i < name.length; i++) this.units[2 * (at + NAME) + i] = name.charCodeAt(i);
            words[at + HOLDER] = this.pid;
            const state = { ...object };
            this.bind(object, slot);
            Object.assign(object, state);
            return slot;
        });
    }

    /** An object of this process whose state is the one in `slot`. */
    open(slot: number): KernelSyncObject {
        const object = { kind: this.kindOf(slot) } as KernelSyncObject;
        this.bind(object, slot);
        return object;
    }

    private bind(object: KernelSyncObject, slot: number): void {
        const at = this.at(slot);
        switch (object.kind) {
            case 'event':
                this.field(object, 'manualReset', at + SETTING, true);
                this.field(object, 'signaled', at + VALUE, true);
                // A reset by another process could not clear it.
                Object.defineProperty(object, 'pendingWake', { configurable: true, enumerable: true, get: () => false, set: () => {} });
                return;
            case 'semaphore':
                this.field(object, 'count', at + VALUE);
                this.field(object, 'max', at + SETTING);
                return;
            case 'mutex': {
                this.field(object, 'recursion', at + VALUE);
                this.field(object, 'abandoned', at + SETTING, true);
                const { words, pid } = this;
                Object.defineProperty(object, 'ownerThreadId', {
                    configurable: true, enumerable: true,
                    // Thread ids are those of one process. No thread here has a negative one.
                    get: () => {
                        const owner = Atomics.load(words, at + OWNER_PID);
                        return owner === 0 ? null : owner === pid ? Atomics.load(words, at + OWNER_THREAD) : -owner;
                    },
                    set: (thread: number | null) => {
                        Atomics.store(words, at + OWNER_THREAD, thread ?? 0);
                        Atomics.store(words, at + OWNER_PID, thread === null ? 0 : pid);
                    },
                });
            }
        }
    }

    private field(object: KernelSyncObject, name: string, word: number, flag = false): void {
        const { words } = this;
        Object.defineProperty(object, name, {
            configurable: true, enumerable: true,
            get: () => { const value = Atomics.load(words, word); return flag ? value !== 0 : value; },
            set: (value: number | boolean) => { Atomics.store(words, word, Number(value)); },
        });
    }

    /** The processes that hold the object in `slot`. */
    holders(slot: number): number[] {
        const at = this.at(slot) + HOLDER;
        return [...this.words.subarray(at, at + HOLDERS)].filter(pid => pid !== 0);
    }

    /** False when too many processes hold the object. */
    hold(slot: number, pid = this.pid): boolean {
        return this.whole(() => {
            const at = this.at(slot) + HOLDER, holders = this.words.subarray(at, at + HOLDERS);
            if (holders.includes(pid)) return true;
            const free = holders.indexOf(0);
            if (free >= 0) holders[free] = pid;
            return free >= 0;
        });
    }

    /** The last holder takes the object and its name with it. */
    release(slot: number, pid = this.pid): void {
        this.whole(() => {
            const at = this.at(slot), holders = this.words.subarray(at + HOLDER, at + HOLDER + HOLDERS);
            const held = holders.indexOf(pid);
            if (held >= 0) holders[held] = 0;
            if (holders.every(holder => holder === 0)) this.words[at + KIND] = 0;
        });
    }

    /** Windows closes the handles of a process that ends, and abandons its mutexes. */
    processEnded(pid: number): void {
        this.whole(() => {
            for (let slot = 0; slot < SLOTS; slot++) {
                const at = this.at(slot);
                if (this.words[at + KIND] === 0) continue;
                if (this.kindOf(slot) === 'mutex' && this.words[at + OWNER_PID] === pid) {
                    this.words[at + SETTING] = 1;
                    this.words[at + VALUE] = 0;
                    Atomics.store(this.words, at + OWNER_PID, 0);
                }
                this.release(slot, pid);
            }
        });
    }
}
