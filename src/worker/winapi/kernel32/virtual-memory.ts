/**
 * VirtualAlloc and the functions around it. What they accept, in which order they look at their arguments and
 * the errors were measured on Windows 11. The memory itself, and what is where, belongs to a PageStore.
 */
import { LogCategory, Logger } from "../../core/logger";
import { fail, type Guest, type GuestMemory, type SharedExports } from "../guest";
import { struct, type Layout } from "../struct";
import { ACCESS_DENIED, BAD_LENGTH, INVALID_HANDLE, INVALID_PARAMETER, NOACCESS, NOT_ENOUGH_MEMORY, NOT_SUPPORTED } from "./file-guest";
import type { Handles } from "./handles";
import {
    GRANULARITY, INVALID_ADDRESS, isExecutable, isPrivate, LAST_ADDRESS, PAGE, pageEnd, USER_MAPPED_FILE, type Sections, type View,
} from "./sections";

const PRIVILEGE_NOT_HELD = 1314;

export const MEM_COMMIT = 0x1000, MEM_RESERVE = 0x2000, MEM_DECOMMIT = 0x4000, MEM_RELEASE = 0x8000, MEM_FREE = 0x10000;
export const MEM_PRIVATE = 0x20000, MEM_MAPPED = 0x40000, MEM_IMAGE = 0x1000000;
const MEM_RESET = 0x80000, MEM_TOP_DOWN = 0x100000, MEM_WRITE_WATCH = 0x200000, MEM_PHYSICAL = 0x400000, MEM_ROTATE = 0x800000;
const MEM_RESET_UNDO = 0x1000000, MEM_LARGE_PAGES = 0x20000000;
const MEM_ALL = MEM_COMMIT | MEM_RESERVE | MEM_RESET | MEM_TOP_DOWN | MEM_WRITE_WATCH | MEM_PHYSICAL | MEM_ROTATE | MEM_RESET_UNDO | MEM_LARGE_PAGES;
const LARGE_PAGE = 0x200000;

export const PAGE_NOACCESS = 1, PAGE_READONLY = 2, PAGE_READWRITE = 4, PAGE_EXECUTE_READ = 0x20, PAGE_EXECUTE_READWRITE = 0x40;
export const PAGE_EXECUTE_WRITECOPY = 0x80, PAGE_GUARD = 0x100;
/** PAGE_GUARD, PAGE_NOCACHE and PAGE_WRITECOMBINE, of which a page can have one. */
const PAGE_MODIFIERS = 0x700;
/** Two more modifiers that Windows knows and refuses for memory of a program. */
const PAGE_UNSUPPORTED = 0x1800;
/** Speaks of control flow guard and is no part of the protection. */
const PAGE_TARGETS_INVALID = 0x40000000;

/** Pages of which VirtualQuery tells the same. */
export interface PageRun {
    /** Usually the page that was asked for. */
    base: number;
    size: number;
    /** Where the allocation begins, 0 for free pages. */
    allocation: number;
    /** What the allocation was made with, 0 for free pages. */
    given: number;
    state: number;
    /** 0 for reserved pages, PAGE_NOACCESS for free ones. */
    protection: number;
    type: number;
}

/** The memory of the program in pages. Every range that it gets consists of whole pages. */
export interface PageStore {
    /** Memory ends here. The address space goes on, but nothing can be there. */
    readonly limit: number;
    /** For a page below `limit`. It is the same object every time. */
    describe(page: number): Readonly<PageRun>;
    /** What VirtualAlloc has reserved around the page, or the memory of a section. */
    reservation(page: number): Readonly<{ base: number; size: number }> | null;
    /** Reserves zeroed memory at `base`, or anywhere when that is 0. Returns 0 when there is no room. */
    reserve(base: number, size: number, protection: number, commit: boolean, topDown: boolean): number;
    /** Committed pages keep their bytes and get the protection. */
    commit(page: number, size: number, protection: number): boolean;
    decommit(page: number, size: number): void;
    /** Gives up the reservation that begins at `base`. */
    release(base: number): void;
    /** The protection that the first page had, or 0 when these are not committed pages of one allocation. */
    protect(page: number, size: number, protection: number): number;
    /** The program has changed code. `size` is 0 for all of its code. */
    changed(address: number, size: number): void;
}

export interface PageGuest extends Guest {
    readonly pages: PageStore;
    readonly sections: Pick<Sections, "viewAt" | "admits" | "owns">;
    readonly handles: Pick<Handles, "isOwnProcess">;
}

const pageOf = (address: number): number => Math.floor(address / PAGE) * PAGE;

/** The program can have memory above the address space of a 32-bit process when it was given more than 2 GB. */
const lastAddress = ({ memory, pages }: PageGuest): number => Math.max(LAST_ADDRESS[memory.pointerSize], pages.limit);

const isImage = ({ pages }: PageGuest, page: number): boolean => page < pages.limit && pages.describe(page).type === MEM_IMAGE;

/** The protection that pages get for an argument, or the error below zero. */
function protectionFrom(given: number): number {
    const kind = given & 0xff, protection = isExecutable(kind) ? given & ~PAGE_TARGETS_INVALID : given, modifier = protection & PAGE_MODIFIERS;
    if (!kind || kind & (kind - 1) || protection & ~(0xff | PAGE_MODIFIERS | PAGE_UNSUPPORTED)) return -INVALID_PARAMETER;
    if (protection & PAGE_UNSUPPORTED) return -NOT_SUPPORTED;
    return modifier & (modifier - 1) || (modifier && kind === PAGE_NOACCESS) ? -INVALID_PARAMETER : protection;
}

function isAllocationType(type: number, size: number, wide: boolean): boolean {
    const what = type & (MEM_COMMIT | MEM_RESERVE);
    if (type & ~MEM_ALL) return false;
    if (type & (MEM_RESET | MEM_RESET_UNDO)) return type === MEM_RESET || type === MEM_RESET_UNDO;
    if (!what || (type & MEM_PHYSICAL && what !== MEM_RESERVE)) return false;
    if (type & MEM_LARGE_PAGES) return what === (MEM_COMMIT | MEM_RESERVE) && size % LARGE_PAGE === 0;
    return !(type & MEM_WRITE_WATCH) || (what & MEM_RESERVE) !== 0 || !wide;
}

/**
 * All views of a section have the same pages here, and `given` stands for the protection of each view. So a view
 * that asks for its own protection leaves the other ones theirs.
 */
const inView = ({ pages }: PageGuest, view: View, page: number, protection: number): number =>
    protection === view.protection ? pages.describe(page).given : protection;

/** Returns the address, or the error below zero. */
function allocate(guest: PageGuest, address: number, size: number, type: number, given: number): number {
    const { memory: { pointerSize }, pages, sections } = guest, wide = pointerSize === 8, protection = protectionFrom(given);
    if (!size || !isAllocationType(type, size, wide)) return -INVALID_PARAMETER;
    if (protection < 0) return protection;
    if (type & MEM_LARGE_PAGES) return -PRIVILEGE_NOT_HELD;
    const last = lastAddress(guest), page = pageOf(address), length = pageEnd(address + size) - page;
    if (type & (MEM_RESET | MEM_RESET_UNDO)) {
        // The program does not need the contents any more, which is no reason for us to clear them.
        const range = pages.reservation(page);
        if (isImage(guest, page)) return -USER_MAPPED_FILE;
        return range && page === address && page + length <= range.base + range.size ? address : -INVALID_ADDRESS;
    }
    if (size > last || (address && address < GRANULARITY)) return -INVALID_PARAMETER;
    if (address + size > last) return wide ? -INVALID_PARAMETER : -INVALID_ADDRESS;

    if (address && !(type & MEM_RESERVE)) {
        const view = sections.viewAt(page, length), range = pages.reservation(page);
        if (view ? !sections.admits(page, protection & 0xff) : isPrivate(protection)) return -INVALID_PARAMETER;
        if (!range) return isImage(guest, page) ? -ACCESS_DENIED : -INVALID_ADDRESS;
        if (page + length > range.base + range.size || (!view && sections.owns(page))) return -INVALID_ADDRESS;
        return pages.commit(page, length, view ? inView(guest, view, page, protection) : protection) ? page : -INVALID_ADDRESS;
    }
    if (isPrivate(protection)) return -INVALID_PARAMETER;
    const base = address - address % GRANULARITY;
    return pages.reserve(base, pageEnd(address + size) - base, protection, (type & MEM_COMMIT) !== 0, (type & MEM_TOP_DOWN) !== 0)
        || (base ? -INVALID_ADDRESS : -NOT_ENOUGH_MEMORY);
}

const isFreeType = (type: number, size: number): boolean => type === MEM_DECOMMIT || (type === MEM_RELEASE && !size);

/** Returns the error, 0 for none. */
function free(guest: PageGuest, address: number, size: number, type: number): number {
    const { memory: { pointerSize }, pages, sections } = guest, last = lastAddress(guest), page = pageOf(address);
    if (!isFreeType(type, size) || size > last) return INVALID_PARAMETER;
    if (address + size > last) return pointerSize === 8 ? INVALID_PARAMETER : INVALID_ADDRESS;
    // UnmapViewOfFile gives views back.
    if (sections.owns(page)) return sections.viewAt(page) ? INVALID_PARAMETER : INVALID_ADDRESS;
    const range = pages.reservation(page);
    if (!range) return isImage(guest, page) ? INVALID_PARAMETER : INVALID_ADDRESS;
    if (!size && page !== range.base) return INVALID_ADDRESS;
    const length = size ? pageEnd(address + size) - page : range.size;
    if (page + length > range.base + range.size) return INVALID_PARAMETER;
    if (type === MEM_RELEASE) pages.release(page);
    else pages.decommit(page, length);
    return 0;
}

/** Returns the error, 0 for none. Most errors come with an old protection of PAGE_NOACCESS. */
function protect(guest: PageGuest, address: number, size: number, given: number, to: number): number {
    const { memory, pages, sections } = guest, wide = memory.pointerSize === 8, last = lastAddress(guest);
    if (!memory.writable(to, 4)) return NOACCESS;
    const refuse = (error: number, old = PAGE_NOACCESS): number => {
        memory.setU32(to, old);
        return error;
    };
    const protection = protectionFrom(given), page = pageOf(address), length = pageEnd(address + size) - page;
    if (!size || protection === -INVALID_PARAMETER) return wide ? INVALID_PARAMETER : refuse(INVALID_PARAMETER, 0);
    if (protection < 0) return refuse(-protection);
    if (address + size > last) return wide ? INVALID_PARAMETER : refuse(INVALID_ADDRESS);
    const view = sections.viewAt(page, length);
    if (page + length > pages.limit || (!view && sections.viewAt(page))) return refuse(INVALID_ADDRESS);
    const { given: block, type } = pages.describe(page);
    if (view ? !sections.admits(page, protection & 0xff) : isPrivate(protection) && type !== MEM_IMAGE) return refuse(INVALID_PARAMETER);
    const old = pages.protect(page, length, view && protection === view.protection ? block : protection);
    if (!old) return refuse(INVALID_ADDRESS);
    // It can be in one of the pages.
    if (memory.writable(to, 4)) memory.setU32(to, view && old === block ? view.protection : old);
    return 0;
}

const INFORMATION = struct({ base: "ptr", allocation: "ptr", given: "u32", bytes: "ptr", state: "u32", protection: "u32", type: "u32" });

/** Programs that check pointers with VirtualQuery do it all the time, so nothing is allocated for an answer. */
function answer(
    memory: GuestMemory, at: Layout<"base" | "allocation" | "given" | "bytes" | "state" | "protection" | "type">, to: number,
    base: number, allocation: number, given: number, size: number, state: number, protection: number, type: number,
): number {
    const data = memory.data();
    if (memory.pointerSize === 8) {
        for (let i = 4; i < at.size; i += 8) data.setUint32(to + i, 0, true);
        data.setUint32(to + at.base + 4, Math.floor(base / 2 ** 32), true);
        data.setUint32(to + at.allocation + 4, Math.floor(allocation / 2 ** 32), true);
        data.setUint32(to + at.bytes + 4, Math.floor(size / 2 ** 32), true);
    }
    data.setUint32(to + at.base, base, true);
    data.setUint32(to + at.allocation, allocation, true);
    data.setUint32(to + at.given, given, true);
    data.setUint32(to + at.bytes, size, true);
    data.setUint32(to + at.state, state, true);
    data.setUint32(to + at.protection, protection, true);
    data.setUint32(to + at.type, type, true);
    return at.size;
}

function virtualQuery(guest: PageGuest, address: number, to: number, length: number): number {
    const { memory, pages, sections } = guest, at = INFORMATION[memory.pointerSize], page = pageOf(address), last = lastAddress(guest);
    if (length < at.size) return fail(guest, BAD_LENGTH);
    if (!memory.writable(to, at.size)) return fail(guest, NOACCESS);
    if (page >= last) return fail(guest, INVALID_PARAMETER);
    // Where memory ends, Wine says the same. As free memory an allocator would want all of it, and a walk
    // through the address space needs a size to go on by.
    if (page >= pages.limit) return answer(memory, at, to, page, pages.limit, PAGE_NOACCESS, last - page, MEM_RESERVE, PAGE_NOACCESS, MEM_PRIVATE);
    const { base, size, allocation, given, state, protection, type } = pages.describe(page), view = sections.viewAt(page);
    if (!view) return answer(memory, at, to, base, allocation, given, size, state, protection, type);
    return answer(memory, at, to, base, view.base, view.protection, Math.min(size, view.base + view.size - base), state,
        protection === given ? view.protection : protection, MEM_MAPPED);
}

function virtualAlloc(guest: PageGuest, address: number, size: number, type: number, protection: number): number {
    const result = allocate(guest, address, size, type, protection);
    if (result > 0) return result;
    Logger.warn(LogCategory.KERNEL32,
        `VirtualAlloc(0x${address.toString(16)}, 0x${size.toString(16)}, 0x${type.toString(16)}, 0x${protection.toString(16)}): error ${-result}`);
    return fail(guest, -result);
}

function virtualFree(guest: PageGuest, address: number, size: number, type: number): number {
    const error = free(guest, address, size, type);
    if (!error) return 1;
    Logger.warn(LogCategory.KERNEL32, `VirtualFree(0x${address.toString(16)}, 0x${size.toString(16)}, 0x${type.toString(16)}): error ${error}`);
    return fail(guest, error);
}

function virtualProtect(guest: PageGuest, address: number, size: number, protection: number, to: number): number {
    const error = protect(guest, address, size, protection, to);
    return error ? fail(guest, error) : 1;
}

/** The memory of another process is not at hand. Windows says the same of a handle without the right to it. */
function whose(guest: PageGuest, process: number): number {
    const own = guest.handles.isOwnProcess(process);
    return own ? 0 : own === undefined ? INVALID_HANDLE : ACCESS_DENIED;
}

/** A launcher that wants memory in its child gets some of ours. */
const isProcess = (guest: PageGuest, process: number): boolean => guest.handles.isOwnProcess(process) !== undefined;

function virtualAllocEx(guest: PageGuest, process: number, address: number, size: number, type: number, protection: number): number {
    return isProcess(guest, process) ? virtualAlloc(guest, address, size, type, protection) : fail(guest, INVALID_HANDLE);
}

function virtualFreeEx(guest: PageGuest, process: number, address: number, size: number, type: number): number {
    return !isFreeType(type, size) || isProcess(guest, process) ? virtualFree(guest, address, size, type) : fail(guest, INVALID_HANDLE);
}

function virtualProtectEx(guest: PageGuest, process: number, address: number, size: number, protection: number, to: number): number {
    if (!guest.memory.writable(to, 4)) return fail(guest, NOACCESS);
    const error = protectionFrom(protection) < 0 ? 0 : whose(guest, process);
    return error ? fail(guest, error) : virtualProtect(guest, address, size, protection, to);
}

function virtualQueryEx(guest: PageGuest, process: number, address: number, to: number, length: number): number {
    if (length < INFORMATION[guest.memory.pointerSize].size) return fail(guest, BAD_LENGTH);
    const error = whose(guest, process);
    return error ? fail(guest, error) : virtualQuery(guest, address, to, length);
}

/** All memory is locked, for nothing is ever written to a disk. */
function virtualLock(guest: PageGuest, address: number, size: number): number {
    if (!size) return fail(guest, INVALID_PARAMETER);
    return guest.memory.readable(address, size) ? 1 : fail(guest, NOACCESS);
}

const virtualUnlock = (guest: PageGuest, _address: number, size: number): number => size ? 1 : fail(guest, INVALID_PARAMETER);

/** Without an address or a size it means all of the program. */
function flushInstructionCache({ pages }: PageGuest, _process: number, address: number, size: number): number {
    pages.changed(address, address ? size : 0);
    return 1;
}

const isBadReadPtr = ({ memory }: Guest, address: number, size: number): number => size && !memory.readable(address, size) ? 1 : 0;
const isBadWritePtr = ({ memory }: Guest, address: number, size: number): number => size && !memory.writable(address, size) ? 1 : 0;
/** Windows only tries to read there. */
const isBadCodePtr = ({ memory }: Guest, address: number): number => memory.readable(address, 1) ? 0 : 1;

/** The text may end anywhere before `limit` characters. What comes after its end does not matter. */
const isBadStringPtr = (unit: 1 | 2) => ({ memory }: Guest, address: number, limit: number): number => {
    for (let at = address, end = address + limit * unit; at < end;) {
        const size = Math.max(unit, Math.min(end - at, (PAGE - at % PAGE) & -unit));
        if (!memory.readable(at, size)) return 1;
        const data = memory.data();
        for (const stop = at + size; at < stop; at += unit) {
            if (!(unit === 1 ? data.getUint8(at) : data.getUint16(at, true))) return 0;
        }
    }
    return 0;
};

export const VIRTUAL_MEMORY_EXPORTS: SharedExports<PageGuest> = {
    VirtualAlloc: ["ppuu:p", virtualAlloc], VirtualAllocEx: ["hppuu:p", virtualAllocEx],
    VirtualFree: ["ppu:u", virtualFree], VirtualFreeEx: ["hppu:u", virtualFreeEx],
    VirtualProtect: ["ppup:u", virtualProtect], VirtualProtectEx: ["hppup:u", virtualProtectEx],
    VirtualQuery: ["ppp:p", virtualQuery], VirtualQueryEx: ["hppp:p", virtualQueryEx],
    VirtualLock: ["pp:u", virtualLock], VirtualUnlock: ["pp:u", virtualUnlock],
    FlushInstructionCache: ["hpp:u", flushInstructionCache], GetLargePageMinimum: [":p", () => LARGE_PAGE],
    IsBadReadPtr: ["pp:u", isBadReadPtr], IsBadHugeReadPtr: ["pp:u", isBadReadPtr],
    IsBadWritePtr: ["pp:u", isBadWritePtr], IsBadHugeWritePtr: ["pp:u", isBadWritePtr],
    IsBadCodePtr: ["p:u", isBadCodePtr], IsBadStringPtrA: ["pp:u", isBadStringPtr(1)], IsBadStringPtrW: ["pp:u", isBadStringPtr(2)],
};
