/** Names of files as a program gives and gets them, in the code page of the file API when they are ANSI. */
import { encodeAnsiString } from "../../core/emulator-config-manager";
import { areFileApisAnsi, fileApiCodePage, setFileApisAnsi } from "../../modules/kernel32/file-io-strings";
import type { VfsEntry, VirtualFileSystem } from "../../runtime/filesystem/vfs";
import { fail, readText, writeText, type SharedExports } from "../guest";
import { NAME_TOO_LONG, NOACCESS, PATH_NOT_FOUND, type FileGuest } from "./file-guest";

/** The name at `address`. Undefined after an error, which is `empty` for a name without characters. */
export function readName(guest: FileGuest, address: number, wide: boolean, empty = PATH_NOT_FOUND): string | undefined {
    const name = address === 0 ? "" : readText(guest.memory, address, wide, 0x8000, fileApiCodePage());
    if (!name) {
        fail(guest, name === undefined ? NAME_TOO_LONG : empty);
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

export const isDriveRoot = (path: string): boolean => /^[A-Za-z]:\\?$/.test(path);

/** What is at a resolved path. The storage has no entry for the root of a drive and for a shipped directory without files. */
export const entryAt = (files: VirtualFileSystem, path: string): VfsEntry | null => (isDriveRoot(path) ? null : files.statEntry(path)) ??
    (files.directoryExists(path) ? { path, name: path.slice(path.lastIndexOf("\\") + 1), kind: "dir", size: 0, source: "rom" } : null);

/** A resolved path no longer tells it. */
export const endsWithBackslash = (name: string): boolean => /[\\/]\s*$/.test(name);

/** The backslash says that the name is one of a directory, and the entry is a file: ERROR_DIRECTORY. */
export const isFileAsDirectory = (name: string, entry: VfsEntry | null): boolean => entry?.kind === "file" && endsWithBackslash(name);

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
