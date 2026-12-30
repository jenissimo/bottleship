import type { GuestMemory } from "../guest";

const CORE_HEADER = 12, HEADER = 40, DIB_PAL_COLORS = 1, BI_BITFIELDS = 3;
/** The sixteen colors that a DIB of four bits gets, 0x00RRGGBB. */
const SIXTEEN = [0, 0x800000, 0x008000, 0x808000, 0x000080, 0x800080, 0x008080, 0x808080, 0xc0c0c0, 0xff0000, 0x00ff00, 0xffff00, 0x0000ff, 0xff00ff, 0x00ffff, 0xffffff];
const TWO = [0, 0xffffff];
const MASKS: Readonly<Record<number, readonly number[]>> = { 16: [0x7c00, 0x3e0, 0x1f], 32: [0xff0000, 0xff00, 0xff] };

/** Rows as they lie in memory. */
interface Rows { readonly bytes: Uint8Array; readonly offset: number; readonly stride: number; readonly topDown: boolean }

export interface Picture {
    readonly width: number;
    readonly height: number;
    readonly bpp: number;
    /** Of a picture with up to 8 bits, 0x00RRGGBB. */
    readonly colors?: ArrayLike<number>;
    /** Of a DIB section, when its pixels are laid out as BI_RGB has them. */
    readonly rows?: Rows;
    /** R, G, B and the fourth byte from the upper left corner on, or null without any. */
    rgba(): ArrayLike<number> | null;
}

const strideOf = (width: number, bpp: number): number => Math.ceil(width * bpp / 32) * 4;

/** The nearest color of a table, the first one of several. */
function nearestIn(colors: ArrayLike<number>): (r: number, g: number, b: number) => number {
    const known = new Map<number, number>();
    return (r, g, b) => {
        const key = r << 16 | g << 8 | b;
        let best = known.get(key);
        if (best !== undefined) return best;
        best = 0;
        for (let i = 0, least = Infinity; i < colors.length && least; ++i) {
            const color = colors[i]!, distance = (r - (color >> 16 & 255)) ** 2 + (g - (color >> 8 & 255)) ** 2 + (b - (color & 255)) ** 2;
            if (distance < least) { least = distance; best = i; }
        }
        known.set(key, best);
        return best;
    };
}

/**
 * GetDIBits. The header names the format; with 0 bits per pixel it is a question for that of the bitmap. Lines count
 * from the lowest one of the DIB, whichever way its rows go, and the bitmap lies at the upper left corner of the DIB.
 */
export function getDib(memory: GuestMemory, picture: Picture, start: number, lines: number, bits: number, header: number, usage: number, colors256: () => ArrayLike<number>): number {
    if (!memory.readable(header, 4)) return 0;
    const size = memory.u32(header), isCore = size === CORE_HEADER;
    if (!isCore && size < HEADER || !memory.writable(header, isCore ? CORE_HEADER : HEADER)) return 0;
    const view = memory.data(), depth = view.getUint16(header + (isCore ? 10 : 14), true);
    if (!depth) {
        if (bits) return 0;
        const { width, height, bpp } = picture, used = bpp <= 8 ? 1 << bpp : 0;
        if (isCore) [width, height, 1, bpp === 32 ? 24 : bpp].forEach((value, i) => view.setUint16(header + 4 + 2 * i, value, true));
        else {
            [HEADER, width, height, 1 | bpp << 16, bpp === 16 || bpp === 32 ? BI_BITFIELDS : 0, strideOf(width, bpp) * height, 0, 0, used, used]
                .forEach((value, i) => view.setUint32(header + 4 * i, value, true));
        }
        return 1;
    }
    const width = isCore ? view.getUint16(header + 4, true) : view.getInt32(header + 4, true), rows = isCore ? view.getUint16(header + 6, true) : view.getInt32(header + 8, true);
    const height = Math.abs(rows), stride = strideOf(width, depth), compression = isCore ? 0 : view.getUint32(header + 16, true), masks = compression === BI_BITFIELDS ? MASKS[depth] : undefined;
    if (![1, 4, 8, 16, 24, 32].includes(depth) || width < 0 || compression && !masks) return 0;

    let colors: ArrayLike<number> | undefined;
    if (depth <= 8) colors = picture.bpp === depth && picture.colors ? picture.colors : depth === 1 ? TWO : depth === 4 ? SIXTEEN : colors256();
    const table = header + size, entries = colors ? 1 << depth : 0, entry = usage === DIB_PAL_COLORS ? 2 : isCore ? 3 : 4;
    if (entries && !memory.writable(table, entries * entry) || masks && !memory.writable(header + HEADER, 12)) return 0;
    if (!isCore) {
        view.setUint32(header + 20, stride * height, true);
        view.setUint32(header + 32, 0, true);
        view.setUint32(header + 36, 0, true);
    }
    for (let i = 0; i < entries; ++i) {
        const at = table + i * entry, color = colors![i] ?? 0;
        if (entry === 2) view.setUint16(at, i, true);
        else if (entry === 4) view.setUint32(at, color & 0xffffff, true);
        else for (let k = 0; k < 3; ++k) view.setUint8(at + k, color >> 8 * k);
    }
    masks?.forEach((mask, i) => view.setUint32(header + HEADER + 4 * i, mask, true));

    const first = Math.max(start, 0), end = Math.min(first + lines, height);
    if (!bits || end <= first) return 1;
    if (!memory.writable(bits, (end - first) * stride)) return 0;
    const out = new Uint8Array(view.buffer, view.byteOffset + bits, (end - first) * stride).fill(0), across = Math.min(width, picture.width);
    // Only a section with the wanted layout and the wanted colors can be copied as it is.
    const own = picture.bpp === depth && (depth > 8 || colors === picture.colors) ? picture.rows : undefined, rgba = own ? null : picture.rgba();
    if (!own && !rgba) return 0;
    const nearest = colors && nearestIn(colors), used = Math.ceil(across * depth / 8), rest = across * depth & 7;
    let copied = 0;
    for (let line = first; line < end; ++line) {
        const y = height - 1 - line;
        if (y >= picture.height) continue;
        ++copied;
        let to = (rows < 0 ? end - 1 - line : line - first) * stride;
        if (own) {
            const from = own.offset + (own.topDown ? y : picture.height - 1 - y) * own.stride;
            out.set(own.bytes.subarray(from, from + used), to);
            if (rest) out[to + used - 1]! &= 0xff00 >> rest;
            continue;
        }
        for (let x = 0, from = 4 * y * picture.width; x < across; ++x, from += 4) {
            const r = rgba![from]!, g = rgba![from + 1]!, b = rgba![from + 2]!;
            if (nearest) out[to + (x * depth >> 3)]! |= nearest(r, g, b) << 8 - depth - (x * depth & 7);
            else if (depth === 16) {
                const value = r >> 3 << 10 | g >> 3 << 5 | b >> 3;
                out[to++] = value;
                out[to++] = value >> 8;
            } else {
                out[to++] = b;
                out[to++] = g;
                out[to++] = r;
                if (depth === 32) out[to++] = rgba![from + 3]!;
            }
        }
    }
    return copied;
}
