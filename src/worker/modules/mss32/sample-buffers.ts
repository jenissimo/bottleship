import { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { Logger, LogCategory } from "../../core/logger";
import { Mem } from "../../core/memory/mem-accessor";
import { MSSContext } from "./context";
import { setSampleType } from "./sample";
import { loadSampleBuffer, sampleBufferOrder, sampleBufferProgress, sampleBuffersStarved, updateSampleBufferPlayback } from "./sample-buffer-playback";

function writeOut(address: number, value: number): void {
    if (address) Mem.writeUint32(address, value >>> 0);
}

export function createSampleBufferExports(ctx: MSSContext): Record<string, ThunkImplementation> {
    const exports: Record<string, ThunkImplementation> = {};

    // _AIL_load_sample_buffer@16
    exports["_AIL_load_sample_buffer@16"] = (ctxThunk, mem, args) => {
        const sample = args[0];
        const bufferNum = args[1];
        const dataPtr = args[2];
        const dataLen = args[3];
        Logger.verbose(LogCategory.SYSTEM, `MSS32: _AIL_load_sample_buffer@16 called: sample=0x${sample.toString(16)}, buf=${bufferNum}, len=${dataLen}`);

        const sampleObj = ctx.samples.get(sample);
        if (!sampleObj) return 0;
        return loadSampleBuffer(ctx, sampleObj, mem, bufferNum, dataPtr, dataLen);
    };

    // _AIL_minimum_sample_buffer_size@12
    exports["_AIL_minimum_sample_buffer_size@12"] = (ctxThunk, mem, args) => {
        const dig = args[0];
        const format = args[1];
        const flags = args[2];
        const base = 44100 * 2 * 2 / 20;
        const aligned = (Math.max(4096, Math.ceil(base)) + 511) & ~511;
        Logger.verbose(LogCategory.SYSTEM, `MSS32: _AIL_minimum_sample_buffer_size@12 called dig=0x${dig.toString(16)} fmt=0x${format.toString(16)} flags=0x${flags.toString(16)} -> ${aligned}`);
        return aligned;
    };

    // _AIL_set_sample_type@12
    exports["_AIL_set_sample_type@12"] = (ctxThunk, mem, args) => {
        const sampleObj = ctx.samples.get(args[0]);
        if (sampleObj) setSampleType(ctx, mem, sampleObj, args[1] >>> 0, args[2] >>> 0);
        return 0;
    };

    // _AIL_sample_buffer_ready@4
    exports["_AIL_sample_buffer_ready@4"] = (ctxThunk, mem, args) => {
        const sampleObj = ctx.samples.get(args[0]);
        if (!sampleObj) return -1;
        updateSampleBufferPlayback(ctx, sampleObj);
        // Native Miles returns the available buffer number, or -1 if both are busy.
        for (let slot = 0; slot < 2; slot++) if (!sampleObj.streamBuffers?.[slot]?.inUse) return slot;
        return -1;
    };

    // Both answer whether the sample has run out of data.
    // _AIL_sample_buffer_info@20 (S, U32* pos0, U32* len0, U32* pos1, U32* len1)
    exports["_AIL_sample_buffer_info@20"] = (ctxThunk, mem, args) => {
        const sampleObj = ctx.samples.get(args[0]);
        if (!sampleObj) return 0;
        updateSampleBufferPlayback(ctx, sampleObj);
        for (let slot = 0; slot < 2; slot++) {
            const { pos, len } = sampleBufferProgress(sampleObj, slot);
            writeOut(args[1 + slot * 2]!, pos);
            writeOut(args[2 + slot * 2]!, len);
        }
        return sampleBuffersStarved(sampleObj) ? 1 : 0;
    };

    // _AIL_sample_buffer_info@24 (S, S32 buffer, U32* pos, U32* len, S32* head, S32* tail)
    exports["_AIL_sample_buffer_info@24"] = (ctxThunk, mem, args) => {
        const sampleObj = ctx.samples.get(args[0]!);
        if (sampleObj) updateSampleBufferPlayback(ctx, sampleObj);
        const { pos, len } = sampleObj ? sampleBufferProgress(sampleObj, args[1]!) : { pos: 0, len: 0 };
        const { head, tail } = sampleObj ? sampleBufferOrder(sampleObj) : { head: -1, tail: -1 };
        writeOut(args[2]!, pos);
        writeOut(args[3]!, len);
        writeOut(args[4]!, head);
        writeOut(args[5]!, tail);
        return sampleObj && sampleBuffersStarved(sampleObj) ? 1 : 0;
    };

    return exports;
}
