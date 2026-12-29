import { describe, expect, test } from "bun:test";
import { VERT_FLOATS } from "../../src/worker/modules/opengl32/context";
import { prebakeDisplayList } from "../../src/worker/modules/opengl32/lists";
import { openGLRig } from "./helpers/opengl-rig";
import { preserveMemBinding } from "./helpers/scoped-process-state";
import { doubleWords } from "./helpers/stack-words";

preserveMemBinding();

type Rig = ReturnType<typeof openGLRig>;
const DATA = 0x4000, OUT = 0x300, COMPILE = 0x1300, INVALID_OPERATION = 0x0502, OVERFLOW = 0x0503, UNDERFLOW = 0x0504;
const bits = (value: number): number => new Uint32Array(Float32Array.of(value).buffer)[0];

const query = (fn: string, count: number, ...args: number[]) => (r: Rig): string => {
    r.mem.fill(0xCC, OUT, OUT + count * 8);
    r.call(fn, ...args, OUT);
    return Array.from({ length: count }, (_, i) => fn.endsWith("ClipPlane") ? r.view.getFloat64(OUT + i * 8, true) : r.view.getFloat32(OUT + i * 4, true)).join(" ");
};
const state = (pname: number, count = 1) => query("glGetFloatv", count, pname);
const all = (...reads: ((r: Rig) => string)[]) => (r: Rig): string => reads.map(read => read(r)).join(" | ");
const at = (r: Rig, unit: number, body: () => unknown): unknown => {
    r.call("glActiveTexture", 0x84C0 + unit);
    const result = body();
    r.call("glActiveTexture", 0x84C0);
    return result;
};
const vector = (r: Rig, ...values: number[]): number => {
    values.forEach((value, i) => r.view.setFloat32(DATA + i * 4, value, true));
    return DATA;
};

/** Bits of glPushAttrib. */
const GROUPS = {
    CURRENT: 0x1, POINT: 0x2, LINE: 0x4, POLYGON: 0x8, POLYGON_STIPPLE: 0x10, PIXEL_MODE: 0x20, LIGHTING: 0x40, FOG: 0x80, DEPTH_BUFFER: 0x100, ACCUM: 0x200,
    STENCIL: 0x400, VIEWPORT: 0x800, TRANSFORM: 0x1000, ENABLE: 0x2000, COLOR_BUFFER: 0x4000, HINT: 0x8000, EVAL: 0x10000, LIST: 0x20000, TEXTURE: 0x40000,
    SCISSOR: 0x80000, MULTISAMPLE: 0x20000000,
} as const;

/** What `set` changes, how to see it, and the groups that bring it back. */
type State = [name: string, groups: string, set: (r: Rig, k: 0 | 1) => unknown, read: (r: Rig) => string];
const STATES: State[] = [];
const simple = (groups: string, fn: string, args: (k: number, r: Rig) => number[], read: State[3]) =>
    STATES.push([`${fn} ${STATES.length}`, groups, (r, k) => r.call(fn, ...args(k, r)), read]);

for (const [groups, ...names] of [
    ["ENABLE COLOR_BUFFER", 0x0BC0, 0x0BE2, 0x0BF2, 0x0BD0, 0x0BF1], ["ENABLE TRANSFORM", 0x3000, 0x3005, 0x0BA1, 0x803A], ["ENABLE LIGHTING", 0x0B57, 0x4000, 0x4007, 0x0B50],
    ["ENABLE POLYGON", 0x0B44, 0x8037, 0x2A02, 0x2A01, 0x0B41], ["ENABLE POLYGON POLYGON_STIPPLE", 0x0B42], ["ENABLE DEPTH_BUFFER", 0x0B71], ["ENABLE STENCIL", 0x0B90],
    ["ENABLE SCISSOR", 0x0C11], ["ENABLE FOG", 0x0B60], ["ENABLE LINE", 0x0B20, 0x0B24], ["ENABLE POINT", 0x0B10], ["ENABLE MULTISAMPLE", 0x809D, 0x809E, 0x809F, 0x80A0],
    ["ENABLE EVAL", 0x0D80],
] as const) for (const name of names) STATES.push([`switch 0x${name.toString(16)}`, groups, (r, k) => r.call(k ? "glEnable" : "glDisable", name), r => String(r.call("glIsEnabled", name))]);
for (const unit of [0, 1]) {
    const add = (name: string, groups: string, set: State[2], read: State[3]) =>
        STATES.push([`unit ${unit} ${name}`, groups, (r, k) => at(r, unit, () => set(r, k)), r => at(r, unit, () => read(r)) as string]);
    for (const name of [0x0DE0, 0x0DE1, 0x806F, 0x8513, 0x0C60, 0x0C63])
        add(`switch 0x${name.toString(16)}`, "ENABLE TEXTURE", (r, k) => r.call(k ? "glEnable" : "glDisable", name), r => String(r.call("glIsEnabled", name)));
    for (const [name, a, b] of [[0x2200, 0x1E01, 0x8570], [0x8571, 0x1E01, 0x0104], [0x8581, 0x8576, 0x8577], [0x8573, 2, 4]])
        add(`environment 0x${name.toString(16)}`, "TEXTURE", (r, k) => r.call("glTexEnvf", 0x2300, name, bits(k ? a : b)), query("glGetTexEnvfv", 1, 0x2300, name));
    add("environment colour", "TEXTURE", (r, k) => r.call("glTexEnvfv", 0x2300, 0x2201, vector(r, k, 0.25, 0.5, 1)), query("glGetTexEnvfv", 4, 0x2300, 0x2201));
    add("generation mode", "TEXTURE", (r, k) => r.call("glTexGeni", 0x2000, 0x2500, k ? 0x2401 : 0x2402), query("glGetTexGenfv", 1, 0x2000, 0x2500));
    add("generation plane", "TEXTURE", (r, k) => r.call("glTexGenfv", 0x2001, 0x2502, vector(r, k, 2, 3, 4)), query("glGetTexGenfv", 4, 0x2001, 0x2502));
    for (const [target, binding] of [[0x0DE1, 0x8069], [0x8513, 0x8514]])
        add(`binding 0x${target.toString(16)}`, "TEXTURE", (r, k) => r.call("glBindTexture", target, k * (binding + unit)), state(binding));
    for (const [name, a, b] of [[0x2802, 0x2901, 0x812F], [0x8072, 0x2901, 0x812F], [0x2801, 0x2600, 0x2703], [0x2800, 0x2600, 0x2601], [0x813A, 1, 2], [0x813D, 1, 7], [0x8066, 0.25, 0.75]])
        add(`texture 0x${name.toString(16)}`, "TEXTURE", (r, k) => r.call("glTexParameterf", 0x0DE1, name, bits(k ? a : b)), query("glGetTexParameterfv", 1, 0x0DE1, name));
    add("border", "TEXTURE", (r, k) => r.call("glTexParameterfv", 0x0DE1, 0x1004, vector(r, k, 0.25, 0.5, 1)), query("glGetTexParameterfv", 4, 0x0DE1, 0x1004));
    add("coordinates", "CURRENT", (r, k) => r.call("glMultiTexCoord4f", 0x84C0 + unit, ...[k, 2, 3, 4].map(bits)), state(0x0B03, 4));
    add("matrix", "", (r, k) => { r.call("glMatrixMode", 0x1702); r.call("glLoadIdentity"); r.call("glTranslatef", bits(k), 0, 0); r.call("glMatrixMode", 0x1700); }, state(0x0BA8, 16));
}
simple("TEXTURE", "glActiveTexture", k => [0x84C0 + k], state(0x84E0));
simple("CURRENT", "glColor4f", k => [k, 0.25, 0.5, 1].map(bits), state(0x0B00, 4));
simple("CURRENT", "glNormal3f", k => [k, 0.25, 1].map(bits), state(0x0B02, 3));
simple("CURRENT", "glIndexf", k => [bits(k + 2)], state(0x0B01));
simple("CURRENT", "glSecondaryColor3f", k => [k, 0.25, 0.5].map(bits), state(0x8459, 4));
simple("CURRENT", "glFogCoordf", k => [bits(k + 0.5)], state(0x8453));
simple("CURRENT", "glEdgeFlag", k => [k], state(0x0B43));
simple("CURRENT", "glVertexAttrib4f", k => [6, ...[k, 2, 3, 4].map(bits)], query("glGetVertexAttribfv", 4, 6, 0x8626));
simple("CURRENT", "glRasterPos4f", k => [k * 0.5, 0.25, k * 0.25, 1].map(bits), all(state(0x0B07, 4), state(0x0B09)));
simple("CURRENT", "glRasterPos2f", k => [k * 5, 0].map(bits), state(0x0B08));
STATES.push(["what a raster position took", "CURRENT", (r, k) => {
    r.call("glColor4f", ...[k, 0.25, 0.5, 1].map(bits));
    r.call("glTexCoord4f", ...[k, 2, 3, 4].map(bits));
    r.call("glSecondaryColor3f", ...[k, 0, 1].map(bits));
    r.call("glIndexi", k);
    r.call("glRasterPos2f", 0, 0);
}, all(state(0x0B04, 4), state(0x0B05), state(0x0B06, 4), state(0x845F, 4))]);
simple("POINT", "glPointSize", k => [bits(k + 1)], state(0x0B11));
simple("LINE", "glLineWidth", k => [bits(k + 1)], state(0x0B21));
simple("LINE", "glLineStipple", k => [k + 1, 0xF0 + k], all(state(0x0B25), state(0x0B26)));
simple("POLYGON", "glPolygonMode", k => [0x408, k ? 0x1B01 : 0x1B02], state(0x0B40, 2));
simple("POLYGON", "glCullFace", k => [k ? 0x404 : 0x405], state(0x0B45));
simple("POLYGON", "glFrontFace", k => [k ? 0x900 : 0x901], state(0x0B46));
simple("POLYGON", "glPolygonOffset", k => [bits(k + 1), bits(k + 2)], all(state(0x8038), state(0x2A00)));
simple("POLYGON_STIPPLE", "glPolygonStipple", (k, r) => { r.mem.fill(k + 1, DATA, DATA + 128); return [DATA]; }, query("glGetPolygonStipple", 32));
simple("PIXEL_MODE", "glPixelTransferf", k => [0x0D14, bits(k + 1)], state(0x0D14));
simple("PIXEL_MODE", "glPixelTransferi", k => [0x0D10, k], state(0x0D10));
simple("PIXEL_MODE", "glPixelTransferf", k => [0x0D1F, bits(k * 0.5)], state(0x0D1F));
simple("PIXEL_MODE", "glPixelZoom", k => [bits(k + 1), bits(k + 2)], all(state(0x0D16), state(0x0D17)));
simple("PIXEL_MODE", "glReadBuffer", k => [k ? 0x404 : 0x405], state(0x0C02));
simple("", "glPixelMapfv", (k, r) => [0x0C76, 2, vector(r, k, 0.5)], all(state(0x0CB6), query("glGetPixelMapfv", 2, 0x0C76)));
for (const [name, count] of [[0x1200, 4], [0x1201, 4], [0x1202, 4], [0x1203, 4], [0x1204, 3], [0x1205, 1], [0x1206, 1], [0x1207, 1], [0x1208, 1], [0x1209, 1]])
    simple("LIGHTING", "glLightfv", (k, r) => [0x4001, name, vector(r, k + 1, 2, 3, 4)], query("glGetLightfv", count, 0x4001, name));
simple("LIGHTING", "glLightModelfv", (k, r) => [0x0B53, vector(r, k, 0.25, 0.5, 1)], state(0x0B53, 4));
for (const [name, a, b] of [[0x0B52, 1, 0], [0x0B51, 1, 0], [0x81F8, 0x81FA, 0x81F9]]) simple("LIGHTING", "glLightModeli", k => [name, k ? a : b], state(name));
simple("LIGHTING", "glShadeModel", k => [0x1D00 + k], state(0x0B54));
simple("LIGHTING", "glColorMaterial", k => [k ? 0x404 : 0x408, k ? 0x1200 : 0x1602], all(state(0x0B55), state(0x0B56)));
for (const [name, count] of [[0x1200, 4], [0x1201, 4], [0x1202, 4], [0x1600, 4], [0x1601, 1], [0x1603, 3]])
    simple("LIGHTING", "glMaterialfv", (k, r) => [0x408, name, vector(r, k + 1, 2, 3, 4)], all(query("glGetMaterialfv", count, 0x404, name), query("glGetMaterialfv", count, 0x405, name)));
simple("FOG", "glFogfv", (k, r) => [0x0B66, vector(r, k, 0.25, 0.5, 1)], state(0x0B66, 4));
for (const name of [0x0B62, 0x0B63, 0x0B64]) simple("FOG", "glFogf", k => [name, bits(k + 1)], state(name));
simple("FOG", "glFogi", k => [0x0B65, k ? 0x2601 : 0x0800], state(0x0B65));
// These two need a newer context than the one of the rig.
STATES.push(["the source of the fog coordinate", "FOG", (r, k) => { r.context().fogCoordSource = 0x8451 + k; }, r => String(r.context().fogCoordSource)]);
for (const unit of [0, 1]) STATES.push([`unit ${unit} bias`, "TEXTURE", (r, k) => { r.context().textureUnits[unit].lodBias = k; }, r => String(r.context().textureUnits[unit].lodBias)]);
simple("DEPTH_BUFFER", "glDepthFunc", k => [0x203 + k], state(0x0B74));
simple("DEPTH_BUFFER", "glClearDepth", k => doubleWords(k * 0.5), state(0x0B73));
simple("DEPTH_BUFFER", "glDepthMask", k => [k], state(0x0B72));
simple("ACCUM", "glClearAccum", k => [k, 0.25, 0, 0].map(bits), state(0x0B80, 4));
simple("COLOR_BUFFER", "glClearColor", k => [k, 0.25, 0, 0].map(bits), state(0x0C22, 4));
simple("COLOR_BUFFER", "glClearIndex", k => [bits(k + 1)], state(0x0C20));
simple("COLOR_BUFFER", "glIndexMask", k => [k + 1], state(0x0C21));
simple("COLOR_BUFFER", "glColorMask", k => [k, 1, 1 - k, 1], state(0x0C23, 4));
simple("COLOR_BUFFER", "glAlphaFunc", k => [0x204 + k, bits(k * 0.5)], all(state(0x0BC1), state(0x0BC2)));
simple("COLOR_BUFFER", "glBlendFunc", k => [k ? 1 : 0x302, k ? 0 : 0x303], all(state(0x0BE1), state(0x0BE0)));
simple("COLOR_BUFFER", "glBlendColor", k => [k, 0.25, 0, 0].map(bits), state(0x8005, 4));
simple("COLOR_BUFFER", "glLogicOp", k => [k ? 0x1503 : 0x1506], state(0x0BF0));
simple("COLOR_BUFFER", "glDrawBuffer", k => [k ? 0x404 : 0x405], state(0x0C01));
simple("STENCIL", "glClearStencil", k => [k + 1], state(0x0B91));
simple("STENCIL", "glStencilFunc", k => [0x203, k + 1, 0xE + k], all(state(0x0B92), state(0x0B97), state(0x0B93)));
simple("STENCIL", "glStencilOp", k => [0x1E01, 0x1E00, 0x1E02 + k], all(state(0x0B94), state(0x0B95), state(0x0B96)));
simple("STENCIL", "glStencilMask", k => [k + 1], state(0x0B98));
simple("VIEWPORT", "glViewport", k => [k, 0, 32, 32 + k], state(0x0BA2, 4));
simple("VIEWPORT", "glDepthRange", k => doubleWords(k * 0.25, 1), state(0x0B70, 2));
simple("SCISSOR", "glScissor", k => [k, 0, 32, 32 + k], state(0x0C10, 4));
simple("TRANSFORM", "glMatrixMode", k => [0x1701 - k], state(0x0BA0));
simple("TRANSFORM", "glClipPlane", (k, r) => { [k, 1, 2, 3].forEach((value, i) => r.view.setFloat64(DATA + i * 8, value, true)); return [0x3001, DATA]; }, query("glGetClipPlane", 4, 0x3001));
simple("EVAL", "glMapGrid1f", k => [k + 1, bits(k), bits(2)], all(state(0x0DD1), state(0x0DD0, 2)));
simple("EVAL", "glMapGrid2d", k => [k + 1, ...doubleWords(k, 2), k + 2, ...doubleWords(k, 3)], all(state(0x0DD3, 2), state(0x0DD2, 4)));
for (const name of [0x0C50, 0x0C51, 0x0C52, 0x0C53, 0x0C54, 0x84EF]) simple("HINT", "glHint", k => [name, 0x1102 - k], state(name));
simple("LIST", "glListBase", k => [k + 5], state(0x0B32));
simple("MULTISAMPLE", "glSampleCoverage", k => [bits(k * 0.5), k], all(state(0x80AA), state(0x80AB)));
simple("", "glBindBuffer", k => [0x8892, k * 9], state(0x8894));

describe("glPushAttrib", () => {
    test.each(STATES)("%s comes back with %s", (_name, groups, set, read) => {
        const r = openGLRig();
        set(r, 1);
        const saved = read(r);
        set(r, 0);
        expect(read(r)).not.toBe(saved);
        const kept = (mask: number): boolean => {
            set(r, 1);
            r.call("glPushAttrib", mask);
            set(r, 0);
            r.call("glPopAttrib");
            return read(r) === saved;
        };
        expect(Object.entries(GROUPS).filter(([, mask]) => kept(mask)).map(([name]) => name).sort()).toEqual(groups.split(" ").filter(Boolean).sort());
        expect([kept(-1), r.call("glGetError")]).toEqual([groups !== "", 0]);
    });

    test("has 16 levels, whatever it saves, and none inside of glBegin", () => {
        const r = openGLRig(), depth = () => state(0x0BB0)(r), run = (name: string, count: number, ...args: number[]) => { for (let i = 0; i < count; i++) r.call(name, ...args); };
        run("glPushAttrib", 16, 0);
        expect([r.call("glGetError"), depth()]).toEqual([0, "16"]);
        run("glPushAttrib", 1, 1);
        expect([r.call("glGetError"), depth()]).toEqual([OVERFLOW, "16"]);
        run("glPopAttrib", 16);
        expect([r.call("glGetError"), depth()]).toEqual([0, "0"]);
        run("glPopAttrib", 1);
        expect([r.call("glGetError"), depth()]).toEqual([UNDERFLOW, "0"]);
        for (const name of ["glPushAttrib", "glPopAttrib"]) {
            r.call("glBegin", 1);
            r.call(name, 1);
            r.call("glEnd");
            expect([name, r.call("glGetError"), depth()]).toEqual([name, INVALID_OPERATION, "0"]);
        }
    });

    test("writes over the records it already has", () => {
        const r = openGLRig(), { attributeStack } = r.context();
        r.call("glPushAttrib", -1);
        const [record] = attributeStack.records, { currentColor, textureUnits, textureParameters } = record;
        r.call("glPopAttrib");
        r.call("glColor3f", 0, 0, 0);
        r.call("glPushAttrib", 1);
        expect(attributeStack.records).toEqual([record]);
        expect([record.currentColor === currentColor, record.textureUnits === textureUnits, record.textureParameters === textureParameters]).toEqual([true, true, true]);
        expect([...currentColor]).toEqual([0, 0, 0, 1]);
    });

    test("nests", () => {
        const r = openGLRig(), color = () => r.context().currentColor[0];
        for (const red of [0.25, 0.5, 0.75]) { r.call("glColor3f", bits(red), 0, 0); r.call("glPushAttrib", 1); }
        r.call("glColor3f", 0, 0, 0);
        expect([1, 2, 3].map(() => { r.call("glPopAttrib"); return color(); })).toEqual([0.75, 0.5, 0.25]);
    });

    test("leaves a deleted texture unbound, and textures bound later as they are", () => {
        const r = openGLRig(), GL_TEXTURE_2D = 0x0DE1, MAG_FILTER = 0x2800, filter = query("glGetTexParameterfv", 1, GL_TEXTURE_2D, MAG_FILTER);
        const bind = (name: number) => r.call("glBindTexture", GL_TEXTURE_2D, name), set = (value: number) => r.call("glTexParameteri", GL_TEXTURE_2D, MAG_FILTER, value);
        bind(2); set(0x2600); bind(1); set(0x2600);
        r.call("glPushAttrib", GROUPS.TEXTURE);
        set(0x2601); bind(2); set(0x2601);
        r.call("glPopAttrib");
        expect([state(0x8069)(r), filter(r)]).toEqual(["1", String(0x2600)]);
        bind(2);
        expect(filter(r)).toBe(String(0x2601));
        r.call("glPushAttrib", GROUPS.TEXTURE);
        r.view.setUint32(DATA, 2, true);
        r.call("glDeleteTextures", 1, DATA);
        r.call("glPopAttrib");
        expect([state(0x8069)(r), r.call("glIsTexture", 2) & 0xFF, r.call("glGetError")]).toEqual(["0", 0, 0]);
    });

    test("a draw between keeps the filter that it had", () => {
        const r = openGLRig(), GL_TEXTURE_2D = 0x0DE1, ctx = r.context();
        r.call("glBindTexture", GL_TEXTURE_2D, 1);
        const texture = ctx.textures.get(1)!, { version } = texture;
        r.call("glPushAttrib", GROUPS.TEXTURE);
        r.call("glPopAttrib");
        expect(texture.version).toBe(version);
        r.call("glPushAttrib", GROUPS.TEXTURE);
        r.call("glTexParameteri", GL_TEXTURE_2D, 0x2800, 0x2600);
        const inside = texture.version;
        r.call("glPopAttrib");
        expect([texture.version > inside, inside > version]).toEqual([true, true]);
    });

    test("a colour that comes back is the material's again", () => {
        const r = openGLRig(), diffuse = () => [...r.context().materialFrontDiffuse];
        r.call("glEnable", 0x0B57);
        r.call("glColor3f", bits(1), 0, 0);
        r.call("glPushAttrib", GROUPS.CURRENT);
        r.call("glColor3f", 0, bits(1), 0);
        expect(diffuse()).toEqual([0, 1, 0, 1]);
        r.call("glPopAttrib");
        expect(diffuse()).toEqual([1, 0, 0, 1]);
        r.call("glPushAttrib", GROUPS.LIGHTING);
        r.call("glColor3f", 0, bits(1), 0);
        r.call("glPopAttrib");
        expect(diffuse()).toEqual([0, 1, 0, 1]);
    });

    test("in a display list works when the list is called, also over its end", () => {
        const r = openGLRig(), color = () => [...r.context().currentColor];
        r.call("glNewList", 1, COMPILE);
        r.call("glPushAttrib", 1);
        r.call("glColor3f", 0, bits(1), 0);
        r.call("glEndList");
        expect([r.context().attributeStack.depth, color()]).toEqual([0, [1, 1, 1, 1]]);
        r.call("glCallList", 1);
        expect([r.context().attributeStack.depth, color()]).toEqual([1, [0, 1, 0, 1]]);
        r.call("glPopAttrib");
        expect(color()).toEqual([1, 1, 1, 1]);
    });

    test("a list whose glPopAttrib takes what was saved outside of it draws like its commands", () => {
        const LIT = 0x0B50, colors = (listed: boolean) => {
            const r = openGLRig();
            const triangle = () => {
                r.call("glBegin", 4);
                for (let i = 0; i < 3; i++) r.call("glVertex2f", bits(i & 1), bits(i >> 1));
                r.call("glEnd");
            };
            r.call("glEnable", LIT);
            r.call("glMaterialfv", 0x0408, 0x1600, vector(r, 0, 0, 0.5, 1));
            r.call("glPushAttrib", -1);
            r.call("glDisable", LIT);
            r.call("glColor3f", bits(0.25), 0, 0);
            if (listed) r.call("glNewList", 1, COMPILE);
            triangle();
            r.call("glPopAttrib");
            triangle();
            if (listed) {
                r.call("glEndList");
                expect(prebakeDisplayList(r.context().displayLists.get(1)!.commands)).not.toBeNull();
                r.call("glCallList", 1);
            }
            const { data, used } = r.context().vertArena;
            return Array.from({ length: used / VERT_FLOATS }, (_, i) => [...data.subarray(i * VERT_FLOATS + 4, i * VERT_FLOATS + 7)].map(value => +value.toFixed(3)));
        };
        const [first, , , second] = colors(false);
        expect([first[0], first[2], second[2] - first[2] >= 0.5]).toEqual([0.25, 0, true]);
        expect(colors(true)).toEqual(colors(false));
    });
});

describe("glPushClientAttrib", () => {
    const PIXEL_STORE = 1, VERTEX_ARRAYS = 2;
    const pointer = (name: number) => query("glGetPointerv", 1, name);
    const switchOf = (name: number): State => [`array 0x${name.toString(16)}`, "2", (r, k) => r.call(k ? "glEnableClientState" : "glDisableClientState", name), r => String(r.call("glIsEnabled", name))];
    const states: State[] = [
        ...[0x0CF0, 0x0CF1, 0x0CF2, 0x0CF3, 0x0CF4, 0x0CF5, 0x806D, 0x806E, 0x0D00, 0x0D01, 0x0D02, 0x0D03, 0x0D04, 0x0D05, 0x806B, 0x806C].map((name): State =>
            [`store 0x${name.toString(16)}`, "1", (r, k) => r.call("glPixelStorei", name, [0x0CF5, 0x0D05].includes(name) ? 2 << k : k), state(name)]),
        ...[0x8074, 0x8075, 0x8076, 0x8077, 0x8078, 0x8079, 0x8457, 0x845E].map(switchOf),
        ["glVertexPointer", "2", (r, k) => r.call("glVertexPointer", 3 - k, 0x1406, k * 32, 0x5000 + k), all(state(0x807A), state(0x807C), pointer(0x808E))],
        ["glNormalPointer", "2", (r, k) => r.call("glNormalPointer", 0x1406 - k * 4, k * 32, 0x5000 + k), all(state(0x807E), state(0x807F), pointer(0x808F))],
        ["glColorPointer", "2", (r, k) => r.call("glColorPointer", 3 + k, 0x1401, k * 32, 0x5000 + k), all(state(0x8081), state(0x8082), state(0x8083), pointer(0x8090))],
        ["glIndexPointer", "2", (r, k) => r.call("glIndexPointer", 0x1406 - k * 4, k * 32, 0x5000 + k), all(state(0x8085), state(0x8086), pointer(0x8091))],
        ["glTexCoordPointer", "2", (r, k) => r.call("glTexCoordPointer", 2 + k, 0x1406, k * 32, 0x5000 + k), all(state(0x8088), state(0x808A), pointer(0x8092))],
        ["glEdgeFlagPointer", "2", (r, k) => r.call("glEdgeFlagPointer", k * 32, 0x5000 + k), all(state(0x808C), pointer(0x8093))],
        ["glSecondaryColorPointer", "2", (r, k) => r.call("glSecondaryColorPointer", 3, 0x1401 + k * 5, k * 32, 0x5000 + k), all(state(0x845B), state(0x845C), pointer(0x845D))],
        ["glFogCoordPointer", "2", (r, k) => r.call("glFogCoordPointer", 0x1406 + k * 4, k * 32, 0x5000 + k), all(state(0x8454), state(0x8455), pointer(0x8456))],
        ["glVertexAttribPointer", "2", (r, k) => r.call("glVertexAttribPointer", 3, 2 + k, 0x1406, k, k * 16, 0x5000 + k),
            all(...[0x8623, 0x8624, 0x886A].map(name => query("glGetVertexAttribfv", 1, 3, name)), query("glGetVertexAttribPointerv", 1, 3, 0x8645))],
        ["glEnableVertexAttribArray", "2", (r, k) => r.call(k ? "glEnableVertexAttribArray" : "glDisableVertexAttribArray", 3), query("glGetVertexAttribfv", 1, 3, 0x8622)],
        ["glClientActiveTexture", "2", (r, k) => r.call("glClientActiveTexture", 0x84C0 + k), state(0x84E1)],
        ["GL_ARRAY_BUFFER", "2", (r, k) => r.call("glBindBuffer", 0x8892, k * 9), state(0x8894)],
        ["GL_ELEMENT_ARRAY_BUFFER", "2", (r, k) => r.call("glBindBuffer", 0x8893, k * 9), state(0x8895)],
        ["GL_PIXEL_UNPACK_BUFFER", "1", (r, k) => r.call("glBindBuffer", 0x88EC, k * 9), state(0x88EF)],
        ["GL_PIXEL_PACK_BUFFER", "1", (r, k) => r.call("glBindBuffer", 0x88EB, k * 9), state(0x88ED)],
    ];
    test.each(states)("%s comes back with bit %s", (_name, bit, set, read) => {
        const r = openGLRig();
        set(r, 1);
        const saved = read(r);
        set(r, 0);
        expect(read(r)).not.toBe(saved);
        const kept = [PIXEL_STORE, VERTEX_ARRAYS, -1].map(mask => {
            set(r, 1);
            r.call("glPushClientAttrib", mask);
            set(r, 0);
            r.call("glPopClientAttrib");
            return read(r) === saved;
        });
        expect([kept, r.call("glGetError")]).toEqual([[bit === "1", bit === "2", true], 0]);
    });

    test("has 16 levels, and none inside of glBegin", () => {
        const r = openGLRig(), depth = () => state(0x0BB1)(r), run = (name: string, count: number) => { for (let i = 0; i < count; i++) r.call(name, 3); };
        run("glPushClientAttrib", 17);
        expect([r.call("glGetError"), depth()]).toEqual([OVERFLOW, "16"]);
        run("glPopClientAttrib", 17);
        expect([r.call("glGetError"), depth()]).toEqual([UNDERFLOW, "0"]);
        for (const name of ["glPushClientAttrib", "glPopClientAttrib"]) {
            r.call("glBegin", 1);
            r.call(name, 1);
            r.call("glEnd");
            expect([name, r.call("glGetError"), depth()]).toEqual([name, INVALID_OPERATION, "0"]);
        }
    });

    test("runs at once while a list is compiled", () => {
        const r = openGLRig(), ctx = r.context();
        r.call("glNewList", 1, COMPILE);
        r.call("glPushClientAttrib", 1);
        r.call("glPixelStorei", 0x0CF5, 1);
        expect([ctx.objects.clientAttributes.depth, ctx.unpackAlignment]).toEqual([1, 1]);
        r.call("glPopClientAttrib");
        r.call("glEndList");
        expect([ctx.objects.clientAttributes.depth, ctx.unpackAlignment, ctx.displayLists.get(1)!.commands.length]).toEqual([0, 4, 0]);
    });

    test("keeps the memory of a deleted buffer until the last array lets go of it", () => {
        const r = openGLRig(), buffer = (name: number) => { r.call("glBindBuffer", 0x8892, name); r.call("glBufferData", 0x8892, 64, 0, 0x88E4); };
        buffer(5);
        r.call("glVertexPointer", 3, 0x1406, 0, 0);
        r.call("glPushClientAttrib", VERTEX_ARRAYS);
        const { address } = r.context().vertexArray.buffer!;
        r.call("glBindBuffer", 0x8892, 0);
        r.call("glVertexPointer", 3, 0x1406, 0, 0x5000);
        r.view.setUint32(DATA, 5, true);
        r.call("glDeleteBuffers", 1, DATA);
        expect(r.freed).toEqual([]);
        r.call("glPopClientAttrib");
        expect([r.context().vertexArray.buffer?.address, state(0x8894)(r), r.freed]).toEqual([address, "0", []]);
        r.call("glVertexPointer", 3, 0x1406, 0, 0x5000);
        expect(r.freed).toEqual([address]);
    });
});
