import { afterEach, expect, test } from "bun:test";
import { guestViews, readComp } from "../../src/worker/modules/opengl32/client-arrays";
import { openglIcdModule } from "../../src/worker/api/openglicd.api";
import { openGLRig } from "./helpers/opengl-rig";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();
const flags = globalThis as { __gl32Contexts?: boolean };
afterEach(() => { delete flags.__gl32Contexts; });

const OUT = 0x300;
const FRONT = 0x0404, BACK = 0x0405, BOTH = 0x0408;
const floatBits = (value: number): number => new Uint32Array(new Float32Array([value]).buffer)[0];

function newerContext() {
    flags.__gl32Contexts = true;
    const r = openGLRig(openglIcdModule.functions.map(({ name }) => name));
    r.view.setInt32(0x200, 0x2091, true);
    r.view.setInt32(0x204, 2, true);
    r.makeCurrent(r.call("wglCreateContextAttribsARB", 0xdc, 0, 0x200));
    const integers = (...names: number[]) => names.map(name => {
        r.call("glGetIntegerv", name, OUT);
        return r.view.getInt32(OUT, true);
    });
    return { ...r, integers };
}

const BLENDING = [0x80C9, 0x80C8, 0x80CB, 0x80CA, 0x8009, 0x883D];
const FRONT_STENCIL = [0x0B92, 0x0B97, 0x0B93, 0x0B94, 0x0B95, 0x0B96, 0x0B98];
const BACK_STENCIL = [0x8800, 0x8CA3, 0x8CA4, 0x8801, 0x8802, 0x8803, 0x8CA5];

test("glBlendFunc sets colour and alpha, glBlendFuncSeparate each of them", () => {
    const r = newerContext();
    expect(r.integers(...BLENDING)).toEqual([1, 0, 1, 0, 0x8006, 0x8006]);
    r.call("glBlendFunc", 0x0302, 0x0303);
    expect(r.integers(...BLENDING, 0x0BE1, 0x0BE0)).toEqual([0x0302, 0x0303, 0x0302, 0x0303, 0x8006, 0x8006, 0x0302, 0x0303]);
    r.call("glBlendFuncSeparate", 0x0306, 0x0300, 1, 0x0303);
    expect(r.integers(...BLENDING)).toEqual([0x0306, 0x0300, 1, 0x0303, 0x8006, 0x8006]);
});

test("blend equations and the blend colour", () => {
    const r = newerContext();
    r.call("glBlendEquation", 0x8007);
    expect(r.integers(0x8009, 0x883D)).toEqual([0x8007, 0x8007]);
    r.call("glBlendEquationSeparate", 0x800A, 0x800B);
    expect(r.integers(0x8009, 0x883D)).toEqual([0x800A, 0x800B]);
    for (const wrong of [0x8009, 0x8005, 0x800C, 0]) {
        r.call("glBlendEquationSeparate", 0x8006, wrong);
        expect(r.call("glGetError")).toBe(0x0500);
    }
    expect(r.integers(0x8009, 0x883D)).toEqual([0x800A, 0x800B]);
    r.call("glBlendColor", floatBits(0.25), floatBits(0.5), floatBits(0.75), floatBits(1));
    r.call("glGetFloatv", 0x8005, OUT);
    expect([0, 1, 2, 3].map(i => r.view.getFloat32(OUT + i * 4, true))).toEqual([0.25, 0.5, 0.75, 1]);
});

test("the stencil of front and back", () => {
    const r = newerContext();
    r.call("glStencilFunc", 0x0207, 3, 0xF0);
    r.call("glStencilOp", 0x1E01, 0x1E02, 0x1E03);
    r.call("glStencilMask", 0x0F);
    const both = [0x0207, 3, 0xF0, 0x1E01, 0x1E02, 0x1E03, 0x0F];
    expect(r.integers(...FRONT_STENCIL)).toEqual(both);
    expect(r.integers(...BACK_STENCIL)).toEqual(both);

    r.call("glStencilFuncSeparate", BACK, 0x0202, 7, 0xFF);
    r.call("glStencilOpSeparate", BACK, 0, 0x8507, 0x8508);
    r.call("glStencilMaskSeparate", BACK, 0x55);
    expect(r.integers(...FRONT_STENCIL)).toEqual(both);
    expect(r.integers(...BACK_STENCIL)).toEqual([0x0202, 7, 0xFF, 0, 0x8507, 0x8508, 0x55]);

    r.call("glStencilFuncSeparate", FRONT, 0x0203, 9, 0x11);
    r.call("glStencilOpSeparate", BOTH, 0x1E00, 0x1E00, 0x150A);
    expect(r.integers(...FRONT_STENCIL)).toEqual([0x0203, 9, 0x11, 0x1E00, 0x1E00, 0x150A, 0x0F]);
    expect(r.integers(...BACK_STENCIL)).toEqual([0x0202, 7, 0xFF, 0x1E00, 0x1E00, 0x150A, 0x55]);

    for (const [name, ...args] of [["glStencilFuncSeparate", 0x0202, 0, 0], ["glStencilOpSeparate", 0, 0, 0], ["glStencilMaskSeparate", 0]] as const) {
        r.call(name, 0x0406, ...args);
        expect(r.call("glGetError")).toBe(0x0500);
    }
});

test("a context with shaders reaches 32 texture units, a plain one its two", () => {
    const r = newerContext();
    const select = (unit: number) => {
        r.call("glActiveTexture", 0x84C0 + unit);
        return r.integers(0x84E0)[0] - 0x84C0;
    };
    expect([31, 32, 5].map(select)).toEqual([31, 31, 5]);
    r.call("glBindTexture", 0x0DE1, 9);
    expect(r.integers(0x8069)).toEqual([9]);
    expect([0, 5].map(unit => { select(unit); return r.integers(0x8069)[0]; })).toEqual([0, 9]);

    r.makeCurrent(r.call("wglCreateContext", 0xdc));
    expect([0, 1, 2].map(select)).toEqual([0, 1, 1]);
});

test("half floats are components like any other", () => {
    const r = newerContext();
    const read = (bits: number) => {
        r.view.setUint16(OUT, bits, true);
        return readComp(guestViews(r.context()), OUT, 0x140B);
    };
    expect([0x0000, 0x3C00, 0xC000, 0x3555, 0x0001, 0x7BFF].map(read)).toEqual([0, 1, -2, 0.333251953125, 2 ** -24, 65504]);
});
