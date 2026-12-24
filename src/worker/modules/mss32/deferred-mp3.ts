import { probeAudio } from "@bottleship/formats/audio";
import { Logger, LogCategory } from "../../core/logger";
import { MemoryGuard } from "../../core/memory/mem-guard";
import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { AIL_FILE_SEEK_BEGIN, type GuestCall, type GuestCallChain, MAX_WHOLE_FILE, READ_CHUNK, runGuestCallChain } from "./app-file-io";
import { describeMp3Stream } from "./audio-decode";
import { type MSSContext, SMP_DONE, SMP_PLAYING } from "./context";
import { getMemory, setStreamStatus } from "./helpers";
import { playStream, voiceOrigin } from "./playback-engine";
import type { MSSStream } from "./types";
import { reportSoundFailure } from "../../core/audio/host-audio";

type Callbacks = NonNullable<MSSContext["fileCallbacks"]>;
export interface DeferredMp3 {
    cb: Callbacks;
    handle: number;
    size: number;
    head: Uint8Array;
    tail: Uint8Array;
    busy: boolean;
    teardown?: () => void;
}

const TRAILER_BYTES = 192; // probeMp3 checks both ID3v1 and APEv2 here.

export function* tryDeferMp3(
    ctx: MSSContext, stream: MSSStream, cb: Callbacks, handle: number,
    size: number, head: Uint8Array, buffer: number,
): Generator<GuestCall, boolean, number> {
    const offset = size - TRAILER_BYTES;
    if (!handle || !cb.close || size > MAX_WHOLE_FILE || offset <= head.length) return false;
    const pos = yield { fn: cb.seek, args: [handle, offset, AIL_FILE_SEEK_BEGIN], label: "seek(trailer)" };
    if (pos !== offset) return false;
    const got = yield { fn: cb.read, args: [handle, buffer, TRAILER_BYTES], label: "read(trailer)" };
    if (got !== TRAILER_BYTES) return false;
    const mem = getMemory(ctx);
    if (!MemoryGuard.isValidRange(mem, buffer, got)) return false;
    const tail = mem.slice(buffer, buffer + got);
    // Use the normal MP3 probe with the true file extent. A large ID3v2 tag may
    // put the first frame outside the available ranges, which forces a full read.
    const info = probeAudio({
        size,
        readRangeSync(start, end) {
            if (end <= head.length) return head.subarray(start, end);
            if (start >= offset && end <= size) return tail.subarray(start - offset, end - offset);
            throw new RangeError("MP3 probe needs unbuffered bytes");
        },
    });
    if (info?.format !== "mp3" || info.mpegLayer !== 3 || info.durationMs <= 0 || info.dataEnd <= info.dataStart) return false;
    describeMp3Stream(ctx, stream, info);
    stream.deferredMp3 = { cb, handle, size, head, tail, busy: false };
    Logger.log(LogCategory.SYSTEM,
        `MSS32: _AIL_open_stream@12 -> 0x${stream.handle.toString(16)} (streamId=${stream.id}, deferred MP3 via app callbacks, probed ${head.length + tail.length}/${size} bytes, ${info.durationMs} ms)`);
    return true;
}

function* readBody(ctx: MSSContext, source: DeferredMp3): Generator<GuestCall, Uint8Array | null, number> {
    const { cb, handle, size, head, tail } = source;
    const pos = yield { fn: cb.seek, args: [handle, head.length, AIL_FILE_SEEK_BEGIN], label: "seek(body)" };
    if (source.teardown) return null;
    // A sequential archive reader may only support rewinding to the beginning.
    const rewind = pos !== head.length;
    if (rewind) {
        const start = yield { fn: cb.seek, args: [handle, 0, AIL_FILE_SEEK_BEGIN], label: "seek(begin)" };
        if (start !== 0 || source.teardown) return null;
    }
    const begin = rewind ? 0 : head.length;
    const end = rewind ? size : size - tail.length;
    const scratch = ctx.process.memory.alloc(Math.min(READ_CHUNK, end - begin));
    if (!scratch) return null;
    try {
        const data = new Uint8Array(size);
        if (!rewind) {
            data.set(head);
            data.set(tail, end);
        }
        for (let at = begin; at < end;) {
            const ask = Math.min(READ_CHUNK, end - at);
            const got = yield { fn: cb.read, args: [handle, scratch, ask], label: "read(body)" };
            if (source.teardown || got !== ask) return null;
            const mem = getMemory(ctx);
            if (!MemoryGuard.isValidRange(mem, scratch, got)) return null;
            data.set(mem.subarray(scratch, scratch + got), at);
            at += got;
        }
        return data;
    } finally {
        ctx.process.memory.free(scratch);
    }
}

/** Only one chain may use the cursor. An overlapping close hands teardown to
 *  that chain so it never frees a buffer from under an active guest read. */
export function serveDeferredMp3(
    ctx: MSSContext, thunk: Parameters<ThunkImplementation>[0], stream: MSSStream,
    cleanup: number, who: string, teardown?: () => void,
) {
    const source = stream.deferredMp3;
    if (!source) return undefined;
    if (teardown) source.teardown = teardown;
    if (source.busy) {
        if (!source.teardown) requestPlay(ctx, stream);
        return 0;
    }
    const chain = (function* (src: DeferredMp3): GuestCallChain {
        src.busy = true;
        try {
            let data: Uint8Array | null = null;
            if (!src.teardown) {
                requestPlay(ctx, stream);
                try {
                    data = yield* readBody(ctx, src);
                } catch (error) {
                    Logger.error(LogCategory.SYSTEM, `MSS32: failed to load MP3: ${error}`);
                }
                if (!data && !src.teardown) {
                    // Keep the handle for a retry or an explicit close. Never play a prefix.
                    Logger.warn(LogCategory.SYSTEM, `MSS32: incomplete MP3 stream "${stream.filename}"`);
                    reportSoundFailure(voiceOrigin(stream), "incomplete MP3 stream");
                    return 0;
                }
            }
            yield { fn: src.cb.close, args: [src.handle], label: "close" };
            stream.deferredMp3 = undefined;
            if (ctx.streams.get(stream.handle) !== stream) return 0;
            if (src.teardown) src.teardown();
            else if (data) {
                stream.fileData = data;
                if (stream.pendingStart) playStream(ctx, stream);
            }
            return 0;
        } finally {
            src.busy = false;
            if (!src.teardown && stream.pendingStart && ctx.streams.get(stream.handle) === stream) {
                stream.pendingStart = false;
                setStreamStatus(ctx, stream, SMP_DONE);
            }
        }
    })(source);
    return runGuestCallChain(ctx, thunk, cleanup, who, chain, () => {
        // Only guest code can close its archive handle. Release our HSTREAM even
        // when the callback manager cannot enter the guest to release its side.
        if (!source.teardown || stream.deferredMp3 !== source) return;
        stream.deferredMp3 = undefined;
        Logger.error(LogCategory.SYSTEM, `MSS32: guest close not dispatched for "${stream.filename}", app handle ${source.handle} may remain open`);
        if (ctx.streams.get(stream.handle) === stream) source.teardown();
    });
}

function requestPlay(ctx: MSSContext, stream: MSSStream): void {
    stream.pendingStart = true;
    stream.isPaused = false;
    setStreamStatus(ctx, stream, SMP_PLAYING);
}
