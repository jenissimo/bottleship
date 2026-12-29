import {expect, test} from 'bun:test';
import {Mem} from '../../src/worker/core/memory/mem-accessor';
import {createTextureExports} from '../../src/worker/modules/opengl32/texture';
import {createQueryExports} from '../../src/worker/modules/opengl32/query';
import {createStateExports} from '../../src/worker/modules/opengl32/state';
import {createTextureUnit, GLCommandStream, type OpenGLContext} from '../../src/worker/modules/opengl32/context';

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
