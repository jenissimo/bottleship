/**
 * Recursive locks of the C and C++ runtime libraries. They are critical sections in guest memory,
 * so a thread waits for one as it waits for any other, and keeps it while guest code runs.
 */
import { Mem } from "../core/memory/mem-accessor";
import { System } from "../core/system";
import { resolveHleExportAddress } from "../core/thunking/export-resolver";
import type { GuestCall } from "../core/thunking/guest-routine";
import type { ThunkResult } from "../core/thunking/thunk-dispatcher";

export const GUEST_LOCK_SIZE = 24;

function criticalSection(operation: string, lock: number): number | undefined {
    const handler = System.getInstance().process?.getModule("kernel32")?.exports?.[operation];
    const mem = Mem.getView();
    if (!handler || !mem) return undefined;
    const result = handler(null as never, mem, [lock]);
    return typeof result === "number" ? result : (result as ThunkResult).value;
}

/** An unlocked CRITICAL_SECTION: LockCount is -1, everything else zero. */
export function initGuestLock(lock: number): void {
    for (let at = 0; at < GUEST_LOCK_SIZE; at += 4) Mem.writeUint32(lock + at, at === 4 ? 0xffffffff : 0);
}

export function leaveGuestLock(lock: number): void { criticalSection("LeaveCriticalSection", lock); }

/** Takes the lock at once if it is free; otherwise the thread waits in EnterCriticalSection. */
export function* enterGuestLock(lock: number, scratch = 0): Generator<GuestCall, void, number> {
    if (criticalSection("TryEnterCriticalSection", lock) !== 0) return;
    const dispatcher = System.getInstance().process?.dispatcher;
    const fn = dispatcher ? resolveHleExportAddress(dispatcher, "kernel32", "EnterCriticalSection") : 0;
    yield { fn: fn ?? 0, args: [lock], tag: "EnterCriticalSection", scratch };
}
