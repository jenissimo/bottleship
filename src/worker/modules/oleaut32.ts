import { AutomationTables } from "./oleaut32-tables";
import { dateFromStr, dateFromUdate, udateFromDate, formatDate } from "./oleaut32-date";
import { getSystemColorRef } from "./user32/system";
import { automationPicture } from "./oleaut32-picture";
import { automationFont } from "./oleaut32-font";
import { parseNumber, numberFromParse } from "./oleaut32-decimal";
import { IModule } from "../core/module";
import { Process } from "../core/process";
import { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import { Logger, LogCategory } from "../core/logger";
import { System } from "../core/system";
import { Mem } from "../core/memory/mem-accessor";
import { isValidAddress } from "../core/memory/address-guard";
import { TypeLibRuntime } from "../core/com/typelib/typelib-objects";
import { createSafeArrayExports } from "./oleaut32-safearray";
import { createVariantOpExports } from "./oleaut32-variant-ops";
import { errorInfoExports, hasErrorInfo, forgetErrorInfo } from "./oleaut32-error-info";
import { savestateParticipants, savestatesEnabled, stateKeys, type FieldPolicy } from "../savestate/participant";
import { CaptureRefusal } from "../savestate/object-codecs";
import type { SaveValue } from "../savestate/value-codec";

const S_OK = 0x00000000;
const E_INVALIDARG = 0x80070057;
const E_POINTER = 0x80004003;
const DISP_E_TYPEMISMATCH = 0x80020005;
const VT_EMPTY = 0;
const VT_NULL = 1;
const VT_I2 = 2;
const VT_I4 = 3;
const VT_R4 = 4;
const VT_R8 = 5;
const VT_DATE = 7;
const VT_BSTR = 8;
const VT_BOOL = 11;
const VT_UI1 = 17;
const VT_UI4 = 19;
const VT_ARRAY = 0x2000;
const VT_BYREF = 0x4000;
const VT_TYPEMASK = 0x0fff;

export const OLEAUT32_FIELDS = {
    name: 'transient', exports: 'host', process: 'host', tables: 'save', typeLibRuntime: 'save', safeArray: 'save',
} as const satisfies Record<string, FieldPolicy>;

export interface Oleaut32State {
    safeArrays: Uint32Array;
    types: ReturnType<TypeLibRuntime["captureState"]>;
    tables: [string, number][];
}

export const OLEAUT32_SCHEMA = {
    module: OLEAUT32_FIELDS,
    safeArrayRow: ['descriptor', 'data'],
    library: ["ptr", "refCount", "libAttrAddr", "path", "libid"],
    info: ["ptr", "refCount", "libPtr", "index", "typeAttrAddr", "guid", "kind"],
    table: ["name", "address"],
    state: stateKeys<Oleaut32State>({ safeArrays: true, tables: true, types: true }),
};

export class Oleaut32 implements IModule {
    name = "oleaut32";
    exports: Record<string, ThunkImplementation> = {};
    private process!: Process;
    private tables = new AutomationTables();
    private typeLibRuntime = new TypeLibRuntime();
    private safeArray = createSafeArrayExports();

    captureSavestate(): Oleaut32State {
        if (hasErrorInfo(this.process)) throw new CaptureRefusal("oleaut32: live Automation error info");
        return { safeArrays: this.safeArray.captureState(), types: this.typeLibRuntime.captureState(), tables: this.tables.capture() };
    }

    restoreSavestate(s: Oleaut32State): void {
        if (hasErrorInfo(this.process)) throw new CaptureRefusal("oleaut32: live Automation error info");
        const open = this.typeLibRuntime.openForSavestate();
        if (open.length > 0) throw new Error(`oleaut32: the fresh session is not idle: ${open.slice(0, 4).join(', ')}`);
        this.safeArray.restoreState(s.safeArrays);
        this.tables.restore(this.process, s.tables);
        this.typeLibRuntime.restoreState(s.types);
    }

    registerSavestate(): () => void {
        return savestateParticipants.add({
            id: 'oleaut32', version: 2, order: 67, covers: ['oleaut32'], schema: OLEAUT32_SCHEMA as unknown as SaveValue,
            migrations: {
                1: { schemaHash: "1dd6aade52f87f64", migrate: v => ({
                    safeArrays: (v as Record<string, SaveValue>).safeArrays!, types: { libraries: [], infos: [] }, tables: [],
                }) },
            },
            capture: () => {
                try {
                    return this.captureSavestate() as unknown as SaveValue;
                } catch (e) {
                    throw e instanceof CaptureRefusal ? e : new CaptureRefusal(e instanceof Error ? e.message : String(e));
                }
            },
            restore: (saved) => this.restoreSavestate(saved as unknown as Oleaut32State),
        });
    }

    initialize(process: Process): void {
        if (savestatesEnabled()) this.registerSavestate();
        this.process = process;
        const alloc = (size: number) => System.getInstance().process?.memory?.allocHeapBlock(size) ?? 0;

        this.typeLibRuntime.initialize(process);

        // The build identifier returned by Windows OLE Automation.
        this.exports["OaBuildVersion"] = () => 0x00321396;

        // ---- BSTR functions ----

        this.exports["SysAllocString"] = (ctx, mem, args) => {
            const psz = args[0] >>> 0;
            if (!psz) return 0;

            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            let len = 0;
            while (psz + len * 2 + 1 < mem.length) {
                if (view.getUint16(psz + len * 2, true) === 0) break;
                len++;
            }

            const totalSize = 4 + len * 2 + 2;
            const block = alloc(totalSize);
            if (!block) return 0;

            view.setUint32(block, len * 2, true);
            for (let i = 0; i < len; i++) {
                view.setUint16(block + 4 + i * 2, view.getUint16(psz + i * 2, true), true);
            }
            view.setUint16(block + 4 + len * 2, 0, true);
            return block + 4;
        };

        this.exports["SysAllocStringLen"] = (ctx, mem, args) => {
            const psz = args[0] >>> 0;
            const len = args[1] >>> 0;

            const totalSize = 4 + len * 2 + 2;
            const block = alloc(totalSize);
            if (!block) return 0;

            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            view.setUint32(block, len * 2, true);
            if (psz) {
                for (let i = 0; i < len; i++) {
                    view.setUint16(block + 4 + i * 2, view.getUint16(psz + i * 2, true), true);
                }
            } else {
                for (let i = 0; i < len; i++) {
                    view.setUint16(block + 4 + i * 2, 0, true);
                }
            }
            view.setUint16(block + 4 + len * 2, 0, true);
            return block + 4;
        };

        const sysAllocStringLen = this.exports["SysAllocStringLen"];
        this.exports["OleCreateFontIndirect"] = automationFont(process, sysAllocStringLen, this.tables).create;
        this.exports["OleTranslateColor"] = (ctx, mem, args) => {
            const [color, palette, dst] = args;
            const type = color >>> 24;
            if (type === 128 && (color & 0xffffff) > 30) return E_INVALIDARG;
            if (![0, 1, 2, 128].includes(type)) return E_INVALIDARG;
            const ref = type === 128 ? getSystemColorRef(color & 255) : type === 0 && palette ? color | 0x02000000 : color;
            if (dst) {
                if (!isValidAddress(mem, dst, 4, "rw")) return E_INVALIDARG;
                new DataView(mem.buffer, mem.byteOffset, mem.byteLength).setUint32(dst, ref, true);
            }
            return S_OK;
        };
        const picture = automationPicture(process, this.tables);
        this.exports["VarDateFromUdate"] = dateFromUdate;
        this.exports["VarDateFromStr"] = dateFromStr;
        this.exports["VarUdateFromDate"] = udateFromDate;
        this.exports["OleCreatePictureIndirect"] = picture.create;
        this.exports["OleLoadPictureEx"] = picture.load(true);
        this.exports["OleLoadPicture"] = picture.load(false);

        const sysReAllocStringLen: ThunkImplementation = (_ctx, mem, args) => {
            const pbstr = args[0] >>> 0;
            const psz = args[1] >>> 0;
            const len = args[2] >>> 0;
            if (len >= 0x7ffffff9) return 0;
            if (!pbstr || pbstr + 4 > mem.length) return 0;

            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            const oldBstr = view.getUint32(pbstr, true);

            if (oldBstr) {
                const newByteLen = len * 2;
                const totalSize = 4 + newByteLen + 2;
                const newBlock = alloc(totalSize);
                if (!newBlock) return 0;

                view.setUint32(newBlock, newByteLen, true);
                if (psz && psz !== oldBstr) {
                    for (let i = 0; i < len; i++) {
                        view.setUint16(newBlock + 4 + i * 2, view.getUint16(psz + i * 2, true), true);
                    }
                } else if (oldBstr >= 4) {
                    const oldBlock = oldBstr - 4;
                    const oldByteLen = view.getUint32(oldBlock, true);
                    const oldCharLen = oldByteLen / 2;
                    const copyChars = Math.min(oldCharLen, len);
                    for (let i = 0; i < copyChars; i++) {
                        view.setUint16(newBlock + 4 + i * 2, view.getUint16(oldBstr + i * 2, true), true);
                    }
                    for (let i = copyChars; i < len; i++) {
                        view.setUint16(newBlock + 4 + i * 2, 0, true);
                    }
                }
                view.setUint16(newBlock + 4 + len * 2, 0, true);

                const newBstr = newBlock + 4;
                view.setUint32(pbstr, newBstr, true);
                System.getInstance().process?.memory?.free(oldBstr - 4);
                return 1;
            }

            const newBstr = Number(sysAllocStringLen(_ctx, mem, [psz, len])) >>> 0;
            view.setUint32(pbstr, newBstr, true);
            return 1;
        };
        this.exports["SysReAllocStringLen"] = sysReAllocStringLen;

        this.exports["SysFreeString"] = (ctx, mem, args) => {
            this.sysFreeString(args[0] >>> 0);
            return 0;
        };
        this.exports["SysStringLen"] = (ctx, mem, args) => {
            const bstr = args[0] >>> 0;
            if (!bstr || bstr < 4) return 0;
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            return view.getUint32(bstr - 4, true) / 2;
        };

        // UINT SysStringByteLen(BSTR) — OLEAUT32 ordinal 149. The prefix DWORD IS the
        // byte count, so this is the raw value SysStringLen halves.
        this.exports["SysStringByteLen"] = (ctx, mem, args) => {
            const bstr = args[0] >>> 0;
            if (!bstr || bstr < 4) return 0;
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            return view.getUint32(bstr - 4, true);
        };

        // BSTR SysAllocStringByteLen(LPCSTR psz, UINT len) — OLEAUT32 ordinal 150.
        // Unlike SysAllocStringLen, len is a byte count and the source may be binary
        // (including embedded NULs). A null psz deliberately leaves the payload untouched.
        const sysAllocStringByteLen: ThunkImplementation = (_ctx, mem, args) => {
            const psz = args[0] >>> 0;
            const len = args[1] >>> 0;
            // DWORD BSTR byte prefix + mandatory OLECHAR terminator must not overflow.
            if (len >= 0xfffffff9) return 0;

            const block = alloc(4 + len + 2);
            if (!block) return 0;

            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            view.setUint32(block, len, true);
            if (psz) {
                if (!isValidAddress(mem, psz, len, "r")) {
                    System.getInstance().process?.memory?.free(block);
                    return 0;
                }
                mem.copyWithin(block + 4, psz, psz + len);
            }
            view.setUint16(block + 4 + len, 0, true);
            return block + 4;
        };
        this.exports["SysAllocStringByteLen"] = sysAllocStringByteLen;

        const putText = (ctx: Parameters<ThunkImplementation>[0], mem: Uint8Array, dst: number, text: string) => {
            if (!dst || dst + 4 > mem.length || !isValidAddress(mem, dst, 4, "rw")) return E_INVALIDARG;
            const out = Number(sysAllocStringLen(ctx, mem, [0, text.length]));
            if (!out) return 0x8007000e;
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            for (let i = 0; i < text.length; i++) view.setUint16(out + i * 2, text.charCodeAt(i), true);
            view.setUint32(dst, out, true);
            return S_OK;
        };
        this.exports["VarBstrFromI2"] = (ctx, mem, args) => putText(ctx, mem, args[3] >>> 0, String((args[0] << 16) >> 16));
        const decimalComma = (lcid: number) => [7, 10, 12, 16].includes(lcid & 1023);
        this.exports["VarBstrFromR8"] = (ctx, mem, args) => {
            const v = new DataView(new ArrayBuffer(8));
            v.setUint32(0, args[0], true);
            v.setUint32(4, args[1], true);
            const value = v.getFloat64(0, true);
            if (!Number.isFinite(value)) return 0x8002000a;
            const text = Number(value.toPrecision(15)).toString().replace("e", "E");
            return putText(ctx, mem, args[4], decimalComma(args[2]) ? text.replace(".", ",") : text);
        };
        const fromStr = (short: boolean): ThunkImplementation => (ctx, mem, args) => {
            const [ptr, lcid, , dst] = args;
            if (!ptr || !dst || dst + (short ? 2 : 4) > mem.length || !isValidAddress(mem, dst, short ? 2 : 4, "rw")) return E_INVALIDARG;
            let text = "";
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            for (let p = ptr; ; p += 2) {
                if (p + 2 > mem.length || !isValidAddress(mem, p, 2, "r")) return E_INVALIDARG;
                const c = view.getUint16(p, true);
                if (!c) break;
                if (text.length >= 65536) return 0x8002000a;
                text += String.fromCharCode(c);
            }
            text = text.trim();
            if (/^&(?:h[0-9a-f]+|o[0-7]+)$/i.test(text)) {
                const value = Number.parseInt(text.slice(2), text[1].toLowerCase() === "h" ? 16 : 8);
                if (value > (short ? 65535 : 4294967295)) return 0x8002000a;
                if (short) view.setUint16(dst, value, true);
                else view.setUint32(dst, value, true);
                return S_OK;
            }
            if (decimalComma(lcid)) text = text.replace(/[,.]/g, c => c === "." ? "," : ".");
            if (!/^[+-]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return DISP_E_TYPEMISMATCH;
            const number = Number(text.replace(/,/g, ""));
            const lower = Math.floor(number);
            const result = number - lower === 0.5 ? lower + (lower & 1) : Math.round(number);
            if (!Number.isFinite(result) || result < -2147483648 || result > 2147483647) return 0x8002000a;
            if (short && (result < -32768 || result > 32767)) return 0x8002000a;
            if (short) view.setInt16(dst, result, true);
            else view.setInt32(dst, result, true);
            return S_OK;
        };
        this.exports["VarI4FromStr"] = fromStr(false);
        this.exports["VarI2FromStr"] = fromStr(true);
        this.exports["VarBstrFromI4"] = (ctx, mem, args) => putText(ctx, mem, args[3] >>> 0, String(args[0] | 0));
        this.exports["VarBstrFromUI1"] = (ctx, mem, args) => putText(ctx, mem, args[3] >>> 0, String(args[0] & 255));
        const getText = (mem: Uint8Array, ptr: number) => {
            if (!ptr) return "";
            if (ptr < 4 || ptr > mem.length || !isValidAddress(mem, ptr - 4, 4, "r")) return null;
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            const size = view.getUint32(ptr - 4, true);
            if (ptr + size > mem.length || (size && !isValidAddress(mem, ptr, size, "r"))) return null;
            let text = "";
            for (let p = ptr; p + 1 < ptr + size; p += 2) text += String.fromCharCode(view.getUint16(p, true));
            return text;
        };
        this.exports["VarBstrCat"] = (ctx, mem, args) => {
            const a = getText(mem, args[0] >>> 0), b = getText(mem, args[1] >>> 0);
            if (a === null || b === null) return E_INVALIDARG;
            return putText(ctx, mem, args[2] >>> 0, a + b);
        };
        this.exports["VarBstrCmp"] = (_ctx, mem, args) => {
            let a = getText(mem, args[0] >>> 0), b = getText(mem, args[1] >>> 0);
            if (a === null || b === null) return E_INVALIDARG;
            if (args[3] & 1) { a = a.toLowerCase(); b = b.toLowerCase(); }
            return a === b ? 1 : a < b ? 0 : 2;
        };
        this.exports["VarParseNumFromStr"] = parseNumber;
        this.exports["VarNumFromParseNum"] = numberFromParse;
        this.exports["VarFormat"] = (ctx, mem, args) => {
            const [source, format, , , , result] = args;
            const src = source >>> 0, fmt = format >>> 0, dst = result >>> 0;
            if (!src || !dst || src + 16 > mem.length || dst + 4 > mem.length ||
                !isValidAddress(mem, src, 16, "r") || !isValidAddress(mem, dst, 4, "rw")) return E_INVALIDARG;
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            let mask = "";
            if (fmt) {
                for (let p = fmt; ; p += 2) {
                    if (p + 2 > mem.length || !isValidAddress(mem, p, 2, "r")) return E_INVALIDARG;
                    const c = view.getUint16(p, true);
                    if (!c) break;
                    if (mask.length >= 255) return E_INVALIDARG;
                    mask += String.fromCharCode(c);
                }
            }
            const vt = view.getUint16(src, true);
            const base = vt & ~VT_BYREF;
            const size = base === 7 || base === VT_R8 ? 8 : base === VT_UI1 ? 1 : base === VT_I2 ? 2 : 4;
            const p = vt & VT_BYREF ? view.getUint32(src + 8, true) : src + 8;
            if (!p || p + size > mem.length || !isValidAddress(mem, p, size, "r")) return E_INVALIDARG;
            if (base === 7) {
                const date = formatDate(view.getFloat64(p, true), mask);
                return date === null ? 0x80004001 : putText(ctx, mem, dst, date);
            }
            let value: number;
            switch (base) {
                case VT_UI1: value = view.getUint8(p); break;
                case VT_I2: value = view.getInt16(p, true); break;
                case VT_I4: value = view.getInt32(p, true); break;
                case VT_UI4: value = view.getUint32(p, true); break;
                case VT_R4:
                case VT_R8:
                    value = base === VT_R4 ? view.getFloat32(p, true) : view.getFloat64(p, true);
                    if (!Number.isFinite(value)) return 0x8002000a;
                    if (!mask) {
                        // Without a mask the number keeps its fraction, to the precision of its type.
                        const digits = base === VT_R4 ? 7 : 15;
                        return putText(ctx, mem, dst, Number(value.toPrecision(digits)).toString().replace("e", "E"));
                    }
                    if (Math.abs(value) > Number.MAX_SAFE_INTEGER) return 0x8002000a;
                    value = Math.sign(value) * Math.round(Math.abs(value));
                    break;
                default: return 0x80004001;
            }
            const sections = mask.split(";");
            if (sections.length > 4) return 0x80004001;
            const separate = value < 0 && !!sections[1];
            const pattern = (value === 0 ? sections[2] : separate ? sections[1] : "") || sections[0];
            const parts = /^([+ -]*)(#*0*)([+ -]*)$/.exec(pattern);
            if (!parts) return 0x80004001;
            const digits = parts[2].replace(/^#+/, "").length;
            const magnitude = value === 0 && pattern && !digits ? "" : String(Math.abs(value));
            const text = (value < 0 && !separate ? "-" : "") + parts[1] + magnitude.padStart(digits, "0") + parts[3];
            return putText(ctx, mem, dst, text);
        };

        // ---- VARIANT functions ----

        this.exports["VariantInit"] = (ctx, mem, args) => {
            const pvarg = args[0] >>> 0;
            if (pvarg && pvarg + 16 <= mem.length) {
                mem.fill(0, pvarg, pvarg + 16);
            }
            return 0;
        };

        this.exports["VariantClear"] = (ctx, mem, args) => {
            const pvarg = args[0] >>> 0;
            if (!pvarg || pvarg + 16 > mem.length) return E_INVALIDARG;
            this.variantClear(mem, pvarg);
            return S_OK;
        };

        this.exports["VariantCopy"] = (ctx, mem, args) => {
            const pvargDest = args[0] >>> 0;
            const pvargSrc = args[1] >>> 0;
            if (!pvargDest || !pvargSrc) return E_INVALIDARG;
            if (pvargDest + 16 > mem.length || pvargSrc + 16 > mem.length) return E_INVALIDARG;
            return this.variantCopy(mem, pvargDest, pvargSrc);
        };

        // HRESULT VariantCopyInd(VARIANTARG* pvargDest, const VARIANTARG* pvargSrc)
        // Same as VariantCopy except a VT_BYREF source is dereferenced first, so the
        // destination owns a value rather than a pointer into the caller's storage.
        this.exports["VariantCopyInd"] = (ctx, mem, args) => {
            const pvargDest = args[0] >>> 0;
            const pvargSrc = args[1] >>> 0;
            if (!pvargDest || !pvargSrc) return E_INVALIDARG;
            if (pvargDest + 16 > mem.length || pvargSrc + 16 > mem.length) return E_INVALIDARG;
            return this.variantCopyInd(mem, pvargDest, pvargSrc);
        };

        // VariantChangeType(pvargDest, pvargSrc, wFlags, vt) — the TARGET TYPE is the LAST
        // argument in both spellings, and wFlags sits between it and pvargSrc. Reading the
        // flags as the type converts the overwhelmingly common `wFlags == 0` call to VT_EMPTY,
        // and the caller then reads an empty variant as a missing value.
        const variantChangeType = (ctx: Parameters<ThunkImplementation>[0], mem: Uint8Array, dest: number, src: number, vt: number) => {
            const pvargDest = dest >>> 0;
            const pvargSrc = src >>> 0;
            if (!pvargDest || !pvargSrc) return E_INVALIDARG;
            if (pvargDest + 16 > mem.length || pvargSrc + 16 > mem.length) return E_INVALIDARG;
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            const sourceType = view.getUint16(pvargSrc, true);
            if ((vt & 0xffff) === VT_BSTR && (sourceType & ~VT_BYREF) === (VT_ARRAY | VT_UI1)) {
                const readable = (p: number, n: number) => p !== 0 && p + n <= mem.length && isValidAddress(mem, p, n, "r");
                let psa = view.getUint32(pvargSrc + 8, true);
                if (sourceType & VT_BYREF) {
                    if (!readable(psa, 4)) return E_INVALIDARG;
                    psa = view.getUint32(psa, true);
                }
                if (!readable(psa, 24) || view.getUint16(psa, true) !== 1 || view.getUint32(psa + 4, true) !== 1) return E_INVALIDARG;
                const bytes = view.getUint32(psa + 12, true);
                const length = view.getUint32(psa + 16, true);
                if (length && !readable(bytes, length)) return E_INVALIDARG;
                const out = Number(sysAllocStringByteLen(ctx, mem, [length ? bytes : 0, length]));
                if (!out) return 0x8007000e;
                const prior = view.getUint16(pvargDest, true);
                if (prior === (VT_ARRAY | VT_UI1)) {
                    const oldArray = view.getUint32(pvargDest + 8, true);
                    const hr = oldArray && !readable(oldArray, 24) ? E_INVALIDARG
                        : Number(this.safeArray.exports["SafeArrayDestroy"]!(ctx, mem, [oldArray]));
                    if (hr) {
                        this.sysFreeString(out);
                        return hr;
                    }
                } else if (prior === VT_BSTR) {
                    this.sysFreeString(view.getUint32(pvargDest + 8, true));
                }
                mem.fill(0, pvargDest, pvargDest + 16);
                view.setUint16(pvargDest, VT_BSTR, true);
                view.setUint32(pvargDest + 8, out, true);
                return S_OK;
            }
            return this.variantChangeType(mem, pvargDest, pvargSrc, vt & VT_TYPEMASK);
        };
        this.exports["VariantChangeType"] = (ctx, mem, args) => variantChangeType(ctx, mem, args[0], args[1], args[3]);
        // VariantChangeTypeEx(pvargDest, pvargSrc, lcid, wFlags, vt) — one more argument, and
        // the LCID only matters for locale-sensitive string conversions we do not do.
        this.exports["VariantChangeTypeEx"] = (ctx, mem, args) =>
            variantChangeType(ctx, mem, args[0], args[1], args[4]);

        // ---- Active Object Registration ----

        // HRESULT RegisterActiveObject(IUnknown*, REFCLSID, DWORD, DWORD* pdwRegister)
        this.exports["RegisterActiveObject"] = (ctx, mem, args) => {
            const pdwRegister = args[3] >>> 0;
            if (pdwRegister) Mem.writeUint32(pdwRegister, 0x2000);
            return S_OK;
        };

        // HRESULT RevokeActiveObject(DWORD dwRegister, void* pvReserved)
        this.exports["RevokeActiveObject"] = () => S_OK;

        // ---- Type Library ----

        const loadTypeLibImpl = (ctx: unknown, mem: Uint8Array, args: number[]) => {
            const szFile = args[0] >>> 0;
            const pptlib = args[1] >>> 0;
            const path = szFile ? this.readOleString(mem, szFile) : "";
            Logger.log(LogCategory.COM, `LoadTypeLib("${path}")`);
            if (!pptlib) return E_POINTER;
            return this.typeLibRuntime.loadTypeLib(path, pptlib);
        };

        this.exports["LoadTypeLib"] = loadTypeLibImpl;

        this.exports["LoadTypeLibEx"] = (ctx, mem, args) => {
            return loadTypeLibImpl(ctx, mem, [args[0], args[2]]);
        };

        // 162 is LoadRegTypeLib and 163 is RegisterTypeLib, per the export table —
        // they are adjacent and easy to transpose, and a transposed pair both calls
        // the wrong function AND cleans up the wrong number of stack bytes.
        this.exports["LoadRegTypeLib"] = (ctx, mem, args) => {
            const pptlib = args[4] >>> 0;
            if (!pptlib) return E_POINTER;
            return this.typeLibRuntime.loadRegTypeLib(args[0] >>> 0, mem, pptlib);
        };

        this.exports["RegisterTypeLib"] = (ctx, mem, args) => {
            const ptlib = args[0] >>> 0;
            const szFullPath = args[1] >>> 0;
            const path = szFullPath ? this.readOleString(mem, szFullPath) : "";
            return this.typeLibRuntime.registerTypeLib(ptlib, path);
        };

        const errorInfo = errorInfoExports(process);
        Object.assign(this.exports, errorInfo);

        Object.assign(this.exports, this.safeArray.exports);
        Object.assign(this.exports, createVariantOpExports());
    }

    reset(): void {
        forgetErrorInfo(this.process);
        this.tables = new AutomationTables();
        this.typeLibRuntime.reset();
        this.safeArray.reset();
    }

    recreateVTables(): void {
        if (!this.process) return;
        this.typeLibRuntime.recreateVTables(this.process);
    }

    private readWide(mem: Uint8Array, addr: number): string {
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        let out = "";
        let p = addr;
        while (p + 1 < mem.length) {
            const ch = view.getUint16(p, true);
            if (ch === 0) break;
            out += String.fromCharCode(ch);
            p += 2;
        }
        return out;
    }

    private sysFreeString(bstr: number): void {
        if (!bstr || bstr < 4) return;
        const block = (bstr - 4) >>> 0;
        System.getInstance().process?.memory?.free(block);
    }

    private readVariantType(mem: Uint8Array, pvarg: number): number {
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        return view.getUint16(pvarg, true) & VT_TYPEMASK;
    }

    private variantClear(mem: Uint8Array, pvarg: number): void {
        const vt = this.readVariantType(mem, pvarg);
        if (vt === VT_BSTR && new DataView(mem.buffer, mem.byteOffset, mem.byteLength).getUint16(pvarg, true) === VT_BSTR) {
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            const bstr = view.getUint32(pvarg + 8, true);
            this.sysFreeString(bstr);
        }
        mem.fill(0, pvarg, pvarg + 16);
    }

    private copyBstr(mem: Uint8Array, srcBstr: number): number {
        const alloc = (size: number) => System.getInstance().process?.memory?.allocHeapBlock(size) ?? 0;
        if (!srcBstr) return 0;
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        if (srcBstr < 4 || srcBstr > mem.length) return 0;
        const byteLen = view.getUint32(srcBstr - 4, true);
        if (byteLen > mem.length - srcBstr) return 0;
        const block = alloc(byteLen + 6);
        if (!block) return 0;
        const fresh = System.getInstance().process?.getCurrentMemory?.() ?? mem;
        new DataView(fresh.buffer, fresh.byteOffset, fresh.byteLength).setUint32(block, byteLen, true);
        fresh.copyWithin(block + 4, srcBstr, srcBstr + byteLen);
        fresh.fill(0, block + 4 + byteLen, block + 6 + byteLen);
        return block + 4;
    }

    private variantCopy(mem: Uint8Array, dest: number, src: number): number {
        if (dest === src) return S_OK;
        this.variantClear(mem, dest);
        const srcVt = new DataView(mem.buffer, mem.byteOffset, mem.byteLength).getUint16(src, true);
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        view.setUint16(dest, srcVt, true);
        if (srcVt === VT_BSTR) {
            const srcBstr = view.getUint32(src + 8, true);
            const newBstr = this.copyBstr(mem, srcBstr);
            if (srcBstr && !newBstr) return 0x8007000e;
            const fresh = System.getInstance().process?.getCurrentMemory?.() ?? mem;
            new DataView(fresh.buffer, fresh.byteOffset, fresh.byteLength).setUint32(dest + 8, newBstr, true);
            return S_OK;
        }
        mem.set(mem.subarray(src + 2, src + 16), dest + 2);
        return S_OK;
    }

    /** VariantCopy after resolving one level of VT_BYREF indirection on the source. */
    private variantCopyInd(mem: Uint8Array, dest: number, src: number): number {
        const srcVt = new DataView(mem.buffer, mem.byteOffset, mem.byteLength).getUint16(src, true);
        if (!(srcVt & VT_BYREF)) return this.variantCopy(mem, dest, src);

        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const vt = srcVt & VT_TYPEMASK;
        const ref = view.getUint32(src + 8, true) >>> 0;
        const bytes = vt === VT_I2 || vt === VT_BOOL ? 2 : vt === VT_R8 ? 8 : 4;
        if (!ref || ref + bytes > mem.length || !isValidAddress(mem, ref, bytes, "r")) return E_INVALIDARG;
        if (srcVt & VT_ARRAY) return E_INVALIDARG;

        this.variantClear(mem, dest);
        view.setUint16(dest, vt, true);
        switch (vt) {
            case VT_I2: view.setInt16(dest + 8, view.getInt16(ref, true), true); return S_OK;
            case VT_I4:
            case VT_UI4: view.setUint32(dest + 8, view.getUint32(ref, true), true); return S_OK;
            case VT_R4: view.setFloat32(dest + 8, view.getFloat32(ref, true), true); return S_OK;
            case VT_R8: view.setFloat64(dest + 8, view.getFloat64(ref, true), true); return S_OK;
            case VT_BOOL: view.setInt16(dest + 8, view.getInt16(ref, true), true); return S_OK;
            case VT_BSTR:
                // A BYREF BSTR points at the BSTR variable, not at the characters.
                const bstr = view.getUint32(ref, true);
                const copy = this.copyBstr(mem, bstr);
                if (bstr && !copy) return 0x8007000e;
                const fresh = System.getInstance().process?.getCurrentMemory?.() ?? mem;
                new DataView(fresh.buffer, fresh.byteOffset, fresh.byteLength).setUint32(dest + 8, copy, true);
                return S_OK;
            case VT_EMPTY:
            case VT_NULL: return S_OK;
            default:
                // VT_VARIANT|VT_BYREF and the interface types need a second indirection or
                // an AddRef we cannot fake; failing is safer than handing back a pointer
                // the caller will free as a value.
                view.setUint16(dest, VT_EMPTY, true);
                Logger.warn(LogCategory.SYSTEM, `VariantCopyInd: unsupported byref type vt=0x${vt.toString(16)}`);
                return E_INVALIDARG;
        }
    }

    private variantChangeType(mem: Uint8Array, dest: number, src: number, vtNew: number): number {
        const srcVt = this.readVariantType(mem, src);
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const vt = view.getUint16(src, true);
        if (vt === vtNew) return this.variantCopy(mem, dest, src);
        if (vt & ~VT_TYPEMASK & ~VT_BYREF) return DISP_E_TYPEMISMATCH;
        const indirect = (vt & VT_BYREF) !== 0;
        const p = indirect ? view.getUint32(src + 8, true) : src + 8;
        const size = srcVt === VT_UI1 ? 1 : srcVt === VT_I2 || srcVt === VT_BOOL ? 2 : srcVt === VT_R8 || srcVt === VT_DATE ? 8 : 4;
        if (indirect && (!p || p + size > mem.length || !isValidAddress(mem, p, size, "r"))) return E_INVALIDARG;
        const srcVal = size === 1 ? view.getUint8(p) : size === 2 ? view.getUint16(p, true) : view.getUint32(p, true);
        const srcR8 = srcVt === VT_R8 || srcVt === VT_DATE ? view.getFloat64(p, true) : 0;

        const commit = () => {
            this.variantClear(mem, dest);
            view.setUint16(dest, vtNew, true);
        };

        const toI4 = (): number | null => {
            switch (srcVt) {
                case VT_UI1: return view.getUint8(p);
                case VT_I2: return view.getInt16(p, true);
                case VT_I4: return view.getInt32(p, true);
                case VT_UI4: return view.getUint32(p, true) | 0;
                case VT_BOOL: return srcVal ? -1 : 0;
                case VT_R4: return view.getFloat32(p, true) | 0;
                case VT_R8: return srcR8 | 0;
                case VT_BSTR: {
                    const s = this.readWide(mem, srcVal);
                    const n = parseInt(s, 10);
                    return Number.isNaN(n) ? null : n;
                }
                default: return null;
            }
        };

        const toR8 = (): number | null => {
            switch (srcVt) {
                case VT_UI1: return view.getUint8(p);
                case VT_I2: return view.getInt16(p, true);
                case VT_I4: return view.getInt32(p, true);
                case VT_UI4: return view.getUint32(p, true);
                case VT_BOOL: return srcVal ? 1 : 0;
                case VT_R4: return view.getFloat32(p, true);
                case VT_DATE:
                case VT_R8: return srcR8;
                case VT_BSTR: {
                    const s = this.readWide(mem, srcVal);
                    const n = parseFloat(s);
                    return Number.isNaN(n) ? null : n;
                }
                default: return null;
            }
        };

        const toBstr = (): number | null => {
            let text = "";
            switch (srcVt) {
                case VT_UI1: text = String(view.getUint8(p)); break;
                case VT_I2: text = String(view.getInt16(p, true)); break;
                case VT_I4: text = String(view.getInt32(p, true)); break;
                case VT_UI4: text = String(view.getUint32(p, true)); break;
                case VT_BOOL: text = srcVal ? "-1" : "0"; break;
                case VT_R4: text = String(view.getFloat32(p, true)); break;
                case VT_R8: text = String(srcR8); break;
                case VT_BSTR: return this.copyBstr(mem, srcVal);
                default: return null;
            }
            const wcharLen = text.length;
            const alloc = (size: number) => System.getInstance().process?.memory?.allocHeapBlock(size) ?? 0;
            const totalSize = 4 + wcharLen * 2 + 2;
            const block = alloc(totalSize);
            if (!block) return null;
            view.setUint32(block, wcharLen * 2, true);
            for (let i = 0; i < wcharLen; i++) {
                view.setUint16(block + 4 + i * 2, text.charCodeAt(i), true);
            }
            view.setUint16(block + 4 + wcharLen * 2, 0, true);
            return block + 4;
        };

        switch (vtNew) {
            case VT_I2: {
                if (![VT_I2, VT_I4, VT_UI4, VT_UI1, VT_BOOL, VT_R4, VT_R8].includes(srcVt)) return DISP_E_TYPEMISMATCH;
                let value = srcVt === VT_UI4 ? srcVal : toI4();
                if (srcVt === VT_R4 || srcVt === VT_R8) {
                    const x = toR8()!;
                    if (!Number.isFinite(x)) return 0x8002000a;
                    const floor = Math.floor(x);
                    value = x - floor === 0.5 ? floor + (floor & 1) : Math.round(x);
                }
                if (value === null) return DISP_E_TYPEMISMATCH;
                if (value < -32768 || value > 32767) return 0x8002000a;
                commit();
                view.setInt16(dest + 8, value, true);
                return S_OK;
            }
            case VT_I4:
            case VT_UI4: {
                const v = toI4();
                if (v === null) return DISP_E_TYPEMISMATCH;
                commit();
                view.setInt32(dest + 8, v, true);
                return S_OK;
            }
            case VT_R4: {
                const v = toR8();
                if (v === null) return DISP_E_TYPEMISMATCH;
                if (!Number.isFinite(Math.fround(v))) return 0x8002000a;
                commit();
                view.setFloat32(dest + 8, v, true);
                return S_OK;
            }
            case VT_DATE:
            case VT_R8: {
                const v = toR8();
                if (v === null) return DISP_E_TYPEMISMATCH;
                if (vtNew === VT_DATE && (!Number.isFinite(v) || v <= -657435 || v >= 2958466)) return 0x8002000a;
                commit();
                view.setFloat64(dest + 8, v, true);
                return S_OK;
            }
            case VT_BSTR: {
                const bstr = toBstr();
                if (!bstr) return DISP_E_TYPEMISMATCH;
                commit();
                view.setUint32(dest + 8, bstr, true);
                return S_OK;
            }
            case VT_BOOL: {
                const v = toI4();
                if (v === null) return DISP_E_TYPEMISMATCH;
                commit();
                view.setUint32(dest + 8, v ? 0xffffffff : 0, true);
                return S_OK;
            }
            default:
                return DISP_E_TYPEMISMATCH;
        }
    }

    private readOleString(mem: Uint8Array, addr: number): string {
        if (!addr || addr >= mem.length) return "";
        let looksWide = true;
        for (let i = 0; i < 8 && addr + i * 2 + 1 < mem.length; i++) {
            const lo = mem[addr + i * 2];
            const hi = mem[addr + i * 2 + 1];
            if (lo === 0 && i > 0) break;
            if (hi !== 0) {
                looksWide = false;
                break;
            }
        }
        if (looksWide) return this.readWide(mem, addr);
        let out = "";
        for (let p = addr; p < mem.length; p++) {
            const ch = mem[p];
            if (ch === 0) break;
            out += String.fromCharCode(ch);
        }
        return out;
    }
}
