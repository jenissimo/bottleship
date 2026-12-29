/** RGBA8 images in other sizes. */

/** Half the size: every texel is the average of a box. An edge of one texel stays. */
export function halveTexels(texels: Uint8Array, width: number, height: number): Uint8Array {
    const toWidth = Math.max(1, width >> 1), toHeight = Math.max(1, height >> 1), row = width * 4;
    const right = width > 1 ? 4 : 0, below = height > 1 ? row : 0;
    const halved = new Uint8Array(toWidth * toHeight * 4);
    let to = 0;
    for (let y = 0; y < toHeight; y++) {
        for (let x = 0, from = y * (row + below); x < toWidth; x++, from += 4 + right) {
            for (let c = from; c < from + 4; c++) {
                halved[to++] = (texels[c] + texels[c + right] + texels[c + below] + texels[c + below + right] + 2) >> 2;
            }
        }
    }
    return halved;
}

/** Any size: every texel is the average of the area that it covers. */
export function scaleTexels(texels: Uint8Array, width: number, height: number, toWidth: number, toHeight: number): Uint8Array {
    const scaled = new Uint8Array(toWidth * toHeight * 4), stepX = width / toWidth, stepY = height / toHeight;
    let to = 0;
    for (let y = 0; y < toHeight; y++) {
        const top = y * stepY, bottom = Math.min(height, top + stepY);
        for (let x = 0; x < toWidth; x++, to += 4) {
            const left = x * stepX, right = Math.min(width, left + stepX);
            let r = 0, g = 0, b = 0, a = 0, area = 0;
            for (let v = Math.floor(top); v < bottom; v++) {
                const high = Math.min(bottom, v + 1) - Math.max(top, v);
                for (let u = Math.floor(left); u < right; u++) {
                    const part = high * (Math.min(right, u + 1) - Math.max(left, u)), from = (v * width + u) * 4;
                    r += texels[from] * part; g += texels[from + 1] * part; b += texels[from + 2] * part; a += texels[from + 3] * part;
                    area += part;
                }
            }
            scaled[to] = r / area + 0.5; scaled[to + 1] = g / area + 0.5; scaled[to + 2] = b / area + 0.5; scaled[to + 3] = a / area + 0.5;
        }
    }
    return scaled;
}