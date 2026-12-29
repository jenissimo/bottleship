/**
 * WSAStartup and the plain socket calls for both ABIs. What the calls return, and which error they leave, is
 * that of Windows 11. https://learn.microsoft.com/en-us/windows/win32/api/winsock2/
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { WSA } from "../../src/worker/modules/wsa-network";
import { networkConsent, type NetworkConsentRequest } from "../../src/worker/net/network-consent";
import { guestRigs, type GuestRig } from "./helpers/both-abis";

const INET = 2, STREAM = 1, DATAGRAM = 2;
/** The lower half of -1, which is INVALID_SOCKET as well as SOCKET_ERROR. */
const FAILED = 0xffffffff;
const SOL_SOCKET = 0xffff, SO_RCVTIMEO = 0x1006, SO_TYPE = 0x1008;
const FIONREAD = 0x4004667f, FIONBIO = 0x8004667e;
const LOOPBACK = [127, 0, 0, 1];

/** WSADATA: where its limits and texts are, and its size. */
const WSADATA = {
    4: { description: 4, status: 261, limits: 390, vendor: 396, size: 400 },
    8: { description: 16, status: 273, limits: 4, vendor: 8, size: 408 },
} as const;

describe.each(guestRigs())("%s WinSock", (_abi, create) => {
    let rig: GuestRig;
    beforeEach(() => { rig = create(); });
    afterEach(() => { networkConsent.reset(); });

    /** What a call returns, and the last error if it has set one. */
    const answer = (name: string, ...args: number[]): [result: number, error: number | undefined] => {
        rig.kernel.setLastError(777);
        const result = rig.call(name, ...args), error = rig.lastError();
        return [result, error === 777 ? undefined : error];
    };
    const start = () => { expect(rig.call("WSAStartup", 0x202, rig.data(WSADATA[rig.memory.pointerSize].size))).toBe(0); };
    const text = (value: string) => rig.data(Buffer.from(value, "latin1"));
    const read = (at: number, length: number) => Buffer.from(rig.memory.bytes(at, length)).toString("latin1");
    const number = (value: number) => {
        const at = rig.data(4);
        rig.memory.setU32(at, value);
        return at;
    };
    const nameOf = (port: number, ip = LOOPBACK) => rig.data([INET, 0, port >> 8, port & 255, ...ip, 0, 0, 0, 0, 0, 0, 0, 0]);
    /** A socket on a port of its own, and its name. */
    const bound = (type: number) => {
        const socket = rig.call("socket", INET, type, 0), name = nameOf(0);
        expect(rig.call("bind", socket, name, 16)).toBe(0);
        expect(rig.call("getsockname", socket, name, number(16))).toBe(0);
        return { socket, name };
    };
    const listening = () => {
        const { socket, name } = bound(STREAM);
        expect(rig.call("listen", socket, 5)).toBe(0);
        return { listener: socket, name };
    };
    const connected = () => {
        const { listener, name } = listening(), client = rig.call("socket", INET, STREAM, 0);
        expect(rig.call("connect", client, name, 16)).toBe(0);
        return { listener, client, server: rig.call("accept", listener, 0, 0) };
    };

    const slot = (index: number) => rig.memory.pointerSize * (1 + index);
    const fdSet = (...sockets: number[]) => {
        const set = rig.data(slot(sockets.length));
        // On Win64 there is padding behind the count.
        if (rig.memory.pointerSize === 8) rig.memory.setU32(set + 4, 0xabcd);
        rig.memory.setU32(set, sockets.length);
        sockets.forEach((socket, i) => rig.memory.setPointer(set + slot(i), socket));
        return set;
    };
    const membersOf = (set: number) => Array.from({ length: rig.memory.u32(set) }, (_, i) => rig.memory.pointer(set + slot(i)));
    const time = (seconds: number, microseconds: number) => {
        const at = rig.data(8);
        rig.memory.setU32(at, seconds);
        rig.memory.setU32(at + 4, microseconds);
        return at;
    };

    describe("WSAStartup", () => {
        /** WSADATA after a request for `version`. Whatever it does not write keeps 0xa5. */
        const requested = (version: number) => {
            const { memory } = rig, { description, status, limits, vendor, size } = WSADATA[memory.pointerSize];
            const data = rig.data(new Uint8Array(size + 4).fill(0xa5)), result = rig.call("WSAStartup", version, data);
            const at = (offset: number) => memory.u16(data + offset);
            const textAt = (offset: number) => read(data + offset, 257).split("\0")[0]!;
            expect([textAt(description).length > 0, textAt(status).length > 0]).toEqual([true, true]);
            expect(memory.bytes(data + description + textAt(description).length + 1, 1)[0]).toBe(0xa5);
            expect(memory.u32(data + vendor)).toBe(0xa5a5a5a5);
            expect(memory.u32(data + size)).toBe(0xa5a5a5a5);
            return { result, version: at(0), highest: at(2), sockets: at(limits), datagram: at(limits + 2) };
        };

        test("a program gets the highest version that is not above the one it asks for", () => {
            for (const [version, negotiated] of [
                [0x0101, 0x0101], [0x0001, 0x0001], [0x0901, 0x0101], [0x0002, 0x0002], [0x0102, 0x0102],
                [0x0202, 0x0202], [0x0902, 0x0202], [0x0003, 0x0202], [0x0303, 0x0202],
            ] as const) {
                const limits = (version & 0xff) === 1 ? { sockets: 32767, datagram: 65467 } : { sockets: 0, datagram: 0 };
                expect(requested(version)).toEqual({ result: 0, version: negotiated, highest: 0x0202, ...limits });
            }
        });

        test("version 0 is told the highest version and starts nothing", () => {
            expect(requested(0x0100)).toEqual({ result: 10092, version: 0x0202, highest: 0x0202, sockets: 0, datagram: 0 });
            expect(answer("WSAStartup", 0, 0)).toEqual([10092, undefined]);
            expect(answer("socket", INET, STREAM, 0)).toEqual([FAILED, WSA.NOTINITIALISED]);
        });

        test("without a place for WSADATA it starts nothing", () => {
            expect(rig.call("WSAStartup", 0x202, 0)).toBe(WSA.EFAULT);
            expect(answer("WSACleanup")).toEqual([FAILED, WSA.NOTINITIALISED]);
        });

        test("every startup needs its own WSACleanup, and the last one closes the sockets", () => {
            const data = rig.data(408);
            expect(answer("WSAStartup", 0x202, data)).toEqual([0, 0]);
            expect(answer("WSAStartup", 0x101, data)).toEqual([0, 0]);
            const socket = rig.call("socket", INET, STREAM, 0);
            expect(answer("WSACleanup")).toEqual([0, 0]);
            expect(rig.sockets.isValid(socket)).toBe(true);
            expect(answer("WSACleanup")).toEqual([0, 0]);
            expect(rig.sockets.isValid(socket)).toBe(false);
            expect(answer("WSACleanup")).toEqual([FAILED, WSA.NOTINITIALISED]);
        });

        test("the error of WinSock is the last error of kernel32", () => {
            expect(answer("WSASetLastError", 10035)).toEqual([0, 10035]);
            rig.kernel.setLastError(5);
            expect(rig.call("WSAGetLastError")).toBe(5);
        });
    });

    describe("a connection", () => {
        beforeEach(start);

        test("accept waits for it and tells who has come", async () => {
            const { listener, name } = listening(), from = rig.data(16), length = number(16);
            const accepting = await rig.peer("accept", listener, from, length);
            expect(await accepting.result()).toBeUndefined();
            const client = rig.call("socket", INET, STREAM, 0);
            expect(answer("connect", client, name, 16)[0]).toBe(0);
            const server = (await accepting.result())!, own = rig.data(16), peer = rig.data(16);
            expect(rig.sockets.isValid(server)).toBe(true);
            expect(rig.memory.u32(length)).toBe(16);
            expect(answer("getsockname", client, own, number(16))).toEqual([0, 0]);
            expect(rig.memory.bytes(from, 16)).toEqual(rig.memory.bytes(own, 16));
            expect(answer("getpeername", client, peer, number(16))).toEqual([0, 0]);
            expect(rig.memory.bytes(peer, 16)).toEqual(rig.memory.bytes(name, 16));
        });

        test("recv waits for data, and ends with the other side", async () => {
            const { client, server } = connected(), buffer = rig.data(32);
            expect(answer("send", client, text("hello"), 5, 0)).toEqual([5, 0]);
            const waiting = number(0);
            expect(rig.call("ioctlsocket", server, FIONREAD, waiting)).toBe(0);
            expect(rig.memory.u32(waiting)).toBe(5);
            expect(answer("recv", server, buffer, 32, 0)).toEqual([5, 0]);
            expect(read(buffer, 5)).toBe("hello");
            const receiving = await rig.peer("recv", server, buffer, 32, 0);
            expect(await receiving.result()).toBeUndefined();
            rig.call("send", client, text("later"), 5, 0);
            expect(await receiving.result()).toBe(5);
            expect(read(buffer, 5)).toBe("later");
            const last = await rig.peer("recv", server, buffer, 32, 0);
            expect(answer("shutdown", client, 1)).toEqual([0, 0]);
            expect(await last.result()).toBe(0);
        });

        test("a nonblocking socket never waits, and one with a time-out not for ever", async () => {
            const { client, server } = connected(), buffer = rig.data(32);
            expect(rig.call("ioctlsocket", server, FIONBIO, number(1))).toBe(0);
            expect(answer("recv", server, buffer, 32, 0)).toEqual([FAILED, WSA.EWOULDBLOCK]);
            expect(rig.call("setsockopt", client, SOL_SOCKET, SO_RCVTIMEO, number(5), 4)).toBe(0);
            expect(await rig.finish("recv", client, buffer, 32, 0)).toEqual({ result: FAILED, error: WSA.ETIMEDOUT });
        });

        test("a buffer that the program cannot use takes nothing away", () => {
            const { client, server } = connected();
            expect(answer("send", client, 0, 5, 0)).toEqual([FAILED, WSA.EFAULT]);
            rig.call("send", client, text("kept"), 4, 0);
            expect(answer("recv", server, 0, 32, 0)).toEqual([FAILED, WSA.EFAULT]);
            const buffer = rig.data(32);
            expect(rig.call("recv", server, buffer, 32, 0)).toBe(4);
        });

        test("a closed socket is not a socket any more", () => {
            const { client, server } = connected();
            expect(answer("closesocket", client)).toEqual([0, 0]);
            expect(answer("closesocket", client)).toEqual([FAILED, WSA.ENOTSOCK]);
            expect(answer("send", client, text("x"), 1, 0)).toEqual([FAILED, WSA.ENOTSOCK]);
            expect(rig.call("recv", server, rig.data(4), 4, 0)).toBe(0);
        });
    });

    test("a datagram that is too long gives its beginning, its sender and WSAEMSGSIZE", () => {
        start();
        const receiver = bound(DATAGRAM), sender = bound(DATAGRAM), buffer = rig.data(8), from = rig.data(16), length = number(16);
        expect(answer("sendto", sender.socket, text("datagram"), 8, 0, receiver.name, 16)).toEqual([8, 0]);
        expect(answer("recvfrom", receiver.socket, buffer, 4, 0, from, length)).toEqual([FAILED, WSA.EMSGSIZE]);
        expect(read(buffer, 4)).toBe("data");
        expect(rig.memory.bytes(from, 16)).toEqual(rig.memory.bytes(sender.name, 16));
        expect(answer("recvfrom", receiver.socket, buffer, 4, 0, from, 0)).toEqual([FAILED, WSA.EFAULT]);
    });

    test("getsockopt tells the kind of a socket and the size of the answer", () => {
        start();
        const { socket } = bound(DATAGRAM), value = rig.data(8), length = number(8);
        expect(rig.call("getsockopt", socket, SOL_SOCKET, SO_TYPE, value, length)).toBe(0);
        expect([rig.memory.u32(value), rig.memory.u32(length)]).toEqual([DATAGRAM, 4]);
        expect(answer("getsockopt", socket, SOL_SOCKET, SO_TYPE, value, number(1))).toEqual([FAILED, WSA.EFAULT]);
        expect(answer("setsockopt", socket, SOL_SOCKET, SO_RCVTIMEO, 0, 4)).toEqual([FAILED, WSA.EFAULT]);
    });

    test("the longest timeout of a socket is not over at once", async () => {
        start();
        const { client, server } = connected(), room = rig.data(4);
        expect(rig.call("setsockopt", server, SOL_SOCKET, SO_RCVTIMEO, number(0xffffffff), 4)).toBe(0);
        const receiving = await rig.peer("recv", server, room, 4, 0);
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(await receiving.result()).toBeUndefined();
        rig.call("send", client, text("x"), 1, 0);
        expect(await receiving.result()).toBe(1);
    });

    describe("select", () => {
        beforeEach(start);

        test("keeps the sockets that are ready, and __WSAFDIsSet finds them", async () => {
            const { client, server } = connected(), readers = fdSet(client, server), writers = fdSet(client);
            const selecting = await rig.peer("select", 0, fdSet(server), 0, 0, 0);
            expect(await selecting.result()).toBeUndefined();
            rig.call("send", client, text("x"), 1, 0);
            expect(await selecting.result()).toBe(1);
            expect(answer("select", 0, readers, writers, 0, time(5, 0))).toEqual([2, 0]);
            expect([membersOf(readers), membersOf(writers)]).toEqual([[server], [client]]);
            // The slots behind the count are what they were.
            expect(rig.memory.pointer(readers + slot(1))).toBe(server);
            if (rig.memory.pointerSize === 8) expect(rig.memory.u32(readers + 4)).toBe(0xabcd);
            expect(rig.call("__WSAFDIsSet", server, readers)).not.toBe(0);
            expect(rig.call("__WSAFDIsSet", client, readers)).toBe(0);
        });

        test("is over after its time with empty sets, whose slots stay", async () => {
            const { server } = connected(), set = fdSet(server);
            expect(await rig.finish("select", 0, set, 0, 0, time(0, 2000))).toEqual({ result: 0, error: 0 });
            expect(rig.memory.u32(set)).toBe(0);
            expect(rig.memory.pointer(set + slot(0))).toBe(server);
        });

        test("takes any number of microseconds, and does not wait for a negative time", () => {
            const { client, server } = connected();
            expect(answer("select", 0, fdSet(server), 0, 0, time(0, 0))).toEqual([0, 0]);
            expect(answer("select", 0, fdSet(server), 0, 0, time(-1, 0))).toEqual([0, 0]);
            expect(answer("select", 0, 0, fdSet(client), 0, time(0, 1_000_000))).toEqual([1, 0]);
        });

        test("waits for ever if it is told so", async () => {
            const { client, server } = connected(), selecting = await rig.peer("select", 0, fdSet(server), 0, 0, time(0x7fffffff, 0));
            await new Promise(resolve => setTimeout(resolve, 10));
            expect(await selecting.result()).toBeUndefined();
            rig.call("send", client, text("x"), 1, 0);
            expect(await selecting.result()).toBe(1);
        });

        test("without any socket is an error, and so is a wrong one, whatever the time", () => {
            const { client } = connected();
            expect(answer("select", 0, 0, 0, 0, time(0, 0))).toEqual([FAILED, WSA.EINVAL]);
            expect(answer("select", 0, fdSet(), fdSet(), 0, time(0, 0))).toEqual([FAILED, WSA.EINVAL]);
            expect(answer("select", 0, 0, fdSet(client, 0x7ff0), 0, time(0, 0))).toEqual([FAILED, WSA.ENOTSOCK]);
        });
    });

    test("a socket is a handle for CloseHandle and its relatives", () => {
        start();
        const { client, server } = connected(), flags = rig.data(4);
        expect(rig.call("SetHandleInformation", client, 1, 1)).toBe(1);
        expect(rig.call("GetHandleInformation", client, flags)).toBe(1);
        expect(rig.memory.u32(flags)).toBe(1);
        expect(rig.call("CloseHandle", client)).toBe(1);
        expect(answer("send", client, text("x"), 1, 0)).toEqual([FAILED, WSA.ENOTSOCK]);
        expect(rig.call("recv", server, rig.data(4), 4, 0)).toBe(0);
    });

    describe("the network permission", () => {
        const PLAYER = [10, 77, 77, 77], OUTSIDE = [8, 8, 8, 8];
        const asked: NetworkConsentRequest[] = [];
        beforeEach(() => {
            start();
            asked.length = 0;
            networkConsent.configure("ask");
            networkConsent.post = request => { asked.push(request); };
        });

        test("a datagram to another player waits for the answer of the user, and goes out after it", async () => {
            const { socket } = bound(DATAGRAM), sending = await rig.peer("sendto", socket, text("hi"), 2, 0, nameOf(4000, PLAYER), 16);
            expect(await sending.result()).toBeUndefined();
            expect(asked).toMatchObject([{ api: "winsock", operation: "sendto", need: "player" }]);
            // There is no room in a test, so the datagram would have no way out.
            const send = spyOn(rig.sockets.network, "send").mockReturnValue(true);
            networkConsent.answer(asked[0]!.id, true);
            expect(await sending.result()).toBe(2);
            expect(send).toHaveBeenCalledTimes(1);
            send.mockRestore();
        });

        test("without the permission another player cannot be reached", async () => {
            const connecting = rig.finish("connect", rig.call("socket", INET, STREAM, 0), nameOf(4000, PLAYER), 16);
            await rig.settle();
            networkConsent.answer(asked[0]!.id, false);
            expect(await connecting).toEqual({ result: FAILED, error: WSA.ENETUNREACH });
        });

        test("nobody is asked about this PC, or about an address outside of the LAN", () => {
            connected();
            const { socket } = bound(DATAGRAM);
            expect(answer("sendto", socket, text("hi"), 2, 0, nameOf(53, OUTSIDE), 16)).toEqual([FAILED, WSA.ENETUNREACH]);
            expect(asked).toEqual([]);
        });
    });
});
