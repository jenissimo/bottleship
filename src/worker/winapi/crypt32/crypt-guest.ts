/** What crypt32 behaviour that exists once for i386 and AMD64 programs sees of its caller, and how its calls fail. */
import type { Guest, GuestMemory, SharedExport } from "../guest";
import { struct } from "../struct";
import type { Certificates } from "./certificates";

export const ERROR_FILE_NOT_FOUND = 2, ERROR_INVALID_HANDLE = 6, ERROR_NOT_ENOUGH_MEMORY = 8, ERROR_INVALID_DATA = 13, ERROR_NOT_SUPPORTED = 50,
    ERROR_INVALID_PARAMETER = 87, ERROR_CALL_NOT_IMPLEMENTED = 120, ERROR_NOACCESS = 998;
export const E_INVALIDARG = 0x80070057, STATUS_ACCESS_VIOLATION = 0xc0000005, NTE_BAD_KEY_STATE = 0x8009000b;
export const CRYPT_E_BAD_ENCODE = 0x80092002, CRYPT_E_NOT_FOUND = 0x80092004, CRYPT_E_EXISTS = 0x80092005, CRYPT_E_NO_MATCH = 0x80092009,
    CRYPT_E_PENDING_CLOSE = 0x8009200f, CRYPT_E_ASN1_EOD = 0x80093102, CRYPT_E_ASN1_CORRUPT = 0x80093103, CRYPT_E_ASN1_BADTAG = 0x8009310b;

export interface CryptGuest extends Guest {
    readonly certificates: Certificates;
    /** The game whose keys CryptProtectData uses. Without one nothing can be protected. */
    readonly container: string | undefined;
    /** Zeroed memory that LocalFree frees, or 0. */
    allocate(size: number): number;
    free(address: number): void;
    /**
     * The calling thread sleeps until `work`, which cannot fail, is done, and gets what `finish` makes of it.
     * That does not run when the program is gone by then. Returns PARKED.
     */
    finishLater<Result>(work: Promise<Result>, finish: (result: Result) => number): number;
}

export class CryptFailure extends Error {
    constructor(readonly code: number) { super(`crypt32 error ${code.toString(16)}`); }
}

export function reject(code: number): never {
    throw new CryptFailure(code);
}

/** A function that returns 0 and leaves its error for GetLastError when it fails. */
export function cryptCall(signature: string, run: (guest: CryptGuest, ...args: number[]) => number): SharedExport<CryptGuest> {
    return [signature, (guest, ...args) => {
        try {
            return run(guest, ...args);
        } catch (error) {
            if (!(error instanceof CryptFailure)) throw error;
            guest.kernel.setLastError(error.code);
            return 0;
        }
    }];
}

/** CRYPT_INTEGER_BLOB, which has many other names. */
export const BLOB = struct({ length: "u32", data: "ptr" });

export function readBlob(memory: GuestMemory, address: number): Uint8Array<ArrayBuffer> {
    const at = BLOB[memory.pointerSize], length = memory.u32(address + at.length);
    return length ? memory.bytes(memory.pointer(address + at.data), length).slice() : new Uint8Array(0);
}
