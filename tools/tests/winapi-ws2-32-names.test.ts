/**
 * The names of hosts, protocols and services, and addresses as text, for both ABIs. What the calls return, and
 * which error they leave, is that of Windows 11. https://learn.microsoft.com/en-us/windows/win32/api/ws2tcpip/
 */
import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { WSA } from "../../src/worker/modules/wsa-network";
import { virtualHostName } from "../../src/worker/net/virtual-topology";
import { encodeText, readText } from "../../src/worker/winapi/guest";
import { guestRigs, type GuestRig } from "./helpers/both-abis";

const INET = 2, INET6 = 23, STREAM = 1, DATAGRAM = 2, RAW = 3;
/** The lower half of -1, which is INADDR_NONE as well as SOCKET_ERROR. */
const FAILED = 0xffffffff;
const HOST_NOT_FOUND = 11001, NO_RECOVERY = 11003, NO_DATA = 11004, TYPE_NOT_FOUND = 10109, INSUFFICIENT_BUFFER = 122;
const PASSIVE = 1, CANONNAME = 2, NUMERICHOST = 4, NUMERICSERV = 8, V4MAPPED = 0x800;
const NI_NUMERICHOST = 2, NI_NAMEREQD = 4, NI_NUMERICSERV = 8, NI_DGRAM = 0x10;

describe.each(guestRigs())("%s WinSock names", (_abi, create) => {
    let rig: GuestRig;
    beforeEach(() => { rig = create(); });

    /** What a call returns, and the last error if it has set one. */
    const answer = (name: string, ...args: number[]): [result: number, error: number | undefined] => {
        rig.kernel.setLastError(777);
        const result = rig.call(name, ...args), error = rig.lastError();
        return [result, error === 777 ? undefined : error];
    };
    const start = () => { expect(rig.call("WSAStartup", 0x202, rig.data(408))).toBe(0); };
    const text = (value: string | null, wide = false) => value === null ? 0 : rig.data(encodeText(value, wide));
    const textAt = (at: number, wide = false) => readText(rig.memory, at, wide);
    const bytesAt = (at: number, length: number) => Array.from(rig.memory.bytes(at, length));
    const number = (value: number) => {
        const at = rig.data(4);
        rig.memory.setU32(at, value);
        return at;
    };
    const inet = (port: number, ip: number[]) => rig.data([INET, 0, port >> 8, port & 255, ...ip, 0, 0, 0, 0, 0, 0, 0, 0]);
    const inet6 = (port: number, ip: number[], scope = 0) => rig.data([INET6, 0, port >> 8, port & 255, 0, 0, 0, 0, ...ip, scope, 0, 0, 0]);
    const LOOPBACK6 = [...Array(15).fill(0), 1];
    const listAt = (at: number): number[] => {
        const entries: number[] = [];
        for (let entry; (entry = rig.memory.pointer(at)) !== 0; at += rig.memory.pointerSize) entries.push(entry);
        return entries;
    };

    describe("addresses as text", () => {
        test.each([
            ["1.2.3.4", [1, 2, 3, 4]], ["16909060", [1, 2, 3, 4]], ["10.65535", [10, 0, 255, 255]], ["192.168.258", [192, 168, 1, 2]],
            ["0x7f.0.0.1", [127, 0, 0, 1]], ["0177.0.0.1", [127, 0, 0, 1]], ["1.2.3.4 and more", [1, 2, 3, 4]], [" ", [0, 0, 0, 0]],
            ["", null], [" 1.2.3.4", null], ["1.2.3.4x", null], ["1.2.3.4.5", null], ["256.1.1.1", null], ["1..2.3", null],
            ["08.1.1.1", null], ["4294967296", null], ["1.4294967296", null], ["localhost", null],
        ])("inet_addr reads %j", (value, ip) => {
            expect(rig.call("inet_addr", text(value))).toBe(ip ? new DataView(Uint8Array.from(ip).buffer).getUint32(0, true) : FAILED);
        });

        test("inet_addr without a text is an error", () => {
            expect(answer("inet_addr", 0)).toEqual([FAILED, WSA.EFAULT]);
        });

        test("inet_pton takes only the full form, and tells a wrong text without an error", () => {
            const ip = rig.data(16);
            expect(answer("inet_pton", INET, text("10.1.2.3"), ip)).toEqual([1, undefined]);
            expect(bytesAt(ip, 5)).toEqual([10, 1, 2, 3, 0]);
            for (const wrong of ["10.1", "010.1.2.3", " 10.1.2.3", "10.1.2.3 ", "::1", ""]) expect(answer("inet_pton", INET, text(wrong), ip)).toEqual([0, undefined]);
            expect(answer("inet_pton", INET6, text("fe80::1"), ip)).toEqual([1, undefined]);
            expect(bytesAt(ip, 16)).toEqual([0xfe, 0x80, ...Array(13).fill(0), 1]);
            expect(answer("inet_pton", INET6, text("fe80::1%4"), ip)).toEqual([0, undefined]);
            expect(answer("inet_pton", 5, text("1.2.3.4"), ip)).toEqual([FAILED, WSA.EAFNOSUPPORT]);
            expect(answer("inet_pton", INET, 0, ip)).toEqual([FAILED, WSA.EFAULT]);
        });

        test("inet_ntop needs room for the whole text", () => {
            const room = rig.data(32), ip = rig.data([10, 1, 2, 3]);
            expect(rig.pointer("inet_ntop", INET, ip, room, 9)).toBe(room);
            expect(textAt(room)).toBe("10.1.2.3");
            expect(answer("inet_ntop", INET, ip, room, 8)).toEqual([0, WSA.EINVAL]);
            expect(answer("inet_ntop", INET, ip, 0, 32)).toEqual([0, WSA.EINVAL]);
            expect(answer("inet_ntop", 5, ip, room, 32)).toEqual([0, WSA.EAFNOSUPPORT]);
            expect(rig.pointer("inet_ntop", INET6, rig.data([...Array(10).fill(0), 255, 255, 1, 2, 3, 4]), room, 32)).toBe(room);
            expect(textAt(room)).toBe("::ffff:1.2.3.4");
        });

        test.each([
            [INET, "10.1.2.3:80", "10.1.2.3:80"], [INET, "127.1", "127.0.0.1"], [INET, "1.2.3.4:0x50", "1.2.3.4:80"],
            [INET6, "::1", "::1"], [INET6, "[::1]", "::1"], [INET6, "[fe80::1%7]:80", "[fe80::1%7]:80"],
        ])("WSAStringToAddress and back, family %i: %s", (family, given, shown) => {
            start();
            const address = rig.data(28), size = number(28), room = rig.data(64);
            expect(answer("WSAStringToAddressA", text(given), family, 0, address, size)).toEqual([0, 0]);
            expect(rig.memory.u32(size)).toBe(family === INET ? 16 : 28);
            const length = number(64);
            expect(answer("WSAAddressToStringA", address, rig.memory.u32(size), 0, room, length)).toEqual([0, 0]);
            expect([textAt(room), rig.memory.u32(length)]).toEqual([shown, shown.length + 1]);
        });

        test("WSAStringToAddress refuses what is no address", () => {
            start();
            const address = rig.data(28);
            for (const wrong of ["", " 1.2.3.4", "1.2.3.4:", "1.2.3.4:080", "1.2.3.4:65536", "localhost", "[1.2.3.4]:80"]) {
                expect(answer("WSAStringToAddressA", text(wrong), INET, 0, address, number(28))).toEqual([FAILED, WSA.EINVAL]);
            }
            expect(answer("WSAStringToAddressA", text("1.2.3.4"), 0, 0, address, number(28))).toEqual([FAILED, WSA.EINVAL]);
            expect(answer("WSAStringToAddressA", 0, INET, 0, address, number(28))).toEqual([FAILED, WSA.EFAULT]);
        });

        test("both tell how much room they need", () => {
            start();
            const size = number(15), length = number(9);
            expect(answer("WSAStringToAddressA", text("10.1.2.3"), INET, 0, rig.data(28), size)).toEqual([FAILED, WSA.EFAULT]);
            expect(answer("WSAAddressToStringA", inet(80, [10, 1, 2, 3]), 16, 0, rig.data(16), length)).toEqual([FAILED, WSA.EFAULT]);
            expect([rig.memory.u32(size), rig.memory.u32(length)]).toEqual([16, 12]);
        });

        test("the wide functions count characters", () => {
            start();
            const ip = rig.data(16), room = rig.data(64), address = rig.data(28), length = number(12);
            expect(rig.call("InetPtonW", INET, text("10.1.2.3", true), ip)).toBe(1);
            expect(answer("InetNtopW", INET, ip, room, 8)).toEqual([0, WSA.EINVAL]);
            expect(rig.pointer("InetNtopW", INET, ip, room, 9)).toBe(room);
            expect(textAt(room, true)).toBe("10.1.2.3");
            expect(rig.call("WSAStringToAddressW", text("10.1.2.3:80", true), INET, 0, address, number(28))).toBe(0);
            expect(rig.call("WSAAddressToStringW", address, 16, 0, room, length)).toBe(0);
            expect([textAt(room, true), rig.memory.u32(length)]).toEqual(["10.1.2.3:80", 12]);
        });
    });

    test("numbers in network byte order, those of a socket only if there is one", () => {
        expect([rig.call("htons", 0xabcd1234), rig.call("ntohl", 0x12345678), rig.call("htonl", 0x78)]).toEqual([0x3412, 0x78563412, 0x78000000]);
        start();
        const socket = rig.call("socket", INET, STREAM, 0), room = rig.data([9, 9, 9, 9]);
        expect(answer("WSAHtons", socket, 0x1234, room)).toEqual([0, 0]);
        expect(bytesAt(room, 4)).toEqual([0x12, 0x34, 9, 9]);
        expect(answer("WSANtohl", socket, 0x12345678, room)).toEqual([0, 0]);
        expect(bytesAt(room, 4)).toEqual([0x12, 0x34, 0x56, 0x78]);
        expect(answer("WSAHtonl", 0x7ff0, 1, room)).toEqual([FAILED, WSA.ENOTSOCK]);
    });

    test("names need WSAStartup, the text of an address does not", () => {
        const name = text("localhost"), result = rig.data(8);
        for (const [failed, ...call] of [
            [0, "gethostbyname", name], [0, "gethostbyaddr", rig.data([127, 0, 0, 1]), 4, INET], [FAILED, "gethostname", rig.data(64), 64],
            [0, "getprotobyname", text("tcp")], [0, "getprotobynumber", 6], [0, "getservbyname", text("http"), 0], [0, "getservbyport", 0x5000, 0],
            [WSA.NOTINITIALISED, "getaddrinfo", name, 0, 0, result], [WSA.NOTINITIALISED, "getnameinfo", inet(80, [127, 0, 0, 1]), 16, rig.data(64), 64, 0, 0, 0],
            [FAILED, "WSAStringToAddressA", text("1.2.3.4"), INET, 0, rig.data(16), number(16)],
        ] as [number, string, ...number[]][]) expect(answer(...call)).toEqual([failed, WSA.NOTINITIALISED]);
        expect(textAt(rig.pointer("inet_ntoa", 0x04030201))).toBe("1.2.3.4");
        expect(rig.lastError()).toBe(0);
    });

    describe("hosts", () => {
        beforeEach(start);

        const hostAt = (at: number) => {
            const { memory } = rig, { pointerSize } = memory, length = memory.u16(at + 2 * pointerSize + 2);
            return {
                name: textAt(memory.pointer(at)), aliases: listAt(memory.pointer(at + pointerSize)), family: memory.u16(at + 2 * pointerSize),
                addresses: listAt(memory.pointer(at + 3 * pointerSize)).map(address => bytesAt(address, length)),
            };
        };
        const found = (name: string | null) => hostAt(rig.pointer("gethostbyname", text(name)));

        test("gethostbyname knows this machine and full IPv4 addresses", () => {
            const { network } = rig.sockets, own = { aliases: [], family: INET, addresses: [Array.from(network.ipv4)] };
            expect(found("LocalHost.")).toEqual({ name: "LocalHost.", aliases: [], family: INET, addresses: [[127, 0, 0, 1]] });
            expect(found("10.1.2.3")).toEqual({ name: "10.1.2.3", aliases: [], family: INET, addresses: [[10, 1, 2, 3]] });
            for (const name of [virtualHostName(network), "", null]) expect(found(name)).toEqual({ ...own, name: virtualHostName(network) });
            expect(rig.lastError()).toBe(0);
        });

        test("gethostbyname has no IPv6 addresses", () => {
            expect(answer("gethostbyname", text("::1"))).toEqual([0, HOST_NOT_FOUND]);
        });

        test("gethostbyname asks the network for every other name", async () => {
            const resolve = spyOn(rig.sockets.network, "resolve").mockResolvedValue({ canonicalName: "other.name", addresses: [{ address: "10.4.5.6", family: 4 }, { address: "10.4.5.7", family: 4 }] });
            const { result, error } = await rig.finish("gethostbyname", text("some.host"));
            expect(error).toBe(0);
            expect(hostAt(result)).toEqual({ name: "other.name", aliases: [], family: INET, addresses: [[10, 4, 5, 6], [10, 4, 5, 7]] });
            expect(resolve.mock.calls[0]!.slice(0, 2)).toEqual(["some.host", 4]);
            resolve.mockRestore();
            expect(await rig.finish("gethostbyname", text("10.1"))).toEqual({ result: 0, error: HOST_NOT_FOUND });
        });

        test("WSACleanup interrupts a thread that looks for a host", async () => {
            let found!: (host: { canonicalName: string; addresses: { address: string; family: 4 | 6 }[] }) => void;
            const resolve = spyOn(rig.sockets.network, "resolve").mockReturnValue(new Promise(resolve => { found = resolve; }));
            const looking = await rig.peer("gethostbyname", text("some.host"));
            expect(await looking.result()).toBeUndefined();
            rig.call("WSACleanup");
            found({ canonicalName: "", addresses: [{ address: "10.4.5.6", family: 4 }] });
            expect(await looking.result()).toBe(0);
            resolve.mockRestore();
        });

        test("gethostbyaddr knows only this machine", () => {
            const { ipv4 } = rig.sockets.network, own = virtualHostName(rig.sockets.network);
            expect(hostAt(rig.pointer("gethostbyaddr", rig.data(ipv4), 4, INET))).toEqual({ name: own, aliases: [], family: INET, addresses: [Array.from(ipv4)] });
            expect(hostAt(rig.pointer("gethostbyaddr", rig.data(LOOPBACK6), 16, INET6))).toEqual({ name: "localhost", aliases: [], family: INET6, addresses: [LOOPBACK6] });
            expect(answer("gethostbyaddr", rig.data([10, 77, 77, 77]), 4, INET)).toEqual([0, NO_DATA]);
            expect(answer("gethostbyaddr", 0, 4, INET)).toEqual([0, WSA.EINVAL]);
        });

        test("gethostname writes the whole name or nothing", () => {
            const name = virtualHostName(rig.sockets.network), room = rig.data(64);
            expect(answer("gethostname", room, name.length)).toEqual([FAILED, WSA.EFAULT]);
            expect(rig.memory.u8(room)).toBe(0);
            expect(answer("gethostname", room, name.length + 1)).toEqual([0, 0]);
            expect(textAt(room)).toBe(name);
            expect(answer("gethostname", 0, 64)).toEqual([FAILED, WSA.EFAULT]);
        });

        test("an answer stays until the thread asks for another of its kind", async () => {
            const host = rig.pointer("gethostbyname", text("10.1.2.3")), address = rig.pointer("inet_ntoa", 0x04030201);
            const protocol = rig.pointer("getprotobyname", text("tcp")), service = rig.pointer("getservbyname", text("http"), 0);
            expect(new Set([host, address, protocol, service]).size).toBe(4);
            const other = await rig.finish("gethostbyname", text("10.9.9.9"));
            expect(hostAt(other.result).name).toBe("10.9.9.9");
            expect([hostAt(host).name, textAt(address), textAt(rig.memory.pointer(protocol)), textAt(rig.memory.pointer(service))]).toEqual(["10.1.2.3", "1.2.3.4", "tcp", "http"]);
            expect(rig.pointer("gethostbyname", text("10.1.2.4"))).toBe(host);
        });
    });

    describe("protocols and services", () => {
        beforeEach(start);

        const protocolAt = (at: number) => {
            const { memory } = rig, { pointerSize } = memory;
            return [textAt(memory.pointer(at)), listAt(memory.pointer(at + pointerSize)).map(alias => textAt(alias)), memory.u16(at + 2 * pointerSize)];
        };
        /** Win64 has the last two fields the other way round. */
        const serviceAt = (at: number) => {
            const { memory } = rig, { pointerSize } = memory, [port, protocol] = pointerSize === 4 ? [8, 12] : [24, 16];
            const [high, low] = bytesAt(at + port!, 2);
            return [textAt(memory.pointer(at)), listAt(memory.pointer(at + pointerSize)).map(alias => textAt(alias)), high! << 8 | low!, textAt(memory.pointer(at + protocol!))];
        };

        test("a protocol has a name, an alias and a number", () => {
            for (const name of ["udp", "UDP", "uDp"]) expect(protocolAt(rig.pointer("getprotobyname", text(name)))).toEqual(["udp", ["UDP"], 17]);
            expect(protocolAt(rig.pointer("getprotobynumber", 58))).toEqual(["ipv6-icmp", ["IPv6-ICMP"], 58]);
            expect(answer("getprotobyname", text("nothing"))).toEqual([0, NO_DATA]);
            expect(answer("getprotobynumber", 200)).toEqual([0, NO_DATA]);
            expect(answer("getprotobyname", 0)).toEqual([0, WSA.EINVAL]);
        });

        test("a service is found by its name, an alias or its port", () => {
            const http = ["http", ["www", "www-http"], 80, "tcp"];
            for (const name of ["http", "WWW"]) expect(serviceAt(rig.pointer("getservbyname", text(name), 0))).toEqual(http);
            // Whatever is above the port does not count.
            expect(serviceAt(rig.pointer("getservbyport", 0x12345000, text("TCP")))).toEqual(http);
            expect(serviceAt(rig.pointer("getservbyname", text("domain"), text("udp")))).toEqual(["domain", [], 53, "udp"]);
            expect(serviceAt(rig.pointer("getservbyname", text("domain"), 0))).toEqual(["domain", [], 53, "tcp"]);
            expect(answer("getservbyname", text("http"), text("udp"))).toEqual([0, NO_DATA]);
            expect(answer("getservbyname", text("80"), 0)).toEqual([0, NO_DATA]);
            expect(answer("getservbyname", 0, 0)).toEqual([0, WSA.EINVAL]);
        });
    });

    describe("getaddrinfo", () => {
        beforeEach(start);

        interface Hints { flags?: number; family?: number; type?: number; protocol?: number; next?: number }
        const hintsOf = ({ flags = 0, family = 0, type = 0, protocol = 0, next = 0 }: Hints) => {
            const { memory } = rig, hints = rig.data(48);
            [flags, family, type, protocol].forEach((value, i) => memory.setU32(hints + 4 * i, value));
            memory.setPointer(hints + (memory.pointerSize === 4 ? 28 : 40), next);
            return hints;
        };
        /** The error, or "family/type/protocol/flags address" for each entry, and the canonical name. */
        const entriesAt = (entry: number, wide = false): string[] => {
            const { memory } = rig, { pointerSize } = memory, lines: string[] = [], room = rig.data(64);
            for (; entry; entry = memory.pointer(entry + 16 + 3 * pointerSize)) {
                const [flags, family, type, protocol] = [0, 4, 8, 12].map(offset => memory.u32(entry + offset));
                expect(rig.call("WSAAddressToStringA", memory.pointer(entry + 16 + 2 * pointerSize), memory.pointer(entry + 16), 0, room, number(64))).toBe(0);
                const canonical = memory.pointer(entry + 16 + pointerSize);
                lines.push(`${family}/${type}/${protocol}/${flags} ${textAt(room)}${canonical ? ` = ${textAt(canonical, wide)}` : ""}`);
            }
            return lines;
        };
        const found = (node: string | null, service: string | null, hints?: Hints): string[] | number => {
            const result = rig.data(new Uint8Array(8).fill(0xa5)), [error, last] = answer("getaddrinfo", text(node), text(service), hints ? hintsOf(hints) : 0, result);
            expect(last).toBe(error);
            const head = rig.memory.pointer(result);
            if (error) {
                expect(head).toBe(0);
                return error;
            }
            const entries = entriesAt(head);
            rig.call("freeaddrinfo", head);
            return entries;
        };

        test("has one entry for each address, and what the hints say in it", () => {
            expect(found("localhost", "80")).toEqual(["23/0/0/0 [::1]:80", "2/0/0/0 127.0.0.1:80"]);
            expect(found("localhost", "80", { family: INET, type: STREAM, protocol: 17 })).toEqual(["2/1/17/0 127.0.0.1:80"]);
            expect(found("10.1.2.3", null)).toEqual(["2/0/0/4 10.1.2.3"]);
            expect(found("[fe80::1%7]", "80")).toEqual(["23/0/0/4 [fe80::1%7]:80"]);
            expect(found("", "80", { family: INET })).toEqual([`2/0/0/0 ${rig.sockets.network.ipv4.join(".")}:80`]);
        });

        test("without a node is this machine, or every address with AI_PASSIVE", () => {
            expect(found(null, "80")).toEqual(["23/0/0/0 [::1]:80", "2/0/0/0 127.0.0.1:80"]);
            expect(found(null, "80", { flags: PASSIVE })).toEqual(["23/0/0/0 [::]:80", "2/0/0/0 0.0.0.0:80"]);
            expect(found(null, null)).toBe(HOST_NOT_FOUND);
            expect(found(null, "80", { flags: CANONNAME })).toBe(WSA.EINVAL);
        });

        test("a service with a single protocol decides the type", () => {
            expect(found("10.1.2.3", "http")).toEqual(["2/1/0/4 10.1.2.3:80"]);
            expect(found("10.1.2.3", "tftp")).toEqual(["2/2/0/4 10.1.2.3:69"]);
            expect(found("10.1.2.3", "echo")).toEqual(["2/0/0/4 10.1.2.3:7"]);
            expect(found("10.1.2.3", "http", { type: RAW })).toEqual(["2/3/0/4 10.1.2.3:80"]);
            expect(found("10.1.2.3", "http", { type: DATAGRAM })).toBe(TYPE_NOT_FOUND);
            expect(found("10.1.2.3", " +65616")).toEqual(["2/0/0/4 10.1.2.3:80"]);
            for (const wrong of ["0x50", "80x", "nothing"]) expect(found("10.1.2.3", wrong)).toBe(TYPE_NOT_FOUND);
            expect(found("10.1.2.3", "http", { flags: NUMERICSERV })).toBe(HOST_NOT_FOUND);
        });

        test("the flags about addresses", () => {
            expect(found("127.1", "80", { flags: NUMERICHOST })).toEqual(["2/0/0/4 127.0.0.1:80"]);
            expect(found("localhost", "80", { flags: NUMERICHOST })).toBe(HOST_NOT_FOUND);
            expect(found("10.1.2.3", "80", { family: INET6 })).toBe(HOST_NOT_FOUND);
            expect(found("10.1.2.3", "80", { family: INET6, flags: V4MAPPED })).toEqual(["23/0/0/0 [::ffff:10.1.2.3]:80"]);
            expect(found("localhost", "80", { family: INET6, flags: V4MAPPED })).toEqual(["23/0/0/0 [::1]:80"]);
            expect(found("10.1.2.3", "80", { flags: CANONNAME })).toEqual(["2/0/0/4 10.1.2.3:80 = 10.1.2.3"]);
        });

        test("wrong hints", () => {
            expect(found("10.1.2.3", "80", { family: 5 })).toBe(WSA.EAFNOSUPPORT);
            expect(found("10.1.2.3", "80", { type: 5 })).toBe(WSA.ESOCKTNOSUPPORT);
            expect(found("10.1.2.3", "80", { next: 1 })).toBe(NO_RECOVERY);
        });

        test("asks the network with the family, and gives its addresses in their order", async () => {
            const resolve = spyOn(rig.sockets.network, "resolve").mockResolvedValue({ canonicalName: "other.name", addresses: [{ address: "10.4.5.6", family: 4 }, { address: "fe80::5", family: 6, scopeId: 3 }] });
            const result = rig.data(8);
            expect(await rig.finish("GetAddrInfoW", text("some.host", true), text("http", true), hintsOf({ flags: CANONNAME }), result)).toEqual({ result: 0, error: 0 });
            expect(entriesAt(rig.memory.pointer(result), true)).toEqual(["2/1/0/0 10.4.5.6:80 = other.name", "23/1/0/0 [fe80::5%3]:80"]);
            expect(resolve.mock.calls[0]!.slice(0, 2)).toEqual(["some.host", 0]);
            rig.call("FreeAddrInfoW", rig.memory.pointer(result));
            resolve.mockRestore();
            expect(await rig.finish("getaddrinfo", text("some.host"), 0, 0, result)).toEqual({ result: HOST_NOT_FOUND, error: HOST_NOT_FOUND });
        });
    });

    describe("getnameinfo", () => {
        beforeEach(start);

        const LOOPBACK = [127, 0, 0, 1], PLAYER = [10, 77, 77, 77];
        /** The names of host and service, or the error. The last error is always 0. */
        const names = (address: number, length: number, flags = 0, wide = false): [host?: string, service?: string] | number => {
            const host = rig.data(128), service = rig.data(64), [error, last] = answer(wide ? "GetNameInfoW" : "getnameinfo", address, length, host, 64, service, 32, flags);
            expect(last).toBe(0);
            return error || [textAt(host, wide), textAt(service, wide)];
        };

        test("names what it knows, and shows the rest as numbers", () => {
            expect(names(inet(80, LOOPBACK), 16)).toEqual(["localhost", "http"]);
            expect(names(inet(80, LOOPBACK), 16, NI_NUMERICHOST | NI_NUMERICSERV)).toEqual(["127.0.0.1", "80"]);
            expect(names(inet(69, PLAYER), 16)).toEqual(["10.77.77.77", "69"]);
            expect(names(inet(69, PLAYER), 16, NI_DGRAM)).toEqual(["10.77.77.77", "tftp"]);
            expect(names(inet6(80, [0xfe, 0x80, ...Array(13).fill(0), 1], 7), 28, 0, true)).toEqual(["fe80::1%7", "http"]);
            expect(names(inet(69, PLAYER), 16, NI_NAMEREQD)).toBe(HOST_NOT_FOUND);
        });

        test("wrong addresses", () => {
            expect(names(inet(80, LOOPBACK), 15)).toBe(WSA.EFAULT);
            expect(names(inet6(80, LOOPBACK6), 27)).toBe(WSA.EFAULT);
            expect(names(rig.data([5, ...Array(15).fill(0)]), 16)).toBe(WSA.EAFNOSUPPORT);
        });

        test("writes as much of a name as there is room for", () => {
            const host = rig.data(new Uint8Array(8).fill(0x2e)), service = rig.data(new Uint8Array(8).fill(0x2e));
            expect(answer("getnameinfo", inet(80, LOOPBACK), 16, host, 5, service, 8, 0)).toEqual([INSUFFICIENT_BUFFER, 0]);
            expect([bytesAt(host, 6), bytesAt(service, 1)]).toEqual([Array.from(Buffer.from("local.")), [0x2e]]);
            expect(answer("getnameinfo", inet(80, LOOPBACK), 16, 0, 0, 0, 0, 0)).toEqual([0, 0]);
        });
    });
});
