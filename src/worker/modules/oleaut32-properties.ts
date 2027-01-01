import type { Process } from "../core/process";
import { Mem } from "../core/memory/mem-accessor";
import { isValidUserAddress } from "../core/memory/address-guard";
import { AutomationTables } from "./oleaut32-tables";
import type { ThunkImplementation } from "../core/thunking/thunk-dispatcher";

const offset = 128;
const badPointer = 0x80004003;
const iidDispatch = "00020400-0000-0000-c000-000000000046";

export function propertyDispatch(process: Process, moduleName: string, iid: string,
    base: Record<string, ThunkImplementation>, props: [number, string, number][], tables = new AutomationTables()) {
    const methods: Record<string, ThunkImplementation> = {};
    for (const name of ["QueryInterface", "AddRef", "Release"]) {
        methods[name] = (ctx, mem, [ptr, ...args]) => base[name](ctx, mem, [ptr - offset, ...args]);
    }
    methods.GetTypeInfoCount = (_, mem, [, dst]) => {
        if (!isValidUserAddress(mem, dst, 4, "rw")) return badPointer;
        Mem.writeUint32(dst, 0);
        return 0;
    };
    methods.GetTypeInfo = () => 0x8002000b;
    methods.GetIDsOfNames = (_, mem, [, , names, count, , out]) => {
        if (count !== 1) return 0x80020006;
        if (!isValidUserAddress(mem, names, 4, "r") || !isValidUserAddress(mem, out, 4, "rw")) return badPointer;
        const p = Mem.readUint32(names) ?? 0;
        let name = "";
        for (let i = 0; i < 64; i++) {
            if (!isValidUserAddress(mem, p + 2 * i, 2, "r")) return badPointer;
            const c = Mem.readUint16(p + 2 * i);
            if (!c) break;
            name += String.fromCharCode(c);
        }
        const prop = props.find(([, key]) => key.toLowerCase() === name.toLowerCase());
        Mem.writeUint32(out, prop ? prop[0] : 0xffffffff);
        return prop ? 0 : 0x80020006;
    };
    methods.Invoke = (ctx, mem, [ptr, id, , , flags, params, result]) => {
        const prop = props.find(([key]) => key === id);
        if (!prop) return 0x80020003;
        if (flags & 12) {
            const put = base["put_" + prop[1]];
            if (!put) return 0x80020003;
            if (!isValidUserAddress(mem, params, 16, "r")) return badPointer;
            if (Mem.readUint32(params + 8) !== 1) return 0x8002000e;
            const arg = Mem.readUint32(params) ?? 0;
            if (!isValidUserAddress(mem, arg, 16, "r")) return badPointer;
            const type = Mem.readUint16(arg) ?? 0;
            const v = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            const value = v.getUint32(arg + 8, true);
            if (prop[2] === 8) return type === 8 ? put(ctx, mem, [ptr - offset, value]) : 0x80020005;
            if (prop[2] === 6 && type === 6) return put(ctx, mem, [ptr - offset, value, v.getUint32(arg + 12, true)]);
            const n = type === 2 || type === 11 ? v.getInt16(arg + 8, true) : type === 3 ? value | 0 :
                type === 4 ? v.getFloat32(arg + 8, true) : type === 5 ? v.getFloat64(arg + 8, true) : NaN;
            if (!Number.isFinite(n)) return 0x80020005;
            if (prop[2] === 6) {
                if (n <= 0 || n > 65535) return 0x8002000a;
                return put(ctx, mem, [ptr - offset, Math.round(n * 10000), 0]);
            }
            return put(ctx, mem, [ptr - offset, prop[2] === 11 ? Number(!!n) : n]);
        }
        if (!(flags & 2)) return 0x80020003;
        if (!isValidUserAddress(mem, params, 16, "r") || !isValidUserAddress(mem, result, 16, "rw")) return badPointer;
        if (Mem.readUint32(params + 8)) return 0x8002000e;
        mem.fill(0, result, result + 16);
        const hr = Number(base["get_" + prop[1]](ctx, mem, [ptr - offset, result + 8]));
        if (hr) return hr;
        if (prop[2] === 11) Mem.writeUint32(result + 8, Mem.readUint32(result + 8) ? 65535 : 0);
        Mem.writeUint16(result, prop[2]);
        return 0;
    };
    const supports = (guid: string) => guid === iid || guid === iidDispatch;
    const getTable = tables.define(process, moduleName, () => ({moduleName, handlers: methods,
        methods: Object.keys(methods).map((name, i) => {
            const argCount = [3, 1, 1, 2, 4, 6, 9][i];
            return {name, argCount, stackCleanupBytes: argCount * 4};
        }),
    }));
    function pointer(p: number, guid: string) {
        if (!supports(guid)) return p;
        const table = getTable();
        if (!table) return 0;
        Mem.writeUint32(p + offset, table);
        return p + offset;
    }
    return {supports, pointer, methods};
}
