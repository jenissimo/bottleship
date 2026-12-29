import {Mem} from "../core/memory/mem-accessor";
import {crtFaultAddress, crtReadableTo} from "./crt-guest-access";
import {raiseGuestAccessViolation} from "../core/thunking/guest-fault";
import type {ThunkImplementation} from "../core/thunking/thunk-dispatcher";

export class CrtAccessFault extends Error {
    constructor(readonly address: number, readonly access: "r" | "w" = "r") { super("CRT guest string access failed"); }
}

/** Only the faults of these checked accesses are converted; unrelated host errors still propagate. */
export function withCrtAccessFault(implementation: ThunkImplementation): ThunkImplementation {
    return (ctx, mem, args) => {
        try { return implementation(ctx, mem, args); }
        catch (error) {
            if (!(error instanceof CrtAccessFault)) throw error;
            return raiseGuestAccessViolation(ctx, mem, error.address, error.access, 0);
        }
    };
}

export function readCrtWString(ptr: number, maxChars: number): string {
    if (!ptr) return "";
    const limit = Math.max(1, Math.min(maxChars >>> 0, 0x10000));
    let text = "", readable = 0;
    for (let i = 0; i < limit; i++) {
        const address = ptr + i * 2;
        if (address + 2 > readable) readable = crtReadableTo(address, 2);
        const unit = readable ? Mem.readUint16(address) : null;
        if (unit === null) throw new CrtAccessFault(crtFaultAddress(address, 2, "r"));
        if (unit === 0) break;
        text += String.fromCharCode(unit);
    }
    return text;
}
