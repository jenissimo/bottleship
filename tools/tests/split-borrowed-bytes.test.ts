/**
 * Replay hands a method listed in splitBorrowedBytes a view of the record instead of a copy.
 * The record's memory is written again by later records, so such a method must keep nothing of it.
 * The fake split queues of the other tests overwrite each record after its replay for the same
 * reason.
 */
import { describe, expect, test } from "bun:test";
import { D3D8DeviceAdapter } from "../../src/worker/backends/webgpu/d3d8/d3d8-device-adapter";
import { D3D9Device } from "../../src/worker/backends/webgpu/d3d9/d3d9-device";
import { TextureStore } from "../../src/worker/backends/webgpu/d3d9/d3d9-resources";
import { LogCategory } from "../../src/worker/core/logger";
import { SplitEncoder } from "../../src/worker/render/split/codec";
import { SplitReplayer } from "../../src/worker/render/split/replay";
import type { SplitDevice } from "../../src/worker/render/split/types";

const noRefs = { idOf: () => undefined, twinOf: () => undefined };

/** Replays one recorded call from the middle of a larger ring; answers that ring. */
function replay(twin: object, method: string, args: unknown[]): Uint8Array {
    const enc = new SplitEncoder(noRefs);
    enc.value(undefined);
    enc.value(args.length);
    for (const a of args) enc.value(a);
    const ring = new Uint8Array(64 + 20 + enc.length + 64), words = new Uint32Array(ring.buffer, 0, ring.length >> 2);
    words.set([0, 1, 0, 0, enc.length], 16);
    ring.set(enc.bytes.subarray(0, enc.length), 64 + 20);
    const replayer = new SplitReplayer();
    replayer.methodNames.push(method);
    replayer.addTwin(1, twin as SplitDevice, LogCategory.D3D9);
    replayer.replayRecord(ring, words, 64);
    expect(replayer.stats.replayErrors).toEqual({});
    expect(replayer.stats.replayed).toBe(1);
    return ring;
}

describe("byte arguments of a replayed call", () => {
    const sent = Uint8Array.from([5, 6, 7, 8]);

    test("are a view of the record for a method that borrows them, a copy for any other", () => {
        const got: Record<string, Uint8Array> = {};
        const twin = {
            splitBorrowedBytes: new Set(["borrows"]),
            borrows: (_a: number, bytes: Uint8Array) => { got.borrows = bytes; },
            keeps: (_a: number, bytes: Uint8Array) => { got.keeps = bytes; },
        };
        for (const method of ["borrows", "keeps"]) {
            const ring = replay(twin, method, [1, sent, "after"]);
            expect(got[method]).toEqual(sent);
            expect(got[method]!.buffer === ring.buffer).toBe(method === "borrows");
        }
    });

    test("stay copies when they are not plain bytes: a view could be misaligned", () => {
        let got: Float32Array | null = null;
        const twin = { splitBorrowedBytes: new Set(["set"]), set: (_a: string, v: Float32Array) => { got = v; } };
        const ring = replay(twin, "set", ["x", new Float32Array([0.5, -2])]);
        expect(got!).toEqual(new Float32Array([0.5, -2]));
        expect(got!.buffer === ring.buffer).toBe(false);
    });

    test("every listed method exists on its device", () => {
        for (const proto of [D3D9Device.prototype, D3D8DeviceAdapter.prototype] as unknown as Record<string, unknown>[]) {
            const listed = [...(proto.splitBorrowedBytes as ReadonlySet<string>)];
            expect(listed.length).toBeGreaterThan(0);
            for (const name of listed) expect(typeof proto[name]).toBe("function");
        }
    });

    test("a D3D9 texture keeps its own bytes of every level", () => {
        const TEX = 0x4000, A8R8G8B8 = 21;
        const textures = new TextureStore(4);
        const index = textures.create(TEX, 2, 2, 2, A8R8G8B8, 0x9000);
        const twin = Object.assign(Object.create(D3D9Device.prototype), {
            role: "render", textures, mipLevelData: new Map(), mipLevelLocks: new Map([[`${TEX}:1`, {}]]), arenaSamplerBankGeneration: 0,
        });
        textures.lock(index, new Uint8Array(0), { publish: false });
        const top = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
        replay(twin, "unlockTextureBytes", [TEX, 0, top, false]).fill(0xee);
        replay(twin, "unlockTextureBytes", [TEX, 1, sent, false]).fill(0xee);
        expect(textures.getData(index)!.subarray(0, 16)).toEqual(top);
        expect(twin.mipLevelData.get(`${TEX}:1`)).toEqual(sent);
    });
});