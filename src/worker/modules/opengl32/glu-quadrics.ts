/**
 * The quadrics of GLU: sphere, cylinder and disk as strips, lines or points through glBegin and glEnd, so that a display
 * list keeps them like any other primitive. Angles run clockwise from the y axis, seen from the end of the z axis.
 */

import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { f32ToBits } from "./by-value";
import { GL_LINE_STRIP, GL_POINTS, GL_QUAD_STRIP } from "./constants";

export const GLU_SMOOTH = 100000, GLU_FLAT = 100001, GLU_NONE = 100002;
export const GLU_POINT = 100010, GLU_LINE = 100011, GLU_FILL = 100012, GLU_SILHOUETTE = 100013;
export const GLU_OUTSIDE = 100020, GLU_INSIDE = 100021;

export interface GluQuadric {
    normals: number;
    texture: boolean;
    orientation: number;
    drawStyle: number;
}

export const NEW_QUADRIC: Readonly<GluQuadric> = { normals: GLU_SMOOTH, texture: false, orientation: GLU_OUTSIDE, drawStyle: GLU_FILL };

/** Rows of points around the z axis. A row is a number, so that a face between two rows has one too. */
export interface QuadricSurface {
    readonly slices: number;
    readonly rows: number;
    /** Radians. A whole turn ends in the points that it began with. */
    readonly start: number;
    readonly sweep: number;
    radius(row: number): number;
    height(row: number): number;
    /** The second texture coordinate. Null: both are the place on a disk. */
    readonly texture: ((row: number) => number) | null;
    /** The normal: how much of it leads away from the axis, and how much along it. */
    across(row: number): number;
    along(row: number): number;
    /** What a quadric that is seen from inside turns around. */
    readonly turnsAlong: boolean;
    /** Seen from outside, a quad has the point of the next row first. */
    readonly nextRowFirst: boolean;
    /** Rows that are drawn as lines, all of them and for a silhouette. */
    readonly rings: readonly [first: number, last: number];
    readonly silhouette: readonly number[] | null;
}

/** GLU has room for so many angles. */
const MOST_ANGLES = 239;
const WHOLE_TURN = 2 * Math.PI;

export function sphere(radius: number, slices: number, stacks: number): QuadricSurface | null {
    if (slices < 2 || stacks < 1 || !(radius >= 0)) return null;
    const rows = Math.min(MOST_ANGLES, stacks), angle = (row: number): number => row / rows * Math.PI;
    const sine = (row: number): number => row === rows ? 0 : Math.sin(angle(row)), cosine = (row: number): number => Math.cos(angle(row));
    return {
        slices, rows, start: 0, sweep: WHOLE_TURN, radius: row => radius * sine(row), height: row => radius * cosine(row), texture: row => 1 - row / rows,
        across: sine, along: cosine, turnsAlong: true, nextRowFirst: true, rings: [1, rows - 1], silhouette: null,
    };
}

export function cylinder(base: number, top: number, height: number, slices: number, stacks: number): QuadricSurface | null {
    const side = Math.hypot(base - top, height);
    if (slices < 2 || stacks < 1 || !(base >= 0 && top >= 0 && height >= 0 && side > 0)) return null;
    return {
        slices, rows: stacks, start: 0, sweep: WHOLE_TURN, radius: row => base + (top - base) * row / stacks, height: row => height * row / stacks, texture: row => row / stacks,
        across: () => height / side, along: () => (base - top) / side, turnsAlong: false, nextRowFirst: false, rings: [0, stacks], silhouette: [0, stacks],
    };
}

/** `start` and `sweep` in degrees. */
export function disk(inner: number, outer: number, slices: number, loops: number, start: number, sweep: number): QuadricSurface | null {
    if (slices < 2 || loops < 1 || !(outer > 0 && inner >= 0 && inner <= outer)) return null;
    const whole = Math.abs(sweep) >= 360, from = !whole && sweep < 0 ? start + sweep : start;
    return {
        slices, rows: loops, start: from * Math.PI / 180, sweep: whole ? WHOLE_TURN : Math.abs(sweep) * Math.PI / 180, radius: row => outer + (inner - outer) * row / loops, height: () => 0,
        texture: null, across: () => 0, along: () => 1, turnsAlong: true, nextRowFirst: false, rings: [0, loops], silhouette: [0, loops],
    };
}

/** Arguments of the calls, which take them before they return. @transient(written before every read) */
const position = [0, 0, 0], coordinates = [0, 0], normal = [0, 0, 0], mode = [0], nothing: number[] = [];

/** `gl` has the functions that a program calls. */
export function drawQuadric(
    gl: Readonly<Record<string, ThunkImplementation>>, sysCtx: Parameters<ThunkImplementation>[0], mem: Uint8Array, quadric: GluQuadric, surface: QuadricSurface,
): void {
    const { rows, start, sweep } = surface, slices = Math.min(MOST_ANGLES, surface.slices), isWhole = sweep === WHOLE_TURN;
    const { glBegin, glEnd, glVertex3f, glTexCoord2f, glNormal3f } = gl;
    const inside = quadric.orientation === GLU_INSIDE, turned = inside ? -1 : 1, isDisk = !surface.texture;
    const angle = (slice: number): number => start + (isWhole ? slice % slices : slice) / slices * sweep;
    const sines = new Float64Array(slices + 1), cosines = new Float64Array(slices + 1);
    for (let i = 0; i <= slices; i++) {
        sines[i] = Math.sin(angle(i));
        cosines[i] = Math.cos(angle(i));
    }

    const sendNormal = (row: number, sine: number, cosine: number): void => {
        const across = surface.across(row) * turned;
        normal[0] = f32ToBits(across * sine);
        normal[1] = f32ToBits(across * cosine);
        normal[2] = f32ToBits(surface.along(row) * (surface.turnsAlong ? turned : 1));
        glNormal3f(sysCtx, mem, normal);
    };
    const sendsNormals = quadric.normals !== GLU_NONE && !isDisk;
    const widest = surface.radius(0) * 2;
    const point = (row: number, slice: number, ownNormal: boolean): void => {
        const radius = surface.radius(row), x = radius * sines[slice], y = radius * cosines[slice];
        if (ownNormal) sendNormal(row, sines[slice], cosines[slice]);
        if (quadric.texture) {
            coordinates[0] = f32ToBits(isDisk ? x / widest + 0.5 : 1 - slice / slices);
            coordinates[1] = f32ToBits(isDisk ? y / widest + 0.5 : surface.texture!(row));
            glTexCoord2f(sysCtx, mem, coordinates);
        }
        position[0] = f32ToBits(x);
        position[1] = f32ToBits(y);
        position[2] = f32ToBits(surface.height(row));
        glVertex3f(sysCtx, mem, position);
    };
    const primitive = (what: number, points: () => void): void => {
        mode[0] = what;
        glBegin(sysCtx, mem, mode);
        points();
        glEnd(sysCtx, mem, nothing);
    };

    if (isDisk && quadric.normals !== GLU_NONE) sendNormal(0, 0, 0);
    const lastSlice = isWhole ? slices - 1 : slices;
    if (quadric.drawStyle === GLU_POINT) {
        primitive(GL_POINTS, () => {
            for (let row = 0; row <= rows; row++) for (let slice = 0; slice <= lastSlice; slice++) point(row, slice, sendsNormals);
        });
        return;
    }
    if (quadric.drawStyle === GLU_LINE || quadric.drawStyle === GLU_SILHOUETTE) {
        const outline = quadric.drawStyle === GLU_SILHOUETTE ? surface.silhouette : null, [first, last] = surface.rings;
        const ring = (row: number): void => primitive(GL_LINE_STRIP, () => { for (let slice = 0; slice <= slices; slice++) point(row, slice, sendsNormals); });
        if (outline) outline.forEach(ring);
        else for (let row = first; row <= last; row++) ring(row);
        // The silhouette of a disk has no lines between its slices.
        const step = isDisk && outline ? (isWhole ? 0 : slices) : 1;
        for (let slice = 0; step && slice <= lastSlice; slice += step) primitive(GL_LINE_STRIP, () => { for (let row = 0; row <= rows; row++) point(row, slice, sendsNormals); });
        return;
    }

    const isFlat = sendsNormals && quadric.normals === GLU_FLAT, ownNormals = sendsNormals && !isFlat, nextFirst = surface.nextRowFirst !== inside ? 1 : 0;
    for (let row = 0; row < rows; row++) primitive(GL_QUAD_STRIP, () => {
        for (let slice = 0; slice <= slices; slice++) {
            // A flat quad takes the normal of its last point.
            if (isFlat) {
                const middle = start + ((slice || (isWhole ? slices : 1)) - 0.5) / slices * sweep;
                sendNormal(row + 0.5, Math.sin(middle), Math.cos(middle));
            }
            point(row + nextFirst, slice, ownNormals);
            point(row + 1 - nextFirst, slice, ownNormals);
        }
    });
}
