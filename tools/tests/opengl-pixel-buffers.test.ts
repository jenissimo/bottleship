/** Pixels in buffer objects: which calls take them, what an offset may be, and which calls wait for pixels on their way. */

import { afterEach, describe, expect, test } from "bun:test";
import { openglIcdModule } from "../../src/worker/api/openglicd.api";
import { prepareOpenGL } from "../../src/worker/modules/opengl32/savestate";
import { openGLRig } from "./helpers/opengl-rig";
import { useProcessTestTimeout } from "./helpers/process-test-timeout";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();
useProcessTestTimeout();

const flags = globalThis as { __gl32Contexts?: boolean };
afterEach(() => { delete flags.__gl32Contexts; });

const TEXTURE_2D = 0xDE1, PROXY_2D = 0x8064, PROXY_CUBE = 0x851B, WIDTH = 0x1000, RGBA = 0x1908, RGB = 0x1907, BYTE = 0x1401, SHORT_565 = 0x8363, BITMAP = 0x1A00, COLOR_INDEX = 0x1900;
const ARRAY = 0x8892, ELEMENT = 0x8893, PACK = 0x88EB, UNPACK = 0x88EC, UNIFORM = 0x8A11, COPY_READ = 0x8F36, COPY_WRITE = 0x8F37;
const STREAM = 0x88E0, READ_ONLY = 0x88B8, WRITE_ONLY = 0x88B9, PACK_ALIGNMENT = 0xD05, UNPACK_ALIGNMENT = 0xCF5, UNPACK_ROW_LENGTH = 0xCF2, UNPACK_SKIP_ROWS = 0xCF3;
const INVALID_ENUM = 0x500, INVALID_OPERATION = 0x502, DXT1 = 0x83F0, COMPILE = 0x1300, OUT = 0x300, ATTRIBUTES = 0x380, DATA = 0x1000;

const count = (length: number, first = 1): Uint8Array => Uint8Array.from({ length }, (_, i) => first + i);

function setup() {
    const rig = openGLRig(openglIcdModule.functions.map(({ name }) => name)), { call, mem, view } = rig;
    flags.__gl32Contexts = true;
    rig.makeCurrent(call("wglCreateContext", 0xdc));
    mem.set(new Uint8Array(Uint32Array.of(0x2091, 3, 0x2092, 2, 0x9126, 2, 0).buffer), ATTRIBUTES);
    rig.makeCurrent(call("wglCreateContextAttribsARB", 0xdc, 0, ATTRIBUTES));
    const ctx = rig.context(), reads: ((pixels: Uint8Array | null) => void)[] = [];
    const read = () => new Promise(resolve => { reads.push(resolve); });
    ctx.executor = { setDrawableSize() {}, getDrawableSize: () => [40, 30], hasPendingPresentation: () => false, executeFrame: () => true, readPixels: read, readTexture: read } as never;
    call("glPixelStorei", PACK_ALIGNMENT, 1);
    call("glPixelStorei", UNPACK_ALIGNMENT, 1);
    /** A buffer with these bytes, bound at a target. */
    const buffer = (target: number, name: number, bytes: Uint8Array): number => {
        mem.set(bytes, DATA);
        call("glBindBuffer", target, name);
        call("glBufferData", target, bytes.length, DATA, STREAM);
        return ctx.objects.buffers.get(name)!.address;
    };
    const image = (format: number, type: number, width: number, height: number, pointer: number): number =>
        call("glTexImage2D", TEXTURE_2D, 0, RGBA, width, height, 0, format, type, pointer);
    /** The call as the program sees it: a promise while it waits. */
    const start = (name: string, ...args: number[]): unknown => (rig.gl.exports[name] as (...args: unknown[]) => unknown)({ esp: 0 }, mem, args);
    return {
        ...rig, ctx, reads, buffer, image, start, error: () => call("glGetError"), value: (at = OUT) => view.getUint32(at, true), bytes: (at: number, length: number) => [...mem.subarray(at, at + length)],
        texels: () => { const found = ctx.textures.get(ctx.textureUnits[0].bound[0]) ?? [...ctx.textures.values()].at(-1)!; return [...found.images[0]!.data!]; },
    };
}

/** Whether a promise is still open once everything that can happen has. */
async function isOpen(promise: unknown): Promise<boolean> {
    const open = {};
    return await Promise.race([promise, new Promise(resolve => setTimeout(resolve, 0, open))]) === open;
}

describe("pixels from a buffer", () => {
    test("begin at the offset, 0 as well, with the unpack state", () => {
        const { call, buffer, image, texels, error } = setup();
        buffer(UNPACK, 1, count(64));
        image(RGBA, BYTE, 2, 1, 0);
        expect(texels()).toEqual([...count(8)]);
        image(RGBA, BYTE, 1, 1, 5);
        expect(texels()).toEqual([6, 7, 8, 9]);
        call("glPixelStorei", UNPACK_ROW_LENGTH, 3);
        call("glPixelStorei", UNPACK_SKIP_ROWS, 1);
        image(RGBA, BYTE, 1, 2, 8);
        expect(texels()).toEqual([21, 22, 23, 24, 33, 34, 35, 36]);
        call("glTexSubImage2D", TEXTURE_2D, 0, 0, 1, 1, 1, RGB, BYTE, 0);
        expect([texels(), error()]).toEqual([[21, 22, 23, 24, 10, 11, 12, 255], 0]);
    });

    test("have a size in formats that no image keeps as well", () => {
        const { buffer, image, error } = setup(), RGBA_INTEGER = 0x8D99, RED_INTEGER = 0x8D94;
        buffer(UNPACK, 1, count(8));
        for (const [format, width, wanted] of [[RGBA_INTEGER, 2, 0], [RGBA_INTEGER, 3, INVALID_OPERATION], [RED_INTEGER, 8, 0], [RED_INTEGER, 9, INVALID_OPERATION]]) {
            image(format, BYTE, width, 1, 0);
            expect(error()).toBe(wanted);
        }
    });

    test("end inside the buffer, begin at a whole number, and leave a mapped buffer alone", () => {
        const { call, buffer, image, texels, error } = setup(), after = (...args: Parameters<typeof image>): number => { image(...args); return error(); };
        buffer(UNPACK, 1, count(16));
        image(RGBA, BYTE, 1, 1, 0);
        expect([after(RGBA, BYTE, 2, 2, 0), after(RGBA, BYTE, 2, 2, 1), after(RGBA, BYTE, 1, 1, 13), after(RGB, SHORT_565, 1, 1, 14), after(RGB, SHORT_565, 1, 1, 13)])
            .toEqual([0, INVALID_OPERATION, INVALID_OPERATION, 0, INVALID_OPERATION]);
        call("glMapBuffer", UNPACK, WRITE_ONLY);
        expect(after(RGBA, BYTE, 1, 1, 0)).toBe(INVALID_OPERATION);
        call("glUnmapBuffer", UNPACK);
        image(RGBA, BYTE, 1, 1, 12);
        expect([texels(), error()]).toEqual([[13, 14, 15, 16], 0]);
        // The call has an error of its own.
        expect(after(RGBA, 0x1234, 1, 1, 999)).toBe(INVALID_ENUM);
        // Without a buffer the pointer is one again.
        call("glBindBuffer", UNPACK, 0);
        image(RGBA, BYTE, 1, 1, DATA + 1);
        expect(texels()).toEqual([2, 3, 4, 5]);
    });

    test("are blocks, bitmaps and tables, too", () => {
        const { call, buffer, ctx, error, bytes } = setup();
        buffer(UNPACK, 1, count(160));
        call("glCompressedTexImage2D", TEXTURE_2D, 0, DXT1, 4, 4, 0, 8, 3);
        call("glGetCompressedTexImage", TEXTURE_2D, 0, OUT);
        expect(bytes(OUT, 8)).toEqual([...count(8, 4)]);
        call("glCompressedTexSubImage2D", TEXTURE_2D, 0, 0, 0, 4, 4, DXT1, 8, 153);
        expect(error()).toBe(INVALID_OPERATION);
        call("glCompressedTexSubImage2D", TEXTURE_2D, 0, 0, 0, 4, 4, DXT1, 8, 152);
        call("glGetCompressedTexImage", TEXTURE_2D, 0, OUT);
        expect([bytes(OUT, 8), error()]).toEqual([[...count(8, 153)], 0]);
        call("glPolygonStipple", 32);
        expect(error()).toBe(0);
        call("glPolygonStipple", 33);
        expect(error()).toBe(INVALID_OPERATION);
        buffer(UNPACK, 1, new Uint8Array(Float32Array.of(9, 0.25, 0.5).buffer));
        call("glPixelMapfv", 0x0C76, 2, 4);
        expect([[...ctx.pixelMaps[6]], error()]).toEqual([[0.25, 0.5], 0]);
        call("glPixelMapfv", 0x0C76, 2, 2);
        expect(error()).toBe(INVALID_OPERATION);
        call("glBindBuffer", PACK, 2);
        call("glBufferData", PACK, 12, 0, STREAM);
        call("glGetPixelMapfv", 0x0C76, 4);
        expect([bytes(ctx.objects.buffers.get(2)!.address, 12), error()]).toEqual([[0, 0, 0, 0, ...new Uint8Array(Float32Array.of(0.25, 0.5).buffer)], 0]);
        call("glBitmap", 8, 12, 0, 0, 0, 0, 0);
        expect(error()).toBe(0);
        call("glDrawPixels", 8, 13, COLOR_INDEX, BITMAP, 0);
        expect(error()).toBe(INVALID_OPERATION);
    });

    test("go into a display list, which does not ask for the buffer again", () => {
        const { call, mem, buffer, image, texels, error, value } = setup(), address = buffer(UNPACK, 1, count(16));
        image(RGBA, BYTE, 1, 1, 0);
        call("glNewList", 5, COMPILE);
        image(RGBA, BYTE, 1, 1, 8);
        // No question about the pixels, so it is answered at once.
        for (const target of [PROXY_2D, PROXY_CUBE]) {
            call("glTexImage2D", target, 0, RGBA, 64, 64, 0, RGBA, BYTE, 12345);
            call("glGetTexLevelParameteriv", target, 0, WIDTH, OUT);
            expect([value(), error()]).toEqual([64, 0]);
            call("glTexImage2D", target, 0, RGBA, 0, 0, 0, RGBA, BYTE, 0);
        }
        call("glEndList");
        expect(texels()).toEqual([1, 2, 3, 4]);
        mem.fill(99, address, address + 16);
        call("glCallList", 5);
        expect([texels(), error()]).toEqual([[9, 10, 11, 12], 0]);
        call("glBindBuffer", UNPACK, 0);
        call("glCallList", 5);
        expect([texels(), error()]).toEqual([[9, 10, 11, 12], 0]);
    });
});

describe("pixels into a buffer", () => {
    const setupRead = () => {
        const r = setup(), address = r.buffer(PACK, 1, new Uint8Array(16));
        const read = (offset = 4) => r.start("glReadPixels", 0, 0, 1, 1, RGBA, BYTE, offset);
        return { ...r, address, read, land: (...bytes: number[]) => r.reads.shift()!(Uint8Array.from(bytes)), content: () => r.bytes(address, 16) };
    };

    test("come while the program goes on, and the call that looks at them waits", async () => {
        const { read, land, start, address, content, ctx, call, error } = setupRead(), { version } = ctx.objects.buffers.get(1)!;
        expect(read()).toBe(0);
        call("glBindBuffer", PACK, 0);
        call("glBindBuffer", UNPACK, 2);
        expect(call("glBufferData", UNPACK, 4, 0, STREAM)).toBe(0);
        call("glBindBuffer", PACK, 1);
        const mapped = start("glMapBuffer", PACK, READ_ONLY);
        expect(await isOpen(mapped)).toBe(true);
        land(1, 2, 3, 4);
        expect([await mapped, content().slice(3, 9), error()]).toEqual([address, [0, 1, 2, 3, 4, 0], 0]);
        expect([ctx.objects.landing.size, ctx.objects.buffers.get(1)!.version > version]).toEqual([0, true]);
    });

    test("are awaited by everything that reads, writes, frees or draws from the buffer", async () => {
        const waiting: Readonly<Record<string, readonly number[]>> = {
            glBufferData: [PACK, 16, 0, STREAM], glBufferSubData: [PACK, 0, 16, DATA], glGetBufferSubData: [PACK, 0, 16, OUT], glMapBufferRange: [PACK, 0, 8, 1],
            glCopyBufferSubData: [PACK, COPY_WRITE, 0, 0, 16], glDeleteBuffers: [1, DATA], wglDeleteContext: [2],
            glReadPixels: [0, 0, 1, 1, RGBA, BYTE, 0], glGetPolygonStipple: [0], glBindBufferBase: [UNIFORM, 0, 1], glBindBufferRange: [UNIFORM, 0, 1, 0, 16],
        };
        for (const [name, args] of Object.entries(waiting)) {
            const { read, land, start, view } = setupRead();
            view.setUint32(DATA, 1, true);
            read();
            const waits = start(name, ...args);
            expect([name, await isOpen(waits)]).toEqual([name, true]);
            land(1, 2, 3, 4);
            expect([name, await isOpen(waits)]).toEqual([name, false]);
        }
        for (const target of [ARRAY, ELEMENT, UNIFORM, COPY_READ]) {
            const { read, land, start } = setupRead();
            read();
            const waits = start("glBindBuffer", target, 1);
            expect(await isOpen(waits)).toBe(true);
            land(1, 2, 3, 4);
            expect(await waits).toBe(0);
        }
    });

    test("in the order of the calls", async () => {
        const { read, land, start, buffer, content, mem, call, texels, reads } = setupRead();
        read();
        mem.set([7, 7, 7, 7], DATA);
        const changed = start("glBufferSubData", PACK, 6, 4, DATA) as Promise<number>;
        land(1, 2, 3, 4);
        await changed;
        expect(content().slice(4, 10)).toEqual([1, 2, 7, 7, 7, 7]);
        read(0);
        const second = start("glReadPixels", 0, 0, 1, 1, RGBA, BYTE, 2) as Promise<number>;
        expect(reads.length).toBe(1);
        land(10, 11, 12, 13);
        expect([await second, reads.length]).toEqual([0, 1]);
        // From the same buffer into a texture.
        call("glBindBuffer", UNPACK, 1);
        const upload = start("glTexImage2D", TEXTURE_2D, 0, RGBA, 1, 1, 0, RGBA, BYTE, 0) as Promise<number>;
        land(20, 21, 22, 23);
        await upload;
        expect(texels()).toEqual([10, 11, 20, 21]);
        buffer(UNPACK, 3, count(4));
        expect(start("glTexImage2D", TEXTURE_2D, 0, RGBA, 1, 1, 0, RGBA, BYTE, 0)).toBe(0);
    });

    test("hold up a program whose draws could read the buffer", async () => {
        const { read, land, call, content } = setupRead();
        call("glBindBuffer", ARRAY, 1);
        call("glVertexAttribPointer", 3, 4, BYTE, 1, 0, 0);
        call("glBindBuffer", ARRAY, 0);
        const waits = read();
        expect(await isOpen(waits)).toBe(true);
        land(1, 2, 3, 4);
        expect([await waits, content().slice(4, 8)]).toEqual([0, [1, 2, 3, 4]]);
    });

    test("that do not come leave the buffer usable", async () => {
        const { ctx, call, start, error, address } = setupRead();
        ctx.executor = { ...ctx.executor, readPixels: async () => { throw new Error("device lost"); } } as never;
        expect(call("glReadPixels", 0, 0, 1, 1, RGBA, BYTE, 0)).toBe(0);
        expect([await start("glMapBuffer", PACK, READ_ONLY), error()]).toEqual([address, 0]);
    });

    test("are in the buffer before a state is saved", async () => {
        const { ctx, read, reads, land, content } = setupRead();
        read();
        const prepared = prepareOpenGL(ctx);
        expect([await isOpen(prepared), reads.length]).toEqual([true, 1]);
        land(1, 2, 3, 4);
        // Next come the pixels of the window.
        expect([await isOpen(prepared), reads.length, content().slice(4, 8)]).toEqual([true, 1, [1, 2, 3, 4]]);
        reads[0](null);
        await prepared;
    });

    test("have to fit", () => {
        const { call, error, reads } = setupRead(), after = (...args: number[]): number => { call("glReadPixels", 0, 0, ...args); return error(); };
        expect([after(2, 2, RGBA, BYTE, 1), after(1, 1, RGB, SHORT_565, 1)]).toEqual([INVALID_OPERATION, INVALID_OPERATION]);
        call("glMapBuffer", PACK, READ_ONLY);
        expect([after(1, 1, RGBA, BYTE, 0), reads.length]).toEqual([INVALID_OPERATION, 0]);
    });

    test("of a texture are those of the call, whatever the program changes meanwhile", async () => {
        const { ctx, call, land, start, image, content, texels, mem, bytes } = setupRead();
        call("glBindTexture", TEXTURE_2D, 6);
        mem.set(count(5), DATA);
        image(RGBA, BYTE, 1, 1, DATA);
        call("glGetTexImage", TEXTURE_2D, 0, RGBA, BYTE, 12);
        expect(content().slice(11)).toEqual([0, 1, 2, 3, 4]);
        const get = async (meanwhile: () => void) => {
            ctx.textures.get(6)!.images[0]!.data = null;
            call("glGetTexImage", TEXTURE_2D, 0, RGBA, BYTE, 0);
            meanwhile();
            await start("glGetBufferSubData", PACK, 0, 4, OUT);
            return bytes(OUT, 4);
        };
        expect(await get(() => {
            image(RGBA, BYTE, 1, 1, DATA + 1);
            call("glBindTexture", TEXTURE_2D, 0);
            land(9, 8, 7, 6);
        })).toEqual([9, 8, 7, 6]);
        call("glBindTexture", TEXTURE_2D, 6);
        expect(texels()).toEqual([2, 3, 4, 5]);
        // Nothing changed, so the next call needs no renderer.
        expect(await get(() => land(5, 5, 5, 5))).toEqual([5, 5, 5, 5]);
        expect(texels()).toEqual([5, 5, 5, 5]);
        // A draw into the image may be on its way.
        expect(await get(() => { ctx.commands.count = 1; land(4, 4, 4, 4); })).toEqual([4, 4, 4, 4]);
        expect(ctx.textures.get(6)!.images[0]!.data).toBeNull();
    });
});
