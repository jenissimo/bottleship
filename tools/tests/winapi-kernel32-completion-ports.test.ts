/**
 * I/O completion ports for both ABIs. The answers are those of Windows 11.
 * https://learn.microsoft.com/en-us/windows/win32/fileio/i-o-completion-ports
 */
import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import { OVERLAPPED } from "../../src/worker/winapi/kernel32/overlapped";
import { installFakeOpfs } from "./fixtures/fake-opfs";
import { guestRigs, type GuestRig, type Peer } from "./helpers/both-abis";
import { mountShipped } from "./helpers/shipped-files";

const READ = 0x80000000, ASYNCHRONOUS = 0x40000000, BACKUP = 0x02000000;
const NONE = 0xffffffff, FOREVER = 0xffffffff, NOTHING = 0xa5a5a5a5;
const PORT = "CreateIoCompletionPort", POST = "PostQueuedCompletionStatus", GET = "GetQueuedCompletionStatus", GET_MANY = "GetQueuedCompletionStatusEx";
const CANCELLED = 0xc0000120, AT_END = 0xc0000011;

describe("completion ports", () => {
    const { navigator } = globalThis;
    let games = 0, files: VirtualFileSystem;
    beforeEach(async () => {
        installFakeOpfs();
        files = await mountShipped("test:winapi-ports-" + ++games, { "a.bin": [1, 2, 3, 4, 5, 6], "Data/b.bin": [6] });
    });
    afterAll(() => { (globalThis as unknown as { navigator: unknown }).navigator = navigator; });

    describe.each(guestRigs())("%s", (abi, create) => {
        let rig: GuestRig, port: number;
        const wide = abi === "AMD64";
        beforeEach(() => {
            rig = create(files);
            port = rig.call(PORT, -1, 0, 0, 0);
        });

        /** What a call returns, and the last error, which starts at 777. */
        const ask = (name: string, ...args: number[]): [result: number, error: number] => {
            rig.kernel.setLastError(777);
            return [rig.call(name, ...args), rig.lastError()];
        };
        const open = (path: string, flags = ASYNCHRONOUS): number =>
            rig.call("CreateFileA", rig.data([...path, "\0"].map(char => char.charCodeAt(0))), READ, 7, 0, 3, flags, 0);
        const copy = (handle: number, access = 0, options = 2): number => {
            const to = rig.data(8);
            expect(rig.call("DuplicateHandle", -1, handle, -1, to, access, 0, options)).toBe(1);
            return rig.memory.u32(to);
        };
        const halves = (address: number) => wide ? [rig.memory.u32(address), rig.memory.u32(address + 4)] : [rig.memory.u32(address)];

        /** Where a thread wants a packet. */
        const outputs = () => {
            const count = rig.data(4), key = rig.data(8), overlapped = rig.data(8);
            for (const address of [count, key, key + 4, overlapped, overlapped + 4]) rig.memory.setU32(address, NOTHING);
            return { count, key, overlapped, read: () => [rig.memory.u32(count), rig.memory.u32(key), rig.memory.u32(overlapped)] };
        };
        /** What GetQueuedCompletionStatus says at once: its result, the last error, and bytes, key and OVERLAPPED. */
        const get = (from = port) => {
            const { count, key, overlapped, read } = outputs();
            return [...ask(GET, from, count, key, overlapped, 0), ...read()];
        };
        const FAILED = (error: number) => [0, error, NOTHING, NOTHING, 0];
        /** A thread that waits for a packet. */
        const waiting = async (from = port, timeout = FOREVER): Promise<{ peer: Peer; taken: () => Promise<number[] | undefined> }> => {
            const { count, key, overlapped, read } = outputs(), peer = await rig.peer(GET, from, count, key, overlapped, timeout);
            return { peer, taken: async () => { const result = await peer.result(); return result === undefined ? undefined : [result, ...read()]; } };
        };
        /** Ends a request on a file as the storage or the network would. */
        const end = (handle: number, bytes: number, overlapped: number, status = 0, atOnce = false, taken?: () => void) => {
            const { ports } = rig.handles;
            ports.finished(ports.of(rig.handles.portFile(handle)!), bytes, overlapped, status, atOnce, taken);
        };

        test("a new port, and files for it", () => {
            const file = open("a.bin"), directory = open("Data", ASYNCHRONOUS | BACKUP), event = rig.call("CreateEventA", 0, 0, 0, 0);
            expect(ask(PORT, -1, 0, 0, 0)).toEqual([expect.any(Number), 777]);
            for (const [handle, to, error] of [
                [-1, port, 87], [0, port, 6], [0, 0, 6], [0x7770, 0, 6], [event, port, 6], [port, port, 6],
                [open("a.bin", 0), port, 87], [open("a.bin", 0), 0, 87], [open("Data", BACKUP), port, 87], [file, 0x7770, 6], [file, event, 6],
            ] as const) expect([handle, to, ask(PORT, handle, to, 7, 0)]).toEqual([handle, to, [0, error]]);
            expect(ask(PORT, file, port, 7, 0)).toEqual([port, 777]);
            expect(ask(PORT, directory, 0, 7, 0)).toEqual([expect.any(Number), 777]);
        });

        test("a file has one port for as long as it is open", () => {
            const file = open("a.bin"), other = rig.call(PORT, -1, 0, 0, 0), second = copy(file);
            rig.call(PORT, file, port, 7, 0);
            for (const [handle, to] of [[file, port], [file, other], [second, other], [file, 0]] as const) expect(ask(PORT, handle, to, 8, 0)).toEqual([0, 87]);
            rig.call("CloseHandle", file);
            rig.call("CloseHandle", port);
            expect(ask(PORT, second, other, 8, 0)).toEqual([0, 87]);
            end(second, 3, 0x180);
            expect(get(other)).toEqual(FAILED(258));
            rig.call("CloseHandle", second);
            expect(rig.handles.ports.inUse).toBe(false);
            expect(ask(PORT, open("a.bin"), other, 8, 0)).toEqual([other, 777]);
        });

        test("what the program posts comes back as it was", () => {
            expect(ask(POST, port, -2, -3, -4)).toEqual([1, 777]);
            ask(POST, port, 1, 2, 3);
            const { count, key, overlapped } = outputs();
            expect(ask(GET, port, count, key, overlapped, 0)).toEqual([1, 777]);
            expect([rig.memory.u32(count), ...halves(key), ...halves(overlapped)])
                .toEqual(wide ? [0xfffffffe, 0xfffffffd, NONE, 0xfffffffc, NONE] : [0xfffffffe, 0xfffffffd, 0xfffffffc]);
            expect(get()).toEqual([1, 777, 1, 2, 3]);
            expect(get()).toEqual(FAILED(258));
        });

        test("only a port is one", () => {
            const event = rig.call("CreateEventA", 0, 0, 0, 0);
            for (const handle of [0, 0x7770, event]) {
                expect([handle, ask(POST, handle, 1, 2, 3), get(handle)]).toEqual([handle, [0, 6], FAILED(6)]);
            }
        });

        test("a handle without the right to change the port is of no use", () => {
            const reader = copy(port, 1, 0), writer = copy(port, 2, 0);
            expect(ask(POST, reader, 1, 2, 3)).toEqual([0, 5]);
            expect(ask(PORT, open("a.bin"), reader, 0, 0)).toEqual([0, 5]);
            expect(ask(POST, writer, 1, 2, 3)).toEqual([1, 777]);
            expect(get(reader)).toEqual(FAILED(5));
            expect(get(writer)).toEqual([1, 777, 1, 2, 3]);
        });

        test("a packet stays when there is no place for its key", () => {
            rig.call(POST, port, 1, 2, 3);
            const { count, key, overlapped, read } = outputs();
            expect(ask(GET, port, count, 0, overlapped, 0)).toEqual([0, 998]);
            expect(read()).toEqual([NOTHING, NOTHING, 0]);
            expect(ask(GET, port, 0, key, overlapped, 0)).toEqual([1, 777]);
            expect(read()).toEqual([NOTHING, 2, 3]);
        });

        test("the thread that has come last gets the first packet", async () => {
            const waiters = [await waiting(), await waiting(copy(port)), await waiting()];
            for (const [i, taken] of [[1, 2], [2, 1], [3, 0]] as const) {
                rig.call(POST, port, i, i * 16, i * 256);
                expect(await waiters[taken]!.taken()).toEqual([1, i, i * 16, i * 256]);
            }
            rig.call(POST, port, 4, 5, 6);
            expect(get()).toEqual([1, 777, 4, 5, 6]);
        });

        // An AMD64 program has no way yet to end another thread.
        if (!wide) test("a packet is not lost on a thread that is gone", async () => {
            const [patient, killed] = [await waiting(), await waiting()];
            rig.endThread(killed.peer.id);
            rig.call(POST, port, 1, 2, 3);
            expect(await patient.taken()).toEqual([1, 1, 2, 3]);
        });

        test("a wait ends with its time or with the port", async () => {
            const { count, key, overlapped, read } = outputs();
            expect(await rig.finish(GET, port, count, key, overlapped, 5)).toEqual({ result: 0, error: 258 });
            expect(read()).toEqual([NOTHING, NOTHING, 0]);
            const second = copy(port), late = rig.finish(GET, port, count, key, overlapped, FOREVER);
            await rig.settle();
            rig.call("CloseHandle", port);
            await rig.settle();
            rig.call(POST, second, 1, 2, 3);
            expect((await late).result).toBe(1);
            const last = rig.finish(GET, second, count, key, overlapped, FOREVER);
            await rig.settle();
            rig.call("CloseHandle", second);
            expect(await last).toEqual({ result: 0, error: 735 });
        });

        test("a waiting thread gets the error of its request, and nobody else does", async () => {
            const file = open("a.bin"), { count, key, overlapped, read } = outputs();
            rig.call(PORT, file, port, 7, 0);
            const late = rig.finish(GET, port, count, key, overlapped, FOREVER);
            await rig.settle();
            rig.kernel.setLastError(777);
            end(file, 0, 0x180, CANCELLED);
            expect(await late).toEqual({ result: 0, error: 995 });
            expect([...read(), rig.lastError()]).toEqual([0, 7, 0x180, 777]);
        });

        test("a request that has failed gives its packet and its error", () => {
            const file = open("a.bin");
            rig.call(PORT, file, port, 7, 0);
            for (const [status, result, error] of [
                [0x10b, 1, 777], [AT_END, 0, 38], [0x80000005, 0, 234], [0xc000020d, 0, 64], [0xc0000241, 0, 1236], [0xc0012746, 0, 10054],
            ] as const) {
                end(file, 3, 0x180, status);
                expect([status, get()]).toEqual([status, [result, error, 3, 7, 0x180]]);
            }
        });

        test("the program hears of a request when a thread takes its packet", async () => {
            const file = open("a.bin"), heard: string[] = [];
            rig.call(PORT, file, port, 7, 0);
            end(file, 3, 0x180, 0, false, () => heard.push("queued"));
            expect(heard).toEqual([]);
            expect(get()[0]).toBe(1);
            const { taken } = await waiting();
            end(file, 3, 0x180, 0, false, () => heard.push("waiting"));
            expect(await taken()).toEqual([1, 3, 7, 0x180]);
            expect(heard).toEqual(["queued", "waiting"]);
        });

        describe("reading a file", () => {
            const asked = (offset: number, event = 0): number => {
                const at = OVERLAPPED[rig.memory.pointerSize], address = rig.data(at.size);
                rig.memory.setU32(address + at.offset, offset);
                rig.memory.setU32(address + at.offsetHigh, 0);
                rig.memory.setPointer(address + at.event, event);
                return address;
            };
            let file: number, buffer: number;
            const read = (overlapped: number, handle = file) => ask("ReadFile", handle, buffer, 4, 0, overlapped);
            beforeEach(async () => {
                buffer = rig.data(8);
                const warm = open("a.bin", 0);
                await rig.finish("ReadFile", warm, buffer, 4, rig.data(4), 0);
                file = open("a.bin");
                rig.call(PORT, file, port, 7, 0);
            });

            test("posts a packet for each success, unless the event forbids it", () => {
                const event = rig.call("CreateEventA", 0, 1, 0, 0), first = asked(0), second = asked(3, event);
                expect([read(asked(2, event + 1))[0], read(asked(50))]).toEqual([1, [0, 38]]);
                expect(get()).toEqual(FAILED(258));
                expect([read(first), read(second, copy(file))]).toEqual([[1, 777], [1, 777]]);
                expect(rig.call("WaitForSingleObject", event, 0)).toBe(0);
                expect([get(), get(), get()]).toEqual([[1, 777, 4, 7, first], [1, 777, 3, 7, second], FAILED(258)]);
            });

            test("posts none when the program has asked for that", () => {
                const modes = (handle: number, flags: number) => ask("SetFileCompletionNotificationModes", handle, flags);
                const synchronous = open("a.bin", 0), event = rig.call("CreateEventA", 0, 0, 0, 0);
                for (const [handle, flags, answer] of [
                    [0x7770, 1, [0, 6]], [event, 1, [0, 6]], [synchronous, 1, [0, 87]], [synchronous, 2, [0, 87]], [synchronous, 0, [1, 777]],
                    [file, 4, [0, 87]], [file, 8, [0, 87]], [file, 0, [1, 777]], [file, 2, [1, 777]],
                ] as const) expect([handle, flags, modes(handle, flags)]).toEqual([handle, flags, [...answer]]);
                read(asked(0));
                expect(get()[0]).toBe(1);

                expect([modes(copy(file), 1), modes(file, 0)]).toEqual([[1, 777], [1, 777]]);
                expect(read(asked(0))[0]).toBe(1);
                expect(get()).toEqual(FAILED(258));
                // One that the call has left pending, or that has failed, has no other way to tell.
                end(file, 1, 0x180);
                end(file, 2, 0x180, 0x80000005, true);
                expect([get(), get()]).toEqual([[1, 777, 1, 7, 0x180], [0, 234, 2, 7, 0x180]]);

                const early = open("a.bin");
                modes(early, 1);
                rig.call(PORT, early, port, 8, 0);
                read(asked(0), early);
                expect(get()).toEqual(FAILED(258));
            });

            test("posts its packet also when the file is closed meanwhile", async () => {
                const overlapped = asked(0), slow = spyOn(files, "readIntoSync").mockReturnValue(null);
                const reader = await rig.peer("ReadFile", file, buffer, 4, 0, overlapped);
                rig.call("CloseHandle", file);
                slow.mockRestore();
                while (await reader.result() === undefined) await new Promise(resolve => setTimeout(resolve, 0));
                expect(get()).toEqual([1, 777, 4, 7, overlapped]);
                expect(rig.handles.ports.inUse).toBe(false);
            });
        });

        test("several packets at once", async () => {
            const size = wide ? 32 : 16, p = rig.memory.pointerSize, entries = rig.data(4 * size), removed = rig.data(4);
            const entry = (i: number) => [...halves(entries + i * size), ...halves(entries + i * size + p), ...halves(entries + i * size + 2 * p), ...halves(entries + i * size + 3 * p)];
            const word = (value: number) => wide ? [value, 0] : [value];
            const many = (most: number, from = port) => {
                rig.memory.setU32(removed, 9);
                return [...ask(GET_MANY, from, entries, most, removed, 0, 0), rig.memory.u32(removed)];
            };
            for (let i = 1; i < 6; ++i) rig.call(POST, port, i, i * 16, i * 256);
            expect(many(2)).toEqual([1, 777, 2]);
            expect([entry(0), entry(1)]).toEqual([[...word(16), ...word(256), ...word(0), ...word(1)], [...word(32), ...word(512), ...word(0), ...word(2)]]);
            expect(many(4)).toEqual([1, 777, 3]);
            expect(many(4)).toEqual([0, 258, 0]);
            expect(many(0)).toEqual([0, 87, 9]);
            expect(many(1, 0x7770)).toEqual([0, 6, 9]);
            expect([ask(GET_MANY, port, 0, 1, removed, 0, 0), ask(GET_MANY, port, entries, 1, 0, 0, 0)]).toEqual([[0, 87], [0, 87]]);

            const file = open("a.bin");
            rig.call(PORT, file, port, 7, 0);
            end(file, 0, 0x180, CANCELLED);
            expect(many(4)).toEqual([1, 777, 1]);
            expect(entry(0)).toEqual([...word(7), ...word(0x180), ...word(CANCELLED), ...word(0)]);

            const late = rig.finish(GET_MANY, port, entries, 4, removed, FOREVER, 0);
            await rig.settle();
            rig.call(POST, port, 8, 9, 10);
            expect(await late).toMatchObject({ result: 1 });
            expect([rig.memory.u32(removed), ...entry(0)]).toEqual([1, ...word(9), ...word(10), ...word(0), ...word(8)]);
            const last = rig.finish(GET_MANY, port, entries, 4, removed, FOREVER, 0);
            await rig.settle();
            rig.call("CloseHandle", port);
            expect([await last, rig.memory.u32(removed)]).toEqual([{ result: 0, error: 735 }, 0]);
        });

        test("a socket has one port for as long as one of its descriptors is open", () => {
            rig.call("WSAStartup", 0x0202, rig.data(512));
            const { ports } = rig.handles, socket = rig.call("socket", 2, 2, 17);
            expect(ask(PORT, socket, port, 7, 0)).toEqual([port, 777]);
            expect(ask(PORT, socket, 0, 7, 0)).toEqual([0, 87]);
            end(socket, 3, 0x180);
            expect(get()).toEqual([1, 777, 3, 7, 0x180]);
            expect(ports.inUse).toBe(true);
            rig.call("closesocket", socket);
            expect(ports.inUse).toBe(false);
            expect(ask(PORT, socket, port, 7, 0)).toEqual([0, 6]);
            const synchronous = rig.call("socket", 2, 2, 17);
            rig.sockets.get(synchronous).overlapped = false;
            expect(ask(PORT, synchronous, port, 7, 0)).toEqual([0, 87]);
        });

        test("the end of the program ends the waits without a word", async () => {
            const { count, key, overlapped, read } = outputs(), waiter = await rig.peer(GET, port, count, key, overlapped, FOREVER);
            rig.handles.ports.clear();
            expect(await waiter.result()).toBe(0);
            expect(read()).toEqual([NOTHING, NOTHING, 0]);
        });
    });
});
