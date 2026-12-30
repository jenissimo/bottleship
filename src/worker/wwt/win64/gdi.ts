import { useBitmapMemory } from "../../modules/gdi32/bitmap-memory";
import { BITMAP_EXPORTS } from "../../winapi/gdi32/bitmaps";
import { currentGdi, withGdi } from "../../winapi/gdi32/canvas-gdi";
import { CONTEXT_EXPORTS } from "../../winapi/gdi32/contexts";
import type { GdiGuest } from "../../winapi/gdi32/device-context";
import { DIB_EXPORTS } from "../../winapi/gdi32/dibs";
import { OBJECT_EXPORTS } from "../../winapi/gdi32/objects";
import { SHAPE_EXPORTS } from "../../winapi/gdi32/shapes";
import type { Guest } from "../../winapi/guest";
import { WINDOW_DC_EXPORTS } from "../../winapi/user32/device-contexts";
import { RECTANGLE_EXPORTS } from "../../winapi/user32/rectangles";
import type { Win64Machine } from "./machine";
import { defineShared } from "./shared";

export function installWindowGdi({ imports, memory }: Win64Machine, program: Guest) {
    const guest: GdiGuest = withGdi(Object.create(program) as Guest);
    let all: Uint8Array | undefined;
    useBitmapMemory({
        allBytes() {
            const { buffer } = memory.data();
            return all?.buffer === buffer ? all : all = new Uint8Array(buffer);
        },
        allocate(size) {
            try { return Number(memory.allocate(size)); } catch { return 0; }
        },
        release(address) { memory.free(BigInt(address)); },
    });
    defineShared(imports, "gdi32.dll", guest, { ...CONTEXT_EXPORTS, ...OBJECT_EXPORTS, ...SHAPE_EXPORTS, ...BITMAP_EXPORTS, ...DIB_EXPORTS });
    defineShared(imports, "user32.dll", guest, { ...RECTANGLE_EXPORTS, ...WINDOW_DC_EXPORTS });
    return {
        drop(hwnd: number): void { currentGdi().dropWindow(hwnd); },
        dispose(): void {
            useBitmapMemory();
            all = undefined;
        },
    };
}
