/**
 * ReadFile and WriteFile for both ABIs, alone and with an OVERLAPPED. The answers are those of Windows 11.
 * https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-readfile
 */
import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { AddressSpace } from "../../src/worker/core/memory/address-space";
import { guestCodeInvalidationStats, resetGuestCodeInvalidationState } from "../../src/worker/core/memory/guest-code";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { System } from "../../src/worker/core/system";
import { registerFastPathFileIOFunctions } from "../../src/worker/modules/kernel32/file-io";
import type { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import { OVERLAPPED } from "../../src/worker/winapi/kernel32/overlapped";
import { installFakeOpfs } from "./fixtures/fake-opfs";
import { guestRigs, type GuestRig } from "./helpers/both-abis";
import { contents, mount, mountShipped } from "./helpers/shipped-files";

const READ = 0x80000000, WRITE = 0x40000000, APPEND = 4, ATTRIBUTES = 0x80;
const CREATE_ALWAYS = 2, OPEN_EXISTING = 3;
const ASYNCHRONOUS = 0x40000000, BACKUP = 0x02000000;
const PENDING = 0x103, AT_END = 0xc0000011, NONE = 0xffffffff;

const TEN = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

describe("reading and writing files", () => {
    const { navigator } = globalThis;
    let games = 0, files: VirtualFileSystem;
    beforeEach(async () => {
        installFakeOpfs();
        files = await mountShipped("test:winapi-transfers-" + ++games, { "a.bin": TEN, "Data/b.bin": [6] });
    });
    afterAll(() => { (globalThis as unknown as { navigator: unknown }).navigator = navigator; });

    describe.each(guestRigs())("%s", (abi, create) => {
        let rig: GuestRig, buffer: number, count: number;
        beforeEach(() => {
            rig = create(files);
            buffer = rig.data(64);
            count = rig.data(4);
        });

        const open = (path: string, { access = READ, mode = OPEN_EXISTING, flags = 0 } = {}): number =>
            rig.call("CreateFileA", rig.data([...path, "\0"].map(char => char.charCodeAt(0))), access, 7, 0, mode, flags, 0);
        const fill = (...bytes: number[]) => { new Uint8Array(rig.memory.data().buffer, rig.memory.data().byteOffset + buffer, bytes.length).set(bytes); };
        const got = (length: number) => [...rig.memory.bytes(buffer, length)];
        const position = (handle: number) => rig.call("SetFilePointer", handle, 0, 0, 1);
        const event = (signalled: boolean) => rig.call("CreateEventA", 0, 1, +signalled, 0);
        const signalled = (handle: number) => rig.call("WaitForSingleObject", handle, 0) === 0;
        /** What a call that needs no storage returns, its last error, which starts at 777, and its number of bytes, which starts at 9. */
        const ask = (name: string, ...args: number[]): [result: number, error: number, bytes: number] => {
            rig.memory.setU32(count, 9);
            rig.kernel.setLastError(777);
            return [rig.call(name, ...args), rig.lastError(), rig.memory.u32(count)];
        };

        interface Asked { readonly address: number; readonly status: number; readonly bytes: number }
        /** An OVERLAPPED whose position has the given halves. */
        const overlapped = (low: number, high = 0, hEvent = 0): Asked => {
            const at = OVERLAPPED[rig.memory.pointerSize], address = rig.data(at.size), { memory } = rig;
            memory.setPointer(address + at.internal, 0x1111);
            memory.setPointer(address + at.internalHigh, 0x2222);
            memory.setU32(address + at.offset, low);
            memory.setU32(address + at.offsetHigh, high);
            memory.setPointer(address + at.event, hEvent);
            return { address, get status() { return memory.u32(address + at.internal); }, get bytes() { return memory.u32(address + at.internalHigh); } };
        };
        /** Reads a file once, after which it needs no storage. */
        const warm = async (path: string, options = {}): Promise<number> => {
            const handle = open(path);
            expect((await rig.finish("ReadFile", handle, buffer, 64, count, 0)).result).toBe(1);
            rig.call("CloseHandle", handle);
            return open(path, options);
        };

        test("a read moves the position, and at the end it succeeds without bytes", async () => {
            const handle = await warm("a.bin");
            expect(ask("ReadFile", handle, buffer, 4, count, 0)).toEqual([1, 777, 4]);
            expect(got(4)).toEqual([1, 2, 3, 4]);
            expect(position(handle)).toBe(4);
            expect(ask("ReadFile", handle, 0, 0, count, 0)).toEqual([1, 777, 0]);
            expect(ask("ReadFile", handle, buffer, 64, count, 0)).toEqual([1, 777, 6]);
            expect(got(6)).toEqual([5, 6, 7, 8, 9, 10]);
            expect(ask("ReadFile", handle, buffer, 64, count, 0)).toEqual([1, 777, 0]);
            rig.call("SetFilePointer", handle, 8, 0, 0);
            expect(ask("ReadFile", handle, buffer, 4, 0, 0)).toEqual([1, 777, 9]);
            expect(got(2)).toEqual([9, 10]);
        });

        test("a write moves the position and can leave a hole", async () => {
            const handle = open("new.bin", { access: READ | WRITE, mode: CREATE_ALWAYS });
            fill(1, 2, 3);
            expect(ask("WriteFile", handle, buffer, 3, count, 0)).toEqual([1, 777, 3]);
            rig.call("SetFilePointer", handle, 5, 0, 0);
            expect(ask("WriteFile", handle, buffer, 2, count, 0)).toEqual([1, 777, 2]);
            expect(position(handle)).toBe(7);
            rig.call("SetFilePointer", handle, 20, 0, 0);
            expect(ask("WriteFile", handle, 0, 0, count, 0)).toEqual([1, 777, 0]);
            expect(await contents(files, "new.bin")).toEqual([1, 2, 3, 0, 0, 1, 2]);
        });

        test("a handle for appending writes at the end", async () => {
            const handle = open("a.bin", { access: APPEND });
            fill(11, 12);
            expect((await rig.finish("WriteFile", handle, buffer, 2, count, 0)).result).toBe(1);
            expect(position(handle)).toBe(12);
            expect(await contents(files, "a.bin")).toEqual([...TEN, 11, 12]);
        });

        test("what a handle may not do is refused before anybody looks at the buffer", async () => {
            const reader = await warm("a.bin"), writer = open("a.bin", { access: WRITE }), neither = open("a.bin", { access: ATTRIBUTES });
            const directory = open("Data", { flags: BACKUP }), refused = (error: number) => [0, error, 0];
            for (const [name, handle, error] of [
                ["ReadFile", 0x7770, 6], ["ReadFile", -1, 6], ["ReadFile", writer, 5], ["ReadFile", neither, 5], ["ReadFile", directory, 1], ["ReadFile", reader, 998],
                ["WriteFile", 0x7770, 6], ["WriteFile", reader, 5], ["WriteFile", neither, 5], ["WriteFile", directory, 5], ["WriteFile", writer, 1784],
            ] as const) expect([name, handle, ask(name, handle, 0, 4, count, 0)]).toEqual([name, handle, refused(error)]);
            expect(ask("ReadFile", writer, buffer, 0, count, 0)).toEqual(refused(5));
            expect(ask("ReadFile", directory, buffer, 0, count, 0)).toEqual(refused(1));
            expect(ask("WriteFile", reader, buffer, 0, count, 0)).toEqual(refused(5));
            expect([position(reader), position(writer)]).toEqual([0, 0]);
        });

        test("an OVERLAPPED says where to read and hears how it went", async () => {
            const handle = await warm("a.bin"), done = event(false), asked = overlapped(2, 0, done);
            expect(ask("ReadFile", handle, buffer, 4, count, asked.address)).toEqual([1, 777, 4]);
            expect(got(4)).toEqual([3, 4, 5, 6]);
            expect([asked.status, asked.bytes, signalled(done), position(handle)]).toEqual([0, 4, true, 6]);
            expect(ask("ReadFile", handle, buffer, 4, 0, asked.address)).toEqual([1, 777, 9]);
            expect(ask("ReadFile", handle, 0, 0, count, asked.address)).toEqual([1, 777, 0]);
            expect([asked.status, asked.bytes]).toEqual([0, 0]);
        });

        test("at the end of the file a request with an OVERLAPPED fails", async () => {
            for (const flags of [0, ASYNCHRONOUS]) {
                const handle = await warm("a.bin", { flags }), done = event(false), asked = overlapped(20, 0, done);
                expect(ask("ReadFile", handle, buffer, 4, count, asked.address)).toEqual([0, 38, 0]);
                expect([asked.status, asked.bytes, signalled(done)]).toEqual([AT_END, 0, true]);
                expect(ask("GetOverlappedResult", handle, asked.address, count, 1)).toEqual([0, 38, 0]);
            }
        });

        test("GetOverlappedResult tells what the OVERLAPPED says", async () => {
            const handle = await warm("a.bin", { flags: ASYNCHRONOUS }), asked = overlapped(7);
            expect(ask("ReadFile", handle, buffer, 8, 0, asked.address)).toEqual([1, 777, 9]);
            expect(ask("GetOverlappedResult", handle, asked.address, count, 0)).toEqual([1, 0, 3]);
            expect(ask("GetOverlappedResultEx", handle, asked.address, count, 0, 0)).toEqual([1, 0, 3]);
            rig.memory.setU32(asked.address, PENDING);
            expect(ask("GetOverlappedResult", handle, asked.address, count, 0)).toEqual([0, 996, 9]);
            rig.memory.setU32(asked.address, 0xc0000120);
            expect(ask("GetOverlappedResult", handle, asked.address, count, 0)).toEqual([0, 995, 3]);
        });

        test("all ones write at the end, all ones but the last bit at the position", async () => {
            const handle = open("new.bin", { access: READ | WRITE, mode: CREATE_ALWAYS });
            fill(1, 2, 3);
            rig.call("WriteFile", handle, buffer, 3, count, 0);
            rig.call("SetFilePointer", handle, 1, 0, 0);
            expect(ask("WriteFile", handle, buffer, 1, count, overlapped(NONE - 1, NONE).address)).toEqual([1, 777, 1]);
            expect(position(handle)).toBe(2);
            expect(ask("WriteFile", handle, buffer, 2, count, overlapped(NONE, NONE).address)).toEqual([1, 777, 2]);
            expect(position(handle)).toBe(5);
            rig.call("SetFilePointer", handle, 3, 0, 0);
            expect(ask("ReadFile", handle, buffer, 8, count, overlapped(NONE - 1, NONE).address)).toEqual([1, 777, 2]);
            expect(await contents(files, "new.bin")).toEqual([1, 1, 3, 1, 2]);
        });

        test("other positions below zero are refused, and the upper half of a position counts", async () => {
            const handle = await warm("a.bin", { access: READ | WRITE });
            for (const [low, high] of [[NONE, NONE], [NONE - 4, NONE], [0, 0x80000000], [0, 0x7fffffff]] as const) {
                expect(ask("ReadFile", handle, buffer, 4, count, overlapped(low, high).address)).toEqual([0, 87, 0]);
            }
            expect(ask("WriteFile", handle, buffer, 4, count, overlapped(NONE - 4, NONE).address)).toEqual([0, 87, 0]);
            expect(ask("ReadFile", handle, buffer, 4, count, overlapped(2, 1).address)).toEqual([0, 38, 0]);
        });

        test("a handle for overlapped requests has no position", async () => {
            const handle = await warm("a.bin", { access: READ | WRITE, flags: ASYNCHRONOUS });
            expect(ask("ReadFile", handle, buffer, 4, count, 0)).toEqual([0, 87, 0]);
            expect(ask("WriteFile", handle, buffer, 4, count, 0)).toEqual([0, 87, 0]);
            expect(ask("ReadFile", handle, buffer, 4, count, overlapped(NONE - 1, NONE).address)).toEqual([0, 87, 0]);
            expect(ask("ReadFile", handle, buffer, 4, count, overlapped(6).address)).toEqual([1, 777, 4]);
            fill(0);
            expect((await rig.finish("WriteFile", handle, buffer, 1, count, overlapped(NONE, NONE).address)).result).toBe(1);
            expect(await contents(files, "a.bin")).toEqual([...TEN, 0]);
        });

        test("the event has to be one, and its lowest bit does not count", async () => {
            const handle = await warm("a.bin"), done = event(false);
            for (const wrong of [0x7770, handle]) {
                const asked = overlapped(2, 0, wrong);
                expect(ask("ReadFile", handle, buffer, 4, count, asked.address)).toEqual([0, 6, 0]);
                expect([asked.status, asked.bytes, position(handle)]).toEqual([PENDING, 0x2222, 0]);
            }
            expect(ask("ReadFile", handle, buffer, 4, count, overlapped(2, 0, done + 1).address)).toEqual([1, 777, 4]);
            expect(signalled(done)).toBe(true);
        });

        test("requests that wait for the storage are done in their order", async () => {
            const handle = open("a.bin"), later = [rig.data(4), rig.data(4)], to = [rig.data(8), rig.data(8)];
            const first = rig.finish("ReadFile", handle, buffer, 3, count, 0);
            const others = to.map((address, i) => rig.finish("ReadFile", handle, address, 4, later[i]!, 0));
            const moved = rig.finish("SetFilePointer", handle, 0, 0, 1);
            expect([await first, ...await Promise.all(others)].map(({ result }) => result)).toEqual([1, 1, 1]);
            expect(got(3)).toEqual([1, 2, 3]);
            expect(to.map((address, i) => [...rig.memory.bytes(address, rig.memory.u32(later[i]!))])).toEqual([[4, 5, 6, 7], [8, 9, 10]]);
            expect((await moved).result).toBe(10);
        });

        test("a request that waits for others goes where its OVERLAPPED says, and they go on where they were", async () => {
            const handle = open("a.bin", { access: READ | WRITE }), later = rig.data(4), to = rig.data(8), from = rig.data(1);
            const first = rig.finish("ReadFile", handle, buffer, 3, count, 0);
            const second = rig.finish("ReadFile", handle, to, 2, later, overlapped(6).address);
            const third = rig.finish("WriteFile", handle, from, 1, 0, overlapped(1).address);
            expect([await first, await second, await third].map(({ result }) => result)).toEqual([1, 1, 1]);
            expect([got(3), [...rig.memory.bytes(to, 2)]]).toEqual([[1, 2, 3], [7, 8]]);
            expect(await contents(files, "a.bin")).toEqual([1, 0, ...TEN.slice(2)]);
        });

        test("the event of a request that waits is cleared until it is done", async () => {
            const handle = open("a.bin"), done = event(true), asked = overlapped(1, 0, done), read = files.readInto.bind(files);
            let go!: () => void, begun!: () => void;
            const open_ = new Promise<void>(resolve => { go = resolve; }), started = new Promise<void>(resolve => { begun = resolve; });
            const slow = spyOn(files, "readInto").mockImplementation(async (...args) => { begun(); await open_; return read(...args); });
            const request = rig.finish("ReadFile", handle, buffer, 2, count, asked.address);
            await started;
            expect([signalled(done), asked.status]).toEqual([false, PENDING]);
            go();
            expect((await request).result).toBe(1);
            slow.mockRestore();
            expect([signalled(done), asked.status, asked.bytes, ...got(2)]).toEqual([true, 0, 2, 2, 3]);
        });

        test("a request for files that are gone is aborted, and a failure of the storage has its error", async () => {
            const handle = open("a.bin"), slow = spyOn(files, "readInto");
            slow.mockRejectedValueOnce(new DOMException("", "QuotaExceededError"));
            expect(await rig.finish("ReadFile", handle, buffer, 2, count, 0)).toEqual({ result: 0, error: 112 });
            slow.mockImplementationOnce(async () => { mount(files, { "a.bin": [0] }); return 2; });
            expect(await rig.finish("ReadFile", handle, buffer, 2, count, 0)).toEqual({ result: 0, error: 995 });
            expect(rig.memory.u32(count)).toBe(0);
            slow.mockRestore();
        });

        test("a disk that takes only a part is full", async () => {
            const handle = open("new.bin", { access: WRITE, mode: CREATE_ALWAYS }), full = spyOn(files, "writeSync").mockReturnValue(1);
            expect(ask("WriteFile", handle, buffer, 4, count, 0)).toEqual([0, 112, 0]);
            full.mockRestore();
        });

        test.each(["at once", "when the storage has time"])("every handle of a shipped file sees what one of them has written %s", async when => {
            const reader = await warm("a.bin"), untouched = open("a.bin"), writer = open("a.bin", { access: WRITE });
            // The reader has the file in its window now.
            expect(ask("ReadFile", reader, buffer, 1, count, 0)).toEqual([1, 777, 1]);
            fill(77, 78);
            rig.call("SetFilePointer", writer, 1, 0, 0);
            const store = spyOn(files, "writeSync");
            if (when !== "at once") store.mockReturnValueOnce(-1);
            expect((await rig.finish("WriteFile", writer, buffer, 2, count, 0)).result).toBe(1);
            store.mockRestore();
            for (const [handle, bytes] of [[reader, [77, 78, 4]], [untouched, [1, 77, 78]]] as const) {
                expect((await rig.finish("ReadFile", handle, buffer, 3, count, 0)).result).toBe(1);
                expect(got(3)).toEqual([...bytes]);
            }
            fill(79);
            expect((await rig.finish("WriteFile", writer, buffer, 1, count, 0)).result).toBe(1);
            rig.call("SetFilePointer", reader, 3, 0, 0);
            expect((await rig.finish("ReadFile", reader, buffer, 1, count, 0)).result).toBe(1);
            expect(got(1)).toEqual([79]);
            rig.call("SetFilePointer", writer, 6, 0, 0);
            expect((await rig.finish("SetEndOfFile", writer)).result).toBe(1);
            expect((await rig.finish("ReadFile", untouched, buffer, 64, count, 0)).result).toBe(1);
            expect(got(rig.memory.u32(count))).toEqual([79, 5, 6]);
        });

        test("the end of a shipped file whose start has been written is no end when it takes time to read", async () => {
            const handle = await warm("a.bin", { access: READ | WRITE }), shipped = files as unknown as { readRomSync(): Uint8Array | null };
            fill(77);
            expect((await rig.finish("WriteFile", handle, buffer, 1, count, 0)).result).toBe(1);
            const cold = spyOn(shipped, "readRomSync").mockReturnValue(null);
            rig.call("SetFilePointer", handle, 0, 0, 0);
            expect((await rig.finish("ReadFile", handle, buffer, 64, count, 0)).result).toBe(1);
            cold.mockRestore();
            expect(got(rig.memory.u32(count))).toEqual([77, ...TEN.slice(1)]);
        });

        test("the old functions return the number of bytes", async () => {
            const handle = open("a.bin", { access: READ | WRITE });
            expect(await rig.finish("_lread", handle, buffer, 4)).toMatchObject({ result: 4 });
            expect(got(4)).toEqual([1, 2, 3, 4]);
            expect(ask("_hread", handle, buffer, 64)).toEqual([6, 777, 9]);
            expect(ask("_lread", handle, buffer, 64)).toEqual([0, 777, 9]);
            rig.call("SetFilePointer", handle, 2, 0, 0);
            fill(9, 9);
            expect(await rig.finish("_lwrite", handle, buffer, 2)).toMatchObject({ result: 2 });
            expect(ask("_hwrite", handle, buffer, 1)).toEqual([1, 777, 9]);
            expect(await rig.finish("_lwrite", handle, buffer, 0)).toMatchObject({ result: 0 });
            expect(await contents(files, "a.bin")).toEqual([1, 2, 9, 9, 9]);
        });

        test("the old functions fail with -1", async () => {
            const reader = await warm("a.bin"), writer = open("a.bin", { access: WRITE });
            for (const [name, handle, address, length, error] of [
                ["_lread", 0x7770, buffer, 4, 6], ["_hread", writer, buffer, 4, 5], ["_lread", reader, 0, 4, 998],
                ["_lwrite", 0x7770, buffer, 4, 6], ["_hwrite", reader, buffer, 4, 5], ["_lwrite", writer, 0, 4, 1784],
                ["_lwrite", 0x7770, buffer, 0, 6], ["_hwrite", reader, buffer, 0, 5],
            ] as const) expect([name, error, ask(name, handle, address, length)]).toEqual([name, error, [NONE, error, 9]]);
        });

        test("the standard output only takes", () => {
            const output = rig.call("GetStdHandle", -11), asked = overlapped(0);
            fill(72, 105);
            expect(ask("WriteFile", output, buffer, 2, count, 0)).toEqual([1, 777, 2]);
            expect(ask("WriteFile", output, 0, 0, count, 0)).toEqual([1, 777, 0]);
            expect(ask("WriteFile", output, buffer, 2, 0, asked.address)).toEqual([1, 777, 9]);
            expect([asked.status, asked.bytes]).toEqual([0, 2]);
            expect(ask("WriteFile", output, 0, 2, count, 0)).toEqual([0, 1784, 0]);
            expect(ask("ReadFile", output, buffer, 2, count, 0)).toEqual([0, 5, 0]);
        });

        if (abi === "AMD64") {
            test("a number of bytes or an OVERLAPPED where no memory is faults", async () => {
                const handle = await warm("a.bin");
                expect(() => rig.call("ReadFile", handle, buffer, 1, 8, 0)).toThrow("access violation");
                expect(() => rig.call("ReadFile", handle, buffer, 1, count, 8)).toThrow("access violation");
            });
            return;
        }

        test("a number of bytes or an OVERLAPPED where no memory is fails", async () => {
            const handle = await warm("a.bin");
            expect(ask("ReadFile", handle, buffer, 1, 0x7ffffff0, 0)).toEqual([0, 998, 9]);
            expect(ask("ReadFile", handle, buffer, 1, count, 0x7ffffff0)).toEqual([0, 998, 0]);
        });

        test("the console takes output, has no input, and NUL is empty", () => {
            for (const [name, write, read] of [["CONOUT$", [1, 777, 2], [0, 5, 0]], ["CONIN$", [0, 5, 0], [1, 777, 0]], ["NUL", [1, 777, 2], [1, 777, 0]]] as const) {
                const handle = open(name, { access: READ | WRITE });
                expect([name, ask("WriteFile", handle, buffer, 2, count, 0), ask("ReadFile", handle, buffer, 2, count, 0)]).toEqual([name, [...write], [...read]]);
            }
            expect(ask("ReadFile", rig.call("GetStdHandle", -10), buffer, 2, count, 0)).toEqual([1, 777, 0]);
        });

        test("a completion port gets a packet for each request that has succeeded, unless the event forbids it", async () => {
            const handle = await warm("a.bin", { flags: ASYNCHRONOUS }), port = rig.call("CreateIoCompletionPort", handle, 0, 42, 0);
            const key = rig.data(4), whose = rig.data(4), take = () => {
                const [result, error, bytes] = ask("GetQueuedCompletionStatus", port, count, key, whose, 0);
                return result ? [bytes, rig.memory.u32(key), rig.memory.u32(whose)] : error;
            };
            const asked = overlapped(2), quiet = overlapped(2, 0, event(false) + 1), late = overlapped(50);
            expect(ask("ReadFile", handle, buffer, 4, count, quiet.address)[0]).toBe(1);
            expect(ask("ReadFile", handle, buffer, 4, count, late.address)[0]).toBe(0);
            expect(take()).toBe(258);
            expect(ask("ReadFile", handle, buffer, 4, count, asked.address)[0]).toBe(1);
            expect(take()).toEqual([4, 42, asked.address]);
            expect(take()).toBe(258);
        });

        describe("the way of ReadFile past the handler", () => {
            const STACK = 0x400;
            let read: (...args: number[]) => number | null;
            beforeEach(() => {
                const paths = new Map<string, (esp: number, view: DataView, mem: Uint8Array) => number | null>();
                registerFastPathFileIOFunctions({ registerFastPath: (_dll: string, name: string, run: never) => { paths.set(name, run); } } as never);
                read = (...args) => {
                    const mem = Mem.getView()!, view = new DataView(mem.buffer);
                    args.forEach((arg, i) => view.setUint32(STACK + 4 + i * 4, arg, true));
                    return paths.get(args.length === 5 ? "ReadFile" : "SetFilePointer")!(STACK, view, mem);
                };
            });

            test("does what the handler does", async () => {
                const handle = await warm("a.bin");
                rig.kernel.setLastError(777);
                expect(read(handle, buffer, 4, count, 0)).toBe(1);
                expect([rig.memory.u32(count), ...got(4), position(handle), rig.lastError()]).toEqual([4, 1, 2, 3, 4, 4, 777]);
                expect(read(handle, 8, 0, 0)).toBe(8);
                expect(read(handle, buffer, 64, count, 0)).toBe(1);
                expect(rig.memory.u32(count)).toBe(2);
                expect(read(handle, buffer, 64, count, 0)).toBe(1);
                expect(rig.memory.u32(count)).toBe(0);
            });

            test("leaves everything else to it", async () => {
                const handle = await warm("a.bin"), writer = open("a.bin", { access: WRITE }), asynchronous = open("a.bin", { flags: ASYNCHRONOUS });
                for (const [name, args] of Object.entries({
                    "no such handle": [0x7770, buffer, 4, count, 0], input: [0, buffer, 4, count, 0], device: [open("NUL"), buffer, 4, count, 0],
                    "not for reading": [writer, buffer, 4, count, 0], asynchronous: [asynchronous, buffer, 4, count, 0],
                    overlapped: [handle, buffer, 4, count, overlapped(0).address],
                    "no buffer": [handle, 0, 4, count, 0], "a buffer past the memory": [handle, 0x7ffffff0, 4, count, 0], "no place for the number": [handle, buffer, 4, 8, 0],
                })) expect([name, read(...args)]).toEqual([name, null]);
                expect(position(handle)).toBe(0);
            });

            test("waits for its turn when another thread waits for the storage", async () => {
                const handle = open("a.bin"), first = rig.finish("ReadFile", handle, buffer, 3, count, 0);
                expect(read(handle, buffer, 3, count, 0)).toBe(null);
                expect(read(handle, 0, 0, 1)).toBe(null);
                expect((await first).result).toBe(1);
                expect(read(handle, 0, 0, 1)).toBe(3);
                const both = open("a.bin", { access: READ | WRITE }), end = rig.finish("SetEndOfFile", both);
                expect(read(both, buffer, 3, count, 0)).toBe(null);
                expect((await end).result).toBe(1);
            });
        });

        test("code that is read over other code is translated anew", async () => {
            const handle = await warm("a.bin"), process = System.getInstance().process as unknown as { addressSpace: unknown }, { addressSpace } = process;
            const space = new AddressSpace(() => Mem.getView()!);
            space.registerRegion({ base: 0x18000, size: 0x1000, perms: "rwx", kind: "HEAP", allowOverlap: true });
            process.addressSpace = space;
            resetGuestCodeInvalidationState();
            const known = () => guestCodeInvalidationStats().deferred + guestCodeInvalidationStats().ranges, before = known();
            expect(ask("ReadFile", handle, buffer, 4, count, 0)[0]).toBe(1);
            expect(known()).toBe(before);
            expect(ask("ReadFile", handle, 0x18000, 4, count, 0)[0]).toBe(1);
            expect(known()).toBe(before + 1);
            process.addressSpace = addressSpace;
        });
    });
});
