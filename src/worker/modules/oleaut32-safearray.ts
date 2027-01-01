import { isValidAddress } from "../core/memory/address-guard";
import { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import { System } from "../core/system";
import { Mem } from "../core/memory/mem-accessor";

const S_OK = 0x00000000;
const E_INVALIDARG = 0x80070057;
const DISP_E_BADINDEX = 0x8002000b;
const DISP_E_ARRAYISLOCKED = 0x8002000d;
const E_OUTOFMEMORY = 0x8007000e;

const FADF_STATIC = 0x2;
const FADF_BSTR = 0x100;

const VT_I2 = 2;
const VT_I4 = 3;
const VT_R4 = 4;
const VT_R8 = 5;
const VT_CY = 6;
const VT_DATE = 7;
const VT_BSTR = 8;
const VT_DISPATCH = 9;
const VT_ERROR = 10;
const VT_BOOL = 11;
const VT_VARIANT = 12;
const VT_UNKNOWN = 13;
const VT_UI1 = 17;
const VT_UI2 = 18;
const VT_UI4 = 19;
const VT_INT = 22;
const VT_UINT = 23;

type OwnedSafeArray = {
    descPtr: number;
    dataPtr: number;
};

function elementSize(vt: number): number {
    switch (vt) {
        case VT_I2:
        case VT_UI2:
        case VT_BOOL:
            return 2;
        case VT_I4:
        case VT_UI4:
        case VT_R4:
        case VT_INT:
        case VT_UINT:
        case VT_ERROR:
        case VT_BSTR:
        case VT_DISPATCH:
        case VT_UNKNOWN:
            return 4;
        case VT_R8:
        case VT_CY:
        case VT_DATE:
            return 8;
        case VT_UI1:
            return 1;
        case VT_VARIANT:
            return 16;
        default:
            return 0;
    }
}

function readBound(mem: Uint8Array, psa: number, dim1Based: number): { cElements: number; lLbound: number } | null {
    const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    const cDims = view.getUint16(psa, true);
    if (dim1Based < 1 || dim1Based > cDims) return null;
    const off = psa + 16 + (dim1Based - 1) * 8;
    if (off + 8 > mem.length) return null;
    return {
        cElements: view.getUint32(off, true),
        lLbound: view.getInt32(off + 4, true),
    };
}

function ptrOfIndex(mem: Uint8Array, psa: number, rgIndices: number, ppvData: number): number {
    if (!psa || !rgIndices || !ppvData) return E_INVALIDARG;
    const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    if (psa + 16 > mem.length) return E_INVALIDARG;

    const cDims = view.getUint16(psa, true);
    const cbElements = view.getUint32(psa + 4, true);
    const pvData = view.getUint32(psa + 12, true);
    if (!cDims || !cbElements || !pvData) return E_INVALIDARG;

    let boundDim = cDims - 1;
    const c1 = view.getInt32(rgIndices, true);
    const rightBoundOff = psa + 16 + boundDim * 8;
    const rightCElements = view.getUint32(rightBoundOff, true);
    const rightLLbound = view.getInt32(rightBoundOff + 4, true);
    if (c1 < rightLLbound || c1 >= rightLLbound + rightCElements) {
        return DISP_E_BADINDEX;
    }

    let cell = 0;
    let dimensionSize = 1;
    let psabOff = rightBoundOff;
    let rgIdx = 4;

    for (let dim = 1; dim < cDims; dim++) {
        dimensionSize *= view.getUint32(psabOff, true);
        boundDim--;
        psabOff = psa + 16 + boundDim * 8;
        const cElements = view.getUint32(psabOff, true);
        const lLbound = view.getInt32(psabOff + 4, true);
        const index = view.getInt32(rgIndices + rgIdx, true);
        rgIdx += 4;
        if (!cElements || index < lLbound || index >= lLbound + cElements) {
            return DISP_E_BADINDEX;
        }
        cell += (index - lLbound) * dimensionSize;
    }

    cell += c1 - rightLLbound;
    const elemPtr = pvData + cell * cbElements;
    if (elemPtr + cbElements > mem.length) return DISP_E_BADINDEX;
    Mem.writeUint32(ppvData, elemPtr);
    return S_OK;
}

export function createSafeArrayExports(): {
    exports: Record<string, ThunkImplementation>;
    reset: () => void;
    captureState: () => Uint32Array;
    restoreState: (pairs: Uint32Array) => void;
} {
    // @participant(oleaut32)
    const owned = new Map<number, OwnedSafeArray>();

    const alloc = (size: number) => System.getInstance().process?.memory?.alloc(size) ?? 0;
    const free = (ptr: number) => {
        if (ptr) System.getInstance().process?.memory?.free(ptr);
    };

    const exports: Record<string, ThunkImplementation> = {};

    exports["SafeArrayCreate"] = (_ctx, mem, args) => {
        const vt = args[0] & 0xffff;
        const cDims = args[1] >>> 0;
        const rgsabound = args[2] >>> 0;
        const cbElements = elementSize(vt);
        if (!cbElements || cDims < 1 || cDims > 60 || !rgsabound) return 0;

        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        let totalElements = 1;
        const bounds: Array<{ cElements: number; lLbound: number }> = [];
        for (let i = 0; i < cDims; i++) {
            const off = rgsabound + i * 8;
            if (off + 8 > mem.length) return 0;
            const cElements = view.getUint32(off, true);
            const lLbound = view.getInt32(off + 4, true);
            if (!cElements) return 0;
            bounds.push({ cElements, lLbound });
            totalElements *= cElements;
        }

        const descSize = 16 + cDims * 8;
        const dataSize = totalElements * cbElements;
        const descPtr = alloc(descSize);
        const dataPtr = alloc(dataSize);
        if (!descPtr || !dataPtr) {
            if (descPtr) free(descPtr);
            if (dataPtr) free(dataPtr);
            return 0;
        }

        mem.fill(0, dataPtr, dataPtr + dataSize);
        view.setUint16(descPtr, cDims, true);
        view.setUint16(descPtr + 2, 0, true);
        view.setUint32(descPtr + 4, cbElements, true);
        view.setUint32(descPtr + 8, 0, true);
        view.setUint32(descPtr + 12, dataPtr, true);
        for (let i = 0; i < cDims; i++) {
            const boundOff = descPtr + 16 + i * 8;
            view.setUint32(boundOff, bounds[i].cElements, true);
            view.setInt32(boundOff + 4, bounds[i].lLbound, true);
        }

        owned.set(descPtr, { descPtr, dataPtr });
        return descPtr;
    };

    // Native VB runtimes can initialize the SAFEARRAY descriptor themselves.
    const allocateDescriptor = (typed: boolean): ThunkImplementation => (_, mem, args) => {
        const vt = typed ? args[0] & 0xffff : 0;
        const dims = args[typed ? 1 : 0] >>> 0, out = args[typed ? 2 : 1] >>> 0;
        if (!out || out + 4 > mem.length || !isValidAddress(mem, out, 4, "rw")) return E_INVALIDARG;
        Mem.writeUint32(out, 0);
        if (!dims || dims > 65535) return E_INVALIDARG;
        const length = 16 + dims * 8;
        const base = alloc(length + 16);
        if (!base) return E_OUTOFMEMORY;
        const current = System.getInstance().process?.getCurrentMemory?.() ?? mem;
        current.fill(0, base, base + length + 16);
        const psa = base + 16;
        Mem.writeUint16(psa, dims);
        if (vt === VT_DISPATCH || vt === VT_UNKNOWN) {
            Mem.writeUint16(psa + 2, 0x40 | (vt === VT_DISPATCH ? 0x400 : 0x200));
            Mem.writeUint32(psa + 4, 4);
            Mem.writeUint32(base, vt === VT_DISPATCH ? 0x20400 : 0);
            current[base + 8] = 192;
            current[base + 15] = 70;
        } else if (typed) {
            Mem.writeUint32(psa - 4, vt);
            Mem.writeUint16(psa + 2, 0x80 | (vt === VT_BSTR ? 0x100 : vt === VT_VARIANT ? 0x800 : 0));
            Mem.writeUint32(psa + 4, elementSize(vt));
        }
        owned.set(psa, {descPtr: base, dataPtr: 0});
        Mem.writeUint32(out, psa);
        return S_OK;
    };
    exports["SafeArrayAllocDescriptor"] = allocateDescriptor(false);
    exports["SafeArrayAllocDescriptorEx"] = allocateDescriptor(true);
    const arrayIid = (set: boolean): ThunkImplementation => (_, mem, [psa, iid]) => {
        if (psa < 16 || !iid || psa + 16 > mem.length || iid + 16 > mem.length ||
            !isValidAddress(mem, psa - 16, 32, set ? "rw" : "r") ||
            !isValidAddress(mem, iid, 16, set ? "r" : "rw") || !((Mem.readUint16(psa + 2) ?? 0) & 64)) return E_INVALIDARG;
        if (set) mem.copyWithin(psa - 16, iid, iid + 16);
        else mem.copyWithin(iid, psa - 16, psa);
        return S_OK;
    };
    exports["SafeArraySetIID"] = arrayIid(true);
    exports["SafeArrayGetIID"] = arrayIid(false);

    const freeStrings = (data: number, start: number, end: number) => {
        for (let i = start; i < end; i += 4) {
            const str = Mem.readUint32(data + i) ?? 0;
            if (str >= 4) free(str - 4);
        }
    };
    exports["SafeArrayRedim"] = (_, mem, args) => {
        const [psa, bound] = args;
        if (!psa || !bound || psa + 24 > mem.length || bound + 8 > mem.length ||
            !isValidAddress(mem, psa, 24, "rw") || !isValidAddress(mem, bound, 8, "r")) return E_INVALIDARG;
        const v = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const dims = v.getUint16(psa, true), flags = v.getUint16(psa + 2, true);
        if (!dims || flags & 0x10 || psa + 16 + 8 * dims > mem.length) return E_INVALIDARG;
        if (v.getUint32(psa + 8, true)) return DISP_E_ARRAYISLOCKED;
        const entry = owned.get(psa);
        const data = v.getUint32(psa + 12, true);
        if (!entry || entry.dataPtr !== data) return E_INVALIDARG;
        const size = v.getUint32(psa + 4, true);
        let stride = size;
        for (let i = 1; i < dims; i++) stride *= v.getUint32(psa + 16 + i * 8, true);
        const count = v.getUint32(bound, true), lower = v.getInt32(bound + 4, true);
        const oldBytes = stride * v.getUint32(psa + 16, true), bytes = stride * count;
        if (!size || !Number.isSafeInteger(bytes) || bytes > mem.length || data + oldBytes > mem.length ||
            !Number.isSafeInteger(oldBytes)) return E_OUTOFMEMORY;
        if (bytes !== oldBytes) {
            const replacement = alloc(Math.max(1, bytes));
            if (!replacement) return E_OUTOFMEMORY;
            const fresh = System.getInstance().process?.getCurrentMemory?.() ?? mem;
            const keep = Math.min(oldBytes, bytes);
            if (data) fresh.copyWithin(replacement, data, data + keep);
            fresh.fill(0, replacement + (data ? keep : 0), replacement + Math.max(1, bytes));
            if (data && size === 4 && flags & 0x100) freeStrings(data, keep, oldBytes);
            entry.dataPtr = replacement;
            Mem.writeUint32(psa + 12, replacement);
            free(data);
        }
        Mem.writeUint32(psa + 16, count);
        Mem.writeUint32(psa + 20, lower);
        return S_OK;
    };

    exports["SafeArrayDestroyData"] = (_, mem, args) => {
        const psa = args[0] >>> 0;
        if (!psa) return S_OK;
        if (psa + 16 > mem.length || !isValidAddress(mem, psa, 16, "rw")) return E_INVALIDARG;
        if (Mem.readUint32(psa + 8)) return DISP_E_ARRAYISLOCKED;
        const flags = Mem.readUint16(psa + 2) ?? 0;
        if (flags & FADF_STATIC) {
            const data = Mem.readUint32(psa + 12);
            if (!data) return S_OK;
            const dims = Mem.readUint16(psa);
            const size = Mem.readUint32(psa + 4);
            if (!dims || !size || psa + 16 + dims * 8 > mem.length ||
                !isValidAddress(mem, psa + 16, dims * 8, "r")) return E_INVALIDARG;
            let bytes = size;
            for (let i = 0; i < dims; i++) {
                bytes *= Mem.readUint32(psa + 16 + i * 8) ?? 0;
                if (bytes > mem.length) return E_INVALIDARG;
            }
            if (!bytes) return S_OK;
            if (data + bytes > mem.length || !isValidAddress(mem, data, bytes, "rw")) return E_INVALIDARG;
            if (size === 4 && (flags & FADF_BSTR)) freeStrings(data, 0, bytes);
            mem.fill(0, data, data + bytes);
            return S_OK;
        }
        const entry = owned.get(psa);
        if (entry?.dataPtr) {
            free(entry.dataPtr);
            entry.dataPtr = 0;
            Mem.writeUint32(psa + 12, 0);
        }
        return S_OK;
    };

    exports["SafeArrayAllocData"] = (_ctx, mem, [pointer]) => {
        const psa = pointer >>> 0;
        if (!psa || psa + 16 > mem.length || !isValidAddress(mem, psa, 16, "rw")) return E_INVALIDARG;

        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const dimensions = view.getUint16(psa, true);
        const descriptorBytes = 16 + dimensions * 8;
        if (!dimensions || psa + descriptorBytes > mem.length ||
            !isValidAddress(mem, psa, descriptorBytes, "r")) return E_INVALIDARG;

        let bytes = view.getUint32(psa + 4, true);
        for (let bound = psa + 16; bound < psa + descriptorBytes; bound += 8) {
            bytes *= view.getUint32(bound, true);
            if (!Number.isSafeInteger(bytes) || bytes > mem.length) return E_OUTOFMEMORY;
        }

        // Even a zero-element array has a non-null data pointer on Windows.
        const dataPtr = alloc(Math.max(1, bytes));
        if (!dataPtr) return E_OUTOFMEMORY;
        const currentMemory = System.getInstance().process?.getCurrentMemory?.() ?? mem;
        currentMemory.fill(0, dataPtr, dataPtr + Math.max(1, bytes));
        if (!Mem.writeUint32(psa + 12, dataPtr)) {
            free(dataPtr);
            return E_INVALIDARG;
        }
        owned.set(psa, { descPtr: owned.get(psa)?.descPtr ?? psa, dataPtr });
        return S_OK;
    };

    // The descriptor and its element storage have separate lifetimes.
    exports["SafeArrayDestroyDescriptor"] = (_ctx, mem, [pointer]) => {
        const psa = pointer >>> 0;
        if (!psa) return S_OK;
        if (psa + 16 > mem.length || !isValidAddress(mem, psa, 16, "r")) return E_INVALIDARG;
        const locks = Mem.readUint32(psa + 8);
        if (locks === null) return E_INVALIDARG;
        if (locks) return DISP_E_ARRAYISLOCKED;

        free(owned.get(psa)?.descPtr ?? psa);
        owned.delete(psa);
        return S_OK;
    };

    exports["SafeArrayDestroy"] = (_ctx, mem, args) => {
        const psa = args[0] >>> 0;
        if (!psa) return S_OK;
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const locks = view.getUint32(psa + 8, true);
        if (locks) return DISP_E_ARRAYISLOCKED;

        const entry = owned.get(psa);
        if (entry) {
            free(entry.dataPtr);
            free(entry.descPtr);
            owned.delete(psa);
        }
        return S_OK;
    };

    exports["SafeArrayGetDim"] = (_ctx, mem, args) => {
        const psa = args[0] >>> 0;
        if (!psa || psa + 2 > mem.length) return 0;
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        return view.getUint16(psa, true);
    };

    exports["SafeArrayGetLBound"] = (_ctx, mem, args) => {
        const psa = args[0] >>> 0;
        const nDim = args[1] >>> 0;
        const plLbound = args[2] >>> 0;
        if (!psa || !plLbound) return E_INVALIDARG;
        const bound = readBound(mem, psa, nDim);
        if (!bound) return E_INVALIDARG;
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        view.setInt32(plLbound, bound.lLbound, true);
        return S_OK;
    };

    exports["SafeArrayGetUBound"] = (_ctx, mem, args) => {
        const psa = args[0] >>> 0;
        const nDim = args[1] >>> 0;
        const plUbound = args[2] >>> 0;
        if (!psa || !plUbound) return E_INVALIDARG;
        const bound = readBound(mem, psa, nDim);
        if (!bound) return E_INVALIDARG;
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        view.setInt32(plUbound, bound.lLbound + bound.cElements - 1, true);
        return S_OK;
    };

    exports["SafeArrayAccessData"] = (_ctx, mem, args) => {
        const psa = args[0] >>> 0;
        const ppvData = args[1] >>> 0;
        if (!psa || !ppvData) return E_INVALIDARG;
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const pvData = view.getUint32(psa + 12, true);
        if (!pvData) return E_INVALIDARG;
        const locks = view.getUint32(psa + 8, true);
        view.setUint32(psa + 8, locks + 1, true);
        Mem.writeUint32(ppvData, pvData);
        return S_OK;
    };

    exports["SafeArrayUnaccessData"] = (_ctx, mem, args) => {
        const psa = args[0] >>> 0;
        if (!psa) return E_INVALIDARG;
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const locks = view.getUint32(psa + 8, true);
        if (!locks) return 0x8000ffff; // E_UNEXPECTED
        view.setUint32(psa + 8, locks - 1, true);
        return S_OK;
    };

    // UINT SafeArrayGetElemsize(SAFEARRAY*) — cbElements, the field every element walk needs.
    exports["SafeArrayGetElemsize"] = (_ctx, mem, args) => {
        const psa = args[0] >>> 0;
        if (!psa || psa + 16 > mem.length) return 0;
        return new DataView(mem.buffer, mem.byteOffset, mem.byteLength).getUint32(psa + 4, true);
    };

    // HRESULT SafeArrayLock/Unlock — the same cLocks counter Access/UnaccessData maintains,
    // without handing back the data pointer.
    exports["SafeArrayLock"] = (_ctx, mem, args) => {
        const psa = args[0] >>> 0;
        if (!psa || psa + 16 > mem.length) return E_INVALIDARG;
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        view.setUint32(psa + 8, view.getUint32(psa + 8, true) + 1, true);
        return S_OK;
    };
    exports["SafeArrayUnlock"] = (_ctx, mem, args) => {
        const psa = args[0] >>> 0;
        if (!psa || psa + 16 > mem.length) return E_INVALIDARG;
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const locks = view.getUint32(psa + 8, true);
        if (!locks) return 0x8000ffff; // E_UNEXPECTED
        view.setUint32(psa + 8, locks - 1, true);
        return S_OK;
    };

    const ptrOfIndexThunk: ThunkImplementation = (_ctx, mem, args) => {
        return ptrOfIndex(mem, args[0] >>> 0, args[1] >>> 0, args[2] >>> 0);
    };
    exports["SafeArrayPtrOfIndex"] = ptrOfIndexThunk;

    exports["SafeArrayGetElement"] = (_ctx, mem, args) => {
        const psa = args[0] >>> 0;
        const rgIndices = args[1] >>> 0;
        const pv = args[2] >>> 0;
        if (!psa || !rgIndices || !pv) return E_INVALIDARG;
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const cbElements = view.getUint32(psa + 4, true);
        if (!cbElements) return E_INVALIDARG;

        const elemPtrSlot = alloc(4);
        if (!elemPtrSlot) return E_INVALIDARG;
        const hr = ptrOfIndex(mem, psa, rgIndices, elemPtrSlot);
        if (hr !== S_OK) {
            free(elemPtrSlot);
            return hr;
        }
        const elemPtr = view.getUint32(elemPtrSlot, true);
        free(elemPtrSlot);
        if (elemPtr + cbElements > mem.length || pv + cbElements > mem.length) return E_INVALIDARG;
        mem.set(mem.subarray(elemPtr, elemPtr + cbElements), pv);
        return S_OK;
    };

    exports["SafeArrayPutElement"] = (_ctx, mem, args) => {
        const psa = args[0] >>> 0;
        const rgIndices = args[1] >>> 0;
        const pv = args[2] >>> 0;
        if (!psa || !rgIndices || !pv) return E_INVALIDARG;
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const cbElements = view.getUint32(psa + 4, true);
        if (!cbElements) return E_INVALIDARG;

        const elemPtrSlot = alloc(4);
        if (!elemPtrSlot) return E_INVALIDARG;
        const hr = ptrOfIndex(mem, psa, rgIndices, elemPtrSlot);
        if (hr !== S_OK) {
            free(elemPtrSlot);
            return hr;
        }
        const elemPtr = view.getUint32(elemPtrSlot, true);
        free(elemPtrSlot);
        if (elemPtr + cbElements > mem.length || pv + cbElements > mem.length) return E_INVALIDARG;
        mem.set(mem.subarray(pv, pv + cbElements), elemPtr);
        return S_OK;
    };

    return {
        exports,
        reset: () => owned.clear(),
        captureState: () => Uint32Array.from([...owned].flatMap(([psa, entry]) => [psa === entry.descPtr ? psa : psa | 0x80000000, entry.dataPtr])),
        restoreState: (pairs) => {
            if (pairs.length % 2 !== 0) throw new Error(`oleaut32: a SAFEARRAY table of ${pairs.length} words is not a list of pairs`);
            owned.clear();
            for (let i = 0; i < pairs.length; i += 2) {
                const psa = pairs[i] & 0x7fffffff;
                owned.set(psa, { descPtr: pairs[i] === psa ? psa : psa - 16, dataPtr: pairs[i + 1]! });
            }
        },
    };
}
