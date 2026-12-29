/** I/O completion ports: threads take packets that the program has posted, or that tell of finished requests on files. */
import { LogCategory, Logger } from "../../core/logger";
import { IO_COMPLETION_MODIFY_STATE } from "../../core/resources/system-resource-provider";
import type { WsaSocketTable } from "../../modules/wsa-network";
import { startTimer } from "../../runtime/long-timer";
import { fail, type GuestMemory, type SharedExports } from "../guest";
import { struct } from "../struct";
import { ACCESS_DENIED, INVALID_HANDLE, INVALID_PARAMETER, NO_SYSTEM_RESOURCES, NOACCESS, type FileHandles, type OpenedFile } from "./file-guest";
import type { HandleGuest } from "./handles";
import { errorOfStatus, succeeded } from "./overlapped";

const TIMED_OUT = 258, PORT_CLOSED = 735;
const NO_FILE = 0xffffffff, INFINITE = 0xffffffff;
const SKIP_PORT_ON_SUCCESS = 1, SKIP_EVENT_OF_HANDLE = 2;

/** A thread that waits for ever is normal. A request whose packet nobody has posted looks the same. */
const SUSPICIOUS_WAIT = 10_000;

export interface Packet {
    readonly bytesTransferred: number;
    /** The key and the address of the OVERLAPPED can be any 64 bits when the program itself has posted them. */
    readonly completionKey: number;
    readonly keyUpper?: number;
    readonly overlapped: number;
    readonly overlappedUpper?: number;
    /** The NTSTATUS of the request. */
    readonly status?: number;
    /** Runs when a thread takes the packet. */
    readonly taken?: () => void;
}

export interface CompletionPort {
    readonly kind: "iocp";
    readonly queue: Packet[];
    /** Its last handle is gone. */
    closed?: boolean;
}

/** What several descriptors of one socket have in common. */
export interface SocketFile { readonly sockets: WsaSocketTable; readonly id: number }
/** What can be bound to a port. */
export type PortFile = OpenedFile | SocketFile & { readonly overlapped: boolean };

export function socketFile(table: WsaSocketTable, socket: number): SocketFile & { readonly overlapped: boolean } {
    const sockets = table.nativeHandleView;
    return { sockets, id: sockets.fileObjectId(socket), overlapped: sockets.get(socket).overlapped };
}

/** How a file reports its requests. */
interface Binding {
    port?: CompletionPort;
    key: number;
    keyUpper: number;
    /** No packet for a request that has succeeded before the call returned. */
    quiet: boolean;
}

/** Makes the result of the call from the packets, or from the error when there are none. */
type Finish = (packets: readonly Packet[], error: number) => number;

interface Waiter {
    readonly alive: () => boolean;
    wake(packets: readonly Packet[], error: number): void;
    /** Ends the wait of a thread that is gone. */
    drop(): void;
}

/** What the files of one program are bound to, and which of its threads wait for packets. */
export class CompletionPorts {
    private readonly files = new Map<OpenedFile, Binding>();
    /** By the id that the socket has in its table. No table gives an id again. */
    private readonly sockets = new Map<WsaSocketTable, Map<number, Binding>>();
    private readonly waiting = new Map<CompletionPort, Waiter[]>();

    of(file: OpenedFile | SocketFile): Binding | undefined {
        return "sockets" in file ? this.sockets.get(file.sockets)?.get(file.id) : this.files.get(file);
    }

    private bindingOf(file: OpenedFile | SocketFile): Binding {
        const binding = this.of(file) ?? { key: 0, keyUpper: 0, quiet: false };
        if (!("sockets" in file)) this.files.set(file, binding);
        else {
            this.forgetClosedSockets();
            const bindings = this.sockets.get(file.sockets) ?? new Map<number, Binding>();
            this.sockets.set(file.sockets, bindings.set(file.id, binding));
        }
        return binding;
    }

    /** Also when the port is gone: a file never gets another one. */
    isBound(file: OpenedFile | SocketFile): boolean { return this.of(file)?.port !== undefined; }

    bind(file: OpenedFile | SocketFile, port: CompletionPort, key: number, keyUpper: number): void {
        Object.assign(this.bindingOf(file), { port, key, keyUpper });
    }

    silence(file: OpenedFile | SocketFile): void { this.bindingOf(file).quiet = true; }

    /** The last handle of the file is closed, and its requests are done. */
    forget(file: OpenedFile): void { this.files.delete(file); }

    private forgetClosedSockets(): void {
        for (const [table, bindings] of this.sockets) {
            for (const id of bindings.keys()) if (!table.hasFileObject(id)) bindings.delete(id);
            if (!bindings.size) this.sockets.delete(table);
        }
    }

    /**
     * A request on a file with this binding has ended. `atOnce`: before the call that made it returned.
     * `taken` runs when the program learns of it.
     */
    finished(binding: Binding | undefined, bytesTransferred: number, overlapped: number, status: number, atOnce: boolean, taken?: () => void): void {
        if (!binding?.port) return;
        const { port, key: completionKey, keyUpper, quiet } = binding;
        if (atOnce && quiet && succeeded(status)) taken?.();
        else this.post(port, {
            bytesTransferred, completionKey, keyUpper, overlapped: overlapped >>> 0, overlappedUpper: Math.floor(overlapped / 2 ** 32), status, taken,
        });
    }

    post(port: CompletionPort, packet: Packet): void {
        if (port.closed) return;
        // The thread that has come last is served first.
        for (let waiter: Waiter | undefined; (waiter = this.waiting.get(port)?.at(-1)); waiter.drop()) {
            if (waiter.alive()) return waiter.wake([packet], 0);
        }
        port.queue.push(packet);
    }

    /** Resolves to what `finish` makes of the next packet, or of the error. */
    wait(port: CompletionPort, timeoutMs: number, alive: () => boolean, finish: Finish): Promise<number> {
        return new Promise(resolve => {
            const waiters = this.waiting.get(port) ?? [];
            const leave = () => {
                stopTimer();
                waiters.splice(waiters.indexOf(waiter), 1);
                if (!waiters.length) this.waiting.delete(port);
            };
            const waiter: Waiter = {
                alive,
                wake(packets, error) { leave(); resolve(alive() ? finish(packets, error) : 0); },
                drop() { leave(); resolve(0); },
            };
            waiters.push(waiter);
            this.waiting.set(port, waiters);
            const stopTimer = timeoutMs === INFINITE
                ? startTimer(SUSPICIOUS_WAIT, () => {
                    Logger.warn(LogCategory.KERNEL32, "A thread has waited 10 s at a completion port. If the program is stuck, some request has not posted its packet");
                })
                : startTimer(timeoutMs, () => { waiter.wake([], TIMED_OUT); });
        });
    }

    /** The last handle of the port is closed. */
    close(port: CompletionPort): void {
        port.closed = true;
        for (const waiter of [...this.waiting.get(port) ?? []]) waiter.wake([], PORT_CLOSED);
    }

    /** The program is over. */
    clear(): void {
        for (const waiter of [...this.waiting.values()].flat()) waiter.drop();
        this.files.clear();
        this.sockets.clear();
    }

    /** Whether there is anything here that a savestate would lose. */
    get inUse(): boolean {
        this.forgetClosedSockets();
        return this.files.size + this.sockets.size + this.waiting.size > 0;
    }
}

export interface PortGuest extends HandleGuest { readonly handles: FileHandles }

/** The port behind a handle that may be used, or the error. */
function portAt({ handles }: PortGuest, handle: number): CompletionPort | number {
    const port = handles.get(handle);
    if (port?.kind !== "iocp") return INVALID_HANDLE;
    return handles.attributes(handle)!.grantedAccess & IO_COMPLETION_MODIFY_STATE ? port as CompletionPort : ACCESS_DENIED;
}

/** Our scheduler lets every thread run that has a packet, whatever number the program allows. */
function createIoCompletionPort(guest: PortGuest, handle: number, existing: number, key: number, keyUpper: number, _threads: number): number {
    const { handles } = guest, { ports } = handles;
    if (handle === NO_FILE && existing) return fail(guest, INVALID_PARAMETER);
    const file = handle === NO_FILE ? undefined : handles.portFile(handle);
    if (handle !== NO_FILE) {
        if (!file) return fail(guest, INVALID_HANDLE);
        if (!file.overlapped || ports.isBound(file)) return fail(guest, INVALID_PARAMETER);
    }
    const port: CompletionPort | number = existing ? portAt(guest, existing) : { kind: "iocp", queue: [] };
    if (typeof port === "number") return fail(guest, port);
    const result = existing || handles.add(port);
    if (!result) return fail(guest, NO_SYSTEM_RESOURCES);
    if (file) ports.bind(file, port, key, keyUpper);
    return result;
}

function postQueuedCompletionStatus(
    guest: PortGuest, handle: number, bytesTransferred: number, completionKey: number, keyUpper: number, overlapped: number, overlappedUpper: number,
): number {
    const port = portAt(guest, handle);
    if (typeof port === "number") return fail(guest, port);
    guest.handles.ports.post(port, { bytesTransferred, completionKey, keyUpper, overlapped, overlappedUpper });
    return 1;
}

/** Hands packets, `most` at most, to `give`, which returns the error of the call. The calling thread waits for the first one. */
function take(guest: PortGuest, port: CompletionPort, most: number, timeoutMs: number, give: (packets: readonly Packet[]) => number): number {
    const { kernel, handles: { ports } } = guest, tell = kernel.captureLastError(), thread = kernel.getCurrentThreadId();
    const finish: Finish = (packets, missing) => {
        for (const { taken } of packets) taken?.();
        const error = missing || give(packets);
        if (error) tell(error);
        return error ? 0 : 1;
    };
    const packets = port.queue.splice(0, most);
    if (packets.length) return finish(packets, 0);
    if (!timeoutMs) return finish(packets, TIMED_OUT);
    return guest.park(ports.wait(port, timeoutMs, () => kernel.isThreadAlive(thread), finish));
}

function setHalves(memory: GuestMemory, address: number, lower: number, upper = 0): void {
    memory.setU32(address, lower);
    if (memory.pointerSize === 8) memory.setU32(address + 4, upper);
}

function getQueuedCompletionStatus(guest: PortGuest, handle: number, count: number, key: number, overlapped: number, timeoutMs: number): number {
    const { memory } = guest, { pointerSize } = memory;
    if (!memory.writable(overlapped, pointerSize)) return guest.fault(overlapped, pointerSize);
    // This is how a program tells a failed call from a failed request.
    setHalves(memory, overlapped, 0);
    if (!memory.writable(key, pointerSize)) return fail(guest, NOACCESS);
    const port = portAt(guest, handle);
    if (typeof port === "number") return fail(guest, port);
    return take(guest, port, 1, timeoutMs, packets => {
        const { bytesTransferred, status = 0, ...packet } = packets[0]!;
        if (memory.writable(count, 4)) memory.setU32(count, bytesTransferred);
        setHalves(memory, key, packet.completionKey, packet.keyUpper);
        setHalves(memory, overlapped, packet.overlapped, packet.overlappedUpper);
        return succeeded(status) ? 0 : errorOfStatus(status);
    });
}

const OVERLAPPED_ENTRY = struct({ key: "ptr", overlapped: "ptr", internal: "ptr", bytes: "u32" });

/** An alertable thread runs its routines the next time that it waits for something else. */
function getQueuedCompletionStatusEx(guest: PortGuest, handle: number, entries: number, most: number, removed: number, timeoutMs: number, _alertable: number): number {
    const { memory } = guest, at = OVERLAPPED_ENTRY[memory.pointerSize];
    if (!entries || !most || !removed) return fail(guest, INVALID_PARAMETER);
    if (!memory.writable(entries, most * at.size) || !memory.writable(removed, 4)) return fail(guest, NOACCESS);
    const port = portAt(guest, handle);
    if (typeof port === "number") return fail(guest, port);
    memory.setU32(removed, 0);
    return take(guest, port, most, timeoutMs, packets => {
        packets.forEach((packet, i) => {
            const entry = entries + i * at.size;
            setHalves(memory, entry + at.key, packet.completionKey, packet.keyUpper);
            setHalves(memory, entry + at.overlapped, packet.overlapped, packet.overlappedUpper);
            setHalves(memory, entry + at.internal, packet.status ?? 0);
            setHalves(memory, entry + at.bytes, packet.bytesTransferred);
        });
        memory.setU32(removed, packets.length);
        return 0;
    });
}

function setFileCompletionNotificationModes(guest: PortGuest, handle: number, modes: number): number {
    const { handles } = guest, file = handles.portFile(handle), flags = modes & 0xff;
    if (!file) return fail(guest, INVALID_HANDLE);
    if (flags & ~(SKIP_PORT_ON_SUCCESS | SKIP_EVENT_OF_HANDLE) || (flags && !file.overlapped)) return fail(guest, INVALID_PARAMETER);
    // A flag stays set. The one for the event only saves Windows work: nobody waits for a file that has it.
    if (flags & SKIP_PORT_ON_SUCCESS) handles.ports.silence(file);
    return 1;
}

export const COMPLETION_PORT_EXPORTS: SharedExports<PortGuest> = {
    CreateIoCompletionPort: ["hhmu:h", createIoCompletionPort], PostQueuedCompletionStatus: ["humm:u", postQueuedCompletionStatus],
    GetQueuedCompletionStatus: ["hpppu:u", getQueuedCompletionStatus], GetQueuedCompletionStatusEx: ["hpupuu:u", getQueuedCompletionStatusEx],
    SetFileCompletionNotificationModes: ["hu:u", setFileCompletionNotificationModes],
};
