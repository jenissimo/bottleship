import { fontEvents } from "./oleaut32-font-events";
import { runGuestRoutine, type GuestRoutine } from "../core/thunking/guest-routine";
import { propertyDispatch } from "./oleaut32-properties";
import type { Process } from "../core/process";
import { System } from "../core/system";
import type { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import { allocateComObject, freeComObject } from "../core/com/com-memory";
import { AutomationTables } from "./oleaut32-tables";
import { readGuidFromMem, writeGuidToMem } from "../core/com/typelib/typelib-types";
import { isValidUserAddress } from "../core/memory/address-guard";

const pointerError = 0x80004003;
const invalid = 0x80070057;
const noInterface = 0x80004002;
const noMemory = 0x8007000e;
const notImplemented = 0x80004001;
const nameOffset = 48;
const view = (m: Uint8Array) => new DataView(m.buffer, m.byteOffset, m.byteLength);
const output = (m: Uint8Array, p: number, n = 4) => isValidUserAddress(m, p >>> 0, n, "rw");
const supported = (m: Uint8Array, iid: number) => isValidUserAddress(m, iid, 16, "r") &&
    ["bef6e002-a874-101a-8bba-00aa00300cab", "00000000-0000-0000-c000-000000000046"].includes(readGuidFromMem(m, iid));

function nameOf(m: Uint8Array, p: number) {
    let name = "";
    const v = view(m);
    for (let i = 0; i < 31; i++) {
        if (!isValidUserAddress(m, p + 2 * i, 2, "r")) return null;
        const c = v.getUint16(p + 2 * i, true);
        if (!c) break;
        name += String.fromCharCode(c);
    }
    return name;
}

function setName(m: Uint8Array, obj: number, text: string) {
    const v = view(m);
    for (let i = 0; i <= text.length; i++) v.setUint16(obj + nameOffset + i * 2, text.charCodeAt(i) || 0, true);
}

// @transient(process-local factory, recreated by Oleaut32.initialize)
const fonts = new WeakMap<Process, ThunkImplementation>();

export function decodeFont(mem: Uint8Array, start: number, desc: number) {
    const v = view(mem);
    const length = mem[start + 10], flags = mem[start + 3];
    if (mem[start] !== 1 || length > 31) return false;
    v.setUint32(desc, 32, true);
    v.setUint32(desc + 4, desc + 32, true);
    v.setUint32(desc + 8, v.getUint32(start + 6, true), true);
    v.setUint32(desc + 12, 0, true);
    v.setUint16(desc + 16, v.getUint16(start + 4, true), true);
    v.setUint16(desc + 18, v.getUint16(start + 1, true), true);
    for (let i = 0; i < 3; i++) v.setUint32(desc + 20 + i * 4, flags >> (i + 1) & 1, true);
    for (let i = 0; i < length; i++) v.setUint16(desc + 32 + 2 * i, mem[start + 11 + i], true);
    v.setUint16(desc + 32 + 2 * length, 0, true);
    return true;
}

export function encodeFont(mem: Uint8Array, p: number) {
    const name = nameOf(mem, p + nameOffset) ?? "";
    const bytes = new Uint8Array(11 + name.length);
    const v = view(mem), out = view(bytes);
    bytes[0] = 1;
    out.setUint16(1, v.getUint16(p + 18, true), true);
    for (let i = 0; i < 3; i++) if (v.getUint32(p + 20 + i * 4, true)) bytes[3] |= 2 << i;
    out.setUint16(4, v.getUint16(p + 16, true), true);
    out.setUint32(6, v.getUint32(p + 8, true), true);
    bytes[10] = name.length;
    for (let i = 0; i < name.length; i++) bytes[i + 11] = name.charCodeAt(i);
    return bytes;
}

export function persistedFont(process: Process, ctx: Parameters<ThunkImplementation>[0], start: number, iid: number, dst: number) {
    const mem = process.getCurrentMemory();
    const create = fonts.get(process);
    if (!create || !decodeFont(mem, start, start + 48)) return 0x80004005;
    return Number(create(ctx, mem, [start + 48, iid, dst]));
}

export function automationFont(process: Process, allocate: ThunkImplementation, tables = new AutomationTables()) {
    const methods: Record<string, ThunkImplementation> = {};
    const events = fontEvents(process, tables, methods);
    const dispatched = Object.create(methods) as typeof methods;
    const dispatch = propertyDispatch(process, "oleaut32_ifontdisp", "bef6e003-a874-101a-8bba-00aa00300cab", dispatched,
        [[0,"Name",8],[2,"Size",6],[3,"Bold",11],[4,"Italic",11],[5,"Underline",11],[6,"Strikethrough",11],[7,"Weight",2],[8,"Charset",2]], tables);
    const refs = (m: Uint8Array, p: number, delta: number) => {
        const v = view(m);
        const count = v.getUint32(p + 4, true) + delta;
        v.setUint32(p + 4, count, true);
        if (!count) freeComObject(process.memory, p);
        return count;
    };
    const persist: Record<string, ThunkImplementation> = {};
    const persisted = (iid: string) => iid === "00000109-0000-0000-c000-000000000046" || iid === "0000010c-0000-0000-c000-000000000046";
    const getPersistTable = tables.define(process, "oleaut32_ifontpersist", () => ({moduleName: "oleaut32_ifontpersist", handlers: persist,
        methods: Object.keys(persist).map((name, i) => {
            const argCount = [3,1,1,2,1,2,3,2][i];
            return {name, argCount, stackCleanupBytes: argCount * 4};
        }),
    }));
    const pointer = (obj: number, guid: string) => {
        if (!persisted(guid)) return dispatch.pointer(obj, guid);
        const persistTable = getPersistTable();
        if (!persistTable) return 0;
        view(process.getCurrentMemory()).setUint32(obj + 132, persistTable, true);
        return obj + 132;
    };
    for (const name of ["QueryInterface", "AddRef", "Release"]) {
        persist[name] = (ctx, mem, [ptr, ...args]) => methods[name](ctx, mem, [ptr - 132, ...args]);
    }
    persist.GetClassID = (_, mem, [, dst]) => {
        if (!output(mem, dst, 16)) return pointerError;
        writeGuidToMem(mem, dst, "0be35203-8f91-11ce-9de3-00aa004bb851");
        return 0;
    };
    persist.IsDirty = (_, mem, [ptr]) => mem[ptr - 132 + 40] ? 0 : 1;
    const transfer = (save: boolean): ThunkImplementation => (ctx, mem, [ptr, stream, clear]) => {
        const obj = ptr - 132;
        if (!isValidUserAddress(mem, stream, 4, "r")) return pointerError;
        const table = view(mem).getUint32(stream, true);
        if (!isValidUserAddress(mem, table, 20, "r")) return pointerError;
        const fn = view(mem).getUint32(table + (save ? 16 : 12), true);
        const tag = save ? "IFont.Save" : "IFont.Load";
        return runGuestRoutine(ctx, mem, (function* (): GuestRoutine {
            const temp = process.memory.allocHeapBlock(148);
            if (!temp) return noMemory;
            try {
                const count = temp + 144;
                const currentFontMemory = () => process.getCurrentMemory();
                const data = save ? encodeFont(currentFontMemory(), obj) : null;
                if (data) currentFontMemory().set(data, temp);
                const size = data ? data.length : 11;
                view(currentFontMemory()).setUint32(count, 0, true);
                const hr = yield {fn, args: [stream, temp, size, count], tag};
                if (hr >>> 31) return hr;
                if (view(currentFontMemory()).getUint32(count, true) !== size) return save ? 0x8003001d : 0x8003001e;
                if (!save) {
                    const len = currentFontMemory()[temp + 10];
                    if (len > 31) return invalid;
                    if (len) {
                        view(currentFontMemory()).setUint32(count, 0, true);
                        const next = yield {fn, args: [stream, temp + 11, len, count], tag};
                        if (next >>> 31) return next;
                        if (view(currentFontMemory()).getUint32(count, true) !== len) return 0x8003001e;
                    }
                    if (!decodeFont(currentFontMemory(), temp, temp + 48)) return invalid;
                    currentFontMemory().copyWithin(obj + 8, temp + 56, temp + 80);
                    currentFontMemory().copyWithin(obj + nameOffset, temp + 80, temp + 80 + 2 * (len + 1));
                }
                if (!save || clear) currentFontMemory()[obj + 40] = 0;
                return 0;
            } finally { process.memory.free(temp); }
        })(), save ? 12 : 8, tag);
    };
    persist.Load = transfer(false);
    persist.Save = transfer(true);
    persist.GetSizeMax = (_, m, [ptr, dst]) => {
        if (!output(m, dst, 8)) return pointerError;
        view(m).setBigUint64(dst, BigInt(encodeFont(m, ptr - 132).length), true);
        return 0;
    };
    methods.QueryInterface = (ctx, m, [p, iid, dst]) => {
        if (!output(m, dst)) return pointerError;
        view(m).setUint32(dst, 0, true);
        if (!isValidUserAddress(m, iid, 16, "r")) return pointerError;
        const guid = readGuidFromMem(m, iid);
        if (guid === events.containerId) return events.query(ctx, m, p, dst);
        if (!supported(m, iid) && !dispatch.supports(guid) && !persisted(guid)) return noInterface;
        const iface = pointer(p, guid);
        if (!iface) return noMemory;
        refs(m, p, 1);
        view(m).setUint32(dst, iface, true);
        return 0;
    };
    methods.AddRef = (_ctx, m, [p]) => refs(m, p, 1);
    methods.Release = (ctx, m, [p]) => {
        if (view(m).getUint32(p + 4, true) !== 1) return refs(m, p, -1);
        return events.fire(ctx, m, p, -1, 4, () => refs(process.getCurrentMemory(), p, -1));
    };
    methods.get_Name = (ctx, m, [p, dst]) => {
        if (!output(m, dst)) return pointerError;
        const name = nameOf(m, p + nameOffset);
        if (name === null) return invalid;
        const str = Number(allocate(ctx, m, [p + nameOffset, name.length]));
        if (!str) return noMemory;
        view(m).setUint32(dst, str, true);
        return 0;
    };
    methods.put_Name = (_ctx, m, [p, addr]) => {
        const name = nameOf(m, addr);
        if (name === null) return invalid;
        setName(m, p, name);
        m[p + 40] = 1;
        return 0;
    };
    methods.get_Size = (_ctx, m, [p, dst]) => {
        if (!output(m, dst, 8)) return pointerError;
        m.copyWithin(dst, p + 8, p + 16);
        return 0;
    };
    methods.put_Size = (_ctx, m, [p, lo, hi]) => {
        const v = view(m);
        v.setUint32(p + 8, lo, true);
        v.setUint32(p + 12, hi, true);
        m[p + 40] = 1;
        return 0;
    };
    for (const [field, offset] of [["Bold", 16], ["Italic", 20], ["Underline", 24], ["Strikethrough", 28], ["Weight", 16], ["Charset", 18]] as const) {
        const short = field === "Weight" || field === "Charset";
        methods["get_" + field] = (_ctx, m, [p, dst]) => {
            if (!output(m, dst, short ? 2 : 4)) return pointerError;
            const v = view(m);
            if (short) v.setInt16(dst, v.getInt16(p + offset, true), true);
            else v.setUint32(dst, field === "Bold" ? Number(v.getInt16(p + 16, true) >= 600) : v.getUint32(p + offset, true), true);
            return 0;
        };
        methods["put_" + field] = (_ctx, m, [p, value]) => {
            const v = view(m);
            m[p + 40] = 1;
            if (short) v.setInt16(p + offset, value, true);
            else if (field === "Bold") v.setInt16(p + 16, value ? 700 : 400, true);
            else v.setUint32(p + offset, Number(!!value), true);
            return 0;
        };
    }
    for (const [field, id] of [["Name", 0], ["Size", 2], ["Bold", 3], ["Italic", 4], ["Underline", 5],
        ["Strikethrough", 6], ["Weight", 7], ["Charset", 8]] as const) {
        const name = "put_" + field, put = methods[name];
        const notify = (cleanup: number): ThunkImplementation => (ctx, mem, args) => {
            const result = put(ctx, mem, args);
            if (result !== 0) return result;
            return events.fire(ctx, mem, args[0], id, cleanup, () => 0);
        };
        methods[name] = notify(field === "Size" ? 12 : 8);
        dispatched[name] = notify(36);
    }
    methods.get_hFont = (_ctx, m, [p, dst]) => {
        if (!output(m, dst)) return pointerError;
        const v = view(m);
        const name = nameOf(m, p + nameOffset);
        if (name === null) return invalid;
        const points = Number(v.getBigInt64(p + 8, true)) / 10000;
        const ratio = v.getInt32(p + 32, true) / v.getInt32(p + 36, true);
        const height = -Math.max(1, Math.round(points * 2540 * ratio / 72));
        const font = System.getInstance().gdiContext.createFont(height, 0, v.getInt16(p + 16, true),
            !!v.getUint32(p + 20, true), name, 0, 0, v.getInt16(p + 18, true));
        v.setUint32(dst, font, true);
        return font ? 0 : noMemory;
    };
    methods.Clone = (_ctx, m, [p, dst]) => {
        if (!output(m, dst)) return pointerError;
        const clone = allocateComObject(process.memory, m, view(m).getUint32(p, true));
        if (!clone) return noMemory;
        const fresh = process.getCurrentMemory();
        fresh.copyWithin(clone + 8, p + 8, p + nameOffset + 64);
        view(fresh).setUint32(clone + 4, 1, true);
        view(fresh).setUint32(dst, clone, true);
        return 0;
    };
    methods.IsEqual = (_ctx, m, [p, other]) => {
        if (!isValidUserAddress(m, other, nameOffset + 64, "r")) return invalid;
        if (view(m).getUint32(other, true) !== view(m).getUint32(p, true)) return 1;
        return m.subarray(p + 8, p + 32).every((c, i) => c === m[other + 8 + i]) &&
            nameOf(m, p + nameOffset) === nameOf(m, other + nameOffset) ? 0 : 1;
    };
    methods.SetRatio = (_ctx, m, [p, logical, metric]) => {
        if (!logical || !metric) return invalid;
        view(m).setInt32(p + 32, logical, true);
        view(m).setInt32(p + 36, metric, true);
        return 0;
    };
    methods.QueryTextMetrics = () => notImplemented;
    methods.AddRefHfont = () => notImplemented;
    methods.ReleaseHfont = () => notImplemented;
    methods.SetHdc = () => notImplemented;
    const order = Object.keys(methods);
    const getTable = tables.define(process, "oleaut32_ifont", () => ({
        moduleName: "oleaut32_ifont", handlers: methods,
        methods: order.map(name => {
            const argCount = ["QueryInterface", "put_Size", "SetRatio"].includes(name) ? 3 :
                ["AddRef", "Release"].includes(name) ? 1 : 2;
            return { name, argCount, stackCleanupBytes: argCount * 4 };
        }),
    }));
    const create: ThunkImplementation = (_ctx, m, [desc, iid, dst]) => {
        if (!output(m, dst)) return pointerError;
        const v = view(m);
        v.setUint32(dst, 0, true);
        if (!isValidUserAddress(m, iid, 16, "r")) return pointerError;
        const guid = readGuidFromMem(m, iid);
        if (!supported(m, iid) && !dispatch.supports(guid) && !persisted(guid)) return noInterface;
        if (desc && (!isValidUserAddress(m, desc, 32, "r") || v.getUint32(desc, true) < 32)) return invalid;
        const addr = desc && v.getUint32(desc + 4, true);
        const name = addr ? nameOf(m, addr) : "MS Sans Serif";
        if (name === null) return invalid;
        const table = getTable();
        if (!table) return noMemory;
        const obj = allocateComObject(process.memory, process.getCurrentMemory(), table);
        if (!obj) return noMemory;
        const mem = process.getCurrentMemory(), fresh = view(mem);
        fresh.setUint32(obj + 4, 1, true);
        if (desc) mem.copyWithin(obj + 8, desc + 8, desc + 32);
        else {
            fresh.setBigInt64(obj + 8, 80000n, true);
            fresh.setUint16(obj + 16, 400, true);
        }
        fresh.setUint32(obj + 32, 96, true);
        fresh.setUint32(obj + 36, 2540, true);
        setName(mem, obj, name);
        const iface = pointer(obj, guid);
        if (!iface) { freeComObject(process.memory, obj); return noMemory; }
        fresh.setUint32(dst, iface, true);
        return 0;
    };
    fonts.set(process, create);
    return { create, methods, persist };
}
