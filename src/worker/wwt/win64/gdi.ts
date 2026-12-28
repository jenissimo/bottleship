import { getCurrentScreenMode } from "../../modules/user32/system";
import type { Win64Call, Win64Handler } from "./abi";
import type { Desktop } from "./desktop";
import type { Win64Machine } from "./machine";
import { WRITE } from "./memory";

const CS_OWNDC = 0x20, STOCK_BITMAP = 0x01800001, SRCCOPY = 0xcc0020;
interface Bitmap {
    width: number; height: number; stride: number; bytes: number;
    topDown: boolean; bits: bigint; selected: number;
}
interface DC { hwnd: number | null; bitmap: number; own: boolean }

export function installWindowGdi(machine: Win64Machine, desktop: Desktop) {
    const { memory, imports } = machine;
    const gdi = (name: string, fn: Win64Handler) => imports.define("gdi32.dll", name, fn);
    const fail = (c: Win64Call, error = 87) => { memory.set32(c.teb + 0x68n, error); return 0; };
    const dcs = new Map<number, DC>(), bitmaps = new Map<number, Bitmap>();
    const owned = new Map<number, number>();
    let next = 0x01000000;
    let screen: OffscreenCanvas | undefined, image: ImageData | undefined;

    imports.define("user32.dll", "GetDC", c => {
        const hwnd = c.u32(0);
        const win = desktop.windowManager.getWindow(hwnd);
        if (hwnd && !win) return fail(c, 1400);
        const own = !!(win && (win.wndClass.style & CS_OWNDC));
        if (own && owned.has(hwnd)) return owned.get(hwnd)!;
        const id = ++next;
        dcs.set(id, { hwnd, bitmap: 0, own });
        if (own) owned.set(hwnd, id);
        return id;
    });
    imports.define("user32.dll", "ReleaseDC", c => {
        const dc = dcs.get(c.u32(1));
        if (!dc || dc.hwnd !== c.u32(0)) return 0;
        if (!dc.own) dcs.delete(c.u32(1));
        return 1;
    });
    gdi("GetDeviceCaps", c => {
        if (!dcs.has(c.u32(0))) return fail(c, 6);
        const mode = getCurrentScreenMode();
        switch (c.i32(1)) {
            case 2: return 1; // DT_RASDISPLAY
            case 4: return Math.round(mode.width * 25.4 / 96);
            case 6: return Math.round(mode.height * 25.4 / 96);
            case 8: case 118: return mode.width;
            case 10: case 117: return mode.height;
            case 12: return mode.bpp;
            case 14: return 1;
            case 24: return mode.bpp > 8 ? -1 : 1 << mode.bpp;
            case 38: return 1 | 0x200; // RC_BITBLT | RC_DIBTODEV
            case 88: case 90: return 96;
            case 116: return mode.refreshRate;
            default: return 0;
        }
    });
    gdi("CreateCompatibleDC", c => {
        if (c.arg(0) && !dcs.has(c.u32(0))) return fail(c, 6);
        dcs.set(++next, { hwnd: null, own: false, bitmap: STOCK_BITMAP });
        return next;
    });
    gdi("DeleteDC", c => {
        const id = c.u32(0), dc = dcs.get(id);
        if (!dc || dc.hwnd !== null) return fail(c, 6);
        const bitmap = bitmaps.get(dc.bitmap);
        if (bitmap) bitmap.selected = 0;
        dcs.delete(id);
        return 1;
    });
    function header(ptr: bigint): Bitmap | undefined {
        if (!memory.valid(ptr, 40)) return;
        const v = memory.view(ptr, 40);
        const width = v.getInt32(4, true), height = v.getInt32(8, true), bpp = v.getUint16(14, true);
        if (v.getUint32(0, true) < 40 || width <= 0 || !height || v.getUint16(12, true) !== 1 ||
            (bpp !== 24 && bpp !== 32) || v.getUint32(16, true) !== 0) return;
        const stride = Math.ceil(width * bpp / 32) * 4;
        if (stride * Math.abs(height) > memory.limit) return;
        return { width, height: Math.abs(height), stride, bytes: bpp / 8, topDown: height < 0, bits: 0n, selected: 0 };
    }
    gdi("CreateDIBSection", c => {
        const out = c.arg(3);
        if (!memory.valid(out, 8, WRITE)) return fail(c, 998);
        memory.set64(out, 0n);
        if (c.arg(0) && !dcs.has(c.u32(0))) return fail(c, 6);
        if (c.arg(4) || c.u32(2) !== 0) return fail(c, 50);
        const bitmap = header(c.arg(1));
        if (!bitmap) return fail(c);
        try { bitmap.bits = memory.allocate(bitmap.stride * bitmap.height); }
        catch { return fail(c, 8); }
        memory.set64(out, bitmap.bits);
        bitmaps.set(++next, bitmap);
        return next;
    });
    gdi("SelectObject", c => {
        const id = c.u32(0), dc = dcs.get(id), handle = c.u32(1), bitmap = bitmaps.get(handle);
        if (!dc || dc.hwnd !== null || (!bitmap && handle !== STOCK_BITMAP)) return fail(c, 6);
        if (bitmap?.selected && bitmap.selected !== id) return fail(c, 170);
        const previous = dc.bitmap, old = bitmaps.get(previous);
        if (old) old.selected = 0;
        if (bitmap) bitmap.selected = id;
        dc.bitmap = handle;
        return previous;
    });
    gdi("DeleteObject", c => {
        const id = c.u32(0), bitmap = bitmaps.get(id);
        if (!bitmap) return fail(c, 6);
        if (bitmap.selected) return fail(c, 170);
        if (!memory.free(bitmap.bits)) return fail(c, 6);
        bitmaps.delete(id);
        return 1;
    });

    function copy(dc: DC, x: number, y: number, width: number, height: number,
        src: Bitmap, sx: number, sy: number): boolean {
        const dst = bitmaps.get(dc.bitmap);
        if (dc.hwnd === null && !dst) return false;
        const win = dc.hwnd ? desktop.windowManager.getWindow(dc.hwnd) : undefined;
        if (dc.hwnd && !win) return false;
        const display = dst ? undefined : getCurrentScreenMode();
        const limitX = dst?.width ?? win?.rect.w ?? display!.width;
        const limitY = dst?.height ?? win?.rect.h ?? display!.height;
        const left = Math.max(-x, -sx, 0), top = Math.max(-y, -sy, 0);
        width = Math.min(width, limitX - x, src.width - sx) - left;
        height = Math.min(height, limitY - y, src.height - sy) - top;
        if (width <= 0 || height <= 0) return true;
        x += left; y += top; sx += left; sy += top;
        const input = memory.bytes(src.bits, src.stride * src.height);
        if (!dst) {
            if (typeof OffscreenCanvas === "undefined") return false;
            if (!screen || screen.width !== display!.width || screen.height !== display!.height) {
                screen = new OffscreenCanvas(display!.width, display!.height);
            }
            if (!image || image.width !== width || image.height !== height) image = new ImageData(width, height);
        }
        const output = dst ? memory.bytes(dst.bits, dst.stride * dst.height, WRITE) : image!.data;
        // For self-copies process the rows in memmove order, including bottom-up DIBs.
        const reverse = src === dst && y > sy;
        for (let i = 0; i < height; ++i) {
            const row = reverse ? height - 1 - i : i;
            let s = (src.topDown ? sy + row : src.height - 1 - sy - row) * src.stride + sx * src.bytes;
            let d = dst ? (dst.topDown ? y + row : dst.height - 1 - y - row) * dst.stride + x * dst.bytes
                : row * width * 4;
            if (dst && dst.bytes === src.bytes) {
                output.set(input.subarray(s, s + width * src.bytes), d);
                continue;
            }
            for (let j = 0; j < width; ++j, s += src.bytes) {
                output[d++] = input[s + (dst ? 0 : 2)];
                output[d++] = input[s + 1];
                output[d++] = input[s + (dst ? 2 : 0)];
                if (!dst || dst.bytes === 4) output[d++] = 255;
            }
        }
        if (dst) return true;
        const context = screen!.getContext("2d"), render = desktop.services?.render, backend = render?.getBackend();
        if (!context || !backend || !render) return false;
        context.putImageData(image!, x + (win?.rect.x ?? 0), y + (win?.rect.y ?? 0));
        if (!win || win.visible) {
            backend.composite(screen!, !render.getActive());
            render.notifyPresent("gdi");
        }
        return true;
    }
    gdi("BitBlt", c => {
        const dest = dcs.get(c.u32(0)), source = dcs.get(c.u32(5));
        if (!dest || !source) return fail(c, 6);
        const bitmap = bitmaps.get(source.bitmap);
        if (!bitmap || (c.u32(8) & 0x3fffffff) !== SRCCOPY) return fail(c, 50);
        if (c.i32(3) <= 0 || c.i32(4) <= 0) return fail(c);
        return copy(dest, c.i32(1), c.i32(2), c.i32(3), c.i32(4), bitmap, c.i32(6), c.i32(7)) ? 1 : fail(c, 50);
    });
    gdi("SetDIBitsToDevice", c => {
        const dest = dcs.get(c.u32(0)), bitmap = header(c.arg(10));
        if (!dest) return fail(c, 6);
        if (!bitmap || c.u32(11)) return fail(c);
        const start = c.u32(7), scans = Math.min(c.u32(8), bitmap.height - start);
        if (scans <= 0) return 0;
        bitmap.bits = c.arg(9);
        if (!memory.valid(bitmap.bits, bitmap.stride * scans)) return fail(c, 998);
        const sy = bitmap.topDown ? c.i32(6) : bitmap.height - c.i32(6) - c.u32(4);
        const top = bitmap.topDown ? start : bitmap.height - start - scans;
        bitmap.height = scans;
        return copy(dest, c.i32(1), c.i32(2), c.u32(3), c.u32(4), bitmap, c.i32(5), sy - top) ? scans : fail(c, 50);
    });
    function drop(hwnd: number) {
        for (const [handle, dc] of dcs) if (dc.hwnd === hwnd) dcs.delete(handle);
        owned.delete(hwnd);
    }
    function dispose() {
        for (const bitmap of bitmaps.values()) memory.free(bitmap.bits);
        owned.clear(); dcs.clear(); bitmaps.clear();
        screen = undefined; image = undefined;
    }
    return { drop, dispose };
}
