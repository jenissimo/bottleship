/** XAudio2 2.7: the calls of a program on one side, what the real ring mixer puts out on the other. */

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { XAudio2_7, isEmptyFunction, XAUDIO2_BUFFER_OFFSETS as B, XAUDIO2_DEVICE_DETAILS_OFFSETS as D, XAUDIO2_PERFORMANCE_DATA_OFFSETS as P } from "../../src/worker/modules/xaudio2_7";
import { IXAudio2, IXAudio2SourceVoice, xaudio2_7Module } from "../../src/worker/api/xaudio2_7.api";
import { guidBytes } from "../../src/worker/modules/dpnet/constants";
import { SourceBuffer, framesIn, readSourceFormat } from "../../src/worker/core/audio/xaudio2/source-data";
import { defaultMatrix } from "../../src/worker/core/audio/xaudio2/default-matrices";
import { LEAD_SECONDS } from "../../src/worker/core/audio/sound-queue";
import { savestateParticipants } from "../../src/worker/savestate/participant";
import { MS_ADPCM_COEFFICIENTS, WAVE_FORMAT_MS_ADPCM, decodeAdpcm } from "@bottleship/formats/audio/adpcm";
import type { Process } from "../../src/worker/core/process";
import type { X86Context } from "../../src/worker/core/thunking/thunk-dispatcher";

const system = System.getInstance(), resources = system.resourceProvider, savedProcess = system.process, savedScheduler = system.scheduler;
const present = new Set(resources.getAllComObjects().map(o => o.handle));
const CLSID = 0x1000, IID_FACTORY = 0x1020, IID_XAUDIO2 = 0x1040, IID_UNKNOWN = 0x1060, IID_OTHER = 0x1080, OUT = 0x1100, STATE = 0x1800;
const INVALID_CALL = 0x88960001, RATE = 48000, BLOCK = 128, PASS = 480, LEAD = RATE * LEAD_SECONDS;
const USEFILTER = 8, END_OF_STREAM = 0x40;

let Processor: any;
let postMessage: (message: any) => void = () => {};
const saved = new Map<string, PropertyDescriptor | undefined>();
function installGlobal(key: string, value: unknown): void {
    if (!saved.has(key)) saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}

beforeAll(async () => {
    installGlobal("self", { postMessage: (message: unknown) => postMessage(message) });
    installGlobal("AudioWorkletProcessor", class { port = { postMessage(_m: unknown) {}, onmessage: null as any }; });
    installGlobal("registerProcessor", (name: string, ctor: unknown) => { if (name === "bottleship-audio") Processor = ctor; });
    installGlobal("sampleRate", RATE);
    installGlobal("currentTime", 0);
    await import("../../src/audio/bottleship-audio-worklet.ts?xaudio2");
});

afterEach(() => {
    for (const object of resources.getAllComObjects()) if (!present.has(object.handle)) object.forceRelease();
    system.process = savedProcess;
    system.scheduler = savedScheduler;
});

afterAll(() => {
    for (const [key, d] of saved) {
        if (d) Object.defineProperty(globalThis, key, d);
        else Reflect.deleteProperty(globalThis, key);
    }
});

const word = (value: number): number => new Uint32Array(Float32Array.of(value).buffer)[0]!;
const CALLBACKS = ["PassStart", "PassEnd", "StreamEnd", "BufferStart", "BufferEnd", "LoopEnd", "VoiceError"];

function setup() {
    const ram = new Uint8Array(4 * 1024 * 1024);
    Mem.bind(() => ram);
    let next = 0x100000;
    const alloc = (size: number) => { const at = next; next += (size + 15) & ~15; return at; };
    const process = {
        memory: { alloc, allocAt() {}, allocSystemBlock: alloc, freeSystemBlock() {} }, getCurrentMemory: () => ram,
        addressSpace: { validateRange: (p: number, n: number) => p >= 0x1000 && p + n <= ram.length },
        dispatcher: { registerModule() {}, applyPendingRegistrations() {} }, getModule: () => ({ timerThreadId: 9 }),
        thunkGenerator: {
            allocateVTableMemory: alloc,
            generateStubDll(_module: string, methods: { name: string }[]) {
                const baseAddress = alloc(methods.length);
                return { baseAddress, stubCode: new Uint8Array(methods.length), exportTable: new Map(methods.map((m, i) => [m.name.toLowerCase(), baseAddress + i])) };
            },
        },
    } as unknown as Process;
    system.process = process;

    const mixer = new Processor(), rings = new Set<number>(), timers = new Set<number>();
    postMessage = ({ type, payload }) => {
        if (type === "audio_register") { rings.add(payload.id); mixer.port.onmessage({ data: { type: "register", id: payload.id, sab: payload.sab } }); }
        if (type === "audio_unregister") { rings.delete(payload.id); mixer.port.onmessage({ data: { type: "unregister", id: payload.id } }); }
    };
    type Posted = { callbackAddr: number; args: number[]; onReturn(): void };
    let posted: Posted[] = [], running: Posted | null = null, thread = 1, pass = () => {}, untilPass = PASS;
    system.scheduler = {
        ensureTimerPumpThread: () => 1,
        postTimerCallback(callbackAddr: number, args: number[], onReturn: () => void) { posted.push({ callbackAddr, args, onReturn }); return true; },
        cancelTimerCallbacks(match: (call: Posted) => boolean) { posted = posted.filter(call => !match(call)); return 0; },
        isTimerCallbackPending: (match: (call: Posted) => boolean) => posted.some(match) || running !== null && match(running),
        getCurrentThreadId: () => thread,
        timerWheel: { bind: (_kind: number, handler: () => void) => { pass = handler; }, add: (ms: number) => { timers.add(ms); return 5; }, cancel: () => timers.clear() },
    } as never;

    const module = new XAudio2_7();
    module.initialize(process);
    ram.set(guidBytes("5a508685-a254-4fba-9b82-9a24b00306af"), CLSID);
    ram.set(guidBytes("00000001-0000-0000-c000-000000000046"), IID_FACTORY);
    ram.set(guidBytes("8bcf1f58-9fe7-4583-8ac6-e2adc465c8bb"), IID_XAUDIO2);
    ram.set(guidBytes("00000000-0000-0000-c000-000000000046"), IID_UNKNOWN);
    ram.set(guidBytes("8bce1f58-9fe7-4583-8ac6-e2adc465c8bb"), IID_OTHER);
    // One array for all calls, as the dispatcher has it.
    const args = new Array<number>(32).fill(0);
    const call = (name: string, ...given: number[]) => {
        given.forEach((value, i) => { args[i] = value; });
        return (module.exports[name]!({} as X86Context, ram, args) as number) >>> 0;
    };
    const voice = (name: string, ...args: number[]) => call("IXAudio2SourceVoice_" + name, ...args);
    expect(call("DllGetClassObject", CLSID, IID_FACTORY, OUT)).toBe(0);
    const factory = Mem.readUint32(OUT)!;
    const create = (iid: number): number => {
        expect(call("IClassFactory_CreateInstance", factory, 0, iid, OUT)).toBe(0);
        return Mem.readUint32(OUT)!;
    };
    const engine = create(IID_XAUDIO2);
    expect(call("IClassFactory_Release", factory)).toBe(0);

    const words = (...values: number[]): number => {
        const at = alloc(values.length * 4);
        values.forEach((value, i) => Mem.writeUint32(at + i * 4, value >>> 0));
        return at;
    };
    const floats = (...values: number[]): number => words(...values.map(word));
    const bytes = (data: ArrayBufferView): number => {
        const at = alloc(data.byteLength);
        ram.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), at);
        return at;
    };
    const waveFormat = (tag: number, channels: number, rate: number, bits: number, align = channels * bits >> 3): number =>
        words(tag | channels << 16, rate, rate * align, align | bits << 16, 0);
    const made = (hr: number): number => {
        expect(hr).toBe(0);
        return Mem.readUint32(OUT)!;
    };
    const events: string[] = [];
    let delivering = true;
    const callbackCode = alloc(CALLBACKS.length * 16);
    ram.fill(0x90, callbackCode, callbackCode + CALLBACKS.length * 16);
    const deliver = (): void => {
        if (delivering) for (const call of posted.splice(0)) {
            events.push([CALLBACKS[(call.callbackAddr - callbackCode) / 16], ...call.args.slice(1)].join(" "));
            call.onReturn();
        }
    };
    return {
        module, call, voice, engine, ram, alloc, words, floats, bytes, waveFormat, rings, timers, events, deliver, callbackCode,
        posted: () => posted.length,
        /** Passes of XAudio2 while the mixer stands still. */
        passes: (count: number) => { for (let i = 0; i < count; i++) { pass(); deliver(); } },
        /** Whether the thread of the callbacks gets to run. */
        setDelivering: (on: boolean) => { delivering = on; },
        /** The first callback runs while `during` happens on another thread, or on its own. */
        runOne(during: () => void, own = false): void {
            running = posted.shift()!;
            thread = own ? 9 : 1;
            during();
            thread = 1;
            const { onReturn } = running;
            running = null;
            onReturn();
        },
        master: (channels = 0, rate = 0) => made(call("IXAudio2_CreateMasteringVoice", engine, OUT, channels, rate, 0, 0, 0)),
        submix: (channels: number, rate = RATE, flags = 0, sends = 0, effects = 0) => made(call("IXAudio2_CreateSubmixVoice", engine, OUT, channels, rate, flags, 0, sends, effects)),
        source: (format: number, { flags = 0, maxRatio = 2, callback = 0, sends = 0, effects = 0 } = {}) =>
            made(call("IXAudio2_CreateSourceVoice", engine, OUT, format, flags, word(maxRatio), callback, sends, effects)),
        sends: (...to: number[]) => words(to.length, words(...to.flatMap(t => [0, t]))),
        /** An object of the program whose methods from PassStart on are named in `methods`; the others are empty. */
        callback: (...methods: string[]) => {
            const empty = bytes(Uint8Array.of(0xc2, 8, 0));
            return words(words(...CALLBACKS.map((name, i) => methods.includes(name) ? callbackCode + i * 16 : empty)));
        },
        submit(to: number, data: number, size: number, fields: Partial<Record<keyof typeof B, number>> = {}): number {
            const at = alloc(36);
            for (const [name, value] of Object.entries({ AudioBytes: size, pAudioData: data, ...fields })) Mem.writeUint32(at + B[name as keyof typeof B], value);
            return voice("SubmitSourceBuffer", to, at);
        },
        state(of: number): { context: number; queued: number; played: number } {
            voice("GetState", of, STATE);
            return { context: Mem.readUint32(STATE)!, queued: Mem.readUint32(STATE + 4)!, played: Mem.readUint32(STATE + 8)! };
        },
        float: (at = OUT) => Mem.readFloat32(at)!,
        /** Lets time go on and gives what is heard, left and right. */
        play(blocks: number): [number[], number[]] {
            const heard: [number[], number[]] = [[], []];
            for (let i = 0; i < blocks; i++) {
                const out = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
                mixer.process([], [out], {});
                out.forEach((samples, c) => heard[c]!.push(...samples));
                if ((untilPass -= BLOCK) > 0) continue;
                untilPass += PASS;
                pass();
                deliver();
            }
            return heard;
        },
    };
}

describe("the engine", () => {
    test("comes from the class with one reference, which keeps the DLL loaded", () => {
        const { module, call, engine } = setup();
        expect(Mem.readUint32(engine)).toBe(module.vtables.IXAudio2!.address);
        expect(call("IXAudio2_QueryInterface", engine, IID_UNKNOWN, OUT)).toBe(0);
        expect(Mem.readUint32(OUT)).toBe(engine);
        expect(call("IXAudio2_Release", engine)).toBe(1);
        Mem.writeUint32(OUT, 7);
        expect(call("IXAudio2_QueryInterface", engine, IID_OTHER, OUT)).toBe(0x80004002);
        expect(Mem.readUint32(OUT)).toBe(0);
        expect(call("DllCanUnloadNow")).toBe(1);
        expect(call("IXAudio2_Release", engine)).toBe(0);
        expect(call("DllCanUnloadNow")).toBe(0);
    });

    test("has one device: two speakers at 48000 Hz", () => {
        const { call, engine, ram } = setup();
        expect(call("IXAudio2_GetDeviceCount", engine, OUT)).toBe(0);
        expect(Mem.readUint32(OUT)).toBe(1);
        expect(call("IXAudio2_GetDeviceCount", engine, 0)).toBe(0x80004003);
        ram.fill(0xcc, 0x2000, 0x2000 + 1072);
        expect(call("IXAudio2_GetDeviceDetails", engine, 1, 0x2000)).toBe(INVALID_CALL);
        expect(ram[0x2000]).toBe(0xcc);
        expect(call("IXAudio2_GetDeviceDetails", engine, 0, 0x2000)).toBe(0);
        const name = new TextDecoder("utf-16le").decode(ram.slice(0x2000 + D.DisplayName, 0x2000 + D.Role));
        expect(name.slice(0, name.indexOf("\0"))).toBe("BottleShip Audio Out");
        const format = 0x2000 + D.OutputFormat;
        expect([Mem.readUint32(0x2000 + D.Role), Mem.readUint16(format), Mem.readUint16(format + 2), Mem.readUint32(format + 4), Mem.readUint32(format + 8), Mem.readUint16(format + 12),
            Mem.readUint16(format + 14), Mem.readUint16(format + 16), Mem.readUint16(format + 18), Mem.readUint32(format + 20)]).toEqual([0xf, 0xfffe, 2, RATE, RATE * 8, 8, 32, 22, 32, 3]);
        expect(ram.slice(format + 24, format + 40)).toEqual(guidBytes("00000003-0000-0010-8000-00aa00389b71"));
        expect(Mem.readUint32(0x2000 + 1068)).toBe(0xcccccccc);
    });

    test("makes no voice that has nowhere to go or that it cannot play", () => {
        const { call, engine, master, waveFormat } = setup();
        const source = (format: number) => call("IXAudio2_CreateSourceVoice", engine, OUT, format, 0, word(2), 0, 0, 0), pcm = waveFormat(1, 1, 44100, 16);
        Mem.writeUint32(OUT, 7);
        expect(source(pcm)).toBe(INVALID_CALL);
        expect(call("IXAudio2_CreateSubmixVoice", engine, OUT, 1, 44100, 0, 0, 0, 0)).toBe(INVALID_CALL);
        expect(call("IXAudio2_CreateMasteringVoice", engine, OUT, 65, 0, 0, 0, 0)).toBe(INVALID_CALL);
        expect(call("IXAudio2_CreateMasteringVoice", engine, OUT, 0, 0, 0, 1, 0)).toBe(INVALID_CALL);
        expect(Mem.readUint32(OUT)).toBe(7);
        master();
        for (const xwmaOrXma of [0x161, 0x162, 0x165, 0x166]) expect(source(waveFormat(xwmaOrXma, 2, 44100, 16))).toBe(INVALID_CALL);
        expect(source(waveFormat(1, 2, 44100, 16, 3))).toBe(INVALID_CALL);
        expect(source(pcm)).toBe(0);
    });

    test("GetPerformanceData fills its 64 bytes and no more", () => {
        const { call, voice, engine, master, submix, source, waveFormat } = setup();
        master();
        submix(1);
        source(waveFormat(1, 1, 44100, 16));
        voice("Start", source(waveFormat(1, 1, 44100, 16)), 0, 0);
        for (let at = 0; at < 72; at += 4) Mem.writeUint32(OUT + at, 0xcccccccc);
        call("IXAudio2_GetPerformanceData", engine, OUT);
        expect([Mem.readUint32(OUT + P.TotalSourceVoiceCount), Mem.readUint32(OUT + P.ActiveSourceVoiceCount), Mem.readUint32(OUT + P.ActiveSubmixVoiceCount)]).toEqual([2, 1, 1]);
        expect(Array.from({ length: 18 }, (_, i) => Mem.readUint32(OUT + i * 4)).lastIndexOf(0)).toBe(15);
        expect(Mem.readUint32(OUT + 64)).toBe(0xcccccccc);
    });

    test("and its voices have the vtables of XAudio2.h, with an answer for every method", () => {
        expect(IXAudio2.methods.map(m => `${m.name} ${m.params.length}`)).toEqual([
            "QueryInterface 3", "AddRef 1", "Release 1", "GetDeviceCount 2", "GetDeviceDetails 3", "Initialize 3", "RegisterForCallbacks 2",
            "UnregisterForCallbacks 2", "CreateSourceVoice 8", "CreateSubmixVoice 8", "CreateMasteringVoice 7", "StartEngine 1", "StopEngine 1",
            "CommitChanges 2", "GetPerformanceData 2", "SetDebugConfiguration 3",
        ]);
        expect(IXAudio2SourceVoice.methods.map(m => `${m.name} ${m.params.length}`)).toEqual([
            "GetVoiceDetails 2", "SetOutputVoices 2", "SetEffectChain 2", "EnableEffect 3", "DisableEffect 3", "GetEffectState 3", "SetEffectParameters 5",
            "GetEffectParameters 4", "SetFilterParameters 3", "GetFilterParameters 2", "SetOutputFilterParameters 4", "GetOutputFilterParameters 3", "SetVolume 3",
            "GetVolume 2", "SetChannelVolumes 4", "GetChannelVolumes 3", "SetOutputMatrix 6", "GetOutputMatrix 5", "DestroyVoice 1", "Start 3", "Stop 3",
            "SubmitSourceBuffer 3", "FlushSourceBuffers 1", "Discontinuity 1", "ExitLoop 2", "GetState 2", "SetFrequencyRatio 3", "GetFrequencyRatio 2",
            "SetSourceSampleRate 2",
        ]);
        const { module } = setup();
        for (const { name, methods } of [IXAudio2, IXAudio2SourceVoice]) expect(methods.filter(m => !module.exports[`${name}_${m.name}`]).map(m => m.name)).toEqual([]);
        expect(xaudio2_7Module.functions.map(f => `${f.ordinal} ${f.name}`)).toEqual(["1 DllCanUnloadNow", "2 DllGetClassObject", "3 DllRegisterServer", "4 DllUnregisterServer"]);
    });

    test("takes its voices, their rings and its timer with it", () => {
        const { call, voice, engine, master, source, waveFormat, rings, timers } = setup();
        master();
        const first = source(waveFormat(1, 1, 44100, 16));
        source(waveFormat(1, 1, 44100, 16));
        expect([rings.size, timers.size]).toEqual([2, 1]);
        voice("DestroyVoice", first);
        expect(rings.size).toBe(1);
        expect(voice("Start", first, 0, 0)).toBe(INVALID_CALL);
        expect(call("IXAudio2_Release", engine)).toBe(0);
        expect([rings.size, timers.size]).toEqual([0, 0]);
    });

    test("a savestate is refused by name while it is alive", () => {
        const flag = globalThis as { __savestates?: boolean };
        flag.__savestates = true;
        try {
            const { call, engine, master } = setup(), participant = savestateParticipants.all().find(p => p.id === "xaudio2_7")!;
            master();
            expect(() => participant.capture({} as never)).toThrow(/xaudio2_7: an XAudio2 engine with 1 voices is alive/);
            call("IXAudio2_Release", engine);
            expect(participant.capture({} as never)).toEqual({});
        } finally {
            delete flag.__savestates;
        }
    });
});

describe("a known buffer", () => {
    const samples = Float32Array.from({ length: 3000 }, (_, i) => ((i * 37) % 1000 - 500) / 1024);

    test("comes out of the mixer sample for sample, times the volumes and matrices on its way", () => {
        const { voice, master, submix, source, sends, waveFormat, floats, bytes, submit, play } = setup();
        const out = master(), room = submix(2), from = source(waveFormat(3, 1, RATE, 32), { sends: sends(room, out) });
        voice("SetVolume", out, word(0.5), 0);
        voice("SetVolume", room, word(0.5), 0);
        voice("SetChannelVolumes", room, 2, floats(1, 0.5), 0);
        voice("SetVolume", from, word(0.75), 0);
        voice("SetOutputMatrix", from, room, 1, 2, floats(0.5, 1), 0);
        voice("SetOutputMatrix", from, out, 1, 2, floats(0, 0.25), 0);
        submit(from, bytes(samples), samples.byteLength);
        voice("Start", from, 0, 0);
        const [left, right] = play(30);
        // left: source, matrix, submix, master. right: the same through the submix's second channel, and the direct way.
        expect(left.slice(0, 3000)).toEqual(Array.from(samples, s => s * 0.75 * 0.5 * 0.5 * 0.5));
        expect(right.slice(0, 3000)).toEqual(Array.from(samples, s => s * 0.75 * (1 * 0.5 * 0.5 + 0.25) * 0.5));
        expect(left.slice(3100).every(s => s === 0)).toBe(true);
    });

    test("is the same in every PCM format", () => {
        const int = (bits: number): Uint8Array => {
            const size = bits >> 3, data = new Uint8Array(samples.length * size);
            samples.forEach((s, i) => { for (let b = 0, v = Math.round(s * 2 ** (bits - 1)); b < size; b++) data[i * size + b] = v >> b * 8; });
            return data;
        };
        for (const [bits, tag, data, digits] of [[8, 1, int(8).map(v => v ^ 0x80), 2], [16, 1, int(16), 5], [24, 1, int(24), 6], [32, 1, int(32), 6], [32, 3, samples, 6]] as const) {
            for (const extensible of [false, true]) {
                const { voice, master, source, waveFormat, words, bytes, submit, play } = setup();
                master();
                const plain = waveFormat(tag, 1, RATE, bits);
                const format = extensible ? words(0xfffe | 1 << 16, RATE, RATE * bits / 8, bits / 8 | bits << 16, 22 | bits << 16, 4, tag, 0x00100000, 0xaa000080, 0x719b3800) : plain;
                const from = source(format);
                submit(from, bytes(data), data.byteLength);
                voice("Start", from, 0, 0);
                const [left] = play(24);
                for (let i = 0; i < 3000; i++) expect(left[i]!).toBeCloseTo(samples[i]!, digits);
            }
        }
    });

    test("in MS ADPCM is what the codec makes of it, in whatever pieces it is read", () => {
        const { bytes } = setup();
        const channels = 2, align = 256, frames = (align - 7 * channels) * 2 / channels + 2, data = Uint8Array.from({ length: align * 5 + 100 }, (_, i) => (i * 73 + (i >> 3)) & 0xff);
        for (let block = 0; block * align < data.length; block++) data.set([block % 7, (block + 3) % 7, 16, 0, 16, 0, 1, 2, 3, 4, 5, 6, 7, 8], block * align);
        const format = readSourceFormat(bytes(Int16Array.of(WAVE_FORMAT_MS_ADPCM, channels, 44100, 0, 0, 0, align, 4, 32, frames, 7, ...MS_ADPCM_COEFFICIENTS)))!;
        expect([format.framesPerBlock, format.channels, format.ring.bitsPerSample]).toEqual([frames, 2, 16]);
        const expected = decodeAdpcm(WAVE_FORMAT_MS_ADPCM, data, channels, align), buffer = new SourceBuffer(format, bytes(data), data.length, 0);
        expect(framesIn(format, data.length)).toBe(expected.length / channels);
        const heard: number[] = [];
        for (let at = 0, n = 1; at < buffer.end; at += n, n = n * 5 % 301 + 1) {
            const out = new Int16Array(Math.min(n, buffer.end - at) * channels);
            buffer.read(at, out.length / channels, new Uint8Array(out.buffer));
            heard.push(...out);
        }
        expect(heard).toEqual(Array.from(expected));
    });

    test("behind the end of its data is silence", () => {
        const { waveFormat, bytes } = setup();
        const format = readSourceFormat(waveFormat(1, 1, RATE, 8))!, buffer = new SourceBuffer(format, bytes(Uint8Array.of(1, 2, 3, 4)), 3, 0), out = new Uint8Array(5);
        buffer.read(1, 5, out);
        expect([...out]).toEqual([2, 3, 0x80, 0x80, 0x80]);
    });

    test("plays its part and repeats its loop", () => {
        const { voice, master, source, waveFormat, bytes, submit, play, state } = setup();
        master();
        const from = source(waveFormat(3, 1, RATE, 32)), part = (a: number, b: number) => Array.from(samples.subarray(a, b));
        submit(from, bytes(samples), samples.byteLength, { PlayBegin: 100, PlayLength: 1000, LoopBegin: 300, LoopLength: 400, LoopCount: 2 });
        // A loop that ends before the part that plays is none.
        submit(from, bytes(samples), samples.byteLength, { PlayBegin: 1000, PlayLength: 500, LoopBegin: 0, LoopLength: 400, LoopCount: 255 });
        voice("Start", from, 0, 0);
        const expected = [...part(100, 700), ...part(300, 700), ...part(300, 1100), ...part(1000, 1500)];
        expect(play(30)[0].slice(0, expected.length)).toEqual(expected);
        expect(state(from)).toEqual({ context: 0, queued: 0, played: expected.length });
    });
});

describe("the state of a source voice", () => {
    test("names the first buffer, counts it as queued, and starts the count of samples again after a stream", () => {
        const { voice, master, source, waveFormat, alloc, submit, play, state } = setup();
        master();
        const from = source(waveFormat(1, 1, RATE, 16)), data = alloc(20000);
        submit(from, data, 19200, { pContext: 11 });
        submit(from, data, 19200, { pContext: 12, Flags: END_OF_STREAM });
        submit(from, data, 9600, { pContext: 13 });
        expect(state(from)).toEqual({ context: 11, queued: 3, played: 0 });
        voice("Start", from, 0, 0);
        play(30);
        expect(state(from)).toEqual({ context: 11, queued: 3, played: 30 * BLOCK + LEAD });
        play(45);
        expect(state(from)).toEqual({ context: 12, queued: 2, played: 75 * BLOCK + LEAD });
        play(75);
        expect(state(from)).toEqual({ context: 13, queued: 1, played: 150 * BLOCK + LEAD - 19200 });
        play(60);
        expect(state(from)).toEqual({ context: 0, queued: 0, played: 4800 });
    });

    test("a flush keeps the buffer that plays, and all go from a stopped voice", () => {
        const { voice, master, source, waveFormat, alloc, submit, state, play } = setup();
        master();
        const from = source(waveFormat(1, 1, RATE, 16)), data = alloc(20000);
        for (const pContext of [1, 2, 3]) submit(from, data, 19200, { pContext });
        voice("Start", from, 0, 0);
        play(4);
        voice("FlushSourceBuffers", from);
        expect(state(from)).toMatchObject({ context: 1, queued: 1 });
        voice("Stop", from, 0, 0);
        voice("FlushSourceBuffers", from);
        expect(state(from)).toMatchObject({ context: 0, queued: 0 });
        play(20);
        for (let i = 0; i < 64; i++) expect(submit(from, data, 100)).toBe(0);
        expect(submit(from, data, 100)).toBe(INVALID_CALL);
    });

    test("goes on twice as fast with a ratio of 2, and no faster than it was made for", () => {
        const { voice, master, source, waveFormat, alloc, submit, state, play, float } = setup();
        master();
        const data = alloc(96000), format = waveFormat(1, 1, RATE, 16), fast = source(format), fixed = source(format, { flags: 2 });
        for (const from of [fast, fixed]) {
            submit(from, data, 96000);
            voice("SetFrequencyRatio", from, word(8), 0);
            voice("Start", from, 0, 0);
        }
        voice("GetFrequencyRatio", fast, OUT);
        expect(float()).toBe(2);
        voice("GetFrequencyRatio", fixed, OUT);
        expect(float()).toBe(1);
        play(20);
        expect(state(fast).played).toBe((20 * BLOCK + LEAD) * 2);
        expect(state(fixed).played).toBe(20 * BLOCK + LEAD);
    });

    test("stands still while the engine is stopped", () => {
        const { call, voice, engine, master, source, waveFormat, bytes, submit, state, play } = setup();
        master();
        const from = source(waveFormat(3, 1, RATE, 32)), ones = new Float32Array(20000).fill(0.5);
        submit(from, bytes(ones), ones.byteLength);
        call("IXAudio2_StopEngine", engine);
        voice("Start", from, 0, 0);
        expect(play(8)[0].every(s => s === 0)).toBe(true);
        expect(state(from).played).toBe(0);
        call("IXAudio2_StartEngine", engine);
        expect(play(8)[0].every(s => s === 0.5)).toBe(true);
        voice("Stop", from, 0, 0);
        const { played } = state(from);
        call("IXAudio2_StopEngine", engine);
        call("IXAudio2_StartEngine", engine);
        play(40);
        expect(state(from).played).toBe(played);
    });
});

test("without a sound output a voice plays on unheard, and is heard from there when the output runs again", () => {
    const { voice, master, source, waveFormat, bytes, submit, state, play, events, callback, passes } = setup();
    let now = performance.now();
    const clock = spyOn(performance, "now").mockImplementation(() => now);
    try {
        master();
        const ramp = Float32Array.from({ length: 72000 }, (_, i) => i / 131072), from = source(waveFormat(3, 1, RATE, 32), { callback: callback("BufferStart", "BufferEnd") });
        submit(from, bytes(ramp), RATE * 4, { pContext: 1 });
        submit(from, bytes(ramp), ramp.byteLength, { pContext: 2 });
        voice("Start", from, 0, 0);
        const wait = (ms: number): void => { for (const end = now + ms; now < end;) { now += 10; passes(1); } };
        wait(400); // could still be a late block
        expect(state(from).played).toBe(LEAD);
        wait(1200);
        expect(events).toEqual(["BufferStart 1", "BufferEnd 1", "BufferStart 2"]);
        const { played } = state(from);
        expect(played).toBeGreaterThan(RATE);
        expect(played).toBeLessThan(RATE * 1.2);
        const [left] = play(8);
        expect(left[500]! * 131072).toBe(played - LEAD - RATE + 500);
    } finally {
        clock.mockRestore();
    }
});

describe("callbacks", () => {
    test("come in the order of the buffers, with their contexts", () => {
        const { voice, master, source, waveFormat, alloc, submit, play, events, callback } = setup();
        master();
        const from = source(waveFormat(1, 1, RATE, 16), { callback: callback("StreamEnd", "BufferStart", "BufferEnd", "LoopEnd") }), data = alloc(4000);
        submit(from, data, 2000, { pContext: 1 });
        submit(from, data, 4000, { pContext: 2, LoopCount: 1, Flags: END_OF_STREAM });
        submit(from, data, 0, { pContext: 3 });
        expect(events).toEqual([]);
        voice("Start", from, 0, 0);
        play(60);
        expect(events).toEqual(["BufferStart 1", "BufferEnd 1", "BufferStart 2", "LoopEnd 2", "BufferEnd 2", "StreamEnd", "BufferStart 3", "BufferEnd 3"]);
    });

    test("of a pass say how many bytes are needed, and do not pile up", () => {
        const { voice, master, source, waveFormat, alloc, submit, play, events, callback, posted, setDelivering } = setup();
        master();
        const from = source(waveFormat(1, 1, RATE, 16), { callback: callback("PassStart", "PassEnd") }), data = alloc(20000);
        play(4);
        expect(events).toEqual([]);
        voice("Start", from, 0, 0);
        play(4);
        expect(events).toEqual([`PassStart ${PASS * 2}`, "PassEnd"]);
        submit(from, data, 20000);
        events.length = 0;
        play(4);
        expect(events).toEqual(["PassStart 0", "PassEnd"]);
        expect(posted()).toBe(0);
        setDelivering(false);
        play(20);
        expect(posted()).toBe(2);
        setDelivering(true);
        play(8);
        expect(events.length).toBe(6);
    });

    test("of a voice that is destroyed do not come any more", () => {
        const { call, engine, voice, master, source, waveFormat, alloc, submit, callback, posted } = setup();
        master();
        const format = waveFormat(1, 1, RATE, 16), all = callback("BufferStart", "BufferEnd"), one = source(format, { callback: all }), two = source(format, { callback: all }), data = alloc(4000);
        for (const from of [one, two]) {
            submit(from, data, 4000);
            voice("Start", from, 0, 0);
        }
        expect(posted()).toBe(2);
        voice("DestroyVoice", one);
        expect(posted()).toBe(1);
        const three = source(format, { callback: all });
        submit(three, data, 4000);
        voice("Start", three, 0, 3);
        voice("DestroyVoice", three);
        call("IXAudio2_CommitChanges", engine, 3);
        expect(posted()).toBe(1);
    });

    test("DestroyVoice waits for the one that runs, unless it is called from there", async () => {
        const { module, ram, voice, master, source, waveFormat, alloc, submit, callback, runOne } = setup();
        master();
        const format = waveFormat(1, 1, RATE, 16), all = callback("BufferStart"), data = alloc(4000);
        const playing = (): number => {
            const from = source(format, { callback: all });
            submit(from, data, 4000);
            voice("Start", from, 0, 0);
            return from;
        };
        const destroy = (from: number): unknown => module.exports.IXAudio2SourceVoice_DestroyVoice!({} as X86Context, ram, [from]);
        let result: unknown;
        const first = playing();
        runOne(() => { result = destroy(first); });
        expect(result).toBeInstanceOf(Promise);
        expect(await result).toBe(0);
        const second = playing();
        runOne(() => { result = destroy(second); }, true);
        expect(result).toBe(0);
    });

    test("that do nothing are known by their code", () => {
        const { bytes } = setup();
        const code = bytes(Uint8Array.of(0xc2, 4, 0, 0x55, 0x8b, 0xec, 0x5d, 0xc2, 8, 0, 0xe9, 0xf1, 0xff, 0xff, 0xff, 0x55, 0x8b, 0xec, 0x56, 0xc3));
        expect([0, 3, 10, 15].map(at => isEmptyFunction(code + at))).toEqual([true, true, true, false]);
    });
});

describe("settings", () => {
    test("with an operation set wait for CommitChanges; the getters of volumes and matrices do not", () => {
        const { call, voice, engine, master, source, waveFormat, bytes, floats, submit, play, float } = setup();
        const out = master(), from = source(waveFormat(3, 1, RATE, 32)), ones = new Float32Array(40000).fill(1);
        submit(from, bytes(ones), ones.byteLength);
        voice("SetVolume", from, word(0.5), 1);
        voice("SetOutputMatrix", from, 0, 1, 2, floats(1, 0.25), 2);
        voice("SetFrequencyRatio", from, word(0.5), 1);
        voice("Start", from, 0, 2);
        voice("GetVolume", from, OUT);
        expect(float()).toBe(0.5);
        voice("GetOutputMatrix", from, out, 1, 2, OUT);
        expect(float(OUT + 4)).toBe(0.25);
        voice("GetFrequencyRatio", from, OUT);
        expect(float()).toBe(1);
        expect(play(4)[0].every(s => s === 0)).toBe(true);
        call("IXAudio2_CommitChanges", engine, 2);
        const [left, right] = play(4);
        expect([left[0], right[0]]).toEqual([1, 0.25]);
        call("IXAudio2_CommitChanges", engine, 0);
        expect(play(4)[0].at(-1)).toBeCloseTo(0.5, 6);
        voice("GetFrequencyRatio", from, OUT);
        expect(float()).toBe(0.5);
    });

    test("a way that is not there is an error, and a list of ways may be empty", () => {
        const { voice, master, submix, source, waveFormat, words, bytes, floats, submit, play } = setup();
        master();
        const room = submix(1), from = source(waveFormat(3, 1, RATE, 32)), ones = new Float32Array(20000).fill(1);
        expect(voice("SetOutputMatrix", from, room, 1, 1, floats(1), 0)).toBe(INVALID_CALL);
        expect(voice("SetOutputVoices", from, words(1, words(0, from)))).toBe(INVALID_CALL);
        expect(voice("SetOutputVoices", from, words(0, 0))).toBe(0);
        submit(from, bytes(ones), ones.byteLength);
        voice("Start", from, 0, 0);
        expect(play(8)[0].every(s => s === 0)).toBe(true);
        expect(voice("SetOutputVoices", from, 0)).toBe(0);
        expect(play(8)[0].at(-1)).toBe(1);
    });

    test("a voice that others send to outlives DestroyVoice", () => {
        const { voice, master, submix, source, sends, waveFormat, bytes, floats, submit, play } = setup();
        const out = master(), room = submix(1), from = source(waveFormat(3, 1, RATE, 32), { sends: sends(room) }), ones = new Float32Array(100000).fill(1);
        submit(from, bytes(ones), ones.byteLength);
        voice("Start", from, 0, 0);
        voice("DestroyVoice", room);
        voice("DestroyVoice", out);
        expect(play(8)[0].at(-1)).toBe(1);
        expect(voice("SetOutputMatrix", from, room, 1, 1, floats(0.5), 0)).toBe(0);
        expect(play(8)[0].at(-1)).toBe(0.5);
        expect(voice("SetOutputVoices", from, 0)).toBe(0);
        voice("DestroyVoice", room);
        expect(voice("SetVolume", room, word(1), 0)).toBe(INVALID_CALL);
        expect(play(8)[0].at(-1)).toBe(1);
        voice("DestroyVoice", from);
        voice("DestroyVoice", out);
        expect(voice("SetVolume", out, word(1), 0)).toBe(INVALID_CALL);
    });

    test("a filter is there only for a voice made with one, and the first on the way is heard", () => {
        const { voice, master, submix, source, sends, waveFormat, words, bytes, submit, play } = setup();
        master();
        const high = words(2, word(0.1), word(1)), low = words(0, word(1), word(1));
        const room = submix(1, RATE, USEFILTER), from = source(waveFormat(3, 1, RATE, 32), { flags: USEFILTER, sends: sends(room) }), ones = new Float32Array(100000).fill(0.5);
        expect(voice("SetFilterParameters", source(waveFormat(3, 1, RATE, 32)), high, 0)).toBe(INVALID_CALL);
        submit(from, bytes(ones), ones.byteLength);
        voice("Start", from, 0, 0);
        expect(play(8)[0].at(-1)).toBe(0.5);
        voice("SetFilterParameters", from, high, 0);
        expect(Math.abs(play(80)[0].at(-1)!)).toBeLessThan(1e-3);
        voice("SetFilterParameters", from, low, 0);
        expect(play(8)[0].at(-1)).toBe(0.5);
        voice("SetFilterParameters", room, high, 0);
        expect(Math.abs(play(80)[0].at(-1)!)).toBeLessThan(1e-3);
    });

    test("a low pass filter below its highest frequency takes the highest tone away", () => {
        const { voice, master, source, waveFormat, words, bytes, submit, play } = setup();
        master();
        const from = source(waveFormat(3, 1, RATE, 32), { flags: USEFILTER }), tone = Float32Array.from({ length: 40000 }, (_, i) => i & 1 ? 0.5 : -0.5);
        submit(from, bytes(tone), tone.byteLength);
        voice("Start", from, 0, 0);
        expect(Math.abs(play(8)[0].at(-1)!)).toBe(0.5);
        voice("SetFilterParameters", from, words(0, word(0.1), word(1)), 0);
        expect(Math.abs(play(80)[0].at(-1)!)).toBeLessThan(0.01);
    });
});

describe("the volume meter", () => {
    test("gives peak and root mean square of what goes into its voice", () => {
        const { call, voice, ram, master, submix, source, sends, waveFormat, words, bytes, floats, submit, play, float, alloc } = setup();
        ram.set(guidBytes("cac1105f-619b-4d04-831a-44e1cbf12d57"), CLSID);
        ram.set(guidBytes("00000001-0000-0000-c000-000000000046"), IID_FACTORY);
        expect(call("DllGetClassObject", CLSID, IID_FACTORY, OUT)).toBe(0);
        expect(call("IClassFactory_CreateInstance", Mem.readUint32(OUT)!, 0, IID_UNKNOWN, OUT)).toBe(0);
        const meter = Mem.readUint32(OUT)!, out = master();
        const room = submix(2, RATE, 0, 0, words(1, words(meter, 1, 2))), from = source(waveFormat(3, 1, RATE, 32), { sends: sends(room) });
        expect(call("IXAPO_Release", meter)).toBe(1); // the voice has the other one
        const square = Float32Array.from({ length: 20000 }, (_, i) => i & 1 ? 0.5 : -0.5), levels = alloc(16), parameters = words(levels, levels + 8, 2);
        submit(from, bytes(square), square.byteLength);
        voice("SetVolume", out, 0, 0);
        voice("SetVolume", room, word(0.125), 0); // stands behind the effects of the voice
        voice("SetOutputMatrix", from, room, 1, 2, floats(1, 0.5), 0);
        const read = (): number[] => {
            expect(voice("GetEffectParameters", room, 0, parameters, 12)).toBe(0);
            return [0, 4, 8, 12].map(at => float(levels + at));
        };
        expect(read()).toEqual([0, 0, 0, 0]);
        voice("SetVolume", from, word(0.5), 0);
        voice("Start", from, 0, 0);
        play(8);
        expect(read()).toEqual([0.25, 0.125, 0.25, 0.125]);
        voice("DisableEffect", room, 0, 0);
        voice("GetEffectState", room, 0, OUT);
        expect(Mem.readUint32(OUT)).toBe(0);
        expect(read()).toEqual([0, 0, 0, 0]);
        expect(voice("EnableEffect", room, 1, 0)).toBe(INVALID_CALL);
        voice("DestroyVoice", from);
        voice("DestroyVoice", room);
        expect(resources.getComObjectByAddress(meter)).toBeNull();
    });
});

test("the default matrices are those of the DLL", () => {
    expect(Array.from(defaultMatrix(1, 6))).toEqual([1, 1, 0, 0, 0, 0]);
    expect(Array.from(defaultMatrix(2, 1))).toEqual([0.5, 0.5]);
    expect(Array.from(defaultMatrix(2, 2))).toEqual([1, 0, 0, 1]);
    expect(Array.from(defaultMatrix(6, 2)).map(v => Math.round(v * 1e4))).toEqual([2945, 0, 2082, 909, 2518, 1545, 0, 2945, 2082, 909, 1545, 2518]);
    for (let s = 1; s <= 8; s++) for (let d = 1; d <= 8; d++) expect(defaultMatrix(s, d).length).toBe(s * d);
});