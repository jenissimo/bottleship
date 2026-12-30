import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { decodeValue, encodeValue, type SaveValue } from "../../src/worker/savestate/value-codec";
import { CaptureRefusal, newObjectGraph, restoreObjectGraph, type ObjectGraph } from "../../src/worker/savestate/object-codecs";
import { savestateParticipants, type Participant } from "../../src/worker/savestate/participant";
import { createTexture } from "../../src/worker/modules/opengl32/texture-object";
import { OpenGL32 } from "../../src/worker/modules/opengl32";
import { captureGluState, Glu32 } from "../../src/worker/modules/glu32";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { System } from "../../src/worker/core/system";
import { gammaService } from "../../src/worker/core/gamma-service";
import { OpenGLBackendExecutor } from "../../src/worker/backends/webgpu/opengl/opengl-backend-executor";
import { CF_POLYGON_OFFSET_FACTOR, CF_POLYGON_OFFSET_UNITS, CMD_F32, CMD_I32, LEGACY_CMD_F32, LEGACY_CMD_I32, createOpenGLContext, VERT_FLOATS, type OpenGLContext } from "../../src/worker/modules/opengl32/context";
import { createCvaState } from "../../src/worker/modules/opengl32/client-arrays";
import { levelsInUse, mipChainOf } from "../../src/worker/modules/opengl32/texture-object";
import { createWglState } from "../../src/worker/modules/opengl32/wgl";
import { PIXEL_STORE_NAMES } from "../../src/worker/modules/opengl32/attribute-stack";
import {
    GL_ATTRIBUTE_RECORD_FIELDS, GL_CVA_ATTRIB_FIELDS, GL_CVA_FIELDS, GL_DISPLAY_LIST_FIELDS, GL_LIGHT_FIELDS,
    GL_MATRIX_STACK_FIELDS, GL_TEXGEN_FIELDS, GL_TEXTURE_GENERATION_FIELDS, GL_TEXTURE_FIELDS, GL_TEXTURE_IMAGE_FIELDS, GL_TEXTURE_UNIT_FIELDS, OPENGL32_SCHEMA, OPENGL_CONTEXT_FIELDS,
    WGL_BINDING_FIELDS, WGL_CONTEXT_FIELDS, WGL_STATE_FIELDS,
} from "../../src/worker/modules/opengl32/savestate";
import { GL_ARRAY_POINTER_FIELDS } from "../../src/worker/modules/opengl32/savestate-objects";
import { PacketReader } from "./helpers/program-draws";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

const GL_TRIANGLES = 4;
const GL_QUADS = 7;
const GL_COMPILE = 0x1300;
const GL_DEPTH_TEST = 0x0B71;
const GL_TEXTURE_2D = 0x0DE1;
const GL_RGBA = 0x1908;
const GL_UNSIGNED_BYTE = 0x1401;
const GL_MODELVIEW = 0x1700;
const GL_PROJECTION = 0x1701;
const GL_VIEWPORT = 0x0BA2;
const GL_MODELVIEW_MATRIX = 0x0BA6;
const GL_TEXTURE_MIN_FILTER = 0x2801;
const GL_TEXTURE_MAX_LEVEL = 0x813D;
const GL_LINEAR = 0x2601;
const GL_LIGHT0 = 0x4000;
const GL_SPOT_EXPONENT = 0x1205;
const HDC = 0x1234;
const PIX = 0x2000;
const PIX_SUB = 0x3000;
const OUT = 0x100;

const bits = (x: number): number => {
    const dv = new DataView(new ArrayBuffer(4));
    dv.setFloat32(0, x, true);
    return dv.getUint32(0, true);
};

const bytes = (v: unknown) => {
    const e = encodeValue(v as SaveValue);
    return JSON.stringify({ json: e.json, blobs: e.blobs.map(b => [...b]) });
};

const throughCodec = (v: SaveValue): SaveValue => decodeValue(encodeValue(v));

type Internals = { wgl: ReturnType<typeof createWglState>; restoreDebt: { executorOwed: boolean; colorSeed: unknown } };

interface Rig {
    gl: OpenGL32;
    mem: Uint8Array;
    ctx: OpenGLContext;
    call(name: string, ...args: number[]): number;
    participant: Participant;
    off(): void;
}

const cleanups: Array<() => void> = [];

afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
    delete (globalThis as { __savestates?: boolean }).__savestates;
});

function makeRig(mem: Uint8Array = new Uint8Array(1 << 20)): Rig {
    Mem.bind(() => mem);
    const gl = new OpenGL32();
    const glu = new Glu32();
    const process = {
        getCurrentMemory: () => mem,
        dispatcher: {},
        getModule: (name: string) => (name === "opengl32" ? gl : name === "glu32" ? glu : undefined),
    };
    gl.initialize(process as never);
    const off = gl.registerSavestate();
    const participant = savestateParticipants.all().find(p => p.id === "opengl32")!;
    cleanups.push(off);
    return {
        gl, mem, ctx: gl.getContext()!, participant, off,
        call: (name, ...args) => gl.exports[name]!(null as never, mem, args as never) as number,
    };
}

/** State that version 20 added, with the values of a new context. */
const LATE_STATE = {
    unpackImageHeight: 0, unpackSkipImages: 0, packImageHeight: 0, packSkipImages: 0, currentIndex: 1, edgeFlag: true, rasterIndex: 1, rasterDistance: 0,
    attributeStack: { depth: 0, records: [] }, clearIndex: 0, indexMask: 0xFFFFFFFF, readBuffer: 0x0405, sampleCoverage: 1, sampleCoverageInvert: false,
};
const LATE_ARRAYS = [
    "materialFrontIndexes", "materialBackIndexes", "rasterColor", "rasterSecondaryColor", "rasterTexCoord", "polygonStipple", "clearAccum", "pixelTransfer", "pixelMaps", "mapGrid",
];

/** Takes these parameters away from the textures of a saved context, and from those behind glPushAttrib. */
function withoutParameters({ attributeStack, textures }: Record<string, SaveValue>, ...names: string[]): void {
    const { records } = attributeStack as unknown as { records: { textureParameters: Record<string, SaveValue>[] }[] };
    const all = [...(textures as unknown as [number, Record<string, SaveValue>][]).map(([, texture]) => texture), ...records.flatMap(({ textureParameters }) => textureParameters)];
    for (const parameters of all) for (const name of names) delete parameters[name];
}

/** Takes a saved context back to version 26: no texture has depth values. */
const withoutDepthTextures = (context: Record<string, SaveValue>): void => withoutParameters(context, "depthMode", "compareMode", "compareFunc");

/** Takes a saved context back to version 25: nothing makes levels. */
function withGivenLevels(context: Record<string, SaveValue>): void {
    withoutDepthTextures(context);
    withoutParameters(context, "generateMipmap");
}

/** Takes a saved context back to version 24: one draw buffer, and one colour mask and one switch of blending for all outputs. */
function withSingleOutput(context: Record<string, SaveValue>): void {
    withGivenLevels(context);
    const buffer = (state: Record<string, SaveValue>): void => {
        state.drawBuffer = (state.drawBuffers as Int32Array)[0];
        delete state.drawBuffers;
    };
    const { records } = context.attributeStack as unknown as { records: (Record<string, SaveValue> & { enabled: Uint8Array })[] };
    if ((context.blendedOutputs as number) & 1) (context.enableFlags as number[]).push(0x0BE2);
    for (const record of records) record.enabled = Uint8Array.of(record.enabled[0], (record.blendedOutputs as number) & 1, ...record.enabled.slice(1));
    for (const state of [context, ...records]) {
        ["colorMaskR", "colorMaskG", "colorMaskB", "colorMaskA"].forEach((name, i) => { state[name] = ((state.colorMasks as number) >> i & 1) !== 0; });
        buffer(state);
        delete state.colorMasks;
        delete state.blendedOutputs;
    }
    (context.objects as unknown as { framebuffers: Record<string, SaveValue>[] }).framebuffers.forEach(buffer);
}

/** Takes a saved context back to version 19. */
function withoutStacks(context: Record<string, SaveValue>): void {
    withSingleOutput(context);
    for (const name of ["drawBuffer", ...Object.keys(LATE_STATE), ...LATE_ARRAYS]) delete context[name];
    for (const [, texture] of context.textures as unknown as [number, Record<string, SaveValue>][]) delete texture.priority;
    const objects = context.objects as unknown as { clientAttributes?: SaveValue; vertexArrays: { fixed: SaveValue[] }[] };
    delete objects.clientAttributes;
    for (const { fixed } of objects.vertexArrays) fixed.length -= 2;
}

/** Takes a saved context back to version 18. */
function withDepthFog(context: Record<string, SaveValue>): void {
    withoutStacks(context);
    delete context.fogCoordSource;
    for (const unit of context.textureUnits as Record<string, SaveValue>[]) delete unit.lodBias;
}

/** Takes a saved context back to version 17. */
function withOneByteOrder(context: Record<string, SaveValue>): void {
    withDepthFog(context);
    for (const name of ["unpackSwapBytes", "unpackLsbFirst", "packSwapBytes", "packLsbFirst"]) delete context[name];
}

/** Takes a saved context back to version 16. */
function withoutBorders(context: Record<string, SaveValue>): void {
    withOneByteOrder(context);
    for (const [, texture] of context.textures as unknown as [number, Record<string, SaveValue>][]) {
        for (const name of ["wrapR", "lodBias", "borderColor"]) delete texture[name];
    }
}

/** Takes a saved context back to version 15. */
function withoutSwizzles(context: Record<string, SaveValue>): void {
    withoutBorders(context);
    for (const [, texture] of context.textures as unknown as [number, Record<string, SaveValue>][]) delete texture.swizzle;
}

/** Takes a saved context back to version 14: one texture generation for all units, and textures enabled by unit only for 2D. */
function withSharedGeneration(context: Record<string, SaveValue>): void {
    withoutSwizzles(context);
    const [{ enabled: generated, coordinates }] = context.textureGeneration as unknown as { enabled: number; coordinates: SaveValue[] }[];
    delete context.textureGeneration;
    ["texGenS", "texGenT", "texGenR", "texGenQ"].forEach((name, i) => { context[name] = coordinates[i]; });
    const units = context.textureUnits as Record<string, SaveValue>[], flags = context.enableFlags as number[];
    if (units.some(({ enabled }) => enabled)) flags.push(0x0DE1);
    flags.push(...[0, 1, 2, 3].filter(i => generated >> i & 1).map(i => 0x0C60 + i));
    context.textureUnits = units.map(({ enabled, ...unit }) => ({ enabled2d: enabled === 1, ...unit }));
}

/** Takes a saved context back to version 13, before assembly programs. */
function withoutAssembly(context: Record<string, SaveValue>): void {
    if (context.textureGeneration) withSharedGeneration(context);
    const objects = context.objects as unknown as { assembly?: SaveValue; reserved: number[][] };
    delete context.programStacks;
    delete objects.assembly;
    objects.reserved.length = 4;
}

/** Takes a saved context back to version 12: two sets of texture coordinates, one texture matrix. */
function withTwoCoordinateSets(context: Record<string, SaveValue>): void {
    withoutAssembly(context);
    const [textureStack] = context.textureStacks as SaveValue[];
    delete context.textureStacks;
    delete context.currentSecondaryColor;
    delete context.currentFogCoord;
    (context.currentTexCoord as SaveValue[]).length = 2;
    for (const array of (context.objects as unknown as { vertexArrays: { fixed: SaveValue[] }[] }).vertexArrays) array.fixed.length = 5;
    Object.assign(context, { textureStack });
}

/** Takes a saved context back to the time when its arrays were plain fields. */
function withoutObjects(context: Record<string, SaveValue>): void {
    withTwoCoordinateSets(context);
    const { vertexArrays } = context.objects as unknown as { vertexArrays: { fixed: Record<string, SaveValue>[] }[] };
    const [vertexArray, normalArray, colorArray, ...texCoordArrays] = vertexArrays[0].fixed.map(({ buffer: _, ...array }) => array);
    delete context.objects;
    Object.assign(context, { vertexArray, normalArray, colorArray, texCoordArrays });
}

/** Takes a saved context back to the time when every texture was 2D and RGBA8. */
function withSingleTarget(context: Record<string, SaveValue>): void {
    if (context.textureStacks) withTwoCoordinateSets(context);
    for (const unit of context.textureUnits as unknown as Record<string, SaveValue>[]) {
        unit.boundTexture = (unit.bound as number[])[0];
        delete unit.bound;
    }
    for (const [, texture] of context.textures as unknown as [number, Record<string, SaveValue>][]) {
        delete texture.target;
        for (const image of texture.images as Record<string, SaveValue>[]) delete image?.layout;
    }
}

/** Takes a saved context back to the time when a texture was one image. */
function withSingleImages(context: Record<string, SaveValue>): void {
    withSingleTarget(context);
    for (const [, texture] of context.textures as unknown as [number, Record<string, SaveValue>][]) {
        const [image] = texture.images as Record<string, SaveValue>[];
        for (const name of ["images", "baseLevel", "maxLevel", "minLod", "maxLod"]) delete texture[name];
        Object.assign(texture, { width: 0, height: 0, internalFormat: GL_RGBA, data: null, gpuVersion: 1 }, image);
    }
}

function buildScene(r: Rig): void {
    const { call, mem } = r;
    mem.fill(0x11, PIX, PIX + 64);
    for (let i = 0; i < 64; i++) mem[PIX + i] = (i * 7 + 3) & 0xff;
    mem.fill(0xee, PIX_SUB, PIX_SUB + 16);
    const h = call("wglCreateContext", HDC);
    call("wglMakeCurrent", HDC, h);
    call("glViewport", 0, 0, 320, 240);
    call("glClearColor", bits(0.25), bits(0.5), bits(0.75), bits(1));
    call("glEnable", GL_DEPTH_TEST);
    call("glEnable", GL_TEXTURE_2D);
    call("glMatrixMode", GL_PROJECTION);
    call("glLoadIdentity");
    call("glMatrixMode", GL_MODELVIEW);
    call("glTranslatef", bits(1), bits(2), bits(3));
    call("glPushMatrix");
    call("glScalef", bits(2), bits(2), bits(2));
    call("glLightf", GL_LIGHT0, GL_SPOT_EXPONENT, bits(7));
    call("glGenTextures", 2, 0x400);
    const first = new DataView(mem.buffer).getUint32(0x400, true);
    call("glBindTexture", GL_TEXTURE_2D, first);
    call("glTexImage2D", GL_TEXTURE_2D, 0, GL_RGBA, 4, 4, 0, GL_RGBA, GL_UNSIGNED_BYTE, PIX);
    call("glTexParameteri", GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
    call("glTexParameteri", GL_TEXTURE_2D, GL_TEXTURE_MAX_LEVEL, 0);
    call("glTexSubImage2D", GL_TEXTURE_2D, 0, 1, 1, 2, 2, GL_RGBA, GL_UNSIGNED_BYTE, PIX_SUB);
    call("glNewList", 1, GL_COMPILE);
    call("glBegin", GL_TRIANGLES);
    call("glVertex3f", bits(0), bits(0), bits(0));
    call("glVertex3f", bits(1), bits(0), bits(0));
    call("glVertex3f", bits(0), bits(1), bits(0));
    call("glEnd");
    call("glEnableClientState", 0x8074);
    call("glEndList");
    call("glBegin", GL_TRIANGLES);
    call("glVertex3f", bits(0), bits(0), bits(1));
    call("glVertex3f", bits(1), bits(0), bits(1));
    call("glVertex3f", bits(0), bits(1), bits(1));
    call("glEnd");
    call("glCallList", 1);
    call("glBegin", GL_QUADS);
    call("glVertex3f", bits(5), bits(5), bits(5));
    call("glVertex3f", bits(6), bits(6), bits(6));
}

function capture(r: Rig, graph: ObjectGraph = newObjectGraph()): { saved: SaveValue; graph: ObjectGraph } {
    const saved = r.participant.capture(graph as never);
    return { saved: throughCodec(saved), graph };
}

function restoreInto(target: Rig, saved: SaveValue, graph: ObjectGraph): void {
    void target.participant.restore(throughCodec(saved), restoreObjectGraph([], graph.blobs));
}

function readInts(r: Rig, pname: number, n: number): number[] {
    new Uint8Array(r.mem.buffer, OUT, 64).fill(0);
    r.call("glGetIntegerv", pname, OUT);
    const dv = new DataView(r.mem.buffer);
    return Array.from({ length: n }, (_, i) => dv.getInt32(OUT + i * 4, true));
}

function readFloats(r: Rig, pname: number, n: number): number[] {
    new Uint8Array(r.mem.buffer, OUT, 128).fill(0);
    r.call("glGetFloatv", pname, OUT);
    const dv = new DataView(r.mem.buffer);
    return Array.from({ length: n }, (_, i) => dv.getFloat32(OUT + i * 4, true));
}

describe("opengl32 savestate participant", () => {
    test("selection resumes with an already written record and a pending depth interval", () => {
        const a = makeRig();
        a.call("glSelectBuffer", 16, OUT); a.call("glRenderMode", 0x1c02);
        a.call("glPushName", 5); a.call("glRasterPos3f", bits(0), bits(0), bits(-.5));
        a.call("glLoadName", 6); a.call("glRasterPos3f", bits(0), bits(0), bits(.5));
        const {saved, graph} = capture(a);
        const b = makeRig(a.mem.slice()); restoreInto(b, saved, graph);
        expect(b.call("glRenderMode", 0x1c00)).toBe(2);
        expect(a.call("glRenderMode", 0x1c00)).toBe(2);
        expect(b.mem.slice(OUT, OUT + 32)).toEqual(a.mem.slice(OUT, OUT + 32));
        expect(Array.from(new Uint32Array(b.mem.buffer, OUT, 8))).toEqual([1,1073741824,1073741824,5,1,3221225471,3221225471,6]);
    });
    test("selection client commands execute while compiling a display list", () => {
        const r = makeRig();
        r.call("glNewList", 1, GL_COMPILE);
        r.call("glSelectBuffer", 16, OUT); r.call("glRenderMode", 0x1c02);
        expect(r.ctx.renderMode).toBe(0x1c02);
        r.call("glPushName", 7); r.call("glRasterPos3f", bits(0), bits(0), bits(0));
        r.call("glEndList");
        expect(r.ctx.nameStackTop).toBe(-1);
        r.call("glCallList", 1);
        expect(r.call("glRenderMode", 0x1c00)).toBe(1);
        expect(new Uint32Array(r.mem.buffer, OUT, 4)[3]).toBe(7);
    });
    test("capture, restore into a fresh module and capture again is byte-identical", () => {
        const a = makeRig();
        buildScene(a);
        expect(a.ctx.commands.count).toBeGreaterThan(0);
        expect(a.ctx.immediateMode).toBe(true);
        const first = capture(a);
        const b = makeRig(a.mem);
        restoreInto(b, first.saved, first.graph);
        const second = capture(b);
        expect(bytes(second.saved)).toBe(bytes(first.saved));
        expect([...second.graph.blobs.keys()].sort()).toEqual([...first.graph.blobs.keys()].sort());
        expect(b.ctx.commands.count).toBe(a.ctx.commands.count);
    });

    test("real queries on the restored module answer what the original answered", () => {
        const a = makeRig();
        buildScene(a);
        const { saved, graph } = capture(a);
        const b = makeRig(a.mem);
        restoreInto(b, saved, graph);
        expect(b.call("wglGetCurrentContext")).toBe(a.call("wglGetCurrentContext"));
        expect(b.call("wglGetCurrentContext")).not.toBe(0);
        expect(b.call("wglGetCurrentDC")).toBe(HDC);
        expect(b.call("glIsEnabled", GL_DEPTH_TEST)).toBe(1);
        expect(b.call("glIsEnabled", GL_TEXTURE_2D)).toBe(1);
        expect(b.call("glIsEnabled", 0x0B44)).toBe(0);
        expect(b.call("glIsTexture", 1)).toBe(1);
        expect(b.call("glIsTexture", 99)).toBe(0);
        expect(b.call("glIsList", 1)).toBe(1);
        expect(readInts(b, GL_VIEWPORT, 4)).toEqual(readInts(a, GL_VIEWPORT, 4));
        expect(readInts(b, GL_VIEWPORT, 4)).toEqual([0, 0, 320, 240]);
        expect(readFloats(b, GL_MODELVIEW_MATRIX, 16)).toEqual(readFloats(a, GL_MODELVIEW_MATRIX, 16));
        expect(readFloats(b, GL_MODELVIEW_MATRIX, 16)[0]).toBe(2);
        expect(b.ctx.textures.get(1)!.images[0]!.data).toEqual(a.ctx.textures.get(1)!.images[0]!.data);
        expect(b.ctx.textures.get(1)!.images[0]!.data).not.toBe(a.ctx.textures.get(1)!.images[0]!.data);
        expect(b.ctx.textures.get(1)!.images[0]!.dirty).toBe(true);
        expect(b.ctx.lights[0]!.spotExponent).toBe(7);
    });

    test("the same further calls on the original and the restored module end in the same state", () => {
        const a = makeRig();
        buildScene(a);
        const { saved, graph } = capture(a);
        const b = makeRig(a.mem);
        restoreInto(b, saved, graph);
        const before = b.ctx.commands.count;
        for (const r of [a, b]) {
            r.call("glVertex3f", bits(7), bits(7), bits(7));
            r.call("glVertex3f", bits(8), bits(7), bits(7));
            r.call("glEnd");
            r.call("glCallList", 1);
            r.call("glTexSubImage2D", GL_TEXTURE_2D, 0, 0, 0, 2, 2, GL_RGBA, GL_UNSIGNED_BYTE, PIX);
        }
        expect(b.ctx.commands.count).toBeGreaterThan(before);
        expect(b.ctx.commands.count).toBe(a.ctx.commands.count);
        System.getInstance().services.render.setActive(a.ctx.presenter);
        const fromA = bytes(capture(a).saved);
        System.getInstance().services.render.setActive(b.ctx.presenter);
        expect(bytes(capture(b).saved)).toBe(fromA);
        System.getInstance().services.render.setActive(null);
    });

    test("every field of a fresh context and of its records has a policy", () => {
        const fake = { getCurrentMemory: () => new Uint8Array(16) };
        const ctx = createOpenGLContext(fake as never);
        expect(Object.keys(ctx).sort()).toEqual(Object.keys(OPENGL_CONTEXT_FIELDS).sort());
        expect(Object.keys(ctx.modelviewStack).sort()).toEqual(Object.keys(GL_MATRIX_STACK_FIELDS).sort());
        expect(Object.keys(ctx.textureUnits[0]!).sort()).toEqual(Object.keys(GL_TEXTURE_UNIT_FIELDS).sort());
        expect(Object.keys(ctx.lights[0]!).sort()).toEqual(Object.keys(GL_LIGHT_FIELDS).sort());
        expect(Object.keys(ctx.vertexArray).sort()).toEqual(Object.keys(GL_ARRAY_POINTER_FIELDS).sort());
        expect(Object.keys(ctx.textureGeneration[0]!).sort()).toEqual(Object.keys(GL_TEXTURE_GENERATION_FIELDS).sort());
        expect(Object.keys(ctx.textureGeneration[0]!.coordinates[0]!).sort()).toEqual(Object.keys(GL_TEXGEN_FIELDS).sort());
        expect(Object.keys(ctx.cva).sort()).toEqual(Object.keys(GL_CVA_FIELDS).sort());
        const stacks = makeRig();
        stacks.call("glPushAttrib", -1);
        stacks.call("glPushClientAttrib", -1);
        expect(Object.keys(stacks.ctx.attributeStack.records[0]!).sort()).toEqual(Object.keys(GL_ATTRIBUTE_RECORD_FIELDS).sort());
        expect(Object.keys(stacks.ctx.objects.clientAttributes.records[0]!).sort())
            .toEqual([...OPENGL32_SCHEMA.clientAttributes as string[], ...PIXEL_STORE_NAMES].sort());
        expect(Object.keys(createCvaState().attribs[0]!).sort()).toEqual(Object.keys(GL_CVA_ATTRIB_FIELDS).sort());
        expect(Object.keys(createWglState()).sort()).toEqual(Object.keys(WGL_STATE_FIELDS).sort());

        const r = makeRig();
        buildScene(r);
        expect(Object.keys(r.ctx.textures.get(1)!).sort()).toEqual(Object.keys(GL_TEXTURE_FIELDS).sort());
        expect(Object.keys(r.ctx.textures.get(1)!.images[0]!).sort()).toEqual(Object.keys(GL_TEXTURE_IMAGE_FIELDS).sort());
        expect(Object.keys(r.ctx.displayLists.get(1)!).sort()).toEqual(Object.keys(GL_DISPLAY_LIST_FIELDS).sort());
        const wgl = (r.gl as unknown as Internals).wgl;
        expect(Object.keys([...wgl.contexts.values()][0]!).sort()).toEqual(Object.keys(WGL_CONTEXT_FIELDS).sort());
        expect(Object.keys({ hglrc: 1, hdc: 2 }).sort()).toEqual(Object.keys(WGL_BINDING_FIELDS).sort());
        for (const value of Object.values(OPENGL_CONTEXT_FIELDS)) {
            expect(["save", "derive", "host", "transient"]).toContain(value);
        }
    });

    test("texture pixels are copied once per version and never alias the guest-visible array", () => {
        const r = makeRig();
        buildScene(r);
        const seen: Uint8Array[] = [];
        const io = { blob: (b: Uint8Array) => { seen.push(b); return newObjectGraph().blob(b); } };
        const pixelBlobs = () => seen.filter(b => b.length === 64);

        r.participant.capture(io as never);
        expect(pixelBlobs()).toHaveLength(1);
        const firstCopy = pixelBlobs()[0]!;
        const firstBytes = [...firstCopy];
        expect(firstCopy).not.toBe(r.ctx.textures.get(1)!.images[0]!.data);

        seen.length = 0;
        r.participant.capture(io as never);
        expect(pixelBlobs()).toHaveLength(1);
        expect(pixelBlobs()[0]).toBe(firstCopy);

        r.call("glTexSubImage2D", GL_TEXTURE_2D, 0, 0, 0, 2, 2, GL_RGBA, GL_UNSIGNED_BYTE, PIX);
        r.ctx.textures.get(1)!.images[0]!.data![60] ^= 0xff;
        expect([...firstCopy]).toEqual(firstBytes);

        seen.length = 0;
        r.participant.capture(io as never);
        expect(pixelBlobs()).toHaveLength(1);
        expect(pixelBlobs()[0]).not.toBe(firstCopy);
    });

    test("the command stream and the vertex arena are saved trimmed and come back as owned copies", () => {
        const a = makeRig();
        buildScene(a);
        const { saved, graph } = capture(a);
        const state = saved as { context: { commands: { count: number; i32: string }; vertArena: { used: number; data: string } } };
        expect(state.context.commands.count).toBe(a.ctx.commands.count);
        expect(graph.blobs.get(state.context.commands.i32)!.length).toBe(a.ctx.commands.count * CMD_I32 * 4);
        expect(graph.blobs.get(state.context.vertArena.data)!.length).toBe(a.ctx.vertArena.used * 4);
        const b = makeRig(a.mem);
        restoreInto(b, saved, graph);
        expect(b.ctx.vertArena.used).toBe(a.ctx.vertArena.used);
        expect([...b.ctx.vertArena.data.subarray(0, b.ctx.vertArena.used)]).toEqual([...a.ctx.vertArena.data.subarray(0, a.ctx.vertArena.used)]);
        const stored = graph.blobs.get(state.context.vertArena.data)!;
        const snapshot = [...stored];
        b.ctx.vertArena.data.fill(12345);
        b.ctx.commands.i32.fill(7);
        expect([...stored]).toEqual(snapshot);
    });

    test("the immediate-mode buffer is saved only while a primitive is open", () => {
        const r = makeRig();
        buildScene(r);
        const open = capture(r).saved as { context: { immediateFlatBuf: unknown } };
        expect(typeof open.context.immediateFlatBuf).toBe("string");
        r.call("glEnd");
        const closed = capture(r).saved as { context: { immediateFlatBuf: unknown } };
        expect(closed.context.immediateFlatBuf).toBeNull();
    });

    test("fifty capture and restore rounds do not grow anything", () => {
        const r = makeRig();
        buildScene(r);
        const wgl = (r.gl as unknown as Internals).wgl;
        const sizes = () => [r.ctx.textures.size, r.ctx.displayLists.size, wgl.contexts.size, wgl.threadBindings.size, r.ctx.enableFlags.size, r.ctx.commands.count, r.ctx.vertArena.used];
        const start = sizes();
        const registered = savestateParticipants.all().length;
        let firstBytes = "";
        for (let i = 0; i < 50; i++) {
            const { saved, graph } = capture(r);
            if (i === 0) firstBytes = bytes(saved);
            restoreInto(r, saved, graph);
            expect(sizes()).toEqual(start);
        }
        expect(bytes(capture(r).saved)).toBe(firstBytes);
        expect(savestateParticipants.all().length).toBe(registered);
    });

    test("without savestates enabled initialize registers nothing, however often it runs", () => {
        const before = savestateParticipants.all().map(p => p.id);
        for (let i = 0; i < 50; i++) {
            const gl = new OpenGL32();
            gl.initialize({ getCurrentMemory: () => new Uint8Array(16), dispatcher: {}, getModule: () => undefined } as never);
            gl.reset();
        }
        expect(savestateParticipants.all().map(p => p.id)).toEqual(before);
    });

    test("with savestates enabled initialize registers the participant", () => {
        (globalThis as { __savestates?: boolean }).__savestates = true;
        const gl = new OpenGL32();
        gl.initialize({ getCurrentMemory: () => new Uint8Array(16), dispatcher: {}, getModule: () => undefined } as never);
        const p = savestateParticipants.all().find(x => x.id === "opengl32");
        expect(p).toBeDefined();
        expect(p!.covers).toEqual(["opengl32", "glu32"]);
        cleanups.push(gl.registerSavestate());
    });

    test("a value the encoder does not know is refused by name", () => {
        const r = makeRig();
        class Opaque { x = 1; }
        r.ctx.hints.set(1, new Opaque() as never);
        expect(() => r.participant.capture(newObjectGraph() as never)).toThrow(CaptureRefusal);
        expect(() => r.participant.capture(newObjectGraph() as never)).toThrow(/context\.hints\[1\]: Opaque/);
        r.ctx.hints.clear();
        (r.ctx as unknown as { currentColor: unknown }).currentColor = new Uint8ClampedArray(4);
        expect(() => r.participant.capture(newObjectGraph() as never)).toThrow(/context\.currentColor: Uint8ClampedArray/);
    });

    test("quadrics and the WGL name counter survive", () => {
        const a = makeRig();
        const glu = new Glu32();
        glu.initialize({ getCurrentMemory: () => a.mem, getModule: () => undefined } as never);
        glu.reset();
        const q1 = glu.exports["gluNewQuadric"]!(null as never, a.mem, [] as never) as number;
        glu.exports["gluQuadricTexture"]!(null as never, a.mem, [q1, 1] as never);
        buildScene(a);
        const { saved, graph } = capture(a);
        glu.reset();
        const b = makeRig(a.mem);
        restoreInto(b, saved, graph);
        const q2 = glu.exports["gluNewQuadric"]!(null as never, a.mem, [] as never) as number;
        expect(q2).toBe(q1 + 1);
        expect(b.call("wglCreateContext", HDC)).toBe((a.gl as unknown as Internals).wgl.nextHglrc);
        glu.reset();
    });

    test("a colour target that cannot be read back refuses the save by name, once", async () => {
        const a = makeRig();
        buildScene(a);
        a.ctx.executor = { getDrawableSize: () => [2, 2], readPixels: async () => { throw new Error("device lost"); } } as never;
        await a.participant.prepare!();
        expect(() => capture(a)).toThrow(CaptureRefusal);
        a.ctx.executor = { getDrawableSize: () => [2, 2], readPixels: async () => null } as never;
        await a.participant.prepare!();
        expect(capture(a).saved).toHaveProperty("color", null);
    });

    test("the executor and the colour target are owed until a backend exists, then settled", async () => {
        const a = makeRig();
        buildScene(a);
        const rgba = new Uint8Array(4 * 2 * 2).map((_, i) => i * 5 + 1);
        a.ctx.executor = { getDrawableSize: () => [2, 2], readPixels: async () => rgba } as never;
        await a.participant.prepare!();
        const { saved, graph } = capture(a);
        const color = (saved as { color: { width: number; height: number; pixels: string } }).color;
        expect([color.width, color.height]).toEqual([2, 2]);
        expect([...graph.blobs.get(color.pixels)!]).toEqual([...rgba]);
        expect(capture(a).saved).toHaveProperty("color", null);

        const b = makeRig(a.mem);
        restoreInto(b, saved, graph);
        const debt = (b.gl as unknown as Internals).restoreDebt;
        expect(debt.executorOwed).toBe(true);
        expect(b.ctx.executor).toBeNull();
        expect(System.getInstance().services.render.getActive()).toBe(b.ctx.presenter);

        b.gl.setBackend({} as never);
        expect(b.ctx.executor).toBeInstanceOf(OpenGLBackendExecutor);
        expect(debt.executorOwed).toBe(false);
        expect(debt.colorSeed).toBeNull();
        const seed = (b.ctx.executor as unknown as { colorSeed: { rgba: Uint8Array; width: number } }).colorSeed;
        expect([...seed.rgba]).toEqual([...rgba]);
        expect(seed.width).toBe(2);

        const c = makeRig(a.mem);
        c.ctx.backend = {} as never;
        restoreInto(c, saved, graph);
        expect(c.ctx.executor).toBeInstanceOf(OpenGLBackendExecutor);
        System.getInstance().services.render.setActive(null);
    });

    test("nothing is owed when no context was current and the presenter was idle", () => {
        const a = makeRig();
        a.call("glEnable", GL_DEPTH_TEST);
        const { saved, graph } = capture(a);
        const b = makeRig(a.mem);
        restoreInto(b, saved, graph);
        expect((b.gl as unknown as Internals).restoreDebt.executorOwed).toBe(false);
        b.gl.setBackend({} as never);
        expect(b.ctx.executor).toBeNull();
    });

    test("eye-space lights, back materials and color-material tracking survive restore", () => {
        const a = makeRig();
        const put = (values: number[]) => {
            const dv = new DataView(a.mem.buffer);
            values.forEach((v, i) => dv.setFloat32(0x500 + i * 4, v, true));
            return 0x500;
        };
        a.call("glTranslatef", bits(10), bits(20), bits(30));
        a.call("glLightfv", GL_LIGHT0, 0x1203, put([1,2,3,1]));
        a.call("glLoadIdentity");
        a.call("glMaterialfv", 0x0405, 0x1200, put([0.25,0.5,0.75,1]));
        a.call("glMaterialfv", 0x0405, 0x1201, put([0.5,0.25,0.75,0.5]));
        a.call("glMaterialfv", 0x0405, 0x1202, put([1,0.5,0.25,1]));
        a.call("glMaterialf", 0x0405, 0x1601, bits(42));
        a.call("glLightModeli", 0x0B51, 1);
        a.call("glLightModeli", 0x0B52, 1);
        a.call("glLightModeli", 0x81F8, 0x81FA);
        a.call("glColorMaterial", 0x0405, 0x1600);
        a.call("glColor4f", bits(0.5), bits(0.25), bits(1), bits(0.75));
        a.call("glEnable", 0x0B57);
        const { saved, graph } = capture(a);
        const b = makeRig(a.mem);
        restoreInto(b, saved, graph);
        expect([...b.ctx.lights[0]!.position]).toEqual([11,22,33,1]);
        for (const key of ["materialBackAmbient","materialBackDiffuse","materialBackSpecular","materialBackEmission"] as const) {
            expect([...b.ctx[key]]).toEqual([...a.ctx[key]]);
            expect(b.ctx[key]).not.toBe(a.ctx[key]);
        }
        expect(b.ctx.materialBackShininess).toBe(42);
        expect(b.ctx.hints.get(0x0B51)).toBe(1);
        expect(b.ctx.hints.get(0x0B52)).toBe(1);
        expect(b.ctx.hints.get(0x81F8)).toBe(0x81FA);
        b.call("glColor4f", bits(0.25), bits(0.75), bits(0.5), bits(1));
        expect([...b.ctx.materialBackEmission]).toEqual([0.25,0.75,0.5,1]);
        expect([...a.ctx.materialBackEmission]).toEqual([0.5,0.25,1,0.75]);
    });

    test("a mid-primitive restore retains the material used by every earlier vertex", () => {
        const a = makeRig();
        const put = (values: number[]) => {
            const dv = new DataView(a.mem.buffer);
            values.forEach((v, i) => dv.setFloat32(0x500 + i * 4, v, true));
            return 0x500;
        };
        a.call("glEnable", 0x0B50);
        a.call("glLightModelfv", 0x0B53, put([0,0,0,1]));
        a.call("glMaterialfv", 0x0404, 0x1600, put([1,0,0,1]));
        a.call("glBegin", 0); // points always use front material
        a.call("glVertex3f", bits(0), bits(0), bits(0));
        a.call("glMaterialfv", 0x0404, 0x1600, put([0,1,0,1]));
        a.call("glVertex3f", bits(0.25), bits(0), bits(0));
        const { saved, graph } = capture(a);
        const b = makeRig(a.mem);
        restoreInto(b, saved, graph);
        for (const r of [a,b]) {
            const dv = new DataView(r.mem.buffer);
            [0,0,1,1].forEach((v,i) => dv.setFloat32(0x500+i*4,v,true));
            r.call("glMaterialfv", 0x0404, 0x1600, 0x500);
            r.call("glVertex3f", bits(0.5), bits(0), bits(0));
            r.call("glEnd");
            const colors = [0,1,2].map(i => [...r.ctx.vertArena.data.subarray(i*VERT_FLOATS+4,i*VERT_FLOATS+8)]);
            expect(colors).toEqual([[1,0,0,1],[0,1,0,1],[0,0,1,1]]);
        }
        expect([...b.ctx.vertArena.data.subarray(0,b.ctx.vertArena.used)])
            .toEqual([...a.ctx.vertArena.data.subarray(0,a.ctx.vertArena.used)]);
    });

    test("module reset clears the saved immediate material history", () => {
        const r = makeRig();
        r.call("glEnable", 0x0B50);
        r.call("glBegin", 0);
        r.call("glVertex3f", bits(0), bits(0), bits(0));
        r.call("glMaterialf", 0x0404, 0x1601, bits(16));
        expect(capture(r).saved).toHaveProperty("immediateMaterials.index", 1);
        r.gl.reset();
        expect(r.ctx.immediateMode).toBe(false);
        expect(capture(r).saved).toHaveProperty("immediateMaterials", null);
    });

    test("each context keeps what it offers", () => {
        const r = makeRig();
        [0x2091, 3, 0x2092, 2, 0].forEach((value, i) => new DataView(r.mem.buffer).setInt32(OUT + i * 4, value, true));
        const plain = r.call("wglCreateContext", HDC);
        const newer = r.call("wglCreateContextAttribsARB", HDC, 0, OUT);
        r.call("wglMakeCurrent", HDC, newer);
        const { saved, graph } = capture(r);
        const restored = makeRig();
        restoreInto(restored, saved, graph);
        expect(restored.ctx.offer).toEqual({ set: "3.2", profile: 1, flags: 0 });
        restored.call("wglMakeCurrent", HDC, plain);
        expect(restored.ctx.offer).toEqual({ set: "1.3", profile: 0, flags: 0 });
    });

    test("a version 5 save becomes a plain context with fresh strings", () => {
        const r = makeRig();
        buildScene(r);
        const { saved, graph } = capture(r);
        const old = structuredClone(saved) as { context: Record<string, SaveValue>; wgl: { contexts: [number, Record<string, SaveValue>][] } };
        delete old.context.offer;
        withoutObjects(old.context);
        withSingleImages(old.context);
        old.context.stringCache = [[0x1F02, 0x5000]];
        for (const [, entry] of old.wgl.contexts) delete entry.offer;
        const migration = savestateParticipants.migrationFor("opengl32", { version: 5, schemaHash: "2ca1f5508ce65350" })!;
        const restored = makeRig();
        restoreInto(restored, migration.migrate(old as unknown as SaveValue), graph);
        expect(restored.ctx.offer).toEqual({ set: "1.3", profile: 0, flags: 0 });
        expect(restored.ctx.stringCache.size).toBe(0);
        expect(bytes(capture(restored).saved)).toBe(bytes(saved));
    });

    test("a version 6 save keeps its fixed-function arrays", () => {
        const r = makeRig();
        buildScene(r);
        r.call("glVertexPointer", 3, 0x1406, 24, 0x4000);
        r.call("glEnableClientState", 0x8074);
        r.call("glClientActiveTexture", 0x84C1);
        r.call("glTexCoordPointer", 2, 0x1402, 8, 0x5000);
        const { saved, graph } = capture(r);
        const old = structuredClone(saved) as { context: Record<string, SaveValue> };
        withoutObjects(old.context);
        withSingleImages(old.context);
        const migration = savestateParticipants.migrationFor("opengl32", { version: 6, schemaHash: "7d0494a4dff2a740" })!;
        const restored = makeRig();
        restoreInto(restored, migration.migrate(old as unknown as SaveValue), graph);
        expect(restored.ctx.vertexArray).toMatchObject({ size: 3, stride: 24, pointer: 0x4000, enabled: true, buffer: null });
        expect(restored.ctx.texCoordArrays[1]).toMatchObject({ size: 2, type: 0x1402, stride: 8, pointer: 0x5000, enabled: false });
        expect(restored.ctx.vertexArray).toBe(restored.ctx.objects.vertexArray.fixed.vertex);
        expect(bytes(capture(restored).saved)).toBe(bytes(saved));
    });

    test("a version 7 save bakes its lists again", () => {
        const r = makeRig();
        buildScene(r);
        const { saved, graph } = capture(r);
        const old = structuredClone(saved) as unknown as { context: { displayLists: [number, Record<string, SaveValue>][]; listScratch?: SaveValue } };
        delete old.context.listScratch;
        withSingleImages(old.context as unknown as Record<string, SaveValue>);
        for (const [, list] of old.context.displayLists) list.prebaked = [{ kind: "verts", mode: GL_TRIANGLES, count: 3, flatVerts: "a blob" }];
        const migration = savestateParticipants.migrationFor("opengl32", { version: 7, schemaHash: "ee465be233d41992" })!;
        const restored = makeRig();
        restoreInto(restored, migration.migrate(old as unknown as SaveValue), graph);
        expect(restored.ctx.displayLists.get(1)).toEqual(r.ctx.displayLists.get(1)!);
        expect(bytes(capture(restored).saved)).toBe(bytes(saved));
    });

    test("a version 8 save has the same blending for colour and alpha, and the same stencil for both faces", () => {
        const r = makeRig();
        buildScene(r);
        r.call("glBlendFunc", 0x0302, 0x0303);
        r.call("glStencilFunc", 0x0207, 5, 0x7F);
        r.call("glStencilOp", 0x1E01, 0x1E02, 0x1E03);
        r.call("glStencilMask", 0x3C);
        const { saved, graph } = capture(r);
        const old = structuredClone(saved) as unknown as { context: Record<string, SaveValue> & { textureUnits: SaveValue[] } };
        for (const name of ["blendSrcAlpha", "blendDstAlpha", "blendEquationRgb", "blendEquationAlpha", "blendColor", "stencilBack"]) delete old.context[name];
        old.context.textureUnits.length = 2;
        withSingleImages(old.context);
        (old.context.objects as unknown as { reserved: number[][] }).reserved.length = 3;
        for (const [, texture] of old.context.textures as unknown as [number, Record<string, SaveValue>][]) delete texture.maxAnisotropy;
        const migration = savestateParticipants.migrationFor("opengl32", { version: 8, schemaHash: "db466857e009e4d3" })!;
        const restored = makeRig();
        restoreInto(restored, migration.migrate(old as unknown as SaveValue), graph);
        expect(restored.ctx.stencilBack).toEqual({ func: 0x0207, ref: 5, mask: 0x7F, fail: 0x1E01, zFail: 0x1E02, zPass: 0x1E03, writeMask: 0x3C });
        expect(bytes(capture(restored).saved)).toBe(bytes(saved));
    });

    test("a version 8 save has doubles as numbers in its lists where they came from memory", () => {
        const r = makeRig();
        const view = new DataView(r.mem.buffer);
        view.setFloat64(PIX, 1.5, true);
        view.setFloat64(PIX + 8, -2, true);
        r.call("glNewList", 1, GL_COMPILE);
        r.call("glTexCoord2dv", PIX);
        r.call("glMultiTexCoord1dv", 0x84C1, PIX);
        r.call("glTexCoord1d", 0, 0x40080000);
        r.call("glEndList");
        r.call("glNewList", 2, GL_COMPILE);
        r.call("glTexCoord1dv", PIX);
        const { saved, graph } = capture(r);
        const old = structuredClone(saved) as unknown as { context: { displayLists: [number, { commands: { args: number[] }[] }][]; compilingCommands: { args: number[] }[] } };
        withSingleImages(old.context as unknown as Record<string, SaveValue>);
        const [vector, indexed, scalar] = old.context.displayLists[0]![1].commands;
        expect(scalar!.args).toEqual([0, 0x40080000]);
        vector!.args = [1.5, -2];
        indexed!.args = [0x84C1, 1.5];
        old.context.compilingCommands[0]!.args = [1.5];
        const migration = savestateParticipants.migrationFor("opengl32", { version: 8, schemaHash: "db466857e009e4d3" })!;
        const restored = makeRig();
        restoreInto(restored, migration.migrate(old as unknown as SaveValue), graph);
        expect(restored.ctx.displayLists.get(1)!.commands).toEqual(r.ctx.displayLists.get(1)!.commands);
        expect(restored.ctx.compilingCommands).toEqual(r.ctx.compilingCommands);
    });

    test("a version 10 save draws with its one image, whatever the filter asks for", () => {
        const r = makeRig();
        r.call("glBindTexture", GL_TEXTURE_2D, 1);
        r.call("glTexImage2D", GL_TEXTURE_2D, 0, GL_RGBA, 4, 4, 0, GL_RGBA, GL_UNSIGNED_BYTE, PIX);
        r.call("glBindTexture", GL_TEXTURE_2D, 2);
        const { saved, graph } = capture(r);
        const old = structuredClone(saved) as { context: Record<string, SaveValue> };
        withSingleImages(old.context);
        const migration = savestateParticipants.migrationFor("opengl32", { version: 10, schemaHash: "fb415f824edae212" })!;
        const restored = makeRig();
        restoreInto(restored, migration.migrate(old as unknown as SaveValue), graph);
        const texture = restored.ctx.textures.get(1)!;
        expect(texture.images).toMatchObject([{ width: 4, height: 4, internalFormat: GL_RGBA, dirty: true }]);
        expect(levelsInUse(texture, mipChainOf(texture, true)!)).toEqual({ base: 0, count: 1 });
        expect(restored.ctx.textures.get(2)).toMatchObject({ images: [], maxLevel: 1000 });
    });

    test("a version 11 save has 2D textures only, and names that can still become anything", () => {
        const r = makeRig();
        r.call("glGenTextures", 2, PIX);
        r.call("glActiveTexture", 0x84C1);
        r.call("glBindTexture", GL_TEXTURE_2D, 5);
        r.call("glBindTexture", GL_TEXTURE_2D, 1);
        r.call("glTexImage2D", GL_TEXTURE_2D, 0, GL_RGBA, 4, 4, 0, GL_RGBA, GL_UNSIGNED_BYTE, PIX);
        r.call("glBindTexture", GL_TEXTURE_2D, 5);
        const { saved, graph } = capture(r);
        const old = structuredClone(saved) as { context: Record<string, SaveValue> };
        withSingleTarget(old.context);
        const migration = savestateParticipants.migrationFor("opengl32", { version: 11, schemaHash: "f314dee905f5052d" })!;
        const restored = makeRig();
        restoreInto(restored, migration.migrate(old as unknown as SaveValue), graph);
        expect([1, 2, 5].map(id => restored.ctx.textures.get(id)!.target)).toEqual([0, null, 0]);
        expect(bytes(capture(restored).saved)).toBe(bytes(saved));
    });

    test("blocks and the sides of a cube survive", () => {
        const r = makeRig(), GL_TEXTURE_CUBE_MAP = 0x8513, DXT1 = 0x83F1;
        for (let i = 0; i < 8; i++) r.mem[PIX + i] = i + 1;
        r.call("glBindTexture", GL_TEXTURE_CUBE_MAP, 3);
        for (let side = 0; side < 6; side++) r.call("glCompressedTexImage2D", GL_TEXTURE_CUBE_MAP + 2 + side, 0, DXT1, 4, 4, 0, 8, PIX);
        const { saved, graph } = capture(r), restored = makeRig();
        restoreInto(restored, saved, graph);
        const { target, images } = restored.ctx.textures.get(3)!;
        expect([target, images.length, restored.ctx.textureUnits[0].bound]).toEqual([1, 6, [0, 3, 0, 0]]);
        expect(images[5]).toMatchObject({ width: 4, internalFormat: DXT1, layout: "bc1-rgba-unorm", data: Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8) });
        expect(bytes(capture(restored).saved)).toBe(bytes(saved));
    });

    test("a version 12 save has two sets of texture coordinates and one texture matrix", () => {
        const r = makeRig();
        r.call("glMultiTexCoord2f", 0x84C1, bits(0.25), bits(0.75));
        r.call("glClientActiveTexture", 0x84C1);
        r.call("glTexCoordPointer", 2, 0x1406, 8, 0x5000);
        r.call("glMatrixMode", 0x1702);
        r.call("glTranslatef", bits(1), bits(2), bits(3));
        const { saved, graph } = capture(r);
        const old = structuredClone(saved) as { context: Record<string, SaveValue> };
        withTwoCoordinateSets(old.context);
        const migration = savestateParticipants.migrationFor("opengl32", { version: 12, schemaHash: "dcdaf96f8bb64f75" })!;
        const restored = makeRig();
        restoreInto(restored, migration.migrate(old as unknown as SaveValue), graph);
        expect([...restored.ctx.textureStacks[0].stack[0].slice(12)]).toEqual([1, 2, 3, 1]);
        expect([...restored.ctx.textureStacks[1].stack[0].slice(12)]).toEqual([0, 0, 0, 1]);
        expect(restored.ctx.texCoordArrays.map(({ pointer }) => pointer)).toEqual([0, 0x5000, 0, 0, 0, 0, 0, 0]);
        expect(bytes(capture(restored).saved)).toBe(bytes(saved));
    });

    test("secondary colour, fog coordinate and their arrays survive", () => {
        const r = makeRig();
        r.call("glSecondaryColor3f", bits(0.25), bits(0.5), bits(0.75));
        r.call("glFogCoordf", bits(12));
        r.call("glSecondaryColorPointer", 3, 0x1401, 4, 0x6000);
        r.call("glFogCoordPointer", 0x140A, 16, 0x7000);
        r.call("glEnableClientState", 0x8457);
        const { saved, graph } = capture(r), restored = makeRig();
        restoreInto(restored, saved, graph);
        const { secondaryColor, fogCoord } = restored.ctx.objects.vertexArray.fixed;
        expect([[...restored.ctx.currentSecondaryColor], restored.ctx.currentFogCoord]).toEqual([[0.25, 0.5, 0.75, 1], 12]);
        expect(secondaryColor).toMatchObject({ size: 3, type: 0x1401, stride: 4, pointer: 0x6000, enabled: false });
        expect(fogCoord).toMatchObject({ size: 1, type: 0x140A, stride: 16, pointer: 0x7000, enabled: true });
        expect(bytes(capture(restored).saved)).toBe(bytes(saved));
    });

    test("assembly programs, their parameters and matrices survive", () => {
        const VERTEX = 0x8620, FRAGMENT = 0x8804;
        const r = makeRig();
        [0x2091, 3, 0x2092, 2, 0x9126, 2, 0].forEach((value, i) => new DataView(r.mem.buffer).setInt32(OUT + i * 4, value, true));
        r.call("wglMakeCurrent", HDC, r.call("wglCreateContextAttribsARB", HDC, 0, OUT));
        const load = (target: number, text: string): void => {
            r.mem.set(new TextEncoder().encode(text), PIX);
            r.call("glProgramStringARB", target, 0x8875, text.length, PIX);
        };
        r.call("glGenProgramsARB", 3, OUT);
        r.call("glBindProgramARB", VERTEX, 1);
        load(VERTEX, "!!ARBvp1.0 PARAM p[2] = { program.local[9], program.env[3] }; ADD result.position, p[0], p[1]; END");
        r.call("glProgramLocalParameter4fARB", VERTEX, 9, ...[1, 2, 3, 4].map(bits));
        r.call("glProgramEnvParameter4fARB", VERTEX, 3, ...[5, 6, 7, 8].map(bits));
        load(FRAGMENT, "!!ARBfp1.0 MOV result.color, {1}; END");
        r.call("glBindProgramARB", FRAGMENT, 2);
        load(FRAGMENT, "!!ARBfp1.0 MOV result.color, {0}; END");
        for (const target of [VERTEX, FRAGMENT]) r.call("glEnable", target);
        r.call("glMatrixMode", 0x88C2);
        r.call("glTranslatef", bits(1), bits(2), bits(3));
        r.call("glDrawArrays", 4, 0, 3);
        expect(r.call("glGetError")).toBe(0);
        load(FRAGMENT, "!!ARBfp1.0 nonsense");
        const { saved, graph } = capture(r), restored = makeRig();
        restoreInto(restored, saved, graph);
        const { assembly } = restored.ctx.objects;
        expect([assembly.vertex.program.name, assembly.fragment.program.name, assembly.errorPosition]).toEqual([1, 2, 11]);
        expect(assembly.fragment.standard).toMatchObject({ name: 0, source: "!!ARBfp1.0 MOV result.color, {1}; END" });
        expect(assembly.programs.reserved()).toEqual([3]);
        expect([...restored.ctx.currentMatrix().slice(12)]).toEqual([1, 2, 3, 1]);
        expect(bytes(capture(restored).saved)).toBe(bytes(saved));
        restored.call("glDrawArrays", 4, 0, 3);
        const [executable] = [...assembly.links.values()].flatMap(pairs => [...pairs.values()]);
        expect([...executable!.floats.slice(0, 8)]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    });

    /** With a 3.2 context, whose fixed functions are programs. */
    function programRig(): Rig {
        const r = makeRig();
        [0x2091, 3, 0x2092, 2, 0x9126, 2, 0].forEach((value, i) => new DataView(r.mem.buffer).setInt32(OUT + i * 4, value, true));
        r.call("wglMakeCurrent", HDC, r.call("wglCreateContextAttribsARB", HDC, 0, OUT));
        return r;
    }

    test("a primitive that was open in a version 20 save goes on with the vertices it has", () => {
        const r = programRig(), positions = () => [0, 1, 2].map(v => [...r.ctx.vertArena.data.subarray(v * VERT_FLOATS, v * VERT_FLOATS + 2)]);
        r.call("glBegin", 4);
        expect(r.ctx.immediateProgram).not.toBeNull();
        r.ctx.immediateProgram = null;
        for (const i of [1, 2]) r.call("glVertex2f", bits(i), bits(-i));
        const { saved, graph } = capture(r), migration = savestateParticipants.migrationFor("opengl32", { version: 20, schemaHash: "40b764712609abe7" })!;
        restoreInto(r, migration.migrate(saved), graph);
        r.call("glVertex2f", bits(3), bits(-3));
        r.call("glEnd");
        expect([r.ctx.vertArena.used, positions()]).toEqual([3 * VERT_FLOATS, [[1, -1], [2, -2], [3, -3]]]);
        r.call("glBegin", 4);
        expect(r.ctx.immediateProgram).not.toBeNull();
    });

    test("a primitive of a program goes on after a restore", () => {
        const text = "!!ARBvp1.0 MOV result.position, vertex.position; MOV result.color, vertex.attrib[7]; END", r = programRig();
        r.mem.set(new TextEncoder().encode(text), PIX);
        r.call("glProgramStringARB", 0x8620, 0x8875, text.length, PIX);
        r.call("glEnable", 0x8620);
        const vertex = (rig: Rig, i: number) => {
            rig.call("glVertexAttrib4f", 7, ...[i, 2, 3, 4].map(bits));
            rig.call("glVertex2f", bits(i), bits(-i));
        };
        r.call("glBegin", 0);
        for (const i of [1, 2]) vertex(r, i);
        const { saved, graph } = capture(r), restored = makeRig();
        restoreInto(restored, saved, graph);
        expect(bytes(capture(restored).saved)).toBe(bytes(saved));
        for (const rig of [r, restored]) {
            vertex(rig, 3);
            rig.call("glEnd");
            const [{ vertices }] = new PacketReader().take(rig.ctx);
            expect(vertices).toEqual([1, 2, 3].map(i => [[i, -i, 0, 1], [i, 2, 3, 4]]));
        }
    });

    test("a version 13 save has no assembly programs", () => {
        const r = makeRig();
        buildScene(r);
        const { saved, graph } = capture(r);
        const old = structuredClone(saved) as { context: Record<string, SaveValue> };
        withoutAssembly(old.context);
        const migration = savestateParticipants.migrationFor("opengl32", { version: 13, schemaHash: "ee5c1c14b12b1fea" })!;
        const restored = makeRig();
        restoreInto(restored, migration.migrate(old as unknown as SaveValue), graph);
        expect(bytes(capture(restored).saved)).toBe(bytes(saved));
    });

    test("a version 14 save generates the coordinates of the first unit", () => {
        const r = makeRig();
        for (const [unit, name] of [[1, 0x0DE1], [0, 0x0C60], [0, 0x0C63]]) {
            r.call("glActiveTexture", 0x84C0 + unit);
            r.call("glEnable", name);
        }
        r.call("glTexGeni", 0x2003, 0x2500, 0x2401);
        buildScene(r);
        const { saved, graph } = capture(r);
        const old = structuredClone(saved) as { context: Record<string, SaveValue> };
        withSharedGeneration(old.context);
        const migration = savestateParticipants.migrationFor("opengl32", { version: 14, schemaHash: "5f77778cdb2ff150" })!;
        const restored = makeRig();
        restoreInto(restored, migration.migrate(old as unknown as SaveValue), graph);
        expect(restored.ctx.textureGeneration.map(({ enabled }) => enabled)).toEqual([9, 0, 0, 0, 0, 0, 0, 0]);
        expect(bytes(capture(restored).saved)).toBe(bytes(saved));
    });

    test("textures of versions 15 and 16 do without what came later", () => {
        const later = { swizzle: 5 | 5 << 3 | 5 << 6 | 1 << 9, wrapR: 0x812D, lodBias: -0.5, borderColor: [1, 0, 0.5, 1] };
        const { swizzle, wrapR, lodBias, borderColor } = createTexture(0, null);
        const r = makeRig();
        r.call("glBindTexture", GL_TEXTURE_2D, 7);
        const [texture] = r.ctx.textures.values();
        Object.assign(texture, later);
        const { saved, graph } = capture(r), restored = makeRig();
        restoreInto(restored, saved, graph);
        expect(restored.ctx.textures.get(texture.id)).toMatchObject(later);
        for (const [version, schemaHash, takeBack, expected] of [
            [16, "64f86a7aa1ca84a6", withoutBorders, { ...later, wrapR, lodBias, borderColor }],
            [15, "3f8b2421dbe4aca5", withoutSwizzles, { swizzle, wrapR, lodBias, borderColor }],
        ] as const) {
            const old = structuredClone(saved) as { context: Record<string, SaveValue> };
            takeBack(old.context);
            restoreInto(restored, savestateParticipants.migrationFor("opengl32", { version, schemaHash })!.migrate(old as unknown as SaveValue), graph);
            expect(restored.ctx.textures.get(texture.id)).toMatchObject(expected);
        }
    });

    test("a version 17 save has its pixels in the byte order of the PC", () => {
        const r = makeRig(), order = (rig: Rig) => [rig.ctx.unpackSwapBytes, rig.ctx.unpackLsbFirst, rig.ctx.packSwapBytes, rig.ctx.packLsbFirst];
        for (const name of [0x0CF0, 0x0D01]) r.call("glPixelStorei", name, 1);
        const { saved, graph } = capture(r), restored = makeRig();
        restoreInto(restored, saved, graph);
        expect(order(restored)).toEqual([true, false, false, true]);
        const old = structuredClone(saved) as { context: Record<string, SaveValue> };
        withOneByteOrder(old.context);
        restoreInto(restored, savestateParticipants.migrationFor("opengl32", { version: 17, schemaHash: "ca3b8ca069c43ce8" })!.migrate(old as unknown as SaveValue), graph);
        expect(order(restored)).toEqual([false, false, false, false]);
    });

    test("a version 19 save has empty stacks, and new values of what nothing draws with", () => {
        const r = makeRig();
        buildScene(r);
        r.call("glEnd");
        const { saved, graph } = capture(r), old = structuredClone(saved) as { context: Record<string, SaveValue> };
        withoutStacks(old.context);
        const restored = makeRig();
        restored.call("glPushAttrib", -1);
        restored.call("glPushClientAttrib", -1);
        restoreInto(restored, savestateParticipants.migrationFor("opengl32", { version: 19, schemaHash: "e4f6a3cb08afa775" })!.migrate(old as unknown as SaveValue), graph);
        expect(restored.ctx).toMatchObject(LATE_STATE);
        expect(restored.ctx.objects.clientAttributes).toEqual({ depth: 0, records: [] });
        expect(bytes(capture(restored).saved)).toBe(bytes(saved));
    });

    test("both attribute stacks survive, with the buffers that only a saved array still has", () => {
        const r = makeRig(), HINT = 0x0C50, state = (rig: Rig) => [
            [...rig.ctx.currentColor], rig.ctx.enableFlags.has(GL_DEPTH_TEST), rig.ctx.hints.get(HINT), rig.ctx.textures.get(7)!.minFilter, rig.ctx.unpackAlignment,
            rig.ctx.vertexArray.pointer, rig.ctx.vertexArray.buffer?.name, rig.ctx.attributeStack.depth, rig.ctx.objects.clientAttributes.depth,
        ];
        (r.ctx.process as unknown as { memory: unknown }).memory = { alloc: () => 0x8000, free: () => {} };
        r.call("glBindBuffer", 0x8892, 5);
        r.call("glBufferData", 0x8892, 64, 0, 0x88E4);
        r.call("glVertexPointer", 3, 0x1406, 0, 16);
        r.call("glPixelStorei", 0x0CF5, 1);
        r.call("glColor4f", ...[0.25, 0.5, 0.75, 1].map(bits));
        r.call("glEnable", GL_DEPTH_TEST);
        r.call("glHint", HINT, 0x1102);
        r.call("glBindTexture", GL_TEXTURE_2D, 7);
        r.call("glTexParameteri", GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
        const before = state(r);
        r.call("glPushAttrib", -1);
        r.call("glPushClientAttrib", -1);
        r.call("glPushAttrib", 1);
        r.call("glPopAttrib");
        r.call("glColor4f", 0, 0, 0, 0);
        r.call("glDisable", GL_DEPTH_TEST);
        r.call("glHint", HINT, 0x1101);
        r.call("glTexParameteri", GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, 0x2600);
        r.call("glPixelStorei", 0x0CF5, 8);
        r.call("glBindBuffer", 0x8892, 0);
        r.call("glVertexPointer", 2, 0x1406, 0, 0x4000);
        new DataView(r.mem.buffer).setUint32(OUT, 5, true);
        r.call("glDeleteBuffers", 1, OUT);
        const { saved, graph } = capture(r), restored = makeRig();
        restoreInto(restored, saved, graph);
        expect(state(restored)).toEqual(state(r));
        expect(restored.ctx.attributeStack.records.length).toBe(1);
        expect(bytes(capture(restored).saved)).toBe(bytes(saved));
        restored.call("glPopClientAttrib");
        restored.call("glPopAttrib");
        expect(state(restored)).toEqual(before);
    });

    test("a version 18 save has fog by depth, and no bias of a texture unit", () => {
        const r = makeRig();
        r.ctx.fogCoordSource = 0x8451;
        r.ctx.textureUnits[1].lodBias = -2;
        const { saved, graph } = capture(r), restored = makeRig();
        restoreInto(restored, saved, graph);
        expect([restored.ctx.fogCoordSource, restored.ctx.textureUnits[1].lodBias]).toEqual([0x8451, -2]);
        const old = structuredClone(saved) as { context: Record<string, SaveValue> };
        withDepthFog(old.context);
        restoreInto(restored, savestateParticipants.migrationFor("opengl32", { version: 18, schemaHash: "be8d38a26fc5dd1c" })!.migrate(old as unknown as SaveValue), graph);
        expect([restored.ctx.fogCoordSource, restored.ctx.textureUnits[1].lodBias]).toEqual([0x8452, 0]);
    });

    test("quadrics of version 21 get the numbers of GLU, and keep what a program has set", () => {
        const r = makeRig(), { saved, graph } = capture(r), fresh = { normals: 100001, texture: false, orientation: 100002, drawStyle: 100004 };
        const { context, ...rest } = structuredClone(saved) as { context: Record<string, SaveValue> };
        withSingleOutput(context);
        const old = { ...rest, context, glu: { nextQuadricId: 4, quadrics: [[1, fresh], [2, { normals: 100002, texture: true, orientation: 100021, drawStyle: 100011 }]] } };
        restoreInto(makeRig(), savestateParticipants.migrationFor("opengl32", { version: 21, schemaHash: "5302a886ea5c90c8" })!.migrate(old as unknown as SaveValue), graph);
        expect(captureGluState()).toEqual({ nextQuadricId: 4, quadrics: [
            [1, { normals: 100000, texture: false, orientation: 100020, drawStyle: 100012 }], [2, { normals: 100002, texture: true, orientation: 100021, drawStyle: 100011 }],
        ] });
        new Glu32().reset();
    });

    test("frame buffer objects and renderbuffers survive, with images that nobody names any more", () => {
        const COLOR = 0x8CE0, FRAMEBUFFER = 0x8D40, READ = 0x8CA8, RENDERBUFFER = 0x8D41, r = programRig(), view = new DataView(r.mem.buffer);
        const generate = (kind: string, count: number): void => { r.call(`glGen${kind}`, count, OUT); };
        const state = (rig: Rig) => {
            const { drawFramebuffer, readFramebuffer, renderbuffer, framebuffers, renderbuffers } = rig.ctx.objects;
            return {
                bound: [drawFramebuffer.name, readFramebuffer.name, renderbuffer?.id], buffers: [rig.ctx.drawBuffers[0], rig.ctx.readBuffer, drawFramebuffer.readBuffer],
                images: [...framebuffers].map(({ name, color, depth, stencil }) => [name, ...[...color, depth, stencil].map(image => image && [image.texture.id, image.index])]),
                status: [FRAMEBUFFER, READ].map(target => rig.call("glCheckFramebufferStatus", target)), storages: [...renderbuffers].map(({ id }) => id),
                sameStorage: drawFramebuffer.color[1]?.texture === rig.ctx.textures.get(-2),
            };
        };
        generate("Framebuffers", 3);
        generate("Renderbuffers", 3);
        r.call("glBindTexture", GL_TEXTURE_2D, 7);
        for (const level of [0, 1]) r.call("glTexImage2D", GL_TEXTURE_2D, level, GL_RGBA, 8 >> level, 8 >> level, 0, GL_RGBA, GL_UNSIGNED_BYTE, 0);
        for (const [name, format] of [[1, 0x88F0], [2, 0x8058]]) {
            r.call("glBindRenderbuffer", RENDERBUFFER, name);
            r.call("glRenderbufferStorage", RENDERBUFFER, format, 4, 4);
        }
        r.call("glBindFramebuffer", READ, 1);
        r.call("glFramebufferRenderbuffer", READ, COLOR, RENDERBUFFER, 2);
        r.call("glBindFramebuffer", FRAMEBUFFER, 2);
        r.call("glFramebufferTexture2D", FRAMEBUFFER, COLOR, GL_TEXTURE_2D, 7, 1);
        r.call("glFramebufferRenderbuffer", FRAMEBUFFER, COLOR + 1, RENDERBUFFER, 2);
        r.call("glFramebufferRenderbuffer", FRAMEBUFFER, 0x821A, RENDERBUFFER, 1);
        r.call("glDrawBuffer", COLOR + 1);
        r.call("glReadBuffer", 0);
        r.call("glBindFramebuffer", READ, 1);
        r.call("glBindFramebuffer", 0x8CA9, 0);
        view.setUint32(OUT, 1, true);
        r.call("glDeleteRenderbuffers", 1, OUT);
        r.call("glBindFramebuffer", 0x8CA9, 2);
        r.call("glClear", 0x4100);
        const { saved, graph } = capture(r), restored = makeRig();
        restoreInto(restored, saved, graph);
        expect(state(restored)).toEqual(state(r));
        expect(state(r)).toMatchObject({ bound: [2, 1, -2], buffers: [COLOR + 1, COLOR, 0], status: [0x8CD5, 0x8CD5], storages: [-2], sameStorage: true });
        expect(bytes(capture(restored).saved)).toBe(bytes(saved));
        for (const rig of [r, restored]) {
            rig.call("glDrawBuffer", COLOR);
            rig.call("glClear", 0x4000);
            rig.call("glGenFramebuffers", 1, OUT);
            // Both write to the memory of the newer one.
            expect([rig.ctx.commands.count, rig.call("glGetError"), new DataView(restored.mem.buffer).getUint32(OUT, true)]).toEqual([r.ctx.commands.count, 0, 4]);
        }
        expect(restored.ctx.commands.i32.slice(0, r.ctx.commands.count * CMD_I32)).toEqual(r.ctx.commands.i32.slice(0, r.ctx.commands.count * CMD_I32));
    });

    test("a version 22 save draws to the window, with its buffers", () => {
        const r = makeRig(), buffers = (rig: Rig) => {
            const { drawFramebuffer, readFramebuffer } = rig.ctx.objects;
            return [drawFramebuffer.name, readFramebuffer.name, drawFramebuffer.drawBuffers[0], readFramebuffer.readBuffer, rig.ctx.drawBuffers[0], rig.ctx.readBuffer];
        };
        buildScene(r);
        r.call("glEnd");
        r.call("glDrawBuffer", 0x0404);
        r.call("glReadBuffer", 0x0404);
        const { saved, graph } = capture(r), old = structuredClone(saved) as { context: Record<string, SaveValue> & { objects: Record<string, SaveValue> } };
        withSingleOutput(old.context);
        for (const name of ["framebuffers", "renderbuffers", "drawFramebuffer", "readFramebuffer", "renderbuffer"]) {
            expect(old.context.objects).toHaveProperty(name);
            delete old.context.objects[name];
        }
        const restored = makeRig();
        restoreInto(restored, savestateParticipants.migrationFor("opengl32", { version: 22, schemaHash: "5302a886ea5c90c8" })!.migrate(old as unknown as SaveValue), graph);
        expect(buffers(restored)).toEqual([0, 0, 0x0404, 0x0404, 0x0404, 0x0404]);
        expect(bytes(capture(restored).saved)).toBe(bytes(saved));
    });

    test("images with samples survive, and every image of a version 23 save has one", () => {
        const RENDERBUFFER = 0x8D41, r = programRig();
        r.call("glGenRenderbuffers", 2, OUT);
        for (const [name, samples] of [[1, 2], [2, 0]]) {
            r.call("glBindRenderbuffer", RENDERBUFFER, name);
            r.call("glRenderbufferStorageMultisample", RENDERBUFFER, samples, 0x8058, 4, 4);
        }
        const samplesOf = (rig: Rig): unknown[] => [-1, -2].map(id => rig.ctx.textures.get(id)?.images[0]?.samples);
        const { saved, graph } = capture(r), restored = makeRig();
        restoreInto(restored, saved, graph);
        expect(samplesOf(restored)).toEqual([4, 0]);
        expect(bytes(capture(restored).saved)).toBe(bytes(saved));

        const old = structuredClone(saved) as unknown as { context: Record<string, SaveValue> & { textures: [number, { images: (Record<string, SaveValue> | null)[] }][] } };
        withSingleOutput(old.context);
        for (const [, { images }] of old.context.textures) for (const image of images) if (image) delete image.samples;
        restoreInto(restored, savestateParticipants.migrationFor("opengl32", { version: 23, schemaHash: "a8e679f3c083979d" })!.migrate(old as unknown as SaveValue), graph);
        expect(samplesOf(restored)).toEqual([0, 0]);
    });

    test("outputs survive with their buffers, masks and blending, and those of a version 24 save have the same", () => {
        const r = programRig(), old = makeRig();
        const state = ({ ctx }: Rig) => [ctx.colorMasks >>> 0, ctx.blendedOutputs, ...ctx.drawBuffers.slice(0, 3), ...ctx.objects.drawFramebuffer.drawBuffers.slice(0, 3)];
        r.call("glGenFramebuffers", 1, OUT);
        r.call("glBindFramebuffer", 0x8D40, 1);
        new Int32Array(r.mem.buffer, OUT, 3).set([0x8CE1, 0, 0x8CE0]);
        r.call("glDrawBuffers", 3, OUT);
        r.call("glColorMaski", 2, 0, 1, 1, 0);
        r.call("glEnablei", 0x0BE2, 1);
        r.call("glPushAttrib", 0x4000);
        r.call("glColorMask", 1, 0, 0, 1);
        r.call("glEnable", 0x0BE2);
        r.call("glDrawBuffer", 0);
        const { saved, graph } = capture(r), restored = makeRig(r.mem);
        restoreInto(restored, saved, graph);
        expect(bytes(capture(restored).saved)).toBe(bytes(saved));
        const before = structuredClone(saved) as { context: Record<string, SaveValue> };
        withSingleOutput(before.context);
        restoreInto(old, savestateParticipants.migrationFor("opengl32", { version: 24, schemaHash: "7bc07d053f00243f" })!.migrate(before as unknown as SaveValue), graph);
        for (const rig of [r, restored, old]) expect(state(rig)).toEqual([0x99999999, 0xFF, 0, 0, 0, 0, 0, 0]);
        for (const rig of [r, restored, old]) rig.call("glPopAttrib");
        for (const rig of [r, restored]) expect(state(rig)).toEqual([0xFFFFF6FF, 2, 0x8CE1, 0, 0x8CE0, 0x8CE1, 0, 0x8CE0]);
        expect(state(old)).toEqual([0xFFFFFFFF, 0, 0x8CE1, 0, 0, 0x8CE1, 0, 0]);
    });

    test("textures that make their own levels survive, also behind glPushAttrib, and those of a version 25 save do not", () => {
        const r = programRig(), old = makeRig(), made = ({ ctx }: Rig) => ctx.textures.get(3)?.generateMipmap;
        r.call("glBindTexture", GL_TEXTURE_2D, 3);
        r.call("glTexParameteri", GL_TEXTURE_2D, 0x8191, 1);
        r.call("glPushAttrib", 0x40000);
        r.call("glTexParameteri", GL_TEXTURE_2D, 0x8191, 0);
        const { saved, graph } = capture(r), restored = makeRig(r.mem);
        restoreInto(restored, saved, graph);
        expect(bytes(capture(restored).saved)).toBe(bytes(saved));
        const before = structuredClone(saved) as { context: Record<string, SaveValue> };
        withGivenLevels(before.context);
        restoreInto(old, savestateParticipants.migrationFor("opengl32", { version: 25, schemaHash: "c79f0c1c492be300" })!.migrate(before as unknown as SaveValue), graph);
        expect([r, restored, old].map(made)).toEqual([false, false, false]);
        for (const rig of [r, restored, old]) rig.call("glPopAttrib");
        expect([r, restored, old].map(made)).toEqual([true, true, false]);
    });

    test("a comparison survives with the depth values, also behind glPushAttrib, and a version 26 save has none", () => {
        const r = programRig(), old = makeRig(), read = ({ ctx }: Rig) => { const { depthMode, compareMode, compareFunc } = ctx.textures.get(3)!; return [depthMode, compareMode, compareFunc]; };
        r.call("glBindTexture", GL_TEXTURE_2D, 3);
        for (const [name, value] of [[0x884B, 0x8049], [0x884C, 0x884E], [0x884D, 0x204]]) r.call("glTexParameteri", GL_TEXTURE_2D, name, value);
        new Uint32Array(r.mem.buffer, OUT, 1)[0] = 0x12345678;
        r.call("glTexImage2D", GL_TEXTURE_2D, 0, 0x88F0, 1, 1, 0, 0x84F9, 0x84FA, OUT);
        r.call("glPushAttrib", 0x40000);
        r.call("glTexParameteri", GL_TEXTURE_2D, 0x884C, 0);
        const { saved, graph } = capture(r), restored = makeRig(r.mem);
        restoreInto(restored, saved, graph);
        expect(bytes(capture(restored).saved)).toBe(bytes(saved));
        expect([...restored.ctx.textures.get(3)!.images[0]!.data!]).toEqual([0x78, 0x56, 0x34, 0x12]);
        const before = structuredClone(saved) as { context: Record<string, SaveValue> };
        withoutDepthTextures(before.context);
        restoreInto(old, savestateParticipants.migrationFor("opengl32", { version: 26, schemaHash: "11d448b67e5a87c0" })!.migrate(before as unknown as SaveValue), graph);
        expect([r, restored, old].map(read)).toEqual([[0x8049, 0, 0x204], [0x8049, 0, 0x204], [0x1909, 0, 0x203]]);
        for (const rig of [r, restored, old]) rig.call("glPopAttrib");
        expect([r, restored, old].map(read)).toEqual([[0x8049, 0x884E, 0x204], [0x8049, 0x884E, 0x204], [0x1909, 0, 0x203]]);
    });

    test("queries survive with their samples and a query that is active, and a version 27 save has none", () => {
        const SAMPLES_PASSED = 0x8914, r = programRig(), old = makeRig(), read = ({ ctx: { objects: { queries, activeQuery } } }: Rig): unknown[] => [[...queries].map(({ name, samples, isAvailable }) => [name, samples, isAvailable]), activeQuery?.name];
        r.call("glGenQueries", 3, OUT);
        r.call("glBeginQuery", SAMPLES_PASSED, 1);
        r.call("glEndQuery", SAMPLES_PASSED);
        r.ctx.objects.queries.get(1)!.samples = 77;
        r.call("glBeginQuery", SAMPLES_PASSED, 2);
        const { saved, graph } = capture(r), restored = makeRig(r.mem);
        restoreInto(restored, saved, graph);
        expect(read(restored)).toEqual([[[1, 77, true], [2, 0, true]], 2]);
        expect(restored.ctx.objects.activeQuery).toBe(restored.ctx.objects.queries.get(2)!);
        expect(restored.ctx.objects.activeQuery!.number).toBeGreaterThan(r.ctx.objects.activeQuery!.number);
        restored.call("glGenQueries", 1, OUT);
        expect(new Uint32Array(r.mem.buffer, OUT, 1)[0]).toBe(4);
        const before = structuredClone(saved) as unknown as { context: { objects: { reserved: number[][] } & Record<string, unknown> } }, { objects } = before.context;
        expect(objects.reserved.pop()).toEqual([3]);
        delete objects.queries;
        delete objects.activeQuery;
        restoreInto(old, savestateParticipants.migrationFor("opengl32", { version: 27, schemaHash: "136a7a9e275d0d6c" })!.migrate(before as unknown as SaveValue), graph);
        expect(read(old)).toEqual([[], undefined]);
    });

    test("volumes survive with the answer of their proxy, and every image of a version 29 save is flat", () => {
        const D3 = 0x806F, r = programRig(), old = makeRig(), read = ({ ctx }: Rig): unknown[] =>
            [...[3, 4].map(id => ctx.textures.get(id)!.images.map(image => image && [image.depth, image.data?.length])), ctx.proxyTextureDepth];
        r.call("glBindTexture", GL_TEXTURE_2D, 3);
        r.call("glTexImage2D", GL_TEXTURE_2D, 0, GL_RGBA, 2, 2, 0, GL_RGBA, GL_UNSIGNED_BYTE, PIX);
        r.call("glBindTexture", D3, 4);
        r.call("glTexImage3D", D3, 0, GL_RGBA, 2, 2, 3, 0, GL_RGBA, GL_UNSIGNED_BYTE, PIX);
        r.call("glTexImage3D", 0x8070, 0, GL_RGBA, 2, 2, 5, 0, GL_RGBA, GL_UNSIGNED_BYTE, 0);
        const { saved, graph } = capture(r), restored = makeRig(r.mem);
        restoreInto(restored, saved, graph);
        expect(read(restored)).toEqual([[[1, 16]], [[3, 48]], 5]);
        expect(bytes(capture(restored).saved)).toBe(bytes(saved));
        const before = structuredClone(saved) as unknown as { context: Record<string, SaveValue> & { textures: [number, { images: Record<string, SaveValue>[] }][] } };
        before.context.textures = before.context.textures.filter(([id]) => id !== 4);
        for (const [, { images }] of before.context.textures) for (const image of images) delete image.depth;
        delete before.context.proxyTextureDepth;
        restoreInto(old, savestateParticipants.migrationFor("opengl32", { version: 29, schemaHash: "52b11e1caaa20ada" })!.migrate(before as unknown as SaveValue), graph);
        expect([old.ctx.textures.get(3)!.images[0]!.depth, old.ctx.proxyTextureDepth]).toEqual([1, 1]);
    });

    test("the schema is version 30 with a pinned hash", () => {
        const r = makeRig();
        expect(r.participant.version).toBe(30);
        expect(savestateParticipants.schemas().opengl32).toEqual({ version: 30, schemaHash: "f73cf801cd4d4375" });
    });
});

test("the active OpenGL display gamma ramp survives an image restore", () => {
    const rig = makeRig();
    const render = System.getInstance().services.render;
    const previous = render.getActive();
    const gammaBefore = gammaService.captureRamp();
    cleanups.push(() => {
        render.setActive(previous);
        gammaService.restoreRamp(gammaBefore);
    });
    render.setActive(rig.ctx.presenter);
    const ramp = {
        red: new Float32Array(256).fill(0.25), green: new Float32Array(256).fill(0.5),
        blue: new Float32Array(256).fill(0.75), isIdentity: false,
    };
    gammaService.restoreRamp(ramp);
    const {saved, graph} = capture(rig);
    gammaService.restoreRamp(null);
    restoreInto(rig, saved, graph);
    expect(gammaService.captureRamp()).toEqual(ramp);
});

describe("the OpenGL display gamma ramp across a restore to default", () => {
    function setup() {
        const rig = makeRig();
        const render = System.getInstance().services.render;
        const previous = render.getActive();
        const gammaBefore = gammaService.captureRamp();
        const calls: string[] = [];
        const backend = {
            updateGammaLUT: (_r: Float32Array, _g: Float32Array, _b: Float32Array, identity: boolean) => { calls.push(identity ? "identity" : "ramp"); },
            clearGammaLUT: () => { calls.push("clear"); },
        };
        const backendSpy = spyOn(render, "getBackend").mockReturnValue(backend as never);
        cleanups.push(() => {
            backendSpy.mockRestore();
            render.setActive(previous);
            gammaService.restoreRamp(gammaBefore);
        });
        render.setActive(rig.ctx.presenter);
        return { rig, calls };
    }

    const tinted = () => ({
        red: new Float32Array(256).fill(0.25), green: new Float32Array(256).fill(0.5),
        blue: new Float32Array(256).fill(0.75), isIdentity: false,
    });

    function guestRamp(): Uint16Array {
        const mem = new Uint8Array(16 + 1536);
        expect(gammaService.writeToGuest(mem, 16)).toBe(true);
        return new Uint16Array(mem.buffer, 16, 768);
    }

    test("a save taken before any ramp was set restores to identity over a later ramp", () => {
        const { rig, calls } = setup();
        gammaService.restoreRamp(null);
        const { saved, graph } = capture(rig);
        expect(saved).toHaveProperty("gamma", null);
        const generation = gammaService.getGeneration();
        gammaService.restoreRamp(tinted());
        expect(guestRamp()[0]).not.toBe(0);
        calls.length = 0;
        restoreInto(rig, saved, graph);
        expect(gammaService.captureRamp()).toBeNull();
        expect(gammaService.getGeneration()).toBeGreaterThan(generation);
        const ramp = guestRamp();
        for (let i = 0; i < 256; i++) {
            expect(ramp[i]).toBe(i * 257);
            expect(ramp[256 + i]).toBe(i * 257);
            expect(ramp[512 + i]).toBe(i * 257);
        }
        expect(calls).toEqual(["clear"]);
    });

    test("a pre-gamma version 4 save leaves the current ramp alone", () => {
        const { rig } = setup();
        gammaService.restoreRamp(null);
        const { saved, graph } = capture(rig);
        const legacy = { ...(saved as Record<string, SaveValue>) };
        delete legacy.gamma;
        const ramp = tinted();
        gammaService.restoreRamp(ramp);
        restoreInto(rig, legacy, graph);
        expect(gammaService.captureRamp()).toEqual(ramp);
    });
});

test("filled polygon offset is stored per draw and stops when disabled", () => {
    const r = makeRig();
    const offsetFill = 0x8037;
    const draw = () => {
        r.call("glBegin", GL_TRIANGLES);
        r.call("glVertex3f", bits(0), bits(0), bits(0));
        r.call("glVertex3f", bits(1), bits(0), bits(0));
        r.call("glVertex3f", bits(0), bits(1), bits(0));
        r.call("glEnd");
    };
    r.call("glEnable", offsetFill);
    r.call("glPolygonOffset", bits(-1), bits(-2));
    draw();
    r.call("glDisable", offsetFill);
    draw();
    expect(r.ctx.commands.count).toBe(2);
    expect(r.ctx.commands.f32[CF_POLYGON_OFFSET_FACTOR]).toBe(-1);
    expect(r.ctx.commands.f32[CF_POLYGON_OFFSET_UNITS]).toBe(-2);
    expect(r.ctx.commands.f32[CMD_F32 + CF_POLYGON_OFFSET_FACTOR]).toBe(0);
    expect(r.ctx.commands.f32[CMD_F32 + CF_POLYGON_OFFSET_UNITS]).toBe(0);

    const { saved, graph } = capture(r);
    const restored = makeRig();
    restoreInto(restored, saved, graph);
    expect(restored.ctx.commands.f32[CF_POLYGON_OFFSET_FACTOR]).toBe(-1);
    expect(restored.ctx.commands.f32[CF_POLYGON_OFFSET_UNITS]).toBe(-2);

    const legacy = new Float32Array(2 * LEGACY_CMD_F32), integers = new Int32Array(2 * LEGACY_CMD_I32);
    for (let i = 0; i < 2; i++) {
        const base = i * CMD_F32;
        legacy.set(r.ctx.commands.f32.subarray(base, base + LEGACY_CMD_F32), i * LEGACY_CMD_F32);
        integers.set(r.ctx.commands.i32.subarray(i * CMD_I32, i * CMD_I32 + LEGACY_CMD_I32), i * LEGACY_CMD_I32);
    }
    const { context: { commands } } = saved as { context: { commands: { f32: string; i32: string } } };
    commands.f32 = graph.blob(new Uint8Array(legacy.buffer));
    commands.i32 = graph.blob(new Uint8Array(integers.buffer));
    restoreInto(restored, saved, graph);
    expect(restored.ctx.commands.count).toBe(2);
    expect(restored.ctx.commands.f32[CF_POLYGON_OFFSET_FACTOR]).toBe(0);
    expect(restored.ctx.commands.f32[CF_POLYGON_OFFSET_UNITS]).toBe(0);
    expect(restored.ctx.commands.i32.slice(0, 2 * CMD_I32)).toEqual(r.ctx.commands.i32.slice(0, 2 * CMD_I32));
});
