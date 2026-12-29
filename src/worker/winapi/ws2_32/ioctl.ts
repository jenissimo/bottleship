import { readGuidFromMem } from "../../core/com/typelib/typelib-types";
import { WSA } from "../../modules/wsa-network";
import { encodeInterfaceList, getVirtualNetworkTopology, INTERFACE_INFO_SIZE } from "../../net/virtual-topology";
import type { SharedExports } from "../guest";
import { probeOverlapped, type RequestGuest } from "./overlapped";
import type { Outcome } from "./requests";
import { INET, INET6 } from "./socket-addresses";
import { dword, pointer, probe, readBytes, readU32, reject, socketCall, type Answer } from "./socket-guest";
import { STATUS_BUFFER_TOO_SMALL, WSA_IO_PENDING } from "./status";

const SIO_UDP_CONNRESET = 0x9800000c, SIO_GET_INTERFACE_LIST = 0x4004747f, SIO_GET_EXTENSION_FUNCTION_POINTER = 0xc8000006;
const FIONBIO = 0x8004667e, FIONREAD = 0x4004667f;
const STREAM = 1, DATAGRAM = 2;

/** WSAID_ of each function. */
const EXTENSIONS: Readonly<Record<string, string>> = {
    "b5367df0-cbac-11cf-95ca-00805f48a192": "TransmitFile",
    "b5367df1-cbac-11cf-95ca-00805f48a192": "AcceptEx",
    "b5367df2-cbac-11cf-95ca-00805f48a192": "GetAcceptExSockaddrs",
    "25a207b9-ddf3-4660-8ee9-76e58c74063e": "ConnectEx",
    "7fda2e11-8630-436f-a031-f536a6eec157": "DisconnectEx",
};

interface Buffers { readonly input: number; readonly inputLength: number; readonly output: number; readonly outputLength: number; readonly returned: number }

/** Answers for a request that a function of the control lane has made. */
function answer(outcome: Outcome | undefined, output: Answer["output"] = []): Answer {
    if (!outcome) return { value: -1, error: WSA_IO_PENDING };
    return { value: outcome.error ? -1 : 0, error: outcome.error ?? 0, output };
}

/** The provider for UDP reads one byte, and uses neither the place for output nor the one for its size. */
function setConnectionReset(guest: RequestGuest, socket: number, { input, inputLength, returned }: Buffers, overlapped: number, routine: number): Answer {
    const { memory, sockets, requests } = guest, { type, overlapped: asynchronous } = sockets.get(socket);
    if (!input || !inputLength || !returned) reject(WSA.EFAULT);
    if (type !== DATAGRAM) reject(WSA.EINVAL);
    probe(memory, input, 1);
    // This is done also when there is something wrong with the request.
    sockets.setUdpConnReset(socket, memory.u8(input) !== 0);
    if (!asynchronous || !overlapped) return { value: 0, error: 0 };
    probeOverlapped(guest, overlapped);
    return answer(requests.issue({
        socket, overlapped, lane: "control", late: true, begin: () => () => ({ bytes: 0 }), routine: routine ? guest.routine(routine, overlapped) : undefined,
    }));
}

function listInterfaces(guest: RequestGuest, socket: number, { input, inputLength, output, outputLength, returned }: Buffers, overlapped: number, routine: number): Answer {
    const { memory, sockets, requests } = guest, { af, overlapped: asynchronous } = sockets.get(socket);
    if (!returned) reject(WSA.EFAULT);
    const list = encodeInterfaceList(getVirtualNetworkTopology(sockets.network)), fits = outputLength >= list.length;
    const wrong = inputLength && !memory.readable(input, inputLength) ? WSA.EFAULT : af !== INET ? WSA.EINVAL
        : outputLength && !memory.writable(output, outputLength) ? WSA.EFAULT : 0;
    const found: Outcome = wrong ? { bytes: 0, error: wrong } : {
        bytes: fits ? list.length : 0, output: [{ address: output, data: fits ? list : list.subarray(0, outputLength - outputLength % INTERFACE_INFO_SIZE) }],
        ...fits ? {} : { error: WSA.EFAULT, status: STATUS_BUFFER_TOO_SMALL },
    };
    // A place for the size that the program cannot write to matters only after the list is written.
    if (!overlapped) return answer(found, [...found.output ?? [], dword(returned, found.bytes)]);
    probeOverlapped(guest, overlapped);
    const outcome = requests.issue({
        socket, overlapped, lane: "control", direct: !asynchronous, pending: asynchronous || !memory.writable(returned, 4),
        begin: () => () => wrong ? reject(wrong) : found,
        // On such a socket WinSock makes the request with an OVERLAPPED of its own.
        routine: routine ? guest.routine(routine, overlapped, !asynchronous) : undefined,
    });
    return answer(outcome, outcome && [dword(returned, outcome.bytes)]);
}

function ioctl(
    guest: RequestGuest, socket: number, code: number, input: number, inputLength: number, output: number, outputLength: number, returned: number, overlapped: number, routine: number,
): Answer {
    const { memory, sockets } = guest, { id, af, type } = sockets.get(socket), buffers = { input, inputLength, output, outputLength, returned };
    const isInternet = (af === INET || af === INET6) && (type === STREAM || type === DATAGRAM);
    if (code === SIO_UDP_CONNRESET && isInternet) return setConnectionReset(guest, socket, buffers, overlapped, routine);
    if (code === SIO_GET_INTERFACE_LIST) return listInterfaces(guest, socket, buffers, overlapped, routine);
    probe(memory, returned, 4, true);
    if (code === SIO_GET_EXTENSION_FUNCTION_POINTER) {
        if (inputLength < 16 || outputLength < memory.pointerSize) reject(WSA.EFAULT);
        probe(memory, output, memory.pointerSize, true);
        const name = EXTENSIONS[readGuidFromMem(readBytes(memory, input, 16), 0)];
        if (!name) reject(WSA.EINVAL);
        return { value: 0, error: 0, output: [pointer(memory, output, guest.extension(name)), dword(returned, memory.pointerSize)] };
    }
    if (overlapped || routine) reject(WSA.EOPNOTSUPP);
    if (code === FIONBIO) {
        if (inputLength < 4) reject(WSA.EFAULT);
        sockets.setNonBlocking(id, readU32(memory, input) !== 0);
        return { value: 0, output: [dword(returned, 0)] };
    }
    if (code !== FIONREAD) reject(WSA.EOPNOTSUPP);
    if (outputLength < 4) reject(WSA.EFAULT);
    probe(memory, output, 4, true);
    return { value: 0, error: type === DATAGRAM && isInternet ? 0 : undefined, output: [dword(output, sockets.bytesAvailable(id)), dword(returned, 4)] };
}

export const IOCTL_EXPORTS: SharedExports<RequestGuest> = { WSAIoctl: socketCall<RequestGuest>("hupupuppp:i", ioctl) };
