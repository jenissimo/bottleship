import { expect, test } from 'bun:test';
import { bmpFileOfDib, parseBMPHeader, parseBMPPixels } from '../../src/worker/modules/gdi32/gdi-raster';

function bitmap(depth: number, compression: number, stream: number[], height = 2) {
    const dib = new Uint8Array(48 + stream.length);
    const v = new DataView(dib.buffer);
    v.setUint32(0, 40, true);
    v.setInt32(4, 3, true);
    v.setInt32(8, height, true);
    v.setUint16(12, 1, true);
    v.setUint16(14, depth, true);
    v.setUint32(16, compression, true);
    v.setUint32(20, stream.length, true);
    v.setUint32(32, 2, true);
    dib.set([20, 10, 5, 0, 1, 2, 255, 0], 40);
    dib.set(stream, 48);
    return bmpFileOfDib(dib);
}

test('RLE8 bitmap has bottom-up padded index rows and top-down RGBA pixels', () => {
    const bmp = bitmap(8, 1, [3, 1, 0, 0, 0, 3, 0, 1, 0, 0, 0, 1]);
    const original = bmp.slice();
    const header = parseBMPHeader(bmp);
    expect(header).not.toBeNull();
    const pixels = parseBMPPixels(bmp, header!);
    expect([...pixels!.slice(0, 8)]).toEqual([5, 10, 20, 255, 255, 2, 1, 255]);
    expect([...pixels!.slice(12, 16)]).toEqual([255, 2, 1, 255]);
    expect([...header!.decodedRows!]).toEqual([1, 1, 1, 0, 0, 1, 0, 0]);
    expect(bmp).toEqual(original);
});

test('RLE4 bitmap packs the high nibble first and resets on each scanline', () => {
    const bmp = bitmap(4, 2, [3, 0x10, 0, 0, 3, 0x01, 0, 1]);
    const header = parseBMPHeader(bmp);
    expect(header).not.toBeNull();
    expect([...header!.decodedRows!]).toEqual([0x10, 0x10, 0, 0, 0x01, 0, 0, 0]);
    expect([...parseBMPPixels(bmp, header!)!.slice(0, 4)]).toEqual([5, 10, 20, 255]);
});

test('RLE bitmap rejects incompatible formats and out-of-bounds sizes', () => {
    const runs = [3, 1, 0, 1];
    for (const bmp of [bitmap(4, 1, runs), bitmap(8, 2, runs), bitmap(8, 1, runs, -1),
        bitmap(8, 1, runs, 0x40000000), bitmap(8, 1, runs).slice(0, -1)]) {
        expect(parseBMPHeader(bmp)).toBeNull();
    }
    const overlap = bitmap(8, 1, runs);
    new DataView(overlap.buffer).setUint32(10, 54, true);
    expect(parseBMPHeader(overlap)).toBeNull();
});
