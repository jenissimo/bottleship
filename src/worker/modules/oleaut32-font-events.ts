import type { Process } from "../core/process";
import { Mem } from "../core/memory/mem-accessor";
import { isValidUserAddress } from "../core/memory/address-guard";
import { readGuidFromMem, writeGuidToMem } from "../core/com/typelib/typelib-types";
import { runGuestRoutine, type GuestRoutine } from "../core/thunking/guest-routine";
import type { ThunkImplementation, X86Context } from "../core/thunking/thunk-dispatcher";
import type { AutomationTables } from "./oleaut32-tables";

const containerId = "b196b284-bab4-101a-b69c-00aa00341d07";
const pointId = "b196b286-bab4-101a-b69c-00aa00341d07";
const sinkId = "9bfbbc02-eff1-101a-84ed-00aa00341d07";
const unknownId = "00000000-0000-0000-c000-000000000046";
const container = 136, point = 140, serial = 144, first = 148, end = 252;
const badPointer = 0x80004003, noConnection = 0x80040200;
const read = (p: number) => Mem.readUint32(p) ?? 0;
const method = (p: number, index: number) => read(read(p) + index * 4);
const writable = (m: Uint8Array, p: number, n = 4) => isValidUserAddress(m, p >>> 0, n, "rw");

export function fontEvents(process: Process, tables: AutomationTables, base: Record<string, ThunkImplementation>) {
    const make = (name: string, methods: Record<string, ThunkImplementation>, counts: number[]) =>
        tables.define(process, name, () => ({ moduleName: name, handlers: methods,
            methods: Object.keys(methods).map((name, i) => ({ name, argCount: counts[i], stackCleanupBytes: 4 * counts[i] })),
        }));
    const forward = (offset: number, name: string): ThunkImplementation =>
        (ctx, mem, [ptr, ...args]) => base[name](ctx, mem, [ptr - offset, ...args]);
    const give = (ctx: X86Context, mem: Uint8Array, obj: number, offset: number, dst: number) => {
        if (!writable(mem, dst)) return badPointer;
        Mem.writeUint32(dst, 0);
        const table = offset === container ? getContainer() : getPoint();
        if (!table) return 0x8007000e;
        Mem.writeUint32(obj + offset, table);
        base.AddRef(ctx, mem, [obj]);
        Mem.writeUint32(dst, obj + offset);
        return 0;
    };
    const getContainer: () => number = make("oleaut32_font_container", {
        QueryInterface: forward(container, "QueryInterface"),
        AddRef: forward(container, "AddRef"),
        Release: forward(container, "Release"),
        EnumConnectionPoints: () => 0x80004001,
        FindConnectionPoint(ctx, mem, [ptr, iid, dst]) {
            if (!writable(mem, dst) || !isValidUserAddress(mem, iid, 16, "r")) return badPointer;
            Mem.writeUint32(dst, 0);
            if (readGuidFromMem(mem, iid) !== sinkId) return noConnection;
            return give(ctx, mem, ptr - container, point, dst);
        },
    }, [3, 1, 1, 2, 3]);
    const getPoint: () => number = make("oleaut32_font_point", {
        QueryInterface(ctx, mem, [ptr, iid, dst]) {
            if (!writable(mem, dst) || !isValidUserAddress(mem, iid, 16, "r")) return badPointer;
            Mem.writeUint32(dst, 0);
            const id = readGuidFromMem(mem, iid);
            if (id !== unknownId && id !== pointId) return 0x80004002;
            return give(ctx, mem, ptr - point, point, dst);
        },
        AddRef: forward(point, "AddRef"),
        Release: forward(point, "Release"),
        GetConnectionInterface(_, mem, [, dst]) {
            if (!writable(mem, dst, 16)) return badPointer;
            writeGuidToMem(mem, dst, sinkId);
            return 0;
        },
        GetConnectionPointContainer: (ctx, mem, [ptr, dst]) => give(ctx, mem, ptr - point, container, dst),
        Advise(ctx, mem, [ptr, unknown, dst]) {
            if (!writable(mem, dst)) return badPointer;
            Mem.writeUint32(dst, 0);
            const obj = ptr - point, iid = ctx.esp - 20;
            if (!writable(mem, iid, 20) || !isValidUserAddress(mem, unknown, 4, "r")) return badPointer;
            const tag = "IFont.Advise";
            writeGuidToMem(mem, iid, sinkId);
            Mem.writeUint32(iid + 16, 0);
            return runGuestRoutine(ctx, mem, (function* (): GuestRoutine {
                const hr = yield { fn: method(unknown, 0), args: [unknown, iid, iid + 16], scratch: 20, tag };
                const sink = read(iid + 16);
                if (hr || !sink) return 0x80040202;
                for (let a = obj + first; a < obj + end; a += 8) {
                    if (read(a)) continue;
                    const cookie = (read(obj + serial) + 1) >>> 0 || 1;
                    Mem.writeUint32(obj + serial, cookie);
                    Mem.writeUint32(a, sink);
                    Mem.writeUint32(a + 4, cookie);
                    Mem.writeUint32(dst, cookie);
                    return 0;
                }
                yield { fn: method(sink, 2), args: [sink], tag };
                return 0x80040201;
            })(), 12, tag);
        },
        Unadvise(ctx, mem, [ptr, cookie]) {
            const obj = ptr - point, tag = "IFont.Unadvise";
            for (let a = obj + first; a < obj + end; a += 8) {
                const sink = read(a);
                if (!sink || read(a + 4) !== cookie) continue;
                Mem.writeUint32(a, 0);
                return runGuestRoutine(ctx, mem, (function* (): GuestRoutine {
                    yield { fn: method(sink, 2), args: [sink], tag };
                    return 0;
                })(), 8, tag);
            }
            return noConnection;
        },
        EnumConnections: () => 0x80004001,
    }, [3, 1, 1, 2, 2, 3, 2, 2]);

    function fire(ctx: X86Context, mem: Uint8Array, obj: number, id: number, cleanup: number, finish: () => number) {
        let start = obj + first;
        while (start < obj + end && !read(start)) start += 8;
        if (start >= obj + end) return finish();
        const release = id < 0, tag = release ? "IFont.Release" : "IFont.OnChanged";
        const last = read(obj + serial);
        return runGuestRoutine(ctx, mem, (function* (): GuestRoutine {
            for (let a = obj + first; a < obj + end; a += 8) {
                const sink = read(a);
                if (!sink || read(a + 4) > last) continue;
                if (release) Mem.writeUint32(a, 0);
                yield { fn: method(sink, release ? 2 : 3), args: release ? [sink] : [sink, id], tag };
            }
            return finish();
        })(), cleanup, tag);
    }
    return {
        fire, containerId,
        query: (ctx: X86Context, mem: Uint8Array, obj: number, dst: number) => give(ctx, mem, obj, container, dst),
    };
}
