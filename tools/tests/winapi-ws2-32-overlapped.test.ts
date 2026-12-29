/**
 * Overlapped socket calls for both ABIs. What the program finds in its OVERLAPPED, and when, is that of Windows 11.
 * https://learn.microsoft.com/en-us/windows/win32/winsock/overlapped-i-o-and-event-objects-2
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { WSA } from "../../src/worker/modules/wsa-network";
import type { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import { OVERLAPPED } from "../../src/worker/winapi/kernel32/overlapped";
import { installFakeOpfs } from "./fixtures/fake-opfs";
import { guestRigs, type GuestRig } from "./helpers/both-abis";
import { mountShipped } from "./helpers/shipped-files";

const INET = 2, STREAM = 1, DATAGRAM = 2, MSG_WAITALL = 8;
const FAILED = 0xffffffff, NOTHING = 0xa5a5a5a5;
const PENDING = 0x103, CANCELLED = 0xc0000120, INCOMPLETE = 996, IO_PENDING = 997;
const LOOPBACK = [127, 0, 0, 1];
const GET_INTERFACES = 0x4004747f, UDP_CONNRESET = 0x9800000c, GET_EXTENSION = 0xc8000006;
/** What an OVERLAPPED holds before it is used. */
const OLD_STATUS = 0x1234, OLD_COUNT = 0x5678;

const EXTENSIONS = {
    TransmitFile: [0xf0, 0x7d, 0x36, 0xb5, 0xac, 0xcb, 0xcf, 0x11, 0x95, 0xca, 0x00, 0x80, 0x5f, 0x48, 0xa1, 0x92],
    AcceptEx: [0xf1, 0x7d, 0x36, 0xb5, 0xac, 0xcb, 0xcf, 0x11, 0x95, 0xca, 0x00, 0x80, 0x5f, 0x48, 0xa1, 0x92],
    GetAcceptExSockaddrs: [0xf2, 0x7d, 0x36, 0xb5, 0xac, 0xcb, 0xcf, 0x11, 0x95, 0xca, 0x00, 0x80, 0x5f, 0x48, 0xa1, 0x92],
    ConnectEx: [0xb9, 0x07, 0xa2, 0x25, 0xf3, 0xdd, 0x60, 0x46, 0x8e, 0xe9, 0x76, 0xe5, 0x8c, 0x74, 0x06, 0x3e],
    DisconnectEx: [0x11, 0x2e, 0xda, 0x7f, 0x30, 0x86, 0x6f, 0x43, 0xa0, 0x31, 0xf5, 0x36, 0xa6, 0xee, 0xc1, 0x57],
};

describe("overlapped socket calls", () => {
    const { navigator } = globalThis;
    let games = 0, files: VirtualFileSystem;
    beforeEach(async () => {
        installFakeOpfs();
        files = await mountShipped("test:winapi-overlapped-" + ++games, { "a.txt": [..."0123456789"].map(char => char.charCodeAt(0)) });
    });
    afterAll(() => { (globalThis as unknown as { navigator: unknown }).navigator = navigator; });

    describe.each(guestRigs())("%s", (abi, create) => {
        let rig: GuestRig, at: (typeof OVERLAPPED)[4 | 8];
        beforeEach(() => {
            rig = create(files);
            at = OVERLAPPED[rig.memory.pointerSize];
            expect(rig.call("WSAStartup", 0x202, rig.data(408))).toBe(0);
        });

        /** What a call returns, and the last error if it has set one. */
        const answer = (name: string | number, ...args: number[]): [result: number, error: number | undefined] => {
            rig.kernel.setLastError(777);
            const result = typeof name === "string" ? rig.call(name, ...args) : rig.enter(name, ...args), error = rig.lastError();
            return [result, error === 777 ? undefined : error];
        };
        const text = (value: string) => rig.data(Buffer.from(value, "latin1"));
        const read = (at: number, length: number) => Buffer.from(rig.memory.bytes(at, length)).toString("latin1");
        const number = (value: number) => {
            const at = rig.data(4);
            rig.memory.setU32(at, value);
            return at;
        };
        const nameOf = (port: number) => rig.data([INET, 0, port >> 8, port & 255, ...LOOPBACK, 0, 0, 0, 0, 0, 0, 0, 0]);
        const bound = (type: number) => {
            const socket = rig.call("socket", INET, type, 0), name = nameOf(0);
            expect(rig.call("bind", socket, name, 16)).toBe(0);
            expect(rig.call("getsockname", socket, name, number(16))).toBe(0);
            return { socket, name };
        };
        const listening = () => {
            const { socket: listener, name } = bound(STREAM);
            expect(rig.call("listen", listener, 5)).toBe(0);
            return { listener, name };
        };
        const connected = () => {
            const { listener, name } = listening(), client = rig.call("socket", INET, STREAM, 0);
            expect(rig.call("connect", client, name, 16)).toBe(0);
            return { client, server: rig.call("accept", listener, 0, 0) };
        };

        const event = () => rig.call("CreateEventA", 0, 1, 1, 0);
        const isSet = (event: number) => rig.call("WaitForSingleObject", event, 0) === 0;
        const overlapped = (event = 0) => {
            const { memory } = rig, address = rig.data(at.size);
            memory.setPointer(address + at.internal, OLD_STATUS);
            memory.setPointer(address + at.internalHigh, OLD_COUNT);
            memory.setPointer(address + at.event, event);
            return address;
        };
        /** Status and count of a request. */
        const stateOf = (overlapped: number) => [rig.memory.u32(overlapped + at.internal), rig.memory.u32(overlapped + at.internalHigh)];
        /** What WSAGetOverlappedResult says at once: its result, the last error, count and flags. */
        const resultOf = (socket: number, overlapped: number) => {
            const count = number(NOTHING), flags = number(NOTHING);
            return [...answer("WSAGetOverlappedResult", socket, overlapped, count, 0, flags), rig.memory.u32(count), rig.memory.u32(flags)];
        };
        const buffers = (...parts: [address: number, length: number][]) => {
            const { memory } = rig, size = 2 * memory.pointerSize, array = rig.data(parts.length * size);
            parts.forEach(([address, length], i) => {
                memory.setU32(array + i * size, length);
                memory.setPointer(array + i * size + memory.pointerSize, address);
            });
            return array;
        };
        /** WSARecv into a buffer of its own. */
        const receive = (socket: number, { length = 8, event = 0, request = overlapped(event), routine = 0, flags: given = 0 } = {}) => {
            const buffer = rig.data(length), count = number(NOTHING), flags = number(given);
            const said = answer("WSARecv", socket, buffers([buffer, length]), 1, count, flags, request, routine);
            return { said, request, buffer, count: () => rig.memory.u32(count) };
        };
        const send = (socket: number, value: string) => {
            const count = number(NOTHING), request = overlapped();
            return { said: answer("WSASend", socket, buffers([text(value), value.length]), 1, count, 0, request, 0), request, count: () => rig.memory.u32(count) };
        };

        const port = () => rig.call("CreateIoCompletionPort", -1, 0, 0, 0);
        const bind = (socket: number, to = port()) => {
            expect(rig.call("CreateIoCompletionPort", socket, to, 7, 0)).toBe(to);
            return to;
        };
        /** What GetQueuedCompletionStatus says at once: its result, the last error, bytes and OVERLAPPED. */
        const take = (port: number) => {
            const count = number(NOTHING), key = rig.data(8), request = rig.data(8);
            return [...answer("GetQueuedCompletionStatus", port, count, key, request, 0), rig.memory.u32(count), rig.memory.u32(request)];
        };
        const EMPTY = [0, 258, NOTHING, 0];

        const extension = (name: keyof typeof EXTENSIONS) => {
            const { pointerSize } = rig.memory, address = rig.data(8), size = number(0);
            expect(answer("WSAIoctl", bound(STREAM).socket, GET_EXTENSION, rig.data(EXTENSIONS[name]), 16, address, pointerSize, size, 0, 0)).toEqual([0, 0]);
            expect(rig.memory.u32(size)).toBe(pointerSize);
            return rig.memory.pointer(address);
        };

        test("a request waits for its data, and the event tells when it is there", async () => {
            const { client, server } = connected(), done = event();
            const { said, request, buffer, count } = receive(server, { event: done });
            expect(said).toEqual([FAILED, IO_PENDING]);
            expect(stateOf(request)).toEqual([PENDING, OLD_COUNT]);
            expect([isSet(done), count()]).toEqual([false, NOTHING]);
            expect(resultOf(server, request)).toEqual([0, INCOMPLETE, NOTHING, NOTHING]);
            rig.call("send", client, text("hello"), 5, 0);
            await rig.settle();
            expect(stateOf(request)).toEqual([0, 5]);
            expect([read(buffer, 5), isSet(done), count()]).toEqual(["hello", true, NOTHING]);
            expect(resultOf(server, request)).toEqual([1, 0, 5, 0]);
        });

        test("what can be done at once is over when the call returns", () => {
            const { client, server } = connected(), done = event();
            const sent = send(client, "hello");
            expect([sent.said, sent.count(), stateOf(sent.request)]).toEqual([[0, 0], 5, [0, 5]]);
            const got = receive(server, { event: done });
            expect([got.said, got.count(), stateOf(got.request), isSet(done)]).toEqual([[0, 0], 5, [0, 5], true]);
            expect(read(got.buffer, 5)).toBe("hello");
        });

        test("data comes from several buffers and goes to several", () => {
            const { client, server } = connected(), first = rig.data(2), second = rig.data(8), count = number(0);
            expect(answer("WSASend", client, buffers([text("ab"), 2], [0, 0], [text("cde"), 3]), 3, count, 0, 0, 0)).toEqual([0, 0]);
            expect(rig.memory.u32(count)).toBe(5);
            expect(answer("WSARecv", server, buffers([first, 2], [second, 8]), 2, count, number(0), 0, 0)).toEqual([0, 0]);
            expect([rig.memory.u32(count), read(first, 2), read(second, 3)]).toEqual([5, "ab", "cde"]);
        });

        test("requests end in the order in which they were made", async () => {
            const { client, server } = connected(), first = receive(server, { length: 2 }), second = receive(server, { length: 2 });
            rig.call("send", client, text("abc"), 3, 0);
            await rig.settle();
            expect([read(first.buffer, 2), read(second.buffer, 1)]).toEqual(["ab", "c"]);
            expect([stateOf(first.request), stateOf(second.request)]).toEqual([[0, 2], [0, 1]]);
        });

        test("a request for all of its bytes keeps the next one waiting", async () => {
            const { client, server } = connected(), all = receive(server, { length: 4, flags: MSG_WAITALL }), next = receive(server);
            rig.call("send", client, text("abc"), 3, 0);
            await rig.settle();
            expect([stateOf(all.request), stateOf(next.request)]).toEqual([[PENDING, OLD_COUNT], [PENDING, OLD_COUNT]]);
            rig.call("send", client, text("de"), 2, 0);
            await rig.settle();
            expect([stateOf(all.request), stateOf(next.request)]).toEqual([[0, 4], [0, 1]]);
            expect([read(all.buffer, 4), read(next.buffer, 1)]).toEqual(["abcd", "e"]);
        });

        test("a thread can wait for the result of one request", async () => {
            const { client, server } = connected(), { request } = receive(server), count = number(NOTHING);
            const waiter = await rig.peer("WSAGetOverlappedResult", server, request, count, 1, number(0));
            expect(await waiter.result()).toBeUndefined();
            rig.call("send", client, text("abc"), 3, 0);
            expect(await waiter.result()).toBe(1);
            expect(rig.memory.u32(count)).toBe(3);
        });

        test("a call that fails has made no request", () => {
            const listener = listening().listener, idle = rig.call("socket", INET, STREAM, 0), done = event(), completions = bind(idle);
            const { said, request, count } = receive(idle, { event: done });
            expect(said).toEqual([FAILED, WSA.ENOTCONN]);
            expect([stateOf(request), count(), isSet(done)]).toEqual([[PENDING, OLD_COUNT], NOTHING, false]);
            expect(resultOf(idle, request)).toEqual([0, INCOMPLETE, NOTHING, NOTHING]);
            expect(send(idle, "x").said).toEqual([FAILED, WSA.ENOTCONN]);
            expect(send(listener, "x").said).toEqual([FAILED, WSA.ENOTCONN]);
            expect(take(completions)).toEqual(EMPTY);
        });

        test("what the program cannot use", () => {
            const { server } = connected(), { request } = receive(server), one = number(0);
            for (const args of [[server, 0, one, 0, one], [server, request, 0, 0, one], [server, request, one, 0, 0]]) {
                expect(answer("WSAGetOverlappedResult", ...args)).toEqual([0, WSA.EFAULT]);
            }
            expect(answer("WSAGetOverlappedResult", 0x7770, request, one, 0, one)).toEqual([0, WSA.ENOTSOCK]);
            const list = buffers([rig.data(8), 8]);
            for (const [args, error] of [
                [[0x7770, list, 1, one, one, 0, 0], WSA.ENOTSOCK], [[server, 0, 1, one, one, 0, 0], WSA.EFAULT], [[server, list, 0, one, one, 0, 0], WSA.EINVAL],
                [[server, list, 1, 0, one, 0, 0], WSA.EFAULT], [[server, list, 1, one, 0, 0, 0], WSA.EFAULT], [[server, buffers([0, 8]), 1, one, one, 0, 0], WSA.EFAULT],
            ] as const) expect([args, answer("WSARecv", ...args)]).toEqual([args, [FAILED, error]]);
        });

        test("a datagram that is too long ends its request with a warning", async () => {
            const receiver = bound(DATAGRAM), sender = bound(DATAGRAM), early = receive(receiver.socket, { length: 4 });
            const post = () => answer("WSASendTo", sender.socket, buffers([text("datagram"), 8]), 1, number(0), 0, receiver.name, 16, overlapped(), 0);
            expect(post()).toEqual([0, 0]);
            await rig.settle();
            expect(post()).toEqual([0, 0]);
            const late = receive(receiver.socket, { length: 4 });
            expect([late.said, late.count()]).toEqual([[FAILED, IO_PENDING], NOTHING]);
            await rig.settle();
            for (const { request, buffer } of [early, late]) {
                expect([stateOf(request), read(buffer, 4)]).toEqual([[0x80000005, 4], "data"]);
                expect(resultOf(receiver.socket, request)).toEqual([0, WSA.EMSGSIZE, 4, NOTHING]);
            }
        });

        test("WSARecvFrom tells who has sent the datagram", async () => {
            const receiver = bound(DATAGRAM), sender = bound(DATAGRAM), buffer = rig.data(8), from = rig.data(16), length = number(16), request = overlapped();
            expect(answer("WSARecvFrom", receiver.socket, buffers([buffer, 8]), 1, 0, number(0), from, length, request, 0)).toEqual([FAILED, IO_PENDING]);
            rig.call("sendto", sender.socket, text("abc"), 3, 0, receiver.name, 16);
            await rig.settle();
            expect([stateOf(request), read(buffer, 3), rig.memory.u32(length)]).toEqual([[0, 3], "abc", 16]);
            expect(rig.memory.bytes(from, 16)).toEqual(rig.memory.bytes(sender.name, 16));
        });

        test("nobody listens at the port of a datagram", async () => {
            const { socket } = bound(DATAGRAM), closed = bound(DATAGRAM), completions = bind(socket), done = event();
            rig.call("closesocket", closed.socket);
            const { request } = receive(socket, { event: done });
            expect(rig.call("sendto", socket, text("x"), 1, 0, closed.name, 16)).toBe(1);
            await rig.settle();
            expect([stateOf(request), isSet(done)]).toEqual([[0xc000023f, 0], true]);
            expect(resultOf(socket, request)).toEqual([0, WSA.ECONNRESET, 0, NOTHING]);
            expect(take(completions)).toEqual([0, 1234, 0, request]);
        });

        test("a socket that is closed ends its requests", async () => {
            const { server } = connected(), { socket } = bound(DATAGRAM), completions = bind(server);
            const broken = receive(server, { event: event() }), cancelled = receive(socket, { event: event() });
            for (const each of [server, socket]) expect(rig.call("closesocket", each)).toBe(0);
            await rig.settle();
            expect(stateOf(broken.request)).toEqual([0xc0000241, 0]);
            expect(stateOf(cancelled.request)).toEqual([CANCELLED, 0]);
            expect(take(completions)).toEqual([0, 1236, 0, broken.request]);
            expect(resultOf(server, broken.request)).toEqual([0, WSA.ENOTSOCK, NOTHING, NOTHING]);
            const { sockets } = rig, other = connected().server;
            expect(sockets.isValid(other)).toBe(true);
            expect(resultOf(other, broken.request)).toEqual([0, WSA.ECONNABORTED, 0, NOTHING]);
            expect(resultOf(other, cancelled.request)).toEqual([0, 995, 0, NOTHING]);
        });

        describe("a socket with a completion port", () => {
            test("gets a packet for everything that is done, also when the call has said so", async () => {
                const { client, server } = connected(), completions = bind(client);
                bind(server, completions);
                const sent = send(client, "hello"), got = receive(server);
                expect([sent.said, got.said, stateOf(sent.request), stateOf(got.request)]).toEqual([[0, 0], [0, 0], [0, 5], [0, 5]]);
                expect(take(completions)).toEqual([1, undefined, 5, sent.request]);
                expect(take(completions)).toEqual([1, undefined, 5, got.request]);
                expect(take(completions)).toEqual(EMPTY);
            });

            test("shows how a request has ended when the packet is taken", async () => {
                const { client, server } = connected(), completions = bind(server), { request, buffer } = receive(server), count = number(NOTHING);
                const waiter = await rig.peer("WSAGetOverlappedResult", server, request, count, 1, number(0));
                rig.call("send", client, text("hello"), 5, 0);
                await rig.settle();
                expect([stateOf(request), read(buffer, 5)]).toEqual([[PENDING, OLD_COUNT], "hello"]);
                expect(resultOf(server, request)).toEqual([0, INCOMPLETE, NOTHING, NOTHING]);
                expect(await waiter.result()).toBeUndefined();
                expect(take(completions)).toEqual([1, undefined, 5, request]);
                expect(stateOf(request)).toEqual([0, 5]);
                expect(await waiter.result()).toBe(1);
                expect(rig.memory.u32(count)).toBe(5);
            });

            test("shows it at once to a program that has an event too, and posts nothing when that is tagged", async () => {
                const { client, server } = connected(), completions = bind(server), [first, second] = [event(), event()];
                const both = receive(server, { length: 2, event: first }), quiet = receive(server, { length: 2, event: second | 1 });
                rig.call("send", client, text("abcd"), 4, 0);
                await rig.settle();
                expect([stateOf(both.request), stateOf(quiet.request), isSet(first), isSet(second)]).toEqual([[0, 2], [0, 2], true, true]);
                expect(take(completions)).toEqual([1, undefined, 2, both.request]);
                expect(take(completions)).toEqual(EMPTY);
            });

            test("takes the same OVERLAPPED again only when the packet is taken", async () => {
                const { client, server } = connected(), completions = bind(server), { request } = receive(server);
                expect(receive(server, { request }).said).toEqual([FAILED, WSA.EINVAL]);
                rig.call("send", client, text("abc"), 3, 0);
                await rig.settle();
                expect(receive(server, { request }).said).toEqual([FAILED, IO_PENDING]);
                expect(take(completions)).toEqual([1, undefined, 3, request]);
                rig.call("send", client, text("de"), 2, 0);
                await rig.settle();
                expect(take(completions)).toEqual([1, undefined, 2, request]);
                expect(stateOf(request)).toEqual([0, 2]);
            });
        });

        test("a socket that is not made for it lets the thread wait", async () => {
            const { client, server } = connected();
            rig.sockets.get(server).overlapped = false;
            const buffer = rig.data(8), count = number(NOTHING), request = overlapped();
            const reader = await rig.peer("WSARecv", server, buffers([buffer, 8]), 1, count, number(0), request, 0);
            expect([await reader.result(), stateOf(request)]).toEqual([undefined, [PENDING, OLD_COUNT]]);
            rig.call("send", client, text("abc"), 3, 0);
            expect(await reader.result()).toBe(0);
            expect([rig.memory.u32(count), stateOf(request), read(buffer, 3)]).toEqual([3, [0, 3], "abc"]);
        });

        describe("extension functions", () => {
            test("are known by their GUID", () => {
                const names = Object.keys(EXTENSIONS) as (keyof typeof EXTENSIONS)[], addresses = names.map(extension);
                expect(new Set(addresses).size).toBe(names.length);
                expect(addresses.every(address => address > 0)).toBe(true);
                const unknown = rig.data([...EXTENSIONS.ConnectEx.slice(0, 15), 0]), { socket } = bound(STREAM), { pointerSize } = rig.memory;
                expect(answer("WSAIoctl", socket, GET_EXTENSION, unknown, 16, rig.data(8), pointerSize, number(0), 0, 0)).toEqual([FAILED, WSA.EINVAL]);
                expect(answer("WSAIoctl", socket, GET_EXTENSION, unknown, 16, rig.data(8), pointerSize - 1, number(0), 0, 0)).toEqual([FAILED, WSA.EFAULT]);
            });

            test("AcceptEx and ConnectEx make a connection with its first data", async () => {
                const { listener, name } = listening(), accepted = rig.call("socket", INET, STREAM, 0), { socket: client, name: own } = bound(STREAM);
                const block = rig.data(8 + 64), accepting = overlapped(), connecting = overlapped(), [accept, connect] = [extension("AcceptEx"), extension("ConnectEx")];
                expect(answer(accept, listener, accepted, block, 8, 32, 32, number(0), accepting)).toEqual([0, IO_PENDING]);
                expect(answer(connect, client, name, 16, text("hello"), 5, number(0), connecting)).toEqual([0, IO_PENDING]);
                expect(stateOf(accepting)).toEqual([PENDING, OLD_COUNT]);
                await rig.settle();
                expect([stateOf(accepting), stateOf(connecting), read(block, 5)]).toEqual([[0, 5], [0, 5], "hello"]);
                const places = [0, 0, 0, 0].map(() => rig.data(8));
                rig.enter(extension("GetAcceptExSockaddrs"), block, 8, 32, 32, ...places);
                const [local, localLength, remote, remoteLength] = places as [number, number, number, number];
                expect([rig.memory.u32(localLength), rig.memory.u32(remoteLength)]).toEqual([16, 16]);
                expect(rig.memory.bytes(rig.memory.pointer(local), 16)).toEqual(rig.memory.bytes(name, 16));
                expect(rig.memory.bytes(rig.memory.pointer(remote), 16)).toEqual(rig.memory.bytes(own, 16));
                expect(answer("send", accepted, text("back"), 4, 0)).toEqual([4, 0]);
                expect(rig.call("recv", client, rig.data(8), 8, 0)).toBe(4);
            });

            test("a client that sends nothing keeps only its own AcceptEx waiting", async () => {
                const { listener, name } = listening(), accept = extension("AcceptEx");
                const accepting = [0, 1].map(() => {
                    const target = rig.call("socket", INET, STREAM, 0), block = rig.data(8 + 64), request = overlapped();
                    expect(answer(accept, listener, target, block, 8, 32, 32, 0, request)).toEqual([0, IO_PENDING]);
                    return { target, block, request };
                });
                const clients = [0, 1].map(() => {
                    const client = rig.call("socket", INET, STREAM, 0);
                    expect(rig.call("connect", client, name, 16)).toBe(0);
                    return client;
                });
                rig.call("send", clients[1]!, text("two"), 3, 0);
                await rig.settle();
                expect(accepting.map(({ request }) => stateOf(request))).toEqual([[PENDING, OLD_COUNT], [0, 3]]);
                rig.call("send", clients[0]!, text("first"), 5, 0);
                await rig.settle();
                expect([stateOf(accepting[0]!.request), read(accepting[0]!.block, 5)]).toEqual([[0, 5], "first"]);
            });

            test("the packet tells how a call has ended that is over at once", async () => {
                const { name } = listening(), { socket } = bound(STREAM), completions = bind(socket), request = overlapped();
                expect(answer(extension("ConnectEx"), socket, name, 16, 0, 0, 0, request)).toEqual([0, IO_PENDING]);
                await rig.settle();
                expect(stateOf(request)).toEqual([PENDING, OLD_COUNT]);
                expect(take(completions)).toEqual([1, undefined, 0, request]);
                expect(stateOf(request)).toEqual([0, 0]);
            });

            test("ConnectEx needs a bound socket, and learns later that nobody listens", async () => {
                const { name } = bound(STREAM), { socket } = bound(STREAM), connect = extension("ConnectEx"), request = overlapped();
                expect(answer(connect, rig.call("socket", INET, STREAM, 0), name, 16, 0, 0, 0, request)).toEqual([0, WSA.EINVAL]);
                expect(stateOf(request)).toEqual([OLD_STATUS, OLD_COUNT]);
                expect(answer(connect, socket, name, 16, 0, 0, 0, request)).toEqual([0, IO_PENDING]);
                await rig.settle();
                expect(stateOf(request)).toEqual([0xc0000236, 0]);
                expect(resultOf(socket, request)).toEqual([0, WSA.ECONNREFUSED, 0, NOTHING]);
            });

            test("DisconnectEx waits for the other side", async () => {
                const { client, server } = connected(), disconnect = extension("DisconnectEx"), request = overlapped();
                expect(answer(disconnect, bound(STREAM).socket, request, 0, 0)).toEqual([0, WSA.ENOTCONN]);
                expect(answer(disconnect, client, request, 0, 0)).toEqual([0, IO_PENDING]);
                expect(rig.call("recv", server, rig.data(4), 4, 0)).toBe(0);
                rig.call("closesocket", server);
                await rig.settle();
                expect(stateOf(request)).toEqual([0, 0]);
            });

            test("TransmitFile sends a part of a file between two buffers", async () => {
                const { client, server } = connected(), transmit = extension("TransmitFile"), { memory } = rig, { pointerSize } = memory;
                const file = rig.call("CreateFileA", text("a.txt\0"), 0x80000000, 7, 0, 3, 0, 0), around = rig.data(4 * pointerSize), request = overlapped();
                memory.setPointer(around, text("<"));
                memory.setU32(around + pointerSize, 1);
                memory.setPointer(around + 2 * pointerSize, text(">"));
                memory.setU32(around + 3 * pointerSize, 1);
                memory.setU32(request + at.offset, 3);
                memory.setU32(request + at.offsetHigh, 0);
                expect(answer(transmit, client, file, 4, 0, request, around, 0)).toEqual([0, IO_PENDING]);
                // The storage answers in turns of its own.
                while (stateOf(request)[0] === PENDING) await new Promise(resolve => setTimeout(resolve, 0));
                const buffer = rig.data(16);
                expect(stateOf(request)).toEqual([0, 6]);
                expect(rig.call("recv", server, buffer, 16, 0)).toBe(6);
                expect(read(buffer, 6)).toBe("<3456>");
                expect(answer(transmit, client, 0x7770, 0, 0, request, 0, 0)).toEqual([0, 6]);
            });

            test("mswsock.dll has some of them too", () => {
                expect(rig.call("AcceptEx", 0x7770, 0x7770, 0, 0, 32, 32, 0, overlapped())).toBe(0);
                expect(rig.lastError()).toBe(WSA.ENOTSOCK);
            });
        });

        test("the list of interfaces comes later, and its beginning when there is no room for all", async () => {
            const { socket } = bound(DATAGRAM), list = rig.data(4096), all = overlapped(), some = overlapped(), count = number(NOTHING);
            const ask = (length: number, request: number) => answer("WSAIoctl", socket, GET_INTERFACES, 0, 0, list, length, count, request, 0);
            expect(ask(4096, all)).toEqual([FAILED, IO_PENDING]);
            expect([stateOf(all), rig.memory.u32(count)]).toEqual([[PENDING, OLD_COUNT], NOTHING]);
            expect(ask(76, some)).toEqual([FAILED, IO_PENDING]);
            await rig.settle();
            const [status, size] = stateOf(all) as [number, number];
            expect([status, size % 76, size > 76]).toEqual([0, 0, true]);
            expect(stateOf(some)).toEqual([0xc0000023, 0]);
            expect(resultOf(socket, some)).toEqual([0, WSA.EFAULT, 0, NOTHING]);
            expect(ask(4096, 0)).toEqual([0, 0]);
            expect(rig.memory.u32(count)).toBe(size);
        });

        test("the switch for unreachable ports is over at once, and a port still has the last word on the status", () => {
            const { socket } = bound(DATAGRAM), completions = bind(socket), request = overlapped();
            expect(answer("WSAIoctl", socket, UDP_CONNRESET, number(0), 4, 0, 0, number(0), request, 0)).toEqual([0, 0]);
            expect(stateOf(request)).toEqual([PENDING, OLD_COUNT]);
            expect(take(completions)).toEqual([1, undefined, 0, request]);
            expect(stateOf(request)).toEqual([0, 0]);
        });

        test.if(abi === "AMD64")("a completion routine is refused as long as no thread can run it", () => {
            const { server } = connected(), { said, request } = receive(server, { routine: rig.code(() => {}) });
            expect(said).toEqual([FAILED, WSA.EOPNOTSUPP]);
            expect(stateOf(request)).toEqual([OLD_STATUS, OLD_COUNT]);
        });
    });
});
