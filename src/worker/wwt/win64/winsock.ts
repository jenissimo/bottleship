import type { Win64Threads } from "./threads";
import { WSA, WsaFailure, WsaSocketTable, ipv4Address, ipv6Address, type WsaAddress } from "../../modules/wsa-network";
import type { LanNetwork } from "../../net/lan-network";
import { getProcessNetworkNamespace } from "../../core/process-network";
import { parseIpv4, parseIpv6 } from "../../net/netplay-wire";
import { virtualHostName } from "../../net/virtual-topology";
import type { Win64Call, Win64Handler } from "./abi";
import type { Win64Handles } from "./handles";
import type { Win64Heap } from "./heap";
import type { Win64Machine } from "./machine";
import { WRITE, Win64AccessViolation, type Win64Memory } from "./memory";

const WSAVERNOTSUPPORTED = 10092;
const SOCKET_ERROR = -1;
const INVALID_SOCKET = -1n;
const WSADATA_SIZE = 408;

const AF_INET = 2, AF_INET6 = 23;
const HOST_NOT_FOUND = 11001, NO_DATA = 11004, TYPE_NOT_FOUND = 10109;
const FIONBIO = 0x8004667e, FIONREAD = 0x4004667f;
const SOCK_STREAM = 1, SOCK_DGRAM = 2;
const AI_PASSIVE = 1, AI_CANONNAME = 2, AI_NUMERICHOST = 4, AI_NUMERICSERV = 8;
const SOL_SOCKET = 0xffff;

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

function readAddress(memory: Win64Memory, ptr: bigint, length: number): WsaAddress {
    if (length < 2) return reject(WSA.EFAULT);
    const family = memory.view(ptr, 2).getUint16(0, true);
    const size = addressLength(family);
    if (length < size) return reject(WSA.EFAULT);
    const view = memory.view(ptr, size);
    const port = view.getUint16(2);
    if (family === AF_INET) return ipv4Address(memory.bytes(ptr + 4n, 4), port);
    return ipv6Address(memory.bytes(ptr + 8n, 16), port, view.getUint32(24, true), view.getUint32(4));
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

export function installWin64Winsock(machine: Win64Machine, threads: Pick<Win64Threads, "deadline">, handles: Win64Handles, heap: Win64Heap) {
    const { memory } = machine;
    const encoder = new TextEncoder();
    const api = (name: string, fn: Win64Handler) => machine.imports.define("ws2_32.dll", name, fn);
    const open = new Set<bigint>();
    const pending = new Set<() => void>();
    const hostData = new Map<bigint, bigint>();
    const resolutions = new Set<bigint>();
    let sockets: WsaSocketTable | undefined;
    let starts = 0;

    function fail(teb: bigint, code: number, result: number | bigint = SOCKET_ERROR): number | bigint {
        memory.set32(teb + 0x68n, code);
        return result;
    }

    api("WSAGetLastError", c => memory.u32(c.teb + 0x68n));
    api("WSASetLastError", c => memory.set32(c.teb + 0x68n, c.u32(0)));
    api("WSAStartup", c => {
        const version = c.u32(0), major = version & 0xff, minor = (version >> 8) & 0xff;
        if (!major) return WSAVERNOTSUPPORTED;
        const address = c.arg(1);
        if (!memory.valid(address, WSADATA_SIZE, WRITE)) return WSA.EFAULT;
        const negotiated = major > 2 ? 0x202 : major | (Math.min(minor, major === 1 ? 1 : 2) << 8);
        // On Win64 the socket limits and aligned vendor pointer precede both strings.
        const data = memory.bytes(address, WSADATA_SIZE, WRITE);
        data.fill(0);
        const view = memory.view(address, WSADATA_SIZE, WRITE);
        view.setUint16(0, negotiated, true);
        view.setUint16(2, 0x202, true);
        if (major === 1) {
            view.setUint16(4, 32, true);
            view.setUint16(6, 65467, true);
        }
        data.set(encoder.encode("BottleShip virtual LAN"), 16);
        data.set(encoder.encode("Running"), 273);
        ++starts;
        memory.set32(c.teb + 0x68n, 0);
        return 0;
    });
    api("WSACleanup", c => {
        if (!starts) return fail(c.teb, WSA.NOTINITIALISED);
        if (--starts) return 0;
        dispose();
        return 0;
    });

    function dispose() {
        starts = 0;
        const table = sockets;
        sockets = undefined;
        for (const cancel of pending) cancel();
        for (const h of open) handles.close(h);
        table?.reset();
        for (const p of hostData.values()) heap.free(p);
        for (const p of resolutions) heap.free(p);
        hostData.clear();
        resolutions.clear();
    }

    function checked(name: string, fn: SocketHandler, sentinel: SocketResult | "code" = SOCKET_ERROR): void {
        api(name, c => {
            try {
                if (!starts) reject(WSA.NOTINITIALISED);
                sockets ??= new WsaSocketTable(getProcessNetworkNamespace().network);
                return fn(c, sockets);
            } catch (e) {
                const code = socketError(e);
                return fail(c.teb, code, sentinel === "code" ? code : sentinel);
            }
        });
    }

    function idOf(h: bigint): number {
        return handles.data<number>(h, "socket") ?? reject(WSA.ENOTSOCK);
    }

    function publish(table: WsaSocketTable, id: number): bigint {
        const h: bigint = BigInt(handles.create("socket", id, () => {
            open.delete(h);
            if (table.isValid(id)) table.closesocket(id);
        }));
        open.add(h);
        return h;
    }

    // Socket callbacks may be synchronous. Retry in a microtask so the provider
    // has finished updating its queues before a blocking operation consumes them.
    function park(table: WsaSocketTable, teb: bigint, poll: () => SocketResult | undefined,
                  sentinel: SocketResult, timeout?: number, expire?: () => number): void {
        machine.suspendAsync(new Promise<SocketResult>(resolve => {
            let scheduled = false, done = false;
            const cancel = () => check(false);
            pending.add(cancel);
            let cancelDeadline: (() => void) | undefined;
            const unsubscribe = table.subscribe(() => {
                if (scheduled || done) return;
                scheduled = true;
                queueMicrotask(() => check(false));
            });
            function check(expired: boolean) {
                scheduled = false;
                if (done) return;
                let value: SocketResult | undefined;
                try {
                    if (table !== sockets) reject(WSA.EINTR);
                    value = poll();
                    if (value === undefined && expired) value = expire ? expire() : reject(WSA.ETIMEDOUT);
                } catch (e) {
                    value = fail(teb, socketError(e), sentinel);
                }
                if (value === undefined) return;
                done = true;
                pending.delete(cancel);
                unsubscribe();
                cancelDeadline?.();
                resolve(value);
            }
            if (timeout !== undefined) cancelDeadline = threads.deadline(timeout, () => check(true));
        }));
    }

    function io(table: WsaSocketTable, id: number, teb: bigint, action: () => SocketResult,
                sentinel: SocketResult = SOCKET_ERROR, timeout = 0) {
        const state = table.get(id);
        function attempt() {
            try { return action(); } catch (e) {
                if (state.nonBlocking || socketError(e) !== WSA.EWOULDBLOCK) throw e;
            }
        }
        const result = attempt();
        if (result !== undefined) return result;
        park(table, teb, attempt, sentinel, timeout || undefined);
    }

    checked("socket", (c, table) => {
        const af = c.i32(0), type = c.i32(1), protocol = c.i32(2);
        if (af !== AF_INET && af !== AF_INET6) return reject(WSA.EAFNOSUPPORT);
        if (type !== SOCK_STREAM && type !== SOCK_DGRAM) return reject(WSA.ESOCKTNOSUPPORT);
        return publish(table, table.socket(type, af, protocol));
    }, INVALID_SOCKET);
    checked("closesocket", c => {
        const h = c.arg(0);
        idOf(h);
        handles.close(h);
        return 0;
    });
    checked("shutdown", (c, table) => table.shutdown(idOf(c.arg(0)), c.i32(1)));
    checked("bind", (c, table) => table.bind(idOf(c.arg(0)), readAddress(memory, c.arg(1), c.i32(2))));
    checked("getsockname", (c, table) => {
        const address = table.get(idOf(c.arg(0))).local ?? reject(WSA.EINVAL);
        return putAddress(memory, c.arg(1), c.arg(2), address);
    });
    checked("listen", (c, table) => table.listen(idOf(c.arg(0)), c.i32(1), false));
    checked("accept", (c, table) => {
        const id = idOf(c.arg(0)), addr = c.arg(1), len = c.arg(2);
        const size = addressLength(table.get(id).af);
        return io(table, id, c.teb, () => {
            if (addr && (memory.u32(len) < size || !memory.valid(addr, size, WRITE) || !memory.valid(len, 4, WRITE))) {
                return reject(WSA.EFAULT);
            }
            const child = table.accept(id);
            if (addr) putAddress(memory, addr, len, table.get(child).peer!);
            return publish(table, child);
        }, INVALID_SOCKET);
    }, INVALID_SOCKET);
    checked("connect", (c, table) => {
        const id = idOf(c.arg(0)), state = table.get(id);
        const address = readAddress(memory, c.arg(1), c.i32(2));
        if (address.family !== state.af) return reject(WSA.EAFNOSUPPORT);
        try {
            return table.connect(id, address);
        } catch (e) {
            if (state.nonBlocking || socketError(e) !== WSA.EWOULDBLOCK) throw e;
            park(table, c.teb, () => {
                const current = table.get(id);
                if (current.state === "connected") return 0;
                if (current.state !== "connecting") return reject(current.error || WSA.ECONNREFUSED);
            }, SOCKET_ERROR);
        }
    });
    checked("ioctlsocket", (c, table) => {
        const id = idOf(c.arg(0)), command = c.u32(1), ptr = c.arg(2);
        if (command === FIONBIO) table.setNonBlocking(id, !!memory.u32(ptr));
        else if (command === FIONREAD) memory.set32(ptr, table.bytesAvailable(id));
        else return reject(WSA.EINVAL);
        return 0;
    });
    checked("getsockopt", (c, table) => {
        const state = table.get(idOf(c.arg(0))), out = c.arg(3), len = c.arg(4);
        if (c.u32(1) !== SOL_SOCKET) return reject(WSA.ENOPROTOOPT);
        if (memory.u32(len) < 4 || !memory.valid(out, 4, WRITE) || !memory.valid(len, 4, WRITE)) return reject(WSA.EFAULT);
        let value: number;
        switch (c.u32(2)) {
            case 0x1001: value = state.sendLimit; break;
            case 0x1002: value = state.receiveLimit; break;
            case 0x1005: value = state.sendTimeout; break;
            case 0x1006: value = state.receiveTimeout; break;
            case 0x1007:
                value = state.pendingError;
                state.pendingError = 0;
                if (state.type !== SOCK_STREAM && state.error !== WSA.ENETDOWN) state.error = 0;
                memory.set32(c.teb + 0x68n, 0);
                break;
            case 0x1008: value = state.type; break;
            default: return reject(WSA.ENOPROTOOPT);
        }
        memory.set32(out, value);
        memory.set32(len, 4);
        return 0;
    });
    checked("send", (c, table) => {
        const id = idOf(c.arg(0)), ptr = c.arg(1), len = c.i32(2), flags = c.u32(3);
        if (len < 0) return reject(WSA.EINVAL);
        return io(table, id, c.teb, () => table.send(id, len ? memory.bytes(ptr, len) : new Uint8Array(), undefined, flags),
            SOCKET_ERROR, table.get(id).sendTimeout);
    });
    checked("recv", (c, table) => {
        const id = idOf(c.arg(0)), ptr = c.arg(1), len = c.i32(2), flags = c.u32(3);
        if (len < 0) return reject(WSA.EINVAL);
        return io(table, id, c.teb, () => {
            const bytes = len ? memory.bytes(ptr, len, WRITE) : undefined;
            const packet = table.receive(id, len, flags);
            bytes?.set(packet.data);
            if (packet.truncated) return reject(WSA.EMSGSIZE);
            return packet.data.length;
        }, SOCKET_ERROR, table.get(id).receiveTimeout);
    });

    checked("select", (c, table) => {
        const timeout = c.arg(4);
        let duration: number | undefined;
        if (timeout) {
            const view = memory.view(timeout, 8);
            const seconds = view.getInt32(0, true), microseconds = view.getInt32(4, true);
            if (seconds < 0 || microseconds < 0 || microseconds >= 1_000_000) return reject(WSA.EINVAL);
            duration = Math.ceil(seconds * 1000 + microseconds / 1000);
        }
        function descriptorSet(ptr: bigint, ready: (id: number) => boolean) {
            const count = ptr ? memory.u32(ptr) : 0;
            const slots: { h: bigint; id: number }[] = [];
            // The first 64-bit SOCKET is aligned after fd_count, including four bytes of padding.
            if (count > 65536 || (ptr && !memory.valid(ptr, 8 + 8 * count, WRITE))) return reject(WSA.EFAULT);
            for (let i = 0; i < count; i++) {
                const h = memory.u64(ptr + BigInt(8 + 8 * i));
                slots.push({ h, id: idOf(h) });
            }
            return { ptr, slots, ready };
        }
        const sets = [
            descriptorSet(c.arg(1), id => table.readable(id)),
            descriptorSet(c.arg(2), id => table.writable(id)),
            descriptorSet(c.arg(3), id => table.exceptional(id)),
        ];
        if (sets.every(set => !set.slots.length)) return reject(WSA.EINVAL);
        function expire() {
            for (const set of sets) if (set.ptr) memory.set32(set.ptr, 0);
            return 0;
        }
        function poll() {
            const output = sets.map(set => set.slots.filter(slot => set.ready(slot.id)));
            const count = output.reduce((n, slots) => n + slots.length, 0);
            if (!count) return;
            for (let i = 0; i < sets.length; ++i) {
                const ptr = sets[i].ptr;
                if (!ptr) continue;
                memory.set32(ptr, output[i].length);
                for (let j = 0; j < output[i].length; ++j) memory.set64(ptr + BigInt(8 + j * 8), output[i][j].h);
            }
            return count;
        }
        const count = poll();
        if (count) return count;
        if (duration === 0) return expire();
        park(table, c.teb, poll, SOCKET_ERROR, duration, expire);
    });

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
