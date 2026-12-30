import { afterEach, describe, expect, test } from "bun:test";
import { devices, resetD3D9SharedState } from "../../src/worker/modules/d3d9/shared-state";
import { resetSwapChainRegistry } from "../../src/worker/modules/d3d9/swapchain";
import { d3d9SplitAudit, d3d9SplitFlush, d3d9SplitStats } from "../../src/worker/modules/d3d9/split";
import type { SplitDepthImage } from "../../src/worker/render/split/types";
import { System } from "../../src/worker/core/system";
import { CaptureRefusal } from "../../src/worker/savestate/object-codecs";
import { scopeRigToFile, bytes, capture, freshWorker, makeRig, restoreInto, snapshotRam, type FakeTexture, type Rig } from "./helpers/d3d9-savestate-rig";
import { buildScene, ok, type Scene } from "./helpers/d3d9-savestate-scene";

scopeRigToFile();

const INTZ = 0x5a544e49;

const rigs: Rig[] = [];

afterEach(() => {
    while (rigs.length) rigs.pop()!.off();
    resetD3D9SharedState();
    resetSwapChainRegistry();
});

async function splitRig(): Promise<{ r: Rig; scene: Scene }> {
    const r = await makeRig({ split: true });
    rigs.push(r);
    return { r, scene: await buildScene(r) };
}

const priv = (o: unknown): Record<string, any> => o as Record<string, any>;
const twinOf = (r: Rig) => priv(devices.get(r.devicePtr)!).renderTwin;
const twinRt = (r: Rig, scene: Scene): FakeTexture => {
    d3d9SplitFlush();
    const store = priv(twinOf(r)).textures;
    return store.getGpuTexture(store.getIndex(scene.rtTex));
};

async function viaFreshWorker(r: Rig) {
    const first = await capture(r);
    const ram = snapshotRam(r);
    freshWorker(r, ram);
    await restoreInto(r, first.saved, first.graph);
    return first;
}

describe("a split device", () => {
    test("is saved from the front and loaded into a new pair whose twin replays the load", async () => {
        const { r } = await splitRig();
        const device = devices.get(r.devicePtr)!;
        expect(device.role).toBe("front");
        expect(device.renderTwin).not.toBeNull();
        expect(d3d9SplitAudit([device]).differences).toEqual([]);
        const first = await viaFreshWorker(r);
        const loaded = devices.get(r.devicePtr)!;
        expect(loaded).not.toBe(device);
        expect(loaded.role).toBe("front");
        expect(loaded.renderTwin).not.toBeNull();
        const audit = d3d9SplitAudit([loaded]);
        expect(audit.checked).toBeGreaterThan(20);
        expect(audit.differences).toEqual([]);
        expect(Object.values(d3d9SplitStats()!.encodeErrors)).toEqual([]);
        expect(bytes((await capture(r)).saved)).toBe(bytes(first.saved));
    });

    test("a render target's pixels are read back from the twin and written into the new twin's GPU image", async () => {
        const { r, scene } = await splitRig();
        const before = twinRt(r, scene).data.slice();
        expect(before.some(b => b !== 0)).toBe(true);
        const front = priv(devices.get(r.devicePtr)!).textures;
        expect(front.getGpuTexture(front.getIndex(scene.rtTex))).toBeNull();
        const old = twinRt(r, scene);
        await viaFreshWorker(r);
        old.data.fill(0);
        const now = twinRt(r, scene);
        expect(now).not.toBe(old);
        expect(now.data).toEqual(before);
    });

    test("the back buffer is taken from the twin's live image and seeded into the new twin's target", async () => {
        const { r } = await splitRig();
        const twin = priv(twinOf(r));
        twin.backendExecutor.ensureBackbufferTarget();
        const target = priv(twin.backendExecutor).offscreenTexture as FakeTexture;
        for (let i = 0; i < target.data.length; i += 4) target.data.set([i & 255, (i >> 2) & 255, 9, 255], i);
        const expected = target.data.slice();
        twin.readPresentedRgba = async () => ({
            rgba: new Uint8Array(expected.length), width: target.width, height: target.height,
        });
        const front = devices.get(r.devicePtr)!;
        let frontSeeds = 0;
        priv(priv(front).backendExecutor).seedBackbuffer = () => { frontSeeds++; return true; };
        const first = await capture(r);
        expect((first.saved as any).devices[0].backbuffer).not.toBeNull();
        const ram = snapshotRam(r);
        freshWorker(r, ram);
        await restoreInto(r, first.saved, first.graph);
        d3d9SplitFlush();
        const seeded = priv(priv(twinOf(r)).backendExecutor).offscreenTexture as FakeTexture;
        expect(seeded).not.toBe(target);
        expect(seeded.data).toEqual(expected);
        expect(frontSeeds).toBe(0);
    });

    test("failure to read a live back buffer refuses capture", async () => {
        const { r } = await splitRig();
        const twin = priv(twinOf(r));
        twin.backendExecutor.ensureBackbufferTarget();
        twin.backendExecutor.readPresentedRgba = async () => { throw new Error("live read failed"); };
        await expect(capture(r)).rejects.toThrow(/back buffer.*live read failed/);
    });

    test("a load whose call cannot be recorded for the twin fails by name instead of leaving the twin behind", async () => {
        const { r } = await splitRig();
        const first = await capture(r);
        const ram = snapshotRam(r);
        freshWorker(r, ram);
        const dispatcher = priv(System.getInstance().process).dispatcher;
        const enqueue = dispatcher.enqueuePayloadById;
        let calls = 0;
        dispatcher.enqueuePayloadById = (...a: unknown[]) => (++calls === 40 ? false : enqueue(...a));
        await expect(restoreInto(r, first.saved, first.graph)).rejects.toThrow(/restore call\(s\) could not be recorded for the split renderer/);
        dispatcher.enqueuePayloadById = enqueue;
    });

    test("contents larger than one queue payload reach the twin whole", async () => {
        const { r } = await splitRig();
        const edge = 4096;
        const depth = new Float32Array(edge * edge);
        const stencil = new Uint8Array(edge * edge);
        for (let i = 0; i < depth.length; i += 4093) { depth[i] = i / depth.length; stencil[i] = i; }
        const twin = priv(twinOf(r));
        const got: SplitDepthImage[] = [];
        twin.seedDepthContents = (i: SplitDepthImage) => { got.push(i); return true; };
        twin.writeVertexBufferContents = (ptr: number, bytes: Uint8Array) => { got.push({ ptr, stencil: bytes } as SplitDepthImage); return false; };
        const front = devices.get(r.devicePtr)!;
        const image: SplitDepthImage = {
            kind: "scratch", ptr: 0, width: edge, height: edge, format: "depth24plus-stencil8",
            imageWidth: edge, imageHeight: edge, depth, stencil,
        };
        expect(front.seedDepthContents(image)).toBe(true);
        // The same through the encoder's uncopied last argument, and a small record after both.
        const bytes = new Uint8Array(64 * 1024 * 1024);
        for (let i = 0; i < bytes.length; i += 4093) bytes[i] = i >> 3;
        front.writeVertexBufferContents(0x1234, bytes);
        front.writeVertexBufferContents(0x1238, new Uint8Array([1, 2, 3]));
        d3d9SplitFlush();
        expect(Object.values(d3d9SplitStats()!.encodeErrors)).toEqual([]);
        expect(d3d9SplitStats()!.replayErrors).toEqual({});
        expect(got.length).toBe(3);
        expect(Buffer.compare(Buffer.from(got[0]!.depth.buffer, got[0]!.depth.byteOffset, got[0]!.depth.byteLength), Buffer.from(depth.buffer))).toBe(0);
        expect(Buffer.compare(got[0]!.stencil!, stencil)).toBe(0);
        expect(Buffer.compare(got[1]!.stencil!, bytes)).toBe(0);
        expect(got[2]!.stencil).toEqual(new Uint8Array([1, 2, 3]));
    });

    test("a readback the twin cannot answer refuses the save by name", async () => {
        const { r } = await splitRig();
        r.gpu.failMap = true;
        let message = "";
        try { await capture(r); } catch (e) { expect(e).toBeInstanceOf(CaptureRefusal); message = (e as Error).message; }
        expect(message).toMatch(/^d3d9: render target texture 0x[0-9a-f]+ of device 0x[0-9a-f]+ could not be read back/);
        r.gpu.failMap = false;
        await capture(r);
    });

    test("the guest keeps drawing after a load: state set after it reaches the twin", async () => {
        const { r } = await splitRig();
        await viaFreshWorker(r);
        await ok(r, "IDirect3DDevice9_SetRenderState", r.devicePtr, 7, 1);
        await ok(r, "IDirect3DDevice9_SetSamplerState", r.devicePtr, 1, 5, 3);
        const audit = d3d9SplitAudit([devices.get(r.devicePtr)!]);
        expect(audit.differences).toEqual([]);
        expect(priv(twinOf(r)).stateTracker.getRenderState(7)).toBe(1);
    });

    test("fifty save and load rounds keep front and twin equal and leave nothing behind", async () => {
        const { r } = await splitRig();
        const live = (): number => r.gpu.liveTextures();
        await viaFreshWorker(r);
        const textures = live();
        for (let i = 0; i < 50; i++) await viaFreshWorker(r);
        expect(live()).toBe(textures);
        expect(d3d9SplitAudit([devices.get(r.devicePtr)!]).differences).toEqual([]);
    });

    for (const split of [true, false]) {
        const mode = split ? "split" : "unsplit";
        const depthRig = async (): Promise<{ r: Rig; surface: number; texture: number }> => {
            const r = await makeRig({ split, depth: true });
            rigs.push(r);
            await buildScene(r);
            const out = 0x7f00;
            expect(await r.call("IDirect3DDevice9_CreateDepthStencilSurface", r.devicePtr, 33, 17, 75, 0, 0, 0, out, 0)).toBe(0);
            const surface = r.u32(out);
            expect(await r.call("IDirect3DDevice9_CreateTexture", r.devicePtr, 24, 24, 1, 2, INTZ, 0, out, 0)).toBe(0);
            return { r, surface, texture: r.u32(out) };
        };
        const image = (kind: "surface" | "texture" | "scratch", ptr: number, width: number, height: number, seed: number): SplitDepthImage => ({
            kind, ptr, width, height, format: "depth24plus-stencil8", imageWidth: width, imageHeight: height,
            depth: Float32Array.from({ length: width * height }, (_, i) => ((i * seed) % 1021) / 1021),
            stencil: Uint8Array.from({ length: width * height }, (_, i) => (i * seed) & 255),
        });
        const drawn = (r: Rig) => (split ? twinOf(r) : priv(devices.get(r.devicePtr)!)) as Record<string, any>;

        test(`depth-stencil contents come back in a fresh worker, ${mode}`, async () => {
            const { r, surface, texture } = await depthRig();
            const images = [image("surface", surface, 33, 17, 7), image("texture", texture, 24, 24, 11), image("scratch", 0, 20, 10, 13)];
            drawn(r).readSavestateDepth = async () => images;
            const first = await capture(r);
            const ram = snapshotRam(r);
            freshWorker(r, ram);
            const { D3D9Device } = await import("../../src/worker/backends/webgpu/d3d9/d3d9-device");
            const proto = D3D9Device.prototype;
            const seed = proto.seedDepthContents;
            const seeded: SplitDepthImage[] = [];
            proto.seedDepthContents = function (this: { role: string }, i: SplitDepthImage) {
                if (this.role !== "front") seeded.push(structuredClone(i));
                return true;
            } as typeof seed;
            try {
                await restoreInto(r, first.saved, first.graph);
                d3d9SplitFlush();
            } finally {
                proto.seedDepthContents = seed;
            }
            expect(seeded).toEqual(images);
        });

        test(`a depth image that cannot be read refuses the capture by name, ${mode}`, async () => {
            const { r } = await depthRig();
            drawn(r).readSavestateDepth = async () => { throw new Error("depth read failed"); };
            await expect(capture(r)).rejects.toThrow(/the depth-stencil contents.*depth read failed/);
        });

        // WebGL2 has no storage buffers, and the transfer of a depth image needs one.
        const withoutStorageBuffers = (r: Rig): void => { priv(r.gpu.limits).maxStorageBufferBindingSize = 0; };

        test(`a GPU without storage buffers saves and loads without the depth contents, ${mode}`, async () => {
            const { r, surface } = await depthRig();
            withoutStorageBuffers(r);
            expect(await r.call("IDirect3DDevice9_SetDepthStencilSurface", r.devicePtr, surface)).toBe(0);
            d3d9SplitFlush();
            expect(drawn(r).ensureStandaloneDepthSurface(surface)).not.toBeNull();
            const first = await capture(r);
            expect(first.saved).toMatchObject({ devices: [{ depthContents: [] }] });
            freshWorker(r, snapshotRam(r));
            await restoreInto(r, first.saved, first.graph);
            expect(d3d9SplitAudit([devices.get(r.devicePtr)!]).differences).toEqual([]);
        });

        test(`a GPU without storage buffers loads a save that has depth contents, ${mode}`, async () => {
            const { r, surface, texture } = await depthRig();
            drawn(r).readSavestateDepth = async () => [image("surface", surface, 33, 17, 7), image("texture", texture, 24, 24, 11)];
            const first = await capture(r);
            expect(first.saved).toMatchObject({ devices: [{ depthContents: [{ ptr: surface }, { ptr: texture }] }] });
            freshWorker(r, snapshotRam(r));
            withoutStorageBuffers(r);
            await restoreInto(r, first.saved, first.graph);
            const again = (await capture(r)).saved as Record<string, any>;
            expect(again.devices[0].depthContents).toEqual([]);
        });

        test(`a surface released since the readback is left out, ${mode}`, async () => {
            const { r, surface } = await depthRig();
            drawn(r).readSavestateDepth = async () => [image("surface", surface + 0x40000, 33, 17, 7)];
            expect((await capture(r)).saved).toMatchObject({ devices: [{ depthContents: [] }] });
        });

        test(`multisampled color and depth targets refuse the capture by name, ${mode}`, async () => {
            const { r } = await depthRig();
            const out = 0x7f00;
            drawn(r).readSavestateDepth = async () => [];
            for (const create of ["IDirect3DDevice9_CreateRenderTarget", "IDirect3DDevice9_CreateDepthStencilSurface"]) {
                const format = create.endsWith("RenderTarget") ? 21 : 75;
                expect(await r.call(create, r.devicePtr, 16, 16, format, 1, 0, 0, out, 0)).toBe(0);
                await expect(capture(r)).rejects.toThrow(/per-sample contents of multisampled target\(s\) 0x[0-9a-f]+ cannot be restored/);
                expect(await r.call("IDirect3DSurface9_Release", r.u32(out))).toBe(0);
            }
            await capture(r);
        });
    }

    test("a version 9 section gains an empty list of depth contents", async () => {
        const { r } = await splitRig();
        const { saved } = await capture(r);
        const old = structuredClone(saved) as Record<string, any>;
        for (const d of old.devices) delete d.depthContents;
        expect(r.participant.migrations![9]!.migrate(old as never)).toEqual(saved);
    });

    test("a version 10 section answers NOTAVAILABLE for a measured query whose value it dropped", async () => {
        const { r } = await splitRig();
        const old = { queries: [{ type: 9, issued: true }, { type: 9, issued: false }, { type: 8, issued: true }] };
        expect(r.participant.migrations![10]!.migrate(old as never)).toEqual({ queries: [
            { type: 9, issued: true, measurement: false }, { type: 9, issued: false, measurement: null },
            { type: 8, issued: true, measurement: null },
        ] });
    });

    test("every restore-only setter reaches the twin through the wire codec with the bytes the front applied", async () => {
        const { r } = await splitRig();
        const first = await capture(r);
        const ram = snapshotRam(r);
        freshWorker(r, ram);
        const RESTORE_ONLY = ["createVertexShaderFromTokens", "createPixelShaderFromTokens", "setPaletteEntriesFromBytes",
            "writeVertexBufferContents", "writeIndexBufferContents", "seedRenderTargetContents", "seedBackbufferImage", "seedDepthContents",
            "restoreTransform", "restoreDeviceWindow", "restoreRecordingEntries", "restoreShaderBooleanMasks"];
        const seen: Record<string, { front: string[]; twin: string[] }> = {};
        const trim = (a: unknown[]) => { const out = [...a]; while (out.length && out[out.length - 1] === undefined) out.pop(); return out; };
        const canon = (a: unknown[]) => JSON.stringify(trim(a), (_k, x) => ArrayBuffer.isView(x) ? Array.from(x as unknown as ArrayLike<number>) : x);
        const D3D9Device = (await import("../../src/worker/backends/webgpu/d3d9/d3d9-device")).D3D9Device;
        const proto = D3D9Device.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
        const saved: Record<string, (...a: unknown[]) => unknown> = {};
        for (const name of RESTORE_ONLY) {
            const orig = proto[name]!;
            saved[name] = orig;
            proto[name] = function (this: { role?: string }, ...args: unknown[]) {
                const slot = (seen[name] ??= { front: [], twin: [] });
                (this.role === "front" ? slot.front : slot.twin).push(canon(args));
                return orig.apply(this, args);
            };
        }
        try {
            await restoreInto(r, first.saved, first.graph);
            d3d9SplitFlush();
        } finally {
            for (const name of RESTORE_ONLY) proto[name] = saved[name]!;
        }
        const used = Object.keys(seen).sort();
        expect(used.length).toBeGreaterThanOrEqual(4);
        for (const name of used) expect({ name, twin: seen[name]!.twin }).toEqual({ name, twin: seen[name]!.front });
        expect(Object.values(d3d9SplitStats()!.encodeErrors)).toEqual([]);
    });
});
