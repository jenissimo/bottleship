/** Winsock ABI adapters. Async completions publish guest outputs at dispatcher safe points. */
import type { Process } from "../core/process";
import { wsaProtocols, protocolInfoSize, protocolInfo, protocolOf } from "./wsa-catalog";
import type { WsaActorTable } from "./wsa-actor-table";
import { Mem } from "../core/memory/mem-accessor";
import { isValidAddress } from "../core/memory/address-guard";
import { System } from "../core/system";
import type { DeferredWrite, ThunkImplementation, ThunkResult } from "../core/thunking/thunk-dispatcher";
import { WsaSocketTable, WsaFailure, WSA, type WsaAddress, type WsaPacket, type WsaEventTarget } from "./wsa-network";
import { wsaEventNotifier } from "./wsa-event-notify";
import { gateNetworkThunk } from "../net/network-consent";
import { exports32, memory32 } from "../winapi/guest32";
import { CONVERSION_EXPORTS } from "../winapi/ws2_32/conversions";
import { EXTENSION_EXPORTS } from "../winapi/ws2_32/extensions";
import { IOCTL_EXPORTS } from "../winapi/ws2_32/ioctl";
import { OVERLAPPED_SOCKET_EXPORTS } from "../winapi/ws2_32/overlapped";
import { RequestGuest32 } from "../winapi/ws2_32/requests-guest32";
import { addressOutput, encodeAddress, readAddress } from "../winapi/ws2_32/socket-addresses";
import { probe, readU32 } from "../winapi/ws2_32/socket-guest";
import { deferredOutput, deferredWrites, type WsaErrorSetter } from "../winapi/ws2_32/socket-guest32";
import { needOfDestination, openSocket, SOCKET_EXPORTS } from "../winapi/ws2_32/sockets";
import type { WsaStartupCount } from "../winapi/ws2_32/startup";
import { waitOperation } from "../winapi/ws2_32/waiting";

interface Prepared { value: number; writes?: DeferredWrite[]; error?: number; }
function fail(code: number): never { throw new WsaFailure(code); }
const guard = (address: number, size: number, write = false): void => probe(memory32, address, size, write);
const u32 = (address: number): number => readU32(memory32, address);
function dword(address: number, value: number): DeferredWrite { return { address, value, size: 4 }; }
function publish(result: Prepared, deferred: boolean): number | ThunkResult {
    if (deferred) return { value: result.value, deferredWrites: result.writes };
    for (const w of result.writes ?? []) {
        const ok = w.size === 1 ? Mem.writeUint8(w.address, w.value) :
            w.size === 2 ? Mem.writeUint16(w.address, w.value) : Mem.writeUint32(w.address, w.value);
        if (!ok) fail(WSA.EFAULT);
    }
    return result.value;
}
const address = (name: number, length: number): WsaAddress => readAddress(memory32, name, length);
function outputAddress(name: number, length: number, family: number, extended = false): (address: WsaAddress) => DeferredWrite[] {
    const output = addressOutput(memory32, name, length, family, extended);
    return address => deferredOutput(output(address));
}
function adapt(counter: WsaStartupCount, setError: WsaErrorSetter,
    impl: (args: number[]) => Prepared | Promise<Prepared>, failure = -1): ThunkImplementation {
    return (_ctx, _mem, args) => {
        const report = setError.capture?.() ?? setError;
        const failed = (e: unknown): number => {
            if (!(e instanceof WsaFailure)) throw e;
            report(e.code); return failure;
        };
        try {
            if (!counter.started) fail(WSA.NOTINITIALISED);
            // ThunkDispatcher reuses its argument array across calls/threads.
            const result = impl(args.slice());
            if (result instanceof Promise) return result.then<ThunkResult, ThunkResult>(r => {
                if (r.error !== undefined) report(r.error); return publish(r, true) as ThunkResult;
            }, e => ({ value: failed(e) }));
            const value = publish(result, false); if (result.error !== undefined) report(result.error); return value;
        } catch (e) { return failed(e); }
    };
}
export function makeNetworkSocketExports(table: WsaSocketTable, setError: WsaErrorSetter, counter: WsaStartupCount,
    process?: Process): Record<string, ThunkImplementation> {
    const guest = new RequestGuest32(table, setError, counter, process, () => api);
    const api: Record<string, ThunkImplementation> = exports32({
        ...SOCKET_EXPORTS, ...CONVERSION_EXPORTS, ...OVERLAPPED_SOCKET_EXPORTS, ...IOCTL_EXPORTS, ...EXTENSION_EXPORTS,
    }, guest);
    for (const wide of [false, true]) api[wide ? "WSASocketW" : "WSASocketA"] = adapt(counter, setError, a => {
        let [af, type, protocol] = a.map(v => v | 0);
        if (a[3]) {
            guard(a[3], protocolInfoSize(wide));
            const reserved = u32(a[3] + 112);
            if (reserved) {
                const provider = table as WsaActorTable;
                if (!provider.importDuplicate) fail(WSA.ENETDOWN);
                return { value: provider.importDuplicate(reserved), error: 0 };
            }
            if (af === -1) af = u32(a[3] + 76) | 0;
            if (type === -1) type = u32(a[3] + 88) | 0;
            if (protocol === -1) protocol = u32(a[3] + 92) | 0;
        }
        const { value } = openSocket(guest, af, type, protocol);
        table.get(value).overlapped = !!(a[5] & 1);
        table.setHandleFlags(value, 1, a[5] & 0x80 ? 0 : 1);
        return { value, error: 0 };
    });
    for (const wide of [false, true]) api[wide ? "WSADuplicateSocketW" : "WSADuplicateSocketA"] = adapt(counter, setError, a => {
        const socket = table.get(a[0]), output = a[2]; guard(output, protocolInfoSize(wide), true);
        const provider = table as WsaActorTable;
        if (!provider.duplicate) fail(WSA.ENETDOWN);
        const entry = protocolOf(socket);
        if (!entry) fail(WSA.EPROTONOSUPPORT);
        const image = protocolInfo({ ...entry, protocol: socket.protocol }, wide);
        new DataView(image.buffer).setUint32(112, provider.duplicate(a[0], a[1]), true);
        return { value: 0, error: 0, writes: deferredWrites(output, image) };
    });
    for (const wide of [false, true]) api[wide ? "WSAEnumProtocolsW" : "WSAEnumProtocolsA"] = adapt(counter, setError, a => {
        guard(a[2], 4, true);
        const filter = new Set<number>();
        if (a[0]) {
            let i = 0;
            for (; i < 256; i++) { const protocol = u32(a[0] + 4 * i); if (!protocol) break; filter.add(protocol); }
            if (i === 256) fail(WSA.EFAULT);
        }
        const entries = wsaProtocols.filter(p => !a[0] || filter.has(p.protocol));
        const size = entries.length * protocolInfoSize(wide), capacity = u32(a[2]);
        if (!a[1] || capacity < size) return { value: -1, error: WSA.ENOBUFS, writes: [dword(a[2], size)] };
        if (size) guard(a[1], size, true);
        return { value: entries.length, error: 0, writes: entries.flatMap((entry, i) => deferredWrites(a[1] + i * protocolInfoSize(wide), protocolInfo(entry, wide))) };
    });
    const connectionData = (ptr: number): { length: number; buffer: number } | undefined => {
        if (!ptr) return undefined;
        guard(ptr, 8);
        return { length: u32(ptr), buffer: u32(ptr + 4) };
    };
    const internetDataProvider = (socket: ReturnType<WsaSocketTable["get"]>) =>
        (socket.af === 2 || socket.af === 23) && (socket.type === 1 || socket.type === 2);
    const outboundConnectionData = (ptr: number, datagram: boolean): void => {
        const data = connectionData(ptr);
        if (!data?.length || !data.buffer) return;
        if (datagram) fail(WSA.EINVAL);
        guard(data.buffer, data.length);
    };
    api.WSAConnect = (ctx, mem, args) => {
        const a = args.slice(), report = setError.capture?.() ?? setError;
        const failure = (error: unknown): number => { if (!(error instanceof WsaFailure)) throw error; report(error.code); return -1; };
        try {
            if (!counter.started) fail(WSA.NOTINITIALISED);
            const socket = table.get(a[0]), peer = address(a[1], a[2] | 0), stream = socket.type === 1;
            // Preserve the connection-state errors before touching optional provider buffers.
            if (!internetDataProvider(socket) || !peer.family || socket.disconnected ||
                (stream && socket.state !== "new" && socket.state !== "failed")) return api.connect(ctx, mem, a);
            if (peer.family !== socket.af) fail(WSA.EAFNOSUPPORT);
            if (!peer.port) fail(WSA.EADDRNOTAVAIL);
            // AFD binds before capturing connection data, including an eventual EFAULT.
            if (!socket.local) table.bind(a[0]);
            outboundConnectionData(a[3], !stream);
            const callee = connectionData(a[4]), copyBack = !!callee?.length && !!callee.buffer;
            if (!stream && copyBack) fail(WSA.EINVAL);
            const generation = table.generation, nativeGeneration = table.nativeIoGeneration, processGeneration = process?.resetGeneration;
            const finish = (): number => {
                try {
                    if (generation !== table.generation || nativeGeneration !== table.nativeIoGeneration ||
                        (process && processGeneration !== process.resetGeneration)) fail(WSA.EINTR);
                    if (copyBack) {
                        // Native copies WSABUF fields in order. A protected pointer field
                        // can fault after len was cleared; the TCP connection stays alive.
                        guard(a[4], 4, true); if (!Mem.writeUint32(a[4], 0)) fail(WSA.EFAULT);
                        guard(a[4] + 4, 4, true); if (!Mem.writeUint32(a[4] + 4, 0)) fail(WSA.EFAULT);
                    }
                    report(0); return 0;
                } catch (error) { return failure(error); }
            };
            const answer = api.connect(ctx, mem, a);
            if (answer instanceof Promise) return (answer as Promise<number | ThunkResult>).then<ThunkResult>(value => {
                const result = typeof value === "number" ? { value } : value;
                return result.value ? result : { ...result, value: -1, resumeOnOwner: finish };
            });
            return answer === 0 ? finish() : answer;
        } catch (error) { return failure(error); }
    };
    api.WSASendDisconnect = adapt(counter, setError, a => {
        const socket = table.get(a[0]);
        if (internetDataProvider(socket)) {
            if (socket.type === 1 && socket.state !== "connected") table.shutdown(a[0], 1);
            outboundConnectionData(a[1], socket.type === 2);
        }
        return { value: table.shutdown(a[0], 1), error: 0 };
    });
    api.WSARecvDisconnect = adapt(counter, setError, a => {
        const socket = table.get(a[0]), value = table.shutdown(a[0], 0);
        if (internetDataProvider(socket)) {
            const data = connectionData(a[1]);
            if (data?.length && data.buffer) guard(data.buffer, data.length, true);
        }
        return { value, error: 0 };
    });
    api.WSAAccept = (ctx, mem, args) => {
        if (!args[3]) return api.accept(ctx, mem, args);
        const a = args.slice(0, 5), report = setError.capture?.() ?? setError;
        const failure = (error: unknown): number => {
            if (!(error instanceof WsaFailure)) throw error;
            report(error.code); return -1;
        };
        try {
            if (!counter.started) fail(WSA.NOTINITIALISED);
            if (!isValidAddress(mem, a[3], 1, "rx")) fail(WSA.EFAULT);
            const owner = process ?? System.getInstance().process;
            if (!owner) fail(WSA.EFAULT);
            const socket = table.get(a[0]), out = outputAddress(a[1], a[2], socket.af);
            const begin = (frame: { esp: number; returnAddr?: number; wsaBlockingFrameId?: number }, child: number): ThunkResult => {
                const manager = owner.dispatcher.callbackManager;
                if (!manager) fail(WSA.ENOBUFS);
                const accepted = table.get(child);
                const caller = encodeAddress(accepted.peer!), callee = encodeAddress(accepted.local!);
                const scratch = owner.memory.alloc(36 + caller.length + callee.length, "THUNK_DATA", "rw");
                if (!scratch) fail(WSA.ENOBUFS);
                const id = frame.wsaBlockingFrameId ?? manager.saveSuspendedThunkContext(frame, 20, "WSAAccept condition");
                if (!id) { owner.memory.free(scratch); fail(WSA.ENOBUFS); }
                const writes: DeferredWrite[] = [dword(scratch, caller.length), dword(scratch + 4, scratch + 36),
                    dword(scratch + 8, callee.length), dword(scratch + 12, scratch + 36 + caller.length),
                    dword(scratch + 16, 0), dword(scratch + 20, 0), dword(scratch + 24, 0),
                    dword(scratch + 28, 0), dword(scratch + 32, 0),
                    ...deferredWrites(scratch + 36, caller), ...deferredWrites(scratch + 36 + caller.length, callee)];
                try {
                    publish({ value: 0, writes }, false);
                    const invocation = manager.invokeCallback(a[3],
                        [scratch, 0, 0, 0, scratch + 8, 0, scratch + 16, a[4]], 20, result => {
                            try {
                                if (!table.isValid(child) || !table.isValid(a[0])) fail(WSA.EINTR);
                                if (result === 0) {
                                    const value = publish({ value: child, writes: out(table.get(child).peer!) }, false);
                                    report(0); return typeof value === "number" ? value : value.value;
                                }
                                if (result === 2) { table.deferAccepted(a[0], child); fail(11002); } // WSATRY_AGAIN
                                table.rejectAccepted(child);
                                fail(result === 1 ? WSA.ECONNREFUSED : WSA.EINVAL);
                            } catch (error) { return failure(error); }
                            finally { owner.memory.free(scratch); }
                        }, false, "WSAAccept condition", id);
                    if (!invocation.callbackId) fail(WSA.ENOBUFS);
                    return { value: 0, suspendedForCallback: true, callbackId: invocation.callbackId, stackCleanup: 20, skipStackCheck: true };
                } catch (error) {
                    owner.memory.free(scratch); manager.abandonSuspendedFrame(id); throw error;
                }
            };
            const child = waitOperation(table, a[0], () => table.accept(a[0]));
            if (child instanceof Promise) return child.then<ThunkResult, ThunkResult>(accepted => ({
                value: -1, startCallbackChain: frame => {
                    try { return !!begin(frame, accepted).suspendedForCallback; }
                    catch (error) { if (table.isValid(accepted) && table.isValid(a[0])) table.deferAccepted(a[0], accepted); failure(error); return false; }
                },
            }), error => ({ value: failure(error) }));
            try { return begin(ctx, child); }
            catch (error) { if (table.isValid(child) && table.isValid(a[0])) table.deferAccepted(a[0], child); throw error; }
        } catch (error) { return failure(error); }
    };
    api.WSARecvEx = adapt(counter, setError, a => {
        const socket = table.get(a[0]), length = a[2] | 0;
        guard(a[3], 4, true);
        if (length < 0) fail(WSA.EINVAL);
        if (length) guard(a[1], length, true);
        // Winsock 1 WSARecvEx's flags pointer is output-only; MSG_PEEK in it is ignored.
        const prepare = (packet: WsaPacket): Prepared => ({ value: packet.data.length,
            error: packet.truncated ? WSA.EMSGSIZE : 0,
            writes: [...deferredWrites(a[1], packet.data), dword(a[3], packet.truncated ? 0x8000 : 0)] });
        const failure = (error: unknown): Prepared => {
            if (!(error instanceof WsaFailure)) throw error;
            return { value: -1, error: error.code, writes: [dword(a[3], 0)] };
        };
        try {
            const result = waitOperation(table, a[0], () => table.receive(a[0], length, 0), { timeout: socket.receiveTimeout });
            return result instanceof Promise ? result.then(prepare, failure) : prepare(result);
        } catch (error) { return failure(error); }
    });
    api.WSAAsyncSelect = adapt(counter, setError, a => {
        table.get(a[0]);
        if ((a[3] & ~0x3f) || (a[3] && (!a[1] || !a[2]))) fail(WSA.EINVAL);
        const target: WsaEventTarget | undefined = a[3] ? { kind: "window", hwnd: a[1] >>> 0, message: a[2] >>> 0 } : undefined;
        table.configureEvents(a[0], a[3], target && wsaEventNotifier(a[0], target), target);
        return { value: 0 };
    });
    api.WSAEventSelect = adapt(counter, setError, a => {
        if (a[2] & ~0x3f) fail(WSA.EINVAL);
        if (a[2]) {
            const object = System.getInstance().resourceProvider.getKernelObject(a[1]);
            if (!object || object.kind !== "event") fail(WSA.EINVAL);
        }
        const target: WsaEventTarget | undefined = a[2] ? { kind: "event", handle: a[1] >>> 0 } : undefined;
        table.configureEvents(a[0], a[2], target && wsaEventNotifier(a[0], target), target);
        return { value: 0 };
    });
    api.WSAEnumNetworkEvents = adapt(counter, setError, a => {
        guard(a[2], 44, true);
        if (a[1] && !System.getInstance().scheduler.resetEvent(a[1])) fail(WSA.EINVAL);
        const events = table.enumEvents(a[0]);
        return { value: 0, writes: [dword(a[2], events.mask), ...events.errors.map((v, i) => dword(a[2] + 4 + i * 4, v))] };
    });
    // The network permission that socketCall asks for in the functions that both ABIs have.
    api.WSAConnect = gateNetworkThunk(api.WSAConnect,
        a => counter.started ? needOfDestination(guest, "connect", a[0], a[1], a[2] | 0) : null,
        () => { guest.reporter()(WSA.ENETUNREACH); return -1; });
    return api;
}
