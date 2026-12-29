/** The names of hosts, protocols and services. */
import { ipv4Address, ipv6Address, WSA, WsaFailure, type WsaAddress } from "../../modules/wsa-network";
import type { LanNetwork } from "../../net/lan-network";
import { NetResolveError, type ResolveErrorCode } from "../../net/netplay-wire";
import { virtualHostName } from "../../net/virtual-topology";
import { encodeText, type GuestMemory, type SharedExport, type SharedExports } from "../guest";
import { struct } from "../struct";
import { layOut, type Block } from "../block";
import { formatAddress, parseLooseIpv4, parseScopedIpv6, parseStrictIpv4, readString } from "./conversions";
import { findProtocol, findService, findServices, type Listed, type Service } from "./services";
import { encodeAddress, INET, INET6, readAddress } from "./socket-addresses";
import { after, probe, readBytes, reject, socketCall, type Answer, type Output, type SocketGuest } from "./socket-guest";

/** What WinSock keeps of an answer for the program. The next one of the same kind overwrites it. */
export type AnswerKind = "host" | "text" | "protocol" | "service";
/** How much memory each kind has. */
export const ANSWER_ROOM: Readonly<Record<AnswerKind, number>> = { host: 4080, text: 16, protocol: 96, service: 128 };

export interface NameGuest extends SocketGuest {
    /** Where an answer to the calling thread goes. 0 when there is no memory. */
    answerRoom(kind: AnswerKind): number;
    /** Memory for a result of getaddrinfo. 0 when there is none. */
    allocateChain(size: number): number;
    freeChain(address: number): void;
}

const HOST_NOT_FOUND = 11001, TRY_AGAIN = 11002, NO_RECOVERY = 11003, NO_DATA = 11004, TYPE_NOT_FOUND = 10109, INSUFFICIENT_BUFFER = 122;

const RESOLVER_ERRORS: Readonly<Record<ResolveErrorCode, number>> = {
    HOST_NOT_FOUND, TRY_AGAIN, NO_RECOVERY, NO_DATA, CANCELLED: WSA.EINTR, NETWORK_DOWN: WSA.ENETDOWN, ACCESS_DENIED: WSA.EACCES,
};

export interface Found {
    readonly canonicalName: string;
    readonly addresses: readonly WsaAddress[];
    /** The name is an address itself. */
    readonly numeric?: boolean;
}

const LOOPBACK = Uint8Array.of(127, 0, 0, 1), LOOPBACK6 = Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1);

/** The addresses of one interface, of both families unless one is given. */
const inFamily = (family: number, ip: Uint8Array, ip6: Uint8Array): WsaAddress[] =>
    [...family === INET ? [] : [ipv6Address(ip6, 0)], ...family === INET6 ? [] : [ipv4Address(ip, 0)]];

/** Finds this machine and numeric addresses by itself, and asks the network for every other name. Fails with a WsaFailure. */
export function lookUp(network: LanNetwork, name: string, family: number, signal?: AbortSignal): Found | Promise<Found> {
    const own = virtualHostName(network), wanted = name.toLowerCase().replace(/\.$/, "");
    if (!name || wanted === own) return { canonicalName: name || own, addresses: inFamily(family, network.ipv4, network.ipv6) };
    if (wanted === "localhost") return { canonicalName: name, addresses: inFamily(family, LOOPBACK, LOOPBACK6) };
    const ip = parseStrictIpv4(name), numeric = ip ? ipv4Address(ip, 0) : parseScopedIpv6(name);
    if (numeric) return !family || family === numeric.family ? { canonicalName: name, addresses: [numeric], numeric: true } : reject(HOST_NOT_FOUND);
    return network.resolve(name, family === INET ? 4 : family === INET6 ? 6 : 0, signal).then(({ canonicalName, addresses }) => {
        const usable = addresses.flatMap(({ address, family: version, scopeId = 0 }): WsaAddress[] => {
            const ip = version === 4 ? parseStrictIpv4(address) : null, scoped = version === 6 ? parseScopedIpv6(address) : null;
            return ip ? [ipv4Address(ip, 0)] : scoped ? [{ ...scoped, scopeId }] : [];
        }).filter(address => !family || address.family === family);
        return usable.length ? { canonicalName: canonicalName || name, addresses: usable } : reject(NO_DATA);
    }, error => reject(error instanceof NetResolveError ? RESOLVER_ERRORS[error.code] : NO_RECOVERY));
}

/** `lookUp` for the calling thread, which WSACleanup interrupts. */
function search({ sockets }: SocketGuest, name: string, family: number): Found | Promise<Found> {
    const { generation } = sockets;
    return after(lookUp(sockets.network, name, family, sockets.blockingSignal), found => generation === sockets.generation ? found : reject(WSA.EINTR));
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((byte, i) => byte === b[i]);

/** Only this machine has names for its addresses. */
function nameOf(network: LanNetwork, { ip, ip6 }: WsaAddress): string | undefined {
    const bytes = ip ?? ip6!, is = (...candidates: Uint8Array[]) => candidates.some(candidate => sameBytes(bytes, candidate));
    return is(LOOPBACK, LOOPBACK6) ? "localhost" : is(network.ipv4, network.ipv6) ? virtualHostName(network) : undefined;
}

/** The host that gethostbyaddr finds for the bytes of an address. */
export function hostAt(network: LanNetwork, ip: Uint8Array): Found {
    const address = ip.length === 16 ? ipv6Address(ip, 0) : ipv4Address(ip, 0);
    return { canonicalName: nameOf(network, address) ?? reject(NO_DATA), addresses: [address] };
}

const HOSTENT = struct({ name: "ptr", aliases: "ptr", family: "u16", length: "u16", addresses: "ptr" });
const PROTOENT = struct({ name: "ptr", aliases: "ptr", number: "u16" });
const SERVENT = {
    4: struct({ name: "ptr", aliases: "ptr", port: "u16", protocol: "ptr" })[4],
    // <winsock2.h> orders the fields of Win64 like this.
    8: struct({ name: "ptr", aliases: "ptr", protocol: "ptr", port: "u16" })[8],
};

export function layHost(block: Block, { canonicalName, addresses }: Found): void {
    const at = HOSTENT[block.pointerSize], host = block.structure(at.size), all = addresses.map(({ ip, ip6 }) => ip ?? ip6!);
    host.view.setUint16(at.family, addresses[0]!.family, true);
    host.view.setUint16(at.length, all[0]!.length, true);
    block.point(host, at.name, block.text(canonicalName));
    block.point(host, at.aliases, block.list([]));
    block.point(host, at.addresses, block.list(all.map(ip => block.add(ip))));
}

export function layProtocol(block: Block, { name, aliases, number }: Listed): void {
    const at = PROTOENT[block.pointerSize], protocol = block.structure(at.size);
    protocol.view.setUint16(at.number, number, true);
    block.point(protocol, at.name, block.text(name));
    block.point(protocol, at.aliases, block.list(aliases.map(alias => block.text(alias))));
}

export function layService(block: Block, { name, aliases, number, protocol }: Service): void {
    const at = SERVENT[block.pointerSize], service = block.structure(at.size);
    // In network byte order.
    service.view.setUint16(at.port, number);
    block.point(service, at.name, block.text(name));
    block.point(service, at.aliases, block.list(aliases.map(alias => block.text(alias))));
    block.point(service, at.protocol, block.text(protocol));
}

const roomFor = (guest: NameGuest, kind: AnswerKind): number => guest.answerRoom(kind) || reject(WSA.ENOBUFS);

/** An answer that WinSock keeps at `address`. */
function kept({ memory }: NameGuest, kind: AnswerKind, address: number, lay: (block: Block) => void): Answer {
    const data = layOut(address, memory.pointerSize, lay);
    if (data.length > ANSWER_ROOM[kind]) reject(WSA.ENOBUFS);
    return { value: address, error: 0, output: [{ address, data }] };
}

/** A function that returns a pointer to its answer, or NULL. */
const answering = (signature: string, run: (guest: NameGuest, ...args: number[]) => Answer | Promise<Answer>, anytime = false): SharedExport<NameGuest> =>
    socketCall(signature, run, { failed: 0, anytime });

const protocolAnswer = (guest: NameGuest, wanted: string | number): Answer =>
    kept(guest, "protocol", roomFor(guest, "protocol"), block => layProtocol(block, findProtocol(wanted)));

const serviceAnswer = (guest: NameGuest, wanted: string | number, protocol: number): Answer => {
    const service = findService(wanted, protocol ? readString(guest.memory, protocol, false) : undefined);
    return kept(guest, "service", roomFor(guest, "service"), block => layService(block, service));
};

/** getprotobyname and getservbyname do not fail with WSAEFAULT without a name. */
const nameAt = (memory: GuestMemory, address: number): string => address ? readString(memory, address, false) : reject(WSA.EINVAL);

const ADDRINFO = struct({ flags: "u32", family: "i32", type: "i32", protocol: "i32", length: "ptr", canonicalName: "ptr", address: "ptr", next: "ptr" });
const AI_PASSIVE = 1, AI_CANONNAME = 2, AI_NUMERICHOST = 4, AI_NUMERICSERV = 8, AI_V4MAPPED = 0x800;
const STREAM = 1, DATAGRAM = 2, RAW = 3;

function readHints(memory: GuestMemory, hints: number): { flags: number; family: number; type: number; protocol: number } {
    if (!hints) return { flags: 0, family: 0, type: 0, protocol: 0 };
    const at = ADDRINFO[memory.pointerSize];
    probe(memory, hints, at.size);
    for (let offset = at.length; offset < at.size; offset += 4) if (memory.u32(hints + offset)) reject(NO_RECOVERY);
    const family = memory.i32(hints + at.family), type = memory.i32(hints + at.type);
    if (family && family !== INET && family !== INET6) reject(WSA.EAFNOSUPPORT);
    if (type < 0 || type > RAW) reject(WSA.ESOCKTNOSUPPORT);
    return { flags: memory.u32(hints + at.flags), family, type, protocol: memory.i32(hints + at.protocol) };
}

/** The port of a service. One that has a single protocol decides the type of the socket too, if the program does not. */
function portOf(service: string, type: number, flags: number): { port: number; type: number } {
    if (!service) return { port: 0, type };
    if (/^\s*[+-]?\d+$/.test(service)) return { port: Number(service) & 0xffff, type };
    if (flags & AI_NUMERICSERV) reject(HOST_NOT_FOUND);
    const [found = reject(TYPE_NOT_FOUND), another] = findServices(service, type === STREAM ? "tcp" : type === DATAGRAM ? "udp" : undefined);
    return { port: found.number, type: type || (another ? 0 : found.protocol === "tcp" ? STREAM : DATAGRAM) };
}

function searchNode(guest: NameGuest, node: string | undefined, family: number, flags: number): Found | Promise<Found> {
    if (node === undefined) {
        const any = flags & AI_PASSIVE;
        return { canonicalName: "", addresses: inFamily(family, any ? new Uint8Array(4) : LOOPBACK, any ? new Uint8Array(16) : LOOPBACK6) };
    }
    const name = /^\[(.+)\]$/.exec(node)?.[1] ?? node;
    if (flags & AI_NUMERICHOST) {
        const ip = parseLooseIpv4(name), numeric = ip ? ipv4Address(ip, 0) : parseScopedIpv6(name);
        return numeric && (!family || family === numeric.family) ? { canonicalName: name, addresses: [numeric], numeric: true } : reject(HOST_NOT_FOUND);
    }
    return search(guest, name, family);
}

/** AI_V4MAPPED: a host without an IPv6 address gets one that stands for its IPv4 address. */
function toIpv6({ canonicalName, addresses, numeric }: Found): Found {
    const own = addresses.filter(({ ip6 }) => ip6);
    if (own.length) return { canonicalName, addresses: own, numeric };
    return { canonicalName, addresses: addresses.map(({ ip }) => ipv6Address(Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, ...ip!), 0)) };
}

/** The error is the result, and the last error too. */
const getAddrInfo = (wide: boolean): SharedExport<NameGuest> => socketCall("pppp:i", (guest: NameGuest, node, service, hints, result) => {
    const { memory } = guest, { pointerSize } = memory, at = ADDRINFO[pointerSize];
    probe(memory, result, pointerSize, true);
    memory.setPointer(result, 0);
    if (!node && !service) reject(HOST_NOT_FOUND);
    const { flags, family, type: wanted, protocol } = readHints(memory, hints);
    if (flags & AI_CANONNAME && !node) reject(WSA.EINVAL);
    const { port, type } = portOf(service ? readString(memory, service, wide) : "", wanted, flags);
    const mapped = family === INET6 && (flags & AI_V4MAPPED) !== 0;
    const found = searchNode(guest, node ? readString(memory, node, wide) : undefined, mapped ? 0 : family, flags);
    return after(mapped ? after(found, toIpv6) : found, ({ canonicalName, addresses, numeric }) => {
        const lay = (block: Block) => {
            const entries = addresses.map(() => block.structure(at.size));
            entries.forEach((entry, i) => {
                const address = encodeAddress({ ...addresses[i]!, port }), next = entries[i + 1];
                entry.view.setUint32(at.flags, numeric ? AI_NUMERICHOST : 0, true);
                entry.view.setInt32(at.family, addresses[i]!.family, true);
                entry.view.setInt32(at.type, type, true);
                entry.view.setInt32(at.protocol, protocol, true);
                entry.view.setUint32(at.length, address.length, true);
                block.point(entry, at.address, block.add(address));
                if (next) block.point(entry, at.next, next.address);
            });
            if (flags & AI_CANONNAME) block.point(entries[0]!, at.canonicalName, block.text(canonicalName, wide));
        };
        const chain = guest.allocateChain(layOut(0, pointerSize, lay).length) || reject(WSA.ENOBUFS);
        const pointer = layOut(result, pointerSize, block => block.point(block.structure(pointerSize), 0, chain));
        return { value: 0, error: 0, output: [{ address: chain, data: layOut(chain, pointerSize, lay) }, { address: result, data: pointer }] };
    });
}, { failed: "error" });

const freeAddrInfo: SharedExport<NameGuest> = ["p:u", (guest, chain) => {
    if (chain) guest.freeChain(chain);
    return 0;
}];

const NI_NUMERICHOST = 2, NI_NAMEREQD = 4, NI_NUMERICSERV = 8, NI_DGRAM = 0x10;

const getNameInfo = (wide: boolean): SharedExport<NameGuest> => socketCall("pipupui:i", (guest, name, length, host, hostRoom, service, serviceRoom, flags) => {
    const { memory, sockets } = guest, output: Output[] = [];
    try {
        const address = readAddress(memory, name, length);
        if (address.family !== INET && address.family !== INET6) reject(WSA.EAFNOSUPPORT);
        const hostText = (): string => {
            const known = flags & NI_NUMERICHOST ? undefined : nameOf(sockets.network, address);
            return known ?? (flags & NI_NAMEREQD ? reject(HOST_NOT_FOUND) : formatAddress({ ...address, port: 0 }));
        };
        const serviceText = (): string => {
            const [found] = flags & NI_NUMERICSERV ? [] : findServices(address.port, flags & NI_DGRAM ? "udp" : "tcp");
            return found?.name ?? String(address.port);
        };
        for (const [place, room, textOf] of [[host, hostRoom, hostText], [service, serviceRoom, serviceText]] as const) {
            if (!place || !room) continue;
            const whole = encodeText(textOf(), wide), data = whole.subarray(0, room * (wide ? 2 : 1));
            probe(memory, place, data.length, true);
            output.push({ address: place, data });
            if (data.length < whole.length) return { value: INSUFFICIENT_BUFFER, error: 0, output };
        }
        return { value: 0, error: 0, output };
    } catch (error) {
        if (!(error instanceof WsaFailure)) throw error;
        // Unlike getaddrinfo it leaves no last error.
        return { value: error.code, error: 0 };
    }
}, { failed: "error" });

export const NAME_EXPORTS: SharedExports<NameGuest> = {
    gethostname: socketCall("pi:i", ({ memory, sockets }, address, room) => {
        const data = encodeText(virtualHostName(sockets.network), false);
        if (room < data.length) reject(WSA.EFAULT);
        probe(memory, address, data.length, true);
        return { value: 0, error: 0, output: [{ address, data }] };
    }),
    gethostbyname: answering("p:p", (guest, name) => {
        const room = roomFor(guest, "host");
        return after(search(guest, name ? readString(guest.memory, name, false) : "", INET), found => kept(guest, "host", room, block => layHost(block, found)));
    }),
    // Windows hardly looks at the length and the type.
    gethostbyaddr: answering("pii:p", (guest, address, _length, type) => {
        if (!address) reject(WSA.EINVAL);
        const found = hostAt(guest.sockets.network, readBytes(guest.memory, address, type === INET6 ? 16 : 4));
        return kept(guest, "host", roomFor(guest, "host"), block => layHost(block, found));
    }),
    inet_ntoa: answering("u:p", (guest, ip) =>
        kept(guest, "text", roomFor(guest, "text"), block => block.text([0, 8, 16, 24].map(shift => ip >>> shift & 0xff).join("."))), true),
    getprotobyname: answering("p:p", (guest, name) => protocolAnswer(guest, nameAt(guest.memory, name))),
    getprotobynumber: answering("i:p", protocolAnswer),
    getservbyname: answering("pp:p", (guest, name, protocol) => serviceAnswer(guest, nameAt(guest.memory, name), protocol)),
    getservbyport: answering("ip:p", (guest, port, protocol) => serviceAnswer(guest, (port & 0xff) << 8 | port >>> 8 & 0xff, protocol)),
    getaddrinfo: getAddrInfo(false), GetAddrInfoW: getAddrInfo(true), freeaddrinfo: freeAddrInfo, FreeAddrInfoW: freeAddrInfo,
    getnameinfo: getNameInfo(false), GetNameInfoW: getNameInfo(true),
};
