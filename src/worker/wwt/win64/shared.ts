import { invokeShared, PARKED, parametersOf, type Caller, type SharedExport, type SharedExports } from "../../winapi/guest";
import type { Sending, SendingExports } from "../../winapi/user32/sending";
import type { UserGuest } from "../../winapi/user32/user-guest";
import type { Win64Call, Win64Handler, Win64Imports, Win64Result } from "./abi";

/** How the parameters of a shared function are read from registers and stack, and how it returns its result. */
function conventionOf(signature: string) {
    const { letters, places, result } = parametersOf(signature);
    const at = (call: Win64Call, i: number) => {
        const place = places[i]!;
        switch (letters[i]) {
            case "p": return call.ptr(place);
            case "h": return call.handle(place);
            case "i": return call.i32(place);
            case "f": return call.f32(place);
            case "q": return (call.upper(place) | 0) * 0x100000000 + call.u32(place);
            case "M": return call.upper(place);
            default: return call.u32(place);
        }
    };
    const answer = (guest: Caller, value: number) => {
        switch (result) {
            case "h": return BigInt(value | 0);
            case "p": case "q": return BigInt(value);
            case "m": return BigInt(guest.upper) << 32n | BigInt(value);
            default: return value;
        }
    };
    return { count: letters.length, at, answer };
}

/** What an AMD64 program calls for a shared function. */
export function bindShared<G extends Caller>([signature, run]: SharedExport<G>, guest: G): Win64Handler {
    const { count, at, answer } = conventionOf(signature);
    return call => {
        const value = invokeShared(run, guest, count, at, call);
        return value === PARKED ? undefined : answer(guest, value);
    };
}

/** Exports shared functions to an AMD64 program. */
export function defineShared<G extends Caller>(imports: Pick<Win64Imports, "define">, dll: string, guest: G, table: SharedExports<G>): void {
    for (const [name, shared] of Object.entries(table)) imports.define(dll, name, bindShared(shared, guest));
}

/** Lets the window procedures answer what `conversation` sends, and returns what `finish` makes of its result. */
export type Converse = <Result>(conversation: Sending<Result>, finish: (result: Result) => Win64Result) => Win64Result;

/** Exports shared functions that send messages to an AMD64 program. */
export function defineSending<G extends UserGuest>(imports: Win64Imports, dll: string, guest: G, table: SendingExports<G>, converse: Converse): void {
    for (const [name, [signature, run]] of Object.entries(table)) {
        const { count, at, answer } = conventionOf(signature);
        imports.define(dll, name, call => {
            const value = invokeShared(run, guest, count, at, call);
            return typeof value === "number" ? answer(guest, value) : converse(value, result => answer(guest, result));
        });
    }
}
