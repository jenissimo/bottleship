/**
 * readbackDiff (harness/cmds/readback-diff.ts): the byte-exact check of the DirectDraw Lock
 * readback. Driven here through the real surface sync and readback service over a fake GPU,
 * so its references are tested against the landing they exist to judge — and a landing that
 * ignores the pitch, the box or the texture's channel order must fail it.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import {
    readbackDiffCases, readbackDiffPitch, runReadbackDifferential, type ReadbackDiffHost,
} from "../../src/worker/harness/cmds/readback-diff";
import type { ReadbackConversion } from "../../src/worker/backends/webgpu/shared/gpu-readback";
import { ledgerCensus, surfaceSyncManager } from "../../src/worker/modules/ddraw/surface-sync";
import { PixelFormat } from "../../src/worker/modules/ddraw/gpu-texture-utils";
import type { TextureConverter } from "../../src/worker/backends/webgpu/shared/texture-converter";
import { useWebGpuFlags } from "./helpers/scoped-globals";

useWebGpuFlags();

interface FakeTexture { format: GPUTextureFormat; width: number; texels: Uint8Array }
interface FakeBuffer { data: Uint8Array }

const device = {
    createBuffer({ size }: { size: number }) {
        const data = new Uint8Array(size);
        return { size, data, mapAsync: async () => {}, getMappedRange: (o = 0, l = size) => data.buffer.slice(o, o + l), unmap() {}, destroy() {} };
    },
    createCommandEncoder() {
        const ops: Array<() => void> = [];
        return {
            copyTextureToBuffer(src: { texture: FakeTexture; origin: { x: number; y: number } }, dst: { buffer: FakeBuffer; bytesPerRow: number },
                extent: { width: number; height: number }) {
                ops.push(() => {
                    for (let y = 0; y < extent.height; y++) {
                        const from = ((src.origin.y + y) * src.texture.width + src.origin.x) * 4;
                        dst.buffer.data.set(src.texture.texels.subarray(from, from + extent.width * 4), y * dst.bytesPerRow);
                    }
                });
            },
            copyBufferToBuffer(src: FakeBuffer, so: number, dst: FakeBuffer, doff: number, size: number) {
                ops.push(() => dst.data.set(src.data.subarray(so, so + size), doff));
            },
            finish: () => ({ ops }),
        };
    },
    queue: { submit(cmds: Array<{ ops: Array<() => void> }>) { for (const c of cmds) for (const op of c.ops) op(); } },
} as unknown as GPUDevice;

/** An independent statement of the reverse pass: sample (with the texture's channel order),
 *  quantize with round-half-up, pack little-endian, rows tightly packed. */
function reverseConversion(target: PixelFormat): ReadbackConversion {
    return {
        encode(_enc, texture, region) {
            const t = texture as unknown as FakeTexture;
            const bgra = t.format === "bgra8unorm";
            const bpp = target === PixelFormat.RGB565 || target === PixelFormat.RGB555 ? 2 : 4;
            const rowBytes = region.width * bpp;
            const data = new Uint8Array(Math.ceil((rowBytes * region.height) / 4) * 4);
            const dv = new DataView(data.buffer);
            for (let y = 0; y < region.height; y++) {
                for (let x = 0; x < region.width; x++) {
                    const s = ((region.y + y) * t.width + region.x + x) * 4;
                    const [r, g, b, a] = bgra ? [t.texels[s + 2]!, t.texels[s + 1]!, t.texels[s]!, t.texels[s + 3]!]
                        : [t.texels[s]!, t.texels[s + 1]!, t.texels[s + 2]!, t.texels[s + 3]!];
                    const o = y * rowBytes + x * bpp;
                    const q = (v: number, n: number) => Math.round((v * n) / 255);
                    if (target === PixelFormat.RGB565) dv.setUint16(o, (q(r, 31) << 11) | (q(g, 63) << 5) | q(b, 31), true);
                    else if (target === PixelFormat.RGB555) dv.setUint16(o, (q(r, 31) << 10) | (q(g, 31) << 5) | q(b, 31), true);
                    else dv.setUint32(o, (b | (g << 8) | (r << 16) | (a << 24)) >>> 0, true);
                }
            }
            return { buffer: { data } as unknown as GPUBuffer, size: data.length, rowBytes };
        },
        release() {},
    };
}
const converter = { reverseConversion: (_tex: GPUTextureFormat, target: PixelFormat) => reverseConversion(target) } as unknown as TextureConverter;

const guest = new Uint8Array(1 << 20);
const system = System.getInstance() as unknown as { process: unknown };
let saved: unknown;
beforeEach(() => {
    saved = system.process;
    system.process = { getCurrentMemory: () => guest };
});
afterEach(() => { system.process = saved; });

/** The Lock readback as the executor runs it, over the fakes; `land` may sabotage it. */
function host(sabotage?: (mem: Uint8Array, ptr: number, size: number) => void): ReadbackDiffHost {
    return {
        createTexture: (format, width, _height, texels) => ({
            texture: { format, width, texels } as unknown as GPUTexture, view: {} as GPUTextureView, destroy() {},
        }),
        // Cases run one at a time and free their block, so one address serves them all.
        alloc: () => 0x1000,
        free() {},
        memory: () => guest,
        async readback(state, box, withConverter) {
            await surfaceSyncManager.syncToCPU(state, device, device.queue, withConverter ? converter : undefined, { box });
            sabotage?.(guest, state.surfacePtr, state.pitch * state.height);
        },
    };
}

describe("readbackDiff", () => {
    test("every case of the matrix lands what its reference says", async () => {
        const r = await runReadbackDifferential(host());
        expect(r.rows.filter((row) => !row.ok)).toEqual([]);
        expect(r).toMatchObject({ pass: true, cases: 40, failed: 0 });
        expect(readbackDiffCases().map((c) => c.name)).toContain("1555/bgra8unorm/box/cvt");
    });

    test("the digest is a function of the landed bytes only", async () => {
        const a = await runReadbackDifferential(host());
        const b = await runReadbackDifferential(host());
        expect(b.digest).toBe(a.digest);
        const c = await runReadbackDifferential(host((mem, ptr) => { mem[ptr + 5] ^= 1; }));
        expect(c.digest).not.toBe(a.digest);
    });

    test("a byte written into the pitch padding is named, with its row and column", async () => {
        const r = await runReadbackDifferential(host((mem, ptr, size) => { mem[ptr + size - 1] = 0; }), "565/rgba8unorm/whole");
        expect(r.pass).toBe(false);
        const pitch = readbackDiffPitch(readbackDiffCases()[0]!.format);
        expect(r.rows[0]!.firstMismatch).toMatchObject({ row: 202, col: pitch - 1, got: 0, want: 0xcd });
    });

    test("a landing in the texture's channel order instead of the surface's fails the BGRA cases", async () => {
        const swapped = await runReadbackDifferential(host((mem, ptr, size) => {
            for (let i = 0; i + 3 < size; i += 4) if (mem[ptr + i] !== 0xcd) { const t = mem[ptr + i]!; mem[ptr + i] = mem[ptr + i + 2]!; mem[ptr + i + 2] = t; }
        }), "x888/bgra8unorm/whole");
        expect(swapped.pass).toBe(false);
    });

    test("the synthetic surfaces are GPU-written to the ledger too: no disagreement from the check itself", async () => {
        ledgerCensus.reset();
        await runReadbackDifferential(host(), "565/rgba8unorm");
        expect(ledgerCensus.gpuLatest).toBeGreaterThan(0);
        expect(ledgerCensus.gpuLatestDisagree).toBe(0);
    });

    test("an empty selection is not a pass", async () => {
        expect((await runReadbackDifferential(host(), "no-such-case")).pass).toBe(false);
    });
});
