/** Depth and stencil values for glReadPixels. Where the renderer takes them from is in tools/opengl-scenes/depth-textures.ts. */

import { afterEach, describe, expect, test } from "bun:test";
import * as GL from "../../src/worker/modules/opengl32/constants";
import { guestDrawableSize } from "../../src/worker/modules/opengl32/drawable";
import { newerContext, resetNewerContexts, RGBA, UNSIGNED_BYTE } from "./helpers/opengl-objects-rig";
import { openGLRig } from "./helpers/opengl-rig";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();
afterEach(resetNewerContexts);

const { GL_DEPTH_COMPONENT: DEPTH, GL_DEPTH_STENCIL: BOTH, GL_STENCIL_INDEX: STENCIL, GL_FLOAT: FLOAT, GL_HALF_FLOAT: HALF, GL_BYTE: BYTE, GL_SHORT: SHORT, GL_UNSIGNED_INT: UINT, GL_UNSIGNED_SHORT: USHORT } = GL;
const { GL_INVALID_ENUM: INVALID_ENUM, GL_INVALID_VALUE: INVALID_VALUE, GL_INVALID_OPERATION: INVALID_OPERATION } = GL;
const PACKED = 0x84FA, WITH_FLOAT = 0x8DAD, DEPTH24 = 0x81A6, DEPTH24_STENCIL8 = 0x88F0, STENCIL8 = 0x8D48, RESULT = 0x5000;

/** What the renderer has at a place: depth and stencil differ in each column and row. */
const valueAt = (x: number, y: number): number => (0x800000 + y * 0x100 + x) * 0x100 + 0xA0 + x;

function setup(r: ReturnType<typeof openGLRig> = newerContext()) {
    const ctx = r.context(), asked: (string | number)[][] = [];
    const answer = async (kind: string, x: number, y: number, width: number, height: number): Promise<Uint8Array> => {
        asked.push([kind, x, y, width, height]);
        return new Uint8Array(Uint32Array.from({ length: width * height }, (_, i) => valueAt(x + i % width, y + Math.floor(i / width))).buffer);
    };
    ctx.executor = {
        readDepth: (x: number, y: number, width: number, height: number) => answer("window", x, y, width, height),
        readTexture: (id: number, index: number, { x, y, width, height }: { x: number; y: number; width: number; height: number }) => answer(`${id}/${index}`, x, y, width, height),
    } as never;
    const flush = (): void => { if (ctx.commands.count) { ctx.commands.reset(); ctx.frame.next(); } };
    ctx.presenter = { flushForReadback: flush } as never;
    const read = async (format: number, type: number, x = 0, y = 0, width = 1, height = 1): Promise<DataView> => {
        r.mem.fill(0xEE, RESULT, RESULT + 64);
        await (r.gl.exports.glReadPixels as (...args: unknown[]) => unknown)({ esp: 0 }, r.mem, [x, y, width, height, format, type, RESULT]);
        return new DataView(r.mem.slice(RESULT, RESULT + 64).buffer);
    };
    return { ...r, ctx, asked, read, flush, error: () => r.call("glGetError") };
}

describe("values of the window", () => {
    test("come in the format and type of the program", async () => {
        const { read, error } = setup(), depth = (0x800000 + 0x203) / 0xFFFFFF, at = async (format: number, type: number): Promise<DataView> => await read(format, type, 3, 2);
        expect((await at(DEPTH, FLOAT)).getFloat32(0, true)).toBe(Math.fround(depth));
        expect((await at(DEPTH, UINT)).getUint32(0, true) >>> 8).toBe(0x800203);
        expect((await at(DEPTH, USHORT)).getUint16(0, true)).toBe(0x8002);
        expect((await at(DEPTH, UNSIGNED_BYTE)).getUint16(0, true)).toBe(0xEE80);
        expect((await at(BOTH, PACKED)).getUint32(0, true)).toBe(0x800203A3);
        const wide = await at(BOTH, WITH_FLOAT);
        expect([wide.getFloat32(0, true), wide.getUint32(4, true)]).toEqual([Math.fround(depth), 0xA3]);
        expect(error()).toBe(0);
    });

    test("have stencil values as whole numbers", async () => {
        const { read, call, error } = setup();
        expect((await read(STENCIL, UNSIGNED_BYTE, 3)).getUint16(0, true)).toBe(0xEEA3);
        expect((await read(STENCIL, BYTE, 3)).getInt8(0)).toBe(0x23);
        for (const type of [SHORT, USHORT]) expect((await read(STENCIL, type, 3)).getUint32(0, true)).toBe(0xEEEE00A3);
        for (const type of [GL.GL_INT, UINT]) expect((await read(STENCIL, type, 3)).getUint32(0, true)).toBe(0xA3);
        expect((await read(STENCIL, FLOAT, 3)).getFloat32(0, true)).toBe(0xA3);
        expect((await read(STENCIL, HALF, 3)).getUint16(0, true)).toBe(0x5918);
        call("glPixelStorei", GL.GL_PACK_ALIGNMENT, 2);
        const rows = await read(STENCIL, UNSIGNED_BYTE, 1, 0, 1, 2);
        expect([0, 1, 2, 3].map(i => rows.getUint8(i))).toEqual([0xA1, 0xEE, 0xA1, 0xEE]);
        expect(error()).toBe(0);
    });

    test("are 0 outside of it", async () => {
        const { read, ctx, asked } = setup(), { width, height } = guestDrawableSize(ctx.drawableDC);
        const found = await read(BOTH, PACKED, width - 1, height - 1, 2, 2);
        expect([0, 4, 8, 12].map(at => found.getUint32(at, true))).toEqual([valueAt(width - 1, height - 1) >>> 0, 0, 0, 0]);
        const below = await read(BOTH, PACKED, -1, 0, 2, 1);
        expect([0, 4].map(at => below.getUint32(at, true))).toEqual([0, valueAt(0, 0)]);
        expect((await read(BOTH, PACKED, width, 0)).getUint32(0, true)).toBe(0);
        expect(asked).toEqual([["window", width - 1, height - 1, 1, 1], ["window", 0, 0, 1, 1]]);
    });

    test("are all there after the third question about the same draws", async () => {
        const { read, ctx, asked, error } = setup(), { width, height } = guestDrawableSize(ctx.drawableDC), all = ["window", 0, 0, width, height];
        const depthAt = async (x: number, y: number): Promise<number> => (await read(BOTH, PACKED, x, y)).getUint32(0, true);
        for (const x of [5, 6, 7, 8]) expect(await depthAt(x, 4)).toBe(valueAt(x, 4));
        expect(asked).toEqual([["window", 5, 4, 1, 1], ["window", 6, 4, 1, 1], all]);
        // The next frame most likely asks as often.
        ctx.commands.alloc(0);
        expect(await depthAt(9, 1)).toBe(valueAt(9, 1));
        ctx.commands.alloc(0);
        expect(await depthAt(3, 1)).toBe(valueAt(3, 1));
        expect([asked.slice(3), error()]).toEqual([[all, ["window", 3, 1, 1, 1]], 0]);
    });

    test("are not kept when something is drawn while they are on their way", async () => {
        const { read, ctx, asked } = setup(), { width, height } = guestDrawableSize(ctx.drawableDC), all = ["window", 0, 0, width, height];
        await read(DEPTH, FLOAT);
        await read(DEPTH, FLOAT);
        const waiting = read(DEPTH, FLOAT);
        ctx.commands.alloc(0);
        await waiting;
        expect([asked[2], ctx.frame.windowDepth]).toEqual([all, null]);
    });

    test("need a size, a format and a type that go together", async () => {
        const { read, error, asked } = setup(), after = async (...args: Parameters<typeof read>): Promise<number[]> => [(await read(...args)).getUint32(0, true), error()];
        expect(await after(DEPTH, FLOAT, 0, 0, -1, 1)).toEqual([0xEEEEEEEE, INVALID_VALUE]);
        expect(await after(DEPTH, PACKED)).toEqual([0xEEEEEEEE, INVALID_OPERATION]);
        expect(await after(BOTH, UINT)).toEqual([0xEEEEEEEE, INVALID_ENUM]);
        expect(await after(STENCIL, GL.GL_UNSIGNED_SHORT_5_6_5)).toEqual([0xEEEEEEEE, INVALID_OPERATION]);
        // Bits have no room for these values here, which is no error of the program.
        expect(await after(STENCIL, GL.GL_BITMAP)).toEqual([0xEEEEEEEE, 0]);
        expect(asked).toEqual([]);
    });

    test("are there in a plain context, one at a time", async () => {
        const r = openGLRig();
        r.makeCurrent(r.call("wglCreateContext", 0xdc));
        const { read, error } = setup(r);
        expect([(await read(DEPTH, UINT)).getUint32(0, true) >>> 8, error()]).toEqual([0x800000, 0]);
        expect([(await read(STENCIL, UNSIGNED_BYTE)).getUint8(0), error()]).toEqual([0xA0, 0]);
        expect([(await read(BOTH, PACKED)).getUint32(0, true), error()]).toEqual([0xEEEEEEEE, INVALID_ENUM]);
    });
});

describe("values of a frame buffer object", () => {
    function withStorage(format: number, point: number) {
        const r = newerContext(), id = r.storage(format, 8, 8);
        r.object();
        r.attachStorage(point, id);
        for (const name of ["glReadBuffer", "glDrawBuffer"]) r.call(name, 0);
        return { ...setup(r), id };
    }

    test("come from its image", async () => {
        const { read, asked, error, id } = withStorage(DEPTH24_STENCIL8, 0x821A);
        expect([(await read(BOTH, PACKED, 7, 5, 2, 1)).getUint32(0, true), error()]).toEqual([valueAt(7, 5), 0]);
        expect([(await read(STENCIL, UNSIGNED_BYTE, 2)).getUint8(0), error()]).toEqual([0xA2, 0]);
        expect(asked).toEqual([[`${-id}/0`, 7, 5, 1, 1], [`${-id}/0`, 2, 0, 1, 1]]);
        await read(RGBA, UNSIGNED_BYTE);
        expect(error()).toBe(INVALID_OPERATION);
    });

    test("are those that it has", async () => {
        for (const [format, point, has, hasNot] of [[DEPTH24, 0x8D00, DEPTH, STENCIL], [STENCIL8, 0x8D20, STENCIL, DEPTH]]) {
            const { read, error } = withStorage(format, point);
            await read(has, UNSIGNED_BYTE);
            expect(error()).toBe(0);
            await read(hasNot, UNSIGNED_BYTE);
            expect(error()).toBe(INVALID_OPERATION);
            await read(BOTH, PACKED);
            expect(error()).toBe(INVALID_OPERATION);
        }
    });
});
