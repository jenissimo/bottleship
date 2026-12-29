/**
 * What differs between the narrow and the wide form of a checked CRT function: how a unit is
 * read and written, and how text is stored. Each function is written once over a CrtText.
 */
import { bytesToText, decodeAnsi } from "../core/memory/ansi-text";
import { Mem } from "../core/memory/mem-accessor";
import { raiseGuestAccessViolation } from "../core/thunking/guest-fault";
import type { ThunkResult } from "../core/thunking/thunk-dispatcher";
import { crtFaultAddress, crtReadableTo, readCrtUint16, readCrtUint8, writeCrtBytes, writeCrtUint16, writeCrtUint8 } from "./crt-guest-access";
import { CrtAccessFault, readCrtWString } from "./crt-checked-strings";
import { encodeAnsi } from "./crt-format";

export interface CrtText {
    /** Size of one unit. */
    readonly bytes: 1 | 2;
    readUnit(address: number): number | null;
    writeUnit(address: number, value: number): boolean;
    /** The text up to its terminator. An unreadable address throws CrtAccessFault. */
    read(ptr: number, max: number): string;
    /** The text as stored in guest memory, without a terminator. */
    units(text: string): Uint8Array | Uint16Array;
}

function readCrtBytes(ptr: number, maxBytes: number): Uint8Array | null {
    if (!ptr) return null;
    const stop = ptr + Math.max(1, maxBytes >>> 0);
    let end = ptr;
    while (end < stop) {
        const run = Math.min(stop, crtReadableTo(end, 1));
        end = Mem.cStringEnd(end, run - end);
        if (end < run || run === 0) {
            if (readCrtUint8(end) === null) throw new CrtAccessFault(end);
            break;
        }
    }
    return end > ptr ? Mem.readBytes(ptr, end - ptr) : null;
}

export function readCrtCString(ptr: number, maxBytes: number): string {
    const bytes = readCrtBytes(ptr, maxBytes);
    return bytes ? decodeAnsi(bytes) : "";
}

export function readCrtByteText(ptr: number, maxBytes: number): string {
    const bytes = readCrtBytes(ptr, maxBytes);
    return bytes ? bytesToText(bytes) : "";
}

export const NARROW: CrtText = {
    bytes: 1, readUnit: readCrtUint8, writeUnit: writeCrtUint8, read: readCrtCString, units: encodeAnsi,
};

export const WIDE: CrtText = {
    bytes: 2, readUnit: readCrtUint16, writeUnit: writeCrtUint16, read: readCrtWString,
    units: (text) => Uint16Array.from({ length: text.length }, (_, i) => text.charCodeAt(i)),
};

/** Reads units that follow each other, with one access check per page. An unreadable one throws CrtAccessFault. */
export function unitReader(form: CrtText): (address: number) => number {
    let readable = 0;
    return (address) => {
        if (address + form.bytes > readable) readable = crtReadableTo(address, form.bytes);
        const unit = readable ? (form.bytes === 1 ? Mem.readUint8(address) : Mem.readUint16(address)) : null;
        if (unit === null) throw new CrtAccessFault(crtFaultAddress(address, form.bytes, "r"));
        return unit;
    };
}

/** The units up to the terminator, at most `max`. */
export function readUnits(form: CrtText, text: number, max = Infinity): Uint8Array | Uint16Array {
    const read = unitReader(form), units: number[] = [];
    while (units.length < max) {
        const unit = read(text + units.length * form.bytes);
        if (unit === 0) break;
        units.push(unit);
    }
    return form.bytes === 1 ? Uint8Array.from(units) : Uint16Array.from(units);
}

/** Writes one unit or throws CrtAccessFault. */
export function putUnit(form: CrtText, address: number, unit: number): void {
    if (!form.writeUnit(address, unit)) throw new CrtAccessFault(crtFaultAddress(address, form.bytes, "w"), "w");
}

/** Writes the units and a terminator. The result is the guest fault to return, if there was one. */
export function writeCrtText(
    ctx: { esp: number }, mem: Uint8Array, form: CrtText, dst: number, units: Uint8Array | Uint16Array,
): ThunkResult | undefined {
    const terminated = form.bytes === 1 ? new Uint8Array(units.length + 1) : new Uint16Array(units.length + 1);
    terminated.set(units);
    if (writeCrtBytes(dst, new Uint8Array(terminated.buffer))) return undefined;
    // Unit by unit, so that the guest sees what a native store loop leaves before the fault.
    for (let i = 0; i < terminated.length; i++) {
        const address = dst + i * form.bytes;
        if (!form.writeUnit(address, terminated[i]!)) {
            return raiseGuestAccessViolation(ctx, mem, crtFaultAddress(address, form.bytes, "w"), "w", 0);
        }
    }
    return undefined;
}

export function clearCrtText(ctx: { esp: number }, mem: Uint8Array, form: CrtText, dst: number): ThunkResult | undefined {
    return writeCrtText(ctx, mem, form, dst, new Uint8Array(0));
}