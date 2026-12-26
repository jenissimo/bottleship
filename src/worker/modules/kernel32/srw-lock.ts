/**
 * Slim reader/writer locks. The SRWLOCK word in guest memory is the whole state of a lock, so that the
 * guest stubs (sync-stubs.ts) take and free one with `lock cmpxchg`. Its bits are those of Windows:
 * held, threads are queued, and from bit 4 on the number of shared holders, 0 for an exclusive one.
 * While threads are queued the stubs leave every call to the handlers. The queue itself is an event.
 */

import { Mem } from "../../core/memory/mem-accessor";

export const SRW_HELD = 1, SRW_QUEUED = 2, SRW_SHARE = 16;

export interface SrwEvents {
    createEvent(manualReset: boolean, initialState: boolean): number;
    setEvent(handle: number): boolean;
    hasWaitersForHandle(handle: number): boolean;
    nextSrwWaiterShares(handle: number): boolean;
}

/** Lock -> the event its queued threads wait on. Condition variables have theirs here too. */
// @participant(kernel32)
const waitEvents = new Map<number, number>();

export function resetSrwLock(lockPtr: number): void {
    if (!lockPtr) return;
    waitEvents.delete(lockPtr);
    Mem.writeUint32(lockPtr, 0);
}

/** Drop every host-side SRWLOCK record on game switch (guest memory is rewound). */
export function resetAllSrwLocks(): void {
    waitEvents.clear();
}

export function captureSrwLocks(): Array<[number, number]> {
    return [...waitEvents];
}

export function restoreSrwLocks(state: Array<[number, number]>): void {
    waitEvents.clear();
    for (const [ptr, event] of state) waitEvents.set(ptr, event);
}

export function ensureSrwWaitEvent(lockPtr: number, sched: Pick<SrwEvents, "createEvent">): number {
    let event = waitEvents.get(lockPtr);
    if (event === undefined) waitEvents.set(lockPtr, event = sched.createEvent(false, false));
    return event;
}

const heldAs = (word: number, exclusive: boolean) => (word & SRW_HELD) !== 0 && (word < SRW_SHARE) === exclusive;
const canTake = (word: number, exclusive: boolean) => (word & SRW_HELD) === 0 || (!exclusive && !heldAs(word, true));
const taken = (word: number, exclusive: boolean) => (exclusive ? word : word + SRW_SHARE) | SRW_HELD;

export function tryAcquireSrwLock(lockPtr: number, exclusive: boolean): boolean {
    const old = Mem.updateUint32(lockPtr, word => canTake(word, exclusive) ? taken(word, exclusive) : word);
    return old !== null && canTake(old, exclusive);
}

/**
 * Takes the lock, or announces that this thread is about to wait for it: from then on a release by
 * another processor comes to releaseSrwLock, however soon after this it is.
 */
export function acquireSrwLockOrQueue(lockPtr: number, exclusive: boolean): boolean {
    const old = Mem.updateUint32(lockPtr, word => canTake(word, exclusive) ? taken(word, exclusive) : word | SRW_QUEUED);
    return old !== null && canTake(old, exclusive);
}

/**
 * Frees one hold. A free lock goes to the queue: to an exclusive waiter, or to all shared ones up to the
 * next exclusive. With a second processor they only wake, and try again (enterSrwLockWithContext).
 */
export function releaseSrwLock(lockPtr: number, exclusive: boolean, sched: SrwEvents): void {
    const last = (word: number) => word < 2 * SRW_SHARE;
    const old = Mem.updateUint32(lockPtr, word =>
        !heldAs(word, exclusive) ? word : last(word) ? word & SRW_QUEUED : word - SRW_SHARE);
    if (old === null || !heldAs(old, exclusive) || !last(old) || (old & SRW_QUEUED) === 0) return;
    const event = waitEvents.get(lockPtr);
    const awaited = () => event !== undefined && sched.hasWaitersForHandle(event);
    if (awaited()) {
        const shares = sched.nextSrwWaiterShares(event!);
        sched.setEvent(event!);
        while (shares && !heldAs(Mem.readUint32(lockPtr) ?? 0, true) && awaited() && sched.nextSrwWaiterShares(event!)) sched.setEvent(event!);
    }
    if (!awaited()) Mem.updateUint32(lockPtr, word => word & ~SRW_QUEUED);
}
