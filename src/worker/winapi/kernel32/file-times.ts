import { fileTimeOf } from "../../runtime/filesystem/file-time";
import type { VfsEntry } from "../../runtime/filesystem/vfs";
import { TimeService } from "../../runtime/time";

/** FILETIME values: they need all of their 64 bits. */
export interface FileTimes { creation: bigint; access: bigint; write: bigint }

const UNIX_EPOCH_MS = 11_644_473_600_000n, TICKS_PER_MS = 10_000n;

export function fileTimeNow(): bigint {
    return (BigInt(Math.trunc(TimeService.getInstance().nowUnixMs())) + UNIX_EPOCH_MS) * TICKS_PER_MS;
}

/**
 * Times that files got from the running program. The storage does not keep them, so they end with
 * the program. Any other file has the time that its bundle records.
 */
export class FileTimeStore {
    private readonly given = new Map<string, FileTimes>();

    of(entry: VfsEntry): Readonly<FileTimes> {
        const time = fileTimeOf(entry);
        return this.given.get(entry.path.toLowerCase()) ?? { creation: time, access: time, write: time };
    }

    /** The times of a file being opened, for its handles to change. Without an entry it is made now. */
    opened(path: string, entry: VfsEntry | null): FileTimes {
        const key = path.toLowerCase(), known = this.given.get(key);
        if (known) return known;
        const now = fileTimeNow(), times = entry ? { ...this.of(entry) } : { creation: now, access: now, write: now };
        this.given.set(key, times);
        return times;
    }

    give(path: string, times: Readonly<FileTimes>): void { this.given.set(path.toLowerCase(), { ...times }); }
    forget(path: string): void { this.given.delete(path.toLowerCase()); }
    clear(): void { this.given.clear(); }
}
