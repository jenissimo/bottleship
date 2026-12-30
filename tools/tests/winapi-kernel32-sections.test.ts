/**
 * File mappings for both ABIs: what CreateFileMapping and MapViewOfFile accept, who sees the bytes that a view
 * changes, and what a mapped file refuses. The answers are those of Windows 11.
 * https://learn.microsoft.com/en-us/windows/win32/memory/file-mapping
 */
import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { preemptionManager } from "../../src/worker/core/cpu/preemption-manager";
import { setFileApisAnsi } from "../../src/worker/modules/kernel32/file-io-strings";
import { Kernel32 } from "../../src/worker/modules/kernel32";
import type { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import { Win64Machine } from "../../src/worker/wwt/win64/machine";
import { installFakeOpfs } from "./fixtures/fake-opfs";
import { guestRigs, queryMemory, type GuestRig } from "./helpers/both-abis";
import { contents, mountShipped } from "./helpers/shipped-files";

const MEMORY = -1, NONE = 0xffffffff, SAME_PROCESS = -1;
const GENERIC_READ = 0x80000000, GENERIC_WRITE = 0x40000000, GENERIC_EXECUTE = 0x20000000, GENERIC_ALL = 0x10000000;
const CREATE_ALWAYS = 2, OPEN_EXISTING = 3, TRUNCATE_EXISTING = 5, BACKUP = 0x02000000;
const SHARE_ALL = 7, SHARE_NO_WRITE = 5;
const NOACCESS = 1, READONLY = 2, READWRITE = 4, WRITECOPY = 8;
const COPY = 1, WRITE = 2, READ = 4, EXECUTE = 0x20;
const COMMIT = 0x1000, RESERVE = 0x2000, MAPPED = 0x40000, RELEASE = 0x8000, DECOMMIT = 0x4000;
const SEC_RESERVE = 0x04000000, SEC_COMMIT = 0x08000000, SEC_IMAGE = 0x01000000, SEC_NOCACHE = 0x10000000, SEC_LARGE_PAGES = 0x80000000;
const PAGE = 0x1000, UNIT = 0x10000, MEGABYTE = 0x100000;
/** The last error before each call, which a success must leave alone. */
const FINE = 777;

/** Every byte tells which page it is in, and no page is as another. */
const pattern = (size: number): number[] => Array.from({ length: size }, (_, i) => (i % 251 + (i >> 12) * 7) & 0xff);
const SMALL = pattern(0x2345);
const SHIPPED = { "a.dat": SMALL, "empty.dat": [], "Data/b.dat": [1, 2, 3] };

describe("file mappings", () => {
    const { navigator } = globalThis;
    let games = 0, files: VirtualFileSystem;
    beforeEach(async () => {
        setFileApisAnsi(true);
        installFakeOpfs();
        files = await mountShipped("test:winapi-sections-" + ++games, SHIPPED);
    });
    afterAll(() => { (globalThis as unknown as { navigator: unknown }).navigator = navigator; });

    describe.each(guestRigs())("%s", (abi, create) => {
        let rig: GuestRig;
        beforeEach(() => { rig = create(files); });

        const name = (text: string) => rig.data([...text, "\0"].map(char => char.charCodeAt(0)));
        const wide = (text: string) => rig.data([...text, "\0"].flatMap(char => [char.charCodeAt(0), 0]));
        const bytes = (address: number, size: number): number[] => [...rig.memory.bytes(address, size)];
        const put = (address: number, ...values: number[]): void => values.forEach((value, i) => rig.memory.data().setUint8(address + i, value));

        /** The last error of a call that fails with 0. */
        const errorOf = (name: string, ...args: number[]): number => {
            rig.kernel.setLastError(FINE);
            const result = rig.call(name, ...args), error = rig.lastError();
            expect([name, error, result === 0]).toEqual([name, error, error !== FINE]);
            return error;
        };
        const open = (path: string, access = GENERIC_READ + GENERIC_WRITE, { share = SHARE_ALL, mode = OPEN_EXISTING, flags = 0 } = {}): number =>
            rig.call("CreateFileA", name(path), access, share, 0, mode, flags, 0);
        const refusal = (path: string, access: number, options = {}): number => {
            const handle = open(path, access, options);
            if (handle === NONE) return rig.lastError();
            rig.call("CloseHandle", handle);
            return 0;
        };
        const section = (file = MEMORY, protection = READWRITE, size = file === MEMORY ? 0x18000 : 0, text?: string): number =>
            rig.call("CreateFileMappingA", file, 0, protection, 0, size, text === undefined ? 0 : name(text));
        /** Memory without a file never has to wait. */
        const map = (handle: number, access = WRITE, offset = 0, size = 0): number => rig.pointer("MapViewOfFile", handle, access, 0, offset, size);
        const mapFile = async (handle: number, access = READ, offset = 0, size = 0): Promise<number> => {
            const { result, error } = await rig.finish("MapViewOfFile", handle, access, 0, offset, size);
            expect([result !== 0, error]).toEqual([true, 0]);
            return result;
        };
        const unmap = async (view: number) => expect(await rig.finish("UnmapViewOfFile", view)).toEqual({ result: 1, error: 0 });
        const flush = async (view: number, size = 0) => expect(await rig.finish("FlushViewOfFile", view, size)).toEqual({ result: 1, error: 0 });
        const close = (handle: number) => expect(rig.call("CloseHandle", handle)).toBe(1);
        const seek = (file: number, to: number) => rig.call("SetFilePointer", file, to, 0, 0);
        const readFile = async (file: number, at: number, size: number): Promise<number[]> => {
            const buffer = rig.data(size), count = rig.data(4);
            seek(file, at);
            expect((await rig.finish("ReadFile", file, buffer, size, count, 0)).result).toBe(1);
            return bytes(buffer, rig.memory.u32(count));
        };
        const writeFile = async (file: number, at: number, ...values: number[]): Promise<void> => {
            seek(file, at);
            expect((await rig.finish("WriteFile", file, rig.data(values), values.length, rig.data(4), 0)).result).toBe(1);
        };
        /** Too large to be loaded for a small view. */
        const large = (size = 3 * MEGABYTE): number => {
            files.writeSync(files.openSync("large.dat", GENERIC_WRITE, CREATE_ALWAYS)!, Uint8Array.from(pattern(size)));
            return open("large.dat");
        };

        test("CreateFileMapping refuses what makes no sense", () => {
            const event = rig.call("CreateEventA", 0, 0, 0, 0), directory = open("Data", GENERIC_READ, { flags: BACKUP });
            for (const [args, error] of [
                [[MEMORY, 0, READWRITE, 0, 0, 0], 87], [[0, 0, READWRITE, 0, 1, 0], 0], [[0x7ff0, 0, READWRITE, 0, 1, 0], 6],
                [[event, 0, READWRITE, 0, 1, 0], 6], [[directory, 0, READONLY, 0, 1, 0], 193],
                [[MEMORY, 0, 0, 0, 1, 0], 87], [[MEMORY, 0, NOACCESS, 0, 1, 0], 87], [[MEMORY, 0, 0x10, 0, 1, 0], 87], [[MEMORY, 0, 6, 0, 1, 0], 87],
                [[MEMORY, 0, READWRITE | SEC_RESERVE, 0, 1, 0], 0], [[MEMORY, 0, READWRITE | SEC_COMMIT, 0, 1, 0], 0],
                [[MEMORY, 0, READWRITE | SEC_COMMIT | SEC_RESERVE, 0, 1, 0], 87], [[MEMORY, 0, READWRITE | SEC_NOCACHE, 0, 1, 0], 87],
                [[MEMORY, 0, READWRITE | SEC_NOCACHE | SEC_COMMIT, 0, 1, 0], 0], [[MEMORY, 0, READWRITE | SEC_LARGE_PAGES | SEC_COMMIT, 0, 1, 0], 1314],
                [[MEMORY, 0, READONLY | SEC_IMAGE, 0, 1, 0], 193], [[MEMORY, 0, READWRITE, 0x7fffffff, 0, 0], 8],
            ] as const) {
                rig.kernel.setLastError(FINE);
                const handle = rig.call("CreateFileMappingA", ...args);
                expect([args, rig.lastError(), handle !== 0]).toEqual([args, error, error === 0]);
            }
        });

        test("a section shares the names of events, mutexes and semaphores", () => {
            rig.call("CreateEventA", 0, 0, 0, name("event"));
            for (const [text, error] of [
                ["one", 0], ["one", 183], ["Local\\one", 183], ["One", 0], ["event", 6], ["Local\\event", 6], ["Global\\one", 0], ["Global\\one", 183],
                ["a\\b", 3], ["local\\one", 3], ["\\one", 161], ["", 0], ["", 0],
            ] as const) {
                const handle = section(MEMORY, READWRITE, 0x1000, text);
                expect([text, rig.lastError(), handle !== 0]).toEqual([text, error, error === 0 || error === 183]);
            }
            expect([rig.call("CreateFileMappingW", MEMORY, 0, READWRITE, 0, 1, wide("one")) !== 0, rig.lastError()]).toEqual([true, 183]);
            expect([errorOf("CreateEventA", 0, 0, 0, name("one")), errorOf("CreateMutexW", 0, 0, wide("Local\\one"))]).toEqual([6, 6]);
            for (const [text, access, error] of [
                ["one", READ, FINE], ["Local\\one", READ, FINE], ["oNe", READ, 2], ["event", READ, 6], ["", READ, 6], ["one", 0, 5], ["none", 0, 2], ["a\\b", READ, 3],
            ] as const) expect([text, errorOf("OpenFileMappingA", access, 0, name(text))]).toEqual([text, error]);
            expect([errorOf("OpenFileMappingA", READ, 0, 0), errorOf("OpenFileMappingW", READ, 0, wide("one"))]).toEqual([87, FINE]);
        });

        test("a name leads to the section that has it, whatever the second call asks for", () => {
            const first = section(MEMORY, READWRITE, 0x3000, "shared"), second = section(MEMORY, READONLY, 0x100000, "shared");
            const a = map(first), b = map(second, READ);
            put(a + 0x2ffc, 1, 2, 3, 4);
            expect(bytes(b + 0x2ffc, 4)).toEqual([1, 2, 3, 4]);
            // The handle has the rights of its own call.
            expect([errorOf("MapViewOfFile", second, WRITE, 0, 0, 0), errorOf("MapViewOfFile", second, READ, 0, 0, 0x3001)]).toEqual([5, 5]);
        });

        test("all views of a section without a file show the same bytes, which stay as long as it does", () => {
            const handle = section(MEMORY, READWRITE, 0x18000, "kept"), whole = map(handle), part = map(handle, READ, UNIT, 0x100);
            expect([whole % UNIT, part % UNIT, bytes(whole, 0x18000).every(byte => byte === 0)]).toEqual([0, 0, true]);
            put(whole + UNIT, 5, 6, 7);
            expect(bytes(part, 4)).toEqual([5, 6, 7, 0]);
            expect([errorOf("UnmapViewOfFile", whole), errorOf("UnmapViewOfFile", part + 0x80)]).toEqual([FINE, FINE]);
            const again = map(handle, READ, UNIT);
            expect(bytes(again, 4)).toEqual([5, 6, 7, 0]);
            // Now only the view keeps it.
            close(handle);
            const other = rig.call("OpenFileMappingA", READ, 0, name("kept"));
            expect(bytes(map(other, READ, UNIT), 3)).toEqual([5, 6, 7]);
        });

        test("the address of a view stands for it, also inside of another one", () => {
            const handle = section(), part = map(handle, WRITE, UNIT), whole = map(handle);
            // Windows has them at two places. Here they may share one.
            expect(errorOf("UnmapViewOfFile", part)).toBe(FINE);
            put(whole + UNIT, 1);
            expect([errorOf("UnmapViewOfFile", whole), rig.memory.u8(map(handle, READ, UNIT))]).toEqual([FINE, 1]);
        });

        test("the last handle and the last view take the section with them", () => {
            const handle = section(MEMORY, READWRITE, 0x1000, "gone"), view = map(handle);
            put(view, 9);
            close(handle);
            expect(errorOf("UnmapViewOfFile", view)).toBe(FINE);
            expect([errorOf("OpenFileMappingA", READ, 0, name("gone")), errorOf("UnmapViewOfFile", view)]).toEqual([2, 487]);
            const next = section(MEMORY, READWRITE, 0x1000, "gone");
            expect([rig.lastError(), rig.memory.u8(map(next))]).toEqual([0, 0]);
            close(section(MEMORY, READWRITE, 1, "free"));
            close(rig.call("CreateEventA", 0, 0, 0, name("free")));
        });

        test("a view needs the consent of the section and of its handle", () => {
            const accesses = [COPY, WRITE, READ, READ | EXECUTE, WRITE | EXECUTE, 0, EXECUTE, GENERIC_READ];
            for (const [protection, errors] of [
                [READONLY, [FINE, 5, FINE, 5, 5, FINE, FINE, 87]], [READWRITE, [FINE, FINE, FINE, 5, 5, FINE, FINE, 87]],
                [WRITECOPY, [FINE, 5, FINE, 5, 5, FINE, FINE, 87]], [0x20, [FINE, 5, FINE, FINE, 5, FINE, FINE, 87]],
                [0x40, [FINE, FINE, FINE, FINE, FINE, FINE, FINE, 87]], [0x80, [FINE, 5, FINE, FINE, 5, FINE, FINE, 87]],
            ] as const) {
                const handle = section(MEMORY, protection, 0x1000);
                expect([protection, accesses.map(access => errorOf("MapViewOfFile", handle, access, 0, 0, 0))]).toEqual([protection, [...errors]]);
            }
            section(MEMORY, 0x40, 0x1000, "opened");
            for (const [access, errors] of [
                [READ, [FINE, 5, FINE, 5, 5]], [WRITE, [5, FINE, 5, 5, 5]], [COPY, [FINE, 5, FINE, 5, 5]], [READ | WRITE, [FINE, FINE, FINE, 5, 5]],
                [READ | EXECUTE, [FINE, 5, FINE, FINE, 5]], [EXECUTE, [5, 5, 5, 5, 5]], [0xf001f, [FINE, FINE, FINE, FINE, FINE]],
                [0xf0007, [FINE, FINE, FINE, 5, 5]], [GENERIC_READ, [FINE, 5, FINE, 5, 5]], [GENERIC_ALL, [FINE, FINE, FINE, FINE, FINE]],
            ] as const) {
                const handle = rig.call("OpenFileMappingA", access, 0, name("opened"));
                expect([access, accesses.slice(0, 5).map(access => errorOf("MapViewOfFile", handle, access, 0, 0, 0))]).toEqual([access, [...errors]]);
            }
        });

        test("DuplicateHandle can take the right to write away", () => {
            const handle = section(), twin = rig.data(8);
            expect(rig.call("DuplicateHandle", SAME_PROCESS, handle, SAME_PROCESS, twin, READ, 0, 0)).toBe(1);
            const reader = rig.memory.pointer(twin);
            expect([errorOf("MapViewOfFile", reader, WRITE, 0, 0, 0), errorOf("MapViewOfFile", reader, READ, 0, 0, 0)]).toEqual([5, FINE]);
            close(handle);
            expect(errorOf("MapViewOfFile", reader, READ, 0, 0, 0)).toBe(FINE);
        });

        test("a view begins at a multiple of 64 KiB and ends in the section", async () => {
            const handle = section(MEMORY, READWRITE, 0x10010), event = rig.call("CreateEventA", 0, 0, 0, 0);
            for (const [args, error] of [
                [[event, READ, 0, 0, 0], 6], [[0x7ff0, READ, 0, 1, 0], 6], [[handle, READ | EXECUTE, 0, 1, 0], 5], [[handle, READ, 0, 1, 0], 1132],
                [[handle, READ, 0, PAGE, 0], 1132], [[handle, READ, 0, UNIT, 0], FINE], [[handle, READ, 0, UNIT, PAGE], FINE],
                [[handle, READ, 0, UNIT, PAGE + 1], 5], [[handle, READ, 0, 2 * UNIT, 0], 5], [[handle, READ, 1, 0, 0], 5], [[handle, READ, 0, 0, 0x11001], 5],
                [[handle, READ, 0, 0, 0x80000000], abi === "i386" ? 87 : 5],
            ] as const) expect([args, errorOf("MapViewOfFile", ...args)]).toEqual([args, error]);
            // A file ends where it does, not with its last page.
            const file = section(open("a.dat"), READONLY);
            expect(errorOf("MapViewOfFile", file, READ, 0, 0, SMALL.length + 1)).toBe(5);
            await mapFile(file, READ, 0, SMALL.length);
        });

        test("MapViewOfFileEx puts a view where the program wants it", () => {
            const first = section(), probe = map(first);
            expect(errorOf("UnmapViewOfFile", probe)).toBe(FINE);
            close(first);
            const handle = section(), at = (address: number, size = 0) => errorOf("MapViewOfFileEx", handle, WRITE, 0, 0, size, address);
            expect([at(probe + PAGE), at(probe + 1)]).toEqual([1132, 1132]);
            expect(rig.pointer("MapViewOfFileEx", handle, WRITE, 0, 0, 0, probe)).toBe(probe);
            put(probe, 1, 2, 3);
            expect([at(probe), at(probe + UNIT), at(probe, 0x20000), at(abi === "i386" ? 0x7fff0000 : 0x7fffffff0000)]).toEqual([487, 487, 5, 87]);
            // Its bytes come along to another place.
            expect(errorOf("UnmapViewOfFile", probe)).toBe(FINE);
            const target = probe + 0x50000;
            expect(rig.pointer("MapViewOfFileEx", handle, READ, 0, UNIT, 0, target)).toBe(target);
            expect(bytes(map(handle, READ), 3)).toEqual([1, 2, 3]);
        });

        test("a copy keeps its changes for itself", () => {
            const handle = section(), view = map(handle);
            put(view, 1, 2);
            const copy = map(handle, COPY);
            put(copy, 9);
            expect([bytes(view, 2), bytes(copy, 2), bytes(map(handle, COPY), 2)]).toEqual([[1, 2], [9, 2], [1, 2]]);
            expect([errorOf("FlushViewOfFile", copy, 0), errorOf("UnmapViewOfFile", copy), rig.memory.u8(view)]).toEqual([FINE, FINE, 1]);
        });

        test("FlushViewOfFile knows where a view is", () => {
            const view = map(section(MEMORY, READWRITE, 0x2000));
            const places = [[view, 0], [view + 0x1800, 0x800], [view, 0x2000], [view, 0x2001], [view + 0x2000, 0], [0, 0]] as const;
            expect(places.map(([at, size]) => errorOf("FlushViewOfFile", at, size))).toEqual([FINE, FINE, FINE, 487, 487, 487]);
        });

        test("a file must have been opened for what its section allows", () => {
            const read = GENERIC_READ, write = GENERIC_WRITE, execute = GENERIC_EXECUTE;
            for (const [access, errors] of [
                [read, [0, 5, 0, 5, 5, 5]], [write, [5, 5, 5, 5, 5, 5]], [read + write, [0, 0, 0, 5, 5, 5]], [execute, [5, 5, 5, 5, 5, 5]],
                [read + execute, [0, 5, 0, 0, 5, 0]], [read + write + execute, [0, 0, 0, 0, 0, 0]], [GENERIC_ALL, [0, 0, 0, 0, 0, 0]],
                [1, [0, 5, 0, 5, 5, 5]], [3, [0, 0, 0, 5, 5, 5]],
            ] as const) {
                const file = open("a.dat", access), answers = [READONLY, READWRITE, WRITECOPY, 0x20, 0x40, 0x80].map(protection => {
                    const handle = section(file, protection), error = rig.lastError();
                    if (handle) close(handle);
                    return error;
                });
                close(file);
                expect([access, answers]).toEqual([access, [...errors]]);
            }
        });

        test("only a writable section makes its file longer", async () => {
            const file = open("a.dat"), reader = open("a.dat", GENERIC_READ), empty = open("empty.dat"), size = SMALL.length;
            expect([errorOf("CreateFileMappingA", reader, 0, READONLY, 0, size + 1, 0), errorOf("CreateFileMappingA", file, 0, WRITECOPY, 0, size + 1, 0)]).toEqual([8, 8]);
            expect([errorOf("CreateFileMappingA", empty, 0, READWRITE, 0, 0, 0), errorOf("CreateFileMappingA", empty, 0, READONLY, 0, 5, 0)]).toEqual([1006, 8]);
            seek(file, 3);
            const { result, error } = await rig.finish("CreateFileMappingA", file, 0, READWRITE, 0, 0x5000, 0);
            expect([result !== 0, error, rig.call("GetFileSize", file, 0), rig.call("SetFilePointer", file, 0, 0, 1)]).toEqual([true, 0, 0x5000, 3]);
            expect(bytes(await mapFile(result, READ), 0x5000)).toEqual([...SMALL, ...new Array(0x5000 - size).fill(0)]);
        });

        test("a view has the bytes of its file, and zeros in the rest of the last page", async () => {
            const file = open("a.dat"), handle = section(file);
            close(file);
            const view = await mapFile(handle, WRITE);
            expect(bytes(view, 0x3000)).toEqual([...SMALL, ...new Array(0x3000 - SMALL.length).fill(0)]);
            put(view + 0x1000, 0xee);
            put(view + SMALL.length, 0xee);
            await unmap(view);
            const after = [...SMALL];
            after[0x1000] = 0xee;
            expect(await contents(files, "a.dat")).toEqual(after);
        });

        test("ReadFile sees what a view has changed, and a view what WriteFile writes", async () => {
            const file = open("a.dat"), view = await mapFile(section(file), WRITE), other = await mapFile(section(file, READONLY), READ);
            put(view + 0x1ffe, 1, 2, 3, 4);
            expect([await readFile(file, 0x1ffd, 6), bytes(other + 0x1ffe, 4)]).toEqual([[SMALL[0x1ffd]!, 1, 2, 3, 4, SMALL[0x2002]!], [1, 2, 3, 4]]);
            await writeFile(file, 0x1fff, 7, 8);
            expect([bytes(view + 0x1ffe, 4), bytes(other + 0x1ffe, 4)]).toEqual([[1, 7, 8, 4], [1, 7, 8, 4]]);
            // Nothing is lost, whoever has written last.
            await unmap(view);
            expect((await contents(files, "a.dat"))!.slice(0x1ffd, 0x2003)).toEqual([SMALL[0x1ffd]!, 1, 7, 8, 4, SMALL[0x2002]!]);
        });

        test("a flush writes the pages that have changed, and no others", async () => {
            const file = open("a.dat");
            seek(file, 7);
            const view = await mapFile(section(file), WRITE), write = spyOn(files, "writeSync");
            try {
                await flush(view);
                put(view + 0x1004, 1);
                await flush(view, 0x1000);
                expect(write).toHaveBeenCalledTimes(0);
                await flush(view + 0x1fff, 1);
                await flush(view);
                expect(write.mock.calls.map(([, bytes]) => bytes.length)).toEqual([PAGE]);
            } finally {
                write.mockRestore();
            }
            expect([(await contents(files, "a.dat"))![0x1004], rig.call("SetFilePointer", file, 0, 0, 1)]).toEqual([1, 7]);
        });

        test("a flush can wait for the storage, and what is written meanwhile stays", async () => {
            const view = await mapFile(section(open("a.dat")), WRITE), later = spyOn(files, "writeSync").mockReturnValue(-1);
            try {
                put(view, 1);
                const flushing = rig.thread((function* () { return yield ["FlushViewOfFile", view, 0] as const; })());
                expect(await flushing.result()).toBe(1);
                put(view + 1, 2);
                await unmap(view);
            } finally {
                later.mockRestore();
            }
            expect((await contents(files, "a.dat"))!.slice(0, 3)).toEqual([1, 2, SMALL[2]!]);
        });

        test("a copy of a file and a view for reading leave it alone", async () => {
            const file = open("a.dat"), copy = await mapFile(section(file, WRITECOPY), COPY);
            put(copy, 1, 2, 3);
            expect([await readFile(file, 0, 3), bytes(await mapFile(section(file)), 3)]).toEqual([SMALL.slice(0, 3), SMALL.slice(0, 3)]);
            await flush(copy);
            await unmap(copy);
            expect(await contents(files, "a.dat")).toEqual(SMALL);
        });

        test("a small view of a large file loads its own part only", async () => {
            const handle = section(large()), reads = spyOn(files, "readInto");
            try {
                const first = await mapFile(handle, READ, 0x100000, 0x20000), inside = await mapFile(handle, READ, 0x110000, 0x8000);
                expect([bytes(first, 8), inside]).toEqual([pattern(0x100008).slice(-8), first + UNIT]);
                await mapFile(handle, READ, 0x200000, 0x1000);
                expect(reads.mock.calls.reduce((sum, [, , , size]) => sum + size!, 0)).toBe(0x21000);
            } finally {
                reads.mockRestore();
            }
        });

        test("views of a large file that share no memory see each other after a flush", async () => {
            const handle = section(large()), a = await mapFile(handle, READ, 0, 0x20000), b = await mapFile(handle, READ, UNIT, 0x20000);
            const writer = await mapFile(handle, WRITE, UNIT, 0x30000);
            put(writer + 5, 77);
            await flush(writer);
            expect([b === a + UNIT, rig.memory.u8(a + UNIT + 5), rig.memory.u8(b + 5)]).toEqual([false, 77, 77]);
        });

        test("a mapped file refuses to get shorter", async () => {
            const file = open("a.dat"), handle = section(file, READONLY);
            const cut = async (at: number) => {
                seek(file, at);
                return (await rig.finish("SetEndOfFile", file)).error;
            };
            const empties = () => [
                refusal("a.dat", GENERIC_WRITE, { mode: TRUNCATE_EXISTING }), refusal("a.dat", GENERIC_WRITE, { mode: CREATE_ALWAYS }),
                errorOf("CopyFileA", name("Data\\b.dat"), name("a.dat"), 0),
            ];
            expect([await cut(5), await cut(SMALL.length), await cut(SMALL.length + 5), ...empties()]).toEqual([1224, 0, 0, 1224, 1224, 1224]);
            // A view alone keeps it as well.
            const view = await mapFile(handle);
            close(handle);
            expect([await cut(5), ...empties()]).toEqual([1224, 1224, 1224, 1224]);
            await unmap(view);
            expect(await cut(5)).toBe(0);
        });

        test("a file with a writable section counts as open for writing", () => {
            const map = (protection: number) => {
                const file = open("a.dat"), handle = section(file, protection);
                close(file);
                return handle;
            };
            const reading = map(READONLY), refusals = () => [
                refusal("a.dat", GENERIC_READ, { share: SHARE_NO_WRITE }), refusal("a.dat", GENERIC_READ), refusal("a.dat", 0, { share: 0 }),
            ];
            expect(refusals()).toEqual([0, 0, 0]);
            const writing = map(READWRITE);
            expect(refusals()).toEqual([32, 0, 0]);
            close(writing);
            expect(refusals()).toEqual([0, 0, 0]);
            close(reading);
        });

        test("a view outlives the name of its file", async () => {
            const file = open("a.dat"), handle = section(file), view = await mapFile(handle, WRITE);
            close(file);
            expect((await rig.finish("DeleteFileA", name("a.dat"))).result).toBe(1);
            put(view, 1);
            const second = await mapFile(handle, READ);
            expect(bytes(second, 3)).toEqual([1, SMALL[1]!, SMALL[2]!]);
            // Another file with the name has nothing to do with it.
            files.writeSync(files.openSync("a.dat", GENERIC_WRITE, CREATE_ALWAYS)!, Uint8Array.of(5, 6));
            await unmap(view);
            await unmap(second);
            expect(await contents(files, "a.dat")).toEqual([5, 6]);
        });

        test("a view follows a file that moves", async () => {
            const file = open("a.dat"), handle = section(file), view = await mapFile(handle, WRITE);
            close(file);
            put(view, 1);
            expect((await rig.finish("MoveFileA", name("a.dat"), name("b.dat"))).result).toBe(1);
            put(view + 1, 2);
            await unmap(view);
            expect([(await contents(files, "b.dat"))!.slice(0, 3), await contents(files, "a.dat")]).toEqual([[1, 2, SMALL[2]!], undefined]);
            expect(bytes(await mapFile(handle), 2)).toEqual([1, 2]);
        });

        test("the end of the program writes what its views have changed", async () => {
            const view = await mapFile(section(open("a.dat")), WRITE);
            put(view, 1, 2);
            if (abi === "i386") await Kernel32.prototype.cleanupProcessFiles.call(undefined as never);
            else rig.dispose();
            expect((await contents(files, "a.dat"))!.slice(0, 3)).toEqual([1, 2, SMALL[2]!]);
        });

        describe("in memory", () => {
            const query = (address: number) => queryMemory(rig, address);
            const protect = (address: number, size: number, protection: number): [error: number, old: number] => {
                const old = rig.data(4), error = errorOf("VirtualProtect", address, size, protection, old);
                return [error, rig.memory.u32(old)];
            };

            test("VirtualQuery knows a view, its beginning and its protection", () => {
                const handle = section(), view = map(handle);
                expect(query(view + 0x1234)).toEqual([view + 0x1000, view, READWRITE, 0x17000, COMMIT, READWRITE, MAPPED]);
                for (const [access, protection] of [[READ, READONLY], [COPY, WRITECOPY], [0, NOACCESS]] as const) {
                    const other = map(handle, access, UNIT, 0x1800);
                    expect([access, query(other)]).toEqual([access, [other, other, protection, 0x2000, COMMIT, protection, MAPPED]]);
                    expect(errorOf("UnmapViewOfFile", other)).toBe(FINE);
                }
            });

            test("the program commits the pages of SEC_RESERVE itself", () => {
                const handle = section(MEMORY, READWRITE | SEC_RESERVE, 0x20000), view = map(handle), other = map(handle, READ, UNIT);
                expect(query(view)).toEqual([view, view, READWRITE, 0x20000, RESERVE, 0, MAPPED]);
                expect(rig.call("VirtualAlloc", view + UNIT, 0x1000, COMMIT, READWRITE)).toBe(view + UNIT);
                put(view + UNIT, 3);
                expect([rig.memory.u8(other), query(other), query(view)[3]]).toEqual([3, [other, other, READONLY, 0x1000, COMMIT, READONLY, MAPPED], UNIT]);
            });

            test("VirtualProtect keeps to what the view was made for", () => {
                const handle = section(), view = map(handle);
                expect([protect(view + 0x1000, 0x1000, READONLY), protect(view + 0x1000, 0x1000, WRITECOPY), protect(view, 0x1000, 0x40)])
                    .toEqual([[FINE, READWRITE], [FINE, READONLY], [87, NOACCESS]]);
                expect(query(view + 0x1000).slice(1, 6)).toEqual([view, READWRITE, 0x1000, COMMIT, WRITECOPY]);
                expect(protect(view + 0x17000, 0x2000, READONLY)[0]).toBe(487);
                expect(errorOf("UnmapViewOfFile", view)).toBe(FINE);
                const reader = map(handle, READ);
                expect([query(reader).slice(2, 6), protect(reader, 1, READWRITE), protect(reader, 1, NOACCESS)])
                    .toEqual([[READONLY, 0x18000, COMMIT, READONLY], [87, NOACCESS], [FINE, READONLY]]);
            });

            test("only UnmapViewOfFile gives a view back", () => {
                const view = map(section());
                put(view, 1);
                expect([errorOf("VirtualFree", view, 0, RELEASE), errorOf("VirtualFree", view, PAGE, DECOMMIT)]).toEqual([87, 87]);
                expect(errorOf("VirtualAlloc", view, PAGE, RESERVE | COMMIT, READWRITE)).toBe(487);
                expect([rig.call("VirtualAlloc", view, PAGE, COMMIT, READWRITE), rig.memory.u8(view)]).toEqual([view, 1]);
            });

            test("translated code goes when a file comes in its place", async () => {
                const dirty: [number, number][] = [], manager = preemptionManager as unknown as { wasmExports: unknown }, saved = manager.wasmExports;
                const file = open("a.dat", GENERIC_READ + GENERIC_WRITE + GENERIC_EXECUTE), handle = section(file, 0x40);
                const read = files.readInto.bind(files), covers = (at: number) => dirty.some(([from, to]) => from <= at && at < to);
                const reads = spyOn(files, "readInto").mockImplementation(async (...args) => {
                    const count = await read(...args);
                    dirty.length = 0;
                    return count;
                });
                manager.wasmExports = { jit_dirty_cache: (from: number, to: number) => { dirty.push([from, to]); } };
                const written = spyOn(Win64Machine.prototype, "codeWritten").mockImplementation((address, size) => { dirty.push([address, address + size]); });
                try {
                    const view = await mapFile(handle, WRITE | EXECUTE);
                    expect([covers(view), covers(view + 0x2fff)]).toEqual([true, true]);
                    dirty.length = 0;
                    await writeFile(file, 0x1000, 0xc3);
                    expect([covers(view + 0x1000), rig.memory.u8(view + 0x1000)]).toEqual([true, 0xc3]);
                    const code = rig.pointer("VirtualAlloc", 0, PAGE, COMMIT, 0x40);
                    seek(file, 0);
                    expect(await rig.finish("ReadFile", file, code, 4, rig.data(4), 0)).toEqual({ result: 1, error: 0 });
                    expect([covers(code), bytes(code, 4)]).toEqual([true, SMALL.slice(0, 4)]);
                } finally {
                    reads.mockRestore();
                    written.mockRestore();
                    manager.wasmExports = saved;
                }
            });
        });
    });
});
