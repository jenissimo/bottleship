import { SystemResourceProvider } from "../../core/resources/system-resource-provider";
import { DEFAULT_BITMAP_HANDLE } from "../../modules/gdi32/gdi-objects";
import { mapLogicalRectToDevice } from "../../modules/gdi32/painting-dc-state";
import { fail, type SharedExports } from "../guest";
import { struct } from "../struct";
import { currentGdi } from "./canvas-gdi";
import { deviceX, deviceY, type GdiGuest } from "./device-context";
import { patBlt, withoutSource } from "./shapes";

const ERROR_INVALID_HANDLE = 6, ERROR_NOT_ENOUGH_MEMORY = 8, ERROR_INVALID_PARAMETER = 87, CLR_INVALID = 0xffffffff;
const DEPTHS = [1, 4, 8, 16, 24, 32];
/** Our copy takes four bytes for each. */
const MOST_PIXELS = 1 << 26;

const BITMAP = struct({ bmType: "u32", bmWidth: "i32", bmHeight: "i32", bmWidthBytes: "i32", bmPlanes: "u16", bmBitsPixel: "u16", bmBits: "ptr" });

const expand = (value: number, bits: number): number => Math.round((value & (1 << bits) - 1) * 255 / ((1 << bits) - 1));

/** The colors that a program gives a bitmap of the device. Its rows are whole words. Undefined without any, or where the device would have to know them. */
function readColors({ memory }: GdiGuest, bits: number, width: number, height: number, bpp: number): Uint32Array | undefined {
    const stride = Math.ceil(width * bpp / 16) * 2, colors = new Uint32Array(width * height);
    if (!bits || bpp === 4 || bpp === 8 || !memory.readable(bits, stride * height)) return undefined;
    const bytes = memory.bytes(bits, stride * height), step = bpp >> 3;
    for (let y = 0, i = 0; y < height; ++y) {
        for (let x = 0; x < width; ++x, ++i) {
            const at = y * stride + x * step;
            let color: number;
            if (bpp === 1) color = bytes[y * stride + (x >> 3)]! >> (7 - (x & 7)) & 1 ? 0xffffff : 0;
            else if (bpp === 16) {
                const value = bytes[at]! | bytes[at + 1]! << 8;
                color = expand(value >> 11, 5) | expand(value >> 5, 6) << 8 | expand(value, 5) << 16;
            } else color = bytes[at + 2]! | bytes[at + 1]! << 8 | bytes[at]! << 16;
            colors[i] = color | 0xff000000;
        }
    }
    return colors;
}

function createBitmap(guest: GdiGuest, width: number, height: number, depth: number, bits = 0): number {
    if (!width || !height) return DEFAULT_BITMAP_HANDLE;
    const bmBpp = DEPTHS.find(bpp => bpp >= depth);
    if (width < 0 || height < 0 || !bmBpp) return fail(guest, ERROR_INVALID_PARAMETER);
    if (width * height > MOST_PIXELS) return fail(guest, ERROR_NOT_ENOUGH_MEMORY);
    const given = readColors(guest, bits, width, height, bmBpp), colors = given ?? new Uint32Array(width * height).fill(0xff000000);
    return SystemResourceProvider.getInstance().registerUserObject({
        type: "BITMAP", name: 0, width, height, loading: false, pixels: new Uint8Array(colors.buffer), bmBpp,
        // What is drawn later is in its canvas.
        compatibleBitmap: true, compatibleEmpty: !given,
    });
}

/** Without a scale a rectangle of the program has the size of the pixels, and no pixel is made or left out. */
function copy(guest: GdiGuest, hdc: number, to: number[], source: number, from: number[], rop: number): number {
    const gdi = currentGdi(), [x, y, width, height] = to as [number, number, number, number], [sourceX, sourceY, sourceWidth, sourceHeight] = from as [number, number, number, number];
    if (!width || !height || !sourceWidth || !sourceHeight) return 1;
    const done = width === sourceWidth && height === sourceHeight
        ? gdi.bitBlt(hdc, Math.min(x, x + width), Math.min(y, y + height), Math.abs(width), Math.abs(height), source,
            Math.min(sourceX, sourceX + width), Math.min(sourceY, sourceY + height), rop)
        : gdi.stretchBlt(hdc, x, y, width, height, source, sourceX, sourceY, sourceWidth, sourceHeight, rop);
    return done ? 1 : 0;
}

export function getPixel(guest: GdiGuest, hdc: number, x: number, y: number): number {
    const dc = guest.device(hdc);
    return dc ? currentGdi().getPixel(hdc, deviceX(dc, x), deviceY(dc, y)) : CLR_INVALID;
}

function setPixel(guest: GdiGuest, hdc: number, x: number, y: number, color: number): number {
    const dc = guest.device(hdc);
    return dc ? currentGdi().setPixel(hdc, deviceX(dc, x), deviceY(dc, y), color) : fail(guest, ERROR_INVALID_HANDLE, CLR_INVALID);
}

export const BITMAP_EXPORTS: SharedExports<GdiGuest> = {
    CreateCompatibleBitmap: ["hii:h", (guest, hdc, width, height) => {
        const state = currentGdi().hdcStates.get(hdc!);
        if (!state || width! < 0 || height! < 0) return 0;
        // A new memory DC has the default bitmap, which is black and white.
        const { hBitmap } = state, mono = hBitmap === DEFAULT_BITMAP_HANDLE ? !state.hwnd && !state.windowBlit
            : SystemResourceProvider.getInstance().getUserObject(hBitmap)?.bmBpp === 1;
        return createBitmap(guest, width!, height!, mono ? 1 : 32);
    }],
    CreateBitmap: ["iiuup:h", (guest, width, height, planes, bpp, bits) => createBitmap(guest, width!, height!, planes! * bpp!, bits)],
    CreateBitmapIndirect: ["p:h", (guest, address) => {
        const { memory } = guest, bitmap = BITMAP[memory.pointerSize];
        if (!memory.readable(address!, bitmap.size) || memory.u32(address! + bitmap.bmType)) return fail(guest, ERROR_INVALID_PARAMETER);
        const depth = memory.u16(address! + bitmap.bmPlanes) * memory.u16(address! + bitmap.bmBitsPixel);
        return createBitmap(guest, memory.i32(address! + bitmap.bmWidth), memory.i32(address! + bitmap.bmHeight), depth, memory.pointer(address! + bitmap.bmBits));
    }],
    GetPixel: ["hii:u", getPixel],
    SetPixel: ["hiiu:u", setPixel],
    SetPixelV: ["hiiu:u", (guest, hdc, x, y, color) => (setPixel(guest, hdc!, x!, y!, color!) === CLR_INVALID ? 0 : 1)],
    // The upper byte has flags like CAPTUREBLT.
    BitBlt: ["hiiiihiiu:u", (guest, hdc, x, y, width, height, source, sourceX, sourceY, rop) => {
        const { hdcStates } = currentGdi(), operation = rop! & 0xffffff;
        if (!hdcStates.has(hdc!)) return fail(guest, ERROR_INVALID_HANDLE);
        if (withoutSource(operation)) return patBlt(guest, hdc!, x!, y!, width!, height!, operation);
        if (!hdcStates.has(source!)) return 0;
        return copy(guest, hdc!, mapLogicalRectToDevice(hdc!, x!, y!, width!, height!), source!, mapLogicalRectToDevice(source!, sourceX!, sourceY!, width!, height!), operation);
    }],
    StretchBlt: ["hiiiihiiiiiu:u", (guest, hdc, x, y, width, height, source, sourceX, sourceY, sourceWidth, sourceHeight, rop) => {
        const { hdcStates } = currentGdi(), operation = rop! & 0xffffff;
        if (!hdcStates.has(hdc!)) return fail(guest, ERROR_INVALID_HANDLE);
        if (withoutSource(operation)) return patBlt(guest, hdc!, x!, y!, width!, height!, operation);
        return copy(guest, hdc!, mapLogicalRectToDevice(hdc!, x!, y!, width!, height!), source!,
            mapLogicalRectToDevice(source!, sourceX!, sourceY!, sourceWidth!, sourceHeight!), operation);
    }],
};
