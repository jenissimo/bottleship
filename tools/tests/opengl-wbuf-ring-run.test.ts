import { expect, test } from "bun:test";
import { armGLFrameCapture, cancelGLFrameCapture } from "../../src/worker/modules/opengl32/frame-capture";
import { glRing, fbits, type GLRing } from "./helpers/gl-ring-harness";
import { CMD_I32, CMD_F32 } from "../../src/worker/modules/opengl32/context";

type Step = [string, ...number[]];

function snapshot(r: GLRing) {
    const c = r.ctx;
    const cmds = c.commands as any;
    return {
        i32: Array.from(cmds.i32.subarray(0, cmds.count * CMD_I32)),
        f32: Array.from(cmds.f32.subarray(0, cmds.count * CMD_F32)),
        types: Array.from({ length: cmds.count }, (_, i) => cmds.typeAt(i)),
        verts: Array.from(c.vertArena.data.subarray(0, c.vertArena.used)),
        color: Array.from(c.currentColor),
        normal: Array.from(c.currentNormal),
        tex: c.currentTexCoord.map(t => Array.from(t)),
        mv: Array.from(c.modelviewStack.stack[c.modelviewStack.top]!),
        mvTop: c.modelviewStack.top,
        error: c.error,
        material: [c.materialFrontAmbient, c.materialBackAmbient, c.materialFrontDiffuse, c.materialBackDiffuse].map(v => Array.from(v)),
        immediate: [c.immediateMode, c.immediatePrimMode, c.immediateFlatCount],
        compiled: JSON.stringify(c.compilingCommands),
        cull: c.enableFlags.has(0x0B44),
        draws: c.frameSnapshot.drawCalls,
        foreign: r.foreign,
    };
}

function play(useRun: boolean, steps: Step[][], before?: (r: GLRing) => void) {
    const r = glRing(useRun);
    r.ctx.renderMode = 0x1C00;
    before?.(r);
    let direct = 0;
    for (const batch of steps) {
        for (const [name, ...args] of batch) {
            if (!useRun && name === "glColor3ub") {
                r.drain();
                r.gl.glColor3ub({} as any, r.mem, args);
                direct++;
            } else r.put(name, ...args);
        }
        r.drain();
    }
    expect(r.hits()).toBe(steps.reduce((count, batch) => count + batch.length, 0) - direct);
    return snapshot(r);
}

function rng(seed: number) {
    return () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 4294967296;
}

function randomFrame(next: () => number): Step[][] {
    const batches: Step[][] = [];
    let batch: Step[] = [];
    const f = () => fbits(Math.round((next() * 20 - 10) * 8) / 8);
    const modes = [0x0007, 0x0004, 0x0005, 0x0006, 0x0009, 0x0001, 0x0003];
    for (let q = 0; q < 40; q++) {
        if (next() < 0.3) batch.push([next() < 0.5 ? "glDisable" : "glEnable", 0x0B44]);
        if (next() < 0.5) batch.push(["glPushMatrix"]);
        if (next() < 0.5) batch.push(["glTranslatef", f(), f(), f()]);
        if (next() < 0.1) batch.push(["glRotatef", f(), f(), f(), f()]);
        if (next() < 0.2) batch.push(["glColor4f", f(), f(), f(), f()]);
        if (next() < 0.1) batch.push(["glColor4ub", (next() * 0x1FF) | 0, 7, 0x180, 255]);
        if (next() < 0.1) batch.push(["glColor3ub", (next() * 0x1FF) | 0, 7, 0x180]);
        if (next() < 0.05) batch.push(["glBegin", 7]);
        batch.push(["glBegin", modes[(next() * modes.length) | 0]!]);
        const n = 1 + ((next() * 9) | 0);
        for (let v = 0; v < n; v++) {
            const k = next();
            if (k < 0.15) batch.push(["glNormal3f", f(), f(), f()]);
            else if (k < 0.2) batch.push(["glNormal3fv", f(), f(), f()]);
            else if (k < 0.25) batch.push(["glColor3f", f(), f(), f()]);
            else if (k < 0.3) batch.push(["glColor4ubv", (next() * 0xFFFFFFFF) >>> 0]);
            else if (k < 0.33) batch.push(["glColor4fv", f(), f(), f(), f()]);
            else if (k < 0.36) batch.push(["glColor3fv", f(), f(), f()]);
            else if (k < 0.38) batch.push(["glColor4ub", (next() * 0x1FF) | 0, 7, 0x180, 255]);
            else if (k < 0.39) batch.push([next() < 0.5 ? "glDisable" : "glEnable", 0x0B57]);
            else if (k < 0.40) batch.push([next() < 0.5 ? "glDisable" : "glEnable", 0x0B50]);
            else if (k < 0.435) batch.push([next() < 0.6 ? "glDisable" : "glEnable", 0x8513]);
            if (next() < 0.7) batch.push([next() < 0.5 ? "glTexCoord2f" : "glTexCoord2fv", f(), f()]);
            const w = next();
            batch.push(w < 0.6 ? ["glVertex3f", f(), f(), f()] : w < 0.8 ? ["glVertex3fv", f(), f(), f()] : ["glVertex2f", f(), f()]);
        }
        if (next() < 0.97) batch.push(["glEnd"]);
        if (next() < 0.5) batch.push(["glPopMatrix"]);
        if (next() < 0.1) { batches.push(batch); batch = []; }
    }
    batches.push(batch);
    return batches;
}

test("the GL run consumer applies a ring exactly like the per-entry handlers", () => {
    for (let seed = 1; seed <= 60; seed++) {
        const frame = randomFrame(rng(seed));
        expect(play(true, frame)).toEqual(play(false, frame));
    }
});

test("the GL run consumer matches per-entry handlers with texture unit 1 and unit 2 selected", () => {
    for (const unit of [1, 2]) for (let seed = 100; seed <= 110; seed++) {
        const frame = randomFrame(rng(seed));
        const select = (r: GLRing) => { r.ctx.activeTextureUnit = unit; };
        expect(play(true, frame, select)).toEqual(play(false, frame, select));
    }
});

test("while a display list is compiling the run consumer declines and recording is unchanged", () => {
    const frame = randomFrame(rng(7));
    const compiling = (r: GLRing) => { r.ctx.compilingList = 5; r.ctx.compilingListMode = 0x1301; };
    const a = play(true, frame, compiling);
    expect(a).toEqual(play(false, frame, compiling));
    expect(JSON.parse(a.compiled).length).toBeGreaterThan(100);
});

test("a run stops at an entry the consumer does not own and resumes after it", () => {
    const steps: Step[][] = [[
        ["glBegin", 7],
        ["glTexCoord2f", fbits(0), fbits(1)], ["glVertex3f", fbits(1), fbits(2), fbits(3)],
        ["Foreign", 77],
        ["glTexCoord2f", fbits(1), fbits(1)], ["glVertex3f", fbits(4), fbits(5), fbits(6)],
        ["glVertex3f", fbits(7), fbits(8), fbits(9)], ["glVertex3f", fbits(1), fbits(1), fbits(1)],
        ["glEnd"],
    ]];
    const a = play(true, steps);
    expect(a).toEqual(play(false, steps));
    expect(a.verts.length).toBe(6 * 18);
    expect(a.foreign).toEqual([77, 1]);
});

test("strips and polygons get the vertices that they had when they were finished after the assembly", () => {
    const states: Step[][] = [[], [["glEnable", 0x0B60]], [["glEnable", 0x0DE1]], [["glEnable", 0x0B50]]];
    for (const state of states) for (let seed = 200; seed <= 215; seed++) {
        const frame = [state, ...randomFrame(rng(seed))];
        const select = (r: GLRing) => { r.ctx.textureStacks[0].stack[r.ctx.textureStacks[0].top].set([2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 1, 0, 0.5, 0.25, 0, 1]); };
        const inFront = play(true, frame, select);
        armGLFrameCapture();
        try { expect(inFront).toEqual(play(false, frame, select)); } finally { cancelGLFrameCapture(); }
    }
});

test("primitives without a change of state between them are one draw, and a change parts them", () => {
    const triangle: Step[] = [["glBegin", 4], ["glVertex2f", 0, 0], ["glVertex2f", fbits(1), 0], ["glVertex2f", 0, fbits(1)], ["glEnd"]];
    const line: Step[] = [["glBegin", 1], ["glVertex2f", 0, 0], ["glVertex2f", fbits(1), 0], ["glVertex2f", 0, 0], ["glEnd"]];
    const a = play(true, [[...triangle, ...triangle, ...triangle, ["glEnable", 0x0B44], ...triangle, ...line, ...line]]);
    expect(a.types.length).toBe(4);
    expect(a.draws).toBe(4);
});

test("glColor3ub stays a direct call by default", () => {
    expect(() => glRing(false).put("glColor3ub", 1, 2, 3)).toThrow("not on the ring");
});

test("only a ring run transforms the input of an expanding strip in place", () => {
    for (const enabled of [false, true]) {
        const r = glRing(enabled);
        r.put("glTranslatef", fbits(2), 0, 0);
        r.put("glBegin", 5);
        for (let k = 0; k < 4; k++) r.put("glVertex2f", fbits(k), 0);
        r.put("glEnd");
        r.drain();
        expect(r.hits()).toBe(7);
        expect(r.ctx.vertArena.data[0]).toBe(2);
        expect(r.ctx.immediateFlatBuf[0]).toBe(enabled ? 2 : 0);
    }
});
