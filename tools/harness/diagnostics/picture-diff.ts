/**
 * Compares two uncompressed 24 or 32 bit TGA pictures of the same size and says how many pixels
 * differ; the exit code is 1 when any does. With a third name it writes a PNG: the first picture
 * above, the difference below, eight times brighter.
 *
 *   bun tools/harness/diagnostics/picture-diff.ts <a.tga> <b.tga> [picture.png]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { crc32, deflateSync } from "node:zlib";

/** Rows from the top, RGB. */
function readTga(path: string): { width: number; height: number; rgb: Uint8Array } {
    const file = readFileSync(path), width = file.readUInt16LE(12), height = file.readUInt16LE(14), bytes = file[16] >> 3;
    if (file[2] !== 2 || bytes < 3) throw new Error(`${path}: not an uncompressed true colour picture`);
    const pixels = file.subarray(18 + file[0]), rgb = new Uint8Array(width * height * 3), fromTop = (file[17] & 0x20) !== 0;
    for (let y = 0, to = 0; y < height; y++) {
        for (let x = 0, from = (fromTop ? y : height - 1 - y) * width * bytes; x < width; x++, from += bytes, to += 3) {
            for (let c = 0; c < 3; c++) rgb[to + c] = pixels[from + 2 - c];
        }
    }
    return { width, height, rgb };
}

function writePng(path: string, width: number, height: number, rgb: Uint8Array): void {
    const row = width * 3, rows = new Uint8Array((row + 1) * height);
    for (let y = 0; y < height; y++) rows.set(rgb.subarray(y * row, (y + 1) * row), y * (row + 1) + 1);
    const word = (value: number): Buffer => { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(value >>> 0); return bytes; };
    const chunk = (type: string, data: Uint8Array): Buffer => {
        const body = Buffer.concat([Buffer.from(type), data]);
        return Buffer.concat([word(data.length), body, word(crc32(body))]);
    };
    const header = Buffer.concat([word(width), word(height), Buffer.from([8, 2, 0, 0, 0])]);
    writeFileSync(path, Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", new Uint8Array(0))]));
}

const [first, second, picture] = process.argv.slice(2);
if (!first || !second) throw new Error("Usage: picture-diff.ts <a.tga> <b.tga> [picture.png]");
const a = readTga(first), b = readTga(second);
if (a.width !== b.width || a.height !== b.height) throw new Error(`${a.width}x${a.height} against ${b.width}x${b.height}`);
const difference = new Uint8Array(a.rgb.length);
let differing = 0, largest = 0, left = a.width, top = a.height, right = -1, bottom = -1;
for (let p = 0; p < a.width * a.height; p++) {
    let most = 0;
    for (let c = p * 3; c < p * 3 + 3; c++) {
        const step = Math.abs(a.rgb[c] - b.rgb[c]);
        difference[c] = Math.min(step * 8, 255);
        most = Math.max(most, step);
    }
    if (!most) continue;
    const x = p % a.width, y = Math.floor(p / a.width);
    differing++;
    largest = Math.max(largest, most);
    left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y);
}
const where = differing ? `, largest step ${largest} of 255, all within ${left},${top} to ${right},${bottom}` : "";
console.log(`${a.width}x${a.height}: ${differing} of ${a.width * a.height} pixels differ${where}`);
if (picture) writePng(picture, a.width, a.height * 2, Buffer.concat([a.rgb, difference]));
process.exitCode = differing ? 1 : 0;