/** DeleteFile, CopyFile and MoveFile. The storage cannot rename a file, so a move is a copy and a deletion. */
import { LogCategory, Logger } from "../../core/logger";
import { fileTimesOf } from "../../runtime/filesystem/file-time";
import type { VfsEntry, VirtualFileSystem } from "../../runtime/filesystem/vfs";
import { ansiAndWide, fail, type SharedExports } from "../guest";
import {
    ACCESS_DENIED, ALREADY_EXISTS, CREATE_ALWAYS, DISK_FULL, FILE_EXISTS, FILE_NOT_FOUND, GENERIC_READ, GENERIC_WRITE, IO_ERROR, NOT_SAME_DEVICE,
    NOT_A_DIRECTORY, NOT_SUPPORTED, OPEN_EXISTING, OPERATION_ABORTED, PATH_NOT_FOUND, settle, SHARING_VIOLATION, storageError, type FileGuest,
} from "./file-guest";
import { SHARE_ALL, SHARE_DELETE, SHARE_READ } from "./file-sharing";
import { endsWithBackslash, entryAt, isFileAsDirectory, readName } from "./names";
import { USER_MAPPED_FILE } from "./sections";

const REPLACE_EXISTING = 1, COPY_ALLOWED = 2, WRITE_THROUGH = 8;

/** A file up to this size is replaced in one step, so that it has either its old contents or the new ones. */
export const WHOLE_FILE_BYTES = 16 << 20;
const CHUNK_BYTES = 256 << 10;

/** Gives `target` the contents of `source`, which has `size` bytes. Resolves to the error. */
async function copyContents(files: VirtualFileSystem, source: string, size: number, target: string, overwrite: boolean): Promise<number> {
    const generation = files.mountGeneration, gone = () => files.mountGeneration !== generation;
    const input = files.openSync(source, GENERIC_READ, OPEN_EXISTING);
    if (!input) return files.missingError(source);
    if (size <= WHOLE_FILE_BYTES) {
        const bytes = new Uint8Array(size);
        if (await files.readInto(input, bytes, 0, size) !== size) return IO_ERROR;
        if (gone()) return OPERATION_ABORTED;
        return await files.replaceFile(target, bytes, overwrite, true) ? 0 : ACCESS_DENIED;
    }
    const output = files.openSync(target, GENERIC_WRITE, CREATE_ALWAYS);
    if (!output) return files.classifyOpenFailure(target, CREATE_ALWAYS);
    const chunk = new Uint8Array(CHUNK_BYTES);
    let error = 0;
    try {
        for (let left = size; left > 0 && !error;) {
            const count = await files.readInto(input, chunk, 0, Math.min(CHUNK_BYTES, left));
            if (gone()) return OPERATION_ABORTED;
            if (count <= 0) error = IO_ERROR;
            else if (await files.write(output, chunk.subarray(0, count)) !== count) error = DISK_FULL;
            left -= count;
        }
        // The original of a move is deleted next, so the copy has to be safe first.
        await files.flushFile(target);
        if (files.unsavedOverlayFiles().some(path => path.toLowerCase() === target.toLowerCase())) error ||= DISK_FULL;
    } catch (thrown) {
        error = storageError(thrown);
    }
    if (gone()) return OPERATION_ABORTED;
    if (error) await files.deleteFile(target);
    return error;
}

/** Why no file can come to be at `target`, or 0. The caller says what a file and a directory that are there mean. */
function obstacle(files: VirtualFileSystem, target: string, onFile: number, onDirectory: number): number {
    const existing = entryAt(files, target);
    if (existing) return existing.kind === "dir" ? onDirectory : onFile;
    const error = files.missingError(target);
    return error === FILE_NOT_FOUND ? 0 : error;
}

/**
 * Which shipped files are deleted is forgotten when the page closes. After a move of a shipped file to its
 * name with a tilde that the program did not finish, both exist in the next session, where Windows has only
 * the second. The program would fail for ever because its backup exists.
 */
const isLeftover = (files: VirtualFileSystem, entry: VfsEntry, source: string, target: string): boolean =>
    entry.source === "rom" && target.toLowerCase() === source.toLowerCase() + "~" &&
    files.statEntry(target)?.source === "overlay" && !files.hasRomFile(target);

const note = (what: string, error: number): number => {
    Logger.log(LogCategory.KERNEL32, `${what} -> ${error ? `error ${error}` : "OK"}`);
    return error;
};

/** The error of a file that is to be changed under its name, 0 if nothing stands in the way. */
function unfit(files: VirtualFileSystem, name: string, path: string, entry: VfsEntry | null, directory = ACCESS_DENIED): number {
    if (!entry) return files.missingError(path);
    return entry.kind === "dir" ? directory : isFileAsDirectory(name, entry) ? NOT_A_DIRECTORY : 0;
}

/** DeleteFile. The error, 0 for success. A file that is open goes with its last handle. */
export function deleteNamed({ files, sharing }: FileGuest, name: string): number | Promise<number> {
    const path = files.resolvePath(name), what = `DeleteFile("${path}")`, entry = entryAt(files, path);
    const error = unfit(files, name, path, entry) || sharing.refusal(path, { rights: SHARE_DELETE, share: SHARE_ALL });
    if (error || sharing.doom(path)) return note(what, error);
    const release = sharing.claim(path);
    return files.deleteFile(path, true).then(deleted => note(what, deleted ? 0 : ACCESS_DENIED)).finally(release);
}

const deleteFile = (wide: boolean) => (guest: FileGuest, address: number): number => {
    const name = readName(guest, address, wide);
    if (name === undefined) return 0;
    const deleted = deleteNamed(guest, name);
    return typeof deleted !== "number" ? settle(guest, deleted) : deleted ? fail(guest, deleted) : 1;
};

const copyFile = (wide: boolean) => (guest: FileGuest, from: number, to: number, failIfExists: number): number => {
    const { files, sections, sharing } = guest, name = readName(guest, from, wide);
    if (name === undefined) return 0;
    const source = files.resolvePath(name), entry = entryAt(files, source), wrong = unfit(files, name, source, entry);
    if (wrong || !entry) return fail(guest, note(`CopyFile("${source}")`, wrong));
    const newName = readName(guest, to, wide);
    if (newName === undefined) return 0;
    const target = files.resolvePath(newName), what = `CopyFile("${source}", "${target}")`;
    const error = endsWithBackslash(newName) ? obstacle(files, target, 0, PATH_NOT_FOUND) || NOT_A_DIRECTORY : obstacle(files, target, failIfExists ? FILE_EXISTS : 0, ACCESS_DENIED);
    if (error) return fail(guest, note(what, error));
    const refused = sharing.refusal(source, { rights: SHARE_READ, share: SHARE_ALL }) || (sections.isMapped(target) ? USER_MAPPED_FILE : 0);
    const release = refused || source.toLowerCase() === target.toLowerCase() ? undefined : sharing.claim(target);
    if (!release) return fail(guest, note(what, refused || SHARING_VIOLATION));
    const { write } = fileTimesOf(entry);
    return settle(guest, copyContents(files, source, entry.size, target, failIfExists === 0).then(failed => {
        if (!failed) files.setTimes(target, { creation: 0n, access: 0n, write });
        return note(what, failed);
    }).finally(release));
};

function move(guest: FileGuest, from: number, to: number, flags: number, wide: boolean): number {
    const { files, sections, sharing } = guest, name = readName(guest, from, wide);
    if (name === undefined) return 0;
    if (flags & ~(REPLACE_EXISTING | COPY_ALLOWED | WRITE_THROUGH)) return fail(guest, NOT_SUPPORTED);
    const source = files.resolvePath(name), entry = entryAt(files, source), wrong = unfit(files, name, source, entry, NOT_SUPPORTED);
    if (wrong || !entry) return fail(guest, note(`MoveFile("${source}")`, wrong));
    const newName = readName(guest, to, wide);
    if (newName === undefined) return 0;
    const target = files.resolvePath(newName), what = `MoveFile("${source}", "${target}")`;
    if (source.toLowerCase() === target.toLowerCase()) return 1;
    if (source[0]!.toLowerCase() !== target[0]!.toLowerCase() && !(flags & COPY_ALLOWED)) return fail(guest, note(what, NOT_SAME_DEVICE));
    const overwrite = (flags & REPLACE_EXISTING) !== 0 || isLeftover(files, entry, source, target);
    const error = obstacle(files, target, overwrite ? 0 : ALREADY_EXISTS, overwrite ? ACCESS_DENIED : ALREADY_EXISTS);
    if (error) return fail(guest, note(what, error));
    const release = sharing.claim(source, target);
    if (!release) return fail(guest, note(what, SHARING_VIOLATION));
    const generation = files.mountGeneration, kept = fileTimesOf(entry), { size } = entry;
    async function run(): Promise<number> {
        // Views of the file that is replaced keep showing that one.
        sections.gone(target);
        const failed = await copyContents(files, source, size, target, overwrite);
        if (failed) return failed;
        if (files.mountGeneration !== generation) return OPERATION_ABORTED;
        files.setTimes(target, kept);
        sections.moved(files, source, target);
        return await files.deleteFile(source, true) ? 0 : ACCESS_DENIED;
    }
    return settle(guest, run().then(failed => note(what, failed)).finally(release));
}

const moveFile = (wide: boolean) => (guest: FileGuest, from: number, to: number): number => move(guest, from, to, COPY_ALLOWED, wide);
const moveFileEx = (wide: boolean) => (guest: FileGuest, from: number, to: number, flags: number): number => move(guest, from, to, flags, wide);

export const FILE_MOVE_EXPORTS: SharedExports<FileGuest> = {
    ...ansiAndWide<FileGuest>("DeleteFile", "p:u", deleteFile),
    ...ansiAndWide<FileGuest>("CopyFile", "ppu:u", copyFile),
    ...ansiAndWide<FileGuest>("MoveFile", "pp:u", moveFile),
    ...ansiAndWide<FileGuest>("MoveFileEx", "ppu:u", moveFileEx),
};
