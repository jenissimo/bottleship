/**
 * D3DXFillTexture, D3DXFillCubeTexture and D3DXFillVolumeTexture: the application computes every texel.
 *
 * It is called once per texel, a million times for one 1024x1024 texture, so the loop over a strip
 * of rows runs as guest code; only whole strips come back here.
 */

import { Process } from '../../core/process';
import { ThunkImplementation } from '../../core/thunking/thunk-dispatcher';
import { runGuestRoutine, type GuestRoutine } from '../../core/thunking/guest-routine';
import { writeGuestCode } from '../../core/memory/guest-code';
import { Mem } from '../../core/memory/mem-accessor';
import { D3DFMT_A32B32G32R32F } from '../../backends/webgpu/shared/texture-formats';
import { D3D_OK, D3DERR_INVALIDCALL } from '../d3d9/resource-registry';
import { copyPixels, D3DX_FILTER_NONE } from './pixel-copy';
import { describeTexture, openLevel, type OpenPixels, type TextureShape } from './surface-pixels';

const E_OUTOFMEMORY = 0x8007000e;
const D3DPOOL_DEFAULT = 0;

/** One texel's arguments: D3DXVECTOR4 for the answer, then its D3DXVECTOR3 position. */
const RECORD = 32;
const POSITION = 16;
const SIZE_BYTES = 12;
/** Rows a strip holds, so that block-compressed formats always receive whole blocks. */
const STRIP_ROWS = 4;

/**
 * void __stdcall fill(record, end, pTexelSize, function, pData)
 *     for (; record < end; record++) function(&record->color, &record->position, pTexelSize, pData);
 */
const FILL_LOOP = Uint8Array.of(
    0x55, 0x89, 0xe5,               // push ebp; mov ebp, esp
    0x56, 0x8b, 0x75, 0x08,         // push esi; mov esi, [ebp+8]
    0x3b, 0x75, 0x0c,               // cmp esi, [ebp+12]
    0x73, 0x13,                     // jae done
    0xff, 0x75, 0x18,               // push [ebp+24]
    0xff, 0x75, 0x10,               // push [ebp+16]
    0x8d, 0x46, POSITION, 0x50,     // lea eax, [esi+16]; push eax
    0x56, 0xff, 0x55, 0x14,         // push esi; call [ebp+20]
    0x83, 0xc6, RECORD,             // add esi, 32
    0xeb, 0xe8,                     // jmp cmp
    0x8d, 0x65, 0xfc, 0x5e, 0x5d,   // done: lea esp, [ebp-4]; pop esi; pop ebp
    0xc2, 0x14, 0x00,               // ret 20
);

type Position = (u: number, v: number, w: number) => [number, number, number];

const PLANE: Position = (u, v, w) => [u, v, w];
/** Directions through the faces of a cube, in D3DCUBEMAP_FACES order; u and v run from -1 to 1. */
const CUBE_FACES: readonly Position[] = [
    (u, v) => [1, -v, -u], (u, v) => [-1, -v, u],
    (u, v) => [u, 1, v], (u, v) => [u, -1, -v],
    (u, v) => [u, -v, 1], (u, v) => [-u, -v, -1],
];

/** The texel size a callback sees: how far one step along each axis moves the position. */
function texelSize(shape: TextureShape, face: number, level: OpenPixels): [number, number, number] {
    if (!shape.cube) return [1 / level.width, 1 / level.height, 1 / level.depth];
    const step = 2 / level.width;
    const fixed = face >> 1;
    return [0, 1, 2].map((axis) => (axis === fixed ? 0 : step)) as [number, number, number];
}

function* fillTexture(process: Process, pTexture: number, fn: number, pData: number, shape: TextureShape): GuestRoutine {
    const records = shape.width * STRIP_ROWS;
    const size = process.memory.alloc(SIZE_BYTES + records * RECORD, 'HEAP', 'rw');
    const loop = process.memory.alloc(FILL_LOOP.length, 'THUNK_CODE', 'rx');
    try {
        if (!size || !loop || !writeGuestCode(process.getCurrentMemory(), FILL_LOOP, loop)) return E_OUTOFMEMORY;
        const first = size + SIZE_BYTES;
        for (let face = 0; face < (shape.cube ? 6 : 1); face++) {
            const place = shape.cube ? CUBE_FACES[face]! : PLANE;
            for (let level = 0; level < shape.levels; level++) {
                const at = openLevel(pTexture, level, shape.cube ? face : -1, false);
                if (!at) return D3DERR_INVALIDCALL;
                // The callback may lock this very texture; its level is written in one go, afterwards.
                const filled = new Uint8Array(at.data.length);
                const step = new Float32Array(texelSize(shape, face, at));
                for (let z = 0; z < at.depth; z++) for (let y = 0; y < at.height; y += STRIP_ROWS) {
                    const rows = Math.min(STRIP_ROWS, at.height - y);
                    const count = rows * at.width;
                    const strip = new Float32Array(count * RECORD / 4);
                    for (let i = 0; i < count; i++) {
                        const u = (i % at.width + 0.5) / at.width, v = (y + Math.floor(i / at.width) + 0.5) / at.height;
                        strip.set(shape.cube ? place(u * 2 - 1, v * 2 - 1, 0) : place(u, v, (z + 0.5) / at.depth), i * 8 + 4);
                    }
                    Mem.writeBytes(size, new Uint8Array(step.buffer));
                    Mem.writeBytes(first, new Uint8Array(strip.buffer));
                    yield { fn: loop, args: [first, first + count * RECORD, size, fn, pData], tag: 'D3DXFillTexture' };

                    const answered = Mem.readBytes(first, count * RECORD);
                    if (!answered) return D3DERR_INVALIDCALL;
                    new Uint8Array(strip.buffer).set(answered);
                    const colors = new Float32Array(count * 4);
                    for (let i = 0; i < count; i++) colors.set(strip.subarray(i * 8, i * 8 + 4), i * 4);
                    if (!copyPixels({
                        format: at.format, bytes: filled.subarray(z * at.slicePitch), pitch: at.pitch, width: at.width, height: at.height,
                        rect: { left: 0, top: y, right: at.width, bottom: y + rows },
                    }, {
                        format: D3DFMT_A32B32G32R32F, bytes: new Uint8Array(colors.buffer), offset: 0, pitch: at.width * 16,
                        rect: { left: 0, top: 0, right: at.width, bottom: rows }, palette: null,
                    }, D3DX_FILTER_NONE, 0)) return D3DERR_INVALIDCALL;
                }
                const target = openLevel(pTexture, level, shape.cube ? face : -1, false);
                if (!target || target.data.length !== filled.length) return D3DERR_INVALIDCALL;
                target.data.set(filled);
                if (target.store() !== D3D_OK) return D3DERR_INVALIDCALL;
            }
        }
        return D3D_OK;
    } finally {
        if (size) process.memory.free(size);
        if (loop) process.memory.free(loop);
    }
}

export function createFillExports(process: Process): Record<string, ThunkImplementation> {
    // (pTexture, pFunction, pData)
    const fill = (accepts: (shape: TextureShape) => boolean): ThunkImplementation => (ctx, mem, args) => {
        const pTexture = args[0]! >>> 0, fn = args[1]! >>> 0;
        const shape = describeTexture(pTexture);
        if (!shape || !fn || !accepts(shape)) return D3DERR_INVALIDCALL;
        return runGuestRoutine(ctx, mem, fillTexture(process, pTexture, fn, args[2]! >>> 0, shape), 12, 'D3DXFillTexture');
    };
    return {
        D3DXFillTexture: fill((shape) => !shape.cube && shape.depth === 0),
        D3DXFillCubeTexture: fill((shape) => shape.cube),
        // Nothing can write to a volume the application itself could not lock.
        D3DXFillVolumeTexture: fill((shape) => shape.depth > 0 && shape.pool !== D3DPOOL_DEFAULT),
    };
}
