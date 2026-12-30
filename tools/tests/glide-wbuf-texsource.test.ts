/**
 * grTexSource on the write-buffer ring — differential against the OUT-trap path.
 *
 * grTexSource is the only hot Glide entry point that takes a guest POINTER, which is why
 * it stayed trapped while every scalar setter moved to the ring: a deferred call reads the
 * bytes present at DRAIN time, not at call time. Capture-at-call fixes exactly that, and
 * the reason it is sound here is the real contract: gtex.c's grTexSource reads the five
 * dwords of GrTexInfo and nothing they point at.
 *
 * FAST-PATH LEDGER RULE — the two paths must update the same counters, so this runs BOTH
 * over the same call and compares the ledgers, not just the rendered outcome. It also pins
 * the ring payload layout, because a capture that reads the struct at the wrong offsets
 * still produces a plausible frame.
 */

import { describe, expect, test } from "bun:test";
import { createTextureExports } from "../../src/worker/modules/glide2x/texture";
import { registerGlideWriteBufferFunctions } from "../../src/worker/modules/glide2x/fast-path";
import type { GlideContext } from "../../src/worker/modules/glide2x/context";
import { glideRig, texel } from "./helpers/glide-rig";
import { preserveMemBinding } from "./helpers/scoped-process-state";
import {
    GR_TEXINFO_SMALL_LOD_OFFSET,
    GR_TEXINFO_LARGE_LOD_OFFSET,
    GR_TEXINFO_ASPECT_OFFSET,
    GR_TEXINFO_FORMAT_OFFSET,
    GR_TEXINFO_DATA_OFFSET,
    GR_TEXINFO_SIZE,
} from "../../src/worker/modules/glide2x/constants";

preserveMemBinding();

const TEX_ADDR = 0x18000;
const TEXELS = 0x4000;
/** GrTexInfo of the 2x2 texels at TEXELS: smallLod, largeLod, aspectRatio, format RGB_565, data. */
const TEX_INFO = [7, 7, 3, 10, TEXELS];

/** A context with green texels at TEX_ADDR. */
function rigWithTexture() {
    const rig = glideRig();
    for (let i = 0; i < 4; i++) rig.view.setUint16(TEXELS + i * 2, 0x07e0, true);
    rig.call("grTexDownloadMipMap", 0, TEX_ADDR, 3, rig.texInfo(7, 7, 3, 10, TEXELS));
    return rig;
}

/** Register against a dispatcher that only records, and hand back the drain handler. */
function ringHandlerFor(context: GlideContext) {
    let captured: ((mem8: Uint8Array, mem32: Uint32Array, dataPtr: number) => void) | null = null;
    let spec: { argCount: number; ptrArgIndex: number; payloadDwords: number } | null = null;
    const dispatcher = {
        registerWriteBufferFunction: () => true,
        registerStructCaptureWriteBufferFunction: (
            _dll: string, func: string, argCount: number, ptrArgIndex: number,
            payloadDwords: number, handler: (m8: Uint8Array, m32: Uint32Array, p: number) => void,
        ) => {
            if (func !== "_grTexSource@16") return;
            captured = handler;
            spec = { argCount, ptrArgIndex, payloadDwords };
        },
    };
    registerGlideWriteBufferFunctions(dispatcher, createTextureExports(context), context);
    if (!captured || !spec) throw new Error("grTexSource was not registered for struct capture");
    return { handler: captured as (m8: Uint8Array, m32: Uint32Array, p: number) => void, spec: spec! };
}

/** The ring entry the trampoline writes: [tmu][startAddress][evenOdd][infoPtr][GrTexInfo…]. */
function ringEntry(args: number[], info: number[]): { mem8: Uint8Array; mem32: Uint32Array; ptr: number } {
    const buf = new ArrayBuffer(256);
    const mem32 = new Uint32Array(buf);
    const ptr = 64; // byte offset of the entry's first scalar arg
    const w = ptr >> 2;
    for (let i = 0; i < args.length; i++) mem32[w + i] = args[i]! >>> 0;
    for (let i = 0; i < info.length; i++) mem32[w + args.length + i] = info[i]! >>> 0;
    return { mem8: new Uint8Array(buf), mem32, ptr };
}

function ledger(context: GlideContext) {
    return {
        source: context.tmus[0]!.source,
        sampledTmu: context.sampledTmu,
        textureChanged: context.textureChanged,
        textureHandle: context.ffpState.textureHandle,
        textureBinds: context.frameSnapshot.frameCounters.textureBinds,
        uploads: context.frameSnapshot.frameCounters.uploads,
        ringEvents: context.diagnostics.getRecent(8).map(e => `${e.type}:${e.detail}`),
    };
}

describe("grTexSource write-buffer capture", () => {
    test("the ring payload is the whole GrTexInfo, in the struct's own dword order", () => {
        // 5 dwords is not a magic number: it is sizeof(GrTexInfo), and the capture reads
        // the fields at fixed dword indices after the scalar args. If the struct ever
        // grows, the payload size and those indices must move together.
        expect(GR_TEXINFO_SIZE).toBe(20);
        expect(GR_TEXINFO_SMALL_LOD_OFFSET >> 2).toBe(0);
        expect(GR_TEXINFO_LARGE_LOD_OFFSET >> 2).toBe(1);
        expect(GR_TEXINFO_ASPECT_OFFSET >> 2).toBe(2);
        expect(GR_TEXINFO_FORMAT_OFFSET >> 2).toBe(3);
        expect(GR_TEXINFO_DATA_OFFSET >> 2).toBe(4);

        const { spec } = ringHandlerFor(glideRig().context);
        expect(spec).toEqual({ argCount: 4, ptrArgIndex: 3, payloadDwords: GR_TEXINFO_SIZE / 4 });
    });

    test("trap path and ring path leave identical ledgers and sample the same texels", () => {
        const trap = rigWithTexture();
        trap.call("grTexSource", 0, TEX_ADDR, 3, trap.texInfo(7, 7, 3, 10, TEXELS));

        const ring = rigWithTexture();
        const { handler } = ringHandlerFor(ring.context);
        // The struct has other contents by the time the ring is drained; the capture is what counts.
        const e = ringEntry([0, TEX_ADDR, 3, ring.texInfo(0, 0, 0, 0)], TEX_INFO);
        handler(e.mem8, e.mem32, e.ptr);

        expect(ledger(ring.context)).toEqual(ledger(trap.context));
        ring.draw();
        trap.draw();
        expect(ledger(ring.context)).toEqual(ledger(trap.context));
        expect(ledger(ring.context)).toMatchObject({ textureBinds: 1, uploads: 1, textureChanged: false });
        expect(texel(ring.endFrame()[0]!)).toBe("0,255,0,255");
        expect(texel(trap.endFrame()[0]!)).toBe("0,255,0,255");
    });

    test("a null info keeps the source on both paths", () => {
        const results = [false, true].map(viaRing => {
            const rig = rigWithTexture();
            rig.call("grTexSource", 0, TEX_ADDR, 3, rig.texInfo(7, 7, 3, 10, TEXELS));
            if (viaRing) {
                const e = ringEntry([0, 0x20000, 3, 0], TEX_INFO);
                ringHandlerFor(rig.context).handler(e.mem8, e.mem32, e.ptr);
            } else {
                rig.call("grTexSource", 0, 0x20000, 3, 0);
            }
            return ledger(rig.context);
        });
        expect(results[1]).toEqual(results[0]!);
        expect(results[0]!.source?.startAddress).toBe(TEX_ADDR);
    });
});
