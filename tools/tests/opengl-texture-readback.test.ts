import {expect, test} from 'bun:test';
import {Mem} from '../../src/worker/core/memory/mem-accessor';
import {createTextureExports} from '../../src/worker/modules/opengl32/texture';
import {createStateExports} from '../../src/worker/modules/opengl32/state';
import {
    createTextureUnit, GLCommandStream, GLDrawCommandType, CMD_I32,
    CI_TYPE, CI_COPY_TEX_ID, CI_COPY_TEX_REPLACING, CI_COPY_TEX_FORMAT,
    CI_COPY_TEX_X, CI_COPY_TEX_Y, CI_COPY_TEX_W, CI_COPY_TEX_H,
    CI_COPY_TEX_DST_X, CI_COPY_TEX_DST_Y, CI_COPY_TEX_LEVEL,
    type OpenGLContext,
} from '../../src/worker/modules/opengl32/context';
import {
    GL_TEXTURE_2D, GL_RGBA, GL_RGB, GL_BGRA, GL_RED, GL_GREEN, GL_BLUE, GL_ALPHA, GL_UNSIGNED_BYTE,
    GL_INVALID_ENUM, GL_INVALID_OPERATION, GL_INVALID_VALUE, GL_LUMINANCE, GL_COMPRESSED_RGBA_S3TC_DXT1_EXT, GL_PACK_ALIGNMENT, GL_PACK_ROW_LENGTH,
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

test('glCopyTexImage2D rejects an unknown internal format before touching the texture', () => {
    const {ctx, call, upload, read, mem} = fixture();
    ctx.executor = {};
    upload(8, 2, 2, new Array(16).fill(9));
    call('glBindTexture', GL_TEXTURE_2D, 8);
    for (const format of [0x1234, GL_COMPRESSED_RGBA_S3TC_DXT1_EXT]) {
        ctx.error = 0;
        call('glCopyTexImage2D', GL_TEXTURE_2D, 0, format, 0, 0, 4, 4, 0);
        expect(ctx.error).toBe(GL_INVALID_ENUM);
    }
    expect(ctx.commands.count).toBe(0);
    expect(ctx.textures.get(8)!.images[0]!.width).toBe(2);
    read(GL_RGBA, 0x2000);
    expect(Array.from(mem.subarray(0x2000, 0x2010))).toEqual(new Array(16).fill(9));
    ctx.error = 0;
    call('glCopyTexImage2D', GL_TEXTURE_2D, 0, GL_LUMINANCE, 0, 0, 1, 1, 0);
    expect(ctx.error).toBe(0);
    expect(ctx.textures.get(8)!.images[0]!.internalFormat).toBe(GL_LUMINANCE);
});

test('a zero-sized glCopyTexImage2D leaves the level without an image', () => {
    const {ctx, call, upload} = fixture();
    ctx.executor = {};
    for (const [w, h] of [[0, 3], [3, 0], [0, 0]]) {
        upload(9, 2, 2, new Array(16).fill(9));
        call('glCopyTexImage2D', GL_TEXTURE_2D, 0, GL_RGBA, 0, 0, w, h, 0);
        expect(ctx.textures.get(9)!.images).toEqual([null]);
    }
    expect(ctx.commands.count).toBe(0);
    expect(ctx.error).toBe(0);
});

test('glTexSubImage2D into a smaller mip level leaves the base image untouched', () => {
    const {ctx, mem, call, upload, read} = fixture();
    const base = Array.from({length: 16 * 4}, (_, i) => (i * 7) & 0xff);
    upload(3, 4, 4, base);
    mem.set([255, 255, 255, 255, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], 0x1800);
    call('glTexImage2D', GL_TEXTURE_2D, 1, GL_RGBA, 2, 2, 0, GL_RGBA, GL_UNSIGNED_BYTE, 0);
    call('glTexSubImage2D', GL_TEXTURE_2D, 1, 0, 0, 2, 2, GL_RGBA, GL_UNSIGNED_BYTE, 0x1800);
    expect(ctx.error).toBe(0);
    call('glTexSubImage2D', GL_TEXTURE_2D, 2, 0, 0, 1, 1, GL_RGBA, GL_UNSIGNED_BYTE, 0x1800);
    expect(ctx.error).toBe(GL_INVALID_OPERATION);
    read(GL_RGBA, 0x2000, 1);
    expect(mem.subarray(0x2000, 0x2010)).toEqual(mem.subarray(0x1800, 0x1810));
    read();
    expect(Array.from(mem.subarray(0x2000, 0x2040))).toEqual(base);
    call('glTexSubImage2D', GL_TEXTURE_2D, 0, 1, 1, 1, 1, GL_RGBA, GL_UNSIGNED_BYTE, 0x1800);
    read();
    expect(Array.from(mem.subarray(0x2014, 0x2018))).toEqual([255, 255, 255, 255]);
});

test('glCopyTexImage2D and glCopyTexSubImage2D enqueue GPU copy commands without CPU readback', () => {
    const {ctx, call} = fixture();
    let flushes = 0;
    let reads = 0;
    ctx.commands = new GLCommandStream();
    ctx.presenter = { flushForReadback: () => { flushes++; } } as unknown as OpenGLContext['presenter'];
    ctx.executor = {
        getDrawableSize: () => [640, 480],
        readPixels: async () => { reads++; return null; },
    } as unknown as OpenGLContext['executor'];

    call('glBindTexture', GL_TEXTURE_2D, 11);
    const r1 = call('glCopyTexImage2D', GL_TEXTURE_2D, 0, GL_RGB, 10, 20, 128, 64, 0);
    const r2 = call('glCopyTexSubImage2D', GL_TEXTURE_2D, 0, 4, 8, 30, 40, 32, 16);
    const r3 = call('glCopyTexImage2D', GL_TEXTURE_2D, 1, GL_RGB, 0, 0, 64, 32, 0);
    expect([r1, r2, r3]).toEqual([0, 0, 0]);
    expect(flushes).toBe(0);
    expect(reads).toBe(0);
    expect(ctx.commands.count).toBe(3);
    const I = ctx.commands.i32;
    expect(I[CI_TYPE]).toBe(GLDrawCommandType.COPY_TEX_IMAGE);
    expect(I[CI_COPY_TEX_ID]).toBe(11);
    expect(I[CI_COPY_TEX_REPLACING]).toBe(1);
    expect(I[CI_COPY_TEX_FORMAT]).toBe(GL_RGB);
    expect([I[CI_COPY_TEX_X], I[CI_COPY_TEX_Y], I[CI_COPY_TEX_W], I[CI_COPY_TEX_H]]).toEqual([10, 20, 128, 64]);

    const o = CMD_I32;
    expect(I[o + CI_TYPE]).toBe(GLDrawCommandType.COPY_TEX_IMAGE);
    expect(I[o + CI_COPY_TEX_ID]).toBe(11);
    expect(I[o + CI_COPY_TEX_REPLACING]).toBe(0);
    expect(I[o + CI_COPY_TEX_FORMAT]).toBe(GL_RGB);
    expect([I[o + CI_COPY_TEX_X], I[o + CI_COPY_TEX_Y], I[o + CI_COPY_TEX_W], I[o + CI_COPY_TEX_H]]).toEqual([30, 40, 32, 16]);
    expect([I[o + CI_COPY_TEX_DST_X], I[o + CI_COPY_TEX_DST_Y]]).toEqual([4, 8]);
    expect([0, 1, 2].map(command => I[command * CMD_I32 + CI_COPY_TEX_LEVEL])).toEqual([0, 0, 1]);
    expect(ctx.textures.get(11)!.images).toMatchObject([{width: 128, height: 64, data: null}, {width: 64, height: 32, data: null}]);
});

test('GPU copies validate mip levels and empty extents before recording commands', () => {
    const {ctx, call, upload} = fixture();
    ctx.commands = new GLCommandStream();
    ctx.executor = {};
    upload(12, 2, 2, new Array(16).fill(17));
    const tex = ctx.textures.get(12)!;
    const base = tex.images[0]!.data;
    const version = tex.version;
    for (const level of [-1, 12]) {
        ctx.error = 0;
        call('glCopyTexImage2D', GL_TEXTURE_2D, level, GL_RGB, 0, 0, 1, 1, 0);
        expect(ctx.error).toBe(GL_INVALID_VALUE);
        ctx.error = 0;
        call('glCopyTexSubImage2D', GL_TEXTURE_2D, level, 0, 0, 0, 0, 1, 1);
        expect(ctx.error).toBe(GL_INVALID_VALUE);
    }
    ctx.error = 0;
    call('glCopyTexSubImage2D', GL_TEXTURE_2D, 1, 0, 0, 0, 0, 1, 1);
    expect(ctx.error).toBe(GL_INVALID_OPERATION);
    ctx.error = 0;
    call('glCopyTexSubImage2D', GL_TEXTURE_2D, 0, 1, 0, 0, 0, 0, 2);
    expect(tex.images[0]!.data).toBe(base);
    expect(tex.version).toBe(version);
    expect(ctx.commands.count).toBe(0);
    expect(ctx.error).toBe(0);
});

test('only a read of the image waits for a GPU sub-copy, and only once', async () => {
    const {ctx, call, upload, read, mem} = fixture();
    ctx.commands = new GLCommandStream();
    const events: string[] = [];
    ctx.presenter = {flushForReadback: () => events.push('flush')} as unknown as OpenGLContext['presenter'];
    ctx.executor = {
        readTexture: async (id: number, level: number) => {
            events.push(`texture ${id} level ${level}`);
            return Uint8Array.of(9, 8, 7, 6, 11, 12, 13, 14);
        },
    };
    upload(13, 2, 1, [1, 2, 3, 4, 5, 6, 7, 8]);
    call('glCopyTexSubImage2D', GL_TEXTURE_2D, 0, 0, 0, 0, 0, 1, 1);
    mem.set([11, 12, 13, 14], 0x1800);
    call('glTexSubImage2D', GL_TEXTURE_2D, 0, 1, 0, 1, 1, GL_RGBA, GL_UNSIGNED_BYTE, 0x1800);
    expect(events).toEqual([]);
    expect(ctx.commands.textureChanges.list).toMatchObject([{at: 1, id: 13, x: 1, texels: Uint8Array.of(11, 12, 13, 14)}]);
    await read();
    await read();
    expect(events).toEqual(['flush', 'texture 13 level 0']);
    expect(Array.from(mem.subarray(0x2000, 0x2008))).toEqual([9, 8, 7, 6, 11, 12, 13, 14]);
});

test('GPU encoder clips the source before offsetting the destination and preserves sub-copy borders', async () => {
    const {OpenGLBackendExecutor} = await import('../../src/worker/backends/webgpu/opengl/opengl-backend-executor');
    const {ctx, call} = fixture();
    ctx.commands = new GLCommandStream();
    ctx.executor = {};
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
        offscreenGuestW: 4, offscreenGuestH: 4, offscreenView: {}, renderScale: 1,
        copyTexUniformCursor: 0, copyTexUniformStaging: new Uint8Array(512),
        ensureCopyTexResources() {},
    });
    for (let i = 0; i < ctx.commands.count; i++) {
        executor.encodeCopyTexImage({createBindGroup: () => ({})}, {}, {target: () => ({})}, () => encoder,
            ctx.commands.i32, i * CMD_I32, true);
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
    ctx.executor = {} as never;
    call('glBindTexture', GL_TEXTURE_2D, 11);
    call('glCopyTexImage2D', GL_TEXTURE_2D, 0, GL_RGBA, 0, 0, 2, 2, 0);
    const {version} = ctx.textures.get(11)!;
    ctx.commands.alloc(GLDrawCommandType.DRAW);
    upload(11, 2, 2, new Array(16).fill(42));
    const { list, bases } = ctx.commands.textureChanges;
    expect(list).toMatchObject([{at: 2, id: 11, width: 2, height: 2, texels: new Uint8Array(16).fill(42), version: ctx.textures.get(11)!.version}]);
    expect(bases.get(11)).toMatchObject({images: [{data: null}], version});
    ctx.commands.reset();
    expect(list).toHaveLength(0);
});
