import { LogCategory, Logger } from "../../core/logger";
import { FILE_NOTIFY_CHANGE_ATTRIBUTES, publishFsChange } from "../../runtime/filesystem/fs-change";
import type { VfsEntry } from "../../runtime/filesystem/vfs";
import { ansiAndWide, fail, type SharedExports } from "../guest";
import { ARCHIVE, DIRECTORY, INVALID_NAME, INVALID_PARAMETER, NOACCESS, type FileGuest } from "./file-guest";
import { missing, readName } from "./names";

const INVALID_FILE_ATTRIBUTES = 0xffffffff;
/** WIN32_FILE_ATTRIBUTE_DATA, which is also how WIN32_FIND_DATA begins. */
const ATTRIBUTE_DATA_BYTES = 36;

/** The entry has been checked to fit. */
export function giveAttributeData(guest: FileGuest, address: number, entry: VfsEntry): void {
    const { creation, access, write } = guest.times.of(entry), size = entry.kind === "dir" ? 0 : entry.size;
    const to = guest.memory.data();
    to.setUint32(address, entry.kind === "dir" ? DIRECTORY : ARCHIVE, true);
    to.setBigUint64(address + 4, creation, true);
    to.setBigUint64(address + 12, access, true);
    to.setBigUint64(address + 20, write, true);
    to.setUint32(address + 28, Math.floor(size / 0x100000000), true);
    to.setUint32(address + 32, size, true);
}

/** The resolved path of a name without wildcards. Undefined after an error. */
function pathOf(guest: FileGuest, address: number, wide: boolean): string | undefined {
    const name = readName(guest, address, wide);
    if (name === undefined) return undefined;
    if (!/[*?]/.test(name)) return guest.files.resolvePath(name);
    fail(guest, INVALID_NAME);
    return undefined;
}

const getFileAttributes = (wide: boolean) => (guest: FileGuest, name: number): number => {
    const { files } = guest, path = pathOf(guest, name, wide);
    if (path === undefined) return INVALID_FILE_ATTRIBUTES;
    Logger.log(LogCategory.KERNEL32, `GetFileAttributes("${path}")`);
    if (files.directoryExists(path)) return DIRECTORY;
    return files.fileExists(path) ? ARCHIVE : fail(guest, missing(files, path), INVALID_FILE_ATTRIBUTES);
};

const getFileAttributesEx = (wide: boolean) => (guest: FileGuest, name: number, level: number, out: number): number => {
    if (level !== 0) return fail(guest, INVALID_PARAMETER);
    const { files } = guest, path = pathOf(guest, name, wide);
    if (path === undefined) return 0;
    if (!guest.memory.usable(out, ATTRIBUTE_DATA_BYTES)) return fail(guest, NOACCESS);
    const entry = files.statEntry(path) ?? files.statVirtualSystemFile(path);
    if (!entry && !files.directoryExists(path)) return fail(guest, missing(files, path));
    // The root of a drive has no entry.
    giveAttributeData(guest, out, entry ?? { path, name: "", kind: "dir", size: 0, source: "overlay" });
    return 1;
};

/** The storage keeps no attributes. Whoever watches the directory hears of the change as on Windows. */
const setFileAttributes = (wide: boolean) => (guest: FileGuest, name: number, _attributes: number): number => {
    const { files } = guest, path = pathOf(guest, name, wide);
    if (path === undefined) return 0;
    if (!files.directoryExists(path) && !files.fileExists(path)) return fail(guest, missing(files, path));
    publishFsChange(path, FILE_NOTIFY_CHANGE_ATTRIBUTES);
    return 1;
};

export const FILE_ATTRIBUTE_EXPORTS: SharedExports<FileGuest> = {
    ...ansiAndWide<FileGuest>("GetFileAttributes", "p:u", getFileAttributes),
    ...ansiAndWide<FileGuest>("GetFileAttributesEx", "pup:u", getFileAttributesEx),
    ...ansiAndWide<FileGuest>("SetFileAttributes", "pu:u", setFileAttributes),
};
