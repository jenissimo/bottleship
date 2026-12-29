import type { MemoryManager } from "../process";
import { STACK_ALLOCATION_GRANULARITY, threadStackReserve } from "./types";

const MIN_MAIN_STACK = 0x100000;

export function mainStackReserve(imageReserve: number): number {
    return threadStackReserve(MIN_MAIN_STACK, 0, imageReserve, MIN_MAIN_STACK);
}

export function allocateMainStack(memory: Pick<MemoryManager, "alloc">, size: number): { base: number; top: number } {
    const base = memory.alloc(size, "HEAP", undefined, STACK_ALLOCATION_GRANULARITY);
    return { base, top: base + size };
}
