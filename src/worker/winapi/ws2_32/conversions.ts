/** Byte order, and addresses as text. */
import { ipv4Address, ipv6Address, WSA, type WsaAddress } from "../../modules/wsa-network";
import { IPX_NETNUM } from "../../net/lan-network";
import { formatIpv6, parseIpv4, parseIpv6 } from "../../net/netplay-wire";
import { encodeText, fail, readText, type Guest, type GuestMemory, type SharedExport, type SharedExports } from "../guest";
import { encodeAddress, INET, INET6, IPX, readAddress } from "./socket-addresses";
import { dword, probe, readBytes, readU32, reject, socketCall, type SocketGuest } from "./socket-guest";

const INADDR_NONE = 0xffffffff;

const bytesOf = (family: number): number => family === INET ? 4 : family === INET6 ? 16 : reject(WSA.EAFNOSUPPORT);

const hex = (bytes: Uint8Array): string => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");

/** A number as C writes it: octal after 0, hexadecimal after 0x. */
const numberOf = (text: string): number => /^(0x[\da-f]+|0[0-7]*|[1-9]\d*)$/i.test(text) ? Number(text.replace(/^0(?=\d)/, "0o")) : NaN;

/** Four decimal numbers without leading zeros. */
export function parseStrictIpv4(text: string): Uint8Array | null {
    return /(^|\.)0\d/.test(text) ? null : parseIpv4(text);
}

/** One to four numbers. The last one fills the bytes that are left. */
export function parseLooseIpv4(text: string): Uint8Array | null {
    const numbers = text.split(".").map(numberOf), last = numbers.pop()!, left = 4 - numbers.length;
    if (left < 1 || !(last < 256 ** left) || !numbers.every(number => number < 256)) return null;
    const ip = new Uint8Array(4);
    new DataView(ip.buffer).setUint32(0, last);
    ip.set(numbers);
    return ip;
}

/** An IPv6 address, and the number of its scope behind a percent sign. */
export function parseScopedIpv6(text: string, port = 0): WsaAddress | null {
    const [host = "", scope = "0", ...more] = text.split("%"), ip = parseIpv6(host);
    return ip && !more.length && /^\d+$/.test(scope) && Number(scope) <= 0xffffffff ? ipv6Address(ip, port, Number(scope)) : null;
}

export function formatAddress({ family, node, ip, ip6, port, scopeId }: WsaAddress): string {
    if (family === IPX) return `${hex(IPX_NETNUM)}.${hex(node)}:${port.toString(16).padStart(4, "0")}`;
    if (ip) return ip.join(".") + (port ? `:${port}` : "");
    const isMapped = ip6!.subarray(0, 10).every(byte => !byte) && ip6![10] === 0xff && ip6![11] === 0xff;
    const host = (isMapped ? `::ffff:${ip6!.subarray(12).join(".")}` : formatIpv6(ip6!)) + (scopeId ? `%${scopeId}` : "");
    return port ? `[${host}]:${port}` : host;
}

/** An address with or without a port. An IPv6 address has colons itself, so before a port it is in brackets. */
function parseInternetAddress(family: number, text: string): WsaAddress | null {
    const form = family === INET ? /^([^:]*)(?::(.*))?$/ : text.startsWith("[") ? /^\[([^\]]*)\](?::(.*))?$/ : /^(.*)$/;
    const [, host, given = "0"] = form.exec(text) ?? [], port = numberOf(given);
    if (host === undefined || !(port <= 0xffff)) return null;
    if (family === INET6) return parseScopedIpv6(host, port);
    const ip = parseLooseIpv4(host);
    return ip && ipv4Address(ip, port);
}

function parseIpxAddress(text: string): WsaAddress | null {
    const [, network = "", node = "", port = "0"] = /^([\da-f]{8})\.([\da-f]{12})(?::([\da-f]{1,4}))?$/i.exec(text) ?? [];
    if (network !== hex(IPX_NETNUM)) return null;
    return { family: IPX, node: Uint8Array.from(node.match(/../g)!, byte => parseInt(byte, 16)), port: parseInt(port, 16) };
}

/** Text that the program hands over. */
export function readString(memory: GuestMemory, address: number, wide: boolean): string {
    probe(memory, address, wide ? 2 : 1);
    return readText(memory, address, wide) ?? reject(WSA.EFAULT);
}

function inetAddr(guest: Guest, address: number): number {
    const { memory } = guest;
    if (!address || !memory.readable(address, 1)) return fail(guest, WSA.EFAULT, INADDR_NONE);
    const text = readText(memory, address, false) ?? "";
    if (text === " ") return 0;
    const ip = parseLooseIpv4(text.split(/\s/, 1)[0]!);
    return ip ? new DataView(ip.buffer).getUint32(0, true) : INADDR_NONE;
}

const inetPton = (wide: boolean): SharedExport<SocketGuest> => socketCall("ipp:i", ({ memory }, family, text, address) => {
    const size = bytesOf(family), given = readString(memory, text, wide);
    probe(memory, address, size, true);
    const data = family === INET ? parseStrictIpv4(given) : given.includes("%") ? null : parseIpv6(given);
    return data ? { value: 1, output: [{ address, data }] } : { value: 0 };
}, { anytime: true });

const inetNtop = (wide: boolean): SharedExport<SocketGuest> => socketCall("ippp:p", ({ memory }, family, address, text, room) => {
    const size = bytesOf(family);
    if (!address || !text) reject(WSA.EINVAL);
    const ip = readBytes(memory, address, size), data = encodeText(formatAddress(family === INET ? ipv4Address(ip, 0) : ipv6Address(ip, 0)), wide);
    if (room * (wide ? 2 : 1) < data.length) reject(WSA.EINVAL);
    probe(memory, text, data.length, true);
    return { value: text, output: [{ address: text, data }] };
}, { failed: 0, anytime: true });

const addressToString = (wide: boolean): SharedExport<SocketGuest> => socketCall("puppp:i", ({ memory }, name, length, _protocol, text, roomAt) => {
    if (!name) reject(WSA.EINVAL);
    probe(memory, name, 2);
    if (![INET, INET6, IPX].includes(memory.u16(name))) reject(WSA.EINVAL);
    const data = encodeText(formatAddress(readAddress(memory, name, length)), wide), needed = data.length / (wide ? 2 : 1);
    probe(memory, roomAt, 4, true);
    if (readU32(memory, roomAt) < needed) return { value: -1, error: WSA.EFAULT, output: [dword(roomAt, needed)] };
    probe(memory, text, data.length, true);
    return { value: 0, error: 0, output: [{ address: text, data }, dword(roomAt, needed)] };
});

const stringToAddress = (wide: boolean): SharedExport<SocketGuest> => socketCall("pippp:i", ({ memory }, text, family, _protocol, name, roomAt) => {
    const given = readString(memory, text, wide);
    probe(memory, roomAt, 4, true);
    const address = family === INET || family === INET6 ? parseInternetAddress(family, given) : family === IPX ? parseIpxAddress(given) : null;
    if (!address) reject(WSA.EINVAL);
    const data = encodeAddress(address);
    if (readU32(memory, roomAt) < data.length) return { value: -1, error: WSA.EFAULT, output: [dword(roomAt, data.length)] };
    probe(memory, name, data.length, true);
    return { value: 0, error: 0, output: [{ address: name, data }, dword(roomAt, data.length)] };
});

/** WSAHtons, WSAHtonl and the way back, which is the same. */
const reordered = (size: 2 | 4): SharedExport<SocketGuest> => socketCall("hup:i", ({ memory, sockets }, socket, value, address) => {
    sockets.get(socket);
    probe(memory, address, size, true);
    const data = new Uint8Array(size), view = new DataView(data.buffer);
    if (size === 2) view.setUint16(0, value); else view.setUint32(0, value);
    return { value: 0, error: 0, output: [{ address, data }] };
});

const swap16: SharedExport = ["u:u", (_guest, value) => (value & 0xff) << 8 | value >>> 8 & 0xff];
const swap32: SharedExport = ["u:u", (_guest, value) => ((value & 0xff) << 24 | (value & 0xff00) << 8 | value >>> 8 & 0xff00 | value >>> 24) >>> 0];

export const CONVERSION_EXPORTS: SharedExports<SocketGuest> = {
    htons: swap16, ntohs: swap16, htonl: swap32, ntohl: swap32,
    WSAHtons: reordered(2), WSANtohs: reordered(2), WSAHtonl: reordered(4), WSANtohl: reordered(4),
    inet_addr: ["p:u", inetAddr],
    inet_pton: inetPton(false), InetPtonA: inetPton(false), InetPtonW: inetPton(true),
    inet_ntop: inetNtop(false), InetNtopA: inetNtop(false), InetNtopW: inetNtop(true),
    WSAAddressToStringA: addressToString(false), WSAAddressToStringW: addressToString(true),
    WSAStringToAddressA: stringToAddress(false), WSAStringToAddressW: stringToAddress(true),
};
