import { LogCategory, Logger } from "../../core/logger";
import { fileApiCodePage } from "../../modules/kernel32/file-io-strings";
import type { VfsEntry, VirtualFileSystem } from "../../runtime/filesystem/vfs";
import { ansiAndWide, fail, writeText, type SharedExports } from "../guest";
import { giveAttributeData } from "./attributes";
import {
    FILE_NOT_FOUND, INVALID_HANDLE, INVALID_HANDLE_VALUE, INVALID_NAME, INVALID_PARAMETER, NO_MORE_FILES, NO_SYSTEM_RESOURCES, NOACCESS,
    NOT_A_DIRECTORY, PATH_NOT_FOUND, type FileGuest,
} from "./file-guest";
import { isDriveRoot, readName } from "./names";

/** What FindFirstFile has found, behind its handle. */
export interface FindHandle { kind: "find"; entries: VfsEntry[]; index: number }

const NAME_AT = 44, NAME_CAPACITY = 260;
/** FINDEX_INFO_LEVELS and FINDEX_SEARCH_OPS. */
const INFO_BASIC = 1, LIMIT_TO_DIRECTORIES = 1;

/**
 * The mask as NT reads it: `<` is a star that cannot take the last dot, `>` a question mark that a dot
 * and the end of the name satisfy too, and `"` a dot that the end of the name satisfies too.
 * https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/ntifs/nf-ntifs-rtlisnameinexpression
 */
const expressionOf = (mask: string): string => mask === "*.*" ? "*" : mask.toLowerCase()
    .replace(/\*\.$/, "<").replace(/\*(?=\.)/g, "<").replace(/\.(?=[?*<])/g, '"').replace(/\?/g, ">");

/** Its time is bounded by the length of the mask times that of the name, whatever stars the mask has. */
function matches(expression: string, name: string): boolean {
    const end = name.length, lastDot = name.lastIndexOf(".");
    // Where in the name the rest of the expression can begin.
    let starts = new Uint8Array(end + 1);
    starts[0] = 1;
    for (let at = 0; at < expression.length; ++at) {
        const wanted = expression[at]!, next = new Uint8Array(end + 1);
        for (let i = 0; i <= end; ++i) {
            if (!starts[i]) continue;
            if (wanted === "*" || wanted === "<") {
                for (let to = i; to <= end && !next[to]; ++to) {
                    next[to] = 1;
                    if (wanted === "<" && to === lastDot) break;
                }
            } else if (wanted === ">") next[i < end && name[i] !== "." ? i + 1 : i] = 1;
            else if (wanted === '"' && i === end) next[end] = 1;
            else if (i < end && name[i] === (wanted === '"' ? "." : wanted)) next[i + 1] = 1;
        }
        starts = next;
    }
    return starts[end] === 1;
}

/** Whether FindFirstFile finds a file with this name when it looks for `mask`. */
export const matchesMask = (mask: string, name: string): boolean => matches(expressionOf(mask), name.toLowerCase());

/** What the pattern finds, or the error when that is nothing. */
function search(files: VirtualFileSystem, pattern: string): VfsEntry[] | number {
    const cut = /[^\\/:]*$/.exec(pattern)!.index, given = pattern.slice(0, cut), mask = pattern.slice(cut);
    // "C:" is the current directory of the drive, and Windows finds that by its own name.
    const one = mask ? !/[*?]/.test(mask) : /^[A-Za-z]:$/.test(given), path = files.resolvePath(pattern);
    // The root of a drive has no name to be found by. A game in it takes the root for its own folder and expects to find
    // that; some go through the parents of a path until they find one.
    if (pattern && (one || !mask) && isDriveRoot(path) && path.toLowerCase() === files.programDir.toLowerCase()) {
        return [{ path, name: "Game", kind: "dir", size: 0, source: "rom" }];
    }
    // Most programs ask for one file this way, only to see whether it exists.
    const entry = one && !isDriveRoot(path) ? files.statEntry(path) ?? files.statVirtualSystemFile(path) : null;
    if (entry) return [entry];
    const directory = files.resolvePath(given || ".");
    if (!files.directoryExists(directory)) {
        if (files.fileExists(directory)) return NOT_A_DIRECTORY;
        return files.missingError(directory) === INVALID_NAME ? INVALID_NAME : PATH_NOT_FOUND;
    }
    if (one) return files.missingError(path);
    if (!mask) return FILE_NOT_FOUND;
    const expression = expressionOf(mask), all = files.listDirectory(directory);
    if (expression !== "*") return all.filter(entry => matches(expression, entry.name.toLowerCase()));
    // The root of a CD can be a directory of the bundle.
    if (isDriveRoot(directory) || /^[A-Za-z]:[\\/]$/.test(given)) return all;
    return [...[".", ".."].map((name): VfsEntry => ({ path: directory, name, kind: "dir", size: 0, source: "overlay" })), ...all];
}

function giveFindData(guest: FileGuest, out: number, entry: VfsEntry, wide: boolean): number {
    const { memory } = guest, size = wide ? 592 : 320;
    if (!memory.usable(out, size)) return fail(guest, NOACCESS);
    const to = memory.data();
    for (let at = 0; at < size; at += 4) to.setUint32(out + at, 0, true);
    giveAttributeData(guest, out, entry);
    writeText(memory, out + NAME_AT, NAME_CAPACITY, entry.name, wide, fileApiCodePage());
    return 1;
}

function findFirst(guest: FileGuest, name: number, out: number, wide: boolean, onlyDirectories = false): number {
    const pattern = readName(guest, name, wide);
    if (pattern === undefined) return INVALID_HANDLE_VALUE;
    let found = search(guest.files, pattern);
    if (typeof found !== "number") {
        if (onlyDirectories) found = found.filter(entry => entry.kind === "dir");
        if (!found.length) found = FILE_NOT_FOUND;
    }
    Logger.log(LogCategory.KERNEL32, `FindFirstFile("${pattern}") -> ${typeof found === "number" ? `error ${found}` : `"${found[0]!.name}", ${found.length} in all`}`);
    if (typeof found === "number") return fail(guest, found, INVALID_HANDLE_VALUE);
    if (!giveFindData(guest, out, found[0]!, wide)) return INVALID_HANDLE_VALUE;
    return guest.handles.add({ kind: "find", entries: found, index: 1 } satisfies FindHandle) || fail(guest, NO_SYSTEM_RESOURCES, INVALID_HANDLE_VALUE);
}

const findFirstFile = (wide: boolean) => (guest: FileGuest, name: number, out: number): number => findFirst(guest, name, out, wide);

/** A program that asked only for directories and got files as well would walk into each of them. */
const findFirstFileEx = (wide: boolean) => (
    guest: FileGuest, name: number, level: number, out: number, operation: number, filter: number,
): number => level > INFO_BASIC || operation > LIMIT_TO_DIRECTORIES || filter !== 0 ? fail(guest, INVALID_PARAMETER, INVALID_HANDLE_VALUE)
    : findFirst(guest, name, out, wide, operation === LIMIT_TO_DIRECTORIES);

function findHandle(guest: FileGuest, handle: number): FindHandle | undefined {
    const object = guest.handles.get(handle) as FindHandle | null | undefined;
    if (object?.kind === "find") return object;
    fail(guest, INVALID_HANDLE);
    return undefined;
}

const findNextFile = (wide: boolean) => (guest: FileGuest, handle: number, out: number): number => {
    const found = findHandle(guest, handle);
    if (!found) return 0;
    if (found.index >= found.entries.length) return fail(guest, NO_MORE_FILES);
    if (!giveFindData(guest, out, found.entries[found.index]!, wide)) return 0;
    ++found.index;
    return 1;
};

function findClose(guest: FileGuest, handle: number): number {
    if (!findHandle(guest, handle)) return 0;
    guest.handles.close(handle);
    return 1;
}

export const FIND_EXPORTS: SharedExports<FileGuest> = {
    ...ansiAndWide<FileGuest>("FindFirstFile", "pp:h", findFirstFile),
    ...ansiAndWide<FileGuest>("FindFirstFileEx", "pupupu:h", findFirstFileEx),
    ...ansiAndWide<FileGuest>("FindNextFile", "hp:u", findNextFile),
    FindClose: ["h:u", findClose],
};
