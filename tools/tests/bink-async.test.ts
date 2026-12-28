import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { videoEngine } from "../../src/video/video-engine";
import { EmulatorConfig } from "../../src/worker/core/emulator-config-manager";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { System } from "../../src/worker/core/system";
import { BOO, BINK_HEADER_BYTES, BINK_OPEN_FILE_OFFSET, readBinkOpenOptions } from "../../src/worker/modules/bink-header";
import { BINK_LAYOUT_V19 } from "../../src/worker/modules/bink-struct";
import { BinkW32 } from "../../src/worker/modules/binkw32";

const NAME = 0x20, OPTIONS = 0x80, BINK = 0x1000, ERROR = 0x3000, FILE_HANDLE = 0x44;
const FRAME_RATE = 0x1000, IO_SIZE = 0x01000000, IO_PROCESSOR = 0x02000000, FROM_HANDLE = 0x00800000;
const undo: (() => void)[] = [];
afterEach(() => { for (const u of undo.splice(0)) u(); });

/** 12 frames of 64x48 at 30 per second, with `body` bytes behind the header. */
function stream(body: number): Uint8Array {
    const bytes = new Uint8Array(BINK_HEADER_BYTES + body).fill(0xee, BINK_HEADER_BYTES), view = new DataView(bytes.buffer);
    bytes.set([0x42, 0x49, 0x4b, 0x69]);
    for (const [at, value] of [[4, bytes.length - 8], [8, 12], [20, 64], [24, 48], [28, 30], [32, 1], [36, 0], [40, 0]] as const) view.setUint32(at, value, true);
    return bytes;
}

function setup(file: Uint8Array) {
    const mem = new Uint8Array(0x4000), view = new DataView(mem.buffer), module = new BinkW32();
    mem.set(new TextEncoder().encode("movies.pak\0"), NAME);
    const allocated = [ERROR, BINK];
    module.initialize({ memory: { alloc: (size: number) => size === 256 ? allocated[0] : allocated[1], free() {} } } as never);
    Object.assign(module, { getMemory: () => mem, ensureLayout: async () => {}, layout: BINK_LAYOUT_V19 });
    const opened: Uint8Array[] = [], guest = { path: "movies.pak", position: 7 };
    let decoded = 0;
    const spies = [
        spyOn(Mem, "readUint32").mockImplementation(at => view.getUint32(at, true)),
        spyOn(Mem, "writeUint32").mockReturnValue(false),
        spyOn(Mem, "writeBytes").mockImplementation((at, bytes) => { mem.set(bytes, at); return bytes.length; }),
        spyOn(System, "getInstance").mockReturnValue({
            fileSystem: {
                getFileSize: () => file.length,
                open: async () => ({ position: 0 }),
                duplicateHandle: (_: unknown, position: number) => ({ position }),
                setPosition: (handle: { position: number }, at: number) => { handle.position = at; },
                read: async (handle: { position: number }, count: number) => file.slice(handle.position, handle.position += count),
            },
            resourceProvider: {
                getFileHandle: (handle: number) => handle === FILE_HANDLE ? { vfsHandle: guest, get position() { return guest.position; }, seek(at: number) { guest.position = at; } } : null,
            },
            videoRouting: { openSession() {}, onFrameDecoded() {} },
        } as never),
        spyOn(videoEngine, "open").mockImplementation(async bytes => { opened.push(bytes); return 1; }),
        spyOn(videoEngine, "getInfo").mockReturnValue({ width: 64, height: 48, frameCount: 12, currentFrame: 1, fps: 30 } as never),
        spyOn(videoEngine, "getAudioSab").mockReturnValue(null as never),
        spyOn(videoEngine, "doFrame").mockImplementation(() => { decoded++; return true; }),
    ];
    undo.push(() => { for (const spy of spies) spy.mockRestore(); });
    const call = (name: string, ...args: number[]): unknown => module.exports[name]!({} as never, mem, args);
    const u32 = (at: number): number => view.getUint32(at, true);
    return {
        module, call, u32, opened, guest,
        decoded: () => decoded,
        options: (values: Partial<Record<keyof typeof BOO, number>>): number => {
            mem.fill(0xff, OPTIONS, OPTIONS + 36);
            for (const [name, value] of Object.entries(values)) view.setUint32(OPTIONS + BOO[name as keyof typeof BOO], value, true);
            if (values.FileOffset !== undefined) view.setUint32(OPTIONS + 4, 0, true);
            return OPTIONS;
        },
        error: (): string => {
            const at = call("_BinkGetError@0") as number;
            return new TextDecoder().decode(mem.subarray(at, mem.indexOf(0, at)));
        },
    };
}

describe("BinkOpenWithOptions", () => {
    test("reads a field of the options only when its flag is set", () => {
        const asked: number[] = [], read = (offset: number): number => { asked.push(offset); return offset + 1; };
        expect(readBinkOpenOptions(0x2000, read)).toEqual({ fileOffset: null, frameRate: null, ioSize: 0, ownIo: false });
        expect(asked).toEqual([]);
        expect(readBinkOpenOptions(BINK_OPEN_FILE_OFFSET | FRAME_RATE | IO_SIZE | IO_PROCESSOR, read))
            .toEqual({ fileOffset: 1 + 5 * 2 ** 32, frameRate: { rate: 9, div: 13 }, ioSize: 17, ownIo: true });
        // -1 is what the library's own defaults say.
        expect(readBinkOpenOptions(FRAME_RATE | IO_SIZE, () => 0xffffffff)).toEqual({ fileOffset: null, frameRate: null, ioSize: 0, ownIo: false });
    });

    test("opens a file as BinkOpen does, and says why it cannot", async () => {
        const { call, u32, opened, options, error } = setup(stream(100));
        expect(await call("_BinkOpenWithOptions@12", NAME, options({ IOBufferSize: 0x40000 }), IO_SIZE)).toBe(BINK);
        expect(opened[0]).toEqual(stream(100));
        const { width, height, frames, frameRate, frameRateDiv, openFlags } = BINK_LAYOUT_V19;
        expect([width, height, frames, frameRate, frameRateDiv, openFlags].map(at => u32(BINK + at))).toEqual([64, 48, 12, 30, 1, IO_SIZE]);
        expect(error()).toBe("");
        expect(await call("_BinkOpenWithOptions@12", 0, 0, 0)).toBe(0);
        expect(error()).toBe("Error opening file.");
    });

    test("finds a stream inside a file, by name and by handle", async () => {
        const file = new Uint8Array(1000).fill(0x11), movie = stream(60);
        file.set(movie, 300);
        const { call, opened, options, guest } = setup(file), at = options({ FileOffset: 300 });
        expect(await call("_BinkOpenWithOptions@12", NAME, at, BINK_OPEN_FILE_OFFSET)).toBe(BINK);
        expect(guest.position).toBe(7);
        expect(await call("_BinkOpenWithOptions@12", FILE_HANDLE, at, BINK_OPEN_FILE_OFFSET | FROM_HANDLE)).toBe(BINK);
        expect(guest.position).toBe(300 + movie.length);
        expect(opened).toEqual([movie, movie]);
        // Without the flag the handle is read from where it stands.
        expect(await call("_BinkOpenWithOptions@12", FILE_HANDLE, at, FROM_HANDLE)).toBe(0);
        guest.position = 300;
        expect(await call("_BinkOpen@8", FILE_HANDLE, FROM_HANDLE)).toBe(BINK);
        expect(opened[2]).toEqual(movie);
    });

    test("finds it for a skipped movie too", async () => {
        const file = new Uint8Array(1000), config = EmulatorConfig.getInstance(), before = config.skipVideo;
        file.set(stream(60), 300);
        const { call, u32, options } = setup(file), at = options({ FileOffset: 300 });
        config.skipVideo = true;
        undo.push(() => { config.skipVideo = before; });
        expect(await call("_BinkOpenWithOptions@12", NAME, at, BINK_OPEN_FILE_OFFSET)).toBe(BINK);
        expect(u32(BINK)).toBe(64);
        expect(await call("_BinkOpenWithOptions@12", FILE_HANDLE, at, BINK_OPEN_FILE_OFFSET | FROM_HANDLE)).toBe(BINK);
        expect(await call("_BinkOpenWithOptions@12", NAME, at, 0)).toBe(0);
    });

    test("plays at the rate that the program asks for", async () => {
        const { module, call, u32, options } = setup(stream(10));
        await call("_BinkOpenWithOptions@12", NAME, options({ FrameRate: 25, FrameRateDiv: 2 }), FRAME_RATE);
        expect([u32(BINK + BINK_LAYOUT_V19.frameRate), u32(BINK + BINK_LAYOUT_V19.frameRateDiv)]).toEqual([25, 2]);
        expect((module as unknown as { sessions: Map<number, { fps: number }> }).sessions.get(BINK)!.fps).toBe(12.5);
    });
});

describe("Bink's decode threads", () => {
    test("are 0 to 7, start once, and stop when they are asked to and waited for", () => {
        const { call } = setup(stream(0));
        for (let thread = 0; thread < 8; thread++) expect(call("_BinkStartAsyncThread@8", thread, 0)).toBe(1);
        expect([0, 7, 8, 32, 0xffffffff].map(thread => call("_BinkStartAsyncThread@8", thread, 0))).toEqual([0, 0, 0, 0, 0]);
        expect(call("_BinkWaitStopAsyncThread@4", 3)).toBe(0);
        expect([call("_BinkRequestStopAsyncThread@4", 3), call("_BinkRequestStopAsyncThread@4", 3)]).toEqual([1, 0]);
        expect([call("_BinkWaitStopAsyncThread@4", 3), call("_BinkWaitStopAsyncThread@4", 3)]).toEqual([1, 0]);
        expect(call("_BinkRequestStopAsyncThread@4", 36)).toBe(0);
        expect(call("_BinkStartAsyncThread@8", 3, 0)).toBe(1);
    });

    test("decode one frame for each call, which is then done", async () => {
        const { call, decoded, error } = setup(stream(10));
        await call("_BinkOpen@8", NAME, 0);
        expect(call("_BinkDoFrameAsync@12", BINK, 0, 1)).toBe(0);
        expect([decoded(), error()]).toEqual([0, "Invalid thread number."]);
        call("_BinkStartAsyncThread@8", 1, 0);
        expect(call("_BinkDoFrameAsync@12", BINK, 0, 1)).toBe(1);
        call("_BinkStartAsyncThread@8", 0, 0);
        expect(call("_BinkDoFrameAsync@12", BINK, 0, 1)).toBe(1);
        expect(decoded()).toBe(2);
        for (const microseconds of [0, 1000, 0xffffffff]) expect(call("_BinkDoFrameAsyncWait@8", BINK, microseconds)).toBe(1);
        expect(call("_BinkDoFrameAsync@12", 0, 0, 1)).toBe(0);
    });
});

test("BinkSetWillLoop changes its open flag and no other", async () => {
    const { call, u32 } = setup(stream(10));
    await call("_BinkOpen@8", NAME, 0x2000);
    call("_BinkSetWillLoop@8", BINK, 1);
    expect(u32(BINK + BINK_LAYOUT_V19.openFlags)).toBe(0x2080);
    call("_BinkSetWillLoop@8", BINK, 0);
    expect(u32(BINK + BINK_LAYOUT_V19.openFlags)).toBe(0x2000);
    expect(call("_BinkSetWillLoop@8", 0, 1)).toBe(0);
});
