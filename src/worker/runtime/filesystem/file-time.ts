import { TimeService } from "../time";

/**
 * File times every VFS surface reports (WIN32_FIND_DATA, GetFileTime,
 * BY_HANDLE_FILE_INFORMATION, FILE_BASIC_INFO, the CRT's _stat/_finddata), so the Win32 and
 * CRT views of a file cannot disagree.
 *
 * A file that the program has made, written to or given times has those (VfsEntry.times).
 * Any other ROM file reports the write time its bundle entry records, for creation, access
 * and write alike: the installer's own date,
 * which some titles verify. That record is a DOS wall-clock reading (zip/dos-time.ts); the
 * installer converted it from local time to UTC when it created the file, so it is read
 * here as guest-local time under the bias kernel32's LocalFileTimeToFileTime applies, and
 * the guest's local view of the file is the shipped reading. Anything without one reports VFS_FILE_TIME_UNIX_SECONDS. It must
 * never be zero: NTFS does not report a zero FILETIME, and the CRT maps one to time_t -1,
 * which localtime() answers with NULL.
 */
export const VFS_FILE_TIME_UNIX_SECONDS = 1577836800; // 2020-01-01T00:00:00Z

const FILETIME_UNIX_EPOCH_SECONDS = 11644473600n;

/** FILETIME: 100 ns ticks since 1601-01-01 UTC. */
export const VFS_FILETIME = (BigInt(VFS_FILE_TIME_UNIX_SECONDS) + FILETIME_UNIX_EPOCH_SECONDS) * 10_000_000n;

/** FILETIMEs: they need all of their 64 bits. */
export interface FileTimes { creation: bigint; access: bigint; write: bigint }
type Timed = { modified?: number; times?: Readonly<FileTimes> } | null | undefined;

export function fileTimeOfUnix(seconds: bigint): bigint { return (seconds + FILETIME_UNIX_EPOCH_SECONDS) * 10_000_000n; }

export function fileTimeNow(): bigint { return fileTimeOfUnix(0n) + BigInt(Math.trunc(TimeService.getInstance().nowUnixMs())) * 10_000n; }

/** The times to report for an entry. */
export function fileTimesOf(entry: Timed): Readonly<FileTimes> {
    if (entry?.times) return entry.times;
    let time = VFS_FILETIME;
    if (entry?.modified !== undefined) {
        // getTimezoneOffset() is the bias in minutes, UTC - local; the guest shares the host's zone.
        const seconds = Math.floor(entry.modified) + new Date().getTimezoneOffset() * 60;
        time = fileTimeOfUnix(BigInt(seconds));
    }
    return { creation: time, access: time, write: time };
}

/** The same times in Unix seconds, as the CRT reports them. */
export interface UnixTimes { creation: number; access: number; write: number }

export function unixTimesOf(entry: Timed): UnixTimes {
    const { creation, access, write } = fileTimesOf(entry), seconds = (time: bigint) => Number(time / 10_000_000n - FILETIME_UNIX_EPOCH_SECONDS);
    return { creation: seconds(creation), access: seconds(access), write: seconds(write) };
}
