/** The extension functions of mswsock.dll. A program gets their addresses from WSAIoctl. */
import { WSA, WsaFailure } from "../../modules/wsa-network";
import type { SharedExports } from "../guest";
import { ACCESS_DENIED, GENERIC_READ, INVALID_HANDLE, OPERATION_ABORTED } from "../kernel32/file-guest";
import { HANDLE_EOF, OVERLAPPED } from "../kernel32/overlapped";
import { struct } from "../struct";
import { probeOverlapped, type RequestGuest } from "./overlapped";
import type { Outcome, SocketRequest } from "./requests";
import { encodeAddress, INET6, readAddress } from "./socket-addresses";
import { after, dword, pointer, probe, readBytes, readU32, reject, socketCall, type Answer } from "./socket-guest";
import { toDestination } from "./sockets";
import { WSA_IO_PENDING } from "./status";
import { sendAttempt, STREAM_PART, waitOperation, wouldBlock } from "./waiting";

const STREAM = 1;
/** ERROR_READ_FAULT */
const READ_FAULT = 30;

/** The call has said that all is well, so what goes wrong is the end of the request. */
const underway = (work: () => Outcome) => (): Outcome => {
    try {
        return work();
    } catch (error) {
        if (!(error instanceof WsaFailure) || wouldBlock(error)) throw error;
        return { bytes: 0, error: error.code };
    }
};

function issue({ requests }: RequestGuest, request: Omit<SocketRequest, "pending">): Answer {
    requests.issue({ ...request, pending: true });
    return { value: 0, error: WSA_IO_PENDING };
}

/** AcceptEx leaves the length of an address and the address in a room of the buffer, and only GetAcceptExSockaddrs has to find them there. */
const ADDRESS = 16;

function acceptEx(
    guest: RequestGuest, listener: number, target: number, buffer: number, length: number, localRoom: number, remoteRoom: number, received: number, overlapped: number,
): Answer {
    const { memory, sockets } = guest, { af, type, state } = sockets.get(listener), fresh = sockets.get(target), size = af === INET6 ? 28 : 16;
    if (type !== STREAM || state !== "listening" || fresh.af !== af || fresh.type !== STREAM || fresh.local || fresh.state !== "new") reject(WSA.EINVAL);
    if (localRoom < size + ADDRESS || remoteRoom < size + ADDRESS) reject(WSA.EFAULT);
    probe(memory, buffer, length + localRoom + remoteRoom, true);
    if (received) probe(memory, received, 4, true);
    probeOverlapped(guest, overlapped);
    const local = buffer + length, remote = local + localRoom;
    // A client that sends nothing keeps its own request waiting, and nobody else.
    return issue(guest, {
        socket: listener, target, overlapped, purpose: "accept",
        begin(incoming, targets) {
            let accepted = false;
            return underway(() => {
                if (!accepted) incoming.acceptInto(listener, targets, target);
                accepted = true;
                const { local: own, peer } = targets.get(target), data = length ? targets.receive(target, length).data : new Uint8Array(0);
                return {
                    bytes: data.length, output: [
                        { address: buffer, data }, dword(local, size), { address: local + ADDRESS, data: encodeAddress(own!) },
                        dword(remote, size), { address: remote + ADDRESS, data: encodeAddress(peer!) },
                    ],
                };
            });
        },
    });
}

function getAcceptExSockaddrs(
    { memory }: RequestGuest, buffer: number, length: number, localRoom: number, remoteRoom: number, local: number, localLength: number, remote: number, remoteLength: number,
): Answer {
    const { pointerSize } = memory, first = buffer + length;
    for (const [at, size] of [[local, pointerSize], [localLength, 4], [remote, pointerSize], [remoteLength, 4]] as const) probe(memory, at, size, true);
    const output = ([[first, localRoom, local, localLength], [first + localRoom, remoteRoom, remote, remoteLength]] as const).flatMap(([from, room, at, lengthAt]) => {
        probe(memory, from, room);
        const size = readU32(memory, from);
        if (size + ADDRESS > room) reject(WSA.EFAULT);
        return [pointer(memory, at, from + ADDRESS), dword(lengthAt, size)];
    });
    return { value: 0, output };
}

function connectEx(guest: RequestGuest, socket: number, name: number, nameLength: number, from: number, length: number, sent: number, overlapped: number): Answer {
    const { memory, sockets } = guest, { type, state, local } = sockets.get(socket);
    if (type !== STREAM || !local) reject(WSA.EINVAL);
    if (state === "connected") reject(WSA.EISCONN);
    const peer = readAddress(memory, name, nameLength), data = readBytes(memory, from, from ? length : 0);
    if (sent) probe(memory, sent, 4, true);
    probeOverlapped(guest, overlapped);
    return issue(guest, {
        socket, overlapped, lane: "write", purpose: "connect", cancel: own => { own.cancelConnect(socket); },
        begin(own) {
            const send = sendAttempt(own, socket, data);
            let started = false;
            return underway(() => {
                if (!started) {
                    started = true;
                    own.get(socket).originalLocal = local;
                    try {
                        own.connect(socket, peer);
                    } catch (error) {
                        if (!wouldBlock(error)) throw error;
                    }
                }
                const current = own.get(socket);
                if (current.error) reject(current.error);
                if (current.state !== "connected") reject(WSA.EWOULDBLOCK);
                const bytes = data.length ? send() : 0;
                current.connectContextPending = true;
                current.connectExCompleted = true;
                return { bytes };
            });
        },
    });
}

const TF_DISCONNECT = 1, TF_REUSE_SOCKET = 2, TF_WRITE_BEHIND = 4, TF_USE_SYSTEM_THREAD = 0x10, TF_USE_KERNEL_APC = 0x20;

function disconnectEx(guest: RequestGuest, socket: number, overlapped: number, flags: number, reserved: number): Answer | Promise<Answer> {
    const { sockets } = guest, { type, state } = sockets.get(socket), reuse = !!(flags & TF_REUSE_SOCKET);
    if (flags & ~TF_REUSE_SOCKET || reserved) reject(WSA.EINVAL);
    if (type !== STREAM || state !== "connected") reject(WSA.ENOTCONN);
    if (!overlapped) return after(waitOperation(sockets, socket, () => { sockets.disconnect(socket, reuse); }), () => ({ value: 1, error: 0 }));
    probeOverlapped(guest, overlapped);
    return issue(guest, {
        socket, overlapped, lane: "write", purpose: "disconnect",
        begin: own => underway(() => {
            own.disconnect(socket, reuse);
            return { bytes: 0 };
        }),
    });
}

const TRANSMIT_FILE_BUFFERS = struct({ head: "ptr", headLength: "u32", tail: "ptr", tailLength: "u32" });
const FILE_READ_DATA = 1, FILE_PART = 65536;
/** The most that TransmitFile sends, the buffers around the file included. */
const TRANSMIT_LIMIT = 0x7ffffffe;

function transmitFile(
    guest: RequestGuest, socket: number, handle: number, length: number, partLength: number, overlapped: number, buffers: number, flags: number,
): Answer | Promise<Answer> {
    const { memory, sockets, files, requests } = guest, { type, state, sendTimeout } = sockets.get(socket);
    if (type !== STREAM || state !== "connected") reject(WSA.ENOTCONN);
    if (flags & ~(TF_DISCONNECT | TF_REUSE_SOCKET | TF_WRITE_BEHIND | TF_USE_SYSTEM_THREAD | TF_USE_KERNEL_APC)
        || (flags & TF_REUSE_SOCKET && !(flags & TF_DISCONNECT)) || (flags & TF_USE_SYSTEM_THREAD && flags & TF_USE_KERNEL_APC)) reject(WSA.EINVAL);
    if (overlapped) probeOverlapped(guest, overlapped);
    const around = TRANSMIT_FILE_BUFFERS[memory.pointerSize], at = OVERLAPPED[memory.pointerSize];
    if (buffers) probe(memory, buffers, around.size);
    const [head, tail] = ([[around.head, around.headLength], [around.tail, around.tailLength]] as const).map(([start, size]) =>
        buffers ? readBytes(memory, memory.pointer(buffers + start), memory.u32(buffers + size)) : new Uint8Array(0)) as [Uint8Array, Uint8Array];
    const file = handle ? guest.openFile(handle) : undefined;
    if (handle && !file) reject(INVALID_HANDLE);
    if (file && !(file.access & (GENERIC_READ | FILE_READ_DATA))) reject(ACCESS_DENIED);
    const offset = !file ? 0 : overlapped ? memory.u32(overlapped + at.offset) + memory.u32(overlapped + at.offsetHigh) * 2 ** 32 : files.tell(file);
    if (!Number.isSafeInteger(offset)) reject(WSA.EINVAL);
    const available = file ? Math.max(0, files.getFileSize(file.path) - offset) : 0, fileLength = Math.min(length || available, available);
    if (fileLength + head.length + tail.length > TRANSMIT_LIMIT) reject(WSA.EINVAL);

    const cursor = file && files.duplicateHandle(file, offset), { generation } = sockets;
    const read = Math.min(partLength || FILE_PART, FILE_PART), end = head.length + fileLength;
    let sent = 0, part = head, partStart = 0, reading = false, broken = 0;
    /** The part that `sent` is in now. */
    const load = (): void => {
        const { length: count } = part;
        if (broken) reject(broken);
        if (reading) reject(WSA.EWOULDBLOCK);
        if (sent < partStart + count) return;
        partStart = sent;
        if (sent >= end) {
            part = tail;
            return;
        }
        const wanted = Math.min(read, end - sent), cached = files.readSync(cursor!, wanted, "park-preferred");
        const loaded = (data: Uint8Array): void => {
            part = data.slice();
            if (!part.length) broken = HANDLE_EOF;
        };
        if (cached) {
            loaded(cached);
            if (broken) reject(broken);
            return;
        }
        reading = true;
        void files.read(cursor!, wanted).then(loaded, () => { broken = READ_FAULT; }).then(() => {
            reading = false;
            requests.resume();
        });
        reject(WSA.EWOULDBLOCK);
    };
    const work = (own: typeof sockets) => (): Outcome => {
        try {
            if (generation !== sockets.generation) reject(OPERATION_ABORTED);
            while (sent < end + tail.length) {
                load();
                const position = sent - partStart, count = own.send(socket, part.subarray(position, position + STREAM_PART));
                if (!count) reject(WSA.EWOULDBLOCK);
                sent += count;
            }
            if (flags & TF_DISCONNECT) own.disconnect(socket, !!(flags & TF_REUSE_SOCKET));
            return { bytes: sent };
        } catch (error) {
            if (!(error instanceof WsaFailure) || wouldBlock(error)) throw error;
            return { bytes: sent, error: error.code };
        }
    };
    if (overlapped) return issue(guest, { socket, overlapped, lane: "write", purpose: "transmit", begin: work });
    return after(waitOperation(sockets, socket, work(sockets), { timeout: sendTimeout, poll: true, always: true }), ({ error = 0 }) => ({ value: +!error, error }));
}

const FAILED = { failed: 0 };

export const EXTENSION_EXPORTS: SharedExports<RequestGuest> = {
    AcceptEx: socketCall<RequestGuest>("hhpuuupp:u", acceptEx, FAILED),
    GetAcceptExSockaddrs: socketCall<RequestGuest>("puuupppp:u", getAcceptExSockaddrs, { failed: 0, anytime: true }),
    ConnectEx: socketCall<RequestGuest>("hpipupp:u", connectEx, { failed: 0, need: toDestination("connect", 1), refused: WSA.ENETUNREACH }),
    DisconnectEx: socketCall<RequestGuest>("hpuu:u", disconnectEx, FAILED),
    TransmitFile: socketCall<RequestGuest>("hhuuppu:u", transmitFile, FAILED),
};
