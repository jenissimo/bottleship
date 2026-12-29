/**
 * What WinAPI behaviour that exists once for i386 and AMD64 programs sees of its caller. Such code
 * works on plain numbers and knows neither register blocks nor stack frames: guest32.ts and
 * wwt/win64/shared.ts read the arguments, hand them over and return the result.
 */
import { decodeAnsi, encodeAnsiWithin } from "../core/memory/ansi-text";
import type { Scheduler } from "../core/scheduler/scheduler";
import { decodeAnsiString } from "../core/emulator-config-manager";
import { encodeAnsi } from "../modules/codepage-utils";
import type { PointerSize } from "./struct";

/**
 * Memory of the calling program. Guest memory ends far below 2^53, so addresses are exact, and
 * shared code must not cut them to 32 bits.
 *
 * An access that the program itself may not make faults on Win64. On i386 it reads zero or does
 * nothing. Probe first wherever Windows reports an error for it.
 */
export interface GuestMemory {
    readonly pointerSize: PointerSize;
    readable(address: number, size: number): boolean;
    writable(address: number, size: number): boolean;
    /** For a structure that Windows uses without a probe: false on i386, the fault itself on Win64. */
    usable(address: number, size: number): boolean;
    u8(address: number): number;
    u16(address: number): number;
    u32(address: number): number;
    i32(address: number): number;
    pointer(address: number): number;
    setU32(address: number, value: number): void;
    /** A negative value is written as a sign-extended handle. */
    setPointer(address: number, value: number): void;
    /** For reading, and for this turn only: the view goes stale when memory grows. */
    bytes(address: number, size: number): Uint8Array;
    /**
     * All of memory for work that must not look at every access: an address is an offset. Only for what
     * `readable` or `writable` admitted, and only for this turn, as `bytes`.
     */
    data(): DataView;
}

/** What WinAPI behaviour asks of the scheduler that runs the calling thread. */
export type GuestKernel = Pick<Scheduler,
    "syncObjects" | "getLastError" | "setLastError" | "captureLastError" | "getCurrentThreadId" | "getThreadStateById" | "isThreadAlive" | "reportFatalGuard" |
    "createEvent" | "setEvent" | "resetEvent" | "pulseEvent" | "hasWaitersForHandle" |
    "createMutex" | "releaseMutex" | "createSemaphore" | "releaseSemaphore" |
    "registerCriticalSectionOwner" | "clearCriticalSectionOwner" | "getCriticalSectionOwner" |
    "wakeMessageWaiters" | "registerCsLockSemaphore" | "unregisterCsLockSemaphore" | "getCsLockSemaphore" | "handsSectionsOver">
    & Partial<Pick<Scheduler, "onlySuspendedWaiters">>;

export interface Caller {
    /** The upper half of a result with the letter m. Nobody reads it on i386. */
    upper: number;
}

export interface Guest extends Caller {
    readonly memory: GuestMemory;
    readonly kernel: GuestKernel;
    /** Logical processors of the machine that the program sees. */
    readonly processors: number;
    /** The access violation of a program that made Windows write `size` bytes at `address` without a probe. */
    fault(address: number, size: number): number;
    /** Waits for the objects as WaitForMultipleObjectsEx does: the answer, or PARKED. */
    wait(handles: number[], all: boolean, timeoutMs: number, alertable: boolean): number;
    /** Parks the calling thread until `event` hands it the critical section, or lets it try again (see handsSectionsOver). */
    waitForSection(section: number, event: number): number;
}

/** The thread sleeps inside the call, and its scheduler supplies the result later. No function returns this value itself. */
export const PARKED = Number.MIN_SAFE_INTEGER;

/**
 * One exported function: its signature and its behaviour. The signature has a letter per argument,
 * a colon and the letter of the result:
 *   p pointer or SIZE_T, h handle, u unsigned 32 bits (also BOOL), i signed 32 bits, f FLOAT (only
 *     as an argument), v no result,
 *   q LARGE_INTEGER by value, which takes two arguments or two registers on i386. A number is exact
 *     up to 2^53,
 *   m WPARAM or LPARAM, which can be any 64 bits: the function gets the lower half and the upper
 *     half as two parameters. The upper one is 0 on i386. As the result it returns the lower half and
 *     leaves the upper one in guest.upper.
 * Win64 needs it. The upper half of a register is undefined for a 32-bit argument, and a handle is
 * returned sign-extended.
 */
export type SharedExport<G extends Caller = Guest> = readonly [signature: string, run: (guest: G, ...args: number[]) => number];
export type SharedExports<G extends Caller = Guest> = Readonly<Record<string, SharedExport<G>>>;

/** The A and W variants of a function that differ only in how they read text. */
export function ansiAndWide<G extends Guest = Guest, Result = number>(
    name: string, signature: string, run: (wide: boolean) => (guest: G, ...args: number[]) => Result,
): Record<string, readonly [signature: string, run: (guest: G, ...args: number[]) => Result]> {
    return { [name + "A"]: [signature, run(false)], [name + "W"]: [signature, run(true)] };
}

/**
 * For each parameter of a shared function its letter, M for an upper half, and the argument that holds it.
 * A LARGE_INTEGER takes `large` arguments.
 */
export function parametersOf(signature: string, large = 1): { letters: string; places: number[]; args: number; result: string } {
    const [given, result] = signature.split(":") as [string, string];
    const letters = given.replaceAll("m", "mM"), places: number[] = [];
    let args = 0;
    for (const letter of letters) {
        places.push(letter === "M" ? args - 1 : args);
        if (letter !== "M") args += letter === "q" ? large : 1;
    }
    return { letters, places, args, result };
}

/** Runs a shared function with `count` parameters read by `at`. The usual numbers of them take no array. */
export function invokeShared<G extends Caller, Source, Result = number>(
    run: (guest: G, ...args: number[]) => Result, guest: G, count: number, at: (source: Source, index: number) => number, source: Source,
): Result {
    switch (count) {
        case 0: return run(guest);
        case 1: return run(guest, at(source, 0));
        case 2: return run(guest, at(source, 0), at(source, 1));
        case 3: return run(guest, at(source, 0), at(source, 1), at(source, 2));
        case 4: return run(guest, at(source, 0), at(source, 1), at(source, 2), at(source, 3));
        case 5: return run(guest, at(source, 0), at(source, 1), at(source, 2), at(source, 3), at(source, 4));
        case 6: return run(guest, at(source, 0), at(source, 1), at(source, 2), at(source, 3), at(source, 4), at(source, 5));
        case 7: return run(guest, at(source, 0), at(source, 1), at(source, 2), at(source, 3), at(source, 4), at(source, 5), at(source, 6));
        default: return run(guest, ...Array.from({ length: count }, (_, i) => at(source, i)));
    }
}

export function fail(guest: Guest, error: number, result = 0): number {
    guest.kernel.setLastError(error);
    return result;
}

/** 64-bit Windows uses 32 bits of a HANDLE, sign-extended. Anything else names no object. */
export const handleValue = (low: number, high: number): number => high === (low >>> 31 ? 0xffffffff : 0) ? low : 0;

export function readHandle(memory: GuestMemory, address: number): number {
    const low = memory.u32(address);
    return memory.pointerSize === 4 ? low : handleValue(low, memory.u32(address + 4));
}

/** A 64-bit number that a double holds exactly. */
export function setLarge(memory: GuestMemory, address: number, value: number): void {
    memory.setU32(address, value >>> 0);
    memory.setU32(address + 4, Math.floor(value / 0x100000000));
}

/** A part of `data`, with the same conditions. */
export function dataAt(memory: GuestMemory, address: number, size: number): Uint8Array {
    const { buffer, byteOffset } = memory.data();
    return new Uint8Array(buffer, byteOffset + address, size);
}

const PAGE = 0x1000;

/** Zero-terminated text, ANSI in the code page of the program unless another one is given. Undefined when no terminator comes within `limit` characters. */
export function readText(memory: GuestMemory, address: number, wide: boolean, limit = 0x8000, codePage?: number): string | undefined {
    const unit = wide ? 2 : 1, stop = address + limit * unit;
    let end = address;
    // Page by page, because the page after the terminator need not exist.
    scan: for (;;) {
        if (end >= stop) return undefined;
        const run = Math.max(unit, (PAGE - end % PAGE) & -unit);
        const bytes = memory.bytes(end, Math.min(run, stop - end));
        if (!bytes.length) break;
        for (let i = 0; i < bytes.length; i += unit) {
            if (bytes[i] === 0 && (!wide || bytes[i + 1] === 0)) {
                end += i;
                break scan;
            }
        }
        end += bytes.length;
    }
    if (end === address) return "";
    const bytes = memory.bytes(address, end - address);
    if (!wide) return codePage === undefined ? decodeAnsi(bytes) : decodeAnsiString(bytes, 0, bytes.length, codePage);
    let text = "";
    for (let i = 0; i < bytes.length; i += 2) text += String.fromCharCode(bytes[i]! | bytes[i + 1]! << 8);
    return text;
}

/** Text as the program reads it, with its zero. */
export function encodeText(text: string, wide: boolean): Uint8Array {
    if (!wide) return Uint8Array.of(...encodeAnsi(text), 0);
    const bytes = new Uint8Array((text.length + 1) * 2), view = new DataView(bytes.buffer);
    for (let i = 0; i < text.length; ++i) view.setUint16(i * 2, text.charCodeAt(i), true);
    return bytes;
}

/** Zero-terminated text, cut where the buffer of `capacity` bytes or units ends, but not inside of a character. Returns how many there are before the zero. */
export function writeText(memory: GuestMemory, address: number, capacity: number, text: string, wide: boolean, codePage?: number): number {
    const ansi = wide ? undefined : encodeAnsiWithin(text, capacity - 1, codePage);
    const length = ansi && capacity > 0 ? ansi.length : Math.min(text.length, capacity - 1);
    if (length < 0 || !memory.usable(address, (length + 1) * (wide ? 2 : 1))) return 0;
    const to = memory.data();
    for (let i = 0; i <= length; ++i) {
        if (ansi) to.setUint8(address + i, i < length ? ansi[i]! : 0);
        else to.setUint16(address + i * 2, i < length ? text.charCodeAt(i) : 0, true);
    }
    return length;
}
