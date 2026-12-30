import { SystemResourceProvider } from "../../core/resources/system-resource-provider";
import { bitmapMemory } from "../../modules/gdi32/bitmap-memory";
import { dibRectRgba, type DibPixels } from "../../modules/gdi32/bitmap-resolve";
import { decodeDibRle } from "../../modules/gdi32/dib-rle";
import { fail, type SharedExports } from "../guest";
import { deviceX, deviceY, paint, type DrawingContext, type GdiGuest } from "./device-context";
import { patBlt, withoutSource } from "./shapes";

const ERROR_INVALID_HANDLE = 6, ERROR_NOT_ENOUGH_MEMORY = 8, ERROR_INVALID_PARAMETER = 87;
const HEADER = 40, DIB_PAL_COLORS = 1;
const BI_RLE8 = 1, BI_RLE4 = 2, BI_BITFIELDS = 3;
const HALFTONE = 4, SRCCOPY = 0xcc0020;
/** A header can claim any size. */
const MOST_PIXELS = 1 << 26;
/** Larger pictures than that are rarely drawn again and again. */
const MOST_KEPT = 1 << 22;

interface Box { x: number; y: number; width: number; height: number }

interface Dib extends DibPixels {
    readonly width: number;
    readonly height: number;
    readonly dibBpp: number;
    readonly dibStride: number;
    readonly dibTopDown: boolean;
    /** Set when the rows are run lengths of so many bytes. The size can be missing. */
    readonly runs?: { size: number | undefined };
}

/** What a BITMAPINFO tells. The colors are taken for RGBQUADs, also where they are indexes of a palette. */
function readDib({ memory }: GdiGuest, header: number): Dib | undefined {
    if (!memory.readable(header, HEADER)) return undefined;
    const size = memory.u32(header), width = memory.i32(header + 4), rows = memory.i32(header + 8), height = Math.abs(rows);
    const bpp = memory.u16(header + 14), compression = memory.u32(header + 16);
    if (size < HEADER || width <= 0 || !height || width * height > MOST_PIXELS || memory.u16(header + 12) !== 1) return undefined;
    if (![1, 4, 8, 16, 24, 32].includes(bpp)) return undefined;
    const runs = compression === BI_RLE8 && bpp === 8 || compression === BI_RLE4 && bpp === 4, masks = compression === BI_BITFIELDS;
    if (compression && !runs && !(masks && (bpp === 16 || bpp === 32)) || runs && rows < 0) return undefined;
    let dibPalette: Uint32Array | undefined, dibMasks: number[] | undefined;
    if (bpp <= 8) {
        const count = Math.min(memory.u32(header + 32) || 256, 1 << bpp);
        if (!memory.readable(header + size, 4 * count)) return undefined;
        // An index past the table is black.
        dibPalette = new Uint32Array(1 << bpp).fill(0xff000000);
        for (let i = 0; i < count; ++i) dibPalette[i]! |= memory.u32(header + size + 4 * i) & 0xffffff;
    } else if (masks) {
        // They follow the shortest header and are inside of a longer one.
        if (!memory.readable(header, HEADER + 12)) return undefined;
        dibMasks = [HEADER, HEADER + 4, HEADER + 8].map(at => memory.u32(header + at));
    }
    return {
        width, height, dibBpp: bpp, dibStride: Math.ceil(width * bpp / 32) * 4, dibTopDown: rows < 0, dibPalette, dibMasks,
        ...(runs ? { runs: { size: memory.u32(header + 20) || undefined } } : {}),
    };
}

/**
 * The part of a picture that appears along one axis: which of its columns, or rows, are on the pixels from `at` on.
 * A negative extent turns the picture around, and it then ends at the pixel that is given.
 */
function shown(from: number, size: number, limit: number, to: number, extent: number, end: number): { at: number; source: number[] } {
    const length = Math.abs(extent), start = extent < 0 ? to + extent + 1 : to, source: number[] = [];
    let at = 0;
    for (let i = Math.max(-start, 0); i < length && start + i < end; ++i) {
        const index = Math.floor((i + 0.5) * size / length), place = from + (extent < 0 ? size - 1 - index : index);
        if (place < 0 || place >= limit) continue;
        if (!source.length) at = start + i;
        source.push(place);
    }
    return { at, source };
}

// @transient(host pixels, filled before every use)
const scratch: { source: ImageData | undefined; result: ImageData | undefined } = { source: undefined, result: undefined };
/** A program that draws a frame of one size again and again gets the same pixels for it. */
function pixels(use: keyof typeof scratch, width: number, height: number): ImageData {
    const kept = scratch[use];
    if (kept?.width === width && kept.height === height) return kept;
    const image = new ImageData(width, height);
    scratch[use] = width * height > MOST_KEPT ? undefined : image;
    return image;
}

function smoothed(picture: ImageData, width: number, height: number): ImageData {
    const from = new OffscreenCanvas(picture.width, picture.height), to = new OffscreenCanvas(width, height).getContext("2d")!;
    from.getContext("2d")!.putImageData(picture, 0, 0);
    to.imageSmoothingEnabled = true;
    to.drawImage(from, 0, 0, width, height);
    return to.getImageData(0, 0, width, height);
}

/** Draws a part of a DIB, counted from its upper left corner. Pixels stay as they are where the DIB has none for them. False when its bits cannot be read. */
function drawDib({ memory }: GdiGuest, dc: DrawingContext, dib: Dib, bits: number, from: Box, to: Box, operation: number): boolean {
    const columns = shown(from.x, from.width, dib.width, to.x, to.width, dc.width), rows = shown(from.y, from.height, dib.height, to.y, to.height, dc.height);
    const width = columns.source.length, height = rows.source.length;
    if (!width || !height) return true;
    const left = Math.min(columns.source[0]!, columns.source[width - 1]!), top = Math.min(rows.source[0]!, rows.source[height - 1]!);
    const across = Math.abs(columns.source[width - 1]! - columns.source[0]!) + 1, down = Math.abs(rows.source[height - 1]! - rows.source[0]!) + 1;
    let all = bitmapMemory().allBytes()!, picture: DibPixels = { ...dib, opaque: true, bitsPtr: bits };
    if (dib.runs) {
        if (!memory.readable(bits, 1)) return false;
        all = decodeDibRle(all, bits, dib.width, dib.height, dib.dibBpp === 4, dib.runs.size);
        picture = { ...dib, bitsPtr: 0, dibBpp: 8, dibStride: dib.width };
    } else {
        const first = dib.dibTopDown ? top : dib.height - top - down;
        if (!memory.readable(bits + first * dib.dibStride, down * dib.dibStride)) return false;
    }
    const same = from.width === to.width && from.height === to.height;
    let image = pixels(same ? "result" : "source", across, down);
    if (!dibRectRgba(picture, all, left, top, across, down, false, image)) return false;
    // What mixes the picture with the brush too is drawn as a copy.
    const mix = operation >> 16, copies = operation === SRCCOPY || (mix >> 4) !== (mix & 15), { at: x } = columns, { at: y } = rows;
    if (!same) {
        if (dc.attributes.stretchMode === HALFTONE && to.width > 0 && to.height > 0) {
            if (copies) {
                dc.stretch(image, x, y, width, height);
                return true;
            }
            image = smoothed(image, width, height);
        } else {
            const colors = new Uint32Array(image.data.buffer);
            image = pixels("result", width, height);
            const result = new Uint32Array(image.data.buffer);
            for (let y = 0, at = 0; y < height; ++y) {
                const row = (rows.source[y]! - top) * across - left;
                for (let x = 0; x < width; ++x) result[at++] = colors[row + columns.source[x]!]!;
            }
        }
    }
    if (copies) dc.put(image, x, y);
    else paint(dc, [x, y, x + width, y + height], { width, height, colors: new Uint32Array(image.data.buffer).map(color => color & 0xffffff) }, (mix & 15) + 1, x, y);
    return true;
}

export const DIB_EXPORTS: SharedExports<GdiGuest> = {
    CreateDIBSection: ["hpuphu:h", (guest, hdc, header, usage, out) => {
        const { memory } = guest, pointer = out && memory.usable(out, memory.pointerSize) ? out : 0;
        if (pointer) memory.setPointer(pointer, 0);
        const dib = !usage || usage === DIB_PAL_COLORS && guest.device(hdc!) ? readDib(guest, header!) : undefined;
        if (!dib || dib.runs) return fail(guest, ERROR_INVALID_PARAMETER);
        // They are not shared with the file mapping that the program can give.
        const bitsSize = dib.dibStride * dib.height, bitsPtr = bitmapMemory().allocate(bitsSize);
        if (!bitsPtr) return fail(guest, ERROR_NOT_ENOUGH_MEMORY);
        if (pointer) memory.setPointer(pointer, bitsPtr);
        // The bits are what counts, so there are no pixels of ours.
        return SystemResourceProvider.getInstance().registerUserObject({ type: "BITMAP", name: 0, loading: false, pixels: null, bitsPtr, bitsSize, ...dib });
    }],
    SetDIBitsToDevice: ["hiiuuiiuuppu:i", (guest, hdc, x, y, width, height, sourceX, sourceY, start, count, bits, header) => {
        const dc = guest.device(hdc!);
        if (!dc) return fail(guest, ERROR_INVALID_HANDLE);
        const dib = bits && count ? readDib(guest, header!) : undefined;
        if (!dib) return 0;
        // Everything is counted from the last row on, also in a DIB that begins with the first one. The scan lines are a DIB of their own.
        const lines = dib.runs ? dib.height : dib.dibTopDown ? count! : Math.min(count!, dib.height - start!), first = dib.runs ? 0 : start!;
        const from = { x: sourceX!, y: first + lines - sourceY! - height!, width: width!, height: height! };
        const to = { x: deviceX(dc, x!), y: deviceY(dc, y!), width: width!, height: height! };
        if (lines > 0 && !drawDib(guest, dc, { ...dib, height: lines }, bits!, from, to, SRCCOPY)) return 0;
        const used = dib.dibTopDown ? count! : Math.min(lines, sourceY! + height! - first);
        return used > 0 ? used : count!;
    }],
    StretchDIBits: ["hiiiiiiiippuu:i", (guest, hdc, x, y, width, height, sourceX, sourceY, sourceWidth, sourceHeight, bits, header, _usage, rop) => {
        const dc = guest.device(hdc!), operation = rop! & 0xffffff;
        if (!dc) return fail(guest, ERROR_INVALID_HANDLE);
        if (withoutSource(operation)) return patBlt(guest, hdc!, x!, y!, width!, height!, operation);
        const dib = bits ? readDib(guest, header!) : undefined;
        if (!dib || !sourceWidth || !sourceHeight) return 0;
        const left = deviceX(dc, x!), top = deviceY(dc, y!), across = Math.abs(sourceWidth), down = Math.abs(sourceHeight);
        const from = { x: Math.min(sourceX!, sourceX! + sourceWidth), y: dib.height - Math.max(sourceY!, sourceY! + sourceHeight), width: across, height: down };
        // A picture outside of the DIB is an error only where it is turned around.
        if (sourceHeight < 0 && (from.y >= dib.height || from.y + down <= 0)) return 0;
        const to = {
            x: left, y: top, width: (deviceX(dc, x! + width!) - left) * Math.sign(sourceWidth), height: (deviceY(dc, y! + height!) - top) * Math.sign(sourceHeight),
        };
        return drawDib(guest, dc, dib, bits!, from, to, operation) ? dib.height : 0;
    }],
};
