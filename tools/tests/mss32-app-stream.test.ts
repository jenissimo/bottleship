import { expect, test } from "bun:test";
import { CTRL_DATA_LENGTH, setCtrl } from "../../src/audio/audio-ring-buffer";
import type { MSSContext } from "../../src/worker/modules/mss32/context";
import { hasStreamingRing } from "../../src/worker/modules/mss32/playback-engine";
import { createStreamExports } from "../../src/worker/modules/mss32/stream";

function mp3(frames: number) {
    const bytes = new Uint8Array(417 * frames);
    for (let i = 0; i < frames; i++) bytes.set([0xff, 0xfb, 0x90, 0, i & 255], i * 417);
    return bytes;
}

// OpusHead, OpusTags and a 20 ms silence packet, with page checksums.
const ogg = Uint8Array.from(Buffer.from(
    "4f676753000200000000000000000100000000000000846cd92401134f707573486561640101000080bb0000000000" +
    "4f6767530000000000000000000001000000010000008758601a01104f707573546167730000000000000000" +
    "4f6767530004c00300000000000001000000020000002993b0dd0103f8fffe", "hex"));

type Pending = {
    fn: number;
    args: number[];
    resume: (eax: number) => number | null;
    enumerationState?: { continueEnumeration(): void };
};

function open(data: Uint8Array, opts: { shortProbe?: boolean; size?: number; refuse?: boolean } = {}) {
    const mem = new Uint8Array(1 << 20);
    const view = new DataView(mem.buffer);
    const name = new TextEncoder().encode("archive-entry\0");
    mem.set(name, 0x100);
    const live = new Map<number, number>();
    let next = 0x10000;
    const memory = {
        alloc(size: number) { const ptr = next; next += size; live.set(ptr, size); return ptr; },
        free(ptr: number) {
            expect(live.has(ptr)).toBe(true);
            mem.fill(0xcd, ptr, ptr + live.get(ptr)!);
            live.delete(ptr);
        },
    };
    let pending: Pending;
    const callbackManager = {
        saveSuspendedThunkContext: () => opts.refuse ? 0 : 1,
        invokeCallback(fn: number, args: number[], _unused: number, resume: Pending["resume"]) {
            pending = { fn, args, resume };
            return { callbackId: 1 };
        },
        getPendingCallback: () => pending,
    };
    const fileCallbacks = { open: 1, close: 2, read: 3, seek: 4 };
    const ctx = {
        process: { getCurrentMemory: () => mem, memory, dispatcher: { callbackManager } },
        fileCallbacks, streams: new Map(), streamsById: new Map(), streamCallbacks: new Map(),
        streamUserData: new Map(), nextStreamId: 1,
    } as unknown as MSSContext;
    const api = createStreamExports(ctx);
    const call = (fn: string, ...args: number[]) => api[fn]!({} as never, mem, args);
    const transcript: string[] = [];
    let cursor = 0, opened = 0;
    const run = ({ fn, args: [a, b, c] }: Pending) => {
        if (fn === fileCallbacks.open) {
            expect(mem.slice(a, a + name.length)).toEqual(name);
            mem[a] = 0; // The app can use its filename argument as scratch.
            transcript.push("open");
            view.setUint32(b, ++opened, true);
            return 1;
        }
        expect(a).toBe(opened);
        if (fn === fileCallbacks.seek) {
            transcript.push(c === 2 ? "end" : "begin");
            cursor = c === 2 ? opts.size ?? data.length : 0;
            return cursor;
        }
        if (fn === fileCallbacks.close) {
            transcript.push("close");
            return 0;
        }
        expect(fn).toBe(fileCallbacks.read);
        const got = Math.min(c, data.length - cursor, opts.shortProbe && opened === 1 ? 64 : Infinity);
        transcript.push(`read ${c}/${got}`);
        mem.set(data.subarray(cursor, cursor + got), b);
        cursor += got;
        return got;
    };

    const finish = (result: ReturnType<typeof call>) => {
        let value: number | null = typeof result === "number" ? result : null;
        while (value === null) {
            const step = pending!;
            value = step.resume(run(step));
            if (value === null) step.enumerationState!.continueEnumeration();
        }
        return value;
    };
    const opening = call("_AIL_open_stream@12", 1, 0x100, 0);
    const provisional = ctx.streamsById.get(1);
    const handle = finish(opening);
    const stream = ctx.streams.get(handle);
    if (handle) {
        call("_AIL_stream_ms_position@12", handle, 0x200, 0x204);
        if (stream?.source) {
            expect(stream.source.fileHandle).toBe(opened);
            expect(live.has(stream.source.scratch)).toBe(true);
            expect(hasStreamingRing(stream)).toBe(true);
            transcript.push("close_stream");
        }
        expect(finish(call("_AIL_close_stream@4", handle))).toBe(0);
    }
    if (provisional) expect(hasStreamingRing(provisional)).toBe(false);
    expect([live.size, ctx.streams.size, ctx.streamsById.size]).toEqual([0, 0, 0]);
    return { transcript, handle, bytes: stream?.fileData, format: stream?.fileFormat,
        rate: stream?.sampleRate, totalMs: view.getUint32(0x200, true), currentMs: view.getUint32(0x204, true) };
}

const probe = (read: string) => ["open", "end", "begin", read, "close"];

function openPcm(fail: boolean) {
    // 80 frames of mono 16-bit PCM at 8 kHz.
    const data = new Uint8Array(204);
    data.set(Buffer.from("52494646c400000057415645666d74201000000001000100401f0000803e00000200100064617461a0000000", "hex"));
    const events: string[] = [];
    const previous = Object.getOwnPropertyDescriptor(globalThis, "self");
    Object.defineProperty(globalThis, "self", { configurable: true, value: {
        postMessage({ type, payload }: { type: string; payload: { sab: SharedArrayBuffer } }) {
            if (type !== "audio_register" && type !== "audio_unregister") return;
            events.push(type);
            // Force the first PCM append to fail after the worklet has received the ring.
            if (fail && type === "audio_register") setCtrl(payload.sab, CTRL_DATA_LENGTH, payload.sab.byteLength);
        },
    } });
    try {
        const result = open(data);
        expect(events).toEqual(["audio_register", "audio_unregister"]);
        return result;
    } finally {
        if (previous) Object.defineProperty(globalThis, "self", previous);
        else Reflect.deleteProperty(globalThis, "self");
    }
}

test("Miles keeps the PCM scratch and app handle until the guest closes the stream", () => {
    const result = openPcm(false);
    expect(result.totalMs).toBe(10);
    expect(result.transcript).toEqual(["open", "end", "begin", "read 204/204", "close_stream", "close"]);
});

test("Miles rolls back the ring, app handle and allocations if priming PCM throws", () => {
    const result = openPcm(true);
    expect(result.handle).toBe(0);
    expect(result.transcript).toEqual(probe("read 204/204"));
});

for (const [format, data, rate, totalMs] of [["mp3", mp3(8), 44100, 209], ["ogg", ogg, 48000, 20]] as const) {
    test(`Miles reuses a complete ${format} probe and matches whole-file playback metadata`, () => {
        const { transcript, ...full } = open(data);
        const { transcript: fallback, ...short } = open(data, { shortProbe: true });
        const one = probe(`read ${data.length}/${data.length}`);
        expect(transcript).toEqual(one);
        expect(fallback).toEqual([...probe(`read ${data.length}/64`), ...one]);
        expect(full).toEqual(short);
        expect(full).toEqual({ handle: 0x10000, bytes: data, format, rate, totalMs, currentMs: 0 });
    });
}

test("Miles copies each app read before scratch reuse and trims a short final chunk", () => {
    const data = mp3(630);
    for (const extra of [0, 5000]) {
        const result = open(data, { size: data.length + extra });
        expect(result.transcript).toEqual([...probe("read 65536/65536"),
            "open", "end", "begin", "read 262144/262144", `read ${566 + extra}/566`, "close"]);
        expect(result.bytes).toEqual(data);
        expect(result.bytes?.buffer.byteLength).toBe(data.length);
    }
});

test("Miles only consumes an encoded probe that covers the full reported file", () => {
    const data = new Uint8Array(65537);
    data.set(mp3(8));
    data[65536] = 79;
    const first = probe("read 65536/65536");
    expect(open(data.subarray(0, 65536)).transcript).toEqual(first);
    const larger = open(data);
    expect(larger.transcript).toEqual([...first, ...probe("read 65537/65537")]);
    expect(larger.bytes).toEqual(data);
});

test("Miles rejects a bogus size and releases allocations on a refused callback chain", () => {
    const data = mp3(8);
    const short = open(data, { size: 96 * 1024 * 1024 });
    expect(short.bytes).toEqual(data);
    expect(short.bytes?.buffer.byteLength).toBe(data.length);
    const bad = open(data, { size: 0xffffffff });
    expect(bad.handle).toBe(0);
    expect(bad.transcript).toEqual([...probe("read 65536/3336"), "open", "end", "begin", "close"]);
    expect(open(data, { refuse: true }).handle).toBe(0);
});
