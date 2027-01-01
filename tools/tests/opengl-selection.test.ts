import { describe, spyOn, test, expect } from "bun:test";
import { createOpenGLContext, VERT_FLOATS } from "../../src/worker/modules/opengl32/context";
import { createRasterImageExports } from "../../src/worker/modules/opengl32/raster-images";
import { createRasterPositionExports } from "../../src/worker/modules/opengl32/raster-position";
import { createStateExports } from "../../src/worker/modules/opengl32/state";
import { createImmediateExports } from "../../src/worker/modules/opengl32/immediate";
import { createArrayExports } from "../../src/worker/modules/opengl32/arrays";
import { createListExports } from "../../src/worker/modules/opengl32/lists";
import * as selection from "../../src/worker/modules/opengl32/selection";
import { SelectionGeometry } from "../../src/worker/modules/opengl32/selection-geometry";
import * as G from "../../src/worker/modules/opengl32/constants";
import { doubleWords } from "./helpers/stack-words";

function setup(size = 64) {
    let mem = new Uint8Array(8192);
    const ctx = createOpenGLContext({ getCurrentMemory: () => mem, getModule: () => ({ exports: api }) } as never);
    const api = { ...createStateExports(ctx), ...createRasterPositionExports(ctx), ...createRasterImageExports(ctx), ...createImmediateExports(ctx), ...createArrayExports(ctx), ...createListExports(ctx) };
    const call = (fn: string, ...args: number[]) => api[fn]!(null as never, mem, args) as number;
    const draw = (mode: number, points: number[][]) => {
        call("glBegin", mode);
        for (const p of points) call("glVertex4d", ...doubleWords(p[0], p[1], p[2] ?? 0, p[3] ?? 1));
        call("glEnd");
    };
    const words = (count: number) => Array.from(new Uint32Array(mem.buffer, mem.byteOffset + 256, count));
    const begin = () => call("glRenderMode", G.GL_SELECT);
    const end = () => call("glRenderMode", G.GL_RENDER);
    call("glSelectBuffer", size, 256);
    return {ctx,call,draw,words,begin,end,mem:()=>mem,replace:(m:Uint8Array)=>{mem=m;}};
}
const depth = (z: number) => Math.round(z * 0xffffffff);

describe("OpenGL selection records", () => {
    test("hit intervals aggregate depth, unsigned nested names, and empty stack hits", () => {
        const s=setup(); s.begin(); s.call("glPushName", 0xffffffff); s.call("glPushName", 7);
        s.draw(G.GL_POINTS, [[0,0,-.5],[0,0,.5]]);
        s.call("glLoadName", 8);
        s.draw(G.GL_POINTS, [[0,0,0]]);
        s.call("glInitNames"); s.draw(G.GL_POINTS, [[0,0,1]]);
        expect(s.end()).toBe(3);
        expect(s.words(13)).toEqual([2,depth(.25),depth(.75),0xffffffff,7,2,depth(.5),depth(.5),0xffffffff,8,0,0xffffffff,0xffffffff]);
        expect(s.ctx.commands.count).toBe(0); expect(s.ctx.vertArena.used).toBe(0);
    });
    test("clipped line uses generated endpoints, and rejects fully outside points", () => {
        const s=setup(); s.begin(); s.call("glPushName", 2);
        s.draw(G.GL_POINTS, [[2,0,0],[0,0,2],[0,0,0,-1]]);
        s.draw(G.GL_LINES, [[-2,0,-2],[2,0,2]]);
        expect(s.end()).toBe(1); expect(s.words(4)).toEqual([1,0,0xffffffff,2]);
    });
    test("polygon surrounding the clip volume hits even with no vertex inside", () => {
        const s=setup(); s.begin(); s.draw(G.GL_TRIANGLES,[[-3,-3,0],[3,-3,0],[0,3,0]]);
        expect(s.end()).toBe(1); expect(s.words(3)).toEqual([0,depth(.5),depth(.5)]);
    });
    test("off-volume polygons miss; culling, front winding and polygon mode apply correctly", () => {
        const s=setup(); s.begin(); s.call("glEnable",G.GL_CULL_FACE);
        s.call("glPolygonMode",G.GL_FRONT_AND_BACK,G.GL_LINE);
        const ccw=[[-.5,-.5,0],[.5,-.5,0],[0,.5,0]];
        s.draw(G.GL_TRIANGLES,[[2,2,0],[3,2,0],[2,3,0]]);
        s.draw(G.GL_TRIANGLES,[...ccw].reverse()); expect(s.end()).toBe(0);
        s.begin(); s.draw(G.GL_TRIANGLES,ccw); expect(s.end()).toBe(1);
        s.begin(); s.call("glFrontFace",G.GL_CW); s.draw(G.GL_TRIANGLES,ccw); expect(s.end()).toBe(0);
        s.begin(); s.call("glCullFace",G.GL_FRONT_AND_BACK); s.draw(G.GL_TRIANGLES,ccw); expect(s.end()).toBe(0);
    });
    test("partial record on overflow, canaries intact, SELECT to SELECT resets counters and names", () => {
        const s=setup(3); s.mem().fill(0xa5); s.begin(); s.call("glPushName",42); s.draw(G.GL_POINTS,[[0,0,0]]);
        expect(s.begin()).toBe(-1); expect(s.words(4)).toEqual([1,depth(.5),depth(.5),0xa5a5a5a5]);
        expect(s.ctx.nameStackTop).toBe(-1); s.draw(G.GL_POINTS,[[0,0,0]]); expect(s.end()).toBe(1);
        expect(s.words(4)).toEqual([0,depth(.5),depth(.5),0xa5a5a5a5]);
    });
    test("zero sized buffer is legal and returns overflow on a hit", () => {
        const s=setup(0); s.begin(); s.draw(G.GL_POINTS,[[0,0,0]]); expect(s.end()).toBe(-1);
        s.begin(); expect(s.end()).toBe(0);
    });
    test("invalid calls preserve the pending hit and active buffer", () => {
        const s=setup(); s.begin(); s.call("glPushName",9); s.draw(G.GL_POINTS,[[0,0,0]]);
        s.call("glSelectBuffer",1,512); expect(s.ctx.error).toBe(G.GL_INVALID_OPERATION);
        s.call("glRenderMode",123); expect(s.ctx.error).toBe(G.GL_INVALID_ENUM);
        s.call("glBegin",G.GL_POINTS); s.call("glLoadName",10); expect(s.ctx.error).toBe(G.GL_INVALID_OPERATION); s.call("glEnd");
        expect(s.end()).toBe(1); expect(s.words(4)[3]).toBe(9);
        s.call("glPushName",12); expect(s.ctx.nameStackTop).toBe(-1);
        s.call("glSelectBuffer",-1,512); expect(s.ctx.error).toBe(G.GL_INVALID_VALUE); expect(s.ctx.selectBufferPtr).toBe(256);
    });
    test("selection requires a defined buffer", () => {
        const ctx=createOpenGLContext({getCurrentMemory:()=>new Uint8Array(4096)} as never);
        createStateExports(ctx).glRenderMode!(null as never,new Uint8Array(0),[G.GL_SELECT]);
        expect(ctx.error).toBe(G.GL_INVALID_OPERATION); expect(ctx.renderMode).toBe(G.GL_RENDER);
    });
    test("rebinding guest memory respects byteOffset and avoids writes to old memory", () => {
        const s=setup(); s.begin(); s.draw(G.GL_POINTS,[[0,0,0]]); const old=s.mem();
        const memory=new Uint8Array(16384); memory.fill(0xa5); s.replace(memory.subarray(4096,12288));
        expect(s.end()).toBe(1); expect(s.words(3)).toEqual([0,depth(.5),depth(.5)]);
        expect(old[256]).toBe(0); expect(memory[256]).toBe(0xa5); expect(memory[4096+268]).toBe(0xa5);
    });
    test("modelview/projection and reversed depth range", () => {
        const s=setup(); s.ctx.modelviewStack.stack[0][14]=.5; s.ctx.projectionStack.stack[0][10]=.5;
        s.ctx.depthRangeNear=.8; s.ctx.depthRangeFar=.2; s.begin(); s.draw(G.GL_POINTS,[[0,0,-.5],[0,0,.5]]);
        expect(s.end()).toBe(1); expect(s.words(3)).toEqual([0,depth(.35),depth(.5)]);
    });
    test("user clip planes are captured in eye coordinates and clipped depth is used", () => {
        const s=setup(),v=new DataView(s.mem().buffer); v.setFloat64(1024,1,true); v.setFloat64(1048,0,true);
        s.ctx.modelviewStack.stack[0][12]=.5; s.call("glClipPlane",G.GL_CLIP_PLANE0,1024);
        expect(Array.from(s.ctx.clipPlanes.slice(0,4))).toEqual([1,0,0,-.5]);
        s.ctx.modelviewStack.stack[0][12]=0; s.call("glEnable",G.GL_CLIP_PLANE0); s.begin();
        s.draw(G.GL_LINES,[[-1,0,-1],[1,0,1]]); expect(s.end()).toBe(1); expect(s.words(3)).toEqual([0,depth(.75),0xffffffff]);
    });
    test("RasterPos hits; DrawPixels does not render or create extra selection hits", () => {
        const s=setup(); s.begin(); s.call("glRasterPos3d",...doubleWords(0,0,.5)); s.call("glDrawPixels",1,1,G.GL_RGBA,G.GL_UNSIGNED_BYTE,1024);
        s.call("glRasterPos3d",...doubleWords(2,0,0)); expect(s.end()).toBe(1); expect(s.words(3)).toEqual([0,depth(.75),depth(.75)]);
        expect(s.ctx.commands.count).toBe(0);
    });
    for (const mode of [G.GL_POINTS,G.GL_LINES,G.GL_LINE_STRIP,G.GL_LINE_LOOP,G.GL_TRIANGLES,G.GL_TRIANGLE_STRIP,G.GL_TRIANGLE_FAN,G.GL_QUADS,G.GL_QUAD_STRIP,G.GL_POLYGON]) {
        test(`primitive mode ${mode} produces hits without growing the frame arena`,()=>{
            const s=setup(); s.begin(); s.call("glPushName",55);
            for(let i=0;i<50;i++) s.draw(mode,[[-.5,-.5,0],[.5,-.5,0],[.5,.5,0],[-.5,.5,0]]);
            expect(s.end()).toBe(1); expect(s.words(4)[3]).toBe(55); expect(s.ctx.vertArena.used).toBe(0);
        });
    }
    test("client arrays and indexed vertices reach selection without GPU commands",()=>{
        const s=setup(); new Float32Array(s.mem().buffer,1024,9).set([-.5,-.5,0,.5,-.5,0,0,.5,0]);
        new Uint16Array(s.mem().buffer,1200,3).set([0,1,2]);
        s.call("glVertexPointer",3,G.GL_FLOAT,0,1024);s.call("glEnableClientState",G.GL_VERTEX_ARRAY);
        s.begin(); s.call("glPushName",7);s.call("glDrawArrays",G.GL_TRIANGLES,0,3);
        s.call("glLoadName",8);s.call("glDrawElements",G.GL_TRIANGLES,3,G.GL_UNSIGNED_SHORT,1200);
        expect(s.end()).toBe(2);expect(s.words(8)).toEqual([1,depth(.5),depth(.5),7,1,depth(.5),depth(.5),8]);
        expect(s.ctx.vertArena.used).toBe(0);expect(s.ctx.commands.count).toBe(0);
    });
    test("display list selection replays original object primitives and names",()=>{
        const s=setup();
        s.call("glNewList",1,G.GL_COMPILE);
        s.ctx.compilingCommands=[{fn:"glLoadName",args:[23]},{fn:"glBegin",args:[G.GL_TRIANGLES]},
            ...[[-.5,-.5,0],[.5,-.5,0],[0,.5,0]].map(point=>({fn:"glVertex3d",args:doubleWords(...point)})),{fn:"glEnd",args:[]}];
        s.call("glEndList");
        s.begin();s.call("glPushName",0);s.call("glCallList",1);expect(s.end()).toBe(1);expect(s.words(4)[3]).toBe(23);
    });
});

function withSelectionCache(fn: () => void): () => void {
    return () => {
        const flags = globalThis as { __glSelectionCache?: boolean };
        const before = flags.__glSelectionCache;
        flags.__glSelectionCache = true;
        try { fn(); } finally {
            if (before === undefined) delete flags.__glSelectionCache;
            else flags.__glSelectionCache = before;
        }
    };
}

test("a list answers a selection as its calls do, without looking at every vertex again", withSelectionCache(() => {
    const modes = [G.GL_POINTS, G.GL_LINES, G.GL_LINE_LOOP, G.GL_LINE_STRIP, G.GL_TRIANGLES, G.GL_TRIANGLE_STRIP, G.GL_TRIANGLE_FAN, G.GL_QUADS, G.GL_QUAD_STRIP, G.GL_POLYGON];
    let seed = 7, clipped = 0;
    const next = (): number => (seed = Math.imul(seed, 1103515245) + 12345 >>> 0) / 4294967296;
    const shapes = modes.map(mode => ({ mode, points: Array.from({ length: 12 }, () => [next() * 2 - 1, next() * 2 - 1, next() * 2 - 1, next() < .1 ? -1 : 1]) }));
    const answers = [false, true].map(fromList => {
        seed = 99;
        const s = setup(400), draw = spyOn(SelectionGeometry.prototype, "draw"), look = spyOn(selection, "selectDraw");
        const calls = ({ mode, points }: typeof shapes[number]) => [
            { fn: "glBegin", args: [mode] }, ...points.map(point => ({ fn: "glVertex4d", args: doubleWords(...point) })), { fn: "glEnd", args: [] as number[] }];
        shapes.forEach((shape, i) => {
            s.call("glNewList", i + 1, G.GL_COMPILE);
            s.ctx.compilingCommands = [{ fn: "glLoadName", args: [i] }, ...calls(shape)];
            s.call("glEndList");
        });
        const output = [];
        for (let frame = 0; frame < 200; frame++) {
            if (frame % 4 === 0) {
                const projection = s.ctx.projectionStack.stack[0], modelview = s.ctx.modelviewStack.stack[0], zoom = [1, 4, 50][Math.floor(next() * 3)];
                projection[0] = projection[5] = zoom;
                projection[12] = (next() * 2 - 1) * zoom; projection[13] = (next() * 2 - 1) * zoom;
                projection[11] = next() < .5 ? -.25 : 0;
                modelview[12] = next() - .5; modelview[1] = next() - .5;
                s.ctx.depthRangeNear = next() < .3 ? .75 : 0;
                s.ctx.depthRangeFar = next() < .3 ? .25 : 1;
                s.call(next() < .4 ? "glEnable" : "glDisable", G.GL_CULL_FACE);
                s.call("glCullFace", next() < .5 ? G.GL_BACK : G.GL_FRONT);
                s.call("glFrontFace", next() < .5 ? G.GL_CW : G.GL_CCW);
                s.call(next() < .2 ? "glEnable" : "glDisable", G.GL_CLIP_PLANE0);
                s.ctx.clipPlanes.set([1, 0, 0, .25]);
            }
            s.mem().fill(0xA5, 256, 256 + 1600);
            s.begin();
            s.call("glPushName", 77);
            shapes.forEach((shape, i) => {
                if (fromList) { s.call("glCallList", i + 1); return; }
                s.call("glLoadName", i);
                for (const { fn, args } of calls(shape)) s.call(fn, ...args);
            });
            output.push({ hits: s.end(), words: s.words(400), error: s.ctx.error });
        }
        expect(draw).toHaveBeenCalledTimes(fromList ? 2000 : 0);
        if (fromList) expect(look.mock.calls.length).toBeLessThan(1000);
        clipped += output.filter(({ hits }) => hits > 0 && hits < 10).length;
        draw.mockRestore(); look.mockRestore();
        return output;
    });
    expect(answers[1]).toEqual(answers[0]);
    expect(clipped).toBeGreaterThan(100);
}));

test("selection reports an invalid primitive mode in a display list exactly as in direct calls", withSelectionCache(() => {
    const run = (list: boolean) => {
        const s = setup();
        const calls = [
            { fn: "glBegin", args: [G.GL_POLYGON + 1] },
            { fn: "glVertex3d", args: doubleWords(0, 0, 0) },
            { fn: "glEnd", args: [] as number[] },
        ];
        s.call("glNewList", 1, G.GL_COMPILE);
        s.ctx.compilingCommands = calls;
        s.call("glEndList");
        s.begin();
        s.call("glPushName", 23);
        if (list) s.call("glCallList", 1);
        else for (const { fn, args } of calls) s.call(fn, ...args);
        return { hits: s.end(), words: s.words(4), error: s.ctx.error };
    };
    const direct = run(false);
    expect(direct.error).not.toBe(G.GL_NO_ERROR);
    expect(run(true)).toEqual(direct);
}));
