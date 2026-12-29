import { Logger, LogCategory } from "../../core/logger";

export const OVERLAY_JOURNAL_FILE = "overlay-journal.bin";
/** A second tab of the same game cannot use the journal of the first one, and takes the next. */
export const OVERLAY_JOURNAL_FILES = [OVERLAY_JOURNAL_FILE, "overlay-journal-2.bin", "overlay-journal-3.bin"] as const;

export interface JournalFile {
    path: string;
    replace: boolean;
    shadowed: boolean;
    offset: number;
    bytes: Uint8Array;
    /** The file it replaces is spelled differently. */
    renamed?: boolean;
}

export interface JournalRecord {
    time: number;
    files: JournalFile[];
    forget?: string[];
    /** Files that go once all of `files` are written. */
    remove?: string[];
}

interface AccessHandle {
    read(buffer: Uint8Array, options: { at: number }): number;
    write(buffer: Uint8Array, options: { at: number }): number;
    truncate(size: number): void;
    getSize(): number;
    flush(): void;
    close(): void;
}

/** The last journal with a complete record that makes no sense, for a later look at it. */
export const DAMAGED_JOURNAL_FILE = "overlay-journal-damaged.bin";

const MAGIC = 0x314a5342;
const HEADER_BYTES = 16;
const LOCK_RETRY_MS = 100;
const LOCK_RETRIES = 20;
const aligned = (length: number): number => (length + 3) & ~3;

function digest(body: Uint8Array): number {
    const words = new Uint32Array(body.buffer, body.byteOffset, body.length >>> 2);
    let hash = 0x811c9dc5;
    for (let i = 0; i < words.length; i++) hash = Math.imul(hash ^ words[i]!, 0x01000193) ^ (hash >>> 15);
    return hash >>> 0;
}

export function encodeRecord(record: JournalRecord): Uint8Array {
    const index = new TextEncoder().encode(JSON.stringify({
        time: record.time,
        forget: record.forget,
        remove: record.remove,
        files: record.files.map(f => ({
            path: f.path, replace: f.replace, shadowed: f.shadowed, offset: f.offset, length: f.bytes.length, renamed: f.renamed,
        })),
    }));
    let length = aligned(4 + index.length);
    for (const f of record.files) length += f.bytes.length;
    const out = new Uint8Array(HEADER_BYTES + aligned(length));
    const view = new DataView(out.buffer);
    view.setUint32(HEADER_BYTES, index.length, true);
    out.set(index, HEADER_BYTES + 4);
    let at = HEADER_BYTES + aligned(4 + index.length);
    for (const f of record.files) {
        out.set(f.bytes, at);
        at += f.bytes.length;
    }
    const body = out.subarray(HEADER_BYTES);
    view.setUint32(0, MAGIC, true);
    view.setUint32(4, body.length, true);
    view.setUint32(8, digest(body), true);
    return out;
}

function decodeBody(body: Uint8Array): JournalRecord {
    const indexLength = new DataView(body.buffer).getUint32(0, true);
    const index = JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + indexLength))) as {
        time: number; forget?: string[]; remove?: string[]; files: Array<Omit<JournalFile, "bytes"> & { length: number }>;
    };
    let from = aligned(4 + indexLength);
    const files = index.files.map(({ length: size, ...file }) => {
        const bytes = body.subarray(from, from + size);
        if (typeof file.path !== "string" || !(size >= 0) || bytes.length !== size) throw new Error("record does not match its index");
        from += size;
        return { ...file, bytes };
    });
    return { time: index.time, forget: index.forget, ...(index.remove ? { remove: index.remove } : {}), files };
}

/**
 * Every complete record in order; a torn or foreign tail ends the list. So does a record whose
 * digest matches while its index cannot be read: `damaged` says so, as no later start can read it.
 */
export function decodeRecords(data: Uint8Array, damaged?: (error: unknown) => void): JournalRecord[] {
    const records: JournalRecord[] = [];
    let at = 0;
    while (at + HEADER_BYTES <= data.length) {
        const header = new DataView(data.buffer, data.byteOffset + at, HEADER_BYTES);
        const length = header.getUint32(4, true);
        if (header.getUint32(0, true) !== MAGIC || length < 4 || at + HEADER_BYTES + length > data.length) break;
        const body = data.slice(at + HEADER_BYTES, at + HEADER_BYTES + length);
        if (digest(body) !== header.getUint32(8, true)) break;
        try {
            records.push(decodeBody(body));
        } catch (e) {
            damaged?.(e);
            break;
        }
        at += HEADER_BYTES + length;
    }
    return records;
}

export class OverlayJournal {
    static readonly MAX_BYTES = 64 * 1024 * 1024;
    private handle: AccessHandle | null = null;
    private opening: Promise<void> | null = null;
    private size = 0;
    private closed = false;

    get ready(): boolean { return this.handle !== null; }

    fits(bytes: number): boolean { return this.size + bytes <= OverlayJournal.MAX_BYTES; }

    /**
     * A journal another tab holds, or one still holding its burst, is left alone. The lock is
     * only held while a burst is under way.
     */
    prepare(container: FileSystemDirectoryHandle): Promise<void> {
        if (this.handle || this.closed) return Promise.resolve();
        return this.opening ??= (async () => {
            try {
                for (const name of OVERLAY_JOURNAL_FILES) {
                    const handle = await openExclusive(await container.getFileHandle(name, { create: true }), 0);
                    if (handle && !this.closed && handle.getSize() === 0) {
                        this.handle = handle;
                        return;
                    }
                    handle?.close();
                    if (this.closed) return;
                }
            } catch (e) {
                Logger.warn(LogCategory.SYSTEM, `OPFS: save journal unavailable: ${e}`);
            } finally {
                this.opening = null;
            }
        })();
    }

    /**
     * `room`: bytes the commits of this record will need. A record is only worth having if they
     * fit as well, so the space is claimed once before the commits start.
     */
    append(record: JournalRecord, room = 0): "ok" | "full" | "unavailable" {
        if (!this.handle) return "unavailable";
        const data = encodeRecord(record);
        if (!this.fits(data.length)) return "unavailable";
        try {
            if (room > 0) this.handle.truncate(this.size + data.length + room);
            if (this.handle.write(data, { at: this.size }) !== data.length) throw new Error("short write");
            if (room > 0) this.handle.truncate(this.size + data.length);
            this.handle.flush();
            this.size += data.length;
            return "ok";
        } catch (e) {
            Logger.warn(LogCategory.SYSTEM, `OPFS: save journal write failed: ${e}`);
            try { this.handle.truncate(this.size); } catch {}
            return "full";
        }
    }

    clear(): void {
        if (!this.handle) return;
        try {
            if (this.size > 0) {
                this.handle.truncate(0);
                this.handle.flush();
                this.size = 0;
            }
            this.handle.close();
            this.handle = null;
        } catch (e) {
            Logger.error(LogCategory.SYSTEM, `OPFS: save journal could not be cleared: ${e}`);
        }
    }

    async close(): Promise<void> {
        this.closed = true;
        await this.opening;
        this.handle?.close();
        this.handle = null;
    }

    /** Replay what interrupted sessions left behind, oldest first. A journal locked by a live tab is skipped. */
    static async recover(container: FileSystemDirectoryHandle,
        apply: (records: JournalRecord[]) => Promise<void>): Promise<void> {
        const left: Array<{ handle: AccessHandle; records: JournalRecord[] }> = [];
        try {
            for (const name of OVERLAY_JOURNAL_FILES) {
                const handle = await openLeftover(container, name);
                if (!handle) continue;
                const entry = { handle, records: [] as JournalRecord[] };
                left.push(entry);
                const buffer = new Uint8Array(handle.getSize());
                const data = buffer.subarray(0, handle.read(buffer, { at: 0 }));
                let error: unknown;
                entry.records = decodeRecords(data, e => { error = e; });
                if (error !== undefined) await setAside(container, name, data, error);
            }
            left.sort((a, b) => (a.records[0]?.time ?? 0) - (b.records[0]?.time ?? 0));
            for (const { handle, records } of left) {
                if (records.length) await apply(records);
                handle.truncate(0);
                handle.flush();
            }
        } catch (e) {
            Logger.error(LogCategory.SYSTEM, `OPFS: replaying the save journal failed, kept for the next start: ${e}`);
        } finally {
            for (const { handle } of left) handle.close();
        }
    }
}

/** A record nobody can read would be tried at every start, and its journal never be free again. */
async function setAside(container: FileSystemDirectoryHandle, name: string, data: Uint8Array, error: unknown): Promise<void> {
    Logger.error(LogCategory.SYSTEM, `OPFS: ${name} holds an unreadable record, moved to ${DAMAGED_JOURNAL_FILE}: ${error}`);
    try {
        const handle = await openExclusive(await container.getFileHandle(DAMAGED_JOURNAL_FILE, { create: true }), 0);
        if (!handle) return;
        try {
            handle.truncate(0);
            handle.write(data, { at: 0 });
            handle.flush();
        } finally {
            handle.close();
        }
    } catch (e) {
        Logger.warn(LogCategory.SYSTEM, `OPFS: could not keep the unreadable journal: ${e}`);
    }
}

/** The records of journals no start has replayed yet, oldest first. Throws if a running game holds one. */
export async function readLeftoverRecords(container: FileSystemDirectoryHandle): Promise<JournalRecord[]> {
    const left: JournalRecord[][] = [];
    for (const name of OVERLAY_JOURNAL_FILES) {
        let file: File;
        try { file = await (await container.getFileHandle(name)).getFile(); }
        catch (e) { if ((e as { name?: string }).name === "NotFoundError") continue; throw e; }
        left.push(decodeRecords(new Uint8Array(await file.arrayBuffer())));
    }
    return left.sort((a, b) => (a[0]?.time ?? 0) - (b[0]?.time ?? 0)).flat();
}

async function openLeftover(container: FileSystemDirectoryHandle, name: string): Promise<AccessHandle | null> {
    try {
        const file = await container.getFileHandle(name);
        return (await file.getFile()).size === 0 ? null : await openExclusive(file, LOCK_RETRIES);
    } catch (e) {
        if ((e as { name?: string }).name !== "NotFoundError") {
            Logger.warn(LogCategory.SYSTEM, `OPFS: save journal unreadable: ${e}`);
        }
        return null;
    }
}

/** The lock of a tab that has just gone away is released a moment later, hence the retries. */
async function openExclusive(file: FileSystemFileHandle, retries: number): Promise<AccessHandle | null> {
    const open = (file as unknown as { createSyncAccessHandle?: () => Promise<AccessHandle> }).createSyncAccessHandle;
    if (!open) return null;
    for (let attempt = 0; ; attempt++) {
        try {
            return await open.call(file);
        } catch (e) {
            if ((e as { name?: string }).name !== "NoModificationAllowedError") throw e;
            if (attempt >= retries) return null;
            await new Promise(resolve => setTimeout(resolve, LOCK_RETRY_MS));
        }
    }
}
