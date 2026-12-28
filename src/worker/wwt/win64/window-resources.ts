import { decodeIconResource } from "../../modules/kernel32/icon-extractor";
import { decodeCursorResource } from "../../modules/user32/resource-cursor";
import { getSystemCursorHandle } from "../../modules/user32/system-cursors";
import type { Win64Call } from "./abi";
import type { Desktop } from "./desktop";
import type { Win64Machine } from "./machine";
import type { Win64Memory } from "./memory";
import { readString } from "./modules";

const IMAGE_ICON = 1, IMAGE_CURSOR = 2, LR_LOADFROMFILE = 16, LR_DEFAULTSIZE = 64, LR_SHARED = 0x8000;
const RT_CURSOR = 1, RT_ICON = 3, RT_GROUP_CURSOR = 12, RT_GROUP_ICON = 14;
const DIRECTORY = 0x80000000;
type Resource = { address: bigint; size: number };

// Offsets inside IMAGE_RESOURCE_DIRECTORY are relative to the resource root. Only
// the terminal IMAGE_RESOURCE_DATA_ENTRY is relative to the module base.
function resource(memory: Win64Memory, module: bigint, type: number, name: string | number): Resource | undefined {
    if (!memory.valid(module, 64) || memory.view(module, 2).getUint16(0, true) !== 0x5a4d) return;
    const pe = module + BigInt(memory.u32(module + 60n));
    if (!memory.valid(pe, 160) || memory.u32(pe) !== 0x4550) return;
    const opt = memory.view(pe + 24n, 136);
    if (opt.getUint16(0, true) !== 0x20b || opt.getUint32(108, true) < 3) return;
    const imageSize = opt.getUint32(56, true), rva = opt.getUint32(128, true), size = opt.getUint32(132, true);
    const root = module + BigInt(rva);
    if (!rva || size < 16 || rva + size > imageSize || !memory.valid(root, size)) return;
    const v = memory.view(root, size);
    let offset = 0;
    for (const level of [type, name, undefined]) {
        if (offset + 16 > size) return;
        const count = v.getUint16(offset + 12, true) + v.getUint16(offset + 14, true);
        if (!count || offset + 16 + count * 8 > size) return;
        let found: number | undefined;
        for (let i = 0; i < count; ++i) {
            const entry = offset + 16 + i * 8, key = v.getUint32(entry, true);
            if (typeof level === "number" && level !== key) continue;
            if (typeof level === "string") {
                const at = key & ~DIRECTORY;
                if (!(key & DIRECTORY) || at + 2 > size || v.getUint16(at, true) !== level.length ||
                    at + 2 + 2 * level.length > size) continue;
                let label = "";
                for (let j = 0; j < level.length; ++j) label += String.fromCharCode(v.getUint16(at + 2 + 2 * j, true));
                if (label.toUpperCase() !== level.toUpperCase()) continue;
            }
            found = v.getUint32(entry + 4, true);
            break;
        }
        if (found === undefined || !!(found & DIRECTORY) !== (level !== undefined)) return;
        offset = found & ~DIRECTORY;
    }
    if (offset + 16 > size) return;
    const data = v.getUint32(offset, true), length = v.getUint32(offset + 4, true), address = module + BigInt(data);
    if (data + length > imageSize || !memory.valid(address, length)) return;
    return { address, size: length };
}

export function installWindowResources(machine: Win64Machine, desktop: Desktop) {
    const { imports, memory } = machine;
    const shared = new Map<string, number>();
    const owned = new Set<number>();
    function load(c: Win64Call, wide: boolean, kind: number, flags: number, width: number, height: number) {
        const fail = (error: number) => { memory.set32(c.teb + 0x68n, error); return 0; };
        const module = c.arg(0), ptr = c.arg(1);
        if (flags & LR_LOADFROMFILE) {
            const path = ptr > 0xffffn ? readString(memory, ptr, wide) : undefined;
            return fail(path && desktop.fileSystem?.fileExists(path) ? 50 : 2);
        }
        if (kind !== IMAGE_ICON && kind !== IMAGE_CURSOR) return fail(50);
        const cursor = kind === IMAGE_CURSOR;
        if (!module) {
            if (cursor && ptr >= 32512n && ptr <= 32672n) return getSystemCursorHandle(Number(ptr));
            return fail(1814);
        }
        const name = ptr <= 0xffffn ? Number(ptr) : readString(memory, ptr, wide);
        if (name === undefined) return fail(1814);
        const key = [module, kind, name, width, height].join(":");
        if ((flags & LR_SHARED) && shared.has(key)) return shared.get(key)!;
        const group = resource(memory, module, cursor ? RT_GROUP_CURSOR : RT_GROUP_ICON, name);
        if (!group || group.size < 6) return fail(1814);
        const dir = memory.view(group.address, group.size);
        const count = dir.getUint16(4, true);
        if (!count || dir.getUint16(2, true) !== kind || group.size < 6 + count * 14) return fail(13);
        let best = 0, score = Infinity;
        for (let i = 0; i < count; ++i) {
            const at = 6 + i * 14;
            const w = cursor ? dir.getUint16(at, true) : dir.getUint8(at) || 256;
            const h = cursor ? dir.getUint16(at + 2, true) / 2 : dir.getUint8(at + 1) || 256;
            const distance = Math.abs(w - (width || w)) + Math.abs(h - (height || h));
            const rank = distance * 65536 - dir.getUint16(at + 6, true);
            if (rank < score) { score = rank; best = dir.getUint16(at + 12, true); }
        }
        const data = resource(memory, module, cursor ? RT_CURSOR : RT_ICON, best);
        if (!data || data.size < (cursor ? 44 : 40)) return fail(1814);
        const header = memory.view(data.address + (cursor ? 4n : 0n), 40);
        if (header.getUint32(0, true) < 40 || header.getUint32(4, true) > 1024 ||
            Math.abs(header.getInt32(8, true)) > 2048 || header.getUint32(32, true) > 256) return fail(13);
        const decoded = cursor ? decodeCursorResource(memory.view(data.address, data.size), 0, data.size)
            : decodeIconResource(memory.bytes(data.address, data.size));
        if (!decoded || !desktop.resourceProvider) return fail(13);
        const w = width || decoded.width, h = height || decoded.height;
        if (w < 1 || h < 1 || w > 4096 || h > 4096) return fail(87);
        let pixels = decoded.pixels;
        if (decoded.width !== w || decoded.height !== h) {
            pixels = new Uint8Array(w * h * 4);
            for (let y = 0; y < h; ++y) {
                const row = Math.floor(y * decoded.height / h) * decoded.width;
                for (let x = 0; x < w; ++x) {
                    const from = (row + Math.floor(x * decoded.width / w)) * 4, to = (y * w + x) * 4;
                    for (let i = 0; i < 4; ++i) pixels[to + i] = decoded.pixels[from + i];
                }
            }
        }
        const handle = desktop.resourceProvider.registerUserObject({
            type: cursor ? "CURSOR" : "ICON", width: w, height: h, pixels, loading: false,
            xHotspot: "xHotspot" in decoded ? Math.floor(Number(decoded.xHotspot) * w / decoded.width) : 0,
            yHotspot: "yHotspot" in decoded ? Math.floor(Number(decoded.yHotspot) * h / decoded.height) : 0,
        });
        if (flags & LR_SHARED) shared.set(key, handle);
        else owned.add(handle);
        return handle;
    }
    for (const suffix of ["A", "W"]) {
        const wide = suffix === "W";
        imports.define("user32.dll", "LoadCursor" + suffix, c => load(c, wide, IMAGE_CURSOR, LR_SHARED, 32, 32));
        imports.define("user32.dll", "LoadImage" + suffix, c => {
            const flags = c.u32(5), fallback = flags & LR_DEFAULTSIZE ? 32 : 0;
            return load(c, wide, c.u32(2), flags, c.i32(3) || fallback, c.i32(4) || fallback);
        });
    }
    for (const kind of ["Icon", "Cursor"]) imports.define("user32.dll", "Destroy" + kind, c => {
        const handle = c.u32(0);
        if (!owned.delete(handle)) return 0;
        desktop.resourceProvider?.unregisterUserObject(handle);
        return 1;
    });
    return { dispose() {
        for (const handle of shared.values()) desktop.resourceProvider?.unregisterUserObject(handle);
        for (const handle of owned) desktop.resourceProvider?.unregisterUserObject(handle);
        shared.clear(); owned.clear();
    } };
}
