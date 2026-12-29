/**
 * Requests on sockets that can go on after the call that has made them. The program learns from its
 * OVERLAPPED how one has ended, and that it has from an event, a completion port or a completion routine.
 */
import { WSA, WsaFailure, type WsaIoPurpose, type WsaNativeIoLease, type WsaSocketTable } from "../../modules/wsa-network";
import { readHandle, type GuestKernel, type GuestMemory } from "../guest";
import type { CompletionPorts, SocketFile } from "../kernel32/completion-ports";
import { INVALID_HANDLE, OPERATION_ABORTED } from "../kernel32/file-guest";
import { OVERLAPPED, STATUS_PENDING } from "../kernel32/overlapped";
import { dword, pointer, reject, writeOutput, type Output } from "./socket-guest";
import { STATUS_CONNECTION_ABORTED, statusOfFailure, statusOfSocketError } from "./status";
import { wouldBlock } from "./waiting";

export interface Outcome {
    readonly bytes: number;
    /** The flags of a datagram. */
    readonly flags?: number;
    readonly error?: number;
    /** For an error that has more than one. */
    readonly status?: number;
    readonly output?: readonly Output[];
}

/** A completion routine of the thread that has made the request. */
export interface Routine {
    run(status: number, bytes: number, flags: number): void;
    /** It will not run. */
    drop?(): void;
}

export interface SocketRequest {
    readonly socket: number;
    /** Where the OVERLAPPED is, which the program can write to. */
    readonly overlapped: number;
    /** Of the requests in one lane, the one that was made first ends first. Without a lane a request waits for no other. */
    readonly lane?: "read" | "urgent" | "write" | "control";
    readonly purpose?: WsaIoPurpose;
    /** The socket that AcceptEx gives the connection to. */
    readonly target?: number;
    /**
     * Returns the function that does the work. As long as it fails with WSAEWOULDBLOCK the request is pending, and it is
     * called again. If it fails otherwise the first time, the call fails, and nobody hears of a request.
     */
    begin(sockets: WsaSocketTable, target: WsaSocketTable): () => Outcome;
    readonly routine?: Routine;
    /** The call says that the request is pending, also when it is over. */
    readonly pending?: boolean;
    /** The call itself tells the error of a request that is over. Otherwise it says that the request is pending. */
    readonly direct?: boolean;
    /** The status waits for the packet although the call says that all is done. */
    readonly late?: boolean;
    /** The program sees nothing in its OVERLAPPED that says pending. */
    readonly unmarked?: boolean;
    /** The request is one of the kernel, and WSACleanup does not end it. */
    readonly native?: boolean;
    /** Takes back what the work has begun. */
    cancel?(sockets: WsaSocketTable): void;
}

export interface RequestHost {
    readonly memory: GuestMemory;
    readonly kernel: Pick<GuestKernel, "getCurrentThreadId" | "setEvent" | "resetEvent">;
    readonly ports: CompletionPorts;
    /** Another number for the next program. */
    readonly epoch: number;
    /** Writes the output in a turn of its own if it is still `wanted`, and tells `done` whether the program can write there. */
    publish(output: readonly Output[], wanted: () => boolean, done: (written: boolean) => void): void;
}

/** Hears how the request has ended, or nothing when that is of no use to anybody any more. */
type Observer = (outcome?: Outcome) => void;

const STREAM = 1;

interface Work { readonly run: () => Outcome; readonly leases: readonly WsaNativeIoLease[]; readonly generation: number }

/** A request until the program can see how it has ended. */
interface Live {
    readonly given: SocketRequest;
    readonly file: SocketFile;
    readonly thread: number;
    readonly event: number;
    /** Posts a packet when the socket has a port. */
    readonly posts: boolean;
    readonly held: boolean;
    readonly type: number;
    /** The kernel lets the calling thread wait for every request on the socket. */
    readonly synchronous: boolean;
    /** Closing the socket breaks a connection. */
    readonly connected: boolean;
    readonly epoch: number;
    readonly generation: number;
    readonly nativeGeneration: number;
    readonly observers: Observer[];
    binding?: ReturnType<CompletionPorts["of"]>;
    /** Until it is done. */
    work?: Work;
    /** Only a packet that nobody has taken yet keeps it here. */
    over?: boolean;
}

export class SocketRequests {
    /** By the address of the OVERLAPPED. */
    private readonly live = new Map<number, Live>();
    private busy = false;
    private scheduled = false;

    constructor(readonly sockets: WsaSocketTable, private readonly host: RequestHost) {
        sockets.subscribe(() => { this.resume(); });
    }

    /** What has come of a request that was over at once. Undefined means that it is pending. Fails when there is none. */
    issue(given: SocketRequest): Outcome | undefined {
        const leases: WsaNativeIoLease[] = [];
        try {
            return this.start(given, leases);
        } catch (error) {
            given.routine?.drop?.();
            for (const lease of leases) lease.release();
            throw error;
        }
    }

    private start(given: SocketRequest, leases: WsaNativeIoLease[]): Outcome | undefined {
        const { sockets, live, host: { memory, kernel, ports, epoch } } = this, { socket, overlapped, target, routine } = given;
        const before = live.get(overlapped), at = OVERLAPPED[memory.pointerSize];
        if (before && !before.over) reject(WSA.EINVAL);
        // The object manager ignores the lower two bits. A program sets the first one when it wants no packet.
        const tagged = readHandle(memory, overlapped + at.event), event = routine ? 0 : (tagged & ~3) >>> 0;
        if (event && !kernel.resetEvent(event)) reject(INVALID_HANDLE);
        leases.push(sockets.acquireNativeIo(socket, given.purpose));
        if (target !== undefined) leases.push(sockets.acquireNativeIo(target, "acceptTarget"));
        const own = leases[0]!.table, { type, state, overlapped: asynchronous } = own.get(socket);
        const file: SocketFile = { sockets: sockets.nativeHandleView, id: own.fileObjectId(socket) };
        if (!given.unmarked) memory.setPointer(overlapped + at.internal, STATUS_PENDING);
        const posts = !routine && !(tagged & 1), bound = ports.isBound(file);
        // The kernel takes one or the other.
        if (routine && bound) reject(WSA.EINVAL);
        const request: Live = {
            given, file, thread: kernel.getCurrentThreadId(), event, posts, held: posts && bound && !event, type,
            synchronous: !asynchronous, connected: type === STREAM && state === "connected",
            epoch, generation: sockets.generation, nativeGeneration: sockets.nativeIoGeneration,
            observers: [], binding: posts ? ports.of(file) : undefined,
            work: { run: given.begin(own, (leases[1] ?? leases[0]!).table), leases, generation: own.generation },
        };
        const isNext = !given.lane || ![...live.values()].some(other => !other.over && other.file.id === file.id && other.given.lane === given.lane);
        live.delete(overlapped);
        live.set(overlapped, request);
        let outcome: Outcome | undefined;
        if (isNext) {
            this.busy = true;
            try {
                outcome = request.work!.run();
                if (!given.pending && (!outcome.error || given.direct) && !writeOutput(memory, outcome.output)) reject(WSA.EFAULT);
            } catch (error) {
                if (!wouldBlock(error)) {
                    live.delete(overlapped);
                    throw error;
                }
            } finally {
                this.busy = false;
            }
        }
        if (!outcome) {
            this.resume();
            return undefined;
        }
        const atOnce = !given.pending && (!outcome.error || !!given.direct);
        this.finish(request, outcome, atOnce);
        return atOnce ? outcome : undefined;
    }

    private isWanted({ epoch, given: { native }, generation, nativeGeneration, work }: Live): boolean {
        const { host, sockets } = this;
        return epoch === host.epoch && nativeGeneration === sockets.nativeIoGeneration && (!!native || generation === sockets.generation) &&
            (!work || work.generation === work.leases[0]!.table.generation);
    }

    /** `atOnce`: the call tells how it has ended, and `outcome.output` is written. */
    private finish(request: Live, outcome: Outcome, atOnce: boolean): void {
        const { host } = this, { memory, ports } = host, { given: { overlapped, late, routine } } = request;
        const { bytes, flags = 0, error = 0, status = statusOfSocketError(error), output = [] } = outcome, at = OVERLAPPED[memory.pointerSize];
        this.release(request);
        // The file can have got its port meanwhile. It has no say in when the status is written.
        if (request.posts) request.binding ??= ports.of(request.file);
        const held = request.held && (!atOnce || !!late);
        const result = [pointer(memory, overlapped + at.internalHigh, bytes), dword(overlapped + at.internal, status)];
        const end = () => {
            if (this.live.get(overlapped) === request) this.live.delete(overlapped);
            for (const observer of request.observers.splice(0)) observer(outcome);
        };
        const tell = () => {
            request.over = true;
            if (routine) {
                if (atOnce && error) routine.drop?.();
                else routine.run(status, request.synchronous ? 0 : bytes, flags);
            }
            if (request.event) host.kernel.setEvent(request.event);
            ports.finished(request.binding, bytes, overlapped, status, atOnce, held ? () => {
                if (this.isWanted(request) && writeOutput(memory, result)) end();
            } : undefined);
            if (!held) end();
        };
        if (atOnce) {
            if (!held) writeOutput(memory, result);
            tell();
            return;
        }
        host.publish(held ? output : [...output, ...result], () => this.isWanted(request), written => {
            // The program has freed its buffer, but it can still be waiting.
            if (written || !output.length) tell();
            else this.finish(request, { bytes: 0, error: WSA.EFAULT }, false);
        });
    }

    private release(request: Live): void {
        const { work } = request;
        request.work = undefined;
        for (const lease of work?.leases ?? []) lease.release();
    }

    /** Its program or its sockets are gone, so nobody hears of it. */
    private drop(request: Live): void {
        this.release(request);
        this.live.delete(request.given.overlapped);
        if (!request.over) request.given.routine?.drop?.();
        for (const observer of request.observers.splice(0)) observer();
    }

    /** Goes on with what is pending. A request can wait for more than its sockets, such as the file that it sends. */
    resume(): void {
        if (this.busy) {
            if (this.scheduled) return;
            this.scheduled = true;
            queueMicrotask(() => {
                this.scheduled = false;
                this.resume();
            });
            return;
        }
        this.busy = true;
        const blocked = new Set<string>();
        try {
            for (const request of this.live.values()) {
                if (!this.isWanted(request)) this.drop(request);
                else if (request.work) this.advance(request, blocked);
            }
        } finally {
            this.busy = false;
        }
    }

    private advance(request: Live, blocked: Set<string>): void {
        const { given: { socket, lane, target }, file: { id }, connected } = request, { run, leases: [own, other] } = request.work!, key = lane && id + lane;
        if (!own!.table.isValid(socket) || (other && !other.table.isValid(target!))) {
            this.finish(request, connected ? { bytes: 0, status: STATUS_CONNECTION_ABORTED, error: WSA.ECONNABORTED } : { bytes: 0, error: OPERATION_ABORTED }, false);
        } else if (!key || !blocked.has(key)) {
            try {
                this.finish(request, run(), false);
            } catch (error) {
                if (!(error instanceof WsaFailure)) throw error;
                if (!wouldBlock(error)) this.finish(request, { bytes: 0, error: error.code, status: statusOfFailure(error.code, request.type) }, false);
                else if (key) blocked.add(key);
            }
        }
    }

    /** Ends requests on the file behind the socket, of one OVERLAPPED or of one thread if there is one given. Returns how many. */
    cancel(socket: number, overlapped = 0, thread?: number): number {
        const id = this.sockets.nativeHandleView.fileObjectId(socket);
        let count = 0;
        for (const request of [...this.live.values()]) {
            const { given, file, synchronous, work } = request;
            if (!work || file.id !== id || synchronous || !this.isWanted(request) ||
                (overlapped && given.overlapped !== overlapped) || (thread !== undefined && request.thread !== thread)) continue;
            ++count;
            // What the driver cancels must not count as the end of the work.
            request.work = undefined;
            try {
                given.cancel?.(work.leases[0]!.table);
            } finally {
                request.work = work;
                this.finish(request, { bytes: 0, error: OPERATION_ABORTED }, false);
            }
        }
        return count;
    }

    /** Calls `observer` once when the program can see how the request has ended. Undefined when there is none that has not. */
    observe(socket: number, overlapped: number, observer: Observer): (() => void) | undefined {
        const request = this.live.get(overlapped);
        if (!request || !this.isWanted(request) || request.file.id !== this.sockets.nativeHandleView.fileObjectId(socket)) return undefined;
        const { observers } = request;
        observers.push(observer);
        return () => {
            const index = observers.indexOf(observer);
            if (index >= 0) observers.splice(index, 1);
        };
    }

    /** Resolves as `observe` tells, or is undefined as its result is. */
    ended(socket: number, overlapped: number): Promise<Outcome | undefined> | undefined {
        let tell!: Observer;
        const end = new Promise<Outcome | undefined>(resolve => { tell = resolve; });
        return this.observe(socket, overlapped, tell) && end;
    }

    /** What a savestate would lose. */
    openForSavestate(): string[] {
        const hex = (value: number) => "0x" + value.toString(16);
        return [...this.live.values()].map(({ given: { socket, overlapped } }) => `overlapped request ${hex(overlapped)} on socket ${hex(socket)}`);
    }
}
