/**
 * What a Winsock destination needs from the network. Loopback, the guest's own address and
 * the unspecified address stay in this session (a launcher talking to its game, a
 * single-player game talking to its own server). Another address of the virtual LAN is a
 * player, whom only a room can reach. A broadcast or an IPv4 multicast is a question to
 * whoever is there. No room holds any other address.
 */
import type { WsaAddress } from "./wsa-network";
import { LAN_IPV6_PREFIX, formatIpv6, isLanNode } from "../net/netplay-wire";
import type { NetworkNeed } from "../net/network-consent";

export interface LocalIdentity { node: Uint8Array; ipv4: Uint8Array; ipv6: Uint8Array }

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
const zeros = (a: Uint8Array) => a.every(v => v === 0);
function mapped(ip: Uint8Array): Uint8Array | undefined {
    return ip.length === 16 && ip.subarray(0, 10).every(v => v === 0) && ip[10] === 255 && ip[11] === 255 ? ip.subarray(12) : undefined;
}
function ipv4Need(ip: Uint8Array, self: LocalIdentity): NetworkNeed | null {
    if (ip[0] === 127 || zeros(ip) || same(ip, self.ipv4)) return null;
    if (ip.every(v => v === 255) || (ip[0] >= 224 && ip[0] <= 239)) return "anyone";
    // The virtual LAN never hands out a last byte of 255: a game that guesses its own mask means a broadcast.
    if (ip[0] === 10) return ip[3] === 255 ? "anyone" : "player";
    return "outside";
}
function ipv6Need(ip: Uint8Array, self: LocalIdentity): NetworkNeed | null {
    const v4 = mapped(ip);
    if (v4) return ipv4Need(v4, self);
    const loopback = ip.subarray(0, 15).every(v => v === 0) && ip[15] === 1;
    if (loopback || zeros(ip) || same(ip, self.ipv6)) return null;
    return LAN_IPV6_PREFIX.every((v, i) => v === ip[i]) ? "player" : "outside";
}

/** What sending to / connecting to `peer` needs; null for traffic that stays in this session. */
export function wsaDestinationNeed(peer: WsaAddress, self: LocalIdentity): NetworkNeed | null {
    if (peer.family === 2) return peer.ip ? ipv4Need(peer.ip, self) : null;
    if (peer.family === 23) return peer.ip6 ? ipv6Need(peer.ip6, self) : null;
    if (peer.family !== 6 || zeros(peer.node) || same(peer.node, self.node)) return null;
    return peer.node.every(v => v === 255) ? "anyone" : isLanNode(peer.node) ? "player" : "outside";
}

/** A listening socket is reachable from outside unless it is bound to a loopback address. */
export function wsaListenerLeavesSession(local: WsaAddress | null, af: number): boolean {
    if (af === 2) return !(local?.ip && local.ip[0] === 127);
    if (af === 23) {
        const ip = local?.ip6;
        if (!ip) return true;
        const v4 = mapped(ip);
        if (v4) return v4[0] !== 127;
        return !(ip.subarray(0, 15).every(v => v === 0) && ip[15] === 1);
    }
    return false;
}

export function describeWsaAddress(peer: WsaAddress): string {
    if (peer.family === 2 && peer.ip) return `${[...peer.ip].join(".")}:${peer.port}`;
    if (peer.family === 23 && peer.ip6) return `[${formatIpv6(peer.ip6)}]:${peer.port}`;
    if (peer.family === 6) return `IPX ${[...peer.node].map(v => v.toString(16).padStart(2, "0")).join("")}:${peer.port}`;
    return "";
}
