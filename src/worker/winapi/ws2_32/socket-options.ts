/** getsockopt, setsockopt and ioctlsocket. */
import { protocolInfo, protocolInfoSize, protocolOf } from "../../modules/wsa-catalog";
import { WSA, type SocketState } from "../../modules/wsa-network";
import { IPX_MAX_PAYLOAD, IPX_NETNUM } from "../../net/lan-network";
import type { SharedExports } from "../guest";
import { INET, INET6, IPX } from "./socket-addresses";
import { dword, probe, readBytes, readU32, reject, socketCall, writableBytes, type Answer, type SocketFunction, type SocketGuest } from "./socket-guest";

const STREAM = 1, DATAGRAM = 2, RAW = 3;
const SOL_SOCKET = 0xffff, IPPROTO_IP = 0, IPPROTO_TCP = 6, IPPROTO_IPV6 = 41, NSPROTO_IPX = 1000;
const SO_ACCEPTCONN = 2, SO_REUSEADDR = 4, SO_KEEPALIVE = 8, SO_BROADCAST = 0x20, SO_LINGER = 0x80, SO_DONTLINGER = 0xffffff7f, SO_OOBINLINE = 0x100;
const SO_SNDBUF = 0x1001, SO_RCVBUF = 0x1002, SO_SNDTIMEO = 0x1005, SO_RCVTIMEO = 0x1006, SO_ERROR = 0x1007, SO_TYPE = 0x1008;
const SO_MAX_MSG_SIZE = 0x2003, SO_PROTOCOL_INFOA = 0x2004, SO_PROTOCOL_INFOW = 0x2005;
const SO_UPDATE_ACCEPT_CONTEXT = 0x700b, SO_CONNECT_TIME = 0x700c, SO_UPDATE_CONNECT_CONTEXT = 0x7010;
const TCP_NODELAY = 1, IPV6_V6ONLY = 27;
const IP_HDRINCL = 2, IP_TOS = 3, IP_TTL = 4, IPV6_UNICAST_HOPS = 4, IPV6_TCLASS = 39;
const IP_MULTICAST_IF = 9, IP_ADD_MEMBERSHIP = 12, IP_DROP_MEMBERSHIP = 13;
const IPX_PTYPE = 0x4000, IPX_FILTERPTYPE = 0x4001, IPX_STOPFILTERPTYPE = 0x4003, IPX_EXTENDED_ADDRESS = 0x4004, IPX_RECVHDR = 0x4005;
const IPX_MAXSIZE = 0x4006, IPX_ADDRESS = 0x4007, IPX_MAX_ADAPTER_NUM = 0x400d, IPX_RECEIVE_BROADCAST = 0x400f;

const OK: Answer = { value: 0, error: 0 }, KEEPS_ERROR: Answer = { value: 0 };
const BUFFER_LIMIT = 1024 * 1024;
const bufferSize = (size: number): number => Math.min(BUFFER_LIMIT, Math.max(1, size));

const isInternet = ({ af }: SocketState): boolean => af === INET || af === INET6;
const isMulticast = ({ af }: SocketState, level: number, option: number): boolean =>
    af === INET && level === IPPROTO_IP && option >= IP_MULTICAST_IF && option <= IP_DROP_MEMBERSHIP;
const isDatagramBuffer = (socket: SocketState, level: number, option: number): boolean =>
    isInternet(socket) && socket.type === DATAGRAM && level === SOL_SOCKET && option === SO_RCVBUF;
const isV6Only = (socket: SocketState, level: number, option: number): boolean => isInternet(socket) && level === IPPROTO_IPV6 && option === IPV6_V6ONLY;
const isTcpSwitch = (socket: SocketState, level: number, option: number): boolean =>
    isInternet(socket) && ((level === SOL_SOCKET && option === SO_KEEPALIVE) || (level === IPPROTO_TCP && option === TCP_NODELAY));
/** Options of the headers of a raw socket, which IPv4 and IPv6 number differently. */
const isIp = ({ af }: SocketState, level: number): boolean => (af === INET && level === IPPROTO_IP) || (af === INET6 && level === IPPROTO_IPV6);
const isHops = (option: number): boolean => option === IP_TTL || option === IPV6_UNICAST_HOPS;
const isServiceType = ({ af }: SocketState, option: number): boolean => option === (af === INET ? IP_TOS : IPV6_TCLASS);

const number = (value: number): Uint8Array => new Uint8Array(new Uint32Array([value]).buffer);
const byte = (value: number): Uint8Array => Uint8Array.of(value);

function setMulticast({ memory, sockets }: SocketGuest, { id, type }: SocketState, option: number, from: number, length: number): Answer {
    if (length < 0 || !from || !memory.readable(from, length)) reject(WSA.EFAULT);
    if (type !== DATAGRAM) reject(WSA.EINVAL);
    if (!length) reject(WSA.EFAULT);
    if (option === IP_ADD_MEMBERSHIP || option === IP_DROP_MEMBERSHIP) {
        if (length < 8) reject(WSA.EFAULT);
        const request = readBytes(memory, from, 8);
        sockets.changeMulticastMembership(id, request.slice(0, 4), request.slice(4, 8), option === IP_ADD_MEMBERSHIP);
        return OK;
    }
    if (option === IP_MULTICAST_IF && length < 4) reject(WSA.EFAULT);
    sockets.setMulticastOption(id, option, length >= 4 ? memory.u32(from) : memory.u8(from));
    return OK;
}

/** Windows probes all of the buffer, and writes the option before its length. */
function getMulticast({ memory, sockets }: SocketGuest, { id, type }: SocketState, option: number, to: number, length: number): Answer {
    if (!to || !length || !memory.readable(length, 4)) return reject(WSA.EFAULT);
    const capacity = memory.i32(length), tellsLength = memory.writable(length, 4);
    if (capacity <= 0) return reject(WSA.EFAULT);
    const refused = (error: number): Answer => tellsLength ? { value: -1, error, output: [dword(length, 0)] } : reject(WSA.EFAULT);
    if (!memory.writable(to, capacity)) return refused(WSA.EFAULT);
    if (option === IP_ADD_MEMBERSHIP || option === IP_DROP_MEMBERSHIP) return refused(WSA.ENOPROTOOPT);
    if (type !== DATAGRAM) return refused(WSA.EINVAL);
    if (option === IP_MULTICAST_IF && capacity < 4) return refused(WSA.EFAULT);
    const value = sockets.getMulticastOption(id, option), data = option === IP_MULTICAST_IF || capacity >= 4 ? number(value) : byte(value);
    const output = [{ address: to, data }];
    return tellsLength ? { value: 0, error: 0, output: [...output, dword(length, data.length)] } : { value: -1, error: WSA.EFAULT, output };
}

function setIpx(socket: SocketState, option: number, value: number): Answer {
    switch (option) {
        case IPX_EXTENDED_ADDRESS: socket.extendedAddress = !!value; return KEEPS_ERROR;
        case IPX_RECVHDR: socket.receiveHeader = !!value; return KEEPS_ERROR;
        case IPX_RECEIVE_BROADCAST: socket.receiveBroadcast = !!value; return KEEPS_ERROR;
    }
    if (value > 255) reject(WSA.EINVAL);
    if (option === IPX_PTYPE) socket.packetType = value;
    else if (option === IPX_FILTERPTYPE) socket.filterPacketType = value;
    else reject(WSA.ENOPROTOOPT);
    return KEEPS_ERROR;
}

function getIpx({ memory, sockets }: SocketGuest, socket: SocketState, option: number, to: number, length: number): Answer {
    const capacity = readU32(memory, length) | 0;
    if (option === IPX_ADDRESS) {
        if (capacity < 24) reject(WSA.EFAULT);
        probe(memory, to, 24, true);
        if (memory.u32(to)) reject(WSA.EINVAL);
        // IPX_ADDRESS_DATA: the adapter, its network and node, no wide area network, its status, the packet size and the speed.
        const data = new Uint8Array(24), view = new DataView(data.buffer);
        data.set(IPX_NETNUM, 4);
        data.set(sockets.network.node, 8);
        data[15] = 1;
        view.setUint32(16, IPX_MAX_PAYLOAD, true);
        view.setUint32(20, 100_000, true);
        return { value: 0, output: [{ address: to, data }, dword(length, 24)] };
    }
    const values: Record<number, number> = {
        [IPX_PTYPE]: socket.packetType, [IPX_FILTERPTYPE]: socket.filterPacketType ?? -1, [IPX_EXTENDED_ADDRESS]: +socket.extendedAddress,
        [IPX_RECVHDR]: +socket.receiveHeader, [IPX_RECEIVE_BROADCAST]: +socket.receiveBroadcast, [IPX_MAXSIZE]: IPX_MAX_PAYLOAD, [IPX_MAX_ADAPTER_NUM]: 1,
    };
    const value = values[option];
    if (value === undefined) return reject(WSA.ENOPROTOOPT);
    if (capacity < 4) reject(WSA.EFAULT);
    probe(memory, to, 4, true);
    return { value: 0, output: [dword(to, value), dword(length, 4)] };
}

function setIp(socket: SocketState, option: number, value: number): Answer {
    if (option === IP_HDRINCL) {
        if (socket.type !== RAW) reject(WSA.EINVAL);
        socket.headerInclude = !!value;
        return KEEPS_ERROR;
    }
    if ((!isHops(option) && !isServiceType(socket, option)) || socket.type !== RAW) reject(WSA.ENOPROTOOPT);
    // -1 gives IPv6 its default back.
    if (value > 255 || value < (isHops(option) && socket.af === INET6 ? -1 : 0)) reject(WSA.EINVAL);
    if (isHops(option)) socket.ipTtl = value; else socket.ipTos = value;
    socket.ipOptionsChanged = true;
    return KEEPS_ERROR;
}

function ipOption(socket: SocketState, option: number): number {
    if (option === IP_HDRINCL) return socket.type === RAW ? +socket.headerInclude : reject(WSA.EINVAL);
    if (socket.type !== RAW) return reject(WSA.ENOPROTOOPT);
    return isHops(option) ? socket.ipTtl : isServiceType(socket, option) ? socket.ipTos : reject(WSA.ENOPROTOOPT);
}

const setsockopt: SocketFunction = (guest, handle, level, option, from, length) => {
    const { memory, sockets } = guest, socket = sockets.get(handle), { id, type } = socket;
    if (isDatagramBuffer(socket, level, option)) {
        if (length < 4) reject(WSA.EFAULT);
        // Kept as it is, also 0. What is received is held to a window that makes sense.
        socket.receiveLimit = readU32(memory, from);
        return OK;
    }
    if (isV6Only(socket, level, option)) {
        const size = type === STREAM ? 4 : 1;
        if (length < size) reject(WSA.EFAULT);
        probe(memory, from, size);
        sockets.setV6Only(id, !!(size === 4 ? memory.u32(from) : memory.u8(from)));
        return OK;
    }
    if (isMulticast(socket, level, option)) return setMulticast(guest, socket, option, from, length);
    if (isTcpSwitch(socket, level, option)) {
        // Windows takes a BOOLEAN, also when the length is 4.
        probe(memory, from, 1);
        if (type !== STREAM) reject(level === IPPROTO_TCP ? WSA.EINVAL : WSA.ENOPROTOOPT);
        if (length < 1) reject(WSA.EFAULT);
        const on = memory.u8(from) !== 0;
        if (level === IPPROTO_TCP) sockets.setNoDelay(id, on); else sockets.setKeepAlive(id, on);
        return KEEPS_ERROR;
    }
    if (socket.af === IPX && level === NSPROTO_IPX) {
        if (option === IPX_STOPFILTERPTYPE) {
            socket.filterPacketType = null;
            return KEEPS_ERROR;
        }
        if (length < 4) reject(WSA.EFAULT);
        return setIpx(socket, option, readU32(memory, from));
    }
    if (isIp(socket, level)) {
        if (length < 4) reject(WSA.EFAULT);
        return setIp(socket, option, readU32(memory, from) | 0);
    }
    if (level === SOL_SOCKET && option === SO_UPDATE_CONNECT_CONTEXT) {
        if ((!socket.connectContextPending && !socket.connectExCompleted) || socket.state !== "connected") reject(WSA.EINVAL);
        socket.connectContextPending = false;
        return OK;
    }
    if (level !== SOL_SOCKET || length < 4) reject(WSA.ENOPROTOOPT);
    const value = readU32(memory, from);
    switch (option) {
        case SO_UPDATE_ACCEPT_CONTEXT:
            if (socket.acceptListenerObjectId === undefined || !sockets.isValid(value) || sockets.fileObjectId(value) !== socket.acceptListenerObjectId) {
                reject(WSA.EINVAL);
            }
            socket.acceptListener = undefined;
            socket.acceptListenerObjectId = undefined;
            break;
        case SO_REUSEADDR: socket.reuse = !!value; break;
        case SO_BROADCAST: socket.broadcast = !!value; break;
        case SO_LINGER:
            socket.lingerEnabled = !!(value & 0xffff);
            socket.lingerSeconds = value >>> 16;
            break;
        case SO_DONTLINGER: socket.lingerEnabled = !value; break;
        case SO_OOBINLINE: sockets.setOobInline(id, !!value); break;
        case SO_SNDBUF: socket.sendLimit = bufferSize(value); break;
        case SO_RCVBUF:
            if (socket.state === "connected" && type === STREAM) reject(WSA.EOPNOTSUPP);
            socket.receiveLimit = bufferSize(value);
            break;
        case SO_SNDTIMEO: socket.sendTimeout = value; break;
        case SO_RCVTIMEO: socket.receiveTimeout = value; break;
        default: reject(WSA.ENOPROTOOPT);
    }
    return KEEPS_ERROR;
};

function takeError(socket: SocketState): number {
    const { pendingError } = socket;
    socket.pendingError = 0;
    if (socket.type !== STREAM && socket.error !== WSA.ENETDOWN) socket.error = 0;
    return pendingError;
}

function socketOption({ sockets }: SocketGuest, socket: SocketState, option: number): number {
    switch (option) {
        case SO_ACCEPTCONN: return +(socket.state === "listening");
        case SO_REUSEADDR: return +socket.reuse;
        case SO_BROADCAST: return +socket.broadcast;
        case SO_LINGER: return +socket.lingerEnabled | socket.lingerSeconds << 16;
        case SO_DONTLINGER: return +!socket.lingerEnabled;
        case SO_OOBINLINE: return +socket.oobInline;
        case SO_SNDBUF: return socket.sendLimit;
        case SO_RCVBUF: return socket.receiveLimit;
        case SO_SNDTIMEO: return socket.sendTimeout;
        case SO_RCVTIMEO: return socket.receiveTimeout;
        case SO_ERROR: return takeError(socket);
        case SO_TYPE: return socket.type;
        case SO_CONNECT_TIME: return socket.state === "connected" ? Math.floor((Date.now() - socket.connectedAt) / 1000) : 0xffffffff;
        case SO_MAX_MSG_SIZE: return sockets.maxMessageSize(socket.id);
        default: return reject(WSA.ENOPROTOOPT);
    }
}

const getsockopt: SocketFunction = (guest, handle, level, option, to, length) => {
    const { memory, sockets } = guest, socket = sockets.get(handle), { type } = socket;
    if (isMulticast(socket, level, option)) return getMulticast(guest, socket, option, to, length);
    probe(memory, length, 4, true);
    const capacity = memory.i32(length);
    if (isDatagramBuffer(socket, level, option)) {
        if (capacity < 0) reject(WSA.EFAULT);
        // Windows clears all of the buffer first, also one that is too short.
        if (capacity) writableBytes(memory, to, capacity).fill(0);
        if (capacity < 4) reject(WSA.EFAULT);
        return { ...OK, output: [dword(to, socket.receiveLimit), dword(length, 4)] };
    }
    if (isV6Only(socket, level, option)) {
        const data = type === STREAM ? number(+socket.v6Only) : byte(+socket.v6Only);
        if (capacity < data.length) return { value: -1, error: WSA.EFAULT, output: type === STREAM ? [dword(length, 0)] : [] };
        probe(memory, to, data.length, true);
        return { ...OK, output: [{ address: to, data }, dword(length, data.length)] };
    }
    if (level === SOL_SOCKET && (option === SO_PROTOCOL_INFOA || option === SO_PROTOCOL_INFOW)) {
        const wide = option === SO_PROTOCOL_INFOW, size = protocolInfoSize(wide);
        if (!to || (wide ? capacity : capacity >>> 0) < size) return { value: -1, error: WSA.EFAULT, output: wide ? [] : [dword(length, size)] };
        const entry = protocolOf(socket) ?? reject(WSA.EPROTONOSUPPORT);
        // The ANSI name is converted into the buffer, whose end stays as it was. The other record is copied as a whole.
        const written = wide ? size : 116 + Math.min(256, entry.name.length + 1);
        probe(memory, to, written, true);
        const data = protocolInfo({ ...entry, protocol: socket.protocol }, wide).subarray(0, written);
        return { ...OK, output: [{ address: to, data }, dword(length, wide ? size : capacity)] };
    }
    if (isTcpSwitch(socket, level, option)) {
        if (capacity < 1) reject(WSA.EFAULT);
        probe(memory, to, 1, true);
        if (type !== STREAM) return level === IPPROTO_TCP ? { value: -1, error: WSA.EINVAL, output: [dword(length, 0)] } : reject(WSA.ENOPROTOOPT);
        return { value: 0, output: [{ address: to, data: byte(+(level === IPPROTO_TCP ? socket.noDelay : socket.keepAlive)) }, dword(length, 1)] };
    }
    if (socket.af === IPX && level === NSPROTO_IPX) return getIpx(guest, socket, option, to, length);
    if (capacity < 4) reject(WSA.EFAULT);
    probe(memory, to, 4, true);
    if (!isIp(socket, level) && level !== SOL_SOCKET) reject(WSA.ENOPROTOOPT);
    const value = isIp(socket, level) ? ipOption(socket, option) : socketOption(guest, socket, option);
    // SO_ERROR is the error that WSAGetLastError would tell, and takes it away.
    return { value: 0, error: level === SOL_SOCKET && option === SO_ERROR ? 0 : undefined, output: [dword(to, value), dword(length, 4)] };
};

const FIONBIO = 0x8004667e, FIONREAD = 0x4004667f, SIOCATMARK = 0x40047307;

const ioctlsocket: SocketFunction = ({ memory, sockets }, handle, command, argument) => {
    const { id } = sockets.get(handle);
    probe(memory, argument, 4, true);
    switch (command) {
        case FIONBIO: sockets.setNonBlocking(id, memory.u32(argument) !== 0); return OK;
        case FIONREAD: return { ...OK, output: [dword(argument, sockets.bytesAvailable(id))] };
        case SIOCATMARK: return { value: 0, output: [dword(argument, +sockets.atMark(id))] };
        default: return reject(WSA.EINVAL);
    }
};

export const SOCKET_OPTION_EXPORTS: SharedExports<SocketGuest> = {
    setsockopt: socketCall("huupi:i", setsockopt), getsockopt: socketCall("huupp:i", getsockopt), ioctlsocket: socketCall("hup:i", ioctlsocket),
};
