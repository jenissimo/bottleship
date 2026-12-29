/** What the NTSTATUS of a request on a socket means to WinSock, and the other way round. */
import { WSA } from "../../modules/wsa-network";
import { OPERATION_ABORTED } from "../kernel32/file-guest";
import { STATUS_PENDING } from "../kernel32/overlapped";

export const WSA_IO_INCOMPLETE = 996, WSA_IO_PENDING = 997;

export const STATUS_BUFFER_OVERFLOW = 0x80000005, STATUS_BUFFER_TOO_SMALL = 0xc0000023;
export const STATUS_CONNECTION_ABORTED = 0xc0000241;
const STATUS_PORT_UNREACHABLE = 0xc000023f;

const DATAGRAM = 2;

/** ERROR_MR_MID_NOT_FOUND */
const UNKNOWN = 317;

/** Where a status or an error is there twice, the first pair translates it. */
const PAIRS: readonly (readonly [status: number, error: number])[] = [
    [0, 0], [STATUS_PENDING, WSA_IO_INCOMPLETE],
    [STATUS_BUFFER_OVERFLOW, WSA.EMSGSIZE],
    [0xc0000005, WSA.EFAULT], // STATUS_ACCESS_VIOLATION
    [STATUS_BUFFER_TOO_SMALL, WSA.EFAULT],
    [0xc0000008, WSA.ENOTSOCK], // STATUS_INVALID_HANDLE
    [0xc000000d, WSA.EINVAL], // STATUS_INVALID_PARAMETER
    [0xc00000b0, WSA.ESHUTDOWN], // STATUS_PIPE_DISCONNECTED
    [0xc00000b5, WSA.ETIMEDOUT], // STATUS_IO_TIMEOUT
    [0xc0000120, OPERATION_ABORTED], [0xc0000120, WSA.EINTR], // STATUS_CANCELLED
    [0xc0000140, WSA.ENOTCONN], [0xc0000140, WSA.EDESTADDRREQ], // STATUS_INVALID_CONNECTION
    [0xc000020d, WSA.ECONNRESET], // STATUS_CONNECTION_RESET
    [0xc0000236, WSA.ECONNREFUSED], // STATUS_CONNECTION_REFUSED
    [0xc000023c, WSA.ENETDOWN], // STATUS_NETWORK_UNREACHABLE
    [STATUS_PORT_UNREACHABLE, WSA.ECONNRESET],
    [STATUS_CONNECTION_ABORTED, WSA.ECONNABORTED],
];

export function errorOfSocketStatus(status: number): number {
    return PAIRS.find(pair => pair[0] === status)?.[1] ?? (status >>> 16 === 0xc001 ? status & 0xffff : UNKNOWN);
}

/** An error without a status of its own becomes one of FACILITY_NTWIN32. */
export function statusOfSocketError(error: number): number {
    return PAIRS.find(pair => pair[1] === error)?.[0] ?? (0xc0010000 | error & 0xffff) >>> 0;
}

/** A datagram socket has no connection that the other side could reset: nobody listens at the port. */
export function statusOfFailure(error: number, type: number): number {
    return error === WSA.ECONNRESET && type === DATAGRAM ? STATUS_PORT_UNREACHABLE : statusOfSocketError(error);
}
