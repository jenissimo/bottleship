/**
 * The table of handles for both ABIs: what CloseHandle and DuplicateHandle do with every kind of handle, and
 * what belongs to a handle and not to its object. The answers are those of Windows 11.
 * https://learn.microsoft.com/en-us/windows/win32/sysinfo/handles-and-objects
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { exports as processApi } from "../../src/worker/modules/kernel32/process/process";
import type { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import { installFakeOpfs } from "./fixtures/fake-opfs";
import { guestRigs, type GuestRig } from "./helpers/both-abis";
import { mountShipped } from "./helpers/shipped-files";

const PROCESS = -1, THREAD = -2, NONE = 0xffffffff, INFINITE = 0xffffffff;
/** Nothing has this number. */
const UNKNOWN = 0x7ff0;
const INHERIT = 1, PROTECT = 2;
const CLOSE_SOURCE = 1, SAME_ACCESS = 2;
const READ = 0x80000000, WRITE = 0x40000000, CREATE_ALWAYS = 2, OPEN_EXISTING = 3, BACKUP = 0x02000000, DELETE_ON_CLOSE = 0x04000000;

describe("handles", () => {
    const { navigator } = globalThis;
    let games = 0, files: VirtualFileSystem;
    beforeEach(async () => {
        installFakeOpfs();
        files = await mountShipped("test:winapi-handles-" + ++games, { "a.txt": [1, 2, 3] });
    });
    afterAll(() => { (globalThis as unknown as { navigator: unknown }).navigator = navigator; });

    describe.each(guestRigs())("%s", (abi, create) => {
        let rig: GuestRig, target: number;
        beforeEach(() => {
            rig = create(files);
            target = rig.data(8);
        });

        /** What a call returns, and the last error if it has set one. */
        const answer = (name: string, ...args: number[]): [result: number, error: number | undefined] => {
            rig.kernel.setLastError(777);
            const result = rig.call(name, ...args), error = rig.lastError();
            return [result, error === 777 ? undefined : error];
        };
        const event = (signalled = 0) => rig.call("CreateEventA", 0, 0, signalled, 0);
        const isOpen = (handle: number) => rig.call("WaitForSingleObject", handle, 0) !== NONE;
        const flagsOf = (handle: number) => {
            rig.memory.setU32(target, 0xdead);
            expect(rig.call("GetHandleInformation", handle, target)).toBe(1);
            return rig.memory.u32(target);
        };
        const open = (path: string, access: number, mode: number, flags = 0) =>
            rig.call("CreateFileA", rig.data([...path, "\0"].map(char => char.charCodeAt(0))), access, 0, 0, mode, flags, 0);
        /** DuplicateHandle inside the program, and what it has written. */
        const duplicate = (source: number, { options = SAME_ACCESS, inherit = 0, from = PROCESS, into = PROCESS } = {}) => {
            rig.memory.setPointer(target, 0xdead);
            return [...answer("DuplicateHandle", from, source, into, target, 0, inherit, options), rig.memory.pointer(target)] as const;
        };
        const twinOf = (source: number, how = {}): number => {
            const [result, error, twin] = duplicate(source, how);
            expect([result, error]).toEqual([1, undefined]);
            return twin;
        };

        test("CloseHandle closes what is open, and has nothing to do for what names the caller", () => {
            const handle = event();
            expect([answer("CloseHandle", handle), answer("CloseHandle", handle)]).toEqual([[1, undefined], [0, 6]]);
            for (const handle of [0, UNKNOWN, -7]) expect([handle, answer("CloseHandle", handle)]).toEqual([handle, [0, 6]]);
            for (const handle of [-1, -2, -3, -4, -5, -6]) expect([handle, answer("CloseHandle", handle)]).toEqual([handle, [1, undefined]]);
            expect([answer("_lclose", event()), answer("_lclose", -1), answer("_lclose", UNKNOWN)]).toEqual([[0, undefined], [0, undefined], [NONE, 6]]);
        });

        test("HANDLE_FLAG_PROTECT_FROM_CLOSE keeps a handle open", () => {
            const handle = event();
            expect(answer("SetHandleInformation", handle, INHERIT | PROTECT | 4, 7)).toEqual([1, undefined]);
            expect([answer("CloseHandle", handle), answer("_lclose", handle), flagsOf(handle)]).toEqual([[0, 6], [NONE, 6], INHERIT | PROTECT]);
            const twin = twinOf(handle, { options: CLOSE_SOURCE | SAME_ACCESS });
            expect([twin === handle, flagsOf(handle), flagsOf(twin)]).toEqual([false, INHERIT | PROTECT, 0]);
            expect([duplicate(handle, { options: CLOSE_SOURCE, into: 0 }), isOpen(handle)]).toEqual([[1, undefined, 0], true]);
            expect(answer("SetHandleInformation", handle, PROTECT, 0)).toEqual([1, undefined]);
            expect([flagsOf(handle), answer("CloseHandle", handle), isOpen(handle), isOpen(twin)]).toEqual([INHERIT, [1, undefined], false, true]);
        });

        test("GetHandleInformation and SetHandleInformation know which handles have flags", () => {
            expect([flagsOf(event()), flagsOf(PROCESS), flagsOf(THREAD)]).toEqual([0, 0, 0]);
            for (const handle of [0, UNKNOWN, -3]) {
                expect([handle, answer("GetHandleInformation", handle, 8), answer("SetHandleInformation", handle, 1, 1)]).toEqual([handle, [0, 6], [0, 6]]);
            }
            for (const handle of [PROCESS, THREAD]) expect(answer("SetHandleInformation", handle, 1, 1)).toEqual([0, 5]);
        });

        test("DuplicateHandle returns no handle when it fails", () => {
            const source = event(), other = event();
            for (const [how, handle, error] of [
                [{}, UNKNOWN, 6], [{}, 0, 6], [{ options: CLOSE_SOURCE }, UNKNOWN, 6], [{ from: UNKNOWN }, source, 6], [{ into: UNKNOWN }, source, 6],
                [{ from: other }, source, 6], [{ into: other }, source, 6], [{ into: 0 }, source, 87],
            ] as const) expect([how, duplicate(handle, how)]).toEqual([how, [0, error, 0]]);
            expect(isOpen(source)).toBe(true);
        });

        test("DUPLICATE_CLOSE_SOURCE closes the source even without a process that gets the new handle", () => {
            const sources = [event(), event()];
            expect(duplicate(sources[0]!, { options: CLOSE_SOURCE, into: 0 })).toEqual([1, undefined, 0]);
            expect(duplicate(sources[1]!, { options: CLOSE_SOURCE, into: UNKNOWN })).toEqual([0, 6, 0]);
            expect(sources.map(isOpen)).toEqual([false, false]);
        });

        test("DuplicateHandle probes where it writes, and needs no such place", () => {
            const [source, lost] = [event(1), event(1)];
            for (const [from, handle] of [[PROCESS, source], [PROCESS, UNKNOWN], [UNKNOWN, source]] as const) {
                expect(answer("DuplicateHandle", from, handle, PROCESS, 8, 0, 0, SAME_ACCESS)).toEqual([0, 998]);
            }
            expect(answer("DuplicateHandle", PROCESS, lost, PROCESS, 8, 0, 0, CLOSE_SOURCE)).toEqual([0, 998]);
            expect(isOpen(lost)).toBe(abi === "AMD64");
            expect(answer("DuplicateHandle", PROCESS, UNKNOWN, PROCESS, 0, 0, 0, SAME_ACCESS)).toEqual([0, 6]);
            for (const options of [SAME_ACCESS, CLOSE_SOURCE]) expect(answer("DuplicateHandle", PROCESS, source, PROCESS, 0, 0, 1, options)).toEqual([1, undefined]);
            expect([isOpen(source), flagsOf(source)]).toEqual([true, INHERIT]);
        });

        test("a new handle has flags of its own, and the value of the one that is closed for it", () => {
            const source = event();
            rig.call("SetHandleInformation", source, INHERIT, INHERIT);
            const twin = twinOf(source), heir = twinOf(source, { inherit: 5, options: 0x1c });
            expect([source, twin, heir].map(flagsOf)).toEqual([INHERIT, 0, INHERIT]);
            expect(new Set([source, twin, heir]).size).toBe(3);
            expect([twinOf(source, { options: CLOSE_SOURCE | SAME_ACCESS }), flagsOf(source)]).toEqual([source, 0]);
        });

        test("all handles of an object share its state, and it lives until the last is closed", async () => {
            const source = event(), twin = twinOf(source), waiting = [await rig.peer("WaitForSingleObject", twin, INFINITE), await rig.peer("WaitForSingleObject", source, INFINITE)];
            rig.call("SetEvent", source);
            await rig.settle();
            rig.call("SetEvent", twin);
            expect(await Promise.all(waiting.map(peer => peer.result()))).toEqual([0, 0]);
            expect([rig.call("CloseHandle", source), rig.call("SetEvent", twin), rig.call("WaitForSingleObject", twin, 0)]).toEqual([1, 1, 0]);
            expect([rig.call("CloseHandle", twin), isOpen(twin)]).toEqual([1, false]);
        });

        test("GetCurrentThread becomes a handle through which others wait for the thread", async () => {
            const gate = event(), out = rig.data(8);
            const thread = rig.thread(function* () {
                yield ["DuplicateHandle", PROCESS, THREAD, PROCESS, out, 0, 0, SAME_ACCESS];
                yield ["WaitForSingleObject", gate, INFINITE];
            }());
            await rig.settle();
            const handle = rig.memory.pointer(out), twin = twinOf(handle);
            const waiting = [await rig.peer("WaitForSingleObject", handle, INFINITE), await rig.peer("WaitForSingleObject", twin, INFINITE)];
            expect([rig.call("WaitForSingleObject", handle, 0), rig.call("WaitForSingleObject", twin, 0)]).toEqual([258, 258]);
            rig.call("SetEvent", gate);
            await thread.result();
            rig.endThread(thread.id);
            expect(await Promise.all(waiting.map(peer => peer.result()))).toEqual([0, 0]);
        });

        test("GetCurrentProcess becomes a handle that names the program too", () => {
            const process = twinOf(PROCESS), again = twinOf(process), source = event();
            expect([rig.call("CloseHandle", process), duplicate(source, { from: again, into: again })[0]]).toEqual([1, 1]);
            expect([rig.call("CloseHandle", again), duplicate(source, { from: again })]).toEqual([1, [0, 6, 0]]);
        });

        test("the standard handles are 0 for no input and two that are always open", () => {
            const [input, output, errors] = [-10, -11, -12].map(name => rig.call("GetStdHandle", name)) as [number, number, number];
            expect([input, answer("GetFileType", input)]).toEqual([0, [0, 6]]);
            for (const handle of [output, errors]) {
                expect([flagsOf(handle), answer("GetFileType", handle), answer("CloseHandle", handle)]).toEqual([0, [2, undefined], [1, undefined]]);
                expect(answer("GetFileType", twinOf(handle))).toEqual([2, undefined]);
            }
        });

        test("SetStdHandle takes any value for one of the three", () => {
            for (const name of [-9, -13, 0, 5]) expect([answer("GetStdHandle", name), answer("SetStdHandle", name, 1)]).toEqual([[NONE, 6], [0, 6]]);
            expect([-10, -11, -12].map((name, i) => answer("SetStdHandle", name, UNKNOWN + i))).toEqual([[1, undefined], [1, undefined], [1, undefined]]);
            expect([-10, -11, -12].map(name => rig.call("GetStdHandle", name))).toEqual([UNKNOWN, UNKNOWN + 1, UNKNOWN + 2]);
            rig = create(files);
            expect([-10, -11, -12].map(name => rig.call("GetStdHandle", name))).toEqual([0, 1, 2]);
        });

        test("GetFileType", () => {
            const [file, folder] = [open("a.txt", READ, OPEN_EXISTING), open("C:\\", READ, OPEN_EXISTING, BACKUP)];
            expect([file, folder, twinOf(file)].map(handle => answer("GetFileType", handle))).toEqual([[1, undefined], [1, undefined], [1, undefined]]);
            for (const handle of [event(), 0, UNKNOWN, PROCESS, THREAD]) expect(answer("GetFileType", handle)).toEqual([0, 6]);
        });

        test("the handles of a file share its position, and it is closed with the last", async () => {
            const handle = open("t.tmp", READ + WRITE, CREATE_ALWAYS, DELETE_ON_CLOSE), other = twinOf(handle);
            rig.call("SetFilePointer", other, 9, 0, 0);
            expect(rig.call("SetFilePointer", handle, 0, 0, 1)).toBe(9);
            expect([answer("CloseHandle", handle), answer("GetFileSize", handle, 0), answer("GetFileSize", other, 0)]).toEqual([[1, undefined], [NONE, 6], [0, undefined]]);
            expect([open("t.tmp", READ, OPEN_EXISTING), rig.lastError()]).toEqual([NONE, 32]);
            // The only handle is moved, not doubled.
            expect(twinOf(other, { options: CLOSE_SOURCE | SAME_ACCESS })).toBe(other);
            expect((await rig.finish("_lclose", other)).result).toBe(0);
            expect(files.statEntry("C:\\t.tmp")).toBeNull();
        });

        if (abi === "i386") test("a snapshot of the processes lives until its last handle is closed", () => {
            const call = (name: string, ...args: number[]) => {
                const result = processApi[name]!(null as never, Mem.getView()!, args);
                return typeof result === "number" ? result : (result as { value: number }).value;
            };
            const entry = rig.data(296), snapshot = call("CreateToolhelp32Snapshot", 2, 0), twin = twinOf(snapshot);
            rig.memory.setU32(entry, 296);
            expect([rig.call("CloseHandle", snapshot), call("Process32First", snapshot, entry), call("Process32First", twin, entry)]).toEqual([1, 0, 1]);
            expect([rig.call("CloseHandle", twin), call("Process32First", twin, entry)]).toEqual([1, 0]);
        });

        if (abi === "AMD64") test("GetHandleInformation faults where it cannot write", () => {
            const handle = event();
            expect(() => rig.call("GetHandleInformation", handle, 8)).toThrow();
        });
    });
});
