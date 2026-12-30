/**
 * Decode a BI_RLE8 / BI_RLE4 compressed DIB pixel stream into a flat 8bpp
 * palette-index buffer of size absW*absH. Scanlines are stored bottom-up
 * (row 0 = bottom scanline), matching the on-disk DIB scanline convention, so
 * callers treat the result exactly like an uncompressed 8bpp DIB with
 * stride = absW. RLE DIBs are always bottom-up per the Win32 spec.
 *
 * Faithful to the documented RLE opcode grammar:
 *   [cnt>0][val]  encoded run of `cnt` pixels (RLE8: index `val`; RLE4: the two
 *                 nibbles of `val` alternating hi,lo).
 *   [0][0]        end of line   (advance to next scanline, x=0)
 *   [0][1]        end of bitmap
 *   [0][2][dx][dy] delta        (offset current position by dx,dy)
 *   [0][n>=3]     absolute run of `n` literal pixels; run is padded to a 16-bit
 *                 word boundary (RLE8: n bytes; RLE4: ceil(n/2) bytes).
 */
export function decodeDibRle(
    mem: Uint8Array, dataOff: number, absW: number, absH: number, is4bit: boolean, bitSize?: number,
): Uint8Array {
    const out = new Uint8Array(absW * absH); // zero-filled → palette index 0
    const end = bitSize === undefined ? mem.length : Math.min(mem.length, dataOff + bitSize);
    let p = dataOff;
    let x = 0;
    let y = 0; // scanline from bottom (0 = bottom)

    const put = (idx: number): void => {
        if (x >= 0 && x < absW && y >= 0 && y < absH) out[y * absW + x] = idx;
        x++;
    };

    while (p + 1 < end && y < absH) {
        const cnt = mem[p++];
        const val = mem[p++];
        if (cnt > 0) {
            // Encoded mode
            if (!is4bit) {
                for (let i = 0; i < cnt; i++) put(val);
            } else {
                const hi = (val >> 4) & 0x0F;
                const lo = val & 0x0F;
                for (let i = 0; i < cnt; i++) put((i & 1) === 0 ? hi : lo);
            }
        } else if (val === 0) {        // end of line
            x = 0; y++;
        } else if (val === 1) {        // end of bitmap
            break;
        } else if (val === 2) {        // delta
            if (p + 2 > end) break;
            const dx = mem[p++] | 0;
            const dy = mem[p++] | 0;
            x += dx; y += dy;
        } else {                        // absolute mode: `val` literal pixels
            const literalBytes = is4bit ? (val + 1) >> 1 : val;
            if (p + literalBytes > end) break;
            if (!is4bit) {
                for (let i = 0; i < val; i++) put(mem[p++]);
                if (val & 1) p++;       // pad to 16-bit word boundary
            } else {
                for (let i = 0; i < val; i++) {
                    const b = mem[p + (i >> 1)];
                    put((i & 1) === 0 ? ((b >> 4) & 0x0F) : (b & 0x0F));
                }
                const bytes = (val + 1) >> 1;
                p += bytes;
                if (bytes & 1) p++;     // pad to 16-bit word boundary
            }
        }
    }
    return out;
}
