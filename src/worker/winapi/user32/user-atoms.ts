/** Registered messages and clipboard formats share one table of names, so equal names get equal numbers. */
import { ERROR_MORE_DATA, ERROR_NOT_ENOUGH_MEMORY } from "../../core/thunking/thunk-errors";
import { ansiAndWide, fail, readText, type Guest, type SharedExports } from "../guest";

const FIRST = 0xc000, LAST = 0xffff, MAX_LENGTH = 255;

/** By the name in lower case. */
// @participant(user32-system)
const atoms = new Map<string, number>();
// @participant(user32-system)
let next = FIRST;

function register(wide: boolean) {
    return (guest: Guest, address: number): number => {
        const name = address === 0 ? "" : readText(guest.memory, address, wide, MAX_LENGTH + 1);
        if (name === "") return 0;
        if (name === undefined) return fail(guest, ERROR_MORE_DATA);
        const key = name.toLowerCase(), known = atoms.get(key);
        if (known !== undefined) return known;
        if (next > LAST) return fail(guest, ERROR_NOT_ENOUGH_MEMORY);
        atoms.set(key, next);
        return next++;
    };
}

export const USER_ATOM_EXPORTS: SharedExports = {
    ...ansiAndWide("RegisterWindowMessage", "p:u", register),
    ...ansiAndWide("RegisterClipboardFormat", "p:u", register),
};

export function resetUserAtoms(): void {
    atoms.clear();
    next = FIRST;
}

export const captureUserAtoms = (): { names: Array<[string, number]>; next: number } => ({ names: [...atoms], next });

export function restoreUserAtoms(names: ReadonlyArray<[string, number]>, following: number): void {
    atoms.clear();
    for (const [name, atom] of names) atoms.set(name, atom);
    next = following;
}
