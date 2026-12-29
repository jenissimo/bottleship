/** WinSock calls on sockets. One that has to wait answers with a promise. */
import { validateSocketTriple } from "../../modules/wsa-catalog";
import { WSA, WsaFailure, WsaUdpReceiveFailure, type WsaPacket } from "../../modules/wsa-network";
import { describeWsaAddress, wsaDestinationNeed, wsaListenerLeavesSession } from "../../modules/wsa-network-consent";
import type { NetworkConsentReason } from "../../net/network-consent";
import { readHandle, type GuestMemory, type SharedExports } from "../guest";
import { addressOutput, INET, IPX, readAddress } from "./socket-addresses";
import { after, dword, probe, readBytes, readU32, reject, socketCall, type Answer, type Need, type Output, type SocketFunction, type SocketGuest } from "./socket-guest";
import { SOCKET_OPTION_EXPORTS } from "./socket-options";
import { STARTUP_EXPORTS } from "./startup";
import { receiveAttempt, waitOperation } from "./waiting";

const STREAM = 1, DATAGRAM = 2, RAW = 3;
const MSG_OOB = 1, MSG_DONTROUTE = 4;
/** What a stream takes in one go. */
const STREAM_PART = 16384;

/** What a call that sends to an address needs the network for. */
export function needOfDestination({ memory, sockets }: SocketGuest, operation: string, socket: number, name: number, length: number): NetworkConsentReason | null {
    if (!name || !sockets.isValid(socket)) return null;
    const peer = readAddress(memory, name, length), need = wsaDestinationNeed(peer, sockets.network);
    return need ? { api: "winsock", operation, need, target: describeWsaAddress(peer) } : null;
}

const needOfListener: Need = ({ sockets }, socket) => {
    if (!sockets.isValid(socket)) return null;
    const { type, af, local } = sockets.get(socket);
    return type === STREAM && wsaListenerLeavesSession(local, af)
        ? { api: "winsock", operation: "listen", need: "anyone", target: local ? `port ${local.port}` : undefined } : null;
};

export function openSocket({ sockets }: SocketGuest, af: number, type: number, protocol: number): Answer {
    const error = validateSocketTriple(af, type, protocol);
    if (error) reject(error);
    af ||= protocol >= 1000 ? IPX : INET;
    type ||= protocol === 17 || af === IPX ? DATAGRAM : protocol === 6 ? STREAM : RAW;
    return { value: sockets.socket(type, af, protocol), error: 0 };
}

const listen: SocketFunction = ({ sockets }, socket, backlog) => {
    const signal = sockets.blockingSignal, operation = sockets.network.allocateSocketId();
    const cancel = () => {
        try { sockets.cancelListen(socket, operation); } catch { /* Its owner may be closed already. */ }
    };
    let listening: number | Promise<number>;
    try {
        listening = waitOperation(sockets, socket, () => sockets.listen(socket, backlog, !signal?.aborted, operation), { poll: true, always: true });
    } catch (error) {
        if (signal?.aborted) cancel();
        throw error;
    }
    if (listening instanceof Promise && signal) {
        signal.addEventListener("abort", cancel, { once: true });
        if (signal.aborted) cancel();
        listening = listening.finally(() => signal.removeEventListener("abort", cancel));
    }
    return after(listening, value => ({ value }));
};

const connect: SocketFunction = ({ memory, sockets }, socket, name, length) => {
    const peer = readAddress(memory, name, length), { type, af, nonBlocking } = sockets.get(socket);
    try {
        return { value: sockets.connect(socket, peer), error: type === DATAGRAM && af !== IPX ? 0 : undefined };
    } catch (error) {
        // A nonblocking call has said that it goes on, also when it is over before somebody asks.
        if (!(error instanceof WsaFailure) || error.code !== WSA.EWOULDBLOCK || nonBlocking) throw error;
    }
    const signal = sockets.blockingSignal, cancel = () => sockets.cancelConnect(socket);
    let connected = waitOperation(sockets, socket, () => {
        const { state, error } = sockets.get(socket);
        return state === "connected" ? 0 : reject(error || WSA.EWOULDBLOCK);
    });
    if (connected instanceof Promise && signal) {
        signal.addEventListener("abort", cancel, { once: true });
        connected = connected.finally(() => signal.removeEventListener("abort", cancel));
    }
    return after(connected, value => ({ value }));
};

const accept: SocketFunction = ({ memory, sockets }, socket, name, length) => {
    const output = addressOutput(memory, name, length, sockets.get(socket).af);
    return after(waitOperation(sockets, socket, () => sockets.accept(socket)), value => ({ value, output: output(sockets.get(value).peer!) }));
};

const send: SocketFunction = ({ memory, sockets }, socket, from, length, flags, name = 0, nameLength = 0) => {
    const { id, type, sendTimeout } = sockets.get(socket);
    if (length < 0) reject(WSA.EINVAL);
    if (type !== STREAM && length > sockets.maxMessageSize(id)) reject(WSA.EMSGSIZE);
    if (flags & ~(MSG_OOB | MSG_DONTROUTE)) reject(WSA.EOPNOTSUPP);
    const data = readBytes(memory, from, type === STREAM ? Math.min(length, STREAM_PART) : length);
    const to = name ? readAddress(memory, name, nameLength) : undefined;
    const sent = waitOperation(sockets, socket, () => sockets.send(socket, data, to, flags), { timeout: sendTimeout, poll: true });
    return after(sent, value => ({ value, error: 0 }));
};

const receive = (names: boolean): SocketFunction => ({ memory, sockets }, socket, to, length, flags, name = 0, nameLength = 0) => {
    const { af, type, extendedAddress, receiveTimeout } = sockets.get(socket);
    if (length < 0) reject(WSA.EINVAL);
    if (length) probe(memory, to, length, true);
    // One pointer without the other is wrong before the call takes a datagram away.
    if (names && type === DATAGRAM && af !== IPX && !name !== !nameLength) reject(WSA.EFAULT);
    const source = names ? addressOutput(memory, name, nameLength, af, extendedAddress) : () => [];
    // Of a datagram that is too long the program gets the beginning together with the error.
    const received = ({ data, truncated, from }: WsaPacket): Answer => ({
        value: truncated ? -1 : data.length, error: truncated ? WSA.EMSGSIZE : 0, output: [{ address: to, data }, ...source(from)],
    });
    const failed = (error: unknown): Answer => {
        if (!(error instanceof WsaUdpReceiveFailure)) throw error;
        return { value: -1, error: error.code, output: source(error.from) };
    };
    const attempt = receiveAttempt(sockets, socket, length, flags);
    try {
        const packet = waitOperation(sockets, socket, attempt, { timeout: receiveTimeout, partial: attempt.partial });
        return packet instanceof Promise ? packet.then(received, failed) : received(packet);
    } catch (error) {
        return failed(error);
    }
};

const nameOf = (remote: boolean): SocketFunction => ({ memory, sockets }, socket, name, length) => {
    const { af, type, local, peer, connectedAt, acceptListener, connectContextPending } = sockets.get(socket), address = remote ? peer : local;
    if (!address || (remote && type === STREAM && !connectedAt)) return reject(remote ? WSA.ENOTCONN : WSA.EINVAL);
    if (acceptListener !== undefined || connectContextPending) reject(WSA.EINVAL);
    const output = addressOutput(memory, name, length, af);
    if (!name) reject(WSA.EFAULT);
    return { value: 0, error: 0, output: output(address) };
};

/** The most sockets in an fd_set, whose size a program can define. */
const SET_LIMIT = 65536;

/** fd_set: how many sockets there are, padding on Win64, and the sockets. */
const slotOf = ({ pointerSize }: GuestMemory, set: number, index: number): number => set + pointerSize * (1 + index);

function readSet(memory: GuestMemory, set: number): number[] {
    if (!set) return [];
    const count = readU32(memory, set);
    if (count > SET_LIMIT) reject(WSA.EINVAL);
    probe(memory, set, slotOf(memory, 0, count), true);
    return Array.from({ length: count }, (_, i) => readHandle(memory, slotOf(memory, set, i)));
}

function isInSet({ memory }: SocketGuest, socket: number, set: number): number {
    const count = set ? Math.min(memory.u32(set), SET_LIMIT) : 0;
    for (let i = 0; i < count; ++i) if (readHandle(memory, slotOf(memory, set, i)) === socket) return 1;
    return 0;
}

/** Milliseconds of a timeval, which can have any number of microseconds. A negative time is over at once. */
function readTimeout(memory: GuestMemory, timeval: number): number {
    if (!timeval) return Infinity;
    const seconds = readU32(memory, timeval) | 0, microseconds = readU32(memory, timeval + 4) | 0;
    return Math.max(0, seconds * 1000 + Math.ceil(microseconds / 1000));
}

const select: SocketFunction = ({ memory, sockets }, _count, read, write, except, timeval) => {
    const pointers = [read, write, except], [readers, writers, others] = pointers.map(set => readSet(memory, set)) as [number[], number[], number[]];
    const all = [...readers, ...writers, ...others];
    if (!all.length) reject(WSA.EINVAL);
    for (const socket of all) sockets.get(socket);
    const timeout = readTimeout(memory, timeval), { pointerSize } = memory, { generation, blockingSignal: signal } = sockets;
    const answer = (...ready: number[][]): Answer => ({
        value: ready.reduce((count, set) => count + set.length, 0), error: 0,
        output: pointers.flatMap((set, i): Output[] => {
            if (!set) return [];
            const found = ready[i] ?? [], data = new Uint8Array(pointerSize * found.length), view = new DataView(data.buffer);
            // No socket has more than 31 bits.
            found.forEach((socket, j) => view.setUint32(j * pointerSize, socket, true));
            return [dword(set, found.length), { address: slotOf(memory, set, 0), data }];
        }),
    });
    const check = (): Answer | undefined => {
        if (generation !== sockets.generation) reject(WSA.EINTR);
        const result = answer(
            readers.filter(socket => sockets.readable(socket)), writers.filter(socket => sockets.writable(socket)),
            others.filter(socket => sockets.exceptional(socket)));
        return result.value ? result : undefined;
    };
    const immediate = check();
    if (immediate || !timeout) return immediate ?? answer();
    if (signal?.aborted) reject(WSA.EINTR);
    return new Promise<Answer>((resolve, fail) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const end = () => {
            unsubscribe();
            signal?.removeEventListener("abort", abort);
            clearTimeout(timer);
        };
        const abort = () => { end(); fail(new WsaFailure(WSA.EINTR)); };
        const unsubscribe = sockets.subscribe(() => {
            try {
                const result = check();
                if (!result) return;
                end();
                resolve(result);
            } catch (error) {
                end();
                fail(error);
            }
        });
        signal?.addEventListener("abort", abort, { once: true });
        if (timeout < Infinity) timer = setTimeout(() => { end(); resolve(answer()); }, timeout);
    });
};

const toDestination = (operation: string, first: number): Need => (guest, ...args) => needOfDestination(guest, operation, args[0]!, args[first]!, args[first + 1]!);

export const SOCKET_EXPORTS: SharedExports<SocketGuest> = {
    ...STARTUP_EXPORTS, ...SOCKET_OPTION_EXPORTS,
    socket: socketCall("iii:h", openSocket),
    closesocket: socketCall("h:i", ({ sockets }, socket) => ({ value: sockets.closesocket(socket), error: 0 })),
    bind: socketCall("hpi:i", ({ memory, sockets }, socket, name, length) => ({ value: sockets.bind(socket, readAddress(memory, name, length)), error: 0 })),
    listen: socketCall("hi:i", listen, { need: needOfListener }),
    connect: socketCall("hpi:i", connect, { need: toDestination("connect", 1), refused: WSA.ENETUNREACH }),
    accept: socketCall("hpp:h", accept),
    shutdown: socketCall("hi:i", ({ sockets }, socket, how) => ({ value: sockets.shutdown(socket, how), error: 0 })),
    send: socketCall("hpiu:i", send), recv: socketCall("hpiu:i", receive(false)),
    sendto: socketCall("hpiupi:i", send, { need: toDestination("sendto", 4), refused: WSA.ENETUNREACH }),
    recvfrom: socketCall("hpiupp:i", receive(true)),
    getsockname: socketCall("hpp:i", nameOf(false)), getpeername: socketCall("hpp:i", nameOf(true)),
    select: socketCall("ipppp:i", select), __WSAFDIsSet: ["hp:i", isInSet],
};
