import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { mss32Module } from "../../src/worker/api/mss32.api";
import { invokeEOSCallback } from "../../src/worker/modules/mss32/callbacks";
import { createMSSContext, SMP_DONE, SMP_FREE, SMP_PLAYING, SMP_STOPPED, type MSSContext } from "../../src/worker/modules/mss32/context";
import { setStreamStatus } from "../../src/worker/modules/mss32/helpers";
import { createSampleExports } from "../../src/worker/modules/mss32/sample";
import { createStreamExports } from "../../src/worker/modules/mss32/stream";
import { ensureStreamingRing } from "../../src/worker/modules/mss32/playback-engine";
import { refillStream } from "../../src/worker/modules/mss32/stream-engine";
import type { MSSStream } from "../../src/worker/modules/mss32/types";

type Posted = { callbackAddr: number; args: number[] };
const DRIVER = 0x1000, SLOT = 0x2000, STREAM = 0x4000, CB = 0x401000;
const system = System.getInstance();
const saved = { scheduler: system.scheduler, process: system.process };
let memory: Uint8Array, ctx: MSSContext, queue: Posted[], pump: boolean;
let exports: ReturnType<typeof createSampleExports>;
const call = (name: string, ...args: number[]) => exports[name]!({} as never, memory, args) as number;
const posted = () => queue.map((cb) => [cb.callbackAddr, ...cb.args]);
const floatBits = (value: number) => new Uint32Array(new Float32Array([value]).buffer)[0]!;

beforeEach(() => {
    queue = []; pump = true;
    memory = new Uint8Array(0x10000);
    Mem.bind(() => memory);
    Object.assign(system, { process: {}, scheduler: {
        ensureTimerPumpThread: () => {},
        postTimerCallback: (callbackAddr: number, args: number[]) => pump && (queue.push({ callbackAddr, args }), true),
        cancelTimerCallbacks: (match: (cb: Posted) => boolean) => { queue = queue.filter((cb) => !match(cb)); return 0; },
    } });
    ctx = createMSSContext({ getCurrentMemory: () => memory, memory: { free: () => {} } } as never);
    ctx.digitalDriverHandle = DRIVER;
    ctx.driverSampleArray = SLOT;
    ctx.driverMaxSamples = 1;
    new DataView(memory.buffer).setUint32(SLOT + 8, SMP_FREE, true);
    exports = { ...createSampleExports(ctx), ...createStreamExports(ctx) };
});
afterEach(() => { Object.assign(system, saved); });

function openStream(loopCount = 1) {
    const stream = { id: 7, handle: STREAM, volume: 127, pan: 64, loopCount, isPlaying: false, source: { kind: "vfs" } } as never;
    ctx.streams.set(STREAM, stream);
    return stream;
}

describe("Miles end-of-sound callbacks", () => {
    test("a stream that played out calls back without AIL_serve, once, with the handle alone", () => {
        const stream = openStream();
        call("_AIL_register_stream_callback@8", STREAM, CB);
        setStreamStatus(ctx, stream, SMP_PLAYING);
        expect(posted()).toEqual([]);
        setStreamStatus(ctx, stream, SMP_DONE);
        setStreamStatus(ctx, stream, SMP_DONE);
        expect(posted()).toEqual([[CB, STREAM]]);
    });

    test("a stream the app stopped does not call back", () => {
        const stream = openStream();
        call("_AIL_register_stream_callback@8", STREAM, CB);
        setStreamStatus(ctx, stream, SMP_PLAYING);
        setStreamStatus(ctx, stream, SMP_STOPPED);
        expect(posted()).toEqual([]);
    });

    test("closing the stream withdraws a callback that has not run", () => {
        const stream = openStream();
        call("_AIL_register_stream_callback@8", STREAM, CB);
        setStreamStatus(ctx, stream, SMP_PLAYING);
        setStreamStatus(ctx, stream, SMP_DONE);
        queue.push({ callbackAddr: CB, args: [STREAM + 4] });
        call("_AIL_close_stream@4", STREAM);
        expect(posted()).toEqual([[CB, STREAM + 4]]);
    });

    test("a data chunk that is not a whole number of blocks still ends", () => {
        const dataStart = 44, blocks = 100, dataEnd = dataStart + blocks * 4 + 3;
        const stream = {
            id: 8, handle: STREAM, filename: "odd.wav", channels: 2, bitsPerSample: 16, sampleRate: 22050, loopCount: 1,
            source: {
                kind: "app", fileHandle: 5, scratch: 0x8000, vfsHandle: null, fileSize: dataEnd, blockBytes: 4, framesPerBlock: 1,
                info: { channels: 2, bitsPerSample: 16, sampleRate: 22050, formatTag: 1, blockAlign: 4 },
                dataStart, dataEnd, totalFrames: blocks, readOffset: dataStart, cursor: dataStart, framesDecoded: 0,
                busy: false, exhausted: false, pending: null,
            },
        } as unknown as MSSStream;
        ctx.streams.set(STREAM, stream);
        ctx.fileCallbacks = { open: 1, close: 2, seek: 3, read: 4 };
        ensureStreamingRing(stream, 0x4000);
        const source = stream.source!;
        let refills = 0;
        for (; refills < 10 && !source.exhausted; refills++) {
            const chain = refillStream(ctx, stream);
            for (let step = chain.next(0); !step.done;) step = chain.next(step.value.label === "read" ? step.value.args[2]! : 0);
        }
        expect(source.exhausted).toBe(true);
        expect(source.framesDecoded).toBe(blocks);
        expect(refills).toBeLessThanOrEqual(3);
    });

    test("a 3D sample keeps user data and an EOS callback of its own", () => {
        const names = new Set(mss32Module.functions.map((fn) => fn.name));
        for (const name of ["_AIL_register_3D_EOS_callback@8", "_AIL_set_3D_user_data@12", "_AIL_3D_user_data@8"]) {
            expect(names.has(name)).toBe(true);
        }
        const sample = call("_AIL_allocate_3D_sample_handle@4", 1);
        expect(sample).toBe(SLOT);
        call("_AIL_set_3D_user_data@12", sample, 2, 0x1234);
        expect(call("_AIL_3D_user_data@8", sample, 2)).toBe(0x1234);
        expect(call("_AIL_register_3D_EOS_callback@8", sample, CB)).toBe(0);
        expect(call("_AIL_register_3D_EOS_callback@8", sample, CB + 16)).toBe(CB);
        invokeEOSCallback(ctx, ctx.samples.get(sample)!);
        expect(posted()).toEqual([[CB + 16, sample]]);
        call("_AIL_release_3D_sample_handle@4", sample);
        expect(posted()).toEqual([]);
    });

    test("without a pump thread the callbacks wait for AIL_serve", () => {
        pump = false;
        const sample = call("_AIL_allocate_3D_sample_handle@4", 1);
        call("_AIL_register_EOS_callback@8", sample, CB);
        invokeEOSCallback(ctx, ctx.samples.get(sample)!);
        expect(ctx.pendingEOSCallbacks).toEqual([{ callback: CB, handle: sample }]);
        call("_AIL_register_EOS_callback@8", sample, 0);
        expect(ctx.pendingEOSCallbacks).toEqual([]);
    });
});

describe("Miles 3D sample distances", () => {
    test.each([[10000, 800], [800, 10000]])("%d and %d: the larger one is the maximum", (first, second) => {
        const sample = call("_AIL_allocate_3D_sample_handle@4", 1);
        call("_AIL_set_3D_sample_distances@12", sample, floatBits(first), floatBits(second));
        call("_AIL_3D_sample_distances@12", sample, 0x100, 0x104);
        const view = new DataView(memory.buffer);
        expect([view.getFloat32(0x100, true), view.getFloat32(0x104, true)]).toEqual([10000, 800]);
    });
});