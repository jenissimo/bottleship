import { describe, expect, test } from "bun:test";
import { mss32Module } from "../../src/worker/api/mss32.api";
import { createCoreExports } from "../../src/worker/modules/mss32/core";
import { createStreamExports } from "../../src/worker/modules/mss32/stream";
import type { MSSContext } from "../../src/worker/modules/mss32/context";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { System } from "../../src/worker/core/system";

function minimalContext(memory: Uint8Array): MSSContext {
    let nextHandle = 0x700;
    return {
        process: { memory: { alloc: () => nextHandle, free: () => {} } },
        memory,
        streams: new Map(),
        ribProviders: new Map(),
    } as unknown as MSSContext;
}

describe("MSS32 Miles ABI fixes", () => {
    test("advertises the five-argument stream-info and one-argument RIB allocator ABIs", () => {
        const arity = (name: string) => mss32Module.functions.find((fn) => fn.name === name)?.params.length;
        expect(arity("_AIL_stream_info@20")).toBe(5);
        // The undecorated import must not resolve to the 2-arg legacy entry point: the
        // stub lookup falls back to a key with `_` and `@N` stripped, so all three share it.
        expect(arity("AIL_stream_info")).toBe(5);
        expect(arity("RIB_alloc_provider_handle")).toBe(1);
        expect(arity("_RIB_alloc_provider_handle@4")).toBe(1);
    });

    test("_AIL_stream_info@20 writes all optional MSS out-parameters", () => {
        const memory = new Uint8Array(0x1000);
        Mem.bind(() => memory);
        const ctx = minimalContext(memory);
        ctx.streams.set(0x400, {
            id: 1, handle: 0x400, fileData: new Uint8Array(999), decodedData: null,
            filename: null, sampleRate: 22050, channels: 2, bitsPerSample: 16,
            formatTag: 1, blockAlign: 4, streamMemory: 8192, volume: 127, pan: 64,
            playbackRate: 1, loopCount: 1, isPlaying: false, isPaused: false,
            position: 0, pendingStart: false, pcmBytes: 88200,
        });
        const exports = createStreamExports(ctx);
        const streamInfo = exports["_AIL_stream_info@20"]!;
        expect(exports["AIL_stream_info"]).toBe(streamInfo);

        expect(streamInfo({} as never, memory, [0x400, 0x100, 0x104, 0x108, 0x10c])).toBe(0);
        const view = new DataView(memory.buffer);
        expect(view.getInt32(0x100, true)).toBe(88200);
        expect(view.getInt32(0x104, true)).toBe(3); // DIG_F_STEREO_16
        expect(view.getInt32(0x108, true)).toBe(88200);
        expect(view.getInt32(0x10c, true)).toBe(8192);
    });

    test("_AIL_stream_ms_position@12 writes total and current milliseconds", () => {
        const memory = new Uint8Array(0x1000);
        Mem.bind(() => memory);
        const ctx = minimalContext(memory);
        ctx.streams.set(0x400, {
            id: 1, handle: 0x400, fileData: new Uint8Array(176400), decodedData: null,
            filename: null, sampleRate: 22050, channels: 2, bitsPerSample: 16,
            formatTag: 1, blockAlign: 4, streamMemory: 8192, volume: 127, pan: 64,
            playbackRate: 1, loopCount: 1, isPlaying: false, isPaused: false,
            position: 44100, pendingStart: false, pcmBytes: 176400,
        });
        const exports = createStreamExports(ctx);
        const fn = exports["_AIL_stream_ms_position@12"]!;
        expect(mss32Module.functions.find((entry) => entry.name === "_AIL_stream_ms_position@12")?.params.length).toBe(3);

        expect(fn({} as never, memory, [0x400, 0x100, 0x104])).toBe(0);
        const view = new DataView(memory.buffer);
        expect(view.getUint32(0x100, true)).toBe(2000);
        expect(view.getUint32(0x104, true)).toBe(500);
    });

    test("_AIL_open_stream@12 fails for a directory or a missing file, as Miles's own open does", () => {
        // GTA III scans its mp3 folder and opens every entry, "." and ".." included; a handle
        // with no length there becomes a zero divisor in its radio code.
        const memory = new Uint8Array(0x10000);
        Mem.bind(() => memory);
        let next = 0x400;
        const ctx = {
            process: { memory: { alloc: () => (next += 0x200), free: () => {} } },
            memory, streams: new Map(), streamsById: new Map(), streamCallbacks: new Map(),
            streamUserData: new Map(), nextStreamId: 1,
        } as unknown as MSSContext;
        const system = System.getInstance() as unknown as { fileSystem: unknown };
        const saved = system.fileSystem;
        system.fileSystem = {
            openSync: () => null,
            fileExists: (path: string) => path.toLowerCase().endsWith("track.mp3"),
        };
        try {
            const open = createStreamExports(ctx)["_AIL_open_stream@12"]!;
            const name = (text: string) => { memory.set(new TextEncoder().encode(text + "\0"), 0x100); return 0x100; };
            expect(open({} as never, memory, [0x10, name("C:\\mp3\\."), 0])).toBe(0);
            expect(open({} as never, memory, [0x10, name("C:\\mp3\\.."), 0])).toBe(0);
            expect(open({} as never, memory, [0x10, name("C:\\mp3\\gone.mp3"), 0])).toBe(0);
            expect(ctx.streams.size).toBe(0);
            // A file that exists but is not resident yet still opens; its data arrives later.
            expect(open({} as never, memory, [0x10, name("C:\\mp3\\track.mp3"), 0])).not.toBe(0);
        } finally {
            system.fileSystem = saved;
        }
    });

    test("Miles WAV handle names stream from the current offset and stop at the embedded RIFF bound", async () => {
        const memory = new Uint8Array(0x10000);
        Mem.bind(() => memory);
        const pcmOffset = 168;
        const handle = { kind: "file", path: "C:\\samples.rez", position: 124 };
        const archive = new Uint8Array(320);
        const wav = new DataView(archive.buffer, handle.position);
        wav.setUint32(0, 0x46464952, true); // RIFF
        wav.setUint32(4, 44, true);
        wav.setUint32(8, 0x45564157, true); // WAVE
        wav.setUint32(12, 0x20746d66, true); // fmt
        wav.setUint32(16, 16, true);
        wav.setUint16(20, 1, true);
        wav.setUint16(22, 1, true);
        wav.setUint32(24, 22050, true);
        wav.setUint32(28, 44100, true);
        wav.setUint16(32, 2, true);
        wav.setUint16(34, 16, true);
        wav.setUint32(36, 0x61746164, true); // data
        wav.setUint32(40, 100, true); // intentionally beyond the embedded RIFF
        wav.setInt16(44, 12000, true);

        let next = 0x400;
        const ctx = {
            process: { getCurrentMemory: () => memory, memory: { alloc: () => (next += 0x200), free: () => {} } },
            memory, streams: new Map(), streamsById: new Map(), streamCallbacks: new Map(),
            streamUserData: new Map(), nextStreamId: 1,
        } as unknown as MSSContext;
        const system = System.getInstance() as unknown as { fileSystem: unknown; resourceProvider: unknown };
        const saved = { fileSystem: system.fileSystem, resourceProvider: system.resourceProvider };
        const selfBefore = globalThis.self;
        const postBefore = globalThis.postMessage;
        Object.assign(globalThis, { self: globalThis, postMessage: () => {} });
        const read = (file: typeof handle, len: number) => {
            const start = file.position;
            file.position = Math.min(archive.length, start + len);
            return archive.subarray(start, file.position);
        };
        system.fileSystem = {
            tell: (file: typeof handle) => file.position,
            getFileSize: () => archive.length,
            duplicateHandle: (file: typeof handle, position: number) => ({ ...file, position }),
            readSync: () => null,
            read: async (file: typeof handle, len: number) => read(file, len),
        };
        system.resourceProvider = { getFileHandle: (id: number) => id === 327764 ? { vfsHandle: handle } : null };
        try {
            const exports = createStreamExports(ctx);
            const open = exports["_AIL_open_stream@12"]!;
            const name = (id: number) => {
                memory.set(new TextEncoder().encode("\\".repeat(4) + id + "\0"), 0x100);
                return 0x100;
            };
            expect(await open({} as never, memory, [0x10, name(1), 0])).toBe(0);
            const id = await open({} as never, memory, [0x10, name(327764), 0]) as number;
            const stream = ctx.streams.get(id);
            expect(stream?.source?.dataStart).toBe(pcmOffset);
            expect(stream?.source?.dataEnd).toBe(176);
            expect(stream?.source?.readOffset).toBe(176);
            expect(stream?.filename).toBe(handle.path);
            expect(handle.position).toBe(124);
            exports["_AIL_close_stream@4"]!({} as never, memory, [id]);
            expect(ctx.streams.size).toBe(0);
        } finally {
            Object.assign(system, saved);
            Object.assign(globalThis, { self: selfBefore, postMessage: postBefore });
        }
    });

    test("RIB provider handles retain registered interface tokens", () => {
        const memory = new Uint8Array(0x1000);
        Mem.bind(() => memory);
        const ctx = minimalContext(memory);
        const exports = createCoreExports(ctx);
        const view = new DataView(memory.buffer);
        memory.set(new TextEncoder().encode("ASI codec\0"), 0x100);
        // One RIB_INTERFACE_ENTRY: type, name, token, subtype.
        view.setUint32(0x200, 0, true);
        view.setUint32(0x204, 0, true);
        view.setUint32(0x208, 0x12345678, true);
        view.setUint32(0x20c, 0, true);

        const provider = exports["RIB_alloc_provider_handle"]!({} as never, memory, [0xdeadbeef]) as number;
        expect(provider).toBe(0x700);
        expect(exports["RIB_register_interface"]!({} as never, memory, [provider, 0x100, 1, 0x200])).toBe(0);
        expect(ctx.ribProviders.get(provider)?.module).toBe(0xdeadbeef);
        expect(ctx.ribProviders.get(provider)?.interfaces.get("ASI codec")?.entries).toEqual([0x12345678]);
    });
});
