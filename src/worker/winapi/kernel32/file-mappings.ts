/** CreateFileMapping, OpenFileMapping, MapViewOfFile and what belongs to them. The errors are those of Windows 11. */
import { LogCategory, Logger } from "../../core/logger";
import { namedObjects, sessionName } from "../../modules/kernel32/named-objects";
import type { VfsFileHandle } from "../../runtime/filesystem/vfs";
import { ansiAndWide, fail, readText, type SharedExports } from "../guest";
import {
    ACCESS_DENIED, ALREADY_EXISTS, enqueue, FILE_NOT_FOUND, GENERIC_READ, INVALID_HANDLE, INVALID_PARAMETER, NAME_TOO_LONG, NO_SYSTEM_RESOURCES,
    NOT_ENOUGH_MEMORY, PATH_NOT_FOUND, type FileGuest,
} from "./file-guest";
import { FileObject, mayMap } from "./file-object";
import {
    allows, COPY, EXECUTE, GRANULARITY, INVALID_ADDRESS, isExecutable, isWritable, pageEnd, protectionOf, READ, Section, SECTION_EXECUTE, sectionRights,
    WRITE,
} from "./sections";
import { applyInheritance, markInheritable } from "./security-attributes";

const BAD_PATHNAME = 161, BAD_EXE_FORMAT = 193, FILE_INVALID = 1006, MAPPED_ALIGNMENT = 1132, PRIVILEGE_NOT_HELD = 1314;
const NO_FILE = 0xffffffff;

const PROTECTIONS = [2, 4, 8, 0x20, 0x40, 0x80];
export const SEC_RESERVE = 0x04000000;
const SEC_IMAGE = 0x01000000, SEC_COMMIT = 0x08000000, SEC_NOCACHE = 0x10000000, SEC_WRITECOMBINE = 0x40000000, SEC_LARGE_PAGES = 0x80000000;
const SEC_ALL = SEC_IMAGE | SEC_RESERVE | SEC_COMMIT | SEC_NOCACHE | SEC_WRITECOMBINE | SEC_LARGE_PAGES;
/** No page file has room for this much. */
const TOO_LARGE = 2 ** 47;

/** Why CreateFileMapping does not want the protection of its caller, or 0. */
function refusedProtection(page: number, flags: number): number {
    const kinds = flags & (SEC_RESERVE | SEC_COMMIT), memory = flags & (SEC_NOCACHE | SEC_WRITECOMBINE | SEC_LARGE_PAGES);
    if (!PROTECTIONS.includes(page) || flags & ~SEC_ALL) return INVALID_PARAMETER;
    if (kinds === (SEC_RESERVE | SEC_COMMIT) || (memory && !kinds)) return INVALID_PARAMETER;
    return flags & SEC_LARGE_PAGES ? PRIVILEGE_NOT_HELD : 0;
}

/** What a handle from CreateFileMapping may do. The protection of this call counts, not that of a section that was there. */
const rightsFor = (protection: number): number =>
    COPY | READ | (isWritable(protection) ? WRITE : 0) | (isExecutable(protection) ? SECTION_EXECUTE : 0);

/** The name in the directory of the session, or the error. Without a directory object of its own a program has no other. */
function nameAt({ memory }: FileGuest, address: number, wide: boolean): string | number {
    const given = address ? readText(memory, address, wide) : "";
    if (given === undefined) return NAME_TOO_LONG;
    const name = sessionName(given);
    return name.startsWith("\\") ? BAD_PATHNAME : /^(Global\\)?[^\\]*$/.test(name) ? name : PATH_NOT_FOUND;
}

type Report = (error: number) => void;

/** A handle of the section that has the name, or else of a new one. */
function create(guest: FileGuest, report: Report, attributes: number, protection: number, name: string, make: () => Section): number {
    const { files, handles, memory, sections } = guest, existing = name ? sections.named(name) : undefined;
    if (!existing && name && namedObjects.isTaken(name)) return report(INVALID_HANDLE), 0;
    const section = existing ?? make(), handle = handles.add(section);
    if (!handle) return report(NO_SYSTEM_RESOURCES), 0;
    if (!existing) sections.add(files, section);
    section.open = true;
    handles.setAttributes(handle, { grantedAccess: rightsFor(protection), flags: 0 });
    applyInheritance(memory, handle, attributes);
    report(existing ? ALREADY_EXISTS : 0);
    return handle;
}

const createFileMapping = (wide: boolean) => (
    guest: FileGuest, handle: number, attributes: number, protect: number, high: number, low: number, pName: number,
): number => {
    const { files, kernel, sections } = guest, protection = protect & 0xffff, flags = protect & ~0xffff, given = high * 2 ** 32 + low;
    const refused = refusedProtection(protection, flags);
    if (refused) return fail(guest, refused);
    const report = kernel.captureLastError();
    const finish = (size: number, file: VfsFileHandle | null): number => {
        const name = nameAt(guest, pName, wide);
        if (typeof name === "number") return report(name), 0;
        const made = namedObjects.whole(() => create(guest, report, attributes, protection, name,
            () => new Section(sections, size, file && files.duplicateHandle(file), protection, name, (flags & SEC_RESERVE) !== 0)));
        Logger.log(LogCategory.KERNEL32,
            `CreateFileMapping("${name}", ${file ? `"${file.path}"` : "memory"}, ${size} bytes, 0x${protect.toString(16)}) -> 0x${made.toString(16)}`);
        return made;
    };

    if (!handle || handle === NO_FILE) {
        if (flags & SEC_IMAGE) return fail(guest, BAD_EXE_FORMAT);
        if (!given) return fail(guest, INVALID_PARAMETER);
        return given < TOO_LARGE ? finish(given, null) : fail(guest, NOT_ENOUGH_MEMORY);
    }
    const file = guest.handles.file(handle);
    if (!file) return fail(guest, INVALID_HANDLE);
    if (!(file instanceof FileObject)) return fail(guest, BAD_EXE_FORMAT);
    const { vfsHandle } = file, { path } = vfsHandle, size = files.getFileSize(path);
    if (!mayMap(vfsHandle.access, isWritable(protection), isExecutable(protection))) return fail(guest, ACCESS_DENIED);
    if (flags & SEC_IMAGE) {
        Logger.warn(LogCategory.KERNEL32, `CreateFileMapping cannot lay out "${path}" as a program image`);
        return fail(guest, BAD_EXE_FORMAT);
    }
    if (!given && !size) return fail(guest, FILE_INVALID);
    if (given <= size) return finish(given || size, vfsHandle);
    if (!isWritable(protection)) return fail(guest, NOT_ENOUGH_MEMORY);
    return guest.park(enqueue(guest, file, async () => {
        // A request that was before this one may have made the file as long.
        if (files.getFileSize(path) < given) await files.truncateAt(path, given);
        return 0;
    }).then(error => error ? (report(error), 0) : finish(given, vfsHandle)));
};

const openFileMapping = (wide: boolean) => (guest: FileGuest, access: number, inherit: number, pName: number): number => {
    const { handles, sections } = guest;
    if (!pName) return fail(guest, INVALID_PARAMETER);
    const name = nameAt(guest, pName, wide);
    if (typeof name === "number") return fail(guest, name);
    const section = name ? sections.named(name) : undefined;
    if (!section) return fail(guest, !name || namedObjects.isTaken(name) ? INVALID_HANDLE : FILE_NOT_FOUND);
    if (!access) return fail(guest, ACCESS_DENIED);
    const handle = handles.add(section);
    if (!handle) return fail(guest, NO_SYSTEM_RESOURCES);
    section.open = true;
    handles.setAttributes(handle, { grantedAccess: sectionRights(access), flags: 0 });
    if (inherit) markInheritable(handle);
    return handle;
};

/** The addresses that views can have end here. */
const LAST_ADDRESS = { 4: 0x7fff0000, 8: 0x7fffffff0000 } as const;

function mapViewOfFile(guest: FileGuest, handle: number, access: number, high: number, low: number, size: number, address = 0): number {
    const { files, handles, kernel, memory: { pointerSize }, sections } = guest, section = handles.get(handle), offset = high * 2 ** 32 + low;
    if (access & GENERIC_READ) return fail(guest, INVALID_PARAMETER);
    if (!(section instanceof Section)) return fail(guest, INVALID_HANDLE);
    const protection = protectionOf(access), { grantedAccess } = handles.attributes(handle)!;
    const permitted = grantedAccess & (isWritable(protection) ? WRITE : READ) && (!isExecutable(protection) || grantedAccess & (SECTION_EXECUTE | EXECUTE));
    if (!permitted || !allows(section.protect, protection)) return fail(guest, ACCESS_DENIED);
    if (offset % GRANULARITY || address % GRANULARITY) return fail(guest, MAPPED_ALIGNMENT);
    if (pointerSize === 4 && size >= 0x80000000) return fail(guest, INVALID_PARAMETER);
    const limit = section.file ? section.size : pageEnd(section.size);
    if (offset >= limit || offset + size > limit) return fail(guest, ACCESS_DENIED);
    const length = pageEnd(size || limit - offset);
    if (address && address + length > LAST_ADDRESS[pointerSize]) return fail(guest, INVALID_PARAMETER);

    const view = sections.map(files, section, offset, length, protection, address);
    if (typeof view === "number") return fail(guest, view);
    const { base, block: { loading } } = view;
    if (!loading) return base;
    const report = kernel.captureLastError();
    return guest.park(loading.then(error => {
        if (!error) return base;
        void sections.unmap(files, view);
        report(error);
        return 0;
    }));
}

function unmapViewOfFile(guest: FileGuest, address: number): number {
    const { files, sections } = guest, view = sections.viewAt(address);
    if (!view) return fail(guest, INVALID_ADDRESS);
    // As on Windows, nobody hears here that a change could not be written.
    const done = sections.unmap(files, view);
    return typeof done === "number" ? 1 : guest.park(done.then(() => 1));
}

function flushViewOfFile(guest: FileGuest, address: number, size: number): number {
    const { files, kernel, sections } = guest, view = sections.viewAt(address), end = view ? view.base + view.size : 0;
    if (!view || address + size > end) return fail(guest, INVALID_ADDRESS);
    if (!isWritable(view.protection)) return 1;
    const done = sections.flushView(files, view, address, size ? address + size : end);
    if (typeof done === "number") return done ? fail(guest, done) : 1;
    const report = kernel.captureLastError();
    return guest.park(done.then(error => {
        if (error) report(error);
        return error ? 0 : 1;
    }));
}

export const FILE_MAPPING_EXPORTS: SharedExports<FileGuest> = {
    ...ansiAndWide<FileGuest>("CreateFileMapping", "hpuuup:h", createFileMapping),
    ...ansiAndWide<FileGuest>("OpenFileMapping", "uup:h", openFileMapping),
    MapViewOfFile: ["huuup:p", mapViewOfFile], MapViewOfFileEx: ["huuupp:p", mapViewOfFile],
    UnmapViewOfFile: ["p:u", unmapViewOfFile], FlushViewOfFile: ["pp:u", flushViewOfFile],
};
