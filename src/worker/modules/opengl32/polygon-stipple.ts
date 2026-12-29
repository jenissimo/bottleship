/**
 * glPolygonStipple while drawing. The pattern belongs to the shader: a draw with one has a shader of its own, and all
 * other draws pay nothing.
 */

import { GL_FILL, GL_POLYGON_STIPPLE } from "./constants";
import type { OpenGLContext } from "./context";

/** A pattern has 32 rows from the bottom up, one word for each with the leftmost pixel in the highest bit. */
export const STIPPLE_ROWS = 32;

/** Whether polygons are drawn with the pattern. Outlines and points of polygons are not. */
export const isStippled = ({ enableFlags, polygonModeFront }: OpenGLContext): boolean => enableFlags.has(GL_POLYGON_STIPPLE) && polygonModeFront === GL_FILL;

export function writeStippleRows({ polygonStipple }: OpenGLContext, out: Int32Array, at: number): void {
    for (let row = 0, byte = 0; row < STIPPLE_ROWS; row++, byte += 4) {
        out[at + row] = polygonStipple[byte] << 24 | polygonStipple[byte + 1] << 16 | polygonStipple[byte + 2] << 8 | polygonStipple[byte + 3];
    }
}

/** What a stippled shader depends on, besides the shader. */
export const stippleName = (rows: Int32Array, scale: number, height: number | null): string => `${rows.join()}|${scale}|${height === null ? "up" : height % STIPPLE_ROWS}`;

/** `text` with a fragment function that leaves out the pixels of the pattern's clear bits. `scale` makes rendered pixels of those of the
 *  program, and `height` is that of the window in the latter; null for a target with its lowest row first. */
export function stippledShader(text: string, rows: Int32Array, scale: number, height: number | null): string {
    const row = (place: string): string => `${height === null ? "" : `${height.toFixed(1)} - `}${place}.y / ${scale.toFixed(6)}`;
    const test = (place: string): string => {
        const x = `i32(floor(${place}.x / ${scale.toFixed(6)}))`, y = `i32(floor(${row(place)}))`;
        return `\n    if (((bsStipple[${y} & 31] >> u32(31 - (${x} & 31))) & 1u) == 0u) { discard; }`;
    };
    const entry = /(@fragment\s+fn\s+\w+\()(?:(\w+): \w+)?(\)[^{]*\{)/;
    return `${text.replace(entry, (all, head: string, input: string | undefined, tail: string) =>
        input ? all + test(`${input}.position`) : `${head}@builtin(position) bsPlace: vec4f${tail}${test("bsPlace")}`)}
var<private> bsStipple: array<u32, ${STIPPLE_ROWS}> = array<u32, ${STIPPLE_ROWS}>(${Array.from(rows, row => `${row >>> 0}u`).join(", ")});
`;
}
