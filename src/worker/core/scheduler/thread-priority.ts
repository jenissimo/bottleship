/**
 * NT thread priorities. A thread's BASE priority is its process class base plus the relative
 * value SetThreadPriority set (IDLE and TIME_CRITICAL saturate); its CURRENT priority adds
 * the dynamic boosts the dispatcher applies, which stay below the real-time range.
 */

export const IDLE_PRIORITY_CLASS = 0x40;

// @transient(constant table)
const CLASS_BASES = new Map([[IDLE_PRIORITY_CLASS, 4], [0x4000, 6], [0x20, 8], [0x8000, 10], [0x80, 13], [0x100, 24]]);
export const NORMAL_PRIORITY_CLASS = 0x20;
const REALTIME_PRIORITY_CLASS = 0x100;

/** IDLE and TIME_CRITICAL are valid in every class. REALTIME has a wider adjustment range. */
export function isValidThreadPriority(priorityClass: number, relative: number): boolean {
    if (relative === -15 || relative === 15) return true;
    return priorityClass === REALTIME_PRIORITY_CLASS
        ? relative >= -7 && relative <= 6
        : relative >= -2 && relative <= 2;
}

/** Lowest real-time priority; dynamic boosts cap one below it. */
export const LOW_REALTIME_PRIORITY = 16;

/** The base priority for a class and a relative thread priority, or null for an unknown class. */
export function basePriority(priorityClass: number, relative: number): number | null {
    const base = CLASS_BASES.get(priorityClass);
    if (base === undefined) return null;
    const realtime = priorityClass === REALTIME_PRIORITY_CLASS;
    if (relative === -15) return realtime ? 16 : 1;
    if (relative === 15) return realtime ? 31 : 15;
    return Math.max(realtime ? 16 : 1, Math.min(realtime ? 31 : 15, base + relative));
}
