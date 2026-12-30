import { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { Logger, LogCategory } from "../../core/logger";
import { MemoryGuard } from "../../core/memory/mem-guard";
import { buildPcmWavImage } from "@bottleship/formats/audio";
import { MSSContext } from "./context";
import { mp3ToPcm, vorbisToPcm, type PcmSource } from "../../core/audio/decode-to-pcm";
import { loadedMp3Decoder, loadMp3Decoder } from "../../core/audio/mp3-decoder";
import { markRestartable } from "../../core/thunking/restartable";
import { type GuestCallChain, runGuestCallChain } from "./app-file-io";
import { getMemory, makeView, readCStringIfLikely } from "./helpers";
import {
    DIG_F_ADPCM_MASK,
    ailBitsForWav,
    countWavSampleFrames,
    decodeAdpcmToS16,
    inspectWavImage,
    readAilSoundInfo,
    writeAilSoundInfo,
} from "./audio-decode";

/** What Miles tells an AILLENGTHYCB. State 1 offers a function that sets codec preferences; ours have none, so it is left out. */
const LENGTHY_INIT = 0, LENGTHY_UPDATE = 2, LENGTHY_DONE = 3;

/** The file types of the ASI codecs that came with Miles. Its voice codecs (.v12, .v24, .v29) are not here. */
const ASI_CODECS: Readonly<Record<string, (image: Uint8Array) => PcmSource | null>> = {
    ".mp3": image => mp3ToPcm(loadedMp3Decoder()!, image),
    ".ogg": image => vorbisToPcm(image),
};

/**
 * Hands a .WAV file image to the program, in a block that AIL_mem_free_lock takes back. Both places may be
 * NULL. It is the whole file and not the bare samples: callers feed it to AIL_WAV_info and
 * AIL_set_sample_file, which parse a RIFF header.
 */
function giveWavImage(ctx: MSSContext, image: Uint8Array, wavOut: number, sizeOut: number, what: string): boolean {
    const block = wavOut ? ctx.process.memory.alloc(image.byteLength) : 0;
    if (wavOut && !block) {
        ctx.lastErrorStr = "Out of memory.";
        Logger.error(LogCategory.SYSTEM, `MSS32: ${what}: failed to allocate ${image.byteLength} bytes`);
        return false;
    }
    const mem = getMemory(ctx), view = makeView(mem);
    if (block) {
        if (!MemoryGuard.writeBytes(mem, block, image, `MSS32:${what}`)) {
            ctx.process.memory.free(block);
            return false;
        }
        ctx.memAllocatedByMss.add(block);
        view.setUint32(wavOut, block, true);
    }
    if (sizeOut) view.setUint32(sizeOut, image.byteLength, true);
    return true;
}

/** AIL_decompress_ASI. A program that cancels still gets the sound up to there, together with the failure, as from Miles. */
function* decompress(ctx: MSSContext, source: PcmSource, wavOut: number, sizeOut: number, callback: number): GuestCallChain {
    const parts: Int16Array[] = [];
    let cancelled = false;
    if (callback && !(yield { fn: callback, args: [LENGTHY_INIT, 0], label: "begin" })) {
        source.pieces.return();
        ctx.lastErrorStr = "Decompression cancelled.";
        return 0;
    }
    for (const { samples, done } of source.pieces) {
        parts.push(samples);
        if (callback && !(yield { fn: callback, args: [LENGTHY_UPDATE, Math.floor(done * 100)], label: "progress" })) {
            cancelled = true;
            break;
        }
    }
    const pcm = new Uint8Array(parts.reduce((bytes, part) => bytes + part.byteLength, 0));
    let at = 0;
    for (const part of parts) {
        pcm.set(new Uint8Array(part.buffer, part.byteOffset, part.byteLength), at);
        at += part.byteLength;
    }
    const given = giveWavImage(ctx, buildPcmWavImage(pcm, source.channels, source.sampleRate), wavOut, sizeOut, "AIL_decompress_ASI");
    if (callback) yield { fn: callback, args: [LENGTHY_DONE, 0], label: "end" };
    if (cancelled) ctx.lastErrorStr = "Decompression cancelled.";
    return given && !cancelled ? 1 : 0;
}

export function createWavInfoExports(ctx: MSSContext): Record<string, ThunkImplementation> {
    const exports: Record<string, ThunkImplementation> = {};

    const ailWavInfo: ThunkImplementation = (ctxThunk, mem, args) => {
        const wavPtr = args[0];
        const infoPtr = args[1];
        if (!wavPtr || !infoPtr) {
            Logger.warn(LogCategory.SYSTEM, "MSS32: _AIL_WAV_info@8: NULL pointer");
            return 0;
        }

        const wav = inspectWavImage(mem, wavPtr);
        if (!wav) {
            Logger.warn(LogCategory.SYSTEM, `MSS32: _AIL_WAV_info@8: failed to parse WAV at 0x${wavPtr.toString(16)}`);
            return 0;
        }

        const blockSize = wav.blockAlign || (wav.channels * Math.max(1, wav.bitsPerSample >> 3));
        const samples = countWavSampleFrames(wav);

        writeAilSoundInfo(mem, infoPtr, {
            format: wav.formatTag,
            dataPtr: wav.dataGuestPtr,
            dataLen: wav.dataChunkSize,
            rate: wav.sampleRate,
            bits: ailBitsForWav(wav.formatTag, wav.bitsPerSample),
            channels: wav.channels,
            samples,
            blockSize,
            initialPtr: wav.dataGuestPtr,
        });

        if (wav.formatTag === 17 || wav.formatTag === 2) {
            ctx.wavFormatByDataPtr.set(wav.dataGuestPtr, wav.formatTag);
        }

        Logger.log(
            LogCategory.SYSTEM,
            `MSS32: _AIL_WAV_info@8: wav=0x${wavPtr.toString(16)} tag=${wav.formatTag} ` +
            `${wav.channels}ch ${wav.sampleRate}Hz data=0x${wav.dataGuestPtr.toString(16)} len=${wav.dataChunkSize} samples=${samples}`
        );
        return 1;
    };

    exports["_AIL_WAV_info@8"] = ailWavInfo;
    exports["AIL_WAV_info"] = ailWavInfo;

    exports["_AIL_decompress_ADPCM@12"] = (ctxThunk, mem, args) => {
        const infoPtr = args[0];
        const outDataPtrPtr = args[1];
        const outSizePtr = args[2];

        const info = readAilSoundInfo(mem, infoPtr);
        if (!info) {
            Logger.warn(LogCategory.SYSTEM, "MSS32: _AIL_decompress_ADPCM@12: invalid arguments");
            return 0;
        }
        if ((info.format & DIG_F_ADPCM_MASK) === 0 && info.format !== 17 && !(info.format === 2 && info.bits === 4)) {
            Logger.warn(LogCategory.SYSTEM, `MSS32: _AIL_decompress_ADPCM@12: not ADPCM format=${info.format}`);
            return 0;
        }
        if (!info.dataPtr || info.dataLen === 0) {
            Logger.warn(LogCategory.SYSTEM, "MSS32: _AIL_decompress_ADPCM@12: empty source buffer");
            return 0;
        }
        if (!MemoryGuard.isValidRange(mem, info.dataPtr, info.dataLen)) {
            Logger.warn(LogCategory.SYSTEM, `MSS32: _AIL_decompress_ADPCM@12: source out of bounds ptr=0x${info.dataPtr.toString(16)} len=${info.dataLen}`);
            return 0;
        }
        if ((outDataPtrPtr && !MemoryGuard.isValidRange(mem, outDataPtrPtr, 4)) || (outSizePtr && !MemoryGuard.isValidRange(mem, outSizePtr, 4))) {
            Logger.warn(LogCategory.SYSTEM, "MSS32: _AIL_decompress_ADPCM@12: invalid output pointers");
            return 0;
        }

        const formatTag = ctx.wavFormatByDataPtr.get(info.dataPtr) ?? (info.format === 2 ? 2 : 17);
        const channels = Math.max(1, info.channels);
        const blockAlign = info.blockSize || (channels * 4);
        const compressed = mem.subarray(info.dataPtr, info.dataPtr + info.dataLen);

        let pcm: Int16Array;
        try {
            pcm = decodeAdpcmToS16(compressed, formatTag, channels, blockAlign);
        } catch (e) {
            Logger.error(LogCategory.SYSTEM, `MSS32: _AIL_decompress_ADPCM@12: decode failed: ${e}`);
            return 0;
        }
        if (pcm.length === 0) {
            Logger.warn(LogCategory.SYSTEM, "MSS32: _AIL_decompress_ADPCM@12: decoder produced 0 samples");
            return 0;
        }

        const pcmBytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
        const image = buildPcmWavImage(pcmBytes, channels, info.rate || 22050);
        if (!giveWavImage(ctx, image, outDataPtrPtr, outSizePtr, "AIL_decompress_ADPCM")) return 0;
        Logger.log(LogCategory.SYSTEM, `MSS32: _AIL_decompress_ADPCM@12: ${info.dataLen} bytes ADPCM (tag=${formatTag}) -> ${pcmBytes.byteLength} bytes PCM`);
        return 1;
    };
    exports["AIL_decompress_ADPCM"] = exports["_AIL_decompress_ADPCM@12"];

    exports["_AIL_decompress_ASI@24"] = (ctxThunk, mem, args) => {
        const [data, size, suffixPtr, wavOut, sizeOut, callback] = args as [number, number, number, number, number, number];
        if (!data || !size || !MemoryGuard.isValidRange(mem, data, size)
            || (wavOut && !MemoryGuard.isValidRange(mem, wavOut, 4)) || (sizeOut && !MemoryGuard.isValidRange(mem, sizeOut, 4))) return 0;
        const suffix = readCStringIfLikely(mem, suffixPtr) ?? "";
        const type = suffix.slice(Math.max(0, suffix.lastIndexOf("."))).toLowerCase(), open = ASI_CODECS[type];
        if (!open) {
            ctx.lastErrorStr = "No codec found for requested input type.";
            Logger.warn(LogCategory.SYSTEM, `MSS32: AIL_decompress_ASI: no codec for "${suffix}"`);
            return 0;
        }
        if (type === ".mp3" && !loadedMp3Decoder()) {
            return markRestartable(loadMp3Decoder().then(
                () => ({ value: 0, reissue: true }),
                () => ({ value: 0, stackCleanup: 24 }),
            ));
        }
        // The program may change the block while its callback runs.
        const source = open(mem.slice(data, data + size));
        if (!source) {
            Logger.warn(LogCategory.SYSTEM, `MSS32: AIL_decompress_ASI: ${size} bytes are no "${suffix}" stream`);
            return 0;
        }
        return runGuestCallChain(ctx, ctxThunk, 24, "mss32:AIL_decompress_ASI", decompress(ctx, source, wavOut, sizeOut, callback));
    };
    exports["AIL_decompress_ASI"] = exports["_AIL_decompress_ASI@24"];

    return exports;
}
