/**
 * The times that files get from the program: the same rules for both ABIs and the C runtime, in this
 * session and in the next one. Measured on Windows 11.
 * https://learn.microsoft.com/en-us/windows/win32/sysinfo/file-times
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ZipArchive, ZipEntry } from "@bottleship/formats/zip";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import type { ThunkImplementation } from "../../src/worker/core/thunking/thunk-dispatcher";
import { registerUcrtExports, type UcrtHost } from "../../src/worker/modules/crt-ucrt";
import { FIND_LAYOUTS, STAT64_OFFSETS, registerVc9IoExports, type Vc9IoHost } from "../../src/worker/modules/crt-vc9-io";
import { fileTimesOf, unixTimesOf, VFS_FILETIME } from "../../src/worker/runtime/filesystem/file-time";
import { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import { TimeService } from "../../src/worker/runtime/time";
import { type FakeDirHandle, findFakeByName, installFakeOpfs } from "./fixtures/fake-opfs";
import { guestRigs, type GuestRig } from "./helpers/both-abis";

const GENERIC_READ = 0x80000000, GENERIC_WRITE = 0x40000000, SHARE_ALL = 7;
const CREATE_ALWAYS = 2, OPEN_EXISTING = 3;
const NEVER = 0xffff_ffff_ffff_ffffn;

/** Midday of 1 to 4 January 2024 UTC, in Unix milliseconds and as FILETIMEs. */
const DAYS = [1, 2, 3, 4].map(day => Date.UTC(2024, 0, day, 12));
const [FIRST, SECOND, THIRD, FOURTH] = DAYS.map(ms => (BigInt(ms) + 11_644_473_600_000n) * 10_000n) as [bigint, bigint, bigint, bigint];
const HOUR = 36_000_000_000n;

async function mounted(gameId: string): Promise<VirtualFileSystem> {
    const files = new VirtualFileSystem();
    await files.initOverlay(gameId);
    await files.ensureOverlayIndex();
    const entry: ZipEntry = { name: "Shipped.dat", compressedSize: 3, uncompressedSize: 3, compression: 0, localHeaderOffset: 0, isDirectory: false };
    const bytes = Uint8Array.of(1, 2, 3);
    files.mountRom({ readEntry: async () => bytes, readEntryRange: async (_: ZipEntry, at: number, size: number) => bytes.slice(at, at + size),
        readEntryRangeSync: (_: ZipEntry, at: number, size: number) => bytes.slice(at, at + size),
    } as unknown as ZipArchive, "", new Map([[entry.name, entry]]));
    return files;
}

describe("times of files", () => {
    const clock = TimeService.getInstance(), { navigator } = globalThis;
    let games = 0, game = "", files: VirtualFileSystem, root: FakeDirHandle;
    const day = (index: 1 | 2 | 3 | 4) => { clock.setManualTime(1000, DAYS[index - 1]!); };
    const timesOf = (name: string, from = files) => {
        const { creation, access, write } = fileTimesOf(from.statEntry(name));
        return [creation, access, write];
    };
    beforeEach(async () => {
        root = installFakeOpfs();
        files = await mounted(game = "test:file-times-" + ++games);
        day(1);
    });
    afterEach(() => { clock.setMode("realtime"); });
    afterAll(() => { (globalThis as unknown as { navigator: unknown }).navigator = navigator; });

    describe.each(guestRigs())("%s", (_abi, create) => {
        let rig: GuestRig;
        beforeEach(() => { rig = create(files); });

        const wide = (text: string) => rig.data([...text, "\0"].flatMap(char => [char.charCodeAt(0) & 0xff, char.charCodeAt(0) >> 8]));
        const fileTime = (value: bigint) => rig.data(new Uint8Array(new BigUint64Array([value]).buffer));
        const timeAt = (address: number) => BigInt(rig.memory.u32(address)) | BigInt(rig.memory.u32(address + 4)) << 32n;
        const open = (name: string, mode = OPEN_EXISTING) => {
            const handle = rig.call("CreateFileW", wide(name), GENERIC_READ | GENERIC_WRITE, SHARE_ALL, 0, mode, 0, 0);
            expect(handle).not.toBe(0xffffffff);
            return handle;
        };
        const write = async (handle: number) => {
            expect((await rig.finish("WriteFile", handle, rig.data([9]), 1, rig.data(4), 0)).result).toBe(1);
        };
        /** By name, and it must not matter how the program asks. */
        const reported = (name: string) => {
            const out = rig.data(592);
            expect(rig.call("GetFileAttributesExW", wide(name), 0, out)).toBe(1);
            const times = [4, 12, 20].map(at => timeAt(out + at)), find = rig.call("FindFirstFileW", wide(name), out);
            expect([4, 12, 20].map(at => timeAt(out + at))).toEqual(times);
            rig.call("FindClose", find);
            const handle = open(name), byHandle = [rig.data(8), rig.data(8), rig.data(8)];
            expect(rig.call("GetFileTime", handle, ...byHandle)).toBe(1);
            rig.call("CloseHandle", handle);
            expect(byHandle.map(timeAt)).toEqual(times);
            return times;
        };

        test("a new file has the time when it was made, and a write changes only the time of writing", async () => {
            const handle = open("New.dat", CREATE_ALWAYS);
            expect(reported("New.dat")).toEqual([FIRST, FIRST, FIRST]);
            day(2);
            await write(handle);
            rig.call("CloseHandle", handle);
            day(3);
            expect(reported("New.dat")).toEqual([FIRST, FIRST, SECOND]);
            rig.call("CloseHandle", open("New.dat", CREATE_ALWAYS));
            expect(reported("New.dat")).toEqual([FIRST, FIRST, THIRD]);
        });

        test("a shipped file that the program writes to keeps the time when it was made", async () => {
            expect(reported("Shipped.dat")).toEqual([VFS_FILETIME, VFS_FILETIME, VFS_FILETIME]);
            const handle = open("Shipped.dat");
            await write(handle);
            rig.call("CloseHandle", handle);
            expect(reported("Shipped.dat")).toEqual([VFS_FILETIME, VFS_FILETIME, FIRST]);
        });

        test("SetFileTime counts to 100 ns, and later writes through its handle leave the time of writing alone", async () => {
            const handle = open("New.dat", CREATE_ALWAYS), other = open("New.dat");
            expect(rig.call("SetFileTime", handle, fileTime(THIRD), 0, 0)).toBe(1);
            day(2);
            await write(handle);
            expect(reported("New.dat")).toEqual([THIRD, FIRST, SECOND]);
            expect(rig.call("SetFileTime", handle, fileTime(SECOND + 1n), fileTime(SECOND + 2n), fileTime(SECOND + 3n))).toBe(1);
            await write(handle);
            expect(reported("New.dat")).toEqual([SECOND + 1n, SECOND + 2n, SECOND + 3n]);
            expect(rig.call("SetFileTime", handle, 0, fileTime(0n), fileTime(THIRD + 4n))).toBe(1);
            expect(reported("New.dat")).toEqual([SECOND + 1n, SECOND + 2n, THIRD + 4n]);
            day(4);
            await write(other);
            expect(reported("New.dat")).toEqual([SECOND + 1n, SECOND + 2n, FOURTH]);
            expect(rig.call("SetFileTime", other, 0, 0, fileTime(NEVER))).toBe(1);
            day(1);
            await write(other);
            expect(reported("New.dat")).toEqual([SECOND + 1n, SECOND + 2n, FOURTH]);
        });

        test("a copy takes over the time of writing, a move takes over every time, and a deleted file leaves none", async () => {
            files.setTimes("Shipped.dat", { creation: FIRST + HOUR, access: FIRST + 2n * HOUR, write: FIRST + 3n * HOUR });
            day(2);
            for (const [name, ...paths] of [["CopyFileW", "Shipped.dat", "Copy.dat"], ["MoveFileW", "Shipped.dat", "Moved.dat"]] as const) {
                expect(await rig.finish(name, ...paths.map(wide), 0)).toEqual({ result: 1, error: 0 });
            }
            expect(reported("Copy.dat")).toEqual([SECOND, SECOND, FIRST + 3n * HOUR]);
            expect(reported("Moved.dat")).toEqual([FIRST + HOUR, FIRST + 2n * HOUR, FIRST + 3n * HOUR]);
            day(3);
            expect((await rig.finish("CopyFileW", wide("Moved.dat"), wide("Copy.dat"), 0)).result).toBe(1);
            expect(reported("Copy.dat")).toEqual([SECOND, SECOND, FIRST + 3n * HOUR]);
            expect((await rig.finish("DeleteFileW", wide("Moved.dat"))).result).toBe(1);
            const handle = open("Moved.dat", CREATE_ALWAYS);
            rig.call("CloseHandle", handle);
            expect(reported("Moved.dat")).toEqual([THIRD, THIRD, THIRD]);
        });

        test("a new directory has a time as well", () => {
            expect(rig.call("CreateDirectoryW", wide("Saves"), 0)).toBe(1);
            const out = rig.data(36);
            expect(rig.call("GetFileAttributesExW", wide("Saves"), 0, out)).toBe(1);
            expect([4, 12, 20].map(at => timeAt(out + at))).toEqual([FIRST, FIRST, FIRST]);
        });
    });

    test("they last longer than the session", async () => {
        await files.replaceFile("Save.dat", Uint8Array.of(1));
        await files.replaceFile("Gone.dat", Uint8Array.of(1));
        files.createDirectorySync("Saves");
        files.setTimes("Shipped.dat", { creation: 0n, access: 0n, write: THIRD + 7n });
        await files.deleteFile("Gone.dat");
        files.createDirectorySync("Empty");
        await files.removeDirectory("Empty");
        // Logs do not outlive the session, and neither do their times.
        await files.replaceFile("Game.log", Uint8Array.of(1));
        expect(timesOf("Game.log")).toEqual([FIRST, FIRST, FIRST]);
        await files.flushAll();
        const kept = JSON.parse(new TextDecoder().decode(findFakeByName(root, "overlay-shadow.json")!.data)).times;
        expect(Object.keys(kept).sort()).toEqual(["c:\\save.dat", "c:\\saves", "c:\\shipped.dat"]);
        await files.detachOverlay();
        expect(files.statEntry("Shipped.dat")!.times).toBeUndefined();

        day(4);
        const next = await mounted(game);
        expect(timesOf("Save.dat", next)).toEqual([FIRST, FIRST, FIRST]);
        expect(timesOf("Saves", next)).toEqual([FIRST, FIRST, FIRST]);
        expect(timesOf("Shipped.dat", next)).toEqual([VFS_FILETIME, VFS_FILETIME, THIRD + 7n]);
        expect(next.listDirectory("C:\\").map(({ name, times }) => [name, times?.write]).sort()).toEqual([["Save.dat", FIRST], ["Saves", FIRST], ["Shipped.dat", THIRD + 7n]]);
        await next.truncateAt("Save.dat", 0);
        expect(timesOf("Save.dat", next)).toEqual([FIRST, FIRST, FOURTH]);
        await next.revertToRom("Shipped.dat");
        expect(timesOf("Shipped.dat", next)).toEqual([VFS_FILETIME, VFS_FILETIME, VFS_FILETIME]);
        await next.detachOverlay();
    });

    describe("in the C runtime", () => {
        // The rigs put back what they replace.
        guestRigs();
        const NAME = 0x100, OUT = 0x200, TIMES = 0x800;
        let mem: Uint8Array, exports: Record<string, ThunkImplementation>, errors: number[];
        beforeEach(() => {
            guest(files);
            mem = new Uint8Array(0x1000);
            Mem.bind(() => mem);
            exports = {};
            errors = [];
            const host = {
                readCString: (at: number) => Buffer.from(mem.subarray(at, mem.indexOf(0, at))).toString("latin1"),
                memset: (at: number, value: number, size: number) => { mem.fill(value, at, at + size); return at; },
                setErrno: (error: number) => { errors.push(error); return true; },
                filelength: () => 3, pathOf: () => "C:\\Shipped.dat",
            } as Partial<UcrtHost & Vc9IoHost> as UcrtHost & Vc9IoHost;
            registerUcrtExports(exports, host);
            registerVc9IoExports(exports, host);
        });
        const [, guest] = guestRigs()[0]!;
        const name = (text: string) => { mem.set(Buffer.from(text + "\0", "latin1"), NAME); return NAME; };
        const call = (entry: string, ...args: number[]) => exports[entry]!(null as never, mem, args);
        const seconds = (at: number) => Number(new DataView(mem.buffer).getBigInt64(at, true));
        const unix = (index: number) => DAYS[index - 1]! / 1000;

        test("_utime sets the times of access and writing, and _stat and _findfirst tell all three", () => {
            const { times: [creation, access, write] } = FIND_LAYOUTS.finddata64, { st_atime, st_mtime, st_ctime } = STAT64_OFFSETS;
            files.setTimes("Shipped.dat", { creation: FIRST, access: 0n, write: 0n });
            new DataView(mem.buffer).setBigInt64(TIMES, BigInt(unix(2)), true);
            new DataView(mem.buffer).setBigInt64(TIMES + 8, BigInt(unix(3)), true);
            expect(call("_utime64", name("Shipped.dat"), TIMES)).toBe(0);
            for (const [entry, first] of [["_stat64", name("Shipped.dat")], ["_fstat64", 3]] as const) {
                expect(call(entry, first, OUT)).toBe(0);
                expect([st_ctime, st_atime, st_mtime].map(at => seconds(OUT + at))).toEqual([unix(1), unix(2), unix(3)]);
            }
            expect(call("_findfirst64", name("Shipped.dat"), OUT)).toBeGreaterThan(0);
            expect([creation, access, write].map(at => seconds(OUT + at))).toEqual([unix(1), unix(2), unix(3)]);

            new DataView(mem.buffer).setInt32(TIMES, unix(4), true);
            new DataView(mem.buffer).setInt32(TIMES + 4, -60, true);
            expect(call("_utime32", name("Shipped.dat"), TIMES)).toBe(0);
            expect(unixTimesOf(files.statEntry("Shipped.dat"))).toEqual({ creation: unix(1), access: unix(4), write: -60 });
            day(2);
            expect(call("_utime", name("Shipped.dat"), 0)).toBe(0);
            expect(unixTimesOf(files.statEntry("Shipped.dat"))).toEqual({ creation: unix(1), access: unix(2), write: unix(2) });
        });

        test("_utime needs a file", () => {
            files.createDirectorySync("Saves");
            expect([call("_utime64", name("None"), 0), call("_utime64", name("Saves"), 0)]).toEqual([-1, -1]);
            expect(errors).toEqual([2, 13]);
        });
    });
});
