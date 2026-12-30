/** What the machine is that the program runs on, and how much memory it has. */
import { fail, setLarge, type Guest, type SharedExports } from "../guest";
import { struct } from "../struct";
import { INVALID_PARAMETER } from "./file-guest";
import { GRANULARITY, LAST_ADDRESS, PAGE } from "./sections";

export interface SystemGuest extends Guest {
    /** wProcessorArchitecture, dwProcessorType, wProcessorLevel and wProcessorRevision, which agree with CPUID. */
    readonly processor: Readonly<{ architecture: number; type: number; level: number; revision: number }>;
    /** Bytes of memory that the program can have, and how many of them are left. */
    memoryStatus(): Readonly<{ total: number; available: number }>;
}

const SYSTEM_INFO = struct({
    architecture: "u16", reserved: "u16", page: "u32", lowest: "ptr", highest: "ptr", mask: "ptr",
    processors: "u32", type: "u32", granularity: "u32", level: "u16", revision: "u16",
});

function getSystemInfo(guest: SystemGuest, to: number): number {
    const { memory, processor, processors } = guest, at = SYSTEM_INFO[memory.pointerSize];
    if (!memory.usable(to, at.size)) return 0;
    const data = memory.data();
    data.setUint16(to + at.architecture, processor.architecture, true);
    data.setUint16(to + at.reserved, 0, true);
    memory.setU32(to + at.page, PAGE);
    memory.setPointer(to + at.lowest, GRANULARITY);
    // Not the end of the address space. Allocators walk down from here and want all that VirtualQuery does not deny them.
    memory.setPointer(to + at.highest, guest.memoryStatus().total - 1);
    memory.setPointer(to + at.mask, 2 ** processors - 1);
    memory.setU32(to + at.processors, processors);
    memory.setU32(to + at.type, processor.type);
    memory.setU32(to + at.granularity, GRANULARITY);
    data.setUint16(to + at.level, processor.level, true);
    data.setUint16(to + at.revision, processor.revision, true);
    return 0;
}

function getNumaHighestNodeNumber(guest: SystemGuest, to: number): number {
    if (!to) return fail(guest, INVALID_PARAMETER);
    if (guest.memory.usable(to, 4)) guest.memory.setU32(to, 0);
    return 1;
}

const MEMORY_STATUS = struct({
    length: "u32", load: "u32", total: "ptr", available: "ptr", totalPageFile: "ptr", availablePageFile: "ptr", totalVirtual: "ptr", availableVirtual: "ptr",
});
const STATUS_BYTES = 64;

function statusOf(guest: SystemGuest) {
    const { total, available } = guest.memoryStatus();
    // The size of the address space, which no program may take for the memory of the machine.
    const totalVirtual = LAST_ADDRESS[guest.memory.pointerSize] - GRANULARITY;
    return { load: Math.floor((total - available) / total * 100), total, available, totalVirtual, availableVirtual: Math.min(available, totalVirtual) };
}

function globalMemoryStatus(guest: SystemGuest, to: number): number {
    const { memory } = guest, at = MEMORY_STATUS[memory.pointerSize];
    if (!memory.usable(to, at.size)) return 0;
    const { load, total, available, totalVirtual, availableVirtual } = statusOf(guest);
    memory.setU32(to + at.length, at.size);
    memory.setU32(to + at.load, load);
    memory.setPointer(to + at.total, total);
    memory.setPointer(to + at.available, available);
    memory.setPointer(to + at.totalPageFile, total);
    memory.setPointer(to + at.availablePageFile, available);
    memory.setPointer(to + at.totalVirtual, totalVirtual);
    memory.setPointer(to + at.availableVirtual, availableVirtual);
    return 0;
}

function globalMemoryStatusEx(guest: SystemGuest, to: number): number {
    const { memory } = guest;
    if (!memory.readable(to, 4) || memory.u32(to) !== STATUS_BYTES) return fail(guest, INVALID_PARAMETER);
    if (!memory.usable(to, STATUS_BYTES)) return 0;
    const { load, total, available, totalVirtual, availableVirtual } = statusOf(guest);
    memory.setU32(to + 4, load);
    [total, available, total, available, totalVirtual, availableVirtual, 0].forEach((bytes, i) => setLarge(memory, to + 8 + i * 8, bytes));
    return 1;
}

export const SYSTEM_INFO_EXPORTS: SharedExports<SystemGuest> = {
    GetSystemInfo: ["p:v", getSystemInfo], GetNativeSystemInfo: ["p:v", getSystemInfo],
    GetNumaHighestNodeNumber: ["p:u", getNumaHighestNodeNumber],
    GlobalMemoryStatus: ["p:v", globalMemoryStatus], GlobalMemoryStatusEx: ["p:u", globalMemoryStatusEx],
};
