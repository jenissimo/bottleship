/** The icons that USER has itself (IDI_*): LoadIcon(NULL, id) and the message box. Drawn here, 32x32. */
import { System } from '../../core/system';

const SIZE = 32;
/** Per axis and pixel. */
const SAMPLES = 4;

const IDI_APPLICATION = 32512, IDI_HAND = 32513, IDI_QUESTION = 32514, IDI_EXCLAMATION = 32515, IDI_ASTERISK = 32516;

/** The colour at a point, as 0xRRGGBB. -1 is transparent. */
type Shape = (x: number, y: number) => number;

const WHITE = 0xFFFFFF, BLACK = 0, RED = 0xE00000, DARK_RED = 0x800000, BLUE = 0x1040C0, DARK_BLUE = 0x000080, YELLOW = 0xFFD800, GREY = 0xC0C0C0;

const distance = (x: number, y: number, cx: number, cy: number): number => Math.hypot(x - cx, y - cy);

const disc = (fill: number, edge: number, glyph: (x: number, y: number) => boolean): Shape => (x, y) => {
    const d = distance(x, y, 16, 16);
    return d > 15 ? -1 : d > 13.8 ? edge : glyph(x, y) ? WHITE : fill;
};

const cross = (x: number, y: number): boolean => Math.abs(x - 16) < 7.5 && Math.abs(y - 16) < 7.5
    && Math.min(Math.abs(x - y), Math.abs(x + y - 32)) < 2.6;

const question = (x: number, y: number): boolean => {
    const d = distance(x, y, 16, 11.8);
    return (d > 2.6 && d < 6 && (y < 11.8 || x > 16)) || (Math.abs(x - 16) < 1.7 && y > 14.4 && y < 20) || distance(x, y, 16, 24) < 2.1;
};

const information = (x: number, y: number): boolean => distance(x, y, 16, 9) < 2.3
    || (y > 13 && y < 23.5 && Math.abs(x - 16) < 2) || (y > 13 && y < 15 && x > 12.5 && x < 16) || (y > 22 && y < 24 && Math.abs(x - 16) < 3.8);

const warning: Shape = (x, y) => {
    // How far the point is inside of the three sides.
    const inside = Math.min(29.5 - y, (y - 1.5) * 0.47 - Math.abs(x - 16) * 0.9);
    if (inside < 0) return -1;
    if (inside < 1.2) return BLACK;
    const mark = (y > 10.5 && y < 20.5 && Math.abs(x - 16) < 2.3 - (y - 10.5) * 0.1) || distance(x, y, 16, 24) < 1.9;
    return mark ? BLACK : YELLOW;
};

const application: Shape = (x, y) => {
    if (x < 3 || x >= 29 || y < 5 || y >= 27) return -1;
    if (x < 4 || x >= 28 || y < 6 || y >= 26) return BLACK;
    if (y < 10) return x > 24 && x < 27 && y > 7 && y < 9 ? GREY : DARK_BLUE;
    return y < 11 ? BLACK : WHITE;
};

// @transient(constant table)
const SHAPES: ReadonlyMap<number, Shape> = new Map([
    [IDI_APPLICATION, application],
    [IDI_HAND, disc(RED, DARK_RED, cross)],
    [IDI_QUESTION, disc(BLUE, DARK_BLUE, question)],
    [IDI_EXCLAMATION, warning],
    [IDI_ASTERISK, disc(BLUE, DARK_BLUE, information)],
]);

function draw(shape: Shape): Uint8Array {
    const pixels = new Uint8Array(SIZE * SIZE * 4), samples = SAMPLES * SAMPLES;
    for (let i = 0; i < SIZE * SIZE; i++) {
        let hits = 0, red = 0, green = 0, blue = 0;
        for (let s = 0; s < samples; s++) {
            const color = shape(i % SIZE + (s % SAMPLES + 0.5) / SAMPLES, Math.trunc(i / SIZE) + (Math.trunc(s / SAMPLES) + 0.5) / SAMPLES);
            if (color < 0) continue;
            hits++;
            red += color >> 16;
            green += (color >> 8) & 0xFF;
            blue += color & 0xFF;
        }
        if (hits > 0) pixels.set([red / hits, green / hits, blue / hits, hits * 255 / samples], i * 4);
    }
    return pixels;
}

// @transient(checked against the user objects before use, and registered again when it is not there)
const handles = new Map<number, number>();

/** The same handle for every call. An id without a picture of its own gives that of an application. */
export function getSystemIconHandle(id: number): number {
    const icon = SHAPES.has(id) ? id : IDI_APPLICATION;
    const { resourceProvider } = System.getInstance();
    const known = handles.get(icon);
    if (known !== undefined && resourceProvider.getUserObject(known)?.systemIconId === icon) return known;
    const handle = resourceProvider.registerUserObject({
        type: 'ICON', width: SIZE, height: SIZE, pixels: draw(SHAPES.get(icon)!), loading: false, shared: true, systemIconId: icon,
    });
    handles.set(icon, handle);
    return handle;
}
