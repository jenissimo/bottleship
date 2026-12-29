/**
 * Open files for both ABIs: CreateFile and OpenFile, who may share a file, its position, its end and what a
 * handle tells of it. The errors are those of Windows 11.
 * https://learn.microsoft.com/en-us/windows/win32/fileio/creating-and-opening-files
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { setFileApisAnsi } from "../../src/worker/modules/kernel32/file-io-strings";
import type { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import { fileGuest32 } from "../../src/worker/winapi/kernel32/file-guest32";
import { deleteCondemned } from "../../src/worker/winapi/kernel32/file-object";
import { installFakeOpfs } from "./fixtures/fake-opfs";
import { guestRigs, type GuestRig } from "./helpers/both-abis";
import { contents, mountShipped } from "./helpers/shipped-files";

const READ = 0x80000000, WRITE = 0x40000000, ALL = 0x10000000, ATTRIBUTES = 0x80, DELETE = 0x10000;
const SHARE_READ = 1, SHARE_WRITE = 2, SHARE_ALL = 7;
const CREATE_NEW = 1, CREATE_ALWAYS = 2, OPEN_EXISTING = 3, OPEN_ALWAYS = 4, TRUNCATE_EXISTING = 5;
const BACKUP = 0x02000000, DELETE_ON_CLOSE = 0x04000000;
const NONE = 0xffffffff;

const SHIPPED = { "a.txt": [1, 2, 3, 4, 5], "Data/b.txt": [6], "Data/Deep/c.txt": [7] };

describe("open files", () => {
    const { navigator } = globalThis;
    let games = 0, files: VirtualFileSystem;
    beforeEach(async () => {
        setFileApisAnsi(true);
        installFakeOpfs();
        files = await mountShipped("test:winapi-open-files-" + ++games, SHIPPED);
    });
    afterAll(() => { (globalThis as unknown as { navigator: unknown }).navigator = navigator; });

    describe.each(guestRigs())("%s", (abi, create) => {
        let rig: GuestRig;
        beforeEach(() => { rig = create(files); });

        const name = (text: string) => rig.data([...text, "\0"].map(char => char.charCodeAt(0)));
        const nameAt = (address: number) => {
            let text = "";
            for (let at = address; rig.memory.u8(at); ++at) text += String.fromCharCode(rig.memory.u8(at));
            return text;
        };
        const open = (path: string, { access = READ, share = SHARE_ALL, mode = OPEN_EXISTING, flags = 0 } = {}): number =>
            rig.call("CreateFileA", name(path), access, share, 0, mode, flags, 0);
        /** The last error of a call, which starts at 777 and must have failed if it has changed. */
        const errorOf = (run: () => number, failed: number): number => {
            rig.kernel.setLastError(777);
            const result = run(), error = rig.lastError();
            expect(error === 777 || result === failed).toBe(true);
            return error;
        };
        const refusal = (path: string, options = {}): number => {
            rig.kernel.setLastError(777);
            const handle = open(path, options), error = rig.lastError();
            if (handle === NONE) return error;
            expect(rig.call("CloseHandle", handle)).toBe(1);
            return 0;
        };
        const close = (handle: number) => rig.finish("CloseHandle", handle);
        /** LARGE_INTEGER by value. */
        const large = (value: number) => rig.memory.pointerSize === 8 ? [value] : [value >>> 0, Math.floor(value / 0x100000000)];

        test.each([
            ["No.txt", [0, 0, 2, 0, 2]], ["No\\", [267, 267, 2, 267, 2]], ["No\\x.txt", [3, 3, 3, 3, 3]], ["*.txt", [123, 123, 123, 123, 123]],
            ["a.txt", [80, 0, 0, 0, 0]], ["a.txt\\", [267, 267, 267, 267, 267]], ["a.txt\\x", [3, 3, 3, 3, 3]],
            ["Data", [5, 5, 5, 5, 5]], ["Data\\", [3, 3, 3, 3, 3]], ["C:\\", [3, 3, 3, 3, 3]], ["C:", [5, 5, 5, 5, 5]], ["", [3, 3, 3, 3, 3]],
        ])("CreateFile answers for %p in every mode", async (path, errors) => {
            for (const [i, error] of errors.entries()) {
                await files.deleteFile("No.txt");
                expect([i + 1, refusal(path, { access: WRITE, mode: i + 1 })]).toEqual([i + 1, error]);
            }
        });

        test("CreateFile opens a directory only with FILE_FLAG_BACKUP_SEMANTICS", () => {
            expect([1, 2, 3, 4, 5].map(mode => refusal("Data\\", { access: WRITE, mode, flags: BACKUP }))).toEqual([80, 80, 0, 0, 87]);
            const handle = open("Data", { flags: BACKUP }), info = rig.data(52);
            expect(rig.lastError()).toBe(0);
            expect(rig.call("GetFileType", handle)).toBe(1);
            expect(rig.call("GetFileInformationByHandle", handle, info)).toBe(1);
            expect(rig.memory.u32(info)).toBe(0x10);
            expect(rig.call("GetFileSize", handle, 0)).toBe(0);
            expect(errorOf(() => rig.call("SetFilePointer", handle, 0, 0, 0), NONE)).toBe(6);
            expect(rig.call("CloseHandle", handle)).toBe(1);
            expect(errorOf(() => rig.call("GetFileSize", handle, 0), NONE)).toBe(6);
        });

        test("CreateFile refuses what makes no sense before it looks at the name", () => {
            for (const wrong of [{ mode: 0 }, { mode: 6 }, { share: 8 }, { mode: TRUNCATE_EXISTING }, { mode: TRUNCATE_EXISTING, access: ALL }]) {
                expect(refusal("", wrong)).toBe(87);
            }
            expect(errorOf(() => rig.call("CreateFileA", 0, READ, 0, 0, OPEN_EXISTING, 0, 0), NONE)).toBe(3);
        });

        test("after a success the last error tells whether the file existed", () => {
            for (const [path, mode, error, size] of [
                ["New.txt", CREATE_NEW, 0, 0], ["a.txt", OPEN_ALWAYS, 183, 5], ["a.txt", OPEN_EXISTING, 0, 5], ["a.txt", TRUNCATE_EXISTING, 0, 0],
                ["Data\\b.txt", CREATE_ALWAYS, 183, 0], ["Other.txt", CREATE_ALWAYS, 0, 0], ["Third.txt", OPEN_ALWAYS, 0, 0],
            ] as const) {
                rig.kernel.setLastError(777);
                const handle = open(path, { access: READ + WRITE, mode });
                expect([path, rig.lastError(), rig.call("GetFileSize", handle, 0)]).toEqual([path, error, size]);
                rig.call("CloseHandle", handle);
            }
        });

        test("two openings of a file must admit each other", () => {
            for (const [first, second, error] of [
                [{ access: READ, share: 0 }, { access: READ }, 32], [{ access: READ, share: SHARE_READ }, { access: WRITE }, 32],
                [{ access: READ, share: SHARE_READ }, { access: READ, share: SHARE_READ }, 0], [{ access: WRITE }, { access: READ, share: SHARE_READ }, 32],
                [{ access: READ + WRITE, share: SHARE_READ }, { access: READ, share: SHARE_READ + SHARE_WRITE }, 0],
                [{ access: READ, share: 0 }, { access: ATTRIBUTES, share: 0 }, 0], [{ access: ATTRIBUTES, share: 0 }, { access: WRITE, share: 0 }, 0],
                [{ share: SHARE_READ + SHARE_WRITE }, { access: DELETE }, 32], [{}, { access: DELETE }, 0], [{ access: 0x20, share: SHARE_WRITE }, { access: READ }, 32],
                // Whoever empties the file needs the consent of the reader, whatever he does with it later.
                [{ share: SHARE_READ }, { access: ATTRIBUTES, mode: CREATE_ALWAYS }, 32], [{}, { access: READ, share: SHARE_READ, mode: CREATE_ALWAYS }, 0],
                [{ share: 0 }, { access: WRITE, mode: CREATE_NEW }, 80], [{ share: 0 }, { access: WRITE, mode: TRUNCATE_EXISTING }, 32],
            ] as const) {
                const handle = open("a.txt", first);
                expect(handle).not.toBe(NONE);
                expect([first, second, refusal("A.TXT", second)]).toEqual([first, second, error]);
                rig.call("CloseHandle", handle);
            }
            expect(refusal("a.txt", { access: WRITE, share: 0 })).toBe(0);
        });

        test("a refused opening leaves the contents alone", async () => {
            const handle = open("a.txt", { share: SHARE_READ });
            expect(refusal("a.txt", { access: WRITE, mode: CREATE_ALWAYS })).toBe(32);
            expect(await contents(files, "a.txt")).toEqual(SHIPPED["a.txt"]);
            rig.call("CloseHandle", handle);
        });

        test("DeleteFile takes an open file away with its last handle", async () => {
            const strict = open("a.txt", { share: SHARE_READ + SHARE_WRITE });
            expect(await rig.finish("DeleteFileA", name("a.txt"))).toEqual({ result: 0, error: 32 });
            rig.call("CloseHandle", strict);
            const [first, second] = [open("a.txt"), open("a.txt")];
            expect((await rig.finish("DeleteFileA", name("a.txt"))).result).toBe(1);
            expect([OPEN_EXISTING, CREATE_NEW, CREATE_ALWAYS].map(mode => refusal("a.txt", { access: WRITE, mode }))).toEqual([5, 5, 5]);
            expect(errorOf(() => rig.call("GetFileAttributesA", name("a.txt")), NONE)).toBe(5);
            expect(rig.call("GetFileSize", first, 0)).toBe(5);
            expect((await close(first)).result).toBe(1);
            expect(refusal("a.txt")).toBe(5);
            expect((await close(second)).result).toBe(1);
            expect(refusal("a.txt")).toBe(2);
            expect(refusal("a.txt", { access: WRITE, mode: CREATE_NEW })).toBe(0);
        });

        test("a handle for attributes alone hinders neither DeleteFile nor MoveFile", async () => {
            const handle = open("a.txt", { access: ATTRIBUTES, share: 0 });
            expect((await rig.finish("MoveFileA", name("a.txt"), name("b.txt"))).result).toBe(1);
            rig.call("CloseHandle", handle);
            const reader = open("b.txt", { share: SHARE_READ });
            expect(await rig.finish("MoveFileA", name("b.txt"), name("c.txt"))).toEqual({ result: 0, error: 32 });
            rig.call("CloseHandle", reader);
        });

        test("FILE_FLAG_DELETE_ON_CLOSE removes the file with the last handle", async () => {
            const temporary = { access: READ + WRITE, mode: CREATE_ALWAYS, flags: DELETE_ON_CLOSE };
            const [first, second] = [open("t.tmp", temporary), open("t.tmp")];
            expect(refusal("t.tmp", { share: SHARE_READ + SHARE_WRITE })).toBe(32);
            expect((await close(first)).result).toBe(1);
            expect(refusal("t.tmp")).toBe(5);
            expect((await close(second)).result).toBe(1);
            expect(files.statEntry("C:\\t.tmp")).toBeNull();
            const { deleteFile } = files;
            let finish!: () => void, begin!: () => void;
            const held = new Promise<void>(resolve => { finish = resolve; }), begun = new Promise<void>(resolve => { begin = resolve; });
            files.deleteFile = async path => { begin(); await held; return deleteFile.call(files, path); };
            const closing = close(open("t.tmp", temporary));
            await begun;
            expect(refusal("t.tmp")).toBe(32);
            finish();
            expect((await closing).result).toBe(1);
            // Nobody has to wait before the name is free again.
            expect(refusal("t.tmp", { access: WRITE, mode: CREATE_NEW })).toBe(0);
            const reader = open("a.txt", { share: SHARE_READ });
            expect(refusal("a.txt", { flags: DELETE_ON_CLOSE })).toBe(32);
            rig.call("CloseHandle", reader);
        });

        test("SetFilePointer moves the position, and says so when it cannot", () => {
            const handle = open("a.txt"), high = rig.data(4), { memory } = rig;
            const seek = (low: number, origin: number, upper?: number): [number, number] => {
                if (upper !== undefined) memory.setU32(high, upper);
                rig.kernel.setLastError(777);
                return [rig.call("SetFilePointer", handle, low, upper === undefined ? 0 : high, origin), rig.lastError()];
            };
            expect(seek(3, 0)).toEqual([3, 777]);
            expect(seek(-2, 1)).toEqual([1, 777]);
            expect(seek(-2, 1)).toEqual([NONE, 131]);
            expect(seek(0, 1)).toEqual([1, 777]);
            expect(seek(-1, 2)).toEqual([4, 777]);
            expect(seek(0, 3)).toEqual([NONE, 87]);
            expect(seek(0x7fffffff, 0)).toEqual([0x7fffffff, 777]);
            expect(seek(0x7fffffff, 1)).toEqual([0xfffffffe, 777]);
            expect(seek(1, 1)).toEqual([NONE, 0]);
            expect(seek(1, 1)).toEqual([NONE, 87]);
            expect(seek(0, 1, 0)).toEqual([NONE, 0]);
            expect(seek(1, 1, 0)).toEqual([0, 777]);
            expect(memory.u32(high)).toBe(1);
            expect(seek(-5, 0, 0xffffffff)).toEqual([NONE, 131]);
            expect(memory.u32(high)).toBe(0xffffffff);
            expect(errorOf(() => rig.call("SetFilePointer", 0x7770, 0, 0, 0), NONE)).toBe(6);
            expect(errorOf(() => rig.call("SetFilePointer", 0x7770, 0, 0, 3), NONE)).toBe(87);
        });

        test("SetFilePointerEx takes 64 bits, and _llseek is SetFilePointer without the upper half", () => {
            const handle = open("a.txt"), out = rig.data(8), { memory } = rig;
            const seek = (distance: number, origin: number) => errorOf(() => rig.call("SetFilePointerEx", handle, ...large(distance), out, origin), 0);
            expect(seek(0x1_00000007, 0)).toBe(777);
            expect([memory.u32(out), memory.u32(out + 4)]).toEqual([7, 1]);
            expect(seek(-8, 1)).toBe(777);
            expect([memory.u32(out), memory.u32(out + 4)]).toEqual([0xffffffff, 0]);
            expect([seek(-1, 0), seek(0, 3), seek(-6, 2)]).toEqual([131, 87, 131]);
            expect(rig.call("SetFilePointerEx", handle, ...large(-3), 0, 2)).toBe(1);
            expect(rig.call("_llseek", handle, 0, 1)).toBe(2);
            expect(rig.call("_llseek", handle, -1, 1)).toBe(1);
            expect(errorOf(() => rig.call("_llseek", handle, -2, 1), NONE)).toBe(131);
        });

        test("SetEndOfFile cuts and extends at the position, for those who may write", async () => {
            const reader = open("a.txt"), writer = open("a.txt", { access: WRITE });
            for (const name of ["SetEndOfFile", "FlushFileBuffers"]) {
                expect(await rig.finish(name, reader)).toEqual({ result: 0, error: 5 });
                expect(await rig.finish(name, 0x7770)).toEqual({ result: 0, error: 6 });
            }
            rig.call("SetFilePointer", writer, 2, 0, 0);
            expect((await rig.finish("SetEndOfFile", writer)).result).toBe(1);
            expect(rig.call("GetFileSize", reader, 0)).toBe(2);
            rig.call("SetFilePointer", writer, 4, 0, 0);
            expect((await rig.finish("SetEndOfFile", writer)).result).toBe(1);
            expect((await rig.finish("FlushFileBuffers", writer)).result).toBe(1);
            expect(await contents(files, "a.txt")).toEqual([1, 2, 0, 0]);
        });

        test("a handle tells size, times and identity of its file", () => {
            const { memory } = rig, [first, second, other, folder] = [open("a.txt"), open("A.TXT"), open("Data\\b.txt"), open("Data", { flags: BACKUP })];
            const sizes = rig.data(8);
            expect(rig.call("GetFileSize", first, sizes)).toBe(5);
            expect(rig.call("GetFileSizeEx", first, sizes)).toBe(1);
            expect([memory.u32(sizes), memory.u32(sizes + 4)]).toEqual([5, 0]);
            expect(errorOf(() => rig.call("GetFileSizeEx", 0x7770, sizes), 0)).toBe(6);
            const about = (handle: number) => {
                const info = rig.data(52);
                expect(rig.call("GetFileInformationByHandle", handle, info)).toBe(1);
                return Array.from({ length: 13 }, (_, i) => memory.u32(info + i * 4));
            };
            const [a, b, c, d] = [first, second, other, folder].map(about) as [number[], number[], number[], number[]];
            expect(b).toEqual(a);
            expect([a[0], a[8], a[9], a[10]]).toEqual([0x20, 0, 5, 1]);
            expect([c[7], c[11] === a[11] && c[12] === a[12]]).toEqual([a[7], false]);
            expect([d[0], d[9]]).toEqual([0x10, 0]);
            const times = rig.data(24);
            expect(rig.call("GetFileTime", first, times, times + 8, times + 16)).toBe(1);
            expect(Array.from({ length: 6 }, (_, i) => memory.u32(times + i * 4))).toEqual(a.slice(1, 7));
            expect(errorOf(() => rig.call("GetFileTime", 0x7770, 0, 0, 0), 0)).toBe(6);
        });

        test("GetFileInformationByHandleEx knows two classes", () => {
            const { memory } = rig, handle = open("a.txt"), out = rig.data(40);
            const ask = (kind: number, address: number, size: number) => errorOf(() => rig.call("GetFileInformationByHandleEx", handle, kind, address, size), 0);
            expect([ask(0, out, 40), memory.u32(out + 32)]).toEqual([777, 0x20]);
            expect([ask(1, out, 24), memory.u32(out + 8), memory.u32(out + 16), memory.u8(out + 21)]).toEqual([777, 5, 1, 0]);
            expect([ask(0, out, 39), ask(1, out, 23), ask(3, out, 40), ask(0, 0, 40)]).toEqual([24, 24, 87, 998]);
        });

        test("SetFileTime needs a handle that may write", () => {
            const { memory } = rig, time = rig.data([0, 0, 0, 0, 0, 0, 0xc0, 1]), out = rig.data(8);
            const [reader, writer, attributes] = [open("a.txt"), open("a.txt", { access: WRITE }), open("a.txt", { access: 0x100 })];
            expect(errorOf(() => rig.call("SetFileTime", reader, 0, 0, time), 0)).toBe(5);
            for (const handle of [writer, attributes]) expect(rig.call("SetFileTime", handle, 0, 0, time)).toBe(1);
            expect(rig.call("GetFileTime", reader, 0, 0, out)).toBe(1);
            expect(memory.u32(out + 4)).toBe(0x01c00000);
        });

        describe("OpenFile", () => {
            const [OF_PARSE, OF_DELETE, OF_VERIFY, OF_CREATE, OF_EXIST, OF_REOPEN] = [0x100, 0x200, 0x400, 0x1000, 0x4000, 0x8000];
            const SHARE_NONE = 0x10;
            const run = async (path: string, style: number, info = rig.data(136)) => {
                const { result, error } = await rig.finish("OpenFile", name(path), info, style);
                return { result, error, info, code: rig.memory.u16(info + 2), full: nameAt(info + 8) };
            };

            test("opens, creates, tests and deletes", async () => {
                const { result: handle, info, full, code } = await run("a.txt", 0);
                expect([full, code, rig.memory.u8(info), rig.memory.u8(info + 1)]).toEqual(["C:\\a.txt", 0, 136, 1]);
                expect(rig.call("GetFileSize", handle, 0)).toBe(5);
                expect(rig.memory.u32(info + 4)).not.toBe(0);
                rig.call("CloseHandle", handle);
                expect((await run("a.txt", OF_EXIST + SHARE_NONE)).result).toBe(1);
                expect(refusal("a.txt", { access: WRITE, share: 0 })).toBe(0);
                const made = await run("Data\\New.txt", OF_CREATE + 2);
                expect(rig.call("GetFileSize", made.result, 0)).toBe(0);
                rig.call("CloseHandle", made.result);
                expect((await run("Data\\New.txt", OF_DELETE)).result).toBe(1);
                expect(await run("Data\\New.txt", OF_EXIST)).toMatchObject({ result: NONE, error: 2, code: 2, full: "C:\\Data\\New.txt" });
            });

            test("says why not", async () => {
                for (const [path, style, error, full] of [
                    ["No.txt", 0, 2, "C:\\No.txt"], ["No\\x", OF_CREATE, 3, "C:\\No\\x"], ["Data", 0, 5, "C:\\Data"], ["Data", OF_EXIST, 5, "C:\\Data"],
                    ["a.txt\\", 0, 267, "C:\\a.txt\\"], ["No\\", 0, 2, "C:\\No\\"], ["a*", 0, 123, "C:\\a*"], ["Data", OF_DELETE, 5, "C:\\Data"],
                    ["No\\x", OF_DELETE, 3, "C:\\No\\x"], ["", 0, 13, ""], ["x".repeat(130), OF_PARSE, 13, ""],
                ] as const) expect(await run(path, style)).toMatchObject({ result: NONE, error, code: error, full });
                expect(await run("Data\\none", OF_PARSE)).toMatchObject({ result: 0, error: 0, code: 0, full: "C:\\Data\\none" });
            });

            test("opens again what the structure names, unless the file has changed since", async () => {
                const first = await run("a.txt", 2);
                const again = await run("ignored", OF_REOPEN + OF_VERIFY, first.info);
                expect(rig.call("GetFileSize", again.result, 0)).toBe(5);
                rig.call("SetFileTime", first.result, 0, 0, rig.data([0, 0, 0, 0, 0, 0, 0xc0, 1]));
                expect(await run("ignored", OF_REOPEN + OF_VERIFY, first.info)).toMatchObject({ result: NONE, error: 0, code: 0 });
            });

            test("_lopen and _lcreat share the file with everybody", () => {
                const first = rig.call("_lopen", name("a.txt"), 0), second = rig.call("_lopen", name("a.txt"), 2);
                expect([first, second].includes(NONE)).toBe(false);
                expect(errorOf(() => rig.call("_lopen", name("a.txt"), SHARE_NONE), NONE)).toBe(32);
                expect(errorOf(() => rig.call("_lopen", name("No.txt"), 0), NONE)).toBe(2);
                rig.kernel.setLastError(777);
                const made = rig.call("_lcreat", name("a.txt"), 0);
                expect([rig.lastError(), rig.call("GetFileSize", made, 0)]).toEqual([183, 0]);
            });
        });

        if (abi !== "i386") return;

        test("the handles of DuplicateHandle share one position, and the file is closed with the last", async () => {
            const target = rig.data(4), handle = open("t.tmp", { access: READ + WRITE, mode: CREATE_ALWAYS, share: 0, flags: DELETE_ON_CLOSE });
            const duplicate = (from: number, options: number): number => {
                expect(rig.call("DuplicateHandle", -1, from, -1, target, 0, 0, options)).toBe(1);
                return rig.memory.u32(target);
            };
            const other = duplicate(handle, 2);
            expect(other).not.toBe(handle);
            rig.call("SetFilePointer", other, 9, 0, 0);
            expect(rig.call("SetFilePointer", handle, 0, 0, 1)).toBe(9);
            expect(rig.call("CloseHandle", handle)).toBe(1);
            expect(errorOf(() => rig.call("GetFileSize", handle, 0), NONE)).toBe(6);
            expect([rig.call("GetFileSize", other, 0), refusal("t.tmp")]).toEqual([0, 32]);
            // The only handle is moved, not doubled.
            expect(duplicate(other, 3)).toBe(other);
            expect((await rig.finish("_lclose", other)).result).toBe(0);
            expect(files.statEntry("C:\\t.tmp")).toBeNull();
        });

        test("a program that ends with open temporary files leaves none", async () => {
            open("t.tmp", { access: WRITE, mode: CREATE_ALWAYS, flags: DELETE_ON_CLOSE });
            open("u.tmp", { access: WRITE, mode: CREATE_ALWAYS });
            open("a.txt");
            await rig.finish("DeleteFileA", name("a.txt"));
            await deleteCondemned(fileGuest32);
            expect(["t.tmp", "u.tmp", "a.txt"].map(name => files.fileExists(name))).toEqual([false, true, false]);
        });

        test("CreateFile opens NUL and the console in any mode", () => {
            for (const device of ["NUL", "CONOUT$", "Data\\nul"]) {
                rig.kernel.setLastError(777);
                const handle = open(device, { access: WRITE, mode: OPEN_ALWAYS });
                expect([device, handle === NONE, rig.lastError(), rig.call("CloseHandle", handle)]).toEqual([device, false, 0, 1]);
            }
        });
    });
});
