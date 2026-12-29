import {expect, test} from 'bun:test';
import {Mem} from '../../src/worker/core/memory/mem-accessor';
import {createTextureExports} from '../../src/worker/modules/opengl32/texture';
import {createQueryExports} from '../../src/worker/modules/opengl32/query';
import {createStateExports} from '../../src/worker/modules/opengl32/state';
import {createOpenGLContext} from '../../src/worker/modules/opengl32/context';

function fixture() {
    const mem = new Uint8Array(0x8000);
    Mem.bind(() => mem);
    const ctx = createOpenGLContext({getCurrentMemory: () => mem} as never);
    const exports = {...createStateExports(ctx), ...createTextureExports(ctx), ...createQueryExports(ctx)};
    const call = (name: string, ...args: number[]) => exports[name](null as never, mem, args);
    return {ctx, mem, call};
}

test('S3TC internal formats accept ordinary texels through the uncompressed base format', () => {
    const {ctx, mem, call} = fixture();
    call('glBindTexture', 0xde1, 8);
    mem.set([11, 22, 33, 44], 0x1000);
    for (const [requested, actual, alpha] of [[0x83f0, 0x1907, 255], [0x83f1, 0x1908, 44], [0x83f3, 0x1908, 44]]) {
        call('glTexImage2D', 0xde1, 0, requested, 1, 1, 0, 0x1908, 0x1401, 0x1000);
        expect(ctx.error).toBe(0);
        call('glGetTexImage', 0xde1, 0, 0x1908, 0x1401, 0x2000);
        expect([...mem.subarray(0x2000, 0x2004)]).toEqual([11, 22, 33, alpha]);
        call('glGetTexLevelParameteriv', 0xde1, 0, 0x1003, 0x3000);
        expect(Mem.readUint32(0x3000)).toBe(actual);
        call('glGetTexLevelParameteriv', 0xde1, 0, 0x805f, 0x3000);
        expect(Mem.readUint32(0x3000)).toBe(actual === 0x1907 ? 0 : 8);
    }
});

const T2D = 0xde1, CUBE = 0x8513, POSITIVE_X = 0x8515, SOURCE = 0x1000, RESULT = 0x2000;
const DXT1 = 0x83f1, DXT5 = 0x83f3, RGBA = 0x1908, UBYTE = 0x1401;
const INVALID_ENUM = 0x500, INVALID_VALUE = 0x501, INVALID_OPERATION = 0x502;

function formats() {
    const {ctx, mem, call} = fixture();
    return {
        ctx, mem, call,
        error: () => { const {error} = ctx; ctx.error = 0; return error; },
        value: (target: number, level: number, name: number) => { call('glGetTexLevelParameteriv', target, level, name, 0x3000); return Mem.readUint32(0x3000); },
        parameter: (name: number) => { call('glGetIntegerv', name, 0x3000); return Mem.readUint32(0x3000); },
        texel: () => { call('glGetTexImage', T2D, 0, RGBA, UBYTE, RESULT); return [...mem.subarray(RESULT, RESULT + 4)]; },
    };
}

test('blocks stay what the program brought, and come back as blocks or as texels', () => {
    const {ctx, mem, call, error, value, texel} = formats();
    call('glBindTexture', T2D, 8);
    // One green block next to one of white and black.
    mem.set([0xe0, 7, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0, 0, 0x44, 0x44, 0x44, 0x44], SOURCE);
    call('glCompressedTexImage2D', T2D, 0, DXT1, 8, 4, 0, 16, SOURCE);
    expect(ctx.textures.get(8)!.images[0]).toMatchObject({layout: 'bc1-rgba-unorm', data: mem.slice(SOURCE, SOURCE + 16)});
    expect([0x86a1, 0x86a0, 0x1000, 0x1003].map(name => value(T2D, 0, name))).toEqual([1, 16, 8, DXT1]);
    call('glGetCompressedTexImage', T2D, 0, RESULT);
    expect(mem.slice(RESULT, RESULT + 16)).toEqual(mem.slice(SOURCE, SOURCE + 16));
    expect(texel()).toEqual([0, 255, 0, 255]);
    call('glCompressedTexSubImage2D', T2D, 0, 4, 0, 4, 4, DXT1, 8, SOURCE);
    expect(ctx.textures.get(8)!.images[0]!.data!.slice(8)).toEqual(mem.slice(SOURCE, SOURCE + 8));
    expect(error()).toBe(0);
    call('glTexImage2D', T2D, 0, RGBA, 4, 4, 0, RGBA, UBYTE, SOURCE);
    expect(value(T2D, 0, 0x86a1)).toBe(0);
    call('glGetCompressedTexImage', T2D, 0, RESULT);
    expect(error()).toBe(INVALID_OPERATION);
});

test('blocks go into an image that glTexImage2D made for a compressed format', () => {
    const {call, mem, error, texel} = formats();
    call('glBindTexture', T2D, 8);
    call('glTexImage2D', T2D, 0, 0x83f0, 8, 8, 0, RGBA, UBYTE, 0);
    // Every texel is the transparent black of three colours, which RGB does not have.
    mem.set([0, 0, 0, 0, 255, 255, 255, 255], SOURCE);
    call('glCompressedTexSubImage2D', T2D, 0, 0, 0, 4, 4, 0x83f0, 8, SOURCE);
    expect([error(), texel()]).toEqual([0, [0, 0, 0, 255]]);
    mem.set([0x1f, 0, 0, 0, 0, 0, 0, 0], SOURCE);
    call('glCompressedTexSubImage2D', T2D, 0, 0, 0, 4, 4, 0x83f0, 8, SOURCE);
    expect([error(), texel()]).toEqual([0, [0, 0, 255, 255]]);
});

test('one and two components of blocks read as the format says', () => {
    const {call, ctx, mem, error} = formats();
    call('glBindTexture', T2D, 8);
    for (const [format, size, expected] of [
        [0x8dbb, 8, [40, 0, 0, 255]], [0x8dbd, 16, [40, 200, 0, 255]], [0x8c70, 8, [40, 40, 40, 255]], [0x8c72, 16, [40, 40, 40, 200]],
    ] as const) {
        mem.set([40, 40, 0, 0, 0, 0, 0, 0, 200, 200, 0, 0, 0, 0, 0, 0], SOURCE);
        call('glCompressedTexImage2D', T2D, 0, format, 4, 4, 0, size, SOURCE);
        const {layout, data} = ctx.textures.get(8)!.images[0]!;
        expect([format, error(), layout, [...data!.subarray(60)]]).toEqual([format, 0, 'rgba8unorm', [...expected]]);
    }
});

test('refuses what has no whole blocks or no such image', () => {
    const {call, ctx, error} = formats();
    const image = (width: number, height: number, size: number, format = DXT1, border = 0) => {
        call('glCompressedTexImage2D', T2D, 0, format, width, height, border, size, SOURCE);
        return error();
    };
    const rectangle = (x: number, y: number, width: number, height: number, size: number, format = DXT1) => {
        call('glCompressedTexSubImage2D', T2D, 0, x, y, width, height, format, size, SOURCE);
        return error();
    };
    call('glBindTexture', T2D, 8);
    expect(rectangle(0, 0, 4, 4, 8)).toBe(INVALID_OPERATION);
    expect([image(8, 8, 31), image(-4, 8, 0), image(8, 8, 32, 0x1234), image(8, 8, 32, DXT1, 1)]).toEqual([INVALID_VALUE, INVALID_VALUE, INVALID_ENUM, INVALID_VALUE]);
    expect(ctx.textures.get(8)!.images).toEqual([]);
    expect(image(6, 10, 48)).toBe(0);
    expect([rectangle(4, 8, 2, 2, 8), rectangle(0, 4, 4, 6, 16)]).toEqual([0, 0]);
    expect([rectangle(2, 0, 4, 4, 8), rectangle(0, 0, 3, 4, 8), rectangle(0, 0, 4, 4, 16, DXT5)]).toEqual([INVALID_OPERATION, INVALID_OPERATION, INVALID_OPERATION]);
    expect([rectangle(4, 8, 4, 4, 8), rectangle(0, 0, 4, 4, 9)]).toEqual([INVALID_VALUE, INVALID_VALUE]);
    call('glTexSubImage2D', T2D, 0, 1, 0, 4, 4, RGBA, UBYTE, SOURCE);
    expect(error()).toBe(INVALID_OPERATION);
    expect(ctx.textures.get(8)!.images[0]!.layout).toBe('bc1-rgba-unorm');
    for (const name of ['glCompressedTexImage1D', 'glCompressedTexImage3D']) {
        call(name, 0xde0, 0, DXT1, 4, 4, 4, 4, 4, SOURCE);
        expect(error()).toBe(INVALID_ENUM);
    }
});

test('every target has a binding and a default texture of its own', () => {
    const {call, ctx, mem, error, parameter} = formats();
    call('glBindTexture', T2D, 1);
    call('glBindTexture', CUBE, 2);
    call('glBindTexture', 0xde0, 3);
    call('glBindTexture', 0x806f, 4);
    expect([0x8069, 0x8514, 0x8068, 0x806a].map(parameter)).toEqual([1, 2, 3, 4]);
    expect(error()).toBe(0);
    call('glBindTexture', CUBE, 1);
    expect([error(), parameter(0x8514)]).toEqual([INVALID_OPERATION, 2]);
    call('glBindTexture', 0x84f5, 5);
    expect(error()).toBe(INVALID_ENUM);
    call('glTexParameteri', CUBE, 0x2801, 0x2600);
    call('glGetTexParameteriv', CUBE, 0x2801, 0x3000);
    expect([Mem.readUint32(0x3000), ctx.textures.get(1)!.minFilter]).toEqual([0x2600, 0x2702]);
    // Names that a program chose itself are not given out again.
    call('glGenTextures', 1, 0x3000);
    expect(Mem.readUint32(0x3000)).toBe(5);
    mem.set([2, 0, 0, 0], SOURCE);
    call('glDeleteTextures', 1, SOURCE);
    expect([parameter(0x8514), parameter(0x8069)]).toEqual([0, 1]);
    call('glTexImage2D', POSITIVE_X + 2, 0, RGBA, 2, 2, 0, RGBA, UBYTE, SOURCE);
    expect(error()).toBe(0);
    call('glBindTexture', T2D, 0);
    call('glGetTexLevelParameteriv', T2D, 0, 0x1000, 0x3000);
    expect(Mem.readUint32(0x3000)).toBe(0);
});

test('the sides of a cube map are square and hold their own images', () => {
    const {call, ctx, mem, error, value} = formats();
    call('glBindTexture', CUBE, 7);
    call('glTexImage2D', POSITIVE_X, 0, RGBA, 4, 2, 0, RGBA, UBYTE, SOURCE);
    expect(error()).toBe(INVALID_VALUE);
    call('glTexImage2D', CUBE, 0, RGBA, 4, 4, 0, RGBA, UBYTE, SOURCE);
    expect(error()).toBe(INVALID_ENUM);
    call('glTexImage2D', 0x851b, 0, RGBA, 4, 2, 0, RGBA, UBYTE, 0);
    expect(value(0x851b, 0, 0x1000)).toBe(0);
    call('glTexImage2D', 0x851b, 0, RGBA, 4, 4, 0, RGBA, UBYTE, 0);
    expect(value(0x851b, 0, 0x1000)).toBe(4);
    for (const side of [1, 5]) {
        mem.fill(side, SOURCE, SOURCE + 16);
        call('glTexImage2D', POSITIVE_X + side, 1, RGBA, 2, 2, 0, RGBA, UBYTE, SOURCE);
    }
    call('glGetTexImage', POSITIVE_X + 5, 1, RGBA, UBYTE, RESULT);
    expect([...mem.subarray(RESULT, RESULT + 16)]).toEqual(Array(16).fill(5));
    expect([value(POSITIVE_X + 1, 1, 0x1000), value(POSITIVE_X + 2, 1, 0x1000)]).toEqual([2, 0]);
    expect(ctx.textures.get(7)!.images.map(image => image && image.width)).toEqual([null, null, null, null, null, null, null, 2, null, null, null, 2]);
    expect(error()).toBe(0);
});
