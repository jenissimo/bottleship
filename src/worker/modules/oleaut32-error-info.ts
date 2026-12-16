import type { Process } from "../core/process";
import { System } from "../core/system";
import { allocateComObject, freeComObject } from "../core/com/com-memory";
import { installComVtable } from "../core/com/install-com-vtable";
import { readGuidFromMem, writeGuidToMem } from "../core/com/typelib/typelib-types";
import { Mem } from "../core/memory/mem-accessor";
import { isValidUserAddress } from "../core/memory/address-guard";
import type { ThunkImplementation, ThunkResult, X86Context } from "../core/thunking/thunk-dispatcher";

const S_OK = 0;
const S_FALSE = 1;
const E_NOINTERFACE = 0x80004002;
const E_POINTER = 0x80004003;
const E_FAIL = 0x80004005;
const E_INVALIDARG = 0x80070057;
const E_OUTOFMEMORY = 0x8007000e;
const IID_IUNKNOWN = "00000000-0000-0000-c000-000000000046";
const IID_ICREATEERRORINFO = "22f03340-547d-101b-8e65-08002b2bd119";
const IID_IERRORINFO = "1cf2b120-547d-101b-8e65-08002b2bd119";
const EMPTY_GUID = "00000000-0000-0000-0000-000000000000";

type TextField = "source" | "description" | "helpFile";

interface ErrorObject {
    create: number;
    info: number;
    refs: number;
    guid: string;
    helpContext: number;
    source: string | null;
    description: string | null;
    helpFile: string | null;
}

class ErrorInfoRuntime {
    private readonly interfaces = new Map<number, ErrorObject>();
    private readonly pending = new Map<number, number>();
    private createVtable = 0;
    private infoVtable = 0;

    constructor(private readonly process: Process) {}

    get hasLiveState(): boolean {
        return this.interfaces.size !== 0 || this.pending.size !== 0;
    }

    private readonly common: Record<string, ThunkImplementation> = {
        QueryInterface: (_ctx, mem, [pointer, iid, out]) => {
            if (!isValidUserAddress(mem, out >>> 0, 4, "rw")) return E_POINTER;
            Mem.writeUint32(out, 0);
            const object = this.interfaces.get(pointer >>> 0);
            if (!object || !isValidUserAddress(mem, iid >>> 0, 16, "r")) return E_POINTER;
            const requested = readGuidFromMem(mem, iid >>> 0);
            if (requested === IID_IUNKNOWN || requested === IID_ICREATEERRORINFO) {
                Mem.writeUint32(out, object.create);
            } else if (requested === IID_IERRORINFO) {
                Mem.writeUint32(out, object.info);
            } else {
                return E_NOINTERFACE;
            }
            object.refs++;
            return S_OK;
        },
        AddRef: (_ctx, _mem, [pointer]) => {
            const object = this.interfaces.get(pointer >>> 0);
            return object ? ++object.refs : 0;
        },
        Release: (_ctx, _mem, [pointer]) => {
            const object = this.interfaces.get(pointer >>> 0);
            return object ? this.release(object) : 0;
        },
    };

    private release(object: ErrorObject): number {
        if (--object.refs === 0) {
            this.interfaces.delete(object.create);
            this.interfaces.delete(object.info);
            freeComObject(this.process.memory, object.create);
        }
        return object.refs;
    }

    private textSetter(field: TextField): ThunkImplementation {
        return (_ctx, mem, [pointer, source]) => {
            const object = this.interfaces.get(pointer >>> 0);
            if (!object) return E_POINTER;
            const address = source >>> 0;
            if (address === 0) {
                object[field] = null;
                return S_OK;
            }
            let text = "";
            for (let pos = address; isValidUserAddress(mem, pos, 2, "r"); pos += 2) {
                const unit = mem[pos] | (mem[pos + 1] << 8);
                if (unit === 0) {
                    object[field] = text;
                    return S_OK;
                }
                text += String.fromCharCode(unit);
            }
            return E_POINTER;
        };
    }

    private textGetter(field: TextField): ThunkImplementation {
        return (_ctx, mem, [pointer, out]) => {
            const object = this.interfaces.get(pointer >>> 0);
            if (!object || !isValidUserAddress(mem, out >>> 0, 4, "rw")) return E_POINTER;
            Mem.writeUint32(out, 0);
            const value = object[field];
            if (value === null) return S_OK;
            const bytes = value.length * 2;
            let block: number;
            try {
                block = this.process.memory.alloc(4 + bytes + 2);
            } catch {
                return E_OUTOFMEMORY;
            }
            if (!block) return E_OUTOFMEMORY;
            const fresh = this.process.getCurrentMemory();
            const view = new DataView(fresh.buffer, fresh.byteOffset, fresh.byteLength);
            view.setUint32(block, bytes, true);
            for (let i = 0; i < value.length; i++) view.setUint16(block + 4 + i * 2, value.charCodeAt(i), true);
            view.setUint16(block + 4 + bytes, 0, true);
            Mem.writeUint32(out, block + 4);
            return S_OK;
        };
    }

    private installVtable(name: string, methods: Record<string, ThunkImplementation>): number {
        const handlers = { ...this.common, ...methods };
        return installComVtable(this.process, {
            moduleName: name,
            handlers,
            methods: Object.keys(handlers).map((method) => {
                const argCount = method === "QueryInterface" ? 3 : method === "AddRef" || method === "Release" ? 1 : 2;
                return { name: method, argCount, stackCleanupBytes: argCount * 4 };
            }),
        })?.vtableAddr ?? 0;
    }

    private installCreateVtable(): number {
        return this.installVtable("oleaut32_icreateerrorinfo", {
            SetGUID: (_ctx, mem, [pointer, guid]) => {
                const object = this.interfaces.get(pointer >>> 0);
                if (!object || !isValidUserAddress(mem, guid >>> 0, 16, "r")) return E_POINTER;
                object.guid = readGuidFromMem(mem, guid >>> 0);
                return S_OK;
            },
            SetSource: this.textSetter("source"),
            SetDescription: this.textSetter("description"),
            SetHelpFile: this.textSetter("helpFile"),
            SetHelpContext: (_ctx, _mem, [pointer, helpContext]) => {
                const object = this.interfaces.get(pointer >>> 0);
                if (!object) return E_POINTER;
                object.helpContext = helpContext >>> 0;
                return S_OK;
            },
        });
    }

    private installInfoVtable(): number {
        return this.installVtable("oleaut32_ierrorinfo", {
            GetGUID: (_ctx, mem, [pointer, out]) => {
                const object = this.interfaces.get(pointer >>> 0);
                if (!object || !isValidUserAddress(mem, out >>> 0, 16, "rw")) return E_POINTER;
                writeGuidToMem(mem, out >>> 0, object.guid);
                return S_OK;
            },
            GetSource: this.textGetter("source"),
            GetDescription: this.textGetter("description"),
            GetHelpFile: this.textGetter("helpFile"),
            GetHelpContext: (_ctx, mem, [pointer, out]) => {
                const object = this.interfaces.get(pointer >>> 0);
                if (!object || !isValidUserAddress(mem, out >>> 0, 4, "rw")) return E_POINTER;
                Mem.writeUint32(out, object.helpContext);
                return S_OK;
            },
        });
    }

    private readonly create: ThunkImplementation = (_ctx, mem, [out]) => {
        if (!out) return E_INVALIDARG;
        if (!isValidUserAddress(mem, out >>> 0, 4, "rw")) return E_POINTER;
        Mem.writeUint32(out, 0);
        let create: number;
        try {
            this.createVtable ||= this.installCreateVtable();
            this.infoVtable ||= this.installInfoVtable();
            if (!this.createVtable || !this.infoVtable) return E_OUTOFMEMORY;
            create = allocateComObject(this.process.memory, this.process.getCurrentMemory(), this.createVtable);
        } catch {
            return E_OUTOFMEMORY;
        }
        const info = create + 4;
        Mem.writeUint32(info, this.infoVtable);
        const object = { create, info, refs: 1, guid: EMPTY_GUID, source: null, description: null, helpFile: null, helpContext: 0 };
        this.interfaces.set(create, object);
        this.interfaces.set(info, object);
        Mem.writeUint32(out, create);
        return S_OK;
    };

    private readonly get: ThunkImplementation = (_ctx, mem, [reserved, out]) => {
        if (reserved !== 0 || !out) return E_INVALIDARG;
        if (!isValidUserAddress(mem, out >>> 0, 4, "rw")) return E_POINTER;
        const tid = System.getInstance().scheduler.getCurrentThreadId();
        const object = this.pending.get(tid) ?? 0;
        this.pending.delete(tid);
        Mem.writeUint32(out, object);
        // GetErrorInfo transfers the TLS reference to its caller.
        return object ? S_OK : S_FALSE;
    };

    private method(mem: Uint8Array, object: number, slot: number): number {
        if (!isValidUserAddress(mem, object, 4, "r")) return 0;
        const table = Mem.readUint32(object) ?? 0;
        const address = table + 4 * slot;
        if (!table || !isValidUserAddress(mem, address, 4, "r")) return 0;
        return Mem.readUint32(address) ?? 0;
    }

    private setExternal(
        ctx: X86Context, mem: Uint8Array, tid: number, value: number, previous: number,
        ownNew: ErrorObject | undefined, ownPrevious: ErrorObject | undefined,
    ): number | ThunkResult {
        const add = value && !ownNew ? this.method(mem, value, 1) : 0;
        const release = previous && !ownPrevious ? this.method(mem, previous, 2) : 0;
        if ((value && !ownNew && !add) || (previous && !ownPrevious && !release)) return E_POINTER;
        const callbacks = this.process.dispatcher.callbackManager;
        if (!callbacks) return E_FAIL;
        const frame = callbacks.saveSuspendedThunkContext(ctx, 8, "SetErrorInfo");
        if (!frame) return E_FAIL;

        const replace = (): void => {
            if (ownNew) ownNew.refs++;
            if (value) this.pending.set(tid, value);
            else this.pending.delete(tid);
            if (ownPrevious) this.release(ownPrevious);
        };

        // AddRef first, then publish the new slot before calling a guest Release.
        const afterAdd = (): number | null => {
            replace();
            if (!release) return S_OK;
            callbacks.invokeCallback(release, [previous], 4, () => S_OK, false, "IErrorInfo::Release", frame);
            return null;
        };
        try {
            if (!add) replace();
            const result = add
                ? callbacks.invokeCallback(add, [value], 4, afterAdd, false, "IErrorInfo::AddRef", frame)
                : callbacks.invokeCallback(release, [previous], 4, () => S_OK, false, "IErrorInfo::Release", frame);
            return { value: S_OK, stackCleanup: 8, suspendedForCallback: true, callbackId: result.callbackId };
        } catch {
            callbacks.abandonSuspendedFrame(frame);
            return E_FAIL;
        }
    }

    private readonly set: ThunkImplementation = (ctx, mem, [reserved, pointer]) => {
        if (reserved !== 0) return E_INVALIDARG;
        const value = pointer >>> 0;
        const tid = System.getInstance().scheduler.getCurrentThreadId();
        const previous = this.pending.get(tid) ?? 0;
        if (previous === value) return S_OK;
        const ownNew = this.interfaces.get(value);
        const ownPrevious = this.interfaces.get(previous);
        if ((value && !ownNew) || (previous && !ownPrevious)) {
            return this.setExternal(ctx, mem, tid, value, previous, ownNew, ownPrevious);
        }
        if (ownNew) ownNew.refs++;
        if (value) this.pending.set(tid, value);
        else this.pending.delete(tid);
        if (ownPrevious) this.release(ownPrevious);
        return S_OK;
    };

    readonly exports = { CreateErrorInfo: this.create, GetErrorInfo: this.get, SetErrorInfo: this.set };
}

// Both DLLs export these entry points and share one error slot per guest thread.
// @participant(oleaut32)
const runtimes = new WeakMap<Process, ErrorInfoRuntime>();

function errorInfoRuntime(process: Process): ErrorInfoRuntime {
    let runtime = runtimes.get(process);
    if (!runtime) {
        runtime = new ErrorInfoRuntime(process);
        runtimes.set(process, runtime);
    }
    return runtime;
}

export function errorInfoExports(process: Process) {
    const CreateErrorInfo: ThunkImplementation = (ctx, mem, args) => errorInfoRuntime(process).exports.CreateErrorInfo(ctx, mem, args);
    const GetErrorInfo: ThunkImplementation = (ctx, mem, args) => errorInfoRuntime(process).exports.GetErrorInfo(ctx, mem, args);
    const SetErrorInfo: ThunkImplementation = (ctx, mem, args) => errorInfoRuntime(process).exports.SetErrorInfo(ctx, mem, args);
    return { CreateErrorInfo, GetErrorInfo, SetErrorInfo };
}

export function hasErrorInfo(process: Process): boolean {
    return runtimes.get(process)?.hasLiveState ?? false;
}

export function forgetErrorInfo(process: Process): void {
    runtimes.delete(process);
}
