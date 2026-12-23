import type { Process } from "../core/process";
import { createNativeInprocInRoutine } from "../core/com/inproc-com";
import { Mem } from "../core/memory/mem-accessor";
import { isValidUserAddress } from "../core/memory/address-guard";
import { readGuidFromMem, writeGuidToMem } from "../core/com/typelib/typelib-types";
import type { ThunkResult, X86Context } from "../core/thunking/thunk-dispatcher";
import { resolveHleExportAddress } from "../core/thunking/export-resolver";
import { runGuestRoutine, type GuestRoutine } from "../core/thunking/guest-routine";

const IID_IUNKNOWN = "00000000-0000-0000-c000-000000000046";
const MULTI_QI_BYTES = 12;
const STACK_CLEANUP = 24;
const CLSCTX_INPROC_SERVER = 1;
const S_OK = 0;
const CO_S_NOTALLINTERFACES = 0x00080012;
const E_FAIL = 0x80004005;
const E_POINTER = 0x80004003;
const E_NOINTERFACE = 0x80004002;
const E_INVALIDARG = 0x80070057;
const E_OUTOFMEMORY = 0x8007000e;
const REGDB_E_CLASSNOTREG = 0x80040154;
const CLASS_E_NOAGGREGATION = 0x80040110;

export function coCreateInstanceEx(
    process: Process, ctx: X86Context, mem: Uint8Array, args: number[],
): number | ThunkResult {
    const [clsid, outer, context, serverInfo, count, results] = args.map(value => value >>> 0);
    if (!count) return E_INVALIDARG;
    if (!isValidUserAddress(mem, results, count * MULTI_QI_BYTES, "rw")) return E_POINTER;

    // Snapshot IIDs before any native callback and clear every output pointer up front.
    const queries: Array<{ iid: number; out: number }> = [];
    for (let index = 0; index < count; index++) {
        const row = results + index * MULTI_QI_BYTES;
        const iid = Mem.readUint32(row) ?? 0;
        const valid = isValidUserAddress(mem, iid, 16, "r");
        Mem.writeUint32(row + 4, 0);
        Mem.writeUint32(row + 8, valid ? E_NOINTERFACE : E_POINTER);
        if (valid) queries.push({ iid, out: row + 4 });
    }
    if (!isValidUserAddress(mem, clsid, 16, "r")) return E_POINTER;
    if (!queries.length) return E_NOINTERFACE;
    if (outer) return CLASS_E_NOAGGREGATION;
    if (serverInfo && !isValidUserAddress(mem, serverInfo, 16, "r")) return E_POINTER;
    if (!(context & CLSCTX_INPROC_SERVER) || (serverInfo && Mem.readUint32(serverInfo + 4))) {
        return REGDB_E_CLASSNOTREG;
    }

    const create = process.moduleRegistry.getExportAddress("ole32.dll", "CoCreateInstance")
        ?? resolveHleExportAddress(process.dispatcher, "ole32", "CoCreateInstance");
    const normalizedClsid = readGuidFromMem(mem, clsid);

    return runGuestRoutine(ctx, mem, (function* (): GuestRoutine {
        let scratch: number;
        try {
            scratch = process.memory.alloc(20, "THUNK_DATA");
        } catch {
            return E_OUTOFMEMORY;
        }
        if (!scratch) return E_OUTOFMEMORY;
        const objectOut = scratch + 16;
        try {
            Mem.writeUint32(objectOut, 0);
            writeGuidToMem(process.getCurrentMemory(), scratch, IID_IUNKNOWN);
            const native = yield* createNativeInprocInRoutine(process, normalizedClsid, scratch, objectOut);
            const hr = native ?? (create
                ? yield { fn: create, args: [clsid, 0, context, scratch, objectOut], tag: "CoCreateInstanceEx.Create" }
                : REGDB_E_CLASSNOTREG);
            if ((hr | 0) < 0) {
                for (const { out } of queries) Mem.writeUint32(out + 4, hr);
                return hr;
            }

            const object = Mem.readUint32(objectOut) ?? 0;
            const table = object ? Mem.readUint32(object) ?? 0 : 0;
            const query = table ? Mem.readUint32(table) ?? 0 : 0;
            const release = table ? Mem.readUint32(table + 8) ?? 0 : 0;
            if (!release) return E_FAIL;
            if (!query) {
                yield { fn: release, args: [object], tag: "CoCreateInstanceEx.Release" };
                return E_FAIL;
            }

            let successes = 0;
            for (const { iid, out } of queries) {
                const queryHr = yield { fn: query, args: [object, iid, out], tag: "CoCreateInstanceEx.QueryInterface" };
                Mem.writeUint32(out + 4, queryHr);
                if ((queryHr | 0) >= 0) successes++;
            }
            yield { fn: release, args: [object], tag: "CoCreateInstanceEx.Release" };
            return successes === count ? S_OK : successes > 0 ? CO_S_NOTALLINTERFACES : E_NOINTERFACE;
        } finally {
            process.memory.free(scratch);
        }
    })(), STACK_CLEANUP, "CoCreateInstanceEx");
}
