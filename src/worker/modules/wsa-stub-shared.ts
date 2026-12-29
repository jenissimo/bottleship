/**
 * Shared Winsock ABI helpers and process-local provider state.
 */

import { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import { Process } from "../core/process";
import { System } from "../core/system";
import { lanNetwork } from "../net/lan-network";
import { WsaFailure, WsaSocketTable } from "./wsa-network";
import { createWsaActorTable } from "./wsa-actor-table";
import { getSocketActorClient } from "../core/process-network";
import { makeNamespaceExports } from "./wsa-namespace";
import { makeNetworkSocketExports } from "./wsa-network-api";
import { readText } from "../winapi/guest";
import { exports32, memory32 } from "../winapi/guest32";
import { layOut } from "../winapi/ws2_32/block";
import { hostAt, layHost, layProtocol, layService, lookUp, NAME_EXPORTS, type Found } from "../winapi/ws2_32/names";
import { NameGuest32 } from "../winapi/ws2_32/names-guest32";
import { requestsOf } from "../winapi/ws2_32/requests-guest32";
import { findProtocol, findService } from "../winapi/ws2_32/services";
import { INET, INET6 } from "../winapi/ws2_32/socket-addresses";
import { after, readBytes } from "../winapi/ws2_32/socket-guest";
import { deferredWrites, type WsaErrorSetter } from "../winapi/ws2_32/socket-guest32";
import { WsaStartupCount } from "../winapi/ws2_32/startup";
export { WsaSocketTable } from "./wsa-network";
export { WsaStartupCount } from "../winapi/ws2_32/startup";

// @participant(winsock)
let nextAsyncTaskHandle = 1;
export function wsaAsyncTaskCounter(next?: number): number {
    if (next !== undefined) nextAsyncTaskHandle = next;
    return nextAsyncTaskHandle;
}

/** Task handles just need to be a nonzero, caller-opaque token — real apps only ever pass
 *  them back to WSACancelAsyncRequest or compare against the WM_* message's wParam. */
function makeAsyncTaskHandle(): number {
    const handle = nextAsyncTaskHandle++;
    if (nextAsyncTaskHandle > 0x7fffffff) nextAsyncTaskHandle = 1;
    return handle;
}

/** Post a WSAAsyncGetXxx completion. lParam packs WSAGETASYNCBUFLEN (low word) / error
 *  WSAGETASYNCERROR (high word), matching the documented MAKELPARAM(buflen, error). */
function postAsyncLookupCompletion(hWnd: number, wMsg: number, task: number, bytesUsed: number, error: number): void {
    if (!hWnd || !wMsg) return;
    const system = System.getInstance();
    const lParam = (((error & 0xffff) << 16) | (bytesUsed & 0xffff)) >>> 0;
    system.windowManager.postMessage(hWnd, wMsg, task >>> 0, lParam);
    system.scheduler.wakeMessageWaiters();
}

export interface AsyncLookupStubs {
    WSACancelAsyncRequest: ThunkImplementation;
    WSAAsyncGetHostByName: ThunkImplementation;
    WSAAsyncGetHostByAddr: ThunkImplementation;
    WSAAsyncGetProtoByName: ThunkImplementation;
    WSAAsyncGetProtoByNumber: ThunkImplementation;
    WSAAsyncGetServByName: ThunkImplementation;
    WSAAsyncGetServByPort: ThunkImplementation;
}
export interface WsaAsyncLookups extends AsyncLookupStubs { pending(): number[]; }

/** The WSAAsyncGetXxx functions return the number of a task at once. A window message tells how it has ended. */
// @refuse(the winsock participant refuses while an asynchronous lookup is pending or its completion is unpublished)
const asyncLookupStates = new WeakMap<Process, WsaAsyncLookups>();
export function wsaAsyncLookupsPending(process: Process): number[] { return asyncLookupStates.get(process)?.pending() ?? []; }
export function createAsyncLookupStubs(setLastError: WsaErrorSetter, owner?: Process): WsaAsyncLookups {
    const process = owner ?? System.getInstance().process;
    if (process) {
        const old = asyncLookupStates.get(process);
        if (old) return old;
    }
    const table = process ? getWsaProcessState(process).table : null;
    const tasks = new Map<number, { controller: AbortController; generation: number }>();
    const publishing = new Map<number, number>();
    const enqueue = (hWnd: number, wMsg: number, buf: number, buflen: number,
        query: (signal: AbortSignal) => Uint8Array | Promise<Uint8Array>): number => {
        if (!process || !table) { setLastError(WSAENETDOWN); return 0; }
        const state = getWsaProcessState(process);
        if (!state.counter.started) { setLastError(WSANOTINITIALISED); return 0; }
        const task = makeAsyncTaskHandle(), controller = new AbortController(), generation = table.generation;
        tasks.set(task, { controller, generation });
        const complete = (image?: Uint8Array, error = 0) => {
            const request = tasks.get(task);
            if (!request || request.generation !== table.generation) { tasks.delete(task); return; }
            // Once publication is queued this request has completed; cancellation now returns WSAEINVAL.
            tasks.delete(task);
            const required = image?.length ?? 0;
            if (image && required > buflen) { image = undefined; error = WSAENOBUFS; }
            if (image && (!buf || !process.addressSpace.validateRange(buf, image.length, "w"))) { image = undefined; error = WSAEFAULT; }
            publishing.set(task, process.resetGeneration);
            process.enqueueCompletion(image ? deferredWrites(buf, image) : [], published => {
                publishing.delete(task);
                if (generation !== table.generation) return;
                postAsyncLookupCompletion(hWnd, wMsg, task, required, published ? error : WSAEFAULT);
            });
        };
        const refuse = (reason: unknown) => {
            if (!(reason instanceof WsaFailure)) throw reason;
            complete(undefined, reason.code);
        };
        queueMicrotask(() => {
            if (!tasks.has(task) || generation !== table.generation) { tasks.delete(task); return; }
            try {
                const result = query(controller.signal);
                if (result instanceof Promise) result.then(image => complete(image), refuse);
                else complete(result);
            } catch (reason) { refuse(reason); }
        });
        setLastError(0); return task;
    };
    if (table) {
        let generation = table.generation;
        table.subscribe(() => {
            if (generation === table.generation) return;
            generation = table.generation;
            for (const request of tasks.values()) request.controller.abort();
            tasks.clear();
        });
    }
    const textAt = (address: number): string => address ? readText(memory32, address, false) ?? "" : "";
    const WSAAsyncGetHostByName: ThunkImplementation = (_ctx, _mem, args) => {
        const [hWnd, wMsg, name, buf, buflen] = args, wanted = textAt(name);
        return enqueue(hWnd, wMsg, buf, buflen, signal =>
            after(lookUp(table!.network, wanted, INET, signal), found => layOut(buf, 4, block => layHost(block, found))));
    };
    const WSAAsyncGetHostByAddr: ThunkImplementation = (_ctx, _mem, args) => {
        const [hWnd, wMsg, address, , type, buf, buflen] = args, size = type === INET6 ? 16 : 4;
        const ip = memory32.readable(address, size) ? readBytes(memory32, address, size) : undefined;
        return enqueue(hWnd, wMsg, buf, buflen, () => {
            if (!ip) throw new WsaFailure(WSAEFAULT);
            return layOut(buf, 4, block => layHost(block, hostAt(table!.network, ip)));
        });
    };
    const protocolLookup = (args: number[], wanted: string | number): number => {
        const [hWnd, wMsg, , buf, buflen] = args;
        return enqueue(hWnd, wMsg, buf, buflen, () => layOut(buf, 4, block => layProtocol(block, findProtocol(wanted))));
    };
    const serviceLookup = (args: number[], wanted: string | number): number => {
        const [hWnd, wMsg, , protocol, buf, buflen] = args, only = textAt(protocol);
        return enqueue(hWnd, wMsg, buf, buflen, () => layOut(buf, 4, block => layService(block, findService(wanted, only))));
    };
    const WSAAsyncGetProtoByName: ThunkImplementation = (_ctx, _mem, args) => protocolLookup(args, textAt(args[2]));
    const WSAAsyncGetProtoByNumber: ThunkImplementation = (_ctx, _mem, args) => protocolLookup(args, args[2]);
    const WSAAsyncGetServByName: ThunkImplementation = (_ctx, _mem, args) => serviceLookup(args, textAt(args[2]));
    const WSAAsyncGetServByPort: ThunkImplementation = (_ctx, _mem, args) => serviceLookup(args, (args[2] & 0xff) << 8 | args[2] >>> 8 & 0xff);
    const WSACancelAsyncRequest: ThunkImplementation = (_ctx, _mem, args) => {
        const request = tasks.get(args[0]);
        if (!request || request.generation !== table?.generation) { setLastError(WSAEINVAL); return SOCKET_ERROR; }
        tasks.delete(args[0]); request.controller.abort(); setLastError(0); return 0;
    };
    const result = { WSAAsyncGetHostByName, WSAAsyncGetHostByAddr, WSAAsyncGetProtoByName,
        WSAAsyncGetProtoByNumber, WSAAsyncGetServByName, WSAAsyncGetServByPort, WSACancelAsyncRequest,
        pending: () => {
            for (const [task, generation] of publishing) if (generation !== process?.resetGeneration) publishing.delete(task);
            return [...tasks.keys(), ...publishing.keys()];
        } };
    if (process) asyncLookupStates.set(process, result);
    return result;
}

export const INVALID_SOCKET = -1;
export const SOCKET_ERROR = -1;

export const WSAENETDOWN = 10050;
export const WSAENOTSOCK = 10038;
export const WSAEWOULDBLOCK = 10035;
export const WSAEFAULT = 10014;
export const WSAENOBUFS = 10055;
export const WSAEINVAL = 10022;
export const WSAEPROTONOSUPPORT = 10043;
export const WSAESOCKTNOSUPPORT = 10044;
export const WSAEAFNOSUPPORT = 10047;
export const WSAVERNOTSUPPORTED = 10092;
export const WSANOTINITIALISED = 10093;

// @transient(fallback counter for exports built without a process; both modules pass the counter of their process state)
export const wsaStartupCount = new WsaStartupCount();

/** Socket exports use the virtual LAN; unavailable providers fail explicitly. */
export function makeSocketExports(
    table: WsaSocketTable,
    setLastError: WsaErrorSetter,
    counter: WsaStartupCount = wsaStartupCount,
    process?: Process,
    legacyIpOptions = false,
): Record<string, ThunkImplementation> {
    const sockets = makeNetworkSocketExports(table, setLastError, counter, process);
    if (legacyIpOptions) {
        // wsock32's pre-Winsock2 IP option namespace: the Winsock 1.1 winsock.h values
        // (IP_MULTICAST_IF=2 ... IP_DONTFRAGMENT=9) differ from ws2ipdef.h; wsock32 maps them.
        const translated: Record<number, number> = { 2: 9, 3: 10, 4: 11, 5: 12, 6: 13, 7: 4, 8: 3 };
        for (const name of ["setsockopt", "getsockopt"]) {
            const implementation = sockets[name]!;
            sockets[name] = (ctx, mem, args) => {
                if (args[1] !== 0 || translated[args[2]] === undefined) return implementation(ctx, mem, args);
                const mapped = args.slice(); mapped[2] = translated[args[2]];
                return implementation(ctx, mem, mapped);
            };
        }
    }
    if (process) {
        const names = new NameGuest32({ table, setError: setLastError, counter, buffers: getWsaProcessState(process).buffers }, process);
        const host = ({ canonicalName, addresses }: Found) => ({
            canonicalName, addresses: addresses.map(({ ip, ip6 }) => ip ?? ip6!), scopeIds: addresses.map(({ scopeId = 0 }) => scopeId),
        });
        Object.assign(sockets, exports32(NAME_EXPORTS, names), makeNamespaceExports(process, table, counter, setLastError,
            (name, signal, version) => after(lookUp(table.network, name, version === 4 ? INET : version === 6 ? INET6 : 0, signal), host)));
    }
    return sockets;
}

export interface WsaGuestBuffers {
    hostent: Map<number, { generation: number; ptr: number }>;
    protoent: number;
    servent: number;
    addrinfo: Map<number, number[]>;
}
export interface WsaProcessState {
    table: WsaSocketTable;
    counter: WsaStartupCount;
    buffers: WsaGuestBuffers;
    setError: WsaErrorSetter;
    getError(): number;
    reset(): void;
}
// @participant(winsock)
const processStates = new WeakMap<Process, WsaProcessState>();
// @transient(host view of socket handles for the kernel handle table; rebuilt on the first lookup)
const nativeHandleProviders = new WeakMap<Process, { table: WsaSocketTable; provider: import('../core/resources/system-resource-provider').ExternalHandleProvider }>();
/** Kernel calls can use an authenticated OS descriptor before loading a Winsock DLL. */
export function getWsaNativeSocketTable(process: Process, socket: number): WsaSocketTable | undefined {
    // All emulated socket aliases occupy this range; unrelated kernel/file handles
    // must not initialize a provider or allocate a socket actor client.
    if (!Number.isInteger(socket) || socket < 0x10000000 || socket > 0x7fffffff) return undefined;
    const table = (processStates.get(process) ?? getWsaProcessState(process)).table;
    // isValid is an actor lookup under this process's PID/epoch, never a Winsock
    // context import. Keep the base identity for shared overlapped queues.
    if (!table.nativeHandleView.isValid(socket)) return undefined;
    let registration = nativeHandleProviders.get(process);
    if (!registration || registration.table !== table) {
        const native = table.nativeHandleView;
        const provider: import('../core/resources/system-resource-provider').ExternalHandleProvider = {
            get(handle) {
                try { return native.isValid(handle) ? { grantedAccess: 0x001f01ff, flags: native.get(handle).handleFlags } : undefined; }
                catch { return undefined; }
            },
            set(handle, attributes) {
                if (attributes.grantedAccess !== 0x001f01ff) return false;
                try { if (!native.isValid(handle)) return false; native.setHandleFlags(handle, 3, attributes.flags); return true; }
                catch { return false; }
            },
        };
        nativeHandleProviders.set(process, registration = { table, provider });
    }
    System.getInstance().resourceProvider.setExternalHandleProvider(process, registration.provider);
    return table;
}
export function hasWsaSocket(process: Process, socket: number): boolean {
    return getWsaNativeSocketTable(process, socket) !== undefined;
}
export function cancelWsaIo(process: Process, socket: number, overlapped = 0, thread?: number): number | null {
    const table = getWsaNativeSocketTable(process, socket);
    return table ? requestsOf(table, process).cancel(socket, overlapped, thread) : null;
}
/** Both DLLs are views of the same per-process provider and per-thread last-error state. */
/** Read-only lookup for Win32 socket-handle bridges; never initializes Winsock. */
export function getWsaSocketTable(process: Process): WsaSocketTable | undefined { return processStates.get(process)?.table; }
export function getWsaProcessState(process: Process): WsaProcessState {
    const old = processStates.get(process);
    if (old) return old;
    const inBrowserWorker = typeof (globalThis as { importScripts?: unknown }).importScripts === "function";
    const table = inBrowserWorker ? createWsaActorTable(lanNetwork, getSocketActorClient) : new WsaSocketTable();
    const counter = new WsaStartupCount(() => table.reset());
    let epoch = 0;
    const thread = () => System.getInstance().scheduler?.getCurrentThreadId?.() ?? 0;
    const setError: WsaErrorSetter = code => { System.getInstance().scheduler.setLastError(code); };
    setError.capture = () => {
        const tid = thread(), generation = epoch, owner = System.getInstance().scheduler, sink = table.blockingErrorSink;
        return code => { if (generation === epoch) { if (sink) sink(code); else owner.setLastErrorForThread(tid, code); } };
    };
    const buffers: WsaGuestBuffers = { hostent: new Map(), protoent: 0, servent: 0, addrinfo: new Map() };
    const state: WsaProcessState = { table, counter, buffers, setError, getError: () => System.getInstance().scheduler.getLastError(),
        reset: () => {
            epoch++; table.reset(); counter.reset();
            buffers.hostent.clear(); buffers.protoent = buffers.servent = 0; buffers.addrinfo.clear();
        } };
    processStates.set(process, state);
    return state;
}

