import { expect, spyOn, test } from "bun:test";
import { CTRL_DATA_LENGTH, setCtrl } from "../../src/audio/audio-ring-buffer";
import { Logger } from "../../src/worker/core/logger";
import { System } from "../../src/worker/core/system";
import { CallbackManager } from "../../src/worker/core/thunking/callback-manager";
import { hasAppFileCallbacks, runGuestCallChain, type GuestCallChain } from "../../src/worker/modules/mss32/app-file-io";
import { createMSSContext, SMP_DONE, SMP_PLAYING, SMP_STOPPED } from "../../src/worker/modules/mss32/context";
import { hasStreamingRing } from "../../src/worker/modules/mss32/playback-engine";
import { captureMssSavestate } from "../../src/worker/modules/mss32/savestate";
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
};

type Options = {
    shortProbe?: boolean; size?: number; refuse?: boolean; refuseInvoke?: boolean;
    failSeekAt?: number; shortReadAt?: number; failAlloc?: boolean;
    clearCallbacksOnFailure?: boolean;
};

function prepare(data: Uint8Array, opts: Options = {}) {
    const mem = new Uint8Array(1 << 20);
    const view = new DataView(mem.buffer);
    const name = new TextEncoder().encode("archive-entry\0");
    mem.set(name, 0x100);
    const live = new Map<number, number>();
    let next = 0x10000;
    const memory = {
        alloc(size: number) {
            if (opts.failAlloc) return 0;
            const ptr = next; next += size; live.set(ptr, size); return ptr;
        },
        free(ptr: number) {
            expect(live.has(ptr)).toBe(true);
            mem.fill(0xcd, ptr, ptr + live.get(ptr)!);
            live.delete(ptr);
        },
    };
    const transcript: string[] = [];
    let pending: Pending | undefined;
    const callbackManager = {
        saveSuspendedThunkContext: () => opts.refuse ? 0 : 1,
        abandonSuspendedFrame(id: number) { pending = undefined; transcript.push(`abandon ${id}`); },
        invokeCallback(fn: number, args: number[], _unused: number, resume: Pending["resume"]) {
            if (opts.refuseInvoke) return { callbackId: 0 };
            pending = { fn, args, resume };
            return { callbackId: 1 };
        },
    };
    const fileCallbacks = { open: 1, close: 2, read: 3, seek: 4 };
    const ctx = createMSSContext({ getCurrentMemory: () => mem, memory, dispatcher: { callbackManager } } as never);
    ctx.fileCallbacks = fileCallbacks;
    ctx.nextStreamId = 1;
    const api = createStreamExports(ctx);
    const call = (fn: string, ...args: number[]) => api[fn]!({} as never, mem, args);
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
            transcript.push(c === 2 ? "end" : b ? `seek ${b}` : "begin");
            if (b === opts.failSeekAt) {
                if (opts.clearCallbacksOnFailure) ctx.fileCallbacks = null;
                return -1;
            }
            cursor = c === 2 ? opts.size ?? data.length : b;
            return cursor;
        }
        if (fn === fileCallbacks.close) {
            transcript.push("close");
            return 0;
        }
        expect(fn).toBe(fileCallbacks.read);
        if (opts.clearCallbacksOnFailure && opts.shortReadAt === cursor) ctx.fileCallbacks = null;
        const got = Math.min(c, Math.max(0, data.length - cursor), opts.shortProbe && opened === 1 ? 64 : Infinity,
            opts.shortReadAt === cursor ? c - 1 : Infinity);
        transcript.push(`read ${c}/${got}`);
        mem.set(data.subarray(cursor, cursor + got), b);
        cursor += got;
        return got;
    };

    const finish = (result: ReturnType<typeof call>, onRead?: () => void) => {
        let value: number | null = typeof result === "number" ? result : null;
        while (value === null) {
            const step = pending!;
            if (onRead && step.fn === fileCallbacks.read) {
                onRead();
                onRead = undefined;
            }
            value = step.resume(run(step));
            if (value === null) expect(pending).not.toBe(step);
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
    }
    const close = () => {
        if (ctx.streams.has(handle)) expect(finish(call("_AIL_close_stream@4", handle))).toBe(0);
        if (provisional) expect(hasStreamingRing(provisional)).toBe(false);
        expect([live.size, ctx.streams.size, ctx.streamsById.size]).toEqual([0, 0, 0]);
        return { transcript, handle, bytes: stream?.fileData, format: stream?.fileFormat,
            rate: stream?.sampleRate, totalMs: view.getUint32(0x200, true), currentMs: view.getUint32(0x204, true) };
    };
    return { ctx, stream, view, handle, call, finish, transcript, close };
}

function open(data: Uint8Array, opts?: Options) {
    return prepare(data, opts).close();
}

const probe = (read: string) => ["open", "end", "begin", read, "close"];

test("Miles requires a close callback before adopting an app's file handles", () => {
    const ctx = createMSSContext({} as never);
    ctx.fileCallbacks = { open: 1, close: 0, read: 3, seek: 4 };
    expect(hasAppFileCallbacks(ctx)).toBe(false);
});

test.each(["success", "rejection"])("Miles callback chain restores the caller's RET 12 on %s", outcome => {
    const reject = outcome === "rejection";
    const system = System.getInstance(), scheduler = system.scheduler;
    const mem = new Uint8Array(0x10000), view = new DataView(mem.buffer);
    const cpu = { reg32: new Int32Array(8), instruction_pointer: new Int32Array(1), is_jumping: false };
    const entry = 0xc000, caller = 0x1000, target = 0x1200;
    cpu.reg32[4] = entry;
    view.setUint32(entry, caller, true);
    let pins = 0, freed = 0, abandoned = 0;
    const cm = new CallbackManager({ cpu }, {} as never, () => mem);
    const ctx = createMSSContext({ dispatcher: { callbackManager: cm } } as never);
    const chain = (function* (): GuestCallChain {
        try {
            const first = yield { fn: target, args: [1, 2], label: "open" };
            const next = yield { fn: target, args: [first, 3, 4], label: "read" };
            return yield { fn: reject ? 0 : target, args: [next], label: "close" };
        } finally { freed++; }
    })();
    try {
        system.scheduler = {
            getCurrentThreadId: () => 1, getThreadStackBounds: () => ({ base: 0xa000, top: 0xd000 }),
            wakeCurrentThreadForCallbackDispatch: () => true,
            pinCurrentThread: () => { pins++; }, unpinThread: () => { pins--; },
        } as never;
        cm.initialize({ getRegions: () => ({ callbackStubPoolBase: 0x4000, callbackStubPoolSize: 0x4000 }) } as never);
        const result = runGuestCallChain(ctx, { esp: entry }, 12, "mss32:test", chain, () => { abandoned++; });
        expect(result).toMatchObject({ suspendedForCallback: true, stackCleanup: 12 });
        for (let i = 0; i < (reject ? 2 : 3); i++) {
            const call = cm.getForensicState().lastInvoke!;
            expect(call.espBeforeInvoke).toBe(entry);
            expect(call.args[0]).toBe(i + 1);
            expect([pins, cm.getPendingCount()]).toEqual([1, 1]);
            // A stdcall callback popped its args. Its return stub pushed EAX before the OUT.
            cpu.reg32[4] = entry - 4;
            view.setUint32(entry - 4, i + 2, true);
            cpu.instruction_pointer[0] = call.stubAddress + 12;
            cpu.is_jumping = false;
            cm.handleCallbackReturn(call.callbackId);
        }
        expect([cpu.instruction_pointer[0], cpu.reg32[4], cpu.reg32[0], cpu.is_jumping])
            .toEqual([caller, entry + 16, reject ? 0 : 4, true]);
        expect([cm.getPendingCount(), cm.getActiveSuspendedFrameId(), pins, freed, abandoned])
            .toEqual([0, 0, 0, 1, reject ? 1 : 0]);
    } finally {
        cm.reset();
        system.scheduler = scheduler;
    }
});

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
        const result = open(data, { size: data.length + extra, shortProbe: true });
        expect(result.transcript).toEqual([...probe("read 65536/64"),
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

const largeProbe = ["open", "end", "begin", "read 65536/65536", "seek 375108", "read 192/192"];
const body = ["seek 65536", "read 262144/262144", "read 47428/47428", "close"];

test("Miles answers MP3 length and rate from the same ranges as a whole-file probe, without fetching the body", () => {
    const data = mp3(900);
    data.set(Buffer.from("TAG"), data.length - 128);
    for (const totalMs of [23448, 26122]) {
        if (totalMs === 26122) data.set([0x58, 0x69, 0x6e, 0x67, 0, 0, 0, 1, 0, 0, 3, 232], 36); // Xing, 1000 frames.
        const lazy = prepare(data);
        const full = prepare(data, { shortProbe: true });
        expect(lazy.transcript).toEqual(largeProbe);
        expect(lazy.stream?.fileData).toBeNull();
        expect(() => captureMssSavestate(lazy.ctx)).toThrow("app file callback handle");
        for (const f of [lazy, full]) {
            const pcmBytes = Math.floor(176400 * totalMs / 1000);
            expect(f.view.getUint32(f.handle + 0x14, true)).toBe(pcmBytes);
            expect(f.view.getUint32(f.handle + 0x1c, true)).toBe(pcmBytes);
            expect(f.call("_AIL_stream_playback_rate@4", f.handle)).toBe(44100);
            expect(f.close()).toMatchObject({ format: "mp3", rate: 44100, totalMs, currentMs: 0 });
        }
        expect(lazy.transcript).toEqual([...largeProbe, "close"]);
    }
});

function withAudio(run: (played: unknown[]) => void) {
    const played: unknown[] = [];
    const previous = Object.getOwnPropertyDescriptor(globalThis, "self");
    Object.defineProperty(globalThis, "self", { configurable: true, value: {
        postMessage({ type, payload }: { type: string; payload: unknown }) {
            if (type === "audio_play_encoded") played.push(payload);
        },
    } });
    try { run(played); } finally {
        if (previous) Object.defineProperty(globalThis, "self", previous);
        else Reflect.deleteProperty(globalThis, "self");
    }
}

for (const fn of ["_AIL_start_stream@4", "_AIL_resume_stream@4", "_AIL_pause_stream@8"]) {
    test(`Miles ${fn} completes the original MP3 handle once and preserves the seek and rate`, () => withAudio(played => {
        const data = mp3(900);
        data.set([21, 45, 79], data.length - 3);
        for (const shortProbe of [false, true]) {
            const { ctx, call, handle, finish, transcript, view, close } = prepare(data, { shortProbe });
            ctx.fileCallbacks = null; // The original callbacks own the open handle.
            call("_AIL_set_stream_ms_position@8", handle, 1250);
            call("_AIL_set_stream_playback_rate@8", handle, 22050);
            call("_AIL_stream_ms_position@12", handle, 0x200, 0x204);
            expect(view.getUint32(0x204, true)).toBe(1250);
            const start = call(fn, handle, 0);
            if (!shortProbe) expect(start).toMatchObject({ stackCleanup: fn.endsWith("@8") ? 8 : 4 });
            finish(start);
            expect(call("_AIL_stream_status@4", handle)).toBe(SMP_PLAYING);
            close();
            if (!shortProbe) expect(transcript).toEqual([...largeProbe, ...body]);
        }
        expect(played).toHaveLength(2);
        expect(played[0]).toEqual(played[1]);
        expect(played[0]).toMatchObject({ data, mimeType: "audio/mpeg", positionRateHz: 44100,
            playbackRate: 0.5, startOffsetMs: 1250 });
    }));
}

test("Miles falls back to a full read if the trailer or the first MP3 frame is unavailable", () => {
    for (const opts of [{ failSeekAt: 375108 }, { shortReadAt: 375108 }, {}]) {
        const data = mp3(900);
        if (!opts.failSeekAt && !opts.shortReadAt) {
            data.fill(0);
            data.set([73, 68, 51, 4, 0, 0, 0, 4, 0, 0]); // ID3v2 payload covers the whole probe.
            data.set(mp3(8), 65546);
        }
        const result = open(data, opts);
        expect(result.bytes).toEqual(data);
        expect(result.transcript.slice(-7)).toEqual(["close", "open", "end", "begin",
            "read 262144/262144", "read 113156/113156", "close"]);
    }
});

test("Miles reopens through the original callbacks if the guest uninstalls them during the trailer probe", () => {
    const data = mp3(900);
    for (const failure of [{ failSeekAt: 375108 }, { shortReadAt: 375108 }]) {
        const { ctx, close } = prepare(data, { ...failure, clearCallbacksOnFailure: true });
        expect(ctx.fileCallbacks).toBeNull();
        expect(() => captureMssSavestate(ctx)).toThrow("was read whole through the title's own file callbacks");
        const result = close();
        expect(result.bytes).toEqual(data);
        expect(result.transcript).toEqual([...largeProbe.slice(0, -1),
            ...(failure.shortReadAt ? ["read 192/191"] : []), "close",
            "open", "end", "begin", "read 262144/262144", "read 113156/113156", "close"]);
    }
});

test("Miles rewinds a sequential archive when the reader refuses a backwards seek to the body", () => withAudio(played => {
    const data = mp3(900);
    const { call, handle, finish, close } = prepare(data, { failSeekAt: 65536 });
    finish(call("_AIL_start_stream@4", handle));
    expect(played).toHaveLength(1);
    expect(played[0]).toMatchObject({ data });
    expect(close().transcript).toEqual([...largeProbe, "seek 65536", "begin",
        "read 262144/262144", "read 113156/113156", "close"]);
}));

test("Miles never starts a partial MP3 and closes it once after a failed read, allocation or park", () => withAudio(played => {
    for (const failure of [{ shortReadAt: 327680 }, { failSeekAt: 65536, shortReadAt: 0 }, { failAlloc: true }, { refuse: true }]) {
        const opts: Options = {};
        const { call, handle, finish, stream, close } = prepare(mp3(900), opts);
        Object.assign(opts, failure);
        finish(call("_AIL_start_stream@4", handle));
        expect(call("_AIL_stream_status@4", handle)).toBe(SMP_DONE);
        expect(stream?.fileData).toBeNull();
        opts.refuse = false;
        expect(close().transcript.filter(event => event === "close")).toHaveLength(1);
    }
    expect(played).toHaveLength(0);
}));

test("Miles retries the same MP3 handle after a short read and honors the latest seek", () => withAudio(played => {
    const opts: Options = { shortReadAt: 327680 };
    const data = mp3(900);
    const { call, handle, finish, close } = prepare(data, opts);
    finish(call("_AIL_start_stream@4", handle));
    expect(call("_AIL_stream_status@4", handle)).toBe(SMP_DONE);
    expect(played).toHaveLength(0);
    delete opts.shortReadAt;
    finish(call("_AIL_resume_stream@4", handle), () => {
        call("_AIL_set_stream_ms_position@8", handle, 1750);
    });
    expect(call("_AIL_stream_status@4", handle)).toBe(SMP_PLAYING);
    expect(played).toHaveLength(1);
    expect(played[0]).toMatchObject({ data, startOffsetMs: 1750 });
    expect(close().transcript).toEqual([...largeProbe,
        "seek 65536", "read 262144/262144", "read 47428/47427", ...body]);
}));

test("Miles serializes overlapping starts, pause and close with an in-flight MP3 read", () => withAudio(played => {
    for (const cancel of [true, false]) {
        const { call, handle, finish, ctx, transcript, close } = prepare(mp3(900));
        finish(call("_AIL_start_stream@4", handle), () => {
            expect(call("_AIL_resume_stream@4", handle)).toBe(0);
            expect(call("_AIL_pause_stream@8", handle, 1)).toBe(0);
            expect(call("_AIL_stream_status@4", handle)).toBe(SMP_STOPPED);
            if (cancel) expect(call("_AIL_close_stream@4", handle)).toBe(0);
        });
        expect(played).toHaveLength(0);
        if (cancel) {
            expect(ctx.streams.has(handle)).toBe(false);
            expect(transcript).toEqual([...largeProbe, "seek 65536", "read 262144/262144", "close"]);
        } else {
            expect(call("_AIL_resume_stream@4", handle)).toBe(0);
            expect(played).toHaveLength(1);
            expect(transcript).toEqual([...largeProbe, ...body]);
        }
        close();
    }
}));

test("Miles frees a deferred stream and reports an unissued guest close when dispatch fails", () => {
    const errors = spyOn(Logger, "error").mockImplementation(() => {});
    try {
        for (const failure of ["park", "invoke", "overlap"]) {
            const opts: Options = {};
            const { call, handle, finish, close } = prepare(mp3(900), opts);
            if (failure === "overlap") {
                finish(call("_AIL_start_stream@4", handle), () => {
                    expect(call("_AIL_close_stream@4", handle)).toBe(0);
                    opts.refuseInvoke = true;
                });
            } else {
                opts.refuse = failure === "park";
                opts.refuseInvoke = failure === "invoke";
            }
            const { transcript } = close();
            expect(transcript).toEqual([...largeProbe,
                ...(failure === "overlap" ? ["seek 65536", "read 262144/262144"] : []),
                ...(failure === "invoke" ? ["abandon 1"] : [])]);
        }
        expect(errors.mock.calls.filter(([, msg]) => String(msg).includes("guest close not dispatched"))).toHaveLength(3);
    } finally {
        errors.mockRestore();
    }
});
