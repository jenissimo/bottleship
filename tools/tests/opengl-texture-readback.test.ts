import {expect, test} from 'bun:test';
import {Mem} from '../../src/worker/core/memory/mem-accessor';
import {createTextureExports} from '../../src/worker/modules/opengl32/texture';
import {createStateExports} from '../../src/worker/modules/opengl32/state';
import {
    createTextureUnit, GLCommandStream, GLDrawCommandType, CMD_I32,
    CI_TYPE, CI_COPY_TEX_ID, CI_COPY_TEX_REPLACING, CI_COPY_TEX_FORMAT,
    CI_COPY_TEX_X, CI_COPY_TEX_Y, CI_COPY_TEX_W, CI_COPY_TEX_H,
    CI_COPY_TEX_DST_X, CI_COPY_TEX_DST_Y, CI_COPY_TEX_TEX_W, CI_COPY_TEX_TEX_H,
    type OpenGLContext,
} from '../../src/worker/modules/opengl32/context';
import {
    GL_TEXTURE_2D, GL_RGBA, GL_RGB, GL_BGRA, GL_RED, GL_GREEN, GL_BLUE, GL_ALPHA, GL_UNSIGNED_BYTE,
    GL_INVALID_ENUM, GL_INVALID_VALUE, GL_LUMINANCE, GL_COMPRESSED_RGBA_S3TC_DXT1_EXT, GL_PACK_ALIGNMENT, GL_PACK_ROW_LENGTH,
    GL_PACK_SKIP_ROWS, GL_PACK_SKIP_PIXELS,
} from '../../src/worker/modules/opengl32/constants';

function fixture() {
    const mem = new Uint8Array(0x8000);
    Mem.bind(() => mem);
    const ctx = {
        process: {getCurrentMemory: () => mem}, textures: new Map(), commands: new GLCommandStream(),
        textureUnits: [createTextureUnit(), createTextureUnit()], activeTextureUnit: 0,
        unpackAlignment: 4, unpackRowLength: 0, unpackSkipPixels: 0, unpackSkipRows: 0,
        packAlignment: 4, packRowLength: 0, packSkipPixels: 0, packSkipRows: 0,
        frameSnapshot: {texUploads: 0}, error: 0,
    } as unknown as OpenGLContext;
    const exports = {...createStateExports(ctx), ...createTextureExports(ctx)};
    const call = (name: string, ...args: number[]) => exports[name](null as never, mem, args);
    const upload = (id: number, width: number, height: number, pixels: number[]) => {
        mem.set(pixels, 0x1000);
        call('glBindTexture', GL_TEXTURE_2D, id);
        call('glTexImage2D', GL_TEXTURE_2D, 0, GL_RGBA, width, height, 0, GL_RGBA, GL_UNSIGNED_BYTE, 0x1000);
    };
    const read = (format = GL_RGBA, dst = 0x2000, level = 0, type = GL_UNSIGNED_BYTE) =>
        call('glGetTexImage', GL_TEXTURE_2D, level, format, type, dst);
    return {ctx, mem, call, upload, read};
}

test('glReadPixels flushes queued commands before sampling the colour buffer', async () => {
    const {ctx, mem, call} = fixture();
    const order: string[] = [];
    ctx.presenter = { flushForReadback: () => { order.push('flush'); } };
    ctx.executor = {
        readPixels: async () => {
            order.push('read');
            return Uint8Array.of(10, 20, 30, 255);
        },
    } as unknown as OpenGLContext['executor'];
    await call('glReadPixels', 0, 0, 1, 1, GL_RGBA, GL_UNSIGNED_BYTE, 0x2000);
    expect(order).toEqual(['flush', 'read']);
    expect([...mem.subarray(0x2000, 0x2004)]).toEqual([10, 20, 30, 255]);
});

test('glReadPixels packs individual color channels without touching skipped bytes or row padding', async () => {
    const {ctx, mem, call} = fixture();
    ctx.executor = {
        readPixels: async () => Uint8Array.of(10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 160),
    } as unknown as OpenGLContext['executor'];
    call('glPixelStorei', GL_PACK_ROW_LENGTH, 5);
    call('glPixelStorei', GL_PACK_SKIP_ROWS, 1);
    call('glPixelStorei', GL_PACK_SKIP_PIXELS, 1);
    const dst = 0x2000;
    for (const [channel, format] of [GL_RED, GL_GREEN, GL_BLUE, GL_ALPHA].entries()) {
        mem.fill(0xa5, dst, dst + 24);
        await call('glReadPixels', 0, 0, 2, 2, format, GL_UNSIGNED_BYTE, dst);
        const expected = new Uint8Array(24).fill(0xa5);
        expected.set([10 + channel * 10, 50 + channel * 10], 9);
        expected.set([90 + channel * 10, 130 + channel * 10], 17);
        expect(mem.subarray(dst, dst + 24)).toEqual(expected);
    }
});

test('atlas read-modify-upload preserves every unmodified texel and reads active/default binding', () => {
    const {ctx, mem, call, upload, read} = fixture();
    const original = [10,20,30,40, 50,60,70,80, 90,100,110,120, 130,140,150,160];
    upload(1, 2, 2, original);
    read();
    expect(Array.from(mem.subarray(0x2000, 0x2010))).toEqual(original);
    mem.set([1,2,3,4], 0x2004);
    call('glTexImage2D', GL_TEXTURE_2D, 0, GL_RGBA, 2, 2, 0, GL_RGBA, GL_UNSIGNED_BYTE, 0x2000);
    read(GL_RGBA, 0x3000);
    expect(Array.from(mem.subarray(0x3000, 0x3010))).toEqual([10,20,30,40, 1,2,3,4, 90,100,110,120, 130,140,150,160]);
    ctx.activeTextureUnit = 1;
    upload(0, 1, 1, [5,6,7,8]);
    read();
    expect(Array.from(mem.subarray(0x2000, 0x2004))).toEqual([5,6,7,8]);
    ctx.activeTextureUnit = 0;
    read();
    expect(Array.from(mem.subarray(0x2000, 0x2004))).toEqual([10,20,30,40]);
});

test('RGB/BGRA pack rows retain padding and obey row length and skips', () => {
    const {mem, call, upload, read} = fixture();
    upload(1, 1, 2, [10,20,30,40, 50,60,70,80]);
    mem.fill(0xa5, 0x2000, 0x2100);
    read(GL_RGB);
    expect(Array.from(mem.subarray(0x2000, 0x2008))).toEqual([10,20,30,0xa5, 50,60,70,0xa5]);
    call('glPixelStorei', GL_PACK_ROW_LENGTH, 3);
    call('glPixelStorei', GL_PACK_SKIP_ROWS, 1);
    call('glPixelStorei', GL_PACK_SKIP_PIXELS, 1);
    mem.fill(0xa5, 0x2000, 0x2100);
    read(GL_BGRA);
    expect(Array.from(mem.subarray(0x2010, 0x2014))).toEqual([30,20,10,40]);
    expect(Array.from(mem.subarray(0x201c, 0x2020))).toEqual([70,60,50,80]);
    expect(mem[0x200f]).toBe(0xa5);
    expect(mem[0x2014]).toBe(0xa5);
    expect(mem[0x2020]).toBe(0xa5);
});

test('invalid arguments and undefined mip levels leave destination unchanged', () => {
    const {ctx, mem, call, upload, read} = fixture();
    upload(1, 1, 1, [10,20,30,40]);
    mem.fill(0xa5, 0x2000, 0x2010);
    read(GL_RGBA, 0x2000, -1);
    expect(ctx.error).toBe(GL_INVALID_VALUE);
    read(GL_RGBA, 0x2000, 0, 0xffff);
    expect(ctx.error).toBe(GL_INVALID_ENUM);
    read(GL_RGBA, 0x2000, 1);
    expect(Array.from(mem.subarray(0x2000, 0x2010))).toEqual(new Array(16).fill(0xa5));
    call('glPixelStorei', GL_PACK_ALIGNMENT, 3);
    expect(ctx.error).toBe(GL_INVALID_VALUE);
    expect(ctx.packAlignment).toBe(4);
    call('glPixelStorei', GL_PACK_SKIP_ROWS, -1);
    expect(ctx.packSkipRows).toBe(0);
});

test('glCopyTexImage2D and glCopyTexSubImage2D copy the framebuffer through the readback path', async () => {
    const {ctx, mem, call, upload, read} = fixture();
    const order: string[] = [];
    ctx.presenter = { flushForReadback: () => { order.push('flush'); } } as unknown as OpenGLContext['presenter'];
    ctx.executor = {
        getDrawableSize: () => [16, 16],
        readPixels: async (x: number, y: number, w: number, h: number) => {
            order.push(`read ${x},${y} ${w}x${h}`);
            return Uint8Array.from({length: w * h * 4}, (_, i) => 200 + i);
        },
    } as unknown as OpenGLContext['executor'];
    call('glBindTexture', GL_TEXTURE_2D, 3);
    await call('glCopyTexImage2D', GL_TEXTURE_2D, 0, GL_RGBA, 4, 5, 2, 1, 0);
    expect(order).toEqual(['flush', 'read 4,5 2x1']);
    read(GL_RGBA, 0x2000);
    expect(Array.from(mem.subarray(0x2000, 0x2008))).toEqual([200, 201, 202, 203, 204, 205, 206, 207]);

    upload(4, 2, 2, [1,2,3,4, 5,6,7,8, 9,10,11,12, 13,14,15,16]);
    await call('glCopyTexSubImage2D', GL_TEXTURE_2D, 0, 1, 1, 0, 0, 1, 1);
    read(GL_RGBA, 0x3000);
    expect(Array.from(mem.subarray(0x3000, 0x3010))).toEqual([1,2,3,4, 5,6,7,8, 9,10,11,12, 200,201,202,203]);

    ctx.error = 0;
    await call('glCopyTexSubImage2D', GL_TEXTURE_2D, 0, 2, 2, 0, 0, 1, 1);
    expect(ctx.error).toBe(GL_INVALID_VALUE);
});

function framebufferMock(size: number) {
    const requests: string[] = [];
    const executor = {
        getDrawableSize: () => [size, size],
        readPixels: async (x: number, y: number, w: number, h: number) => {
            requests.push(`${x},${y} ${w}x${h}`);
            if (x < 0 || y < 0 || x + w > size || y + h > size) return null;
            const out = new Uint8Array(w * h * 4);
            for (let row = 0; row < h; row++) {
                for (let col = 0; col < w; col++) out.set([x + col + 1, y + row + 1, 50, 255], (row * w + col) * 4);
            }
            return out;
        },
    } as unknown as OpenGLContext['executor'];
    return {executor, requests};
}

test('glCopyTexImage2D clips a partly outside source and offsets the valid pixels', async () => {
    const {ctx, call, upload, read, mem} = fixture();
    const {executor, requests} = framebufferMock(8);
    ctx.executor = executor;
    upload(5, 2, 2, new Array(16).fill(9));
    call('glBindTexture', GL_TEXTURE_2D, 5);
    await call('glCopyTexImage2D', GL_TEXTURE_2D, 0, GL_RGBA, -1, 0, 4, 2, 0);
    expect(requests).toEqual(['0,0 3x2']);
    expect(ctx.error).toBe(0);
    expect(ctx.textures.get(5)!.width).toBe(4);
    expect(ctx.textures.get(5)!.height).toBe(2);
    read(GL_RGBA, 0x2000);
    const texels = Array.from({length: 8}, (_, i) => Array.from(mem.subarray(0x2000 + i * 4, 0x2004 + i * 4)));
    expect(texels[0]).toEqual([0, 0, 0, 0]);
    expect(texels.slice(1, 4)).toEqual([[1, 1, 50, 255], [2, 1, 50, 255], [3, 1, 50, 255]]);
    expect(texels[4]).toEqual([0, 0, 0, 0]);
    expect(texels.slice(5, 8)).toEqual([[1, 2, 50, 255], [2, 2, 50, 255], [3, 2, 50, 255]]);
});

test('glCopyTexImage2D past the far and top edges keeps the in-bounds corner', async () => {
    const {ctx, call, read, mem} = fixture();
    const {executor, requests} = framebufferMock(8);
    ctx.executor = executor;
    call('glBindTexture', GL_TEXTURE_2D, 6);
    await call('glCopyTexImage2D', GL_TEXTURE_2D, 0, GL_RGBA, 6, 6, 4, 4, 0);
    expect(requests).toEqual(['6,6 2x2']);
    read(GL_RGBA, 0x2000);
    expect(Array.from(mem.subarray(0x2000, 0x2004))).toEqual([7, 7, 50, 255]);
    expect(Array.from(mem.subarray(0x2000 + (1 * 4 + 1) * 4, 0x2000 + (1 * 4 + 1) * 4 + 4))).toEqual([8, 8, 50, 255]);
    expect(Array.from(mem.subarray(0x2000 + (2 * 4 + 2) * 4, 0x2000 + (2 * 4 + 2) * 4 + 4))).toEqual([0, 0, 0, 0]);
});

test('glCopyTexSubImage2D with a partly outside source updates only the valid pixels', async () => {
    const {ctx, call, upload, read, mem} = fixture();
    const {executor, requests} = framebufferMock(8);
    ctx.executor = executor;
    upload(7, 4, 1, new Array(16).fill(9));
    await call('glCopyTexSubImage2D', GL_TEXTURE_2D, 0, 0, 0, -2, 0, 4, 1);
    expect(requests).toEqual(['0,0 2x1']);
    read(GL_RGBA, 0x2000);
    expect(Array.from(mem.subarray(0x2000, 0x2010))).toEqual([9,9,9,9, 9,9,9,9, 1,1,50,255, 2,1,50,255]);
    await call('glCopyTexSubImage2D', GL_TEXTURE_2D, 0, 0, 0, -10, 0, 4, 1);
    read(GL_RGBA, 0x2000);
    expect(Array.from(mem.subarray(0x2000, 0x2010))).toEqual([9,9,9,9, 9,9,9,9, 1,1,50,255, 2,1,50,255]);
    expect(ctx.error).toBe(0);
});

test('glCopyTexImage2D rejects an unknown internal format before touching the texture', async () => {
    const {ctx, call, upload, read, mem} = fixture();
    const {executor, requests} = framebufferMock(8);
    ctx.executor = executor;
    upload(8, 2, 2, new Array(16).fill(9));
    call('glBindTexture', GL_TEXTURE_2D, 8);
    for (const format of [0x1234, GL_COMPRESSED_RGBA_S3TC_DXT1_EXT]) {
        ctx.error = 0;
        await call('glCopyTexImage2D', GL_TEXTURE_2D, 0, format, 0, 0, 4, 4, 0);
        expect(ctx.error).toBe(GL_INVALID_ENUM);
    }
    expect(requests).toEqual([]);
    expect(ctx.textures.get(8)!.width).toBe(2);
    read(GL_RGBA, 0x2000);
    expect(Array.from(mem.subarray(0x2000, 0x2010))).toEqual(new Array(16).fill(9));
    ctx.error = 0;
    await call('glCopyTexImage2D', GL_TEXTURE_2D, 0, GL_LUMINANCE, 0, 0, 1, 1, 0);
    expect(ctx.error).toBe(0);
    expect(ctx.textures.get(8)!.internalFormat).toBe(GL_LUMINANCE);
});

test('a zero-sized glCopyTexImage2D replaces the level with an empty texture', async () => {
    const {ctx, call, upload} = fixture();
    const {executor, requests} = framebufferMock(8);
    ctx.executor = executor;
    upload(9, 2, 2, new Array(16).fill(9));
    call('glBindTexture', GL_TEXTURE_2D, 9);
    for (const [w, h] of [[0, 3], [3, 0], [0, 0]]) {
        upload(9, 2, 2, new Array(16).fill(9));
        await call('glCopyTexImage2D', GL_TEXTURE_2D, 0, GL_RGBA, 0, 0, w, h, 0);
        const texture = ctx.textures.get(9)!;
        expect([texture.width, texture.height, texture.data?.length ?? 0]).toEqual([w, h, 0]);
    }
    expect(requests).toEqual([]);
    expect(ctx.error).toBe(0);
});

test('glTexSubImage2D into a smaller mip level leaves the base image untouched', () => {
    const {mem, call, upload, read} = fixture();
    const base = Array.from({length: 16 * 4}, (_, i) => (i * 7) & 0xff);
    upload(3, 4, 4, base);
    mem.set([255, 255, 255, 255, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], 0x1800);
    call('glTexImage2D', GL_TEXTURE_2D, 1, GL_RGBA, 2, 2, 0, GL_RGBA, GL_UNSIGNED_BYTE, 0);
    call('glTexSubImage2D', GL_TEXTURE_2D, 1, 0, 0, 2, 2, GL_RGBA, GL_UNSIGNED_BYTE, 0x1800);
    call('glTexSubImage2D', GL_TEXTURE_2D, 2, 0, 0, 1, 1, GL_RGBA, GL_UNSIGNED_BYTE, 0x1800);
    read();
    expect(Array.from(mem.subarray(0x2000, 0x2040))).toEqual(base);
    call('glTexSubImage2D', GL_TEXTURE_2D, 0, 1, 1, 1, 1, GL_RGBA, GL_UNSIGNED_BYTE, 0x1800);
    read();
    expect(Array.from(mem.subarray(0x2014, 0x2018))).toEqual([255, 255, 255, 255]);
});

test('glCopyTexImage2D and glCopyTexSubImage2D enqueue GPU copy commands without CPU readback when supported', () => {
    const {ctx, call} = fixture();
    let flushes = 0;
    let reads = 0;
    ctx.commands = new GLCommandStream();
    ctx.presenter = { flushForReadback: () => { flushes++; } } as unknown as OpenGLContext['presenter'];
    ctx.executor = {
        gpuCopies: new WeakSet(),
        getDrawableSize: () => [640, 480],
        readPixels: async () => { reads++; return null; },
    } as unknown as OpenGLContext['executor'];

    call('glBindTexture', GL_TEXTURE_2D, 11);
    const r1 = call('glCopyTexImage2D', GL_TEXTURE_2D, 0, GL_RGB, 10, 20, 128, 64, 0);
    const r2 = call('glCopyTexSubImage2D', GL_TEXTURE_2D, 0, 4, 8, 30, 40, 32, 16);
    expect(r1).toBe(0);
    expect(r2).toBe(0);
    expect(flushes).toBe(0);
    expect(reads).toBe(0);
    expect(ctx.commands.count).toBe(2);
    const I = ctx.commands.i32;
    expect(I[CI_TYPE]).toBe(GLDrawCommandType.COPY_TEX_IMAGE);
    expect(I[CI_COPY_TEX_ID]).toBe(11);
    expect(I[CI_COPY_TEX_REPLACING]).toBe(1);
    expect(I[CI_COPY_TEX_FORMAT]).toBe(GL_RGB);
    expect([I[CI_COPY_TEX_X], I[CI_COPY_TEX_Y], I[CI_COPY_TEX_W], I[CI_COPY_TEX_H]]).toEqual([10, 20, 128, 64]);
    expect([I[CI_COPY_TEX_TEX_W], I[CI_COPY_TEX_TEX_H]]).toEqual([128, 64]);

    const o = CMD_I32;
    expect(I[o + CI_TYPE]).toBe(GLDrawCommandType.COPY_TEX_IMAGE);
    expect(I[o + CI_COPY_TEX_ID]).toBe(11);
    expect(I[o + CI_COPY_TEX_REPLACING]).toBe(0);
    expect(I[o + CI_COPY_TEX_FORMAT]).toBe(GL_RGB);
    expect([I[o + CI_COPY_TEX_X], I[o + CI_COPY_TEX_Y], I[o + CI_COPY_TEX_W], I[o + CI_COPY_TEX_H]]).toEqual([30, 40, 32, 16]);
    expect([I[o + CI_COPY_TEX_DST_X], I[o + CI_COPY_TEX_DST_Y]]).toEqual([4, 8]);
    expect([I[o + CI_COPY_TEX_TEX_W], I[o + CI_COPY_TEX_TEX_H]]).toEqual([128, 64]);
});

test('GPU copies validate mip levels and empty extents before recording commands', () => {
    const {ctx, call, upload} = fixture();
    ctx.commands = new GLCommandStream();
    ctx.executor = {gpuCopies: new WeakSet()};
    upload(12, 2, 2, new Array(16).fill(17));
    const tex = ctx.textures.get(12)!;
    const base = tex.data;
    const version = tex.gpuVersion;
    for (const level of [-1, 1, 3]) {
        ctx.error = 0;
        call('glCopyTexImage2D', GL_TEXTURE_2D, level, GL_RGB, 0, 0, 1, 1, 0);
        expect(ctx.error).toBe(GL_INVALID_VALUE);
        ctx.error = 0;
        call('glCopyTexSubImage2D', GL_TEXTURE_2D, level, 0, 0, 0, 0, 1, 1);
        expect(ctx.error).toBe(GL_INVALID_VALUE);
    }
    ctx.error = 0;
    call('glCopyTexSubImage2D', GL_TEXTURE_2D, 0, 1, 0, 0, 0, 0, 2);
    expect(tex.data).toBe(base);
    expect(tex.gpuVersion).toBe(version);
    call('glCopyTexImage2D', GL_TEXTURE_2D, 0, GL_RGBA, 0, 0, 2, 0, 0);
    expect([tex.width, tex.height, tex.data?.byteLength]).toEqual([2, 0, 0]);
    expect(ctx.commands.count).toBe(0);
    expect(ctx.error).toBe(0);
});

test('CPU access after a GPU sub-copy refreshes the shadow once and keeps untouched pixels', async () => {
    const {ctx, call, upload, read, mem} = fixture();
    ctx.commands = new GLCommandStream();
    const events: string[] = [];
    ctx.presenter = {flushForReadback: () => events.push('flush')} as unknown as OpenGLContext['presenter'];
    ctx.executor = {
        gpuCopies: new WeakSet(),
        readTexture: async (id: number) => {
            events.push('texture ' + id);
            return Uint8Array.of(9, 8, 7, 6, 5, 6, 7, 8);
        },
    };
    upload(13, 2, 1, [1, 2, 3, 4, 5, 6, 7, 8]);
    call('glCopyTexSubImage2D', GL_TEXTURE_2D, 0, 0, 0, 0, 0, 1, 1);
    expect(events).toEqual([]);
    mem.set([11, 12, 13, 14], 0x1800);
    await call('glTexSubImage2D', GL_TEXTURE_2D, 0, 1, 0, 1, 1, GL_RGBA, GL_UNSIGNED_BYTE, 0x1800);
    await read();
    expect(events).toEqual(['flush', 'texture 13']);
    expect(Array.from(mem.subarray(0x2000, 0x2008))).toEqual([9, 8, 7, 6, 11, 12, 13, 14]);
});

test('GPU encoder clips the source before offsetting the destination and preserves sub-copy borders', async () => {
    const {OpenGLBackendExecutor} = await import('../../src/worker/backends/webgpu/opengl/opengl-backend-executor');
    const {ctx, call} = fixture();
    ctx.commands = new GLCommandStream();
    ctx.executor = {gpuCopies: new WeakSet()};
    call('glBindTexture', GL_TEXTURE_2D, 14);
    call('glCopyTexImage2D', GL_TEXTURE_2D, 0, GL_RGBA, -2, -1, 8, 8, 0);
    call('glCopyTexSubImage2D', GL_TEXTURE_2D, 0, 3, 2, -1, 3, 4, 4);
    call('glCopyTexSubImage2D', GL_TEXTURE_2D, 0, 0, 0, 9, 9, 2, 2);
    const ops: string[] = [], scissors: number[][] = [];
    const encoder = {
        beginRenderPass({colorAttachments}: {colorAttachments: {loadOp: string}[]}) {
            ops.push(colorAttachments[0].loadOp);
            return {
                setPipeline() {}, setBindGroup() {}, setViewport() {}, draw() {}, end() {},
                setScissorRect(...rect: number[]) { scissors.push(rect); },
            };
        },
    };
    const executor = Object.assign(Object.create(OpenGLBackendExecutor.prototype), {
        textureCache: new Map([[14, {width: 8, height: 8, view: {}}]]),
        offscreenGuestW: 4, offscreenGuestH: 4, offscreenView: {}, renderScale: 1,
        copyTexUniformCursor: 0, copyTexUniformStaging: new Uint8Array(512),
        ensureCopyTexResources() {},
    });
    for (let i = 0; i < ctx.commands.count; i++) {
        executor.encodeCopyTexImage({createBindGroup: () => ({})}, {}, encoder,
            ctx.textures, ctx.commands.i32, i * CMD_I32, true);
    }
    expect(ops).toEqual(['clear', 'load']);
    expect(scissors).toEqual([[2, 1, 4, 4], [4, 2, 3, 1]]);
    const uv = new Float32Array(executor.copyTexUniformStaging.buffer);
    expect(Array.from(uv.slice(0, 4))).toEqual([0, 1, 1, 0]);
    expect(Array.from(uv.slice(64, 68))).toEqual([0, 0.25, 0.75, 0]);
});

test('a new image after a draw leaves the copied one to the commands before it', () => {
    const {ctx, call, upload} = fixture();
    ctx.commands = new GLCommandStream();
    ctx.executor = {gpuCopies: new WeakSet()} as never;
    call('glBindTexture', GL_TEXTURE_2D, 11);
    call('glCopyTexImage2D', GL_TEXTURE_2D, 0, GL_RGBA, 0, 0, 2, 2, 0);
    const version = ctx.textures.get(11)!.gpuVersion;
    ctx.commands.alloc(GLDrawCommandType.DRAW);
    upload(11, 2, 2, new Array(16).fill(42));
    const { list, bases } = ctx.commands.textureChanges;
    expect(list).toMatchObject([{at: 2, id: 11, image: true, object: {data: new Uint8Array(16).fill(42), gpuVersion: version + 1}}]);
    expect(bases.get(11)).toMatchObject({data: null, gpuVersion: version});
    expect(ctx.textures.get(11)).toMatchObject({dirty: true, gpuVersion: version + 1});
    ctx.commands.reset();
    expect(list).toHaveLength(0);
});
