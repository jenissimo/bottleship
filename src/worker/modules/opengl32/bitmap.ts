/** Images of one bit per pixel. Here they are packed: rows from the bottom up, whole bytes for each, the leftmost pixel highest. */

import { isValidAddress } from "../../core/memory/address-guard";
import type { OpenGLContext } from "./context";

/** Where the bits of an image lie in the memory of the program. */
interface BitLayout {
    readonly lsbFirst: boolean;
    readonly alignment: number;
    readonly rowLength: number;
    readonly skipPixels: number;
    readonly skipRows: number;
}

const unpackLayout = ({ unpackLsbFirst, unpackAlignment, unpackRowLength, unpackSkipPixels, unpackSkipRows }: OpenGLContext): BitLayout =>
    ({ lsbFirst: unpackLsbFirst, alignment: unpackAlignment, rowLength: unpackRowLength, skipPixels: unpackSkipPixels, skipRows: unpackSkipRows });
const packLayout = ({ packLsbFirst, packAlignment, packRowLength, packSkipPixels, packSkipRows }: OpenGLContext): BitLayout =>
    ({ lsbFirst: packLsbFirst, alignment: packAlignment, rowLength: packRowLength, skipPixels: packSkipPixels, skipRows: packSkipRows });

const pitchOf = ({ rowLength, alignment }: BitLayout, width: number): number => Math.ceil((rowLength || width) / 8 / alignment) * alignment;
const bitOf = ({ lsbFirst }: BitLayout, pixel: number): number => lsbFirst ? 1 << (pixel & 7) : 0x80 >> (pixel & 7);

/** The bytes from its address on to the end of an image. */
export function bitImageBytes(ctx: OpenGLContext, width: number, rows: number, packs: boolean): number {
    const layout = packs ? packLayout(ctx) : unpackLayout(ctx);
    return (layout.skipRows + rows - 1) * pitchOf(layout, width) + Math.ceil((layout.skipPixels + width) / 8);
}

/** Where the image begins, null when the program may not access all of it. */
function firstRow(memory: Uint8Array, address: number, width: number, rows: number, layout: BitLayout, access: "r" | "rw"): number | null {
    const pitch = pitchOf(layout, width), first = address + layout.skipRows * pitch;
    if (!address || width <= 0 || rows <= 0) return null;
    return isValidAddress(memory, first, (rows - 1) * pitch + Math.ceil((layout.skipPixels + width) / 8), access) ? first : null;
}

/** The image at an address with the unpack state, null when it does not lie in memory. */
export function readBits(ctx: OpenGLContext, address: number, width: number, rows: number): Uint8Array | null {
    const memory = ctx.process.getCurrentMemory(), layout = unpackLayout(ctx), first = firstRow(memory, address, width, rows, layout, "r");
    if (first === null) return null;
    const pitch = pitchOf(layout, width), packed = Math.ceil(width / 8), image = new Uint8Array(packed * rows);
    for (let y = 0; y < rows; y++) {
        for (let x = 0; x < width; x++) {
            const from = layout.skipPixels + x;
            if (memory[first + y * pitch + (from >> 3)] & bitOf(layout, from)) image[y * packed + (x >> 3)] |= 0x80 >> (x & 7);
        }
    }
    return image;
}

/** Writes an image to an address with the pack state. The bits around it stay as they are. */
export function writeBits(ctx: OpenGLContext, image: Uint8Array, address: number, width: number, rows: number): boolean {
    const memory = ctx.process.getCurrentMemory(), layout = packLayout(ctx), first = firstRow(memory, address, width, rows, layout, "rw");
    if (first === null) return false;
    const pitch = pitchOf(layout, width), packed = Math.ceil(width / 8);
    for (let y = 0; y < rows; y++) {
        for (let x = 0; x < width; x++) {
            const to = layout.skipPixels + x, at = first + y * pitch + (to >> 3), bit = bitOf(layout, to);
            if (image[y * packed + (x >> 3)] & 0x80 >> (x & 7)) memory[at] |= bit;
            else memory[at] &= ~bit;
        }
    }
    return true;
}
