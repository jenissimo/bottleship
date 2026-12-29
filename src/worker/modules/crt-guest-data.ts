/**
 * One block with the variables of the runtime that a program reads by their address, or that only need
 * a place in guest memory. A savestate keeps their values with the memory and only checks the address.
 */

import { Mem } from "../core/memory/mem-accessor";
import { CRT_ERROR_BUFFER_UNITS, CRT_ERROR_TEXT_BYTES, CRT_ERROR_TEXTS, writeCrtErrorTable } from "./crt-error-text";

/** The longest name of a locale, with its terminator: a list of the names of five categories. */
export const CRT_LOCALE_UNITS = 512;

const SIZES = {
    sysNerr: 4,
    sysErrlist: 4 * CRT_ERROR_TEXTS.length,
    errorTexts: CRT_ERROR_TEXT_BYTES,
    wideErrorText: 2 * CRT_ERROR_BUFFER_UNITS,
    wideTokenCursor: 4,
    invalidParameterHandler: 4,
    wideLocale: 2 * CRT_LOCALE_UNITS,
};

export type CrtGuestDataField = keyof typeof SIZES;

const { offsets: OFFSETS, size: BLOCK_SIZE } = (() => {
    const offsets = {} as Record<CrtGuestDataField, number>;
    let size = 0;
    for (const field of Object.keys(SIZES) as CrtGuestDataField[]) {
        offsets[field] = size;
        size += (SIZES[field] + 3) & ~3;
    }
    return { offsets, size };
})();

export const crtGuestDataAddress = (block: number, field: CrtGuestDataField): number => block + OFFSETS[field];

export function allocateCrtGuestData(alloc: (bytes: number) => number): number {
    const block = alloc(BLOCK_SIZE);
    if (!block) throw new Error("msvcrt: no memory for the variables of the runtime");
    Mem.writeBytes(block, new Uint8Array(BLOCK_SIZE));
    writeCrtErrorTable((field) => crtGuestDataAddress(block, field));
    return block;
}
