import { Logger, LogCategory } from "../../core/logger";

export const OVERLAY_JOURNAL_FILE = "overlay-journal.bin";

export interface JournalFile {
    path: string;
    replace: boolean;
    shadowed: boolean;
    offset: number;
    bytes: Uint8Array;
}

export interface JournalRecord {
    time: number;
    files: JournalFile[];
    forget?: string[];
}

interface AccessHandle {
    read(buffer: Uint8Array, options: { at: number }): number;
    write(buffer: Uint8Array, options: { at: number }): number;
    truncate(size: number): void;
    getSize(): number;
    flush(): void;
    close(): void;
}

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
        files: record.files.map(f => ({
            path: f.path, replace: f.replace, shadowed: f.shadowed, offset: f.offset, length: f.bytes.length,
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

export function decodeRecords(data: Uint8Array): JournalRecord[] {
    const records: JournalRecord[] = [];
    let at = 0;
    while (at + HEADER_BYTES <= data.length) {
        const header = new DataView(data.buffer, data.byteOffset + at, HEADER_BYTES);
        const length = header.getUint32(4, true);
        if (header.getUint32(0, true) !== MAGIC || length < 4 || at + HEADER_BYTES + length > data.length) break;
        const body = data.slice(at + HEADER_BYTES, at + HEADER_BYTES + length);
        if (digest(body) !== header.getUint32(8, true)) break;
        const indexLength = new DataView(body.buffer).getUint32(0, true);
        const index = JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + indexLength))) as {
            time: number; forget?: string[]; files: Array<Omit<JournalFile, "bytes"> & { length: number }>;
        };
        let from = aligned(4 + indexLength);
        records.push({
            time: index.time,
            forget: index.forget,
            files: index.files.map(({ length: size, ...file }) => {
                const bytes = body.subarray(from, from + size);
                from += size;
                return { ...file, bytes };
            }),
        });
        at += HEADER_BYTES + length;
    }
    return records;
}

export class OverlayJournal {
    static readonly MAX_BYTES = 16 * 1024 * 1024;
    private handle: AccessHandle | null = null;
    private opening: Promise<void> | null = null;
    private size = 0;
    private closed = false;

    get ready(): boolean { return this.handle !== null; }

    fits(bytes: number): boolean { return this.size + bytes <= OverlayJournal.MAX_BYTES; }

    prepare(container: FileSystemDirectoryHandle): Promise<void> {
        if (this.handle || this.closed) return Promise.resolve();
        return this.opening ??= (async () => {
            try {
                const file = await container.getFileHandle(OVERLAY_JOURNAL_FILE, { create: true });
                const handle = await openExclusive(file, 0);
                if (handle && !this.closed && handle.getSize() === 0) {
                    this.handle = handle;
                } else {
                    handle?.close();
                    this.closed = true;
                }
            } catch (e) {
                this.closed = true;
                Logger.warn(LogCategory.SYSTEM, `OPFS: save journal unavailable: ${e}`);
            } finally {
                this.opening = null;
            }
        })();
    }

    append(record: JournalRecord): boolean {
        if (!this.handle) return false;
        const data = encodeRecord(record);
        if (!this.fits(data.length)) return false;
        try {
            if (this.handle.write(data, { at: this.size }) !== data.length) throw new Error("short write");
            this.handle.flush();
            this.size += data.length;
            return true;
        } catch (e) {
            Logger.warn(LogCategory.SYSTEM, `OPFS: save journal write failed: ${e}`);
            try { this.handle.truncate(this.size); } catch {}
            return false;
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

    static async recover(container: FileSystemDirectoryHandle,
        apply: (records: JournalRecord[]) => Promise<void>): Promise<void> {
        let file: FileSystemFileHandle;
        try {
            file = await container.getFileHandle(OVERLAY_JOURNAL_FILE);
            if ((await file.getFile()).size === 0) return;
        } catch (e) {
            if ((e as { name?: string }).name !== "NotFoundError") {
                Logger.warn(LogCategory.SYSTEM, `OPFS: save journal unreadable: ${e}`);
            }
            return;
        }
        const handle = await openExclusive(file, LOCK_RETRIES);
        if (!handle) return;
        try {
            const data = new Uint8Array(handle.getSize());
            const read = handle.read(data, { at: 0 });
            const records = decodeRecords(data.subarray(0, read));
            if (records.length) await apply(records);
            handle.truncate(0);
            handle.flush();
        } catch (e) {
            Logger.error(LogCategory.SYSTEM, `OPFS: replaying the save journal failed, kept for the next start: ${e}`);
        } finally {
            handle.close();
        }
    }
}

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
