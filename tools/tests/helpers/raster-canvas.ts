/** A 2D canvas with just what GDI draws with: rectangles of one color and copies of pixels, without blending. */
import { scopedGlobals } from "./scoped-globals";

class RasterImage {
    readonly data: Uint8ClampedArray;
    readonly width: number;
    readonly height: number;
    constructor(...args: [data: Uint8ClampedArray, width: number, height?: number] | [width: number, height: number]) {
        const pixels = typeof args[0] === "number" ? undefined : args[0];
        this.width = pixels ? args[1] : args[0] as number;
        this.height = pixels ? args[2] ?? pixels.length / 4 / this.width : args[1];
        this.data = pixels ?? new Uint8ClampedArray(4 * this.width * this.height);
        if (this.data.length !== 4 * this.width * this.height) throw new Error("ImageData: wrong size");
    }
}

type Rect = readonly [x: number, y: number, width: number, height: number];

class RasterContext {
    fillStyle = "#000000";
    strokeStyle = "#000000";
    globalCompositeOperation = "source-over";
    font = "10px sans-serif";
    textBaseline = "alphabetic";
    imageSmoothingEnabled = true;
    pixels: Uint8ClampedArray;
    private path: Rect[] = [];
    private clips: Rect[][] = [];
    private readonly saved: { fillStyle: string; clips: Rect[][] }[] = [];

    constructor(readonly canvas: RasterCanvas) { this.pixels = new Uint8ClampedArray(4 * canvas.width * canvas.height); }

    save(): void { this.saved.push({ fillStyle: this.fillStyle, clips: this.clips }); }
    restore(): void { Object.assign(this, this.saved.pop()); }
    beginPath(): void { this.path = []; }
    rect(...rect: Rect): void { this.path.push(rect); }
    clip(): void { this.clips = [...this.clips, this.path]; }
    fill(): void { for (const rect of this.path) this.fillRect(...rect); }

    fillRect(...rect: Rect): void {
        const hex = /^#(..)(..)(..)$/.exec(this.fillStyle)?.slice(1).map(part => parseInt(part, 16));
        const color = hex ?? /^rgb\((\d+),(\d+),(\d+)\)$/.exec(this.fillStyle)?.slice(1).map(Number);
        if (!color && this.fillStyle !== "transparent") throw new Error(`fillStyle: ${this.fillStyle}`);
        if (color) this.change(rect, () => [...color, 255]);
    }
    clearRect(...rect: Rect): void { this.change(rect, () => [0, 0, 0, 0]); }
    drawImage(source: RasterCanvas, ...places: number[]): void {
        const { width, height } = source, [sx, sy, sw, sh, x, y, w, h] = places.length === 8 ? places as [number, number, number, number, number, number, number, number]
            : [0, 0, width, height, places[0]!, places[1]!, places[2] ?? width, places[3] ?? height] as const;
        const from = source.getContext().pixels.slice();
        this.change([x, y, w, h], (column, row) => {
            const left = sx + Math.floor((column - x) * sw / w), top = sy + Math.floor((row - y) * sh / h), at = 4 * (top * width + left);
            return left < 0 || top < 0 || left >= width || top >= height ? undefined : from.subarray(at, at + 4);
        });
    }
    getImageData(...[x, y, width, height]: Rect): RasterImage {
        const image = new RasterImage(width, height), all = this.canvas;
        for (let row = 0; row < height; ++row)
            for (let column = 0; column < width; ++column) {
                const at = 4 * ((y + row) * all.width + x + column);
                if (x + column >= 0 && x + column < all.width) image.data.set(this.pixels.subarray(at, at + 4), 4 * (row * width + column));
            }
        return image;
    }
    putImageData({ data, width, height }: RasterImage, x: number, y: number, ...[dx, dy, w, h]: Rect | []): void {
        const { clips } = this;
        this.clips = [];
        this.change([x + (dx ?? 0), y + (dy ?? 0), w ?? width, h ?? height], (column, row) => {
            const at = 4 * ((row - y) * width + column - x);
            return data.subarray(at, at + 4);
        });
        this.clips = clips;
    }

    /** A pixel without a color stays as it is. */
    private change([x, y, width, height]: Rect, color: (x: number, y: number) => ArrayLike<number> | undefined): void {
        const inside = (column: number, row: number) => this.clips.every(path => path.some(([l, t, w, h]) => column >= l && row >= t && column < l + w && row < t + h));
        for (let row = Math.max(y, 0); row < Math.min(y + height, this.canvas.height); ++row)
            for (let column = Math.max(x, 0); column < Math.min(x + width, this.canvas.width); ++column) {
                const pixel = inside(column, row) ? color(column, row) : undefined;
                if (pixel) this.pixels.set(pixel, 4 * (row * this.canvas.width + column));
            }
    }
}

export class RasterCanvas {
    private context: RasterContext | undefined;
    constructor(private across: number, private down: number) {}
    getContext(): RasterContext { return this.context ??= new RasterContext(this); }
    get width(): number { return this.across; }
    get height(): number { return this.down; }
    set width(value: number) { this.across = value; this.clear(); }
    set height(value: number) { this.down = value; this.clear(); }
    private clear(): void { if (this.context) this.context.pixels = new Uint8ClampedArray(4 * this.across * this.down); }
}

/** Gives the tests of a file canvases that keep their pixels. */
export const useRasterCanvas = (): void => scopedGlobals({ OffscreenCanvas: RasterCanvas, ImageData: RasterImage });
