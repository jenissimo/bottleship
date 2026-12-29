/** Winsock ABI adapters. Async completions publish guest outputs at dispatcher safe points. */
import type { Process } from "../core/process";
import { wsaProtocols, protocolInfoSize, protocolInfo, protocolOf } from "./wsa-catalog";
import type { WsaActorTable } from "./wsa-actor-table";
import { getWsaOverlapped, type WsaIoResult } from "./wsa-overlapped";
import { Mem } from "../core/memory/mem-accessor";
import { Marshaler } from "../core/memory/marshaler";
import { writeGuestCode } from "../core/memory/guest-code";
import { parseIpv4, parseIpv6, formatIpv6 } from "../net/netplay-wire";
import { isValidAddress, isValidUserAddress } from "../core/memory/address-guard";
import { getVirtualNetworkTopology, encodeInterfaceList, INTERFACE_INFO_SIZE } from "../net/virtual-topology";
import { System } from "../core/system";
import type { DeferredWrite, ThunkImplementation, ThunkResult } from "../core/thunking/thunk-dispatcher";
import { WsaSocketTable, WsaFailure, WSA, ipv4Address, ipv6Address, type WsaAddress, type WsaPacket, type WsaEventTarget } from "./wsa-network";
import { wsaEventNotifier } from "./wsa-event-notify";
import { IPX_NETNUM } from "../net/lan-network";
import { hasIoCompletionAssociation } from "./kernel32/sync";
import { reserveControlApc } from "./wsa-control-apc";
import { gateNetworkThunk } from "../net/network-consent";
import { exports32, memory32 } from "../winapi/guest32";
import { addressOutput, encodeAddress, readAddress } from "../winapi/ws2_32/socket-addresses";
import { probe, readBytes, readU32 } from "../winapi/ws2_32/socket-guest";
import { deferredOutput, deferredWrites, SocketGuest32, type WsaErrorSetter } from "../winapi/ws2_32/socket-guest32";
import { needOfDestination, openSocket, SOCKET_EXPORTS } from "../winapi/ws2_32/sockets";
import type { WsaStartupCount } from "../winapi/ws2_32/startup";
import { receiveAttempt, waitOperation, type ReceiveAttempt } from "../winapi/ws2_32/waiting";

interface Prepared { value: number; writes?: DeferredWrite[]; error?: number; }
function fail(code: number): never { throw new WsaFailure(code); }
const guard = (address: number, size: number, write = false): void => probe(memory32, address, size, write);
const u32 = (address: number): number => readU32(memory32, address);
const bytes = (address: number, size: number): Uint8Array => readBytes(memory32, address, size);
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
function mapPrepared<T>(result: T | Promise<T>, prepare: (value: T) => Prepared): Prepared | Promise<Prepared> {
    return result instanceof Promise ? result.then(prepare) : prepare(result);
}
export function makeNetworkSocketExports(table: WsaSocketTable, setError: WsaErrorSetter, counter: WsaStartupCount,
    process?: Process): Record<string, ThunkImplementation> {
    const guest = new SocketGuest32(table, setError, counter), api = exports32(SOCKET_EXPORTS, guest);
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
    for (const short of [false, true]) for (const inbound of [false, true]) {
        const name = `WSA${inbound ? "Ntoh" : "Hton"}${short ? "s" : "l"}`;
        api[name] = adapt(counter, setError, a => {
            table.get(a[0]); guard(a[2], short ? 2 : 4, true);
            const value = short ? ((a[1] & 255) << 8) | ((a[1] >>> 8) & 255) :
                ((a[1] & 255) << 24) | ((a[1] & 0xff00) << 8) | ((a[1] >>> 8) & 0xff00) | (a[1] >>> 24);
            return { value: 0, error: 0, writes: [{ address: a[2], value: value >>> 0, size: short ? 2 : 4 }] };
        });
    }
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
    const extensionPointer = (name: string, argc: number): number => {
        const owner = process ?? System.getInstance().process;
        if (!owner?.dispatcher) fail(WSA.ENOBUFS);
        const dispatcher = owner.dispatcher, generator = owner.thunkGenerator;
        let pointer = generator.getExportAddress("__winsock:" + name);
        if (!pointer) {
            const stub = generator.allocateOneStub("__winsock", name, argc, "stdcall", argc * 4);
            writeGuestCode(owner.getCurrentMemory(), stub.code, stub.address); pointer = stub.address;
        }
        dispatcher.register("__winsock", name, api[name]); return pointer;
    };
    api.WSAIoctl = adapt(counter, setError, a => {
        const s = table.get(a[0]);
        if ((a[1] >>> 0) === 0x9800000c && (s.af === 2 || s.af === 23) && (s.type === 1 || s.type === 2)) {
            // Native validates the three required arguments before selecting the TCP/UDP provider.
            // The UDP provider consumes only a BOOLEAN; the non-NULL byte-count and output are unused.
            if (!a[2] || !(a[3] >>> 0) || !a[6]) fail(WSA.EFAULT);
            if (s.type !== 2) fail(WSA.EINVAL);
            const memory = Mem.getView()!;
            if (!isValidUserAddress(memory, a[2], 1, "r")) fail(WSA.EFAULT);
            table.setUdpConnReset(a[0], Mem.readUint8(a[2]) !== 0);
            if (!s.overlapped || !a[7]) return { value: 0, error: 0 };
            if (!isValidUserAddress(memory, a[7], 20, "rw") ||
                (a[8] && !isValidUserAddress(memory, a[8], 1, "rx"))) fail(WSA.EFAULT);
            // The physical toggle precedes the measured IOCP+routine rejection. That error
            // initializes only Internal and promises neither an APC nor an IOCP packet.
            Mem.writeUint32(a[7], 259);
            if (a[8] && hasIoCompletionAssociation(a[0])) fail(WSA.EINVAL);
            const event = u32(a[7] + 16);
            const deferred = !a[8] && !(event & 1) && !(event & ~3) && hasIoCompletionAssociation(a[0]);
            const provider = overlap(), lease = table.acquireNativeIo(a[0]);
            return provider.issue(a[0], a[7], a[8], "control", () => ({ bytes: 0, flags: 0, writes: [] }),
                () => [], true, undefined,
                { nativeIoLease: lease, initializePending: false, immediateErrorHasNoCompletion: true,
                    deferStatusUntilDequeue: deferred, deferStatusWhenImmediate: deferred });
        }
        if ((a[1] >>> 0) === 0x4004747f) {
            // Query outputs are distinct from stream I/O and never bind the socket.
            // Native probes the complete caller capacity, then copies whole records.
            if (!a[6]) fail(WSA.EFAULT);
            const interfaces = encodeInterfaceList(getVirtualNetworkTopology(table.network));
            const family = s.af, synchronous = !s.overlapped, capacity = a[5] >>> 0;
            // Capture only host-owned output and scalar faults; a delayed completion
            // must not probe whichever process happens to own the global Mem binding.
            const prepared = (() => {
                const memory = Mem.getView()!;
                let fault = 0;
                if (a[3] && !isValidUserAddress(memory, a[2], a[3] >>> 0, "r")) fault = WSA.EFAULT;
                else if (family !== 2) fault = WSA.EINVAL;
                else if (capacity && !isValidUserAddress(memory, a[4], capacity, "rw")) fault = WSA.EFAULT;
                const count = Math.min(interfaces.length, Math.floor(capacity / INTERFACE_INFO_SIZE) * INTERFACE_INFO_SIZE);
                const result: WsaIoResult = { bytes: capacity < interfaces.length ? 0 : interfaces.length, flags: 0,
                    writes: deferredWrites(a[4], interfaces.subarray(0, count)),
                    ...(capacity < interfaces.length ? { error: WSA.EFAULT, status: 0xc0000023 } : {}) };
                return { fault, result };
            })();
            const query = (): WsaIoResult => { if (prepared.fault) fail(prepared.fault); return prepared.result; };
            if (!a[7]) {
                let result: WsaIoResult;
                try { result = query(); }
                catch (error) { if (!(error instanceof WsaFailure)) throw error; result = { bytes: 0, flags: 0, writes: [], error: error.code }; }
                // An inaccessible non-NULL byte-count pointer faults only after the query copied its output.
                publish({ value: 0, writes: result.writes }, false);
                if (!isValidUserAddress(Mem.getView()!, a[6], 4, "rw")) fail(WSA.EFAULT);
                return { value: result.error ? -1 : 0, error: result.error ?? 0, writes: [dword(a[6], result.bytes)] };
            }
            if (!isValidUserAddress(Mem.getView()!, a[7], 20, "rw") ||
                (a[8] && !isValidUserAddress(Mem.getView()!, a[8], 1, "rx"))) fail(WSA.EFAULT);
            const event = u32(a[7] + 16), returnedWritable = isValidUserAddress(Mem.getView()!, a[6], 4, "rw");
            const provider = overlap(), completionApc = synchronous && a[8] ? reserveControlApc(process ?? System.getInstance().process!) : undefined;
            let lease: ReturnType<WsaSocketTable['acquireNativeIo']>;
            try { lease = table.acquireNativeIo(a[0]); } catch (error) { completionApc?.onDiscard?.(); throw error; }
            return provider.issue(a[0], a[7], a[8], "control", query,
                result => [dword(a[6], result.bytes)], true, undefined,
                { nativeIoLease: lease, completionApc, forcePending: !synchronous || !returnedWritable,
                    deferStatusUntilDequeue: !a[8] && !(event & 1) && !(event & ~3) && hasIoCompletionAssociation(a[0]),
                    completionError: error => error === WSA.EFAULT ? 122 : error,
                    suppressRoutineOnError: synchronous, completionBytes: synchronous ? () => 0 : undefined,
                    immediateErrorHasNoCompletion: true });
        }
        guard(a[6], 4, true);
        if ((a[1] >>> 0) === 0xc8000006) {
            if (a[3] < 16 || a[5] < 4) fail(WSA.EFAULT); guard(a[4], 4, true);
            const guid = bytes(a[2], 16), view = new DataView(guid.buffer), id = view.getUint32(0, true);
            const legacyTail = [0xac, 0xcb, 0xcf, 0x11, 0x95, 0xca, 0, 0x80, 0x5f, 0x48, 0xa1, 0x92];
            const matches = (tail: number[]) => tail.every((v, i) => v === guid[i + 4]);
            const extension = matches(legacyTail) && id === 0xb5367df0 ? ["TransmitFile", 7] :
                matches(legacyTail) && id === 0xb5367df1 ? ["AcceptEx", 8] :
                matches(legacyTail) && id === 0xb5367df2 ? ["GetAcceptExSockaddrs", 8] :
                id === 0x25a207b9 && matches([0xf3,0xdd,0x60,0x46,0x8e,0xe9,0x76,0xe5,0x8c,0x74,0x06,0x3e]) ? ["ConnectEx", 7] :
                id === 0x7fda2e11 && matches([0x30,0x86,0x6f,0x43,0xa0,0x31,0xf5,0x36,0xa6,0xee,0xc1,0x57]) ? ["DisconnectEx", 4] : null;
            if (!extension) fail(WSA.EINVAL);
            const pointer = extensionPointer(extension[0] as string, extension[1] as number);
            return { value: 0, error: 0, writes: [dword(a[4], pointer), dword(a[6], 4)] };
        }
        if (a[7] || a[8]) fail(WSA.EOPNOTSUPP);
        if ((a[1] >>> 0) === 0x8004667e) {
            if (a[3] < 4) fail(WSA.EFAULT);
            table.setNonBlocking(s.id, u32(a[2]) !== 0);
            return { value: 0, writes: [dword(a[6], 0)] };
        }
        if ((a[1] >>> 0) === 0x4004667f) {
            if (a[5] < 4) fail(WSA.EFAULT);
            guard(a[4], 4, true);
            return { value: 0, error: s.type === 2 && internetDataProvider(s) ? 0 : undefined,
                writes: [dword(a[4], table.bytesAvailable(s.id)), dword(a[6], 4)] };
        }
        fail(WSA.EOPNOTSUPP);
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
    const buffers = (ptr: number, count: number, writing: boolean): Array<{ ptr: number; length: number }> => {
        if (!count || count > 1024) fail(WSA.EINVAL);
        guard(ptr, count * 8);
        let total = 0;
        return Array.from({ length: count }, (_, i) => {
            const length = u32(ptr + i * 8), target = u32(ptr + i * 8 + 4);
            total += length;
            if (total > 0xffffffff) fail(WSA.EINVAL);
            if (length) guard(target, length, writing);
            return { ptr: target, length };
        });
    };
    const overlap = () => {
        const owner = process ?? System.getInstance().process;
        if (!owner) fail(WSA.EFAULT);
        return getWsaOverlapped(table, owner);
    };
    const validateOverlapped = (ov: number, routine: number): void => {
        guard(ov, 20, true);
        if (routine) {
            const memory = Mem.getView()!;
            if (!isValidAddress(memory, routine, 1, "rx")) fail(WSA.EFAULT);
        }
    };
    const issueSocketIo = (socket: number, ov: number, routine: number, direction: "read" | "urgent" | "write",
        attempt: (operation: WsaSocketTable) => WsaIoResult, immediateWrites: (result: WsaIoResult) => DeferredWrite[]): Prepared | Promise<Prepared> => {
        const provider = overlap(), state = table.get(socket), synchronous = !state.overlapped;
        const warningReturn = direction !== "write" && state.af !== 6 ? (result: WsaIoResult) => result.error === WSA.EMSGSIZE ? 997 : undefined : undefined;
        const lease = table.acquireNativeIo(socket);
        const answer = provider.issue(socket, ov, routine, direction, () => attempt(lease.table), immediateWrites, true, undefined,
            { nativeIoLease: lease, cancellable: !synchronous, immediateReturnError: warningReturn, completionBytes: synchronous ? () => 0 : undefined, immediateErrorHasNoCompletion: true });
        if (!synchronous || answer.error !== 997) return answer;
        // FILE_SYNCHRONOUS_IO_NONALERT blocks even with an OVERLAPPED. Native Winsock
        // ignores FIONBIO/timeouts here and does not expose this operation to CancelIoEx.
        return new Promise(resolve => {
            const observed = provider.observeCompletion(socket, ov, result => {
                const error = warningReturn?.(result) ?? result.error ?? 0;
                resolve({ value: error ? -1 : 0, error, writes: error && error !== result.error ? [] : immediateWrites(result) });
            });
            if (!observed) fail(WSA.EINVAL);
        });
    };
    const booleanIo = (answer: { value: number; error?: number; writes?: DeferredWrite[] }): Prepared =>
        ({ ...answer, value: answer.value === 0 ? 1 : 0 });
    api.AcceptEx = adapt(counter, setError, a => {
        const listener = table.get(a[0]), target = table.get(a[1]), size = listener.af === 23 ? 28 : 16;
        if (listener.type !== 1 || listener.state !== "listening" || target.af !== listener.af || target.type !== 1 || target.local || target.state !== "new") fail(WSA.EINVAL);
        if (a[4] < size + 16 || a[5] < size + 16) fail(WSA.EFAULT);
        const extent = a[3] + a[4] + a[5];
        if (extent > 0xffffffff) fail(WSA.EFAULT); guard(a[2], extent, true);
        if (a[6]) guard(a[6], 4, true);
        validateOverlapped(a[7], 0);
        const provider = overlap(), listenerLease = table.acquireNativeIo(a[0], "accept");
        let targetLease: ReturnType<WsaSocketTable["acquireNativeIo"]>;
        try { targetLease = table.acquireNativeIo(a[1], "acceptTarget"); } catch (error) { listenerLease.release(); throw error; }
        const incoming = listenerLease.table, destination = targetLease.table;
        const lease = { table: incoming, release() { targetLease.release(); listenerLease.release(); } };
        let accepted = false;
        const attempt = (): WsaIoResult => {
            if (!incoming.isValid(a[0]) || !destination.isValid(a[1])) fail(995);
            if (!accepted) { incoming.acceptInto(a[0], destination, a[1]); accepted = true; }
            const socket = destination.get(a[1]), packet = a[3] ? destination.receive(a[1], a[3]) : { data: new Uint8Array(0) };
            const local = a[2] + a[3], remote = local + a[4];
            return { bytes: packet.data.length, flags: 0, writes: [...deferredWrites(a[2], packet.data),
                dword(local, size), ...deferredWrites(local + 16, encodeAddress(socket.local!)),
                dword(remote, size), ...deferredWrites(remote + 16, encodeAddress(socket.peer!))] };
        };
        return booleanIo(provider.issue(a[0], a[7], 0, "read", attempt, result => a[6] ? [dword(a[6], result.bytes)] : [], true, undefined, { nativeIoLease: lease }));
    }, 0);
    api.GetAcceptExSockaddrs = (_ctx, _mem, a) => {
        try {
            const local = a[0] + a[1], remote = local + a[2];
            guard(local, a[2]); guard(remote, a[3]);
            for (const pointer of [a[4], a[5], a[6], a[7]]) guard(pointer, 4, true);
            const localSize = u32(local), remoteSize = u32(remote);
            if (localSize + 16 > a[2] || remoteSize + 16 > a[3]) fail(WSA.EFAULT);
            publish({ value: 0, writes: [dword(a[4], local + 16), dword(a[5], localSize), dword(a[6], remote + 16), dword(a[7], remoteSize)] }, false);
        } catch (error) { if (!(error instanceof WsaFailure)) throw error; setError(error.code); }
        return 0;
    };
    api.ConnectEx = adapt(counter, setError, a => {
        const socket = table.get(a[0]);
        if (socket.type !== 1 || !socket.local) fail(WSA.EINVAL);
        if (socket.state === "connected") fail(WSA.EISCONN);
        const peer = address(a[1], a[2]), data = bytes(a[3], a[4]);
        if (a[5]) guard(a[5], 4, true);
        validateOverlapped(a[6], 0);
        const provider = overlap(), lease = table.acquireNativeIo(a[0], "connect"), operation = lease.table, originalLocal = socket.local;
        let started = false, sent = 0;
        const attempt = (): WsaIoResult => {
            if (!started) {
                started = true; operation.get(a[0]).originalLocal = originalLocal;
                try { operation.connect(a[0], peer); } catch (error) {
                    if (!(error instanceof WsaFailure) || error.code !== WSA.EWOULDBLOCK) throw error;
                }
            }
            const current = operation.get(a[0]);
            if (current.error) fail(current.error);
            if (current.state !== "connected") fail(WSA.EWOULDBLOCK);
            while (sent < data.length) sent += operation.send(a[0], data.subarray(sent, Math.min(sent + 16384, data.length)));
            current.connectContextPending = true; current.connectExCompleted = true;
            return { bytes: sent, flags: 0, writes: [] };
        };
        return booleanIo(provider.issue(a[0], a[6], 0, "write", attempt, result => a[5] ? [dword(a[5], result.bytes)] : [], false, () => operation.cancelConnect(a[0]), { nativeIoLease: lease }));
    }, 0);
    api.DisconnectEx = adapt(counter, setError, a => {
        table.get(a[0]); if (a[2] & ~2 || a[3]) fail(WSA.EINVAL);
        const attempt = (operation: WsaSocketTable): WsaIoResult => { operation.disconnect(a[0], !!(a[2] & 2)); return { bytes: 0, flags: 0, writes: [] }; };
        if (!a[1]) return mapPrepared(waitOperation(table, a[0], () => attempt(table)), () => ({ value: 1, error: 0 }));
        validateOverlapped(a[1], 0);
        const provider = overlap(), lease = table.acquireNativeIo(a[0], "disconnect");
        return booleanIo(provider.issue(a[0], a[1], 0, "write", () => attempt(lease.table), () => [], true, undefined, { nativeIoLease: lease }));
    }, 0);
    api.TransmitFile = adapt(counter, setError, a => {
        const socket = table.get(a[0]), flags = a[6] >>> 0, ov = a[4];
        if (socket.type !== 1 || socket.state !== "connected") fail(WSA.ENOTCONN);
        if ((flags & ~0x37) || ((flags & 2) && !(flags & 1)) || ((flags & 0x30) === 0x30)) fail(WSA.EINVAL);
        if (ov) validateOverlapped(ov, 0);
        const extra = a[5] ? bytes(a[5], 16) : new Uint8Array(16), view = new DataView(extra.buffer);
        const head = bytes(view.getUint32(0, true), view.getUint32(4, true));
        const tail = bytes(view.getUint32(8, true), view.getUint32(12, true));
        const system = System.getInstance(), vfs = system.fileSystem;
        const file = a[1] ? system.resourceProvider.getFileHandle(a[1])?.vfsHandle : undefined;
        if (a[1] && !file) fail(6);
        if (file && !(file.access & 0x80000001)) fail(5);
        const offset = file ? ov ? u32(ov + 8) + u32(ov + 12) * 0x100000000 : vfs.tell(file) : 0;
        if (!Number.isSafeInteger(offset) || offset < 0) fail(WSA.EINVAL);
        const available = file ? Math.max(0, vfs.getFileSize(file.path) - offset) : 0;
        const fileLength = file ? Math.min(a[2] || available, available) : 0;
        if (fileLength + head.length + tail.length > 0x7ffffffe) fail(WSA.EINVAL);
        const cursor = file ? vfs.duplicateHandle(file, offset) : undefined;
        const generation = table.generation, provider = ov ? overlap() : undefined;
        const lease = ov ? table.acquireNativeIo(a[0], "transmit") : undefined, operation = lease?.table ?? table;
        let phase = 0, position = 0, sent = 0, fileSent = 0;
        let chunk: Uint8Array | undefined, reading = false, readError = 0;
        const chunkSize = Math.min(a[3] || 65536, 65536);
        const attempt = (): WsaIoResult => {
            try {
                if (generation !== table.generation) fail(995);
                if (readError) fail(readError);
                while (phase < 3) {
                    let buffer: Uint8Array;
                    if (phase === 1) {
                        if (fileSent >= fileLength) { phase++; position = 0; continue; }
                        if (!chunk) {
                            if (reading) fail(WSA.EWOULDBLOCK);
                            const count = Math.min(chunkSize, fileLength - fileSent);
                            const cached = vfs.readSync(cursor!, count, "park-preferred");
                            if (cached === null) {
                                reading = true;
                                void vfs.read(cursor!, count).then(data => {
                                    if (generation !== table.generation) return;
                                    reading = false; chunk = data.slice();
                                    if (!chunk.length) readError = 38;
                                    provider?.resume();
                                }, () => { if (generation === table.generation) { reading = false; readError = 30; provider?.resume(); } });
                                fail(WSA.EWOULDBLOCK);
                            }
                            chunk = cached.slice();
                            if (!chunk.length) fail(38);
                        }
                        buffer = chunk;
                    } else buffer = phase === 0 ? head : tail;
                    if (position === buffer.length) { if (phase === 1) chunk = undefined; else phase++; position = 0; continue; }
                    const count = operation.send(a[0], buffer.subarray(position, Math.min(position + 16384, buffer.length)));
                    position += count; sent += count; if (phase === 1) fileSent += count;
                }
                if (flags & 1) operation.disconnect(a[0], !!(flags & 2));
                return { bytes: sent, flags: 0, writes: [] };
            } catch (error) {
                if (!(error instanceof WsaFailure) || error.code === WSA.EWOULDBLOCK) throw error;
                return { bytes: sent, flags: 0, writes: [], error: error.code };
            }
        };
        if (ov) return booleanIo(provider!.issue(a[0], ov, 0, "write", attempt, () => [], true, undefined, { nativeIoLease: lease }));
        return mapPrepared(waitOperation(table, a[0], attempt, { timeout: socket.sendTimeout, poll: true, always: true }),
            result => ({ value: result.error ? 0 : 1, error: result.error ?? 0 }));
    }, 0);
    for (const to of [false, true]) {
        api[to ? "WSASendTo" : "WSASend"] = adapt(counter, setError, a => {
            const s = table.get(a[0]), oi = to ? 7 : 5, ov = a[oi], routine = a[oi + 1];
            if (!ov && routine) fail(WSA.EINVAL);
            if (a[4] & ~5) fail(WSA.EOPNOTSUPP);
            if (a[3]) guard(a[3], 4, true); else if (!ov) fail(WSA.EFAULT);
            const bufs = buffers(a[1], a[2], false);
            const total = bufs.reduce((sum, b) => sum + b.length, 0);
            if (s.type !== 1 && total > table.maxMessageSize(s.id)) fail(WSA.EMSGSIZE);
            const data = new Uint8Array(ov ? total : s.type === 1 ? Math.min(total, 16384) : total);
            let offset = 0;
            for (const b of bufs) {
                const count = Math.min(b.length, data.length - offset);
                if (count) data.set(bytes(b.ptr, count), offset);
                offset += count; if (offset === data.length) break;
            }
            const dst = to && a[5] ? address(a[5], a[6] | 0) : undefined;
            if (!ov) return mapPrepared(waitOperation(table, a[0], () => table.send(a[0], data, dst, a[4]), { timeout: s.sendTimeout, poll: true }),
                count => ({ value: 0, error: 0, writes: [dword(a[3], count)] }));
            validateOverlapped(ov, routine);
            let sent = 0, attemptedEmpty = false;
            const attempt = (operation: WsaSocketTable): WsaIoResult => {
                const current = operation.get(a[0]), stream = current.type === 1;
                if(!stream && !dst && !current.peer)fail(WSA.ENOTCONN);
                while (sent < data.length || (!data.length && !attemptedEmpty)) {
                    const end = stream ? Math.min(sent + 16384, data.length) : data.length;
                    const flags = end === data.length ? a[4] : a[4] & ~1;
                    const count = operation.send(a[0], data.subarray(sent, end), dst, flags);
                    attemptedEmpty = true; sent += count;
                    if (!count && sent < data.length) fail(WSA.EWOULDBLOCK);
                }
                return { bytes: sent, flags: 0, writes: [] };
            };
            return issueSocketIo(a[0], ov, routine, "write", attempt,
                result => a[3] ? [dword(a[3], result.bytes)] : []);
        });
        api[to ? "WSARecvFrom" : "WSARecv"] = adapt(counter, setError, a => {
            const s = table.get(a[0]), oi = to ? 7 : 5, ov = a[oi], routine = a[oi + 1];
            if (!ov && routine) fail(WSA.EINVAL);
            if (a[3]) guard(a[3], 4, true); else if (!ov) fail(WSA.EFAULT);
            guard(a[4], 4, true);
            const flags = u32(a[4]), bufs = buffers(a[1], a[2], true), family = s.af;
            const total = bufs.reduce((sum, b) => sum + b.length, 0);
            const out = to ? outputAddress(a[5], a[6], s.af, s.extendedAddress) : () => [];
            const receive = receiveAttempt(table, a[0], total, flags);
            const prepare = (packet: WsaPacket): WsaIoResult => {
                const writes: DeferredWrite[] = [];
                let offset = 0;
                for (const b of bufs) {
                    const part = packet.data.subarray(offset, offset + b.length);
                    writes.push(...deferredWrites(b.ptr, part)); offset += part.length;
                }
                const resultFlags = family === 6 ? packet.truncated ? 0x8000 : flags & 1 : 0;
                writes.push(dword(a[4], resultFlags), ...out(packet.from));
                return { bytes: packet.data.length, flags: resultFlags, error: packet.truncated ? WSA.EMSGSIZE : 0, writes };
            };
            if (!ov) return mapPrepared(waitOperation(table, a[0], receive, { timeout: s.receiveTimeout, partial: receive.partial }), packet => {
                const result = prepare(packet);
                return { value: result.error ? -1 : 0, error: result.error, writes: [...result.writes, dword(a[3], result.bytes)] };
            });
            validateOverlapped(ov, routine);
            if(s.af !== 6 && !Mem.writeUint32(a[4],0)) fail(WSA.EFAULT);
            let issuedReceive: ReceiveAttempt | undefined;
            return issueSocketIo(a[0], ov, routine, s.type === 1 && (flags & 1) ? "urgent" : "read", operation => {
                const current = operation.get(a[0]);
                if((flags & 1) && !(flags & ~3) && current.type === 1 && !current.oobInline && current.oob === null && current.state === "connected" && !current.error && !current.eof && !current.readShutdown)fail(WSA.EWOULDBLOCK);
                issuedReceive ??= receiveAttempt(operation, a[0], total, flags);
                return prepare(issuedReceive());
            },
                result => a[3] ? [dword(a[3], result.bytes)] : []);
        });
    }
    const conversion = (impl: (a: number[], mem: Uint8Array) => Prepared, failure = -1): ThunkImplementation =>
        (_ctx, mem, args) => {
            try { const result = impl(args, mem); const value = publish(result, false); if (result.error !== undefined) setError(result.error); return value; }
            catch (error) { if (!(error instanceof WsaFailure)) throw error; setError(error.code); return failure; }
        };
    const textBytes = (text: string, wide: boolean) => {
        if (!wide) return new TextEncoder().encode(text + "\0");
        const data = new Uint8Array((text.length + 1) * 2), view = new DataView(data.buffer);
        for (let i = 0; i < text.length; i++) view.setUint16(i * 2, text.charCodeAt(i), true);
        return data;
    };
    const formatIp = (family: number, ip: Uint8Array): string => {
        if (family === 2) return Array.from(ip).join(".");
        if (ip.slice(0, 10).every(v => !v) && ip[10] === 255 && ip[11] === 255) return "::ffff:" + Array.from(ip.slice(12)).join(".");
        return formatIpv6(ip);
    };
    const strictIp = (family: number, text: string): Uint8Array | null => {
        if (family === 23) return text.includes("%") ? null : parseIpv6(text);
        const ip = parseIpv4(text);
        return ip && text.split(".").every(part => part.length === 1 || part[0] !== "0") ? ip : null;
    };
    for (const wide of [false, true]) {
        const readText = (mem: Uint8Array, ptr: number) => { guard(ptr, wide ? 2 : 1); return wide ? Marshaler.readWideString(mem, ptr) : Marshaler.readString(mem, ptr); };
        const pton = conversion((a, mem) => {
            if (a[0] !== 2 && a[0] !== 23) fail(WSA.EAFNOSUPPORT);
            const text = readText(mem, a[1]); guard(a[2], a[0] === 2 ? 4 : 16, true);
            const ip = strictIp(a[0], text);
            return ip ? { value: 1, writes: deferredWrites(a[2], ip) } : { value: 0 };
        });
        api[wide ? "InetPtonW" : "InetPtonA"] = pton; if (!wide) api.inet_pton = pton;
        const ntop = conversion(a => {
            if (a[0] !== 2 && a[0] !== 23) fail(WSA.EAFNOSUPPORT);
            const text = formatIp(a[0], bytes(a[1], a[0] === 2 ? 4 : 16)), data = textBytes(text, wide);
            if (a[3] < text.length + 1) fail(WSA.EFAULT); guard(a[2], data.length, true);
            return { value: a[2], writes: deferredWrites(a[2], data) };
        }, 0);
        api[wide ? "InetNtopW" : "InetNtopA"] = ntop; if (!wide) api.inet_ntop = ntop;
        api[wide ? "WSAAddressToStringW" : "WSAAddressToStringA"] = conversion(a => {
            const addr = address(a[0], a[1]); guard(a[4], 4, true);
            let host: string;
            if (addr.family === 2 || addr.family === 23) {
                host = formatIp(addr.family, addr.ip ?? addr.ip6!);
                if (addr.scopeId) host += "%" + addr.scopeId;
                if (addr.port) host = addr.family === 23 ? "[" + host + "]:" + addr.port : host + ":" + addr.port;
            } else {
                host = Array.from(IPX_NETNUM, n => n.toString(16).padStart(2, "0")).join("") + "." +
                    Array.from(addr.node, n => n.toString(16).padStart(2, "0")).join("") + ":" + addr.port.toString(16).padStart(4, "0");
            }
            const required = host.length + 1;
            if (!a[3] || u32(a[4]) < required) return { value: -1, error: WSA.EFAULT, writes: [dword(a[4], required)] };
            const data = textBytes(host, wide); guard(a[3], data.length, true);
            return { value: 0, error: 0, writes: [...deferredWrites(a[3], data), dword(a[4], required)] };
        });
        api[wide ? "WSAStringToAddressW" : "WSAStringToAddressA"] = conversion((a, mem) => {
            const text = readText(mem, a[0]), family = a[1]; guard(a[4], 4, true);
            if (family !== 2 && family !== 23 && family !== 6) fail(WSA.EAFNOSUPPORT);
            const size = family === 23 ? 28 : family === 6 ? 14 : 16;
            if (!a[3] || u32(a[4]) < size) return { value: -1, error: WSA.EFAULT, writes: [dword(a[4], size)] };
            let addr: WsaAddress;
            if (family === 6) {
                const match = /^([0-9a-f]{8})\.([0-9a-f]{12})(?::([0-9a-f]{1,4}))?$/i.exec(text);
                if (!match || match[1].toLowerCase() !== "00000001") fail(WSA.EINVAL);
                addr = { family, port: parseInt(match[3] ?? "0", 16), node: Uint8Array.from(match[2].match(/../g)!.map(part => parseInt(part, 16))) };
            } else {
                let host = text, port = 0, scopeId = 0;
                if (family === 2) {
                    const match = /^([^:]+)(?::([0-9]+))?$/.exec(text); if (!match) fail(WSA.EINVAL);
                    host = match[1]; port = Number(match[2] ?? 0);
                } else if (text[0] === "[") {
                    const match = /^\[([^\]]+)\](?::([0-9]+))?$/.exec(text); if (!match) fail(WSA.EINVAL);
                    host = match[1]; port = Number(match[2] ?? 0);
                }
                if (port > 65535 || !Number.isInteger(port)) fail(WSA.EINVAL);
                if (family === 23 && host.includes("%")) {
                    const parts = host.split("%"); if (parts.length !== 2 || !/^[0-9]+$/.test(parts[1]) || Number(parts[1]) > 0xffffffff) fail(WSA.EINVAL);
                    host = parts[0]; scopeId = Number(parts[1]);
                }
                const ip = strictIp(family, host); if (!ip) fail(WSA.EINVAL);
                addr = family === 23 ? ipv6Address(ip, port, scopeId) : ipv4Address(ip, port);
            }
            guard(a[3], size, true);
            return { value: 0, error: 0, writes: [...deferredWrites(a[3], encodeAddress(addr)), dword(a[4], size)] };
        });
    }
    api.WSAGetOverlappedResult = adapt(counter, setError, a => {
        table.get(a[0]);
        if (!a[1]) fail(87); // WSA_INVALID_PARAMETER
        guard(a[1], 20);
        if (a[2]) guard(a[2], 4, true);
        if (a[4]) guard(a[4], 4, true);
        return overlap().result(a[0], a[1], !!a[3], a[2], a[4]);
    }, 0);
    gateWinsockConsent(api, guest);
    return api;
}

/** The network permission that socketCall asks for in the functions that both ABIs have. */
function gateWinsockConsent(api: Record<string, ThunkImplementation>, guest: SocketGuest32): void {
    const gate = (name: string, operation: string, first: number, failure: number) => {
        api[name] = gateNetworkThunk(api[name],
            a => guest.startups.started ? needOfDestination(guest, operation, a[0], a[first], a[first + 1] | 0) : null,
            () => { guest.reporter()(WSA.ENETUNREACH); return failure; });
    };
    gate("WSAConnect", "connect", 1, -1);
    gate("ConnectEx", "connect", 1, 0);
    gate("WSASendTo", "sendto", 5, -1);
}
