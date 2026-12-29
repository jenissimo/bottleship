/** DeleteFile, CopyFile and MoveFile. The storage cannot rename a file, so a move is a copy and a deletion. */
import { LogCategory, Logger } from "../../core/logger";
import type { VfsEntry, VirtualFileSystem } from "../../runtime/filesystem/vfs";
import { ansiAndWide, fail, type SharedExports } from "../guest";
import {
    ACCESS_DENIED, ALREADY_EXISTS, CREATE_ALWAYS, DISK_FULL, FILE_EXISTS, FILE_NOT_FOUND, GENERIC_READ, GENERIC_WRITE, IO_ERROR, NOT_SAME_DEVICE,
    NOT_SUPPORTED, OPEN_EXISTING, OPERATION_ABORTED, SHARING_VIOLATION, storageError, type FileGuest,
} from "./file-guest";
import { SHARE_DELETE, SHARE_READ, SHARE_WRITE } from "./file-sharing";
import { fileTimeNow } from "./file-times";
import { entryAt, readName } from "./names";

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
        return await files.replaceFile(target, bytes, overwrite) ? 0 : ACCESS_DENIED;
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

const deleteFile = (wide: boolean) => (guest: FileGuest, name: number): number => {
    const { files, sharing, times } = guest, text = readName(guest, name, wide);
    if (text === undefined) return 0;
    const path = files.resolvePath(text), what = `DeleteFile("${path}")`, entry = entryAt(files, path);
    if (!entry || entry.kind === "dir") return fail(guest, note(what, entry ? ACCESS_DENIED : files.missingError(path)));
    const release = sharing.claim(path);
    if (!release) return fail(guest, note(what, SHARING_VIOLATION));
    return guest.settle(files.deleteFile(path).then(deleted => {
        if (deleted) times.forget(path);
        return note(what, deleted ? 0 : ACCESS_DENIED);
    }).finally(release));
};

const copyFile = (wide: boolean) => (guest: FileGuest, from: number, to: number, failIfExists: number): number => {
    const { files, sharing, times } = guest, name = readName(guest, from, wide);
    const newName = name === undefined ? undefined : readName(guest, to, wide);
    if (name === undefined || newName === undefined) return 0;
    const source = files.resolvePath(name), target = files.resolvePath(newName), what = `CopyFile("${source}", "${target}")`;
    const entry = entryAt(files, source);
    if (!entry || entry.kind === "dir") return fail(guest, note(what, entry ? ACCESS_DENIED : files.missingError(source)));
    const error = obstacle(files, target, failIfExists ? FILE_EXISTS : 0, ACCESS_DENIED);
    if (error) return fail(guest, note(what, error));
    const readable = sharing.admits(source, { rights: SHARE_READ, share: SHARE_READ | SHARE_WRITE | SHARE_DELETE });
    const release = readable && source.toLowerCase() !== target.toLowerCase() ? sharing.claim(target) : undefined;
    if (!release) return fail(guest, note(what, SHARING_VIOLATION));
    const { write } = times.of(entry);
    return guest.settle(copyContents(files, source, entry.size, target, failIfExists === 0).then(failed => {
        const now = fileTimeNow();
        if (!failed) times.give(target, { creation: now, access: now, write });
        return note(what, failed);
    }).finally(release));
};

function move(guest: FileGuest, from: number, to: number, flags: number, wide: boolean): number {
    const { files, sharing, times } = guest, name = readName(guest, from, wide);
    if (name === undefined) return 0;
    if (flags & ~(REPLACE_EXISTING | COPY_ALLOWED | WRITE_THROUGH)) return fail(guest, NOT_SUPPORTED);
    const newName = readName(guest, to, wide);
    if (newName === undefined) return 0;
    const source = files.resolvePath(name), target = files.resolvePath(newName), what = `MoveFile("${source}", "${target}")`;
    const entry = entryAt(files, source);
    if (!entry || entry.kind === "dir") return fail(guest, note(what, entry ? NOT_SUPPORTED : files.missingError(source)));
    if (source.toLowerCase() === target.toLowerCase()) return 1;
    if (source[0]!.toLowerCase() !== target[0]!.toLowerCase() && !(flags & COPY_ALLOWED)) return fail(guest, note(what, NOT_SAME_DEVICE));
    const overwrite = (flags & REPLACE_EXISTING) !== 0 || isLeftover(files, entry, source, target);
    const error = obstacle(files, target, overwrite ? 0 : ALREADY_EXISTS, overwrite ? ACCESS_DENIED : ALREADY_EXISTS);
    if (error) return fail(guest, note(what, error));
    const release = sharing.claim(source, target);
    if (!release) return fail(guest, note(what, SHARING_VIOLATION));
    const generation = files.mountGeneration, kept = times.of(entry), { size } = entry;
    async function run(): Promise<number> {
        const failed = await copyContents(files, source, size, target, overwrite);
        if (failed) return failed;
        if (files.mountGeneration !== generation) return OPERATION_ABORTED;
        times.give(target, kept);
        if (!await files.deleteFile(source)) return ACCESS_DENIED;
        times.forget(source);
        return 0;
    }
    return guest.settle(run().then(failed => note(what, failed)).finally(release));
}

const moveFile = (wide: boolean) => (guest: FileGuest, from: number, to: number): number => move(guest, from, to, COPY_ALLOWED, wide);
const moveFileEx = (wide: boolean) => (guest: FileGuest, from: number, to: number, flags: number): number => move(guest, from, to, flags, wide);

export const FILE_MOVE_EXPORTS: SharedExports<FileGuest> = {
    ...ansiAndWide<FileGuest>("DeleteFile", "p:u", deleteFile),
    ...ansiAndWide<FileGuest>("CopyFile", "ppu:u", copyFile),
    ...ansiAndWide<FileGuest>("MoveFile", "pp:u", moveFile),
    ...ansiAndWide<FileGuest>("MoveFileEx", "ppu:u", moveFileEx),
};
