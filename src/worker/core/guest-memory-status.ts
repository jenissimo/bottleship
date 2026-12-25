import { System } from "./system";

const DEFAULT_MEMORY_BYTES = 256 * 1024 * 1024;

/**
 * Physical memory as the guest sees it, for every API that reports it: GlobalMemoryStatus
 * and the performance counters must give one answer.
 */
export function guestMemoryStatus(): { total: number; available: number } {
    const total = System.getInstance().process?.getCurrentMemory().length ?? DEFAULT_MEMORY_BYTES;
    return { total, available: Math.floor(total * 0.75) };
}