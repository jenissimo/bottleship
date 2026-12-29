/** The table of handles: closing and duplicating them, and what belongs to a handle and not to its object. */
import {
    HANDLE_FLAG_INHERIT, HANDLE_FLAG_PROTECT_FROM_CLOSE, IO_COMPLETION_ALL_ACCESS, type HandleAttributes,
} from "../../core/resources/system-resource-provider";
import { fail, type Guest, type SharedExports } from "../guest";
import { ACCESS_DENIED, INVALID_HANDLE, INVALID_PARAMETER, NO_SYSTEM_RESOURCES, NOACCESS } from "./file-guest";
import { sectionRights } from "./sections";

const CALL_NOT_IMPLEMENTED = 120;
const DUPLICATE_CLOSE_SOURCE = 1, DUPLICATE_SAME_ACCESS = 2;
/** STANDARD_RIGHTS_ALL and every right that is particular to a kind of object. */
export const ALL_ACCESS = 0x001fffff;

/** What GetCurrentProcess and GetCurrentThread return. */
export const CURRENT_PROCESS = 0xffffffff, CURRENT_THREAD = 0xfffffffe;
/** From here on a number names something of the caller, which is also its session or one of its tokens. No table has it. */
const FIRST_PSEUDO = 0xfffffffa;

/** Kernel objects behind handles of the calling program. */
export interface Handles {
    /** The handle, or 0 when the table is full. */
    add<T extends { readonly kind: string }>(object: T): number;
    get(handle: number): { readonly kind?: string } | null | undefined;
    /**
     * Takes a handle out of the table, and the object ends with its last one. False when there is no such
     * handle. A file that is deleted with its last handle is gone when the promise is done.
     */
    close(handle: number): boolean | Promise<unknown>;
    /** Another handle for what a handle of the table names, or for the process or thread of the caller. 0 when the table is full. */
    duplicate(handle: number): number;
    /** Undefined when the table has no such handle. */
    attributes(handle: number): HandleAttributes | undefined;
    setAttributes(handle: number, attributes: HandleAttributes): void;
    /** Whether `handle` names the process of the caller. Undefined when it names no process. */
    isOwnProcess(handle: number): boolean | undefined;
}

export interface HandleGuest extends Guest {
    readonly handles: Handles;
    /** What GetStdHandle returns for the input, the output and errors. */
    readonly standard: number[];
    /** The calling thread waits for `work`, which resolves to what the function answers. Returns PARKED. */
    park(work: Promise<number>): number;
}

/** The program has no input. Its output and its errors have numbers that no table has. */
export const standardHandles = (): number[] => [0, 1, 2];
export const isStandardOutput = (handle: number): boolean => handle === 1 || handle === 2;
const STANDARD_ATTRIBUTES: HandleAttributes = { grantedAccess: ALL_ACCESS, flags: 0 };

const attributesOf = ({ handles }: HandleGuest, handle: number): HandleAttributes | undefined =>
    isStandardOutput(handle) ? STANDARD_ATTRIBUTES : handles.attributes(handle);

/** False when `handle` is none or may not be closed. */
function closeHandle({ handles }: HandleGuest, handle: number): boolean | Promise<unknown> {
    if (handle >= FIRST_PSEUDO || isStandardOutput(handle)) return true;
    const attributes = handles.attributes(handle);
    return attributes !== undefined && !(attributes.flags & HANDLE_FLAG_PROTECT_FROM_CLOSE) && handles.close(handle);
}

const close = (done: number, failed: number) => (guest: HandleGuest, handle: number): number => {
    const closed = closeHandle(guest, handle);
    if (!closed) return fail(guest, INVALID_HANDLE, failed);
    return closed === true ? done : guest.park(closed.then(() => done));
};

function getHandleInformation(guest: HandleGuest, handle: number, to: number): number {
    const flags = handle >= CURRENT_THREAD ? 0 : attributesOf(guest, handle)?.flags;
    if (flags === undefined) return fail(guest, INVALID_HANDLE);
    if (!guest.memory.writable(to, 4)) return guest.fault(to, 4);
    guest.memory.setU32(to, flags);
    return 1;
}

function setHandleInformation(guest: HandleGuest, handle: number, mask: number, flags: number): number {
    if (handle >= CURRENT_THREAD) return fail(guest, ACCESS_DENIED);
    const attributes = attributesOf(guest, handle), changed = mask & (HANDLE_FLAG_INHERIT | HANDLE_FLAG_PROTECT_FROM_CLOSE);
    if (!attributes) return fail(guest, INVALID_HANDLE);
    guest.handles.setAttributes(handle, { ...attributes, flags: attributes.flags & ~changed | flags & changed });
    return 1;
}

/** What `access` asks for of the rights `all` that the object has. */
function grant(access: number, all: number): number {
    if (access & 0x12000000) access |= all; // GENERIC_ALL, MAXIMUM_ALLOWED
    if (access & 0x80000000) access |= 0x00020001;
    if (access & 0x40000000) access |= 0x00020002;
    if (access & 0x20000000) access |= 0x00120000;
    return (access & all) >>> 0;
}

function duplicateHandle(
    guest: HandleGuest, from: number, source: number, into: number, to: number, access: number, inherit: number, options: number,
): number {
    const { handles, memory } = guest, closes = (options & DUPLICATE_CLOSE_SOURCE) !== 0;
    const own = handles.isOwnProcess(from), intoOwn = handles.isOwnProcess(into);
    if (to && !memory.writable(to, memory.pointerSize)) {
        // Only WOW64 asks the kernel first and then finds that it cannot tell the program.
        if (own && closes && memory.pointerSize === 4) void closeHandle(guest, source);
        return fail(guest, NOACCESS);
    }
    if (to) memory.setPointer(to, 0);
    // Handles of another process are in the table of its own worker.
    if (!own) return fail(guest, INVALID_HANDLE);
    if (intoOwn === undefined) {
        if (closes) void closeHandle(guest, source);
        // Without a process that gets the handle, this is how to close one.
        return into ? fail(guest, INVALID_HANDLE) : closes ? 1 : fail(guest, INVALID_PARAMETER);
    }

    const attributes = attributesOf(guest, source), kind = handles.get(source)?.kind, port = kind === "iocp";
    if (!attributes && source < CURRENT_THREAD) return fail(guest, INVALID_HANDLE);
    if (port && !intoOwn) return fail(guest, CALL_NOT_IMPLEMENTED);
    let target = source;
    // The new handle gets the value of the one that is closed for it.
    const replaces = closes && intoOwn && attributes && !(attributes.flags & HANDLE_FLAG_PROTECT_FROM_CLOSE);
    if (!replaces) {
        // Without `to` Windows makes a handle that nobody learns of.
        if (to && !isStandardOutput(source)) target = handles.duplicate(source);
        if (closes) void closeHandle(guest, source);
        if (!target) return fail(guest, NO_SYSTEM_RESOURCES);
    }
    if (replaces || target !== source) {
        const all = port ? IO_COMPLETION_ALL_ACCESS : ALL_ACCESS;
        const asked = kind === "file_mapping" ? sectionRights(access) : grant(access, all);
        const grantedAccess = options & DUPLICATE_SAME_ACCESS ? attributes?.grantedAccess ?? all : asked;
        handles.setAttributes(target, { grantedAccess, flags: inherit ? HANDLE_FLAG_INHERIT : 0 });
    }
    if (to) memory.setPointer(to, target);
    return 1;
}

/** STD_INPUT_HANDLE is -10, STD_OUTPUT_HANDLE -11 and STD_ERROR_HANDLE -12. */
const channelOf = (name: number): number | undefined => name <= -10 && name >= -12 ? -10 - name : undefined;

function getStdHandle(guest: HandleGuest, name: number): number {
    const channel = channelOf(name);
    return channel === undefined ? fail(guest, INVALID_HANDLE, -1) : guest.standard[channel]!;
}

function setStdHandle(guest: HandleGuest, name: number, handle: number): number {
    const channel = channelOf(name);
    if (channel === undefined) return fail(guest, INVALID_HANDLE);
    guest.standard[channel] = handle;
    return 1;
}

export const HANDLE_EXPORTS: SharedExports<HandleGuest> = {
    CloseHandle: ["h:u", close(1, 0)], _lclose: ["u:i", close(0, -1)],
    GetHandleInformation: ["hp:u", getHandleInformation], SetHandleInformation: ["huu:u", setHandleInformation],
    DuplicateHandle: ["hhhpuuu:u", duplicateHandle],
    GetStdHandle: ["i:h", getStdHandle], SetStdHandle: ["ih:u", setStdHandle],
};
