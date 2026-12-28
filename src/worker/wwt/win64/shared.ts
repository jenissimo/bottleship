import { invokeShared, PARKED, parametersOf, type Guest, type SharedExport, type SharedExports } from "../../winapi/guest";
import type { Win64Call, Win64Handler, Win64Imports } from "./abi";

function bind<G extends Guest>([signature, run]: SharedExport<G>, guest: G): Win64Handler {
    const { letters, places, result } = parametersOf(signature), count = letters.length;
    const at = (call: Win64Call, i: number) => {
        const place = places[i]!;
        switch (letters[i]) {
            case "p": return call.ptr(place);
            case "h": return call.handle(place);
            case "i": return call.i32(place);
            case "M": return call.upper(place);
            default: return call.u32(place);
        }
    };
    return call => {
        const value = invokeShared(run, guest, count, at, call);
        if (value === PARKED) return;
        return result === "h" ? BigInt(value | 0) : result === "p" ? BigInt(value) : value;
    };
}

/** Exports shared functions to an AMD64 program. */
export function defineShared<G extends Guest>(imports: Win64Imports, dll: string, guest: G, table: SharedExports<G>): void {
    for (const [name, shared] of Object.entries(table)) imports.define(dll, name, bind(shared, guest));
}
