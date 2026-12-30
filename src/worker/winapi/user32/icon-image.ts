/**
 * Pictures of icons and cursors: the resources of a program, .ico and .cur files, and animated cursors.
 * A PNG inside of them is passed over, because decoding one takes a promise.
 */

export interface IconPicture {
    width: number;
    height: number;
    /** RGBA, top row first. */
    pixels: Uint8Array;
    xHotspot: number;
    yHotspot: number;
    /** Of an animated cursor, whose first picture this is. */
    animation?: CursorAnimation;
}

export interface CursorAnimation {
    readonly pictures: readonly IconPicture[];
    /** Which picture is shown for how long, over and over. */
    readonly steps: readonly { readonly picture: number; readonly ms: number }[];
}

/** A resource of the program as RT_* and name or number, for this turn only. */
export type FindResource = (type: number, name: number | string) => Uint8Array | undefined;

const RT_CURSOR = 1, RT_ICON = 3, RT_GROUP_CURSOR = 12, RT_GROUP_ICON = 14, RT_ANICURSOR = 21;
const DIRECTORY_SIZE = 6, GROUP_ENTRY_SIZE = 14, FILE_ENTRY_SIZE = 16, INFO_HEADER_SIZE = 40;
const CURSOR_FILE = 2;
const LARGEST = 1024, MOST_FRAMES = 1024;
const JIFFY_MS = 1000 / 60, AF_ICON = 1;

const viewOf = (data: Uint8Array): DataView => new DataView(data.buffer, data.byteOffset, data.byteLength);

/**
 * A DIB with the colors and below them the mask. In a RT_CURSOR resource the hot spot comes first.
 * Where the mask is set, black leaves the screen alone and every other color inverts it. Nothing here
 * can invert the screen, so black stands for that.
 */
export function decodeIconPicture(data: Uint8Array, cursor: boolean): IconPicture | null {
    const start = cursor ? 4 : 0;
    if (data.length < start + INFO_HEADER_SIZE) return null;
    const view = viewOf(data), header = view.getUint32(start, true);
    const width = view.getInt32(start + 4, true), height = Math.abs(view.getInt32(start + 8, true)) >> 1;
    const bits = view.getUint16(start + 14, true), used = view.getUint32(start + 32, true);
    if (header < INFO_HEADER_SIZE || view.getUint32(start + 16, true) !== 0 || ![1, 4, 8, 16, 24, 32].includes(bits)) return null;
    if (width <= 0 || height <= 0 || width > LARGEST || height > LARGEST || used > 256) return null;
    const palette = start + header, colors = palette + (bits <= 8 ? used || 1 << bits : 0) * 4;
    const stride = (width * bits + 31 >> 5) * 4, mask = colors + stride * height, maskStride = (width + 31 >> 5) * 4;
    if (mask + maskStride * height > data.length) return null;

    let hasAlpha = false;
    if (bits === 32) for (let at = colors + 3; at < mask && !hasAlpha; at += 4) hasAlpha = data[at] !== 0;

    const pixels = new Uint8Array(width * height * 4);
    for (let y = 0, to = 0; y < height; ++y) {
        const row = colors + (height - 1 - y) * stride, maskRow = mask + (height - 1 - y) * maskStride;
        for (let x = 0; x < width; ++x, to += 4) {
            let r: number, g: number, b: number, a = 255;
            if (bits === 16) {
                const color = view.getUint16(row + x * 2, true);
                const wide = (five: number) => five << 3 | five >> 2;
                r = wide(color >> 10 & 31); g = wide(color >> 5 & 31); b = wide(color & 31);
            } else {
                const index = bits <= 8 ? data[row + (x * bits >> 3)]! >> 8 - bits - (x * bits & 7) & (1 << bits) - 1 : 0;
                const at = bits <= 8 ? palette + index * 4 : row + x * (bits >> 3);
                b = data[at]!; g = data[at + 1]!; r = data[at + 2]!;
                if (hasAlpha) a = data[at + 3]!;
            }
            if (!hasAlpha && data[maskRow + (x >> 3)]! >> 7 - (x & 7) & 1) {
                if (r === 0 && g === 0 && b === 0) a = 0;
                r = g = b = 0;
            }
            pixels[to] = r; pixels[to + 1] = g; pixels[to + 2] = b; pixels[to + 3] = a;
        }
    }
    // The hot spot of an icon is its center.
    return cursor
        ? { width, height, pixels, xHotspot: view.getUint16(0, true), yHotspot: view.getUint16(2, true) }
        : { width, height, pixels, xHotspot: width >> 1, yHotspot: height >> 1 };
}

/** The picture in another size. A width or height of 0 keeps that of the picture. */
export function resizeIconPicture(picture: IconPicture, width: number, height: number): IconPicture {
    const w = width || picture.width, h = height || picture.height;
    if (w === picture.width && h === picture.height) return picture;
    const from = new Uint32Array(picture.pixels.slice().buffer), to = new Uint32Array(w * h);
    for (let y = 0; y < h; ++y) {
        const row = Math.floor(y * picture.height / h) * picture.width;
        for (let x = 0; x < w; ++x) to[y * w + x] = from[row + Math.floor(x * picture.width / w)]!;
    }
    return {
        width: w, height: h, pixels: new Uint8Array(to.buffer),
        xHotspot: Math.floor(picture.xHotspot * w / picture.width), yHotspot: Math.floor(picture.yHotspot * h / picture.height),
        ...(picture.animation && { animation: {
            steps: picture.animation.steps, pictures: picture.animation.pictures.map(each => resizeIconPicture(each, width, height)),
        } }),
    };
}

interface Candidate { width: number; height: number; bits: number; id: number }

/** The best one first: that nearest to the size, among equals that with the most colors. A size of 0 takes any. */
function rank(candidates: Candidate[], width: number, height: number): Candidate[] {
    const distance = (c: Candidate) => (width && Math.abs(c.width - width)) + (height && Math.abs(c.height - height));
    return candidates.sort((a, b) => distance(a) - distance(b) || b.bits - a.bits);
}

/** The numbers of the RT_ICON or RT_CURSOR resources that a group names, the best one for the size first. */
export function rankIconGroup(group: Uint8Array, cursor: boolean, width: number, height: number): number[] {
    if (group.length < DIRECTORY_SIZE) return [];
    const view = viewOf(group), count = view.getUint16(4, true), candidates: Candidate[] = [];
    if (view.getUint16(2, true) !== (cursor ? CURSOR_FILE : 1)) return [];
    for (let i = 0, at = DIRECTORY_SIZE; i < count && at + GROUP_ENTRY_SIZE <= group.length; ++i, at += GROUP_ENTRY_SIZE) {
        candidates.push({
            // The height of a cursor counts its mask too.
            width: cursor ? view.getUint16(at, true) : group[at]! || 256, height: cursor ? view.getUint16(at + 2, true) >> 1 : group[at + 1]! || 256,
            bits: view.getUint16(at + 6, true), id: view.getUint16(at + 12, true),
        });
    }
    return rank(candidates, width, height).map(({ id }) => id);
}

/** An icon or a cursor among the resources of a program. */
export function loadIconResource(find: FindResource, cursor: boolean, name: number | string, width: number, height: number): IconPicture | null {
    const group = find(cursor ? RT_GROUP_CURSOR : RT_GROUP_ICON, name);
    if (group) {
        for (const id of rankIconGroup(group, cursor, width, height)) {
            const data = find(cursor ? RT_CURSOR : RT_ICON, id), picture = data && decodeIconPicture(data, cursor);
            if (picture) return resizeIconPicture(picture, width, height);
        }
        return null;
    }
    const animated = cursor && find(RT_ANICURSOR, name);
    return animated ? readAnimatedCursor(animated, width, height) : null;
}

/** An .ico or .cur file, or one picture of an animated cursor. */
function readPictures(data: Uint8Array, width: number, height: number): IconPicture | null {
    if (data.length < DIRECTORY_SIZE) return null;
    const view = viewOf(data), kind = view.getUint16(2, true), count = view.getUint16(4, true), candidates: Candidate[] = [];
    if (view.getUint16(0, true) !== 0 || kind !== 1 && kind !== CURSOR_FILE) return null;
    for (let i = 0, at = DIRECTORY_SIZE; i < count && at + FILE_ENTRY_SIZE <= data.length; ++i, at += FILE_ENTRY_SIZE) {
        const offset = view.getUint32(at + 12, true);
        // A cursor has its hot spot where an icon has the number of its colors, so ask the picture itself.
        if (offset + INFO_HEADER_SIZE <= data.length) {
            candidates.push({ width: data[at]! || 256, height: data[at + 1]! || 256, bits: view.getUint16(offset + 14, true), id: at });
        }
    }
    for (const { id: at } of rank(candidates, width, height)) {
        const picture = decodeIconPicture(data.subarray(view.getUint32(at + 12, true)), false);
        if (!picture) continue;
        if (kind === CURSOR_FILE) {
            picture.xHotspot = view.getUint16(at + 4, true);
            picture.yHotspot = view.getUint16(at + 6, true);
        }
        return resizeIconPicture(picture, width, height);
    }
    return null;
}

const isRiff = (data: Uint8Array): boolean => data.length >= 12 && viewOf(data).getUint32(0) === 0x52494646;

/** RIFF of the type ACON. A frame that is not a whole .cur or .ico file is a raw bitmap, which nobody writes. */
function readAnimatedCursor(data: Uint8Array, width: number, height: number): IconPicture | null {
    const view = viewOf(data), fourCc = (at: number) => String.fromCharCode(...data.subarray(at, at + 4));
    if (!isRiff(data) || fourCc(8) !== "ACON") return null;
    let header = 0, rates = 0, sequence = 0;
    const pictures: IconPicture[] = [];
    const walk = (from: number, end: number): boolean => {
        for (let at = from; at + 8 <= end;) {
            const name = fourCc(at), size = view.getUint32(at + 4, true), body = at + 8;
            if (body + size > data.length) return false;
            if (name === "anih" && size >= 36) header = body;
            else if (name === "rate") rates = body;
            else if (name === "seq ") sequence = body;
            else if (name === "LIST" && fourCc(body) === "fram" && !walk(body + 4, body + size)) return false;
            else if (name === "icon") {
                const picture = pictures.length < MOST_FRAMES ? readPictures(data.subarray(body, body + size), width, height) : null;
                if (!picture) return false;
                pictures.push(picture);
            }
            at = body + size + (size & 1);
        }
        return true;
    };
    if (!walk(12, data.length) || !header || !pictures.length || !(view.getUint32(header + 32, true) & AF_ICON)) return null;
    const count = Math.min(view.getUint32(header + 8, true) || pictures.length, MOST_FRAMES), usual = view.getUint32(header + 28, true);
    const entry = (table: number, i: number, otherwise: number) => table && table + i * 4 + 4 <= data.length ? view.getUint32(table + i * 4, true) : otherwise;
    const steps = Array.from({ length: count }, (_, i) => ({
        picture: Math.min(entry(sequence, i, i % pictures.length), pictures.length - 1), ms: Math.max(1, entry(rates, i, usual)) * JIFFY_MS,
    }));
    const first = pictures[steps[0]!.picture]!;
    return steps.length > 1 ? { ...first, animation: { pictures, steps } } : first;
}

/** What a file of an icon, a cursor or an animated cursor shows. */
export const readIconFile = (data: Uint8Array, width: number, height: number): IconPicture | null =>
    isRiff(data) ? readAnimatedCursor(data, width, height) : readPictures(data, width, height);

/** The bits of one resource that the program has loaded itself. */
export function readIconResource(data: Uint8Array, cursor: boolean, width: number, height: number): IconPicture | null {
    if (isRiff(data)) return readAnimatedCursor(data, width, height);
    const picture = decodeIconPicture(data, cursor);
    return picture && resizeIconPicture(picture, width, height);
}
