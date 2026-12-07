import type { Process } from "../core/process";
import { System } from "../core/system";
import { comApartments } from "../core/com/apartment";
import { callApartment, RPC_E_DISCONNECTED } from "../core/com/apartment-dispatch";
import { allocateComObject, freeComObject } from "../core/com/com-memory";
import { installComVtable } from "../core/com/install-com-vtable";
import { readGuidFromMem, writeGuidToMem } from "../core/com/typelib/typelib-types";
import { isValidUserAddress } from "../core/memory/address-guard";
import { Mem } from "../core/memory/mem-accessor";
import { runGuestRoutine, type GuestCall, type GuestRoutine } from "../core/thunking/guest-routine";
import type { ThunkImplementation, ThunkResult, X86Context } from "../core/thunking/thunk-dispatcher";
import { HGlobalStreams } from "./ole32-hglobal-stream";

const S_OK = 0;
const E_NOTIMPL = 0x80004001;
const E_NOINTERFACE = 0x80004002;
const E_POINTER = 0x80004003;
const E_FAIL = 0x80004005;
const E_OUTOFMEMORY = 0x8007000e;
const CO_E_NOTINITIALIZED = 0x800401f0;
const RPC_E_WRONG_THREAD = 0x8001010e;
const IID_IUNKNOWN = "00000000-0000-0000-c000-000000000046";
// DirectX 7 Automation interface: HRESULT DXCallback([in] LONG eventId).
const IID_DIRECTXEVENT = "fafa35b0-8b72-11d2-90b2-00c04fc2c602";

export interface MarshaledReference {
    owner: number;
    apartment: object;
    pointer: number;
}

interface InterfaceProxy extends MarshaledReference {
    clientApartment: object;
    unknown: number;
    event: number;
    eventTarget: number;
    references: number;
    calls: number;
}

function failed(hr: number): boolean {
    return (hr | 0) < 0;
}

function ownerConnected(ref: MarshaledReference): boolean {
    return comApartments.identity(ref.owner) === ref.apartment;
}

function currentThread(): number {
    return System.getInstance().scheduler.getCurrentThreadId();
}

function method(pointer: number, slot: number, args: number[], tag: string): GuestCall {
    const table = pointer ? Mem.readUint32(pointer) ?? 0 : 0;
    return { fn: table ? Mem.readUint32(table + slot * 4) ?? 0 : 0, args: [pointer, ...args], tag };
}

export class InterThreadMarshaling {
    private readonly proxies = new Map<number, InterfaceProxy>();
    private unknownVtable = 0;
    private eventVtable = 0;

    constructor(
        private readonly process: Process,
        private readonly streams: HGlobalStreams<MarshaledReference>,
    ) {}

    get hasOpenObjects(): boolean {
        return this.proxies.size !== 0;
    }

    private *query(pointer: number, iid: string, receive: (result: number) => void): GuestRoutine {
        let scratch: number;
        try {
            scratch = this.process.memory.alloc(20, "THUNK_DATA", "rw");
        } catch {
            return E_OUTOFMEMORY;
        }
        if (!scratch) return E_OUTOFMEMORY;
        try {
            writeGuidToMem(this.process.getCurrentMemory(), scratch, iid);
            Mem.writeUint32(scratch + 16, 0);
            const hr = yield method(pointer, 0, [scratch, scratch + 16], "COM QueryInterface");
            if (failed(hr)) return hr;
            const result = Mem.readUint32(scratch + 16) ?? 0;
            if (!result) return E_NOINTERFACE;
            receive(result);
            return S_OK;
        } finally {
            this.process.memory.free(scratch);
        }
    }

    private *releasePointers(...pointers: number[]): GuestRoutine {
        for (const pointer of pointers) {
            if (pointer) yield method(pointer, 2, [], "COM Release");
        }
        return S_OK;
    }

    private releaseReference(ctx: X86Context, mem: Uint8Array, ref: MarshaledReference, cleanup: number): number | ThunkResult {
        if (!ownerConnected(ref)) return 0;
        if (comApartments.identity(currentThread()) === ref.apartment) {
            return runGuestRoutine(ctx, mem, this.releasePointers(ref.pointer), cleanup, "COM marshaled reference release");
        }
        void callApartment(this.process, ref.owner, () => this.releasePointers(ref.pointer));
        return 0;
    }

    readonly marshal: ThunkImplementation = (ctx, mem, [riid, unknown, out]) => {
        if (!isValidUserAddress(mem, out, 4, "rw")) return E_POINTER;
        Mem.writeUint32(out, 0);
        const owner = currentThread();
        const apartment = comApartments.identity(owner);
        if (!apartment) return CO_E_NOTINITIALIZED;
        // An outbound MTA server needs an RPC dispatch thread; the message pump serves STA owners.
        if (comApartments.model(owner) !== "sta") return E_NOTIMPL;
        if (!isValidUserAddress(mem, riid, 16, "r") || !isValidUserAddress(mem, unknown, 4, "r")) return E_POINTER;
        const iid = readGuidFromMem(mem, riid);
        return runGuestRoutine(ctx, mem, this.makePacket(ctx, owner, apartment, unknown, iid, out), 12, "CoMarshalInterThreadInterfaceInStream");
    };

    private *makePacket(ctx: X86Context, owner: number, apartment: object, unknown: number, iid: string, out: number): GuestRoutine {
        let pointer = 0;
        const hr = yield* this.query(unknown, iid, (result) => { pointer = result; });
        if (failed(hr)) return hr;
        const mem = this.process.getCurrentMemory();
        const opened = this.streams.create(ctx, mem, 0, 1, out);
        if (failed(opened)) {
            yield* this.releasePointers(pointer);
            return opened;
        }
        const stream = Mem.readUint32(out) ?? 0;
        const reference = { owner, apartment, pointer };
        this.streams.setMarshaledReference(stream, reference, (releaseCtx, releaseMem) =>
            this.releaseReference(releaseCtx, releaseMem, reference, 4));
        return S_OK;
    }

    readonly unmarshal: ThunkImplementation = (ctx, mem, [stream, riid, out]) => {
        if (!stream) return E_POINTER;
        const valid = isValidUserAddress(mem, out, 4, "rw") && isValidUserAddress(mem, riid, 16, "r");
        if (isValidUserAddress(mem, out, 4, "rw")) Mem.writeUint32(out, 0);
        const iid = valid ? readGuidFromMem(mem, riid) : IID_IUNKNOWN;
        const packet = this.streams.takeMarshaledReference(stream);
        if (!packet) {
            if (this.streams.owns(stream)) {
                this.streams.release(ctx, mem, stream);
                return E_FAIL;
            }
            return runGuestRoutine(ctx, mem, this.rejectOtherStream(stream, valid), 12, "CoGetInterfaceAndReleaseStream");
        }
        this.streams.release(ctx, mem, stream);
        const clientApartment = comApartments.identity(currentThread());
        if (!valid || !clientApartment) {
            return this.rejectPacket(ctx, mem, packet, valid ? CO_E_NOTINITIALIZED : E_POINTER);
        }
        if (!ownerConnected(packet)) return RPC_E_DISCONNECTED;
        if (packet.apartment === clientApartment) {
            return runGuestRoutine(ctx, mem, this.unwrap(packet, iid, out), 12, "CoGetInterfaceAndReleaseStream");
        }
        if (iid !== IID_IUNKNOWN && iid !== IID_DIRECTXEVENT) return this.rejectPacket(ctx, mem, packet, E_NOINTERFACE);
        const proxy = this.makeProxy(packet, clientApartment);
        if (!proxy) return this.rejectPacket(ctx, mem, packet, E_OUTOFMEMORY);
        if (iid === IID_IUNKNOWN) {
            Mem.writeUint32(out, proxy.unknown);
            return S_OK;
        }
        return this.acquireEvent(proxy, out, true);
    };

    readonly releaseMarshalData: ThunkImplementation = (ctx, mem, [stream]) => {
        if (!stream) return E_POINTER;
        const reference = this.streams.peekMarshaledReference(stream);
        if (!reference) return this.streams.owns(stream) ? E_FAIL : E_NOTIMPL;
        if (!ownerConnected(reference)) return RPC_E_DISCONNECTED;
        if (reference.apartment !== comApartments.identity(currentThread())) return RPC_E_WRONG_THREAD;
        this.streams.takeMarshaledReference(stream);
        return this.releaseReference(ctx, mem, reference, 4);
    };

    private *rejectOtherStream(stream: number, valid: boolean): GuestRoutine {
        yield* this.releasePointers(stream);
        return valid ? E_NOTIMPL : E_POINTER;
    }

    private rejectPacket(ctx: X86Context, mem: Uint8Array, packet: MarshaledReference, hr: number): number | ThunkResult {
        if (!ownerConnected(packet)) return hr;
        if (packet.apartment !== comApartments.identity(currentThread())) {
            void callApartment(this.process, packet.owner, () => this.releasePointers(packet.pointer));
            return hr;
        }
        const release = this.releasePointers(packet.pointer);
        const reject = function* (): GuestRoutine { yield* release; return hr; };
        return runGuestRoutine(ctx, mem, reject(), 12, "CoGetInterfaceAndReleaseStream");
    }

    private *unwrap(packet: MarshaledReference, iid: string, out: number): GuestRoutine {
        const hr = yield* this.query(packet.pointer, iid, result => Mem.writeUint32(out, result));
        yield* this.releasePointers(packet.pointer);
        return hr;
    }

    private installProxyVtable(includeEvent: boolean): number {
        const methods: Array<[string, number, ThunkImplementation]> = [
            ["QueryInterface", 3, this.queryProxy],
            ["AddRef", 1, (_ctx, _mem, [address]) => {
                const proxy = this.proxies.get(address);
                return proxy ? ++proxy.references : 0;
            }],
            ["Release", 1, (_ctx, _mem, [address]) => {
                const proxy = this.proxies.get(address);
                if (!proxy || proxy.references === 0) return 0;
                proxy.references--;
                this.disposeIdle(proxy);
                return proxy.references;
            }],
        ];
        if (includeEvent) methods.push(["DXCallback", 2, this.dxCallback]);
        return installComVtable(this.process, {
            moduleName: includeEvent ? "ole32_proxy_directxevent" : "ole32_proxy_iunknown",
            methods: methods.map(([name, argCount]) => ({ name, argCount, stackCleanupBytes: argCount * 4 })),
            handlers: Object.fromEntries(methods.map(([name, , call]) => [name, call])),
        })?.vtableAddr ?? 0;
    }

    private makeProxy(ref: MarshaledReference, clientApartment: object): InterfaceProxy | null {
        try {
            this.unknownVtable ||= this.installProxyVtable(false);
            this.eventVtable ||= this.installProxyVtable(true);
            if (!this.unknownVtable || !this.eventVtable) return null;
            const unknown = allocateComObject(this.process.memory, this.process.getCurrentMemory(), this.unknownVtable);
            const event = unknown + 4;
            Mem.writeUint32(event, this.eventVtable);
            const proxy = { ...ref, clientApartment, unknown, event, eventTarget: 0, references: 1, calls: 0 };
            this.proxies.set(unknown, proxy);
            this.proxies.set(event, proxy);
            return proxy;
        } catch {
            return null;
        }
    }

    private disposeIdle(proxy: InterfaceProxy): void {
        if (proxy.references || proxy.calls) return;
        this.proxies.delete(proxy.unknown);
        this.proxies.delete(proxy.event);
        freeComObject(this.process.memory, proxy.unknown);
        if (ownerConnected(proxy)) {
            void callApartment(this.process, proxy.owner, () => this.releasePointers(proxy.eventTarget, proxy.pointer));
        }
    }

    private readonly queryProxy: ThunkImplementation = (_ctx, mem, [address, riid, out]) => {
        if (!isValidUserAddress(mem, out, 4, "rw")) return E_POINTER;
        Mem.writeUint32(out, 0);
        const proxy = this.proxies.get(address);
        if (!proxy || !isValidUserAddress(mem, riid, 16, "r")) return E_POINTER;
        if (proxy.clientApartment !== comApartments.identity(currentThread())) return RPC_E_WRONG_THREAD;
        if (!ownerConnected(proxy)) return RPC_E_DISCONNECTED;
        const iid = readGuidFromMem(mem, riid);
        if (iid === IID_IUNKNOWN || (iid === IID_DIRECTXEVENT && proxy.eventTarget)) {
            proxy.references++;
            Mem.writeUint32(out, iid === IID_IUNKNOWN ? proxy.unknown : proxy.event);
            return S_OK;
        }
        if (iid !== IID_DIRECTXEVENT) return E_NOINTERFACE;
        return this.acquireEvent(proxy, out, false);
    };

    private async acquireEvent(proxy: InterfaceProxy, out: number, first: boolean): Promise<ThunkResult> {
        proxy.calls++;
        let hr = E_FAIL;
        try {
            hr = await callApartment(this.process, proxy.owner, () => this.ensureEventTarget(proxy));
        } finally {
            proxy.calls--;
            if (failed(hr) && first) proxy.references--;
            this.disposeIdle(proxy);
        }
        if (failed(hr)) return { value: hr };
        return {
            value: S_OK,
            resumeOnOwner: ({ mem }) => {
                if (!isValidUserAddress(mem, out, 4, "rw")) {
                    if (first) proxy.references--;
                    this.disposeIdle(proxy);
                    return E_POINTER;
                }
                if (!first) proxy.references++;
                Mem.writeUint32(out, proxy.event);
                return S_OK;
            },
        };
    }

    private *ensureEventTarget(proxy: InterfaceProxy): GuestRoutine {
        if (proxy.eventTarget) return S_OK;
        return yield* this.query(proxy.pointer, IID_DIRECTXEVENT, pointer => { proxy.eventTarget = pointer; });
    }

    private readonly dxCallback: ThunkImplementation = async (_ctx, _mem, [address, id]) => {
        const proxy = this.proxies.get(address);
        if (!proxy?.eventTarget) return E_POINTER;
        if (proxy.clientApartment !== comApartments.identity(currentThread())) return RPC_E_WRONG_THREAD;
        if (!ownerConnected(proxy)) return RPC_E_DISCONNECTED;
        proxy.calls++;
        const callback = function* (): GuestRoutine {
            return yield method(proxy.eventTarget, 3, [id], "DirectXEvent::DXCallback");
        };
        try {
            return await callApartment(this.process, proxy.owner, callback);
        } finally {
            proxy.calls--;
            this.disposeIdle(proxy);
        }
    };
}
