import { expect, test } from "bun:test";
import { chooseWglPixelFormat } from "../../src/worker/modules/gdi32/painting";

const PFD_DRAW_TO_WINDOW = 0x4, PFD_SUPPORT_OPENGL = 0x20, PFD_DOUBLEBUFFER = 0x1, PFD_SUPPORT_GDI = 0x10;

function pfd(fields: { flags?: number; type?: number; color?: number; accum?: number; depth?: number; stencil?: number; aux?: number }): Uint8Array {
    const mem = new Uint8Array(0x100);
    const v = new DataView(mem.buffer);
    v.setUint16(0x40, 40, true);
    v.setUint16(0x42, 1, true);
    v.setUint32(0x44, fields.flags ?? (PFD_DRAW_TO_WINDOW | PFD_SUPPORT_OPENGL | PFD_DOUBLEBUFFER), true);
    v.setUint8(0x48, fields.type ?? 0);
    v.setUint8(0x49, fields.color ?? 32);
    v.setUint8(0x40 + 18, fields.accum ?? 0);
    v.setUint8(0x40 + 23, fields.depth ?? 0);
    v.setUint8(0x40 + 24, fields.stencil ?? 0);
    v.setUint8(0x40 + 25, fields.aux ?? 0);
    return mem;
}

test("an accumulation or aux buffer request still gets the closest format, like the Windows matcher", () => {
    const plain = chooseWglPixelFormat(pfd({ depth: 1 }), 0x40);
    expect(plain).toBeGreaterThan(0);
    expect(chooseWglPixelFormat(pfd({ depth: 1, accum: 1 }), 0x40)).toBe(plain);
    expect(chooseWglPixelFormat(pfd({ depth: 1, aux: 2 }), 0x40)).toBe(plain);
});

test("requests no GL surface can honour still fail", () => {
    expect(chooseWglPixelFormat(pfd({ type: 1 }), 0x40)).toBe(0);
    expect(chooseWglPixelFormat(pfd({ flags: PFD_DRAW_TO_WINDOW | PFD_SUPPORT_OPENGL | PFD_SUPPORT_GDI }), 0x40)).toBe(0);
});
