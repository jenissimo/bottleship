/**
 * The texture side of glide2x: a download writes bytes into the memory of the TMU, and what they
 * mean is decided when a triangle samples them, with the source, palette and NCC table of that moment.
 * Expected values are those of the Glide 2.4 reference manual.
 */
import { describe, expect, test } from "bun:test";
import { decodeF80, FPU_ST_OFFSET } from "../../src/worker/core/fpu-helper";
import {
    GR_HWCONFIG_NUM_SST_OFFSET, GR_HWCONFIG_SST0_NTEXELFX_OFFSET, GR_HWCONFIG_SST0_TMUCONFIG_OFFSET, GR_VERTEX_SIZE,
    GLIDE_TMU_MEMORY_BYTES,
} from "../../src/worker/modules/glide2x/constants";
import { GLIDE_TEXFMT_AP_88, GLIDE_TEXFMT_P_8, GLIDE_TEXFMT_RGB_565 } from "../../src/worker/backends/webgpu/glide/glide-texture-decoder";
import { glideRig, texel } from "./helpers/glide-rig";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

const EVEN = 1, ODD = 2, BOTH = 3, SQUARE = 3, PALETTE = 2;
const LOD_8 = 5, LOD_4 = 6, LOD_2 = 7, LOD_1 = 8;
const RED = "255,0,0,255", GREEN = "0,255,0,255", BLUE = "0,0,255,255";
const TEXELS = 0x1000, TABLE = 0x8000;

type Rig = ReturnType<typeof glideRig>;

function fill565(rig: Rig, at: number, count: number, value: number): void {
    for (let i = 0; i < count; i++) rig.view.setUint16(at + i * 2, value, true);
}

function palette(rig: Rig, colour: number, at = TABLE): number {
    for (let i = 0; i < 256; i++) rig.view.setUint32(at + i * 4, colour, true);
    return at;
}

/** One level of 2x2 texels in RGB_565 at `address`. */
function download2x2(rig: Rig, address: number, value: number): void {
    fill565(rig, TEXELS, 4, value);
    expect(rig.call("grTexDownloadMipMap", 0, address, BOTH, rig.texInfo(LOD_2, LOD_2, SQUARE, GLIDE_TEXFMT_RGB_565, TEXELS))).toBe(1);
}

const source2x2 = (rig: Rig, address: number, format = GLIDE_TEXFMT_RGB_565) =>
    rig.call("grTexSource", 0, address, BOTH, rig.texInfo(LOD_2, LOD_2, SQUARE, format));

describe("what a triangle samples", () => {
    test("the palette that is loaded when it is drawn, also when the frame loads another one later", () => {
        const rig = glideRig();
        rig.guest.fill(7, TEXELS, TEXELS + 4);
        rig.call("grTexDownloadMipMap", 0, 0x400, BOTH, rig.texInfo(LOD_2, LOD_2, SQUARE, GLIDE_TEXFMT_P_8, TEXELS));
        source2x2(rig, 0x400, GLIDE_TEXFMT_P_8);

        rig.call("grTexDownloadTable", 0, PALETTE, palette(rig, 0xff0000));
        rig.draw();
        rig.call("grTexDownloadTable", 0, PALETTE, palette(rig, 0x0000ff));
        rig.draw();
        expect(rig.endFrame().map(t => texel(t))).toEqual([RED, BLUE]);

        // Both readings are still there: a title that changes between palettes uploads nothing.
        const uploads = rig.uploads.length;
        rig.call("grTexDownloadTable", 0, PALETTE, palette(rig, 0xff0000));
        rig.draw();
        expect(rig.endFrame().map(t => texel(t))).toEqual([RED]);
        expect(rig.uploads.length).toBe(uploads);
    });

    test("AP_88 takes its colour from the palette and its alpha from the texel", () => {
        const rig = glideRig();
        for (let i = 0; i < 4; i++) rig.view.setUint16(TEXELS + i * 2, 0x8005, true);
        rig.call("grTexDownloadMipMap", 0, 0, BOTH, rig.texInfo(LOD_2, LOD_2, SQUARE, GLIDE_TEXFMT_AP_88, TEXELS));
        rig.call("grTexDownloadTable", 0, PALETTE, palette(rig, 0x00ff00));
        source2x2(rig, 0, GLIDE_TEXFMT_AP_88);
        rig.draw();
        expect(texel(rig.endFrame()[0]!)).toBe("0,255,0,128");
    });

    test("the texels of that moment: a later download to the same address leaves the earlier triangle alone", () => {
        const rig = glideRig();
        download2x2(rig, 0x800, 0xf800);
        source2x2(rig, 0x800);
        rig.draw();
        download2x2(rig, 0x800, 0x001f);
        rig.draw();
        expect(rig.endFrame().map(t => texel(t))).toEqual([RED, BLUE]);

        // The replaced texture leaves the GPU, but not before its frame is over.
        download2x2(rig, 0x800, 0x07e0);
        rig.draw();
        expect(rig.endFrame().map(t => texel(t))).toEqual([GREEN]);
        expect(rig.gpu.size).toBe(1);
    });

    test("whatever lies at the address, without a download of that very mipmap", () => {
        const rig = glideRig();
        fill565(rig, TEXELS, 64, 0xf800);
        rig.call("grTexDownloadMipMap", 0, 0, BOTH, rig.texInfo(LOD_8, LOD_8, SQUARE, GLIDE_TEXFMT_RGB_565, TEXELS));
        source2x2(rig, 64);
        rig.draw();
        source2x2(rig, 0x100000);
        rig.draw();
        expect(rig.endFrame().map(t => texel(t))).toEqual([RED, "0,0,0,255"]);
    });

    test("a texture that another one has overwritten in part", () => {
        const rig = glideRig();
        fill565(rig, TEXELS, 64, 0xf800);
        rig.call("grTexDownloadMipMap", 0, 0, BOTH, rig.texInfo(LOD_8, LOD_8, SQUARE, GLIDE_TEXFMT_RGB_565, TEXELS));
        rig.call("grTexSource", 0, 0, BOTH, rig.texInfo(LOD_8, LOD_8, SQUARE, GLIDE_TEXFMT_RGB_565));
        rig.draw();
        rig.endFrame();
        download2x2(rig, 8, 0x001f);
        rig.call("grTexSource", 0, 0, BOTH, rig.texInfo(LOD_8, LOD_8, SQUARE, GLIDE_TEXFMT_RGB_565));
        rig.draw();
        const [seen] = rig.endFrame();
        expect([3, 4, 7, 8].map(i => texel(seen!, 0, i))).toEqual([RED, BLUE, BLUE, RED]);
    });

    test("the texels, not the guest's buffer, after the renderer has lost its textures", () => {
        const rig = glideRig();
        download2x2(rig, 0x800, 0xf800);
        source2x2(rig, 0x800);
        rig.draw();
        rig.endFrame();
        fill565(rig, TEXELS, 4, 0x001f);
        rig.gpu.clear();
        for (const [texture] of rig.context.tmus[0]!.texturesByAddress.values()) texture!.uploadedAt = 0;
        rig.context.textureChanged = true;
        rig.draw();
        expect(texel(rig.endFrame()[0]!)).toBe(RED);
    });

    test("nothing before the first grTexSource, and no upload for a triangle without a texture", () => {
        const rig = glideRig();
        rig.draw();
        download2x2(rig, 0, 0xf800);
        source2x2(rig, 0);
        rig.call("grColorCombine", 0, 0, 0, 0, 0);
        rig.call("grAlphaCombine", 0, 0, 0, 0, 0);
        rig.draw();
        expect(rig.endFrame()).toEqual([null, null]);
        expect(rig.uploads).toEqual([]);
    });

    test("many palettes over one mipmap keep a bounded number of textures", () => {
        const rig = glideRig();
        rig.call("grTexDownloadMipMap", 0, 0, BOTH, rig.texInfo(LOD_2, LOD_2, SQUARE, GLIDE_TEXFMT_P_8, TEXELS));
        source2x2(rig, 0, GLIDE_TEXFMT_P_8);
        const seen: string[] = [];
        for (let frame = 0; frame < 10; frame++) {
            for (let i = 0; i < 10; i++) {
                rig.call("grTexDownloadTable", 0, PALETTE, palette(rig, frame * 10 + i));
                rig.draw();
            }
            seen.push(...rig.endFrame().map(t => texel(t)));
        }
        expect(seen).toEqual(Array.from({ length: 100 }, (_, i) => `0,0,${i},255`));
        expect(rig.gpu.size).toBeLessThanOrEqual(20);
    });
});

describe("downloads", () => {
    const LEVELS = [[LOD_8, 8], [LOD_4, 4], [LOD_2, 2], [LOD_1, 1]] as const;
    /** 8x8, 4x4, 2x2 and 1x1 texels one after the other, every texel different. */
    const chain = (rig: Rig) => { for (let i = 0; i < 85; i++) rig.view.setUint16(TEXELS + i * 2, i * 97, true); };
    const pictures = (rig: Rig) => {
        rig.call("grTexSource", 0, 0x2000, BOTH, rig.texInfo(LOD_1, LOD_8, SQUARE, GLIDE_TEXFMT_RGB_565));
        rig.draw();
        return rig.endFrame()[0]!.levels.map(level => [...level]);
    };

    test("level by level and row by row give what the whole mipmap gives", () => {
        const whole = glideRig();
        chain(whole);
        whole.call("grTexDownloadMipMap", 0, 0x2000, BOTH, whole.texInfo(LOD_1, LOD_8, SQUARE, GLIDE_TEXFMT_RGB_565, TEXELS));
        const expected = pictures(whole);
        expect(expected.length).toBe(4);

        const levels = glideRig();
        chain(levels);
        let at = TEXELS;
        for (const [lod, size] of LEVELS) {
            levels.call("grTexDownloadMipMapLevel", 0, 0x2000, lod, LOD_8, SQUARE, GLIDE_TEXFMT_RGB_565, BOTH, at);
            at += size * size * 2;
        }
        expect(pictures(levels)).toEqual(expected);

        const rows = glideRig();
        chain(rows);
        at = TEXELS;
        for (const [lod, size] of LEVELS) {
            // The lower half first; the pointer is that of the first row of the call.
            const middle = size >> 1;
            const part = (start: number, end: number) => rows.call("grTexDownloadMipMapLevelPartial",
                0, 0x2000, lod, LOD_8, SQUARE, GLIDE_TEXFMT_RGB_565, BOTH, at + start * size * 2, start, end);
            part(middle, size - 1);
            if (middle > 0) part(0, middle - 1);
            at += size * size * 2;
        }
        expect(pictures(rows)).toEqual(expected);
    });

    test("a level outside the mask is left out, and the others move together", () => {
        const rig = glideRig();
        fill565(rig, TEXELS, 64, 0xf800);
        const level = (lod: number, mask: number) =>
            rig.call("grTexDownloadMipMapLevel", 0, 0, lod, LOD_8, SQUARE, GLIDE_TEXFMT_RGB_565, mask, TEXELS);
        level(LOD_8, EVEN);
        expect(rig.context.tmus[0]!.memory).toBeNull();
        level(LOD_4, EVEN);
        const memory = rig.context.tmus[0]!.memory!;
        expect([memory.indexOf(0xf8), memory.lastIndexOf(0xf8)]).toEqual([1, 31]);
        level(LOD_1, EVEN);
        expect(memory.lastIndexOf(0xf8)).toBe(33);
    });

    test("one that does not fit into texture memory changes nothing", () => {
        const rig = glideRig();
        const last = rig.call("grTexMaxAddress", 0);
        expect(last).toBeLessThan(GLIDE_TMU_MEMORY_BYTES);
        fill565(rig, TEXELS, 64, 0xf800);
        const info = rig.texInfo(LOD_8, LOD_8, SQUARE, GLIDE_TEXFMT_RGB_565, TEXELS);
        expect(rig.call("grTexDownloadMipMap", 0, last, BOTH, info)).toBe(0);
        expect(rig.context.tmus[0]!.memory).toBeNull();
    });

    test("a part of the palette is taken from its own place in the table", () => {
        const rig = glideRig();
        rig.guest.set([9, 10, 11, 12], TEXELS);
        rig.call("grTexDownloadMipMap", 0, 0, BOTH, rig.texInfo(LOD_2, LOD_2, SQUARE, GLIDE_TEXFMT_P_8, TEXELS));
        rig.call("grTexDownloadTable", 0, PALETTE, palette(rig, 0xff0000));
        rig.call("grTexDownloadTablePartial", 0, PALETTE, palette(rig, 0x0000ff), 10, 11);
        source2x2(rig, 0, GLIDE_TEXFMT_P_8);
        rig.draw();
        const [seen] = rig.endFrame();
        expect([0, 1, 2, 3].map(i => texel(seen!, 0, i))).toEqual([RED, BLUE, BLUE, RED]);
    });
});

describe("what the board says about itself", () => {
    test("sizes of mipmaps, as multiples of eight", () => {
        const { call, texInfo } = glideRig();
        expect(call("grTexCalcMemRequired", 0, 0, SQUARE, GLIDE_TEXFMT_RGB_565)).toBe(256 * 256 * 2);
        expect(call("grTexCalcMemRequired", LOD_1, 0, SQUARE, GLIDE_TEXFMT_P_8)).toBe(87384); // 87381 bytes
        expect(call("grTexCalcMemRequired", 1, 0, 0, GLIDE_TEXFMT_P_8)).toBe(256 * 32 + 128 * 16);
        const info = texInfo(LOD_1, 0, SQUARE, GLIDE_TEXFMT_P_8);
        expect(call("grTexTextureMemRequired", BOTH, info)).toBe(87384);
        expect(call("grTexTextureMemRequired", ODD, info)).toBe((128 * 128 + 32 * 32 + 8 * 8 + 2 * 2 + 7) & ~7);
    });

    test("one texture unit, and nothing in the place of a second one", () => {
        const { call, view, guest } = glideRig();
        const at = 0x300;
        guest.fill(0xcc, at, at + 0x40);
        expect(call("grSstQueryHardware", at)).toBe(1);
        const dword = (offset: number) => view.getUint32(at + offset, true);
        expect(dword(GR_HWCONFIG_NUM_SST_OFFSET)).toBe(1);
        expect(dword(GR_HWCONFIG_SST0_NTEXELFX_OFFSET)).toBe(1);
        expect([0, 4, 8, 12].map(i => dword(GR_HWCONFIG_SST0_TMUCONFIG_OFFSET + i)))
            .toEqual([1, GLIDE_TMU_MEMORY_BYTES >>> 20, 0, 0]);
        // glide.h was compiled with GLIDE_NUM_TMU 2 whatever the board has.
        expect(GR_VERTEX_SIZE).toBe(60);
    });

    test("the performance counters are the five of GrSstPerfStats_t", () => {
        const { call, guest } = glideRig();
        guest.fill(0xcc, 0x300, 0x320);
        call("grSstResetPerfStats");
        call("grSstPerfStats", 0x300);
        expect(guest.subarray(0x300, 0x314).every(byte => byte === 0)).toBe(true);
        expect(guest[0x314]).toBe(0xcc);
    });

    test("guFogTableIndexToW returns the eye distance of a fog entry in ST(0)", () => {
        const wasm_memory = new WebAssembly.Memory({ initial: 1 });
        const state = new DataView(wasm_memory.buffer);
        const STACK_POINTER = 1032; // of the x87 registers in v86's state block
        const { call } = glideRig({ v86: { wasm_memory } });
        const w = (index: number) => {
            call("guFogTableIndexToW", index);
            const st0 = FPU_ST_OFFSET + state.getUint8(STACK_POINTER) * 16;
            return decodeF80(state.getUint32(st0, true), state.getUint32(st0 + 4, true), state.getUint16(st0 + 8, true));
        };
        expect([0, 1, 4, 63].map(w)).toEqual([1, 8 / 7, 2, 2 ** 18 / 5].map(Math.fround));
    });
});

test("guDrawTriangleWithClip draws the triangle under the scissor of grClipWindow", () => {
    const drawn = (name: string) => {
        const { call, context, view } = glideRig();
        for (let i = 0; i < 3 * GR_VERTEX_SIZE; i += 4) view.setFloat32(0x400 + i, i / 4 + 1, true);
        call("grClipWindow", 10, 20, 300, 200);
        call(name, 0x400, 0x400 + GR_VERTEX_SIZE, 0x400 + 2 * GR_VERTEX_SIZE);
        const { stream } = context;
        return [stream.getVertexCount(), [...stream.commands.subarray(0, 64)], [...stream.vertexU32.subarray(0, 32)]];
    };
    expect(drawn("guDrawTriangleWithClip")).toEqual(drawn("grDrawTriangle"));
    expect(drawn("guDrawTriangleWithClip")[0]).toBe(3);
});
