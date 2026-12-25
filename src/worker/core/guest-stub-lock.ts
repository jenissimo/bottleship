/** What StubLock (wwt/processors/stub-lock.ts) offers to host code. */
interface GuestStubLock {
    /** Returns whether the caller has to release it. */
    acquire(): boolean;
    release(): void;
}

// @transient(set with the CPU, null on one processor)
let lock: GuestStubLock | null = null;

export function setGuestStubLock(value: GuestStubLock | null): void { lock = value; }

/**
 * Host code that looks at data of the guest's inline stubs (critical sections, the heap slab) and
 * then changes it, does so between these two calls: another processor may run such a stub meanwhile.
 * Nothing in between may wait for the guest. Pass the result on.
 */
export function lockGuestStubs(): boolean { return lock !== null && lock.acquire(); }
export function unlockGuestStubs(locked: boolean): void { if (locked) lock!.release(); }
