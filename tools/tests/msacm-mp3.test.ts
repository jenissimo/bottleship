import { expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Msacm32 } from "../../src/worker/modules/msacm32";
import type { ThunkResult } from "../../src/worker/core/thunking/thunk-dispatcher";

const FRAME_BYTES = 168;
const PCM_BYTES = 2304;
const SRC_FMT = 0x1000, DST_FMT = 0x1100, OUT = 0x1200, HEADER = 0x1300;
const SRC = 0x2000, DST = 0x4000;

test("ACM converts complete MPEG Layer III frames and reports exact consumption", async () => {
    const wasm = readFileSync(join(import.meta.dir, "../../public/mp3-decoder.wasm"));
    const fetchCodec = spyOn(globalThis, "fetch").mockImplementation(async () => new Response(wasm));
    try {
        const mem = new Uint8Array(0x10000);
        const view = new DataView(mem.buffer);
        const acm = new Msacm32();
        acm.initialize({ resetGeneration: 1 } as never);
        const call = (name: string, ...args: number[]) =>
            acm.exports[name]!({} as never, mem, args);

        view.setUint16(SRC_FMT, 0x55, true);
        view.setUint16(SRC_FMT + 2, 2, true);
        view.setUint32(SRC_FMT + 4, 24000, true);
        view.setUint32(SRC_FMT + 8, 7000, true);
        view.setUint16(SRC_FMT + 12, 1, true);
        view.setUint16(SRC_FMT + 16, 12, true);
        view.setUint16(SRC_FMT + 18, 1, true);
        view.setUint16(SRC_FMT + 24, FRAME_BYTES, true);
        view.setUint16(SRC_FMT + 26, 1, true);
        view.setUint16(DST_FMT, 1, true);
        view.setUint16(DST_FMT + 2, 2, true);
        view.setUint32(DST_FMT + 4, 24000, true);
        view.setUint16(DST_FMT + 12, 4, true);
        view.setUint16(DST_FMT + 14, 16, true);

        expect(call("acmStreamOpen", 0, 0, SRC_FMT, DST_FMT, 0, 0, 0, 1)).toBe(0);
        const opened = await call("acmStreamOpen", OUT, 0, SRC_FMT, DST_FMT, 0, 0, 0, 0) as ThunkResult;
        expect(view.getUint32(OUT, true)).toBe(0);
        expect(opened.resumeOnOwner!({ mem, esp: 0, returnAddr: 0 })).toBe(0);
        const stream = view.getUint32(OUT, true);
        expect(stream).toBeGreaterThan(0);
        expect(() => acm.captureSavestate()).toThrow("MPEG Layer III conversion stream is open");

        // Native MSACM rounds a source size up and a destination size down.
        expect(call("acmStreamSize", stream, FRAME_BYTES + 1, OUT, 0)).toBe(0);
        expect(view.getUint32(OUT, true)).toBe(PCM_BYTES * 2);
        expect(call("acmStreamSize", stream, PCM_BYTES - 1, OUT, 1)).toBe(512);
        expect(call("acmStreamSize", stream, PCM_BYTES * 2 + 1, OUT, 1)).toBe(0);
        expect(view.getUint32(OUT, true)).toBe(FRAME_BYTES * 2);

        // A synthetic MPEG-2 stereo frame with zero side information and sample data.
        mem.set([0xff, 0xf3, 0x74, 0x54], SRC);
        mem.set([0xff, 0xf3, 0x74, 0x54], SRC + FRAME_BYTES);
        view.setUint32(HEADER, 84, true);
        view.setUint32(HEADER + 12, SRC, true);
        view.setUint32(HEADER + 16, FRAME_BYTES - 1, true);
        view.setUint32(HEADER + 28, DST, true);
        view.setUint32(HEADER + 32, PCM_BYTES, true);
        expect(call("acmStreamPrepareHeader", stream, HEADER, 0)).toBe(0);
        expect(call("acmStreamConvert", stream, HEADER, 4)).toBe(0);
        expect(view.getUint32(HEADER + 20, true)).toBe(0);
        expect(view.getUint32(HEADER + 36, true)).toBe(0);

        mem.fill(0x5a, DST, DST + PCM_BYTES * 2);
        view.setUint32(HEADER + 16, FRAME_BYTES * 2, true);
        expect(call("acmStreamConvert", stream, HEADER, 4)).toBe(0);
        expect(view.getUint32(HEADER + 20, true)).toBe(FRAME_BYTES);
        expect(view.getUint32(HEADER + 36, true)).toBe(PCM_BYTES);
        expect(mem.subarray(DST, DST + PCM_BYTES)).toEqual(new Uint8Array(PCM_BYTES));
        expect(mem[DST + PCM_BYTES]).toBe(0x5a);

        view.setUint32(HEADER + 12, SRC + FRAME_BYTES, true);
        view.setUint32(HEADER + 16, FRAME_BYTES, true);
        expect(call("acmStreamConvert", stream, HEADER, 4)).toBe(0);
        expect(view.getUint32(HEADER + 20, true)).toBe(FRAME_BYTES);
        expect(view.getUint32(HEADER + 36, true)).toBe(PCM_BYTES);
        expect(call("acmStreamReset", stream, 0)).toBe(0);
        expect(call("acmStreamUnprepareHeader", stream, HEADER, 0)).toBe(0);
        expect(call("acmStreamClose", stream, 0)).toBe(0);
        expect(acm.captureSavestate().streams).toEqual([]);
    } finally {
        fetchCodec.mockRestore();
    }
});
