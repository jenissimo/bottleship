import { expect, test } from "bun:test";
import type { D3D9Device } from "../../src/worker/backends/webgpu/d3d9/d3d9-device";
import { stateBlocks } from "../../src/worker/modules/d3d9/shared-state";
import { d3d9SplitFlush, d3d9SplitStats } from "../../src/worker/modules/d3d9/split";
import { applyPassStates } from "../../src/worker/modules/d3dx9/effect-apply";
import { EffectAssignmentKind } from "../../src/worker/modules/d3dx9/effect-state";
import { EFFECT_STATE_TABLE } from "../../src/worker/modules/d3dx9/effect-state-table";
import { makeRig, OUT_ADDR, scopeRigToFile, type Rig } from "./helpers/d3d9-savestate-rig";

scopeRigToFile();

const INVALIDCALL = 0x8876086c, PTR = 0x3000;
const writes = [
    ["VertexShaderConstantI", 2, [12, -23, 34, -45]],
    ["PixelShaderConstantI", 5, [-56, 67, -78, 89]],
    ["VertexShaderConstantB", 6, [0, -3, 8]],
    ["PixelShaderConstantB", 9, [-2, 0, 4]],
] as const;
const old = { vi: [1, 2, 3, 4], pi: [5, 6, 7, 8], vb: [1, 0, 1], pb: [0, 1, 0] };
const applied = { vi: [12, -23, 34, -45], pi: [-56, 67, -78, 89], vb: [0, 1, 1], pb: [1, 0, 1] };

function read(d: D3D9Device) {
    return {
        vi: [...d.getVertexShaderConstantsI(2, 1)], pi: [...d.getPixelShaderConstantsI(5, 1)],
        vb: [...d.getVertexShaderConstantsB(6, 3)], pb: [...d.getPixelShaderConstantsB(9, 3)],
    };
}

function seed(d: D3D9Device) {
    d.setVertexShaderConstantIFromArray(2, Int32Array.from(old.vi));
    d.setPixelShaderConstantIFromArray(5, Int32Array.from(old.pi));
    d.setVertexShaderConstantBFromArray(6, Int32Array.from(old.vb));
    d.setPixelShaderConstantBFromArray(9, Int32Array.from(old.pb));
    d3d9SplitFlush();
    d3d9SplitStats(true);
}

function writeGuest(r: Rig, ptr: number) {
    const data = new DataView(r.mem.buffer, ptr, 16);
    for (const [name, reg, values] of writes) {
        values.forEach((value, i) => data.setInt32(i * 4, value, true));
        expect(r.call(`IDirect3DDevice9_Set${name}`, r.devicePtr, reg, ptr, name.endsWith("I") ? 1 : 3)).toBe(0);
        r.mem.fill(99, ptr, ptr + 16);
    }
}

function expectOneReplayPerBank() {
    const stats = d3d9SplitStats()!;
    expect(stats.encodeErrors).toEqual({});
    expect(stats.replayErrors).toEqual({});
    expect(stats.divergences).toEqual({});
    for (const [name] of writes) expect(stats.replayedByMethod[`set${name}FromArray`]).toBe(1);
}

function recordEffect(r: Rig) {
    const assignments = writes.map(([name, index, values]) => ({
        state: EFFECT_STATE_TABLE.findIndex(x => x.name === name), index,
        kind: EffectAssignmentKind.Constant, objectIndex: -1, data: new Uint8Array(Int32Array.from(values).buffer),
    }));
    expect(applyPassStates({ device: r.device, mem: r.mem, publishObject: () => 0 }, {
        model: { creator: "test", parameters: [], techniques: [], objects: [] },
        annotations: [], devicePtr: r.devicePtr, currentTechnique: 0, activePass: 0,
    }, { name: "pass", annotations: [], assignments })).toBe(0);
}

test("D3D9 split snapshots unaligned integer and BOOL constants before the guest reuses the buffer", async () => {
    const r = await makeRig({ split: true });
    try {
        seed(r.device);
        writeGuest(r, PTR + 1);
        d3d9SplitFlush();
        expect(read(r.device)).toEqual(applied);
        expect(read(r.device.renderTwin!)).toEqual(applied);
        expectOneReplayPerBank();
    } finally { r.off(); }
});

for (const source of ["guest", "arrays", "effect"] as const) {
    test(`D3D9 ${source} integer and BOOL writes take effect only on state block Apply`, async () => {
        const r = await makeRig({ split: source !== "effect" });
        try {
            const devices = source === "effect" ? [r.device] : [r.device, r.device.renderTwin!];
            seed(r.device);
            for (const d of devices) expect(read(d)).toEqual(old);
            expect(r.call("IDirect3DDevice9_BeginStateBlock", r.devicePtr)).toBe(0);
            if (source === "guest") writeGuest(r, PTR);
            else if (source === "effect") recordEffect(r);
            else for (const [name, reg, values] of writes) {
                const data = Int32Array.from(values);
                expect(r.device[`set${name}FromArray` as const](reg, data)).toBe(0);
                data.fill(99);
            }
            expect(r.call("IDirect3DDevice9_EndStateBlock", r.devicePtr, OUT_ADDR)).toBe(0);
            const block = r.u32(OUT_ADDR);
            d3d9SplitFlush();
            const before = devices.map(read);
            if (source !== "effect") expectOneReplayPerBank();
            // Re-seed so an immediate write cannot conceal a missing entry in the captured block.
            seed(r.device);
            expect(r.call("IDirect3DStateBlock9_Apply", block)).toBe(0);
            d3d9SplitFlush();
            expect({ before, after: devices.map(read) }).toEqual({
                before: devices.map(() => old), after: devices.map(() => applied),
            });
        } finally { r.off(); }
    });
}

test("D3D9 rejects invalid integer and BOOL writes without modifying either split device", async () => {
    const r = await makeRig({ split: true });
    try {
        seed(r.device);
        expect(r.call("IDirect3DDevice9_BeginStateBlock", r.devicePtr)).toBe(0);
        for (const [name, , values] of writes) {
            const method = `set${name}FromArray` as const;
            expect(r.device[method](16, Int32Array.from(values))).toBe(INVALIDCALL);
            if (name.endsWith("I")) expect(r.device[method](2, new Int32Array(3))).toBe(INVALIDCALL);
            expect(r.call(`IDirect3DDevice9_Set${name}`, r.devicePtr, 16, PTR, 1)).toBe(INVALIDCALL);
        }
        expect(r.call("IDirect3DDevice9_EndStateBlock", r.devicePtr, OUT_ADDR)).toBe(0);
        expect(stateBlocks.get(r.u32(OUT_ADDR))!.entries).toHaveLength(0);
        expect(r.call("IDirect3DStateBlock9_Apply", r.u32(OUT_ADDR))).toBe(0);
        d3d9SplitFlush();
        expect(read(r.device)).toEqual(old);
        expect(read(r.device.renderTwin!)).toEqual(old);
        expect(d3d9SplitStats()!.divergences).toEqual({});
    } finally { r.off(); }
});

for (const invalid of ["null", "short"] as const) {
    test(`D3D9 never replays a rejected ${invalid} constant pointer on the render twin`, async () => {
        const r = await makeRig({ split: true });
        try {
            seed(r.device);
            const ptr = invalid === "null" ? 0 : r.mem.length - 1;
            for (const [name, reg] of writes) {
                expect(r.call(`IDirect3DDevice9_Set${name}`, r.devicePtr, reg, ptr, name.endsWith("I") ? 1 : 3)).toBe(INVALIDCALL);
            }
            d3d9SplitFlush();
            expect(read(r.device)).toEqual(old);
            expect(read(r.device.renderTwin!)).toEqual(old);
            expect(d3d9SplitStats()!.recorded).toBe(0);
        } finally { r.off(); }
    });
}
