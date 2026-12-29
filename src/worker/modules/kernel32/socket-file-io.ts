import type { Process } from '../../core/process';
import type { ThunkResult } from '../../core/thunking/thunk-dispatcher';
import { Mem } from '../../core/memory/mem-accessor';
import { System } from '../../core/system';
import { memory32 } from '../../winapi/guest32';
import { socketFile } from '../../winapi/kernel32/completion-ports';
import { ports32 } from '../../winapi/kernel32/completion-ports32';
import { OPERATION_ABORTED } from '../../winapi/kernel32/file-guest';
import { errorOfStatus } from '../../winapi/kernel32/overlapped';
import type { Outcome } from '../../winapi/ws2_32/requests';
import { requestsOf } from '../../winapi/ws2_32/requests-guest32';
import { dword, reject, writeOutput } from '../../winapi/ws2_32/socket-guest';
import { deferredOutput } from '../../winapi/ws2_32/socket-guest32';
import { STATUS_BUFFER_OVERFLOW, statusOfFailure, WSA_IO_PENDING } from '../../winapi/ws2_32/status';
import { sendAttempt, waitOperation } from '../../winapi/ws2_32/waiting';
import { getWsaNativeSocketTable } from '../wsa-stub-shared';
import { WsaFailure, WsaSocketTable, WSA } from '../wsa-network';

const STREAM = 1;

type FileIoAnswer = ThunkResult | Promise<ThunkResult>;
interface SynchronousRequest { objectId: number; table: WsaSocketTable; generation: number; thread: number; epoch: number; cancel(): void; }
// @refuse(a socket read is pending)
const synchronousRequests = new WeakMap<Process, Set<SynchronousRequest>>();
export function pendingSocketFileIoCount(process: Process): number {
    return synchronousRequests.get(process)?.size ?? 0;
}
/** CancelIoEx(NULL) also cancels a synchronous ReadFile using the kernel's private IOSB. */
export function cancelSocketFileIo(process: Process, socket: number, overlapped = 0, thread?: number): number {
    if (overlapped) return 0;
    const table = getWsaNativeSocketTable(process, socket)?.nativeHandleView;
    if (!table) return 0;
    const objectId = table.fileObjectId(socket), generation = table.generation;
    let count = 0;
    for (const request of [...(synchronousRequests.get(process) ?? [])]) {
        if (request.objectId !== objectId || request.table !== table || request.generation !== generation ||
            request.epoch !== process.resetGeneration ||
            (thread !== undefined && request.thread !== thread)) continue;
        count++; request.cancel();
    }
    return count;
}
/** Requests of ReadFile and WriteFile keep their order among those of WinSock, and one call cancels both. */
export function socketFileIo(process: Process, table: WsaSocketTable, direction: 'read' | 'write',
    args: readonly number[], routine = 0): FileIoAnswer {
    const [socket, buffer, length, bytesOut, overlapped] = args.slice(0, 5).map(value => value >>> 0) as [number, number, number, number, number];
    // Kernel file I/O uses the native HANDLE without importing a Winsock alias.
    const descriptor = table.nativeHandleView;
    const { scheduler } = System.getInstance(), thread = scheduler.getCurrentThreadId(), epoch = process.resetGeneration;
    let type = 0;
    // The kernel translates an NTSTATUS to its own errors, not to those of WinSock.
    const fail = (error: number): ThunkResult => {
        if (epoch === process.resetGeneration) scheduler.setLastErrorForThread(thread, errorOfStatus(statusOfFailure(error, type)));
        return { value: 0, stackCleanup: 20 };
    };
    const guard = (ptr: number, size: number, permission: 'r' | 'w' | 'rw' | 'rx') => {
        if (!ptr || ptr + size > 0x100000000 || !process.addressSpace.validateRange(ptr, size, permission)) reject(WSA.EFAULT);
    };
    try {
        if (bytesOut) { guard(bytesOut, 4, 'w'); Mem.writeUint32(bytesOut, 0); }
        const info = descriptor.get(socket), asynchronous = info.overlapped;
        type = info.type;
        if (routine) {
            guard(routine, 1, 'rx');
            if (!asynchronous || ports32.isBound(socketFile(table, socket))) return fail(87);
        }
        if (!overlapped && asynchronous) return fail(87);
        if (overlapped) guard(overlapped, 20, 'rw');
        if (length) guard(buffer, length, direction === 'read' ? 'w' : 'r');
        const payload = direction === 'write' && length ? Mem.readBytes(buffer, length)?.slice() : new Uint8Array(0);
        if (!payload) return fail(WSA.EFAULT);
        const begin = (native: WsaSocketTable): (() => Outcome) => {
            const send = sendAttempt(native, socket, payload);
            return () => {
                if (epoch !== process.resetGeneration) reject(OPERATION_ABORTED);
                if (direction === 'write') return { bytes: send() };
                const { data, truncated } = native.receive(socket, length);
                return { bytes: data.length, output: [{ address: buffer, data }], error: truncated ? WSA.EMSGSIZE : 0 };
            };
        };
        const answer = ({ bytes, error, output = [] }: Outcome, deferred: boolean): ThunkResult => {
            const all = bytesOut && !error ? [...output, dword(bytesOut, bytes)] : output;
            if (error) fail(error);
            if (!deferred && !writeOutput(memory32, all)) return fail(WSA.EFAULT);
            return { value: error ? 0 : 1, stackCleanup: 20, ...(deferred ? { deferredWrites: deferredOutput(all) } : {}) };
        };
        if (overlapped) {
            const requests = requestsOf(table, process);
            const outcome = requests.issue({
                socket, overlapped, begin, lane: direction, native: true, direct: !asynchronous, unmarked: !!routine,
                // A datagram goes on its way after the call.
                pending: direction === 'write' && type !== STREAM && asynchronous && !routine,
                routine: routine ? { run: (status, bytes) => {
                    scheduler.queueIoCompletionApc(thread, routine, status === STATUS_BUFFER_OVERFLOW ? 0 : errorOfStatus(status), bytes, overlapped);
                } } : undefined,
            });
            if (routine) return { value: 1, stackCleanup: 20 };
            // The request has written its output itself.
            if (outcome) return answer({ ...outcome, output: [] }, false);
            if (asynchronous) return fail(WSA_IO_PENDING);
            return requests.ended(socket, overlapped)!.then(({ bytes, error } = { bytes: 0, error: OPERATION_ABORTED }) => answer({ bytes, error }, true));
        }
        // Issued kernel I/O keeps its authorization when this HANDLE closes while
        // another real alias still owns the physical file object.
        const lease = table.acquireNativeIo(socket), native = lease.table, controller = new AbortController();
        let result: Outcome | Promise<Outcome> | undefined;
        try {
            result = native.withBlockingSignal(controller.signal, () =>
                waitOperation(native, socket, begin(native), { poll: direction === 'write', always: true }));
            if (!(result instanceof Promise)) return answer(result, false);
        } finally {
            if (!(result instanceof Promise)) lease.release();
        }
        let requests = synchronousRequests.get(process);
        if (!requests) { requests = new Set(); synchronousRequests.set(process, requests); }
        const pending: SynchronousRequest = { objectId: native.fileObjectId(socket), table: descriptor,
            generation: descriptor.generation, thread, epoch, cancel: () => {
            requests!.delete(pending); controller.abort();
        } };
        requests.add(pending);
        return result.then(value => answer(value, true), error => {
            if (!(error instanceof WsaFailure)) throw error; return fail(error.code);
        }).finally(() => { requests!.delete(pending); lease.release(); });
    } catch (error) {
        if (!(error instanceof WsaFailure)) throw error;
        return fail(error.code);
    }
}
export function trySocketFileEx(direction: 'read' | 'write', args: readonly number[]): FileIoAnswer | null {
    const process = System.getInstance().process;
    const table = process && getWsaNativeSocketTable(process, args[0] >>> 0);
    if (!process || !table) return null;
    if (!args[4]) { System.getInstance().scheduler.setLastError(87); return { value: 0, stackCleanup: 20 }; }
    return socketFileIo(process, table, direction, [args[0], args[1], args[2], 0, args[3]], args[4]);
}
export function trySocketFileIo(direction: 'read' | 'write', args: readonly number[]): FileIoAnswer | null {
    const process = System.getInstance().process;
    const table = process && getWsaNativeSocketTable(process, args[0] >>> 0);
    return process && table ? socketFileIo(process, table, direction, args) : null;
}
