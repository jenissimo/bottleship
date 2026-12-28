/** Names of files as a program gives and gets them, in the code page of the file API when they are ANSI. */
import { encodeAnsiString } from "../../core/emulator-config-manager";
import { areFileApisAnsi, fileApiCodePage, setFileApisAnsi } from "../../modules/kernel32/file-io-strings";
import type { VirtualFileSystem } from "../../runtime/filesystem/vfs";
import { fail, readText, writeText, type SharedExports } from "../guest";
import { FILE_NOT_FOUND, NAME_TOO_LONG, NOACCESS, PATH_NOT_FOUND, type FileGuest } from "./file-guest";

/** The name at `address`. Undefined when there is none, and the last error says why. */
export function readName(guest: FileGuest, address: number, wide: boolean): string | undefined {
    const name = address === 0 ? "" : readText(guest.memory, address, wide, 0x8000, fileApiCodePage());
    if (!name) {
        fail(guest, name === undefined ? NAME_TOO_LONG : PATH_NOT_FOUND);
        return undefined;
    }
    // \\?\C:\ only tells Windows to leave the name alone.
    return name.replace(/^\\\\\?\\(?=[A-Za-z]:)/, "");
}

/** Gives the program a name as GetCurrentDirectory does: its length, or in too small a buffer the size that it needs. */
export function giveName(guest: FileGuest, buffer: number, capacity: number, name: string, wide: boolean): number {
    const codePage = fileApiCodePage(), length = wide ? name.length : encodeAnsiString(name, codePage).length;
    if (capacity <= length) return length + 1;
    return writeText(guest.memory, buffer, capacity, name, wide, codePage) || fail(guest, NOACCESS);
}

/** Why there is nothing at a resolved path. */
export const missing = (files: VirtualFileSystem, path: string): number =>
    files.parentDirectoryExists(path) ? FILE_NOT_FOUND : PATH_NOT_FOUND;

export const isDriveRoot = (path: string): boolean => /^[A-Za-z]:\\?$/.test(path);

function useCodePage(ansi: boolean) {
    return (): number => {
        setFileApisAnsi(ansi);
        return 0;
    };
}

export const FILE_NAME_EXPORTS: SharedExports<FileGuest> = {
    SetFileApisToANSI: [":u", useCodePage(true)], SetFileApisToOEM: [":u", useCodePage(false)],
    AreFileApisANSI: [":u", () => +areFileApisAnsi()],
};
