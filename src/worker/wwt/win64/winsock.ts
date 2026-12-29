import { WSA, WsaFailure, WsaSocketTable, ipv4Address, ipv6Address, type WsaAddress } from "../../modules/wsa-network";
import type { LanNetwork } from "../../net/lan-network";
import { getProcessNetworkNamespace } from "../../core/process-network";
import { parseIpv4, parseIpv6 } from "../../net/netplay-wire";
import { virtualHostName } from "../../net/virtual-topology";
import { PARKED } from "../../winapi/guest";
import type { HandleGuest } from "../../winapi/kernel32/handles";
import { deliver, type SocketGuest } from "../../winapi/ws2_32/socket-guest";
import { SOCKET_EXPORTS } from "../../winapi/ws2_32/sockets";
import { WsaStartupCount } from "../../winapi/ws2_32/startup";
import type { Win64Call, Win64Handler } from "./abi";
import type { Win64Handles } from "./handles";
import type { Win64Heap } from "./heap";
import type { Win64Machine } from "./machine";
import { WRITE, Win64AccessViolation, type Win64Memory } from "./memory";
import { defineShared } from "./shared";

const SOCKET_ERROR = -1;
const AF_INET = 2, AF_INET6 = 23;
const HOST_NOT_FOUND = 11001, NO_DATA = 11004, TYPE_NOT_FOUND = 10109;
const SOCK_STREAM = 1, SOCK_DGRAM = 2;
const AI_PASSIVE = 1, AI_CANONNAME = 2, AI_NUMERICHOST = 4, AI_NUMERICSERV = 8;

type SocketResult = number | bigint;
type SocketHandler = (c: Win64Call, table: WsaSocketTable) => SocketResult | void;

function reject(code: number): never {
    throw new WsaFailure(code);
}

function socketError(error: unknown): number {
    if (error instanceof Win64AccessViolation) return WSA.EFAULT;
    if (error instanceof WsaFailure) return error.code;
    throw error;
}

function ascii(memory: Win64Memory, ptr: bigint): string {
    let result = "";
    for (let i = 0; i < 1024; ++i) {
        const b = memory.view(ptr + BigInt(i), 1).getUint8(0);
        if (!b) return result;
        result += String.fromCharCode(b);
    }
    return reject(WSA.EFAULT);
}

function addressLength(family: number): number {
    if (family === AF_INET) return 16;
    if (family === AF_INET6) return 28;
    return reject(WSA.EAFNOSUPPORT);
}

function writeAddress(memory: Win64Memory, ptr: bigint, address: WsaAddress): void {
    const size = addressLength(address.family);
    const view = memory.view(ptr, size, WRITE);
    const bytes = memory.bytes(ptr, size, WRITE);
    bytes.fill(0);
    view.setUint16(0, address.family, true);
    view.setUint16(2, address.port);
    if (address.family === AF_INET) bytes.set(address.ip!, 4);
    else {
        view.setUint32(4, address.flowInfo ?? 0);
        bytes.set(address.ip6!, 8);
        view.setUint32(24, address.scopeId ?? 0, true);
    }
}

function putAddress(memory: Win64Memory, ptr: bigint, len: bigint, address: WsaAddress): number {
    const size = addressLength(address.family);
    const available = memory.u32(len);
    memory.set32(len, size);
    if (available < size) return reject(WSA.EFAULT);
    writeAddress(memory, ptr, address);
    return 0;
}

function parseAddress(text: string, family: number, port = 0): WsaAddress | null {
    if (!family || family === AF_INET) {
        const ip = parseIpv4(text);
        if (ip) return ipv4Address(ip, port);
    }
    if (!family || family === AF_INET6) {
        const ip = parseIpv6(text);
        const scope = text.split("%")[1];
        if (scope && (!/^\d+$/.test(scope) || Number(scope) > 0xffffffff)) return null;
        if (ip) return ipv6Address(ip, port, Number(scope ?? 0));
    }
    return null;
}

function addressWithPort(text: string, family: number): WsaAddress {
    addressLength(family);
    const match = family === AF_INET6 ? /^\[([^\]]+)\](?::(\d+))?$/.exec(text) : /^([^:]+):(\d+)$/.exec(text);
    const port = Number(match?.[2] ?? 0);
    if (port > 65535) return reject(WSA.EINVAL);
    return parseAddress(match?.[1] ?? text, family, port) ?? reject(WSA.EINVAL);
}

function localAddresses(network: LanNetwork, name: string | null, family: number, port: number, flags: number): WsaAddress[] {
    if (family) addressLength(family);
    if (name !== null) {
        const numeric = parseAddress(name, family, port);
        if (numeric) return [numeric];
        if (flags & AI_NUMERICHOST) return reject(HOST_NOT_FOUND);
    }
    const key = name?.toLowerCase().replace(/\.$/, "");
    const own = key === "" || key === virtualHostName(network);
    if (name !== null && key !== "localhost" && !own) return reject(HOST_NOT_FOUND);
    const any = name === null && (flags & AI_PASSIVE);
    const ip = own ? network.ipv4 : any ? new Uint8Array(4) : Uint8Array.of(127, 0, 0, 1);
    const ip6 = own ? network.ipv6 : new Uint8Array(16);
    if (!own && !any) ip6[15] = 1;
    const results = [];
    if (!family || family === AF_INET6) results.push(ipv6Address(ip6, port));
    if (!family || family === AF_INET) results.push(ipv4Address(ip, port));
    return results;
}

export function installWin64Winsock(machine: Win64Machine, caller: HandleGuest, handles: Win64Handles, heap: Win64Heap) {
    const { memory } = machine;
    const encoder = new TextEncoder();
    const api = (name: string, fn: Win64Handler) => machine.imports.define("ws2_32.dll", name, fn);
    const hostData = new Map<bigint, bigint>();
    const resolutions = new Set<bigint>();

    function dispose() {
        handles.sockets?.reset();
        for (const p of hostData.values()) heap.free(p);
        for (const p of resolutions) heap.free(p);
        hostData.clear();
        resolutions.clear();
    }

    const guest: SocketGuest = {
        ...caller, startups: new WsaStartupCount(dispose),
        get sockets() { return handles.sockets ??= new WsaSocketTable(getProcessNetworkNamespace().network); },
        reporter: () => caller.kernel.captureLastError(),
        finishLater(work, failed, report) {
            // Sign-extended, because INVALID_SOCKET fills the register.
            machine.suspendAsync(work.then(answer => BigInt(deliver(memory, answer, failed, report))));
            return PARKED;
        },
    };
    defineShared(machine.imports, "ws2_32.dll", guest, SOCKET_EXPORTS);

    function checked(name: string, fn: SocketHandler, sentinel: SocketResult | "code" = SOCKET_ERROR): void {
        api(name, c => {
            try {
                if (!guest.startups.started) reject(WSA.NOTINITIALISED);
                return fn(c, guest.sockets);
            } catch (e) {
                const code = socketError(e);
                guest.kernel.setLastError(code);
                return sentinel === "code" ? code : sentinel;
            }
        });
    }

    checked("WSAStringToAddressA", c => {
        const address = addressWithPort(ascii(memory, c.arg(0)), c.i32(1));
        return putAddress(memory, c.arg(3), c.arg(4), address);
    });

    checked("gethostbyname", (c, table) => {
        const name = c.arg(0) ? ascii(memory, c.arg(0)) : "";
        const canonical = name || virtualHostName(table.network);
        const address = localAddresses(table.network, name, AF_INET, 0, 0)[0];
        if (!address?.ip) return reject(NO_DATA);
        const block = hostData.get(c.teb) ?? heap.alloc(1088, true);
        if (!block) return reject(WSA.ENOBUFS);
        hostData.set(c.teb, block);
        // HOSTENT, null alias list, address pointer plus terminator, IPv4, canonical name.
        memory.bytes(block, 1088, WRITE).fill(0);
        memory.set64(block, block + 60n);
        memory.set64(block + 8n, block + 32n);
        memory.set32(block + 16n, AF_INET | (4 << 16));
        memory.set64(block + 24n, block + 40n);
        memory.set64(block + 40n, block + 56n);
        memory.bytes(block + 56n, 4, WRITE).set(address.ip);
        memory.bytes(block + 60n, 1028, WRITE).set(encoder.encode(canonical));
        return block;
    }, 0n);

    checked("getaddrinfo", (c, table) => {
        const result = c.arg(3), hints = c.arg(2);
        memory.set64(result, 0n);
        const name = c.arg(0) ? ascii(memory, c.arg(0)) : null;
        const service = c.arg(1) ? ascii(memory, c.arg(1)) : null;
        if (name === null && service === null) return reject(HOST_NOT_FOUND);
        const hint = hints ? memory.view(hints, 48) : undefined;
        const flags = hint?.getUint32(0, true) ?? 0, family = hint?.getInt32(4, true) ?? 0;
        const type = hint?.getInt32(8, true) ?? 0, protocol = hint?.getInt32(12, true) ?? 0;
        if (flags & ~(AI_PASSIVE | AI_CANONNAME | AI_NUMERICHOST | AI_NUMERICSERV)) return reject(WSA.EINVAL);
        if (type && type !== SOCK_STREAM && type !== SOCK_DGRAM) return reject(WSA.ESOCKTNOSUPPORT);
        if (protocol && (protocol !== 6 && protocol !== 17 || (type && protocol !== (type === SOCK_STREAM ? 6 : 17)))) {
            return reject(WSA.EPROTONOSUPPORT);
        }
        let port = 0;
        if (service !== null) {
            if (/^\d+$/.test(service)) port = Number(service);
            else if (flags & AI_NUMERICSERV) return reject(HOST_NOT_FOUND);
            else if (service === "http") port = 80;
            else if (service === "https") port = 443;
            else return reject(TYPE_NOT_FOUND);
            if (port > 65535) return reject(TYPE_NOT_FOUND);
        }
        const addresses = localAddresses(table.network, name, family, port, flags);
        const canonical = flags & AI_CANONNAME ? encoder.encode((name || virtualHostName(table.network)) + "\0") : null;
        // One allocation owns the whole chain. Never follow mutable guest pointers during free.
        const stride = 80, bytes = stride * addresses.length;
        const block = heap.alloc(bytes + (canonical?.length ?? 0), true);
        if (!block) return reject(WSA.ENOBUFS);
        for (let i = 0; i < addresses.length; ++i) {
            const addr = addresses[i], node = block + BigInt(i * stride);
            memory.set32(node + 4n, addr.family);
            memory.set32(node + 8n, type);
            memory.set32(node + 12n, protocol);
            memory.set64(node + 16n, BigInt(addressLength(addr.family)));
            memory.set64(node + 32n, node + 48n);
            if (i + 1 < addresses.length) memory.set64(node + 40n, node + BigInt(stride));
            writeAddress(memory, node + 48n, addr);
        }
        if (canonical) {
            memory.set64(block + 24n, block + BigInt(bytes));
            memory.bytes(block + BigInt(bytes), canonical.length, WRITE).set(canonical);
        }
        resolutions.add(block);
        memory.set64(result, block);
        return 0;
    }, "code");
    api("freeaddrinfo", c => {
        const p = c.arg(0);
        if (resolutions.delete(p)) heap.free(p);
    });
    return { dispose };
}
