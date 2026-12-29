import { LogCategory, Logger } from "../../core/logger";
import { FILE_NOTIFY_CHANGE_ATTRIBUTES, publishFsChange } from "../../runtime/filesystem/fs-change";
import { fileTimesOf } from "../../runtime/filesystem/file-time";
import type { VfsEntry } from "../../runtime/filesystem/vfs";
import { ansiAndWide, fail, type SharedExports } from "../guest";
import { ACCESS_DENIED, ARCHIVE, DIRECTORY, INVALID_PARAMETER, NOACCESS, NOT_A_DIRECTORY, type FileGuest } from "./file-guest";
import { entryAt, isFileAsDirectory, readName } from "./names";

const INVALID_FILE_ATTRIBUTES = 0xffffffff;
/** WIN32_FILE_ATTRIBUTE_DATA, which is also how WIN32_FIND_DATA begins. */
const ATTRIBUTE_DATA_BYTES = 36;

/** The entry has been checked to fit. */
export function giveAttributeData(guest: FileGuest, address: number, entry: VfsEntry): void {
    const { creation, access, write } = fileTimesOf(entry), size = entry.kind === "dir" ? 0 : entry.size;
    const to = guest.memory.data();
    to.setUint32(address, entry.kind === "dir" ? DIRECTORY : ARCHIVE, true);
    to.setBigUint64(address + 4, creation, true);
    to.setBigUint64(address + 12, access, true);
    to.setBigUint64(address + 20, write, true);
    to.setUint32(address + 28, Math.floor(size / 0x100000000), true);
    to.setUint32(address + 32, size, true);
}

/** What a name means. Undefined after an error. */
function named(guest: FileGuest, address: number, wide: boolean): VfsEntry | undefined {
    const name = readName(guest, address, wide), { files, sharing } = guest;
    if (name === undefined) return undefined;
    const path = files.resolvePath(name), entry = entryAt(files, path) ?? files.statVirtualSystemFile(path);
    const error = !entry ? files.missingError(path) : isFileAsDirectory(name, entry) ? NOT_A_DIRECTORY : sharing.isDoomed(path) ? ACCESS_DENIED : 0;
    if (!error) return entry!;
    fail(guest, error);
    return undefined;
}

const getFileAttributes = (wide: boolean) => (guest: FileGuest, name: number): number => {
    const entry = named(guest, name, wide);
    return !entry ? INVALID_FILE_ATTRIBUTES : entry.kind === "dir" ? DIRECTORY : ARCHIVE;
};

const getFileAttributesEx = (wide: boolean) => (guest: FileGuest, name: number, level: number, out: number): number => {
    if (level !== 0) return fail(guest, INVALID_PARAMETER);
    const entry = named(guest, name, wide);
    if (!entry) return 0;
    if (!guest.memory.usable(out, ATTRIBUTE_DATA_BYTES)) return fail(guest, NOACCESS);
    giveAttributeData(guest, out, entry);
    return 1;
};

/** The storage keeps no attributes. Whoever watches the directory hears of the change as on Windows. */
const setFileAttributes = (wide: boolean) => (guest: FileGuest, name: number, _attributes: number): number => {
    const entry = named(guest, name, wide);
    if (!entry) return 0;
    publishFsChange(entry.path, FILE_NOTIFY_CHANGE_ATTRIBUTES);
    return 1;
};

export const FILE_ATTRIBUTE_EXPORTS: SharedExports<FileGuest> = {
    ...ansiAndWide<FileGuest>("GetFileAttributes", "p:u", getFileAttributes),
    ...ansiAndWide<FileGuest>("GetFileAttributesEx", "pup:u", getFileAttributesEx),
    ...ansiAndWide<FileGuest>("SetFileAttributes", "pu:u", setFileAttributes),
};
