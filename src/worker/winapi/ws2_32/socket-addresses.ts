/** SOCKADDR and its variants, which are the same for i386 and AMD64 programs. */
import { ipv4Address, ipv6Address, WSA, type WsaAddress } from "../../modules/wsa-network";
import { IPX_NETNUM } from "../../net/lan-network";
import type { GuestMemory } from "../guest";
import { dword, probe, readBytes, readU32, reject, type Output } from "./socket-guest";

export const INET = 2, IPX = 6, INET6 = 23;

/** SOCKADDR_IN, SOCKADDR_IN6 and SOCKADDR_IPX, whose extended form has the type and the flags of a packet too. */
const sizeOf = (family: number, extended = false): number => family === INET6 ? 28 : family === IPX && !extended ? 14 : 16;

export function readAddress(memory: GuestMemory, name: number, length: number): WsaAddress {
    if (length < 2) reject(WSA.EFAULT);
    probe(memory, name, 2);
    const family = memory.u16(name), size = sizeOf(family);
    if (!family) return { family: 0, node: new Uint8Array(6), port: 0 };
    if (family !== INET && family !== INET6 && family !== IPX) reject(WSA.EAFNOSUPPORT);
    if (length < size) reject(WSA.EFAULT);
    const data = readBytes(memory, name, size), view = new DataView(data.buffer);
    if (family === INET) return ipv4Address(data.slice(4, 8), view.getUint16(2));
    if (family === INET6) return ipv6Address(data.slice(8, 24), view.getUint16(2), view.getUint32(24, true), view.getUint32(4, true));
    // There is one virtual IPX network, and 0 means the own one.
    const network = data.subarray(2, 6);
    if (network.some(byte => byte) && !network.every((byte, i) => byte === IPX_NETNUM[i])) reject(WSA.EADDRNOTAVAIL);
    return { family, node: data.slice(6, 12), port: view.getUint16(12), ...(length >= 15 ? { packetType: readBytes(memory, name + 14, 1)[0] } : {}) };
}

export function encodeAddress({ family, node, port, ip, ip6, flowInfo = 0, scopeId = 0, packetType = 0, flags = 0 }: WsaAddress, extended = false): Uint8Array {
    const data = new Uint8Array(sizeOf(family, extended)), view = new DataView(data.buffer);
    data[0] = family;
    if (family === IPX) {
        data.set(IPX_NETNUM, 2);
        data.set(node, 6);
        view.setUint16(12, port);
        if (extended) data.set([packetType, flags], 14);
        return data;
    }
    view.setUint16(2, port);
    if (family === INET6) {
        view.setUint32(4, flowInfo, true);
        if (ip6) data.set(ip6, 8);
        view.setUint32(24, scopeId, true);
    } else if (ip) data.set(ip, 4);
    return data;
}

/** Probes where a function returns an address and its length, before the call has any effect. */
export function addressOutput(memory: GuestMemory, name: number, length: number, family: number, extended = false): (address: WsaAddress) => Output[] {
    if (!name) return () => [];
    const size = sizeOf(family, extended);
    probe(memory, length, 4, true);
    if ((readU32(memory, length) | 0) < size) reject(WSA.EFAULT);
    probe(memory, name, size, true);
    return address => [{ address: name, data: encodeAddress(address, extended) }, dword(length, size)];
}
