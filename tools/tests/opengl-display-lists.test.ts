import { describe, expect, test } from "bun:test";
import { openglIcdModule } from "../../src/worker/api/openglicd.api";
import { opengl32Module } from "../../src/worker/api/opengl32.api";
import { VERT_FLOATS } from "../../src/worker/modules/opengl32/context";
import { isProxyImage, listRecorder } from "../../src/worker/modules/opengl32/list-recorder";
import { captureOpenGL, createRestoreDebt, OPENGL32_SCHEMA, restoreOpenGL } from "../../src/worker/modules/opengl32/savestate";
import { createWglState } from "../../src/worker/modules/opengl32/wgl";
import { openGLRig } from "./helpers/opengl-rig";
import { preserveMemBinding } from "./helpers/scoped-process-state";
import { doubleWords } from "./helpers/stack-words";

preserveMemBinding();

const GL_COMPILE = 0x1300, GL_COMPILE_AND_EXECUTE = 0x1301;
const GL_POINTS = 0, GL_TRIANGLES = 4, GL_QUADS = 7;
const GL_FLOAT = 0x1406, GL_UNSIGNED_BYTE = 0x1401, GL_UNSIGNED_SHORT = 0x1403;
const GL_TEXTURE_2D = 0x0DE1, GL_TEXTURE0 = 0x84C0, GL_RGB = 0x1907, GL_RGBA = 0x1908;
const GL_LIGHTING = 0x0B50, GL_BLEND = 0x0BE2, GL_CURRENT_BIT = 1;
const GL_VERTEX_ARRAY = 0x8074, GL_NORMAL_ARRAY = 0x8075, GL_COLOR_ARRAY = 0x8076;
const DATA = 0x1000, OTHER = 0x2000, HIGH = 0x80000;

const bits = (value: number): number => new Uint32Array(new Float32Array([value]).buffer)[0];

type Rig = ReturnType<typeof openGLRig>;

/** Everything the context holds, except for the lists themselves. */
function stateOf(r: Rig): Record<string, unknown> {
    const blobs: Uint8Array[] = [];
    const { context } = captureOpenGL(r.context(), createWglState(), { blob: (bytes: Uint8Array) => `blob ${blobs.push(bytes)} ${bytes}` } as never);
    const { displayLists: _lists, compilingList: _list, compilingListMode: _mode, compilingCommands: _commands, listScratch: _scratch, ...rest } = context;
    return rest;
}

const floats = (r: Rig, at: number, ...values: number[]) => new Float32Array(r.mem.buffer, at, values.length).set(values);
const drawn = (r: Rig) => Array.from(r.context().vertArena.data.subarray(0, r.context().vertArena.used));
const color = (r: Rig, red: number, green: number, blue: number) => r.call("glColor3f", bits(red), bits(green), bits(blue));
const vertex = (r: Rig, x: number, y: number) => r.call("glVertex3f", bits(x), bits(y), bits(0));

function compile(r: Rig, list: number, calls: () => void, mode = GL_COMPILE): void {
    r.call("glNewList", list, mode);
    calls();
    r.call("glEndList");
}

describe("data behind the pointers of a list", () => {
    const f = (...values: number[]) => new Uint8Array(new Float32Array(values).buffer);
    const d = (...values: number[]) => new Uint8Array(new Float64Array(values).buffer);
    const i = (...values: number[]) => new Uint8Array(new Int32Array(values).buffer);
    const matrix = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 17];
    const cases: [name: string, before: number[], data: Uint8Array][] = [
        ["glMaterialfv", [0x0408, 0x1602], f(.1, .2, .3, .4)], ["glMaterialfv", [0x0404, 0x1601], f(12)], ["glMaterialiv", [0x0405, 0x1200], i(1 << 30, 5, 6, 7)],
        ["glLightfv", [0x4000, 0x1203], f(1, 2, 3, 1)], ["glLightfv", [0x4001, 0x1204], f(0, 1, 0)], ["glLightiv", [0x4000, 0x1201], i(1, 2, 3, 1 << 30)],
        ["glLightModelfv", [0x0B53], f(.5, .25, .125, 1)],
        ["glLoadMatrixf", [], f(...matrix)], ["glLoadMatrixd", [], d(...matrix)], ["glMultMatrixf", [], f(...matrix)], ["glMultMatrixd", [], d(...matrix)],
        ["glLoadTransposeMatrixf", [], f(...matrix)], ["glMultTransposeMatrixd", [], d(...matrix)],
        ["glFogfv", [0x0B66], f(.5, .6, .7, 1)], ["glFogfv", [0x0B62], f(.125)], ["glFogfv", [0x0B65], f(0x0801)], ["glFogiv", [0x0B66], i(1 << 30, 0, 0, 0)],
        ["glTexEnvfv", [0x2300, 0x2201], f(.1, .2, .3, .4)], ["glTexGenfv", [0x2000, 0x2501], f(1, 2, 3, 4)], ["glTexGendv", [0x2001, 0x2502], d(1, 2, 3, 4)],
        ["glClipPlane", [0x3000], d(1, 2, 3, 4)], ["glRasterPos3fv", [], f(.25, .5, 0)], ["glRasterPos2sv", [], new Uint8Array(new Int16Array([-1, 0]).buffer)],
    ];

    test.each(cases)("%s %p", (name, before, data) => {
        const direct = openGLRig(), listed = openGLRig();
        for (const r of [direct, listed]) {
            r.mem.set(data, DATA);
            // The name of the list is in use from now on.
            compile(r, 1, () => {});
        }
        const untouched = JSON.stringify(stateOf(listed));
        direct.call(name, ...before, DATA);
        compile(listed, 1, () => listed.call(name, ...before, DATA));
        expect(JSON.stringify(stateOf(listed))).toBe(untouched);
        listed.mem.fill(0xAA, DATA, DATA + 256);
        listed.call("glCallList", 1);
        listed.call("glCallList", 1);
        if (/Mult/.test(name)) direct.call(name, ...before, DATA);
        expect(JSON.stringify(stateOf(listed))).toBe(JSON.stringify(stateOf(direct)));
        expect(JSON.stringify(stateOf(listed))).not.toBe(untouched);
    });

    test("no pointer of a compiled call survives in the list", () => {
        const functions = [...opengl32Module.functions, ...openglIcdModule.functions];
        const pointerCalls = functions.filter(({ params }) => params.some(({ type }) => type === "ptr"));
        expect(pointerCalls.length).toBeGreaterThan(150);
        const leaks: string[] = [];
        for (const { name, params } of pointerCalls) {
            const r = openGLRig();
            if (!r.gl.exports[name]) continue;
            const record = listRecorder(name, r.gl.exports);
            if (!record || (/^gl(?!UseProgram|Uniform|VertexAttribI?\d)/.test(name) && openglIcdModule.functions.some(f => f.name === name))) continue;
            r.mem.fill(1, HIGH, HIGH + 0x4000);
            // 2 is a count, a size and a stride; types and formats only where a size depends on them.
            const args = params.map(({ name: param, type }, at) => type === "ptr" ? HIGH + at * 0x400
                : param === "type" ? GL_UNSIGNED_BYTE : param === "format" ? GL_RGB : 2);
            r.call("glNewList", 1, GL_COMPILE);
            record(r.context(), args);
            for (const { fn, args: kept, data, pointers = [] } of r.context().compilingCommands) {
                const owned = new Set(pointers.filter((_, at) => at % 2 === 0));
                if (pointers.length && !data) leaks.push(`${fn} without data`);
                kept.forEach((value, at) => { if (value >= HIGH && value < HIGH + 0x4000 && !owned.has(at)) leaks.push(`${fn}(${at})`); });
            }
        }
        expect(leaks).toEqual([]);
    });

    test("uniform arrays and matrices take count times their size", () => {
        const r = openGLRig();
        const sizes: [string, number[], number][] = [
            ["glUniform3fv", [0, 2, DATA], 24], ["glUniform4iv", [0, 5, DATA], 80], ["glUniformMatrix4fv", [0, 3, 0, DATA], 192], ["glUniformMatrix2x3fv", [0, 2, 0, DATA], 48],
            ["glCallLists", [3, 0x1408, DATA], 9], ["glPixelMapusv", [0, 7, DATA], 14], ["glVertexAttrib4Nubv", [1, DATA], 4],
            ["glMap1f", [0x0D97, 0, 0, 3, 4, DATA], 48], ["glMap2d", [0x0DB8, 0, 1, 4, 2, 0, 1, 8, 3, DATA], 8 * (4 + 16 + 4)],
            ["glCompressedTexImage2D", [GL_TEXTURE_2D, 0, 0x83F0, 4, 4, 0, 8, DATA], 8],
        ];
        r.call("glNewList", 1, GL_COMPILE);
        for (const [name, args, bytes] of sizes) {
            const scalar = name === "glVertexAttrib4Nubv" && r.gl.exports["glVertexAttrib4Nub"];
            listRecorder(name, r.gl.exports)!(r.context(), args);
            const command = r.context().compilingCommands.pop()!;
            if (scalar) expect(command.args).toHaveLength(5);
            else expect([name, command.data?.length]).toEqual([name, (bytes + 15) & ~15]);
        }
    });

    test("an image keeps the pixels that the unpack state chose at compile time", () => {
        const direct = openGLRig(), listed = openGLRig();
        for (const r of [direct, listed]) {
            for (let at = 0; at < 256; at++) r.mem[DATA + at] = at;
            r.call("glPixelStorei", 0x0CF5, 4); r.call("glPixelStorei", 0x0CF2, 5);
            r.call("glPixelStorei", 0x0CF4, 1); r.call("glPixelStorei", 0x0CF3, 2);
        }
        const image = [GL_TEXTURE_2D, 0, GL_RGB, 3, 2, 0, GL_RGB, GL_UNSIGNED_BYTE, DATA], part = [GL_TEXTURE_2D, 0, 1, 0, 2, 1, GL_RGB, GL_UNSIGNED_BYTE, DATA + 7];
        direct.call("glTexImage2D", ...image); direct.call("glTexSubImage2D", ...part);
        compile(listed, 1, () => { listed.call("glTexImage2D", ...image); listed.call("glTexSubImage2D", ...part); });
        listed.mem.fill(0, DATA, DATA + 256);
        listed.call("glPixelStorei", 0x0CF5, 8); listed.call("glPixelStorei", 0x0CF2, 0);
        listed.call("glCallList", 1);
        const [pixels, expected] = [listed, direct].map(r => [...[...r.context().textures.values()][0].images[0]!.data!]);
        expect(pixels).toEqual(expected);
        expect(new Set(expected).size).toBeGreaterThan(10);
        const { unpackAlignment, unpackRowLength, unpackSkipPixels, unpackSkipRows } = listed.context();
        expect([unpackAlignment, unpackRowLength, unpackSkipPixels, unpackSkipRows]).toEqual([8, 0, 1, 2]);
    });

    test("a bitmap that starts inside of a byte is moved to its edge", () => {
        const r = openGLRig();
        r.mem.set([0b00010110, 0b10000000, 0b00001001, 0b01000000], DATA);
        r.call("glPixelStorei", 0x0CF5, 1); r.call("glPixelStorei", 0x0CF2, 16); r.call("glPixelStorei", 0x0CF4, 3);
        r.call("glNewList", 1, GL_COMPILE);
        r.call("glBitmap", 7, 2, 0, 0, 0, 0, DATA);
        expect([...r.context().compilingCommands[0].data!]).toEqual([0b10110100, 0b01001010]);
    });

    test("the scratch grows with the data, and the old one is freed", () => {
        const r = openGLRig();
        floats(r, DATA, .5, .5, .5, 1);
        compile(r, 1, () => { r.call("glFogfv", 0x0B66, DATA); });
        compile(r, 2, () => { r.call("glTexImage2D", GL_TEXTURE_2D, 0, GL_RGBA, 64, 64, 0, GL_RGBA, GL_UNSIGNED_BYTE, DATA); });
        r.call("glCallList", 1);
        const { address } = r.context().listScratch;
        r.call("glCallList", 1);
        expect(r.context().listScratch).toEqual({ address, size: 4096 });
        r.call("glCallList", 2);
        expect(r.context().listScratch.size).toBe(1 << 14);
        expect(r.freed).toEqual([address]);
    });

    test("glFogfv has the mode as a float", () => {
        const r = openGLRig();
        floats(r, DATA, 0x0801);
        r.call("glFogfv", 0x0B65, DATA);
        expect(r.context().fogMode).toBe(0x0801);
    });

    test("without memory for the data the call is dropped with GL_OUT_OF_MEMORY", () => {
        const r = openGLRig();
        floats(r, DATA, .5, .5, .5, 1);
        compile(r, 1, () => r.call("glMaterialfv", 0x0408, 0x1600, DATA));
        (r.context().process as unknown as { memory: { alloc: () => number } }).memory.alloc = () => { throw new Error("full"); };
        r.call("glCallList", 1);
        expect(r.call("glGetError")).toBe(0x0505);
        expect(r.context().materialFrontEmission[0]).toBe(0);
    });
});

describe("draws from arrays in a list", () => {
    function arrays(r: Rig): void {
        floats(r, DATA, 0, 0, 1, 0, 0, 1, 1, 1);
        r.mem.set([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 255], DATA + 64);
        new Uint16Array(r.mem.buffer, DATA + 96, 6).set([0, 1, 2, 2, 1, 3]);
        r.call("glVertexPointer", 2, GL_FLOAT, 0, DATA); r.call("glColorPointer", 4, GL_UNSIGNED_BYTE, 0, DATA + 64);
        r.call("glEnableClientState", GL_VERTEX_ARRAY); r.call("glEnableClientState", GL_COLOR_ARRAY);
        r.call("glMultiTexCoord2f", GL_TEXTURE0, bits(.5), bits(.25));
    }
    const draws: [string, number[]][] = [
        ["glDrawArrays", [GL_TRIANGLES, 1, 3]], ["glDrawArrays", [GL_QUADS, 0, 4]],
        ["glDrawElements", [GL_TRIANGLES, 6, GL_UNSIGNED_SHORT, DATA + 96]], ["glDrawRangeElements", [GL_TRIANGLES, 0, 3, 6, GL_UNSIGNED_SHORT, DATA + 96]],
    ];
    for (const lit of [false, true]) {
        test.each(draws)(`%s %p keeps its vertices, ${lit ? "lit" : "unlit"}`, (name, args) => {
            const direct = openGLRig(), listed = openGLRig();
            for (const r of [direct, listed]) { arrays(r); if (lit) { r.call("glEnable", GL_LIGHTING); r.call("glEnable", 0x4000); r.call("glEnable", 0x0B57); } }
            direct.call(name, ...args);
            compile(listed, 1, () => listed.call(name, ...args));
            expect(listed.context().vertArena.used).toBe(0);
            listed.mem.fill(0, DATA, DATA + 256);
            listed.call("glDisableClientState", GL_VERTEX_ARRAY); listed.call("glDisableClientState", GL_COLOR_ARRAY);
            listed.call("glCallList", 1);
            expect(drawn(listed)).toEqual(drawn(direct));
            expect(drawn(listed).length).toBeGreaterThan(0);
            expect(listed.context().commands.count).toBe(direct.context().commands.count);
        });
    }

    test("attributes without an array are those of the time of the call", () => {
        const r = openGLRig();
        arrays(r);
        r.call("glDisableClientState", GL_COLOR_ARRAY);
        color(r, 1, 0, 0);
        compile(r, 1, () => r.call("glDrawArrays", GL_POINTS, 0, 1));
        color(r, 0, 1, 0);
        r.call("glCallList", 1);
        expect(drawn(r).slice(4, 13)).toEqual([0, 1, 0, 1, 0, 0, 1, .5, .25]);
    });

    test("glArrayElement gives the attributes of its arrays", () => {
        const r = openGLRig();
        arrays(r);
        floats(r, OTHER, 0, 1, 0);
        r.call("glNormalPointer", GL_FLOAT, 0, OTHER - 3 * 12); r.call("glEnableClientState", GL_NORMAL_ARRAY);
        compile(r, 1, () => { r.call("glBegin", GL_POINTS); r.call("glArrayElement", 3); r.call("glEnd"); });
        r.mem.fill(0, DATA, DATA + 256); r.mem.fill(0, OTHER, OTHER + 16);
        r.call("glMultiTexCoord2f", GL_TEXTURE0, bits(.125), bits(1));
        r.call("glCallList", 1);
        expect(drawn(r).slice(0, 13)).toEqual([1, 1, 0, 1, 1, 1, 0, 1, 0, 1, 0, .125, 1]);
    });

    test("locked arrays are kept before their transformation", () => {
        const r = openGLRig();
        arrays(r);
        r.call("glLockArraysEXT", 0, 4);
        r.call("glTranslatef", bits(1), 0, 0);
        compile(r, 1, () => r.call("glDrawArrays", GL_POINTS, 0, 1));
        r.call("glTranslatef", bits(1), 0, 0);
        r.call("glCallList", 1);
        expect(drawn(r)[0]).toBe(2);
    });

    test("arrays out of memory are an error of the compilation", () => {
        const r = openGLRig();
        arrays(r);
        r.call("glNewList", 1, GL_COMPILE);
        r.call("glDrawArrays", GL_TRIANGLES, 1 << 20, 3);
        expect(r.context().compilingCommands).toEqual([]);
        expect(r.call("glGetError")).toBe(0x0502);
    });
});

describe("what is not compiled", () => {
    test("queries, names, client state and proxies run at once", () => {
        const r = openGLRig();
        compile(r, 1, () => {
            r.call("glGenTextures", 2, DATA);
            expect(new Uint32Array(r.mem.buffer, DATA, 2)[1]).toBeGreaterThan(0);
            r.call("glPixelStorei", 0x0CF5, 1);
            r.call("glVertexPointer", 3, GL_FLOAT, 0, OTHER); r.call("glEnableClientState", GL_VERTEX_ARRAY);
            r.call("glGetIntegerv", 0x0CF5, DATA);
            expect(r.view.getInt32(DATA, true)).toBe(1);
            expect(r.context().vertexArray).toMatchObject({ enabled: true, pointer: OTHER });
            r.call("glTexImage2D", 0x8064, 0, GL_RGBA, 64, 32, 0, GL_RGBA, GL_UNSIGNED_BYTE, 0);
            expect(r.context().proxyTextureWidth).toBe(64);
            const hglrc = r.call("wglCreateContext", 0xdc);
            expect(hglrc).toBeGreaterThan(0);
            r.call("glNewList", 2, GL_COMPILE);
            expect(r.call("glGetError")).toBe(0x0502);
        });
        expect(r.context().displayLists.get(1)!.commands).toEqual([]);
        expect(isProxyImage("glTexImage2D", [GL_TEXTURE_2D])).toBe(false);
    });
});

describe("lists that call lists", () => {
    test("a nested call is compiled, and finds the list of its own time", () => {
        const r = openGLRig();
        compile(r, 1, () => color(r, 1, 0, 0));
        compile(r, 2, () => { r.call("glCallList", 1); });
        expect([...r.context().currentColor]).toEqual([1, 1, 1, 1]);
        compile(r, 1, () => color(r, 0, 0, 1));
        r.call("glCallList", 2);
        expect([...r.context().currentColor]).toEqual([0, 0, 1, 1]);
    });

    test("glCallLists keeps the names and takes the base of the call, also when the lists lend data", () => {
        const r = openGLRig();
        for (const list of [101, 102, 103]) compile(r, list, () => {
            floats(r, DATA, list, 0, 0, 1);
            r.call("glMultMatrixf", DATA - 0); r.call("glFogfv", 0x0B66, DATA);
            r.call("glPushName", list);
        });
        r.mem.set([1, 2, 3], OTHER);
        compile(r, 5, () => { r.call("glListBase", 100); r.call("glCallLists", 3, GL_UNSIGNED_BYTE, OTHER); });
        r.mem.fill(0, OTHER, OTHER + 4); r.mem.fill(0, DATA, DATA + 64);
        expect(r.context().listBase).toBe(0);
        r.call("glSelectBuffer", 64, 0x3000); r.call("glRenderMode", 0x1C02);
        r.call("glCallList", 5);
        expect(r.context().listBase).toBe(100);
        expect(r.context().nameStackTop).toBe(2);
        expect(r.context().fogColor[0]).toBe(103);
    });

    test("a list that calls itself ends at the depth that GL_MAX_LIST_NESTING gives", () => {
        const r = openGLRig();
        r.call("glSelectBuffer", 64, 0x3000); r.call("glRenderMode", 0x1C02); r.call("glRenderMode", 0x1C00);
        compile(r, 1, () => { r.call("glTranslatef", bits(1), 0, 0); r.call("glCallList", 1); });
        r.call("glCallList", 1);
        const { stack, top } = r.context().modelviewStack;
        expect(stack[top][12]).toBe(64);
        r.call("glCallList", 1);
        expect(stack[top][12]).toBe(128);
    });

    test("GL_COMPILE_AND_EXECUTE runs a nested list once and records only its call", () => {
        const r = openGLRig();
        compile(r, 1, () => { r.call("glTranslatef", bits(1), 0, 0); });
        compile(r, 2, () => { r.call("glCallList", 1); }, GL_COMPILE_AND_EXECUTE);
        expect(r.context().displayLists.get(2)!.commands.map(({ fn }) => fn)).toEqual(["glCallList"]);
        const { stack, top } = r.context().modelviewStack;
        expect(stack[top][12]).toBe(1);
    });
});

describe("baked lists", () => {
    const triangle = (r: Rig) => { r.call("glBegin", GL_TRIANGLES); vertex(r, 0, 0); vertex(r, 1, 0); vertex(r, 0, 1); r.call("glEnd"); };

    test("a list without a colour takes the colour, normal and coordinates of the call", () => {
        const r = openGLRig();
        compile(r, 1, () => triangle(r));
        expect(r.context().displayLists.get(1)!.prebaked).not.toBeNull();
        color(r, 1, 0, 0); r.call("glNormal3f", 0, bits(1), 0);
        r.call("glTexCoord2f", bits(.5), bits(.25)); r.call("glMultiTexCoord2f", GL_TEXTURE0 + 1, bits(.75), bits(1));
        r.call("glCallList", 1);
        for (let at = 0; at < 3; at++) expect(drawn(r).slice(at * VERT_FLOATS + 4, at * VERT_FLOATS + 15)).toEqual([1, 0, 0, 1, 0, 1, 0, .5, .25, .75, 1]);
    });

    /** The lists of the property test below: all that decides whether and how a list is baked. */
    function randomCalls(seed: number): [string, ...number[]][] {
        let state = seed;
        const random = (n: number): number => { state = (Math.imul(state, 1103515245) + 12345) >>> 0; return (state >>> 16) % n; };
        const value = (): number => bits(random(9) / 8);
        const attribute = (): [string, ...number[]] => [
            ["glColor3f", value(), value(), value()], ["glColor4ub", random(256), random(256), random(256), random(256)], ["glColor3s", random(32768), -random(32768), 0],
            ["glNormal3f", value(), value(), value()], ["glNormal3b", random(128), -random(128), 0], ["glTexCoord2f", value(), value()], ["glTexCoord1d", ...doubleWords(random(9) / 8)],
            ["glMultiTexCoord2f", GL_TEXTURE0 + random(3), value(), value()], ["glMultiTexCoord1i", GL_TEXTURE0 + 1, random(9)],
        ][random(9)] as [string, ...number[]];
        const calls: [string, ...number[]][] = seed % 2 ? []
            : [["glColor3f", value(), 0, 0], ["glNormal3f", 0, value(), 0], ["glTexCoord2f", value(), value()], ["glMultiTexCoord2f", GL_TEXTURE0 + 1, value(), value()]];
        for (let part = 0; part < 4; part++) {
            for (let n = random(3); n > 0; n--) calls.push(attribute());
            if (random(4) === 0) calls.push(...([["glPushAttrib", GL_CURRENT_BIT], attribute(), ["glPopAttrib"]] as [string, ...number[]][]));
            if (random(3) === 0) calls.push(["glEnable", GL_BLEND], ["glTranslatef", value(), value(), 0]);
            if (random(5) === 0) calls.push(["glCallList", 2 + random(2)]);
            calls.push(["glBegin", [GL_POINTS, GL_TRIANGLES, 5, 6, GL_QUADS, 9][random(6)]]);
            for (let n = random(7), first = true; n > 0; n--, first = false) {
                if (first || seed % 2 === 0) for (let m = random(3); m > 0; m--) calls.push(attribute());
                calls.push(random(2) ? ["glVertex2i", random(9), -random(9)] : ["glVertex4f", value(), value(), value(), bits(1)]);
            }
            if (random(3) === 0) calls.push(attribute());
            calls.push(["glEnd"]);
        }
        return calls;
    }

    test("draw the same vertices with the same commands and leave the same state as their commands do", () => {
        let baked = 0;
        for (let seed = 1; seed <= 300; seed++) {
            const calls = randomCalls(seed);
            const results = [true, false].map(keepBaked => {
                const r = openGLRig();
                color(r, .5, .25, .125); r.call("glNormal3f", 0, bits(1), 0); r.call("glMultiTexCoord2f", GL_TEXTURE0 + 1, bits(.5), bits(.5));
                compile(r, 2, () => { color(r, .125, .75, 1); r.call("glMultiTexCoord2f", GL_TEXTURE0 + 1, 0, bits(.75)); });
                compile(r, 3, () => { r.call("glBegin", 9); for (const x of [1, 2, 4, 5]) { r.call("glNormal3f", bits(x / 8), 0, 0); r.call("glVertex2i", x, x * x); } r.call("glEnd"); });
                compile(r, 1, () => { for (const [name, ...args] of calls) r.call(name, ...args); });
                const list = r.context().displayLists.get(1)!;
                if (keepBaked && list.prebaked) baked++;
                if (!keepBaked) list.prebaked = null;
                r.call("glCallList", 1);
                // The mode has a meaning only inside of a primitive.
                return JSON.stringify({ seed, ...stateOf(r), immediatePrimMode: null });
            });
            if (results[0] !== results[1]) expect({ calls, ...JSON.parse(results[0]) }).toEqual({ calls, ...JSON.parse(results[1]) });
        }
        expect(baked).toBeGreaterThan(100);
        expect(baked).toBeLessThan(300);
    }, 60_000);

    test("a primitive that begins in one list ends in another, and a list may hold vertices only", () => {
        const r = openGLRig();
        compile(r, 1, () => { r.call("glBegin", GL_TRIANGLES); vertex(r, 0, 0); });
        compile(r, 2, () => { vertex(r, 1, 0); vertex(r, 0, 1); });
        compile(r, 3, () => { r.call("glEnd"); });
        for (const list of [1, 2, 3]) r.call("glCallList", list);
        expect(r.context().vertArena.used).toBe(3 * VERT_FLOATS);
        expect(r.call("glGetError")).toBe(0);
    });
});

test("a form with fewer coordinates sets the others to 0, 0, 1", () => {
    const r = openGLRig();
    floats(r, DATA, .5, .25);
    for (const [name, ...args] of [["glTexCoord2f", bits(.5), bits(.25)], ["glTexCoord2fv", DATA], ["glMultiTexCoord2fv", GL_TEXTURE0, DATA]] as [string, ...number[]][]) {
        r.call("glTexCoord4f", bits(9), bits(9), bits(9), bits(9));
        r.call(name, ...args);
        expect([...r.context().currentTexCoord[0]], name).toEqual([.5, .25, 0, 1]);
    }
    r.call("glTexCoord1iv", DATA + 8);
    expect([...r.context().currentTexCoord[0]]).toEqual([0, 0, 0, 1]);
});

test("texture coordinates: glTexCoord is unit 0 whatever unit is active, and every glMultiTexCoord works", () => {
    const r = openGLRig();
    r.call("glActiveTexture", GL_TEXTURE0 + 1);
    r.call("glTexCoord2f", bits(.5), bits(.25));
    const { currentTexCoord } = r.context();
    expect([[...currentTexCoord[0]], [...currentTexCoord[1]]]).toEqual([[.5, .25, 0, 1], [0, 0, 0, 1]]);
    const write: Record<string, (values: number[]) => void> = {
        f: values => new Float32Array(r.mem.buffer, DATA, 4).set(values), d: values => new Float64Array(r.mem.buffer, DATA, 4).set(values),
        i: values => new Int32Array(r.mem.buffer, DATA, 4).set(values), s: values => new Int16Array(r.mem.buffer, DATA, 4).set(values),
    };
    const values = [-3, 5, 7, 2];
    for (const type of ["f", "d", "i", "s"]) for (let count = 1; count <= 4; count++) {
        const expected = values.map((value, at) => at < count ? value : at === 3 ? 1 : 0);
        write[type](values);
        currentTexCoord[1].fill(9);
        r.call(`glMultiTexCoord${count}${type}`, GL_TEXTURE0 + 1, ...values.slice(0, count).flatMap(value => type === "f" ? bits(value) : type === "d" ? doubleWords(value) : value));
        expect([type, count, ...currentTexCoord[1]]).toEqual([type, count, ...expected]);
        currentTexCoord[1].fill(9);
        r.call(`glMultiTexCoord${count}${type}v`, GL_TEXTURE0 + 1, DATA);
        expect([type, count, ...currentTexCoord[1]]).toEqual([type, count, ...expected]);
    }
});

test("a savestate keeps the data and the vertices of the lists, and bakes them again", () => {
    const a = openGLRig();
    floats(a, DATA, .5, .25, .125, 1); floats(a, OTHER, 0, 0, 1, 0, 0, 1);
    a.call("glVertexPointer", 2, GL_FLOAT, 0, OTHER); a.call("glEnableClientState", GL_VERTEX_ARRAY);
    compile(a, 1, () => {
        a.call("glFogfv", 0x0B66, DATA); a.call("glDrawArrays", GL_TRIANGLES, 0, 3);
        a.call("glBegin", GL_POINTS); vertex(a, 1, 1); a.call("glEnd");
    });
    expect(OPENGL32_SCHEMA.displayList).toMatchObject({ commands: "save", prebaked: "derive" });
    const blobs = new Map<string, Uint8Array>();
    const saved = captureOpenGL(a.context(), createWglState(), { blob: (bytes: Uint8Array) => { blobs.set(`${blobs.size}`, bytes.slice()); return `${blobs.size - 1}`; } } as never);
    const b = openGLRig();
    restoreOpenGL(b.context(), createWglState(), saved, ((hash: string) => blobs.get(hash)!) as never, createRestoreDebt());
    expect(b.context().displayLists.get(1)!.prebaked).toEqual(a.context().displayLists.get(1)!.prebaked);
    for (const r of [a, b]) { r.mem.fill(0, DATA, DATA + 64); r.call("glCallList", 1); }
    expect(drawn(b)).toEqual(drawn(a));
    expect([...b.context().fogColor]).toEqual([.5, .25, .125, 1]);
});
