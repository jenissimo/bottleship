import {Mem} from "../core/memory/mem-accessor";
import {isValidUserAddress} from "../core/memory/address-guard";
import {invalidateGuestCode} from "../core/memory/guest-code";
import {System} from "../core/system";

/** CRT application pointers require admission even when privileged HLE memory is unvalidated. */
function admitted(address: number, size: number, access: "r" | "w"): boolean {
    // Without an active process, the bound Mem policy is the available access contract.
    return !System.getInstance().process?.addressSpace || isValidUserAddress(address, size, access === "w" ? "rw" : "r");
}

const PAGE = 0x1000;

/**
 * The end of the readable run that one check admits from `address` on: the end of its page, or
 * `size` bytes where the page is not readable throughout, or 0 when not even those are. The run
 * holds for the current call only.
 */
export function crtReadableTo(address: number, size: number): number {
    const page = address + PAGE - (address & (PAGE - 1));
    if (page - address > size && admitted(address, page - address, "r")) return page;
    return admitted(address, size, "r") ? address + size : 0;
}

export function readCrtUint8(address: number): number | null {
    return admitted(address, 1, "r") ? Mem.readUint8(address) : null;
}

export function readCrtUint16(address: number): number | null {
    return admitted(address, 2, "r") ? Mem.readUint16(address) : null;
}

export function writeCrtUint8(address: number, value: number): boolean {
    if (!admitted(address, 1, "w") || !Mem.writeUint8(address, value)) return false;
    if (System.getInstance().process?.addressSpace?.getRegion(address)?.perms.includes("x")) invalidateGuestCode(address, 1);
    return true;
}

/** One store for the usual case. False without a write when the range is not plain writable data. */
export function writeCrtBytes(address: number, data: Uint8Array): boolean {
    if (!admitted(address, data.length, "w")) return false;
    const space = System.getInstance().process?.addressSpace;
    for (const at of [address, address + data.length - 1]) {
        if (space?.getRegion(at)?.perms.includes("x")) return false;
    }
    return Mem.writeBytes(address, data) === data.length;
}

export function writeCrtUint16(address: number, value: number): boolean {
    if (!admitted(address, 2, "w") || !Mem.writeUint16(address, value)) return false;
    const space = System.getInstance().process?.addressSpace;
    const firstExecutable = space?.getRegion(address)?.perms.includes("x");
    const lastExecutable = space?.getRegion(address + 1)?.perms.includes("x");
    // Publish each successful word before a later access fault can enter guest SEH.
    // A crossing word may touch an executable page and an ordinary data page.
    if (firstExecutable) invalidateGuestCode(address, lastExecutable ? 2 : 1);
    else if (lastExecutable) invalidateGuestCode(address + 1, 1);
    return true;
}

/** Fault attribution uses the same process guard as admission, then any extra Mem policy. */
export function crtFaultAddress(address: number, size: number, access: "r" | "w"): number {
    for (let i = 0; i < size; i++) if (!admitted(address + i, 1, access)) return address + i;
    return Mem.firstInaccessibleByte(address, size, access);
}
