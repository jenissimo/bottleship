/**
 * CRITICAL_SECTION. Its state is the structure in guest memory and nothing else: on i386 the inline
 * stubs (modules/kernel32/sync-stubs.ts) and the Wasm handlers take and free uncontended sections
 * there without asking.
 */
import { Logger, LogCategory } from "../../core/logger";
import type { Guest, GuestKernel, GuestMemory, SharedExports } from "../guest";
import { struct } from "../struct";

export const CRITICAL_SECTION = struct({
    DebugInfo: "ptr", LockCount: "i32", RecursionCount: "i32", OwningThread: "ptr", LockSemaphore: "ptr", SpinCount: "ptr",
});

const FREE = -1;
/** What Windows leaves in DebugInfo when it keeps no debug record. */
const NO_DEBUG_INFO = -1;
/** Asked NT 4 and 2000 to create the event at once. Never part of the count. */
const PREALLOCATE_EVENT = 0x80000000;
const CORRUPT_SECTION = 0x3009;

const isEvent = (kernel: GuestKernel, handle: number): boolean => handle !== 0 && kernel.syncObjects.kindOf(handle) === "event";

/** From here on `threadId` owns the section, entered once. */
export function takeCriticalSection(memory: GuestMemory, kernel: GuestKernel, section: number, threadId: number): void {
    const at = CRITICAL_SECTION[memory.pointerSize];
    memory.setU32(section + at.LockCount, 0);
    memory.setU32(section + at.RecursionCount, 1);
    memory.setPointer(section + at.OwningThread, threadId);
    kernel.registerCriticalSectionOwner(section, threadId);
}

/**
 * The auto-reset event that contenders wait for. The section shows it only while a thread may be
 * waiting (see releaseCriticalSection). The kernel keeps it for the next contention.
 */
export function lockEvent(memory: GuestMemory, kernel: GuestKernel, section: number): number {
    const field = section + CRITICAL_SECTION[memory.pointerSize].LockSemaphore;
    let event = memory.u32(field);
    if (!isEvent(kernel, event)) {
        // Memory that was never initialized holds no handle.
        const kept = kernel.getCsLockSemaphore(section);
        event = isEvent(kernel, kept) ? kept : kernel.createEvent(false, false);
        memory.setPointer(field, event);
    }
    // By this entry the end of a thread finds the sections that it took in guest code.
    kernel.registerCsLockSemaphore(section, event);
    return event;
}

function free({ memory, kernel }: Guest, section: number): void {
    const at = CRITICAL_SECTION[memory.pointerSize];
    memory.setU32(section + at.LockCount, FREE);
    memory.setU32(section + at.RecursionCount, 0);
    memory.setPointer(section + at.OwningThread, 0);
    memory.setPointer(section + at.LockSemaphore, 0);
    kernel.unregisterCsLockSemaphore(section);
    kernel.clearCriticalSectionOwner(section);
}

function usable({ memory }: Guest, section: number): boolean {
    if (memory.usable(section, CRITICAL_SECTION[memory.pointerSize].size)) return true;
    Logger.warn(LogCategory.KERNEL32, `Critical section 0x${section.toString(16)} is not in memory of the program`);
    return false;
}

function initialize(guest: Guest, section: number, spinCount: number): number {
    if (!usable(guest, section)) return 1;
    free(guest, section);
    guest.memory.setPointer(section + CRITICAL_SECTION[guest.memory.pointerSize].DebugInfo, NO_DEBUG_INFO);
    setSpinCount(guest, section, (spinCount & ~PREALLOCATE_EVENT) >>> 0);
    return 1;
}

/** Returns the previous count. On one processor Windows ignores the count and keeps 0. */
function setSpinCount(guest: Guest, section: number, count: number): number {
    if (!usable(guest, section)) return 0;
    const { memory, processors } = guest, field = section + CRITICAL_SECTION[memory.pointerSize].SpinCount;
    const previous = processors > 1 ? memory.u32(field) : 0;
    memory.setPointer(field, processors > 1 ? count : 0);
    return previous;
}

function deleteCriticalSection(guest: Guest, section: number): number {
    if (!usable(guest, section)) return 0;
    const { memory, kernel } = guest;
    kernel.syncObjects.closeEvent(kernel.getCsLockSemaphore(section));
    free(guest, section);
    memory.setPointer(section + CRITICAL_SECTION[memory.pointerSize].DebugInfo, 0);
    return 0;
}

/**
 * The owner, 0 when the section is free. Programs also use sections that they never initialized or
 * filled with zeros, and get away with it on Windows, so a state that no thread can have left is free.
 */
function settledOwner(guest: Guest, section: number, me: number): number {
    const { memory, kernel } = guest, at = CRITICAL_SECTION[memory.pointerSize];
    const owner = memory.u32(section + at.OwningThread);
    if (owner === me) {
        if (memory.i32(section + at.RecursionCount) <= 0) {
            memory.setU32(section + at.RecursionCount, 1);
            memory.setU32(section + at.LockCount, 0);
        }
        return owner;
    }
    const tracked = kernel.getCriticalSectionOwner(section);
    if (owner === 0) {
        if (tracked !== null) kernel.clearCriticalSectionOwner(section, tracked);
        if (memory.i32(section + at.RecursionCount) !== 0 || memory.i32(section + at.LockCount) > 0) free(guest, section);
        return 0;
    }
    if (kernel.getThreadStateById(owner) !== null) return owner;
    if (tracked !== null) {
        Logger.error(LogCategory.KERNEL32, `Critical section 0x${section.toString(16)}: no thread T${owner}, and T${tracked} took it`);
        kernel.reportFatalGuard(CORRUPT_SECTION, section, me);
        return owner;
    }
    Logger.warn(LogCategory.KERNEL32, `Critical section 0x${section.toString(16)}: no thread T${owner}, taken as free`);
    free(guest, section);
    return 0;
}

function enterAgain(memory: GuestMemory, section: number): void {
    const field = section + CRITICAL_SECTION[memory.pointerSize].RecursionCount;
    memory.setU32(field, memory.u32(field) + 1);
}

function tryEnter(guest: Guest, section: number): number {
    if (!usable(guest, section)) return 0;
    const { memory, kernel } = guest, me = kernel.getCurrentThreadId();
    const owner = settledOwner(guest, section, me);
    if (owner === me) enterAgain(memory, section);
    else if (owner === 0) takeCriticalSection(memory, kernel, section, me);
    else return 0;
    return 1;
}

function enter(guest: Guest, section: number): number {
    if (!usable(guest, section)) return 0;
    const { memory, kernel } = guest, me = kernel.getCurrentThreadId();
    const owner = settledOwner(guest, section, me);
    if (owner === me) {
        enterAgain(memory, section);
        return 0;
    }
    if (owner !== 0 && !kernel.isThreadAlive(owner)) {
        // It can never leave. Go on instead of waiting for ever.
        Logger.warn(LogCategory.KERNEL32, `Critical section 0x${section.toString(16)}: T${me} takes it, its owner T${owner} has ended`);
    } else if (owner !== 0) {
        const event = lockEvent(memory, kernel, section);
        // A release that found only suspended waiters on one processor leaves the old owner and the
        // signal: the section belongs to whoever consumes it.
        if (guest.processors > 1 || !kernel.syncObjects.tryWait([event], false, me, () => null).ready) {
            return guest.waitForSection(section, event);
        }
    }
    takeCriticalSection(memory, kernel, section, me);
    return 0;
}

function leave(guest: Guest, section: number): number {
    if (!usable(guest, section)) return 0;
    const { memory, kernel } = guest, at = CRITICAL_SECTION[memory.pointerSize];
    const owner = memory.u32(section + at.OwningThread), me = kernel.getCurrentThreadId();
    if (owner !== me && owner !== 0) {
        Logger.error(LogCategory.KERNEL32, `LeaveCriticalSection(0x${section.toString(16)}): T${owner} is the owner, not T${me}`);
        kernel.reportFatalGuard(CORRUPT_SECTION, section, me);
        return 0;
    }
    const recursion = memory.i32(section + at.RecursionCount);
    if (recursion > 1) memory.setU32(section + at.RecursionCount, recursion - 1);
    else releaseCriticalSection(guest, section, owner);
    return 0;
}

/**
 * The last release: hand the section to a waiter, or free it. A section nobody waits for loses its
 * LockSemaphore, because the i386 stubs and the Wasm handler release on their own only without one.
 */
export function releaseCriticalSection({ memory, kernel, processors }: Guest, section: number, owner: number): void {
    const at = CRITICAL_SECTION[memory.pointerSize];
    const event = memory.u32(section + at.LockSemaphore), known = isEvent(kernel, event);
    const awaited = known && kernel.hasWaitersForHandle(event);
    if (event !== 0 && !awaited) {
        // A signal left on the event would let the next contender take an owned section.
        if (known) kernel.resetEvent(event);
        memory.setPointer(section + at.LockSemaphore, 0);
    }
    memory.setU32(section + at.RecursionCount, 0);
    // On one processor the waiter wakes up as the owner, so the section never looks free. With more,
    // it is free for whoever comes first (see Scheduler.waitForCriticalSection).
    if (!awaited || processors > 1) {
        memory.setU32(section + at.LockCount, FREE);
        memory.setPointer(section + at.OwningThread, 0);
    }
    kernel.clearCriticalSectionOwner(section, owner);
    if (awaited) kernel.setEvent(event);
}

export const CRITICAL_SECTION_EXPORTS: SharedExports = {
    InitializeCriticalSection: ["p:u", (guest, section) => initialize(guest, section, 0)],
    InitializeCriticalSectionAndSpinCount: ["pu:u", initialize],
    InitializeCriticalSectionEx: ["puu:u", (guest, section, spinCount) => initialize(guest, section, spinCount)],
    SetCriticalSectionSpinCount: ["pu:u", setSpinCount],
    DeleteCriticalSection: ["p:u", deleteCriticalSection],
    TryEnterCriticalSection: ["p:u", tryEnter],
    EnterCriticalSection: ["p:u", enter],
    LeaveCriticalSection: ["p:u", leave],
};
