import { drawIconToHdc } from "./user32/window-drawing";
import { propertyDispatch } from "./oleaut32-properties";
import type { Process } from "../core/process";
import type { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import { Mem } from "../core/memory/mem-accessor";
import { isValidUserAddress } from "../core/memory/address-guard";
import { readGuidFromMem } from "../core/com/typelib/typelib-types";

import { runGuestRoutine, type GuestRoutine } from "../core/thunking/guest-routine";
import { System } from "../core/system";
import { readIconFile } from "../winapi/user32/icon-image";
import { allocateComObject, freeComObject } from "../core/com/com-memory";
import { AutomationTables } from "./oleaut32-tables";

const supported = (guid: string) => guid === "7bf80980-bf32-101a-8bbb-00aa00300cab" || guid === "00000000-0000-0000-c000-000000000046";

export function pictureIcon(bytes: Uint8Array, x: number, y: number) {
    const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.length >= 8 && d.getUint32(0, true) === 0x746c) {
        const length = d.getUint32(4, true);
        if (length > bytes.length - 8) return null;
        bytes = bytes.subarray(8, 8 + length);
    }
    const size = (n: number) => n ? Math.min(256, n) : 32;
    if (bytes[2] !== 1) return null;
    return readIconFile(bytes, size(x), size(y));
}

// @transient(process-local factory, recreated by Oleaut32.initialize)
const factories = new WeakMap<Process, ThunkImplementation>();
export const standardPicture = (process: Process) => factories.get(process);

export function automationPicture(process: Process, tables = new AutomationTables()) {
    const methods: Record<string, ThunkImplementation> = {};
    const dispatch = propertyDispatch(process, "oleaut32_ipicturedisp", "7bf80981-bf32-101a-8bbb-00aa00300cab", methods,
        [[0,"Handle",3],[2,"hPal",3],[3,"Type",2],[4,"Width",3],[5,"Height",3]], tables);
    const refs = (p: number, diff: number) => {
        const count = (Mem.readUint32(p + 4) ?? 0) + diff;
        Mem.writeUint32(p + 4, count);
        if (!count) {
            const handle = Mem.readUint32(p + 8) ?? 0;
            if (handle && Mem.readUint32(p + 28)) {
                const system = System.getInstance();
                if (Mem.readUint32(p + 24) === 1) system.gdiContext.deleteObject(handle);
                else if (!system.resourceProvider.getUserObject(handle)?.shared) system.resourceProvider.unregisterUserObject(handle);
            }
            freeComObject(process.memory, p);
        }
        return count;
    };
    methods.QueryInterface = (_, m, [p, iid, dst]) => {
        if (!isValidUserAddress(m, dst, 4, "rw") || !isValidUserAddress(m, iid, 16, "r")) return 0x80004003;
        Mem.writeUint32(dst, 0);
        const guid = readGuidFromMem(m, iid);
        if (!supported(guid) && !dispatch.supports(guid)) return 0x80004002;
        const iface = dispatch.pointer(p, guid);
        if (!iface) return 0x8007000e;
        refs(p, 1);
        Mem.writeUint32(dst, iface);
        return 0;
    };
    methods.AddRef = (_, m, [p]) => refs(p, 1);
    methods.Release = (_, m, [p]) => refs(p, -1);
    const get = (read: (p: number) => number, short = false): ThunkImplementation => (_, m, [p, dst]) => {
        if (!isValidUserAddress(m, dst, short ? 2 : 4, "rw")) return 0x80004003;
        if (short) Mem.writeUint16(dst, read(p));
        else Mem.writeUint32(dst, read(p));
        return 0;
    };
    methods.get_Handle = get(p => (Mem.readUint32(p + 8) ?? 0));
    methods.get_hPal = get(() => 0);
    methods.get_Type = get(p => Mem.readUint32(p + 24) ?? 0, true);
    methods.get_Width = get(p => (Mem.readUint32(p + 12) ?? 0));
    methods.get_Height = get(p => (Mem.readUint32(p + 16) ?? 0));
    const selected = (p: number, handle: number) => {
        const dc = Mem.readUint32(p + 32) ?? 0;
        return dc && System.getInstance().gdiContext.getDCSelectedBitmap(dc) === handle ? dc : 0;
    };
    methods.Render = (_, mem, [p, hdc, x, y, w, h, sx, sy, sw, sh]) => {
        if (!w || !h || !sw || !sh) return 0x800a01e1;
        const handle = Mem.readUint32(p + 8) ?? 0;
        const type = Mem.readUint32(p + 24);
        if (type === 3) return drawIconToHdc(hdc, handle, x | 0, y | 0, w | 0, h | 0) ? 0 : 0x80004005;
        if (type !== 1) return 0x80004001;
        const gdi = System.getInstance().gdiContext;
        const current = selected(p, handle);
        const source = current || gdi.createCompatibleDC(hdc);
        if (!source) return 0x80004005;
        const pixels = (hm: number) => Math.round(hm * 96 / 2540);
        const top = pixels((Mem.readUint32(p + 16) ?? 0) - (sy | 0));
        try {
            if (!current) gdi.selectObject(source, handle);
            if (gdi.getDCSelectedBitmap(source) !== handle) return 0x80004005;
            return gdi.stretchBlt(hdc, x | 0, y | 0, w | 0, h | 0, source,
                pixels(sx | 0), top, pixels(sw | 0), pixels(-(sh | 0)), 0xcc0020) ? 0 : 0x80004005;
        } finally {
            if (!current) gdi.deleteDC(source);
        }
    };
    methods.set_hPal = () => 0x80004001;
    methods.get_CurDC = get(p => selected(p, Mem.readUint32(p + 8) ?? 0));
    methods.SelectPicture = (_, mem, [p, dc, old, bitmap]) => {
        if ((old && !isValidUserAddress(mem, old, 4, "rw")) ||
            (bitmap && !isValidUserAddress(mem, bitmap, 4, "rw"))) return 0x80004003;
        if (Mem.readUint32(p + 24) !== 1) return 0x80004005;
        const handle = Mem.readUint32(p + 8) ?? 0;
        const gdi = System.getInstance().gdiContext;
        const previous = selected(p, handle);
        if (!dc || !handle) return 0x80070057;
        gdi.selectObject(dc, handle);
        if (gdi.getDCSelectedBitmap(dc) !== handle) return 0x80004005;
        if (old) Mem.writeUint32(old, previous);
        if (bitmap) Mem.writeUint32(bitmap, handle);
        Mem.writeUint32(p + 32, dc);
        return 0;
    };
    methods.get_KeepOriginalFormat = get(p => (Mem.readUint32(p + 20) ?? 0));
    methods.put_KeepOriginalFormat = (_, m, [p, val]) => { Mem.writeUint32(p + 20, Number(!!val)); return 0; };
    methods.PictureChanged = () => 0x80004001;
    methods.SaveAsFile = () => 0x80004001;
    methods.get_Attributes = get(p => Mem.readUint32(p + 24) === 3 ? 2 : 0);
    const load = (extended: boolean): ThunkImplementation => (ctx, mem, args) => {
        const [stream,size,run,iid] = args, dst = args[extended ? 7 : 4];
        if (!isValidUserAddress(mem, dst, 4, "rw") || !isValidUserAddress(mem, iid, 16, "r") ||
            !isValidUserAddress(mem, stream, 4, "r")) return 0x80004003;
        Mem.writeUint32(dst, 0);
        const scope = extended ? "OleLoadPictureEx" : "OleLoadPicture";
        const cleanup = extended ? 32 : 20;
        const table = (Mem.readUint32(stream) ?? 0);
        const read = isValidUserAddress(mem, table, 16, "r") && (Mem.readUint32(table + 12) ?? 0);
        if (!read) return 0x80004003;
        const guid = readGuidFromMem(mem, iid);
        if (!supported(guid) && !dispatch.supports(guid)) return 0x80004002;
        if (size > 16777216) return 0x80070057;
        const x = extended ? args[4] : 0, y = extended ? args[5] : 0;
        return runGuestRoutine(ctx, mem, (function* (): GuestRoutine {
            const capacity = Math.min(65536, size || 65536);
            const p = process.memory.allocHeapBlock(capacity + 4);
            if (!p) return 0x8007000e;
            let bytes: Uint8Array;
            try {
                let total = 0, limit = size || 16777216;
                const chunks: Uint8Array[] = [];
                while (total < limit) {
                    const ask = Math.min(capacity, limit - total, !size && total < 8 ? 8 - total : capacity);
                    Mem.writeUint32(p + capacity, 0);
                    const hr = yield {fn: read, args: [stream, p, ask, p + capacity], tag: "IPicture.Read"};
                    if (hr >>> 31) return hr;
                    const count = Mem.readUint32(p + capacity) ?? 0;
                    if (count > ask) return 0x8003001e;
                    if (!count) break;
                    chunks.push(process.getCurrentMemory().slice(p, p + count));
                    total += count;
                    if (!size && total === 8 && chunks.length === 1 && Mem.readUint32(p) === 0x746c) {
                        limit = 8 + (Mem.readUint32(p + 4) ?? 0);
                        if (limit > 16777216) return 0x80070057;
                    }
                    if (hr === 1) break;
                }
                if (!total || size && total !== size) return 0x8003001e;
                bytes = new Uint8Array(total);
                let offset = 0;
                for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
            } finally {
                process.memory.free(p);
            }
            const icon = pictureIcon(bytes, x, y);
            if (!icon) return 0x80004001;
            const {width, height, pixels} = icon;
            const handle = System.getInstance().resourceProvider.registerUserObject({type:"ICON", width, height, pixels, loading:false});
            const hr = make(handle, 3, width, height, 1, run, guid, dst);
            if (hr) System.getInstance().resourceProvider.unregisterUserObject(handle);
            return hr;
        })(), cleanup, scope);
    };
    const getVtable = tables.define(process, "oleaut32_ipicture", () => ({
        moduleName: "oleaut32_ipicture", handlers: methods,
        methods: Object.keys(methods).map((name, i) => {
            const argCount = [3,1,1,2,2,2,2,2,11,2,2,4,2,2,1,4,2][i];
            return {name, argCount, stackCleanupBytes: argCount * 4};
        }),
    }));
    function make(handle: number, type: number, width: number, height: number, own: number, run: number, guid: string, dst: number) {
        const vtable = getVtable();
        if (!vtable) return 0x8007000e;
        const obj = allocateComObject(process.memory, process.getCurrentMemory(), vtable);
        if (!obj) return 0x8007000e;
        Mem.writeUint32(obj + 4, 1);
        Mem.writeUint32(obj + 8, handle);
        Mem.writeUint32(obj + 12, Math.round(width * 2540 / 96));
        Mem.writeUint32(obj + 16, Math.round(height * 2540 / 96));
        Mem.writeUint32(obj + 20, Number(!run));
        Mem.writeUint32(obj + 24, type);
        Mem.writeUint32(obj + 28, own);
        Mem.writeUint32(obj + 32, 0);
        const iface = dispatch.pointer(obj, guid);
        if (!iface) { freeComObject(process.memory, obj); return 0x8007000e; }
        Mem.writeUint32(dst, iface);
        return 0;
    }
    const create: ThunkImplementation = (_, mem, [desc, iid, own, dst]) => {
        if (!isValidUserAddress(mem, dst, 4, "rw") || !isValidUserAddress(mem, iid, 16, "r")) return 0x80004003;
        Mem.writeUint32(dst, 0);
        const guid = readGuidFromMem(mem, iid);
        if (!supported(guid) && !dispatch.supports(guid)) return 0x80004002;
        if (desc && (!isValidUserAddress(mem, desc, 12, "r") || (Mem.readUint32(desc) ?? 0) < 12)) return 0x80070057;
        const type = desc ? Mem.readUint32(desc + 4) ?? 0 : -1;
        if (!type || type === -1) return make(0, type, 0, 0, 0, 0, guid, dst);
        if (type !== 1 && type !== 3) return 0x80004001;
        const handle = Mem.readUint32(desc + 8) ?? 0;
        const image = System.getInstance().resourceProvider.getUserObject(handle);
        if (!image || (type === 1 ? image.type !== "BITMAP" : !["ICON","CURSOR"].includes(image.type))) return 0x80070057;
        return make(handle, type, image.width, image.height, own, 0, guid, dst);
    };
    factories.set(process, create);
    return {load, create, methods};

}
