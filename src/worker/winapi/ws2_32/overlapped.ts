/** WSASend, WSARecv and what a program asks about them later. With an OVERLAPPED they are requests, and without one they wait as send and recv do. */
import { WSA, type WsaPacket, type WsaSocketTable } from "../../modules/wsa-network";
import type { VfsFileHandle, VirtualFileSystem } from "../../runtime/filesystem/vfs";
import type { GuestMemory, SharedExports } from "../guest";
import { OPERATION_ABORTED } from "../kernel32/file-guest";
import { OVERLAPPED, STATUS_PENDING, succeeded } from "../kernel32/overlapped";
import { struct } from "../struct";
import type { Outcome, Routine, SocketRequest, SocketRequests } from "./requests";
import { addressOutput, IPX, readAddress } from "./socket-addresses";
import { after, dword, probe, readBytes, readU32, reject, socketCall, type Answer, type Output, type SocketGuest } from "./socket-guest";
import { toDestination } from "./sockets";
import { errorOfSocketStatus, WSA_IO_INCOMPLETE, WSA_IO_PENDING } from "./status";
import { receiveAttempt, sendAttempt, STREAM_PART, waitOperation } from "./waiting";

export interface RequestGuest extends SocketGuest {
    readonly requests: SocketRequests;
    readonly files: VirtualFileSystem;
    openFile(handle: number): VfsFileHandle | undefined;
    /** The routine at `address`, for the calling thread. A `hidden` one gets an OVERLAPPED of WinSock instead of the one of the program. */
    routine(address: number, overlapped: number, hidden?: boolean): Routine;
    /** The address of an extension function. */
    extension(name: string): number;
}

const STREAM = 1;
const MSG_OOB = 1, MSG_PEEK = 2, MSG_DONTROUTE = 4;
/** What a program that receives IPX packets learns of one that is too long. */
const MSG_PARTIAL = 0x8000;

export function probeOverlapped({ memory }: SocketGuest, overlapped: number): void {
    probe(memory, overlapped, OVERLAPPED[memory.pointerSize].size, true);
}

const WSABUF = struct({ length: "u32", buffer: "ptr" });
const MOST_BUFFERS = 1024;

interface Buffers { readonly parts: readonly { readonly address: number; readonly length: number }[]; readonly total: number }

function readBuffers(memory: GuestMemory, address: number, count: number, write: boolean): Buffers {
    const at = WSABUF[memory.pointerSize];
    if (!count || count > MOST_BUFFERS) reject(WSA.EINVAL);
    probe(memory, address, count * at.size);
    let total = 0;
    const parts = Array.from({ length: count }, (_, i) => {
        const buffer = address + i * at.size, length = memory.u32(buffer + at.length), start = memory.pointer(buffer + at.buffer);
        total += length;
        if (total > 0xffffffff) reject(WSA.EINVAL);
        if (length) probe(memory, start, length, write);
        return { address: start, length };
    });
    return { parts, total };
}

/** Makes a request for a function that tells how many bytes it was if that is known at once. */
function issue(guest: RequestGuest, request: SocketRequest, count: number): Answer | Promise<Answer> {
    const { requests, sockets } = guest, { socket, overlapped, direct } = request;
    const answer = ({ bytes, error = 0 }: Outcome): Answer => {
        // Of a datagram that is too long the program learns from the request.
        const warned = error === WSA.EMSGSIZE && !direct;
        return { value: error ? -1 : 0, error: warned ? WSA_IO_PENDING : error, output: count && !warned ? [dword(count, bytes)] : [] };
    };
    const outcome = requests.issue(request);
    if (outcome) return answer(outcome);
    if (sockets.get(socket).overlapped) return { value: -1, error: WSA_IO_PENDING };
    // The kernel lets the thread wait for every request on such a socket, whatever its time-outs are.
    return requests.ended(socket, overlapped)!.then(outcome => answer(outcome ?? { bytes: 0, error: OPERATION_ABORTED }));
}

function send(
    guest: RequestGuest, socket: number, buffers: number, count: number, sent: number, flags: number, overlapped: number, routine: number, name = 0, nameLength = 0,
): Answer | Promise<Answer> {
    const { memory, sockets } = guest, { id, type, sendTimeout } = sockets.get(socket);
    if (!overlapped && routine) reject(WSA.EINVAL);
    if (flags & ~(MSG_OOB | MSG_DONTROUTE)) reject(WSA.EOPNOTSUPP);
    if (sent || !overlapped) probe(memory, sent, 4, true);
    const { parts, total } = readBuffers(memory, buffers, count, false);
    if (type !== STREAM && total > sockets.maxMessageSize(id)) reject(WSA.EMSGSIZE);
    const data = new Uint8Array(type === STREAM && !overlapped ? Math.min(total, STREAM_PART) : total);
    let position = 0;
    for (const { address, length } of parts) {
        const part = readBytes(memory, address, Math.min(length, data.length - position));
        data.set(part, position);
        position += part.length;
    }
    const to = name ? readAddress(memory, name, nameLength) : undefined;
    if (!overlapped) {
        const done = waitOperation(sockets, socket, () => sockets.send(socket, data, to, flags), { timeout: sendTimeout, poll: true });
        return after(done, bytes => ({ value: 0, error: 0, output: [dword(sent, bytes)] }));
    }
    probeOverlapped(guest, overlapped);
    return issue(guest, {
        socket, overlapped, lane: "write", routine: routine ? guest.routine(routine, overlapped) : undefined,
        begin(own) {
            const attempt = sendAttempt(own, socket, data, to, flags);
            return () => {
                if (type !== STREAM && !to && !own.get(socket).peer) reject(WSA.ENOTCONN);
                return { bytes: attempt() };
            };
        },
    }, sent);
}

/** Urgent data has not come and still can. Without this a request for it would fail. */
function isUrgentAwaited(sockets: WsaSocketTable, socket: number, flags: number): boolean {
    if (!(flags & MSG_OOB) || flags & ~(MSG_OOB | MSG_PEEK)) return false;
    const { type, state, oob, oobInline, error, eof, readShutdown } = sockets.get(socket);
    return type === STREAM && state === "connected" && !oobInline && oob === null && !error && !eof && !readShutdown;
}

function receive(
    guest: RequestGuest, socket: number, buffers: number, count: number, received: number, flagsAt: number, overlapped: number, routine: number, name = 0, nameLength = 0,
): Answer | Promise<Answer> {
    const { memory, sockets } = guest, { af, type, extendedAddress, receiveTimeout } = sockets.get(socket);
    if (!overlapped && routine) reject(WSA.EINVAL);
    if (received || !overlapped) probe(memory, received, 4, true);
    probe(memory, flagsAt, 4, true);
    const flags = readU32(memory, flagsAt), { parts, total } = readBuffers(memory, buffers, count, true);
    const source = addressOutput(memory, name, nameLength, af, extendedAddress);
    const outcome = ({ data, truncated, from }: WsaPacket): Outcome => {
        const output: Output[] = [], resultFlags = af !== IPX ? 0 : truncated ? MSG_PARTIAL : flags & MSG_OOB;
        let position = 0;
        for (const { address, length } of parts) {
            const part = data.subarray(position, position + length);
            output.push({ address, data: part });
            position += part.length;
        }
        output.push(dword(flagsAt, resultFlags), ...source(from));
        return { bytes: data.length, flags: resultFlags, error: truncated ? WSA.EMSGSIZE : 0, output };
    };
    if (!overlapped) {
        const attempt = receiveAttempt(sockets, socket, total, flags);
        return after(waitOperation(sockets, socket, attempt, { timeout: receiveTimeout, partial: attempt.partial }), packet => {
            const { bytes, error, output = [] } = outcome(packet);
            return { value: error ? -1 : 0, error, output: [...output, dword(received, bytes)] };
        });
    }
    probeOverlapped(guest, overlapped);
    const completion = routine ? guest.routine(routine, overlapped) : undefined;
    if (af !== IPX) memory.setU32(flagsAt, 0);
    return issue(guest, {
        socket, overlapped, lane: type === STREAM && flags & MSG_OOB ? "urgent" : "read", direct: af === IPX, routine: completion,
        begin(own) {
            const attempt = receiveAttempt(own, socket, total, flags);
            return () => isUrgentAwaited(own, socket, flags) ? reject(WSA.EWOULDBLOCK) : outcome(attempt());
        },
    }, received);
}

function getOverlappedResult(guest: RequestGuest, socket: number, overlapped: number, count: number, wait: number, flags: number): Answer | Promise<Answer> {
    const { memory, requests, sockets } = guest, at = OVERLAPPED[memory.pointerSize];
    sockets.get(socket);
    probe(memory, overlapped, at.size);
    probe(memory, count, 4, true);
    probe(memory, flags, 4, true);
    const answer = (): Answer => {
        const status = memory.u32(overlapped + at.internal), done = succeeded(status);
        if (status === STATUS_PENDING) return { value: 0, error: WSA_IO_INCOMPLETE };
        return { value: +done, error: errorOfSocketStatus(status), output: [dword(count, memory.u32(overlapped + at.internalHigh)), ...done ? [dword(flags, 0)] : []] };
    };
    const ended = wait ? requests.ended(socket, overlapped) : undefined;
    return ended ? ended.then(outcome => outcome ? answer() : { value: 0, error: OPERATION_ABORTED }) : answer();
}

const NEED = { need: toDestination("sendto", 5), refused: WSA.ENETUNREACH };

export const OVERLAPPED_SOCKET_EXPORTS: SharedExports<RequestGuest> = {
    WSASend: socketCall<RequestGuest>("hpupupp:i", send),
    WSASendTo: socketCall<RequestGuest>("hpupupipp:i", (guest, socket, buffers, count, sent, flags, name, length, overlapped, routine) =>
        send(guest, socket, buffers, count, sent, flags, overlapped, routine, name, length), NEED),
    WSARecv: socketCall<RequestGuest>("hpupppp:i", receive),
    WSARecvFrom: socketCall<RequestGuest>("hpupppppp:i", (guest, socket, buffers, count, received, flags, name, length, overlapped, routine) =>
        receive(guest, socket, buffers, count, received, flags, overlapped, routine, name, length)),
    WSAGetOverlappedResult: socketCall<RequestGuest>("hppup:u", getOverlappedResult, { failed: 0 }),
};
