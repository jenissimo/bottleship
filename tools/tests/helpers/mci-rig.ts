/**
 * winmm's MCI on a clock of its own: a host that plays sound files for as long as they last, a
 * decoder that counts frames, and a synthesizer without sound. Commands go through the exported
 * functions, and MM_MCINOTIFY is recorded as `[hwnd, status, device]`.
 */
import { spyOn } from "bun:test";
import { probeAudio } from "../../../packages/formats/src/audio";
import { BufferSource } from "../../../packages/formats/src/unpack/source";
import { videoEngine } from "../../../src/video/video-engine";
import { resetGmBankForTests } from "../../../src/worker/core/audio/gm-bank";
import { MidiRouter } from "../../../src/worker/core/audio/midi-router";
import { virtualCd } from "../../../src/worker/core/audio/virtual-cd";
import { EmulatorConfig } from "../../../src/worker/core/emulator-config-manager";
import { Mem } from "../../../src/worker/core/memory/mem-accessor";
import { System } from "../../../src/worker/core/system";
import type { ThunkImplementation, ThunkResult } from "../../../src/worker/core/thunking/thunk-dispatcher";
import { windows } from "../../../src/worker/modules/user32/shared-state";
import { WinmmMci } from "../../../src/worker/modules/winmm-mci";
import { parseAvi } from "../../../src/worker/modules/winmm-mci-video";
import { MidiSynthOutput } from "../../../src/worker/modules/winmm-midi-synth";
import { TimeService } from "../../../src/worker/runtime/time";
import { handleAudioBridgeMessage } from "../../../src/worker/worker-handlers/audio-bridge";

export const MCI_WINDOW = 0x10077;
export const MCI_POPUP = 0x10078;

const COMMAND = 0x1000, ANSWER = 0x2000, BLOCK = 0x3000, TEXTS = 0x3100;
const TICK_MS = 10;

export interface MciAnswer { error: number; value: string }

interface Voice { id: number; at: number; end: number; from: number; rate: number; playing: boolean; loop: boolean }
interface Movie { frames: number; next: number; width: number; height: number; fps: number; sound: boolean }
interface HostMessage { type: string; payload: Record<string, unknown> }
interface OpenFile { path: string; at: number }
interface Picture { x: number; y: number; w: number; h: number; srcW: number; srcH: number }

export class MciRig {
    readonly mem = new Uint8Array(0x8000);
    readonly view = new DataView(this.mem.buffer);
    readonly mci = new WinmmMci();
    readonly api: Record<string, ThunkImplementation> = {};
    readonly input = { down: 0, edge: 0, focus: 0 };
    now = 1000;
    skipVideo = false;
    /** False: a file cannot be read without waiting, as one that was written a moment ago. */
    readsAtOnce = true;
    readonly notes: number[][] = [];
    /** Messages to the page since the last look. */
    readonly host: HostMessage[] = [];
    readonly pictures: Picture[] = [];
    readonly movies = new Map<number, Movie>();
    /** Guest time that a decoder gave the program. */
    virtualMs = 0;
    /** Opened handles of the decoder are ready after this. */
    decoderOpening: Promise<unknown> = Promise.resolve();
    synthesizers = 0;

    private readonly timers = new Map<number, { due: number; run: () => void }>();
    private readonly voices = new Map<number, Voice>();
    private readonly tickers = new Set<(now: number) => void>();
    private nextTimer = 1;
    private nextHandle = 1;
    private readonly undo: (() => void)[] = [];

    constructor(private readonly files: Readonly<Record<string, Uint8Array>>) {
        this.mci.registerExports(this.api);
        const scope = globalThis as unknown as Record<string, unknown>;
        this.replace(scope, "postMessage", (message: HostMessage) => { this.host.push(message); this.play(message); });
        this.replace(scope, "setTimeout", (run: () => void, ms = 0) => {
            this.timers.set(this.nextTimer, { due: this.now + Math.max(1, ms), run });
            return this.nextTimer++;
        });
        this.replace(scope, "clearTimeout", (id: number) => { this.timers.delete(id); });
        for (const [hwnd, x, y, width, height] of [[MCI_WINDOW, 0, 0, 10, 10], [MCI_POPUP, 10, 20, 400, 300]]) {
            windows.set(hwnd, { handle: hwnd, x, y, width, height, style: 0x80000000, parent: 0, title: "" } as never);
            this.undo.push(() => { windows.delete(hwnd); });
        }
        Mem.bind(() => this.mem);
        this.undo.push(() => Mem.bind(() => this.mem));
        this.mock();
        virtualCd().reset();
        resetGmBankForTests();
    }

    private replace(target: Record<string, unknown>, name: string, value: unknown): void {
        const saved = target[name];
        target[name] = value;
        this.undo.push(() => { target[name] = saved; });
    }

    private file(path: string): Uint8Array | undefined {
        return this.files[path.split(/[\\/]/).pop()!.toLowerCase()];
    }

    private readFrom(handle: OpenFile, size: number): Uint8Array {
        const bytes = this.file(handle.path)!.slice(handle.at, handle.at + size);
        handle.at += bytes.length;
        return bytes;
    }

    private mock(): void {
        const router = new MidiRouter(22050, 8);
        const system = {
            process: { getModule: (name: string) => name === "winmm" ? { getMci: () => this.mci } : undefined },
            fileSystem: {
                currentDir: "C:\\GAME",
                listDirectory: () => Object.keys(this.files).map(name => ({ name, kind: "file", path: `C:\\GAME\\${name}` })),
                resolveRomMediaPath: () => null,
                resolvePath: (path: string) => path,
                getFileSize: (path: string) => path.toUpperCase().endsWith("GM.DLS") ? 100 : this.file(path)?.length ?? -1,
                openSync: (path: string) => ({ path, at: 0 }),
                setPosition: (handle: OpenFile, at: number) => { handle.at = at; },
                readSync: (handle: OpenFile, size: number) => this.readsAtOnce ? this.readFrom(handle, size) : null,
                open: async (path: string) => ({ path, at: 0 }),
                read: async (handle: OpenFile, size: number) => this.readFrom(handle, size),
            },
            windowManager: { getFocusHwnd: () => this.input.focus, postMessage: (hwnd: number, _message: number, status: number, id: number) => this.notes.push([hwnd, status, id]) },
            scheduler: { wakeMessageWaiters: () => {}, getCurrentThreadId: () => 1 },
            inputManager: {
                readKeyLevelFromSab: (key: number) => this.input.down === key,
                consumeKeyPressedSince: (key: number) => {
                    const pressed = this.input.edge === key;
                    if (pressed) this.input.edge = 0;
                    return pressed;
                },
            },
            videoRouting: { openSession: () => {}, closeSession: () => {}, onFrameDecoded: () => {} },
            gdiContext: {
                drawBgraToOverlayRect: (x: number, y: number, w: number, h: number, _bgra: Uint8Array, srcW: number, srcH: number) =>
                    this.pictures.push({ x, y, w, h, srcW, srcH }),
            },
            emulatedDisplayMode: { width: 640, height: 480, bpp: 32, refreshRate: 60 },
        };
        const open = (bytes: Uint8Array): number => {
            const movie = parseAvi(bytes);
            if (!movie) throw new Error("not a movie");
            const { width, height, frames, frameMs, sound } = movie;
            this.movies.set(this.nextHandle, { frames, next: 0, width, height, fps: 1000 / frameMs, sound });
            return this.nextHandle++;
        };
        const movie = (handle: number): Movie => this.movies.get(handle)!;
        const spies = [
            spyOn(System, "getInstance").mockReturnValue(system as unknown as System),
            spyOn(EmulatorConfig, "getInstance").mockImplementation(() => ({ skipVideo: this.skipVideo }) as EmulatorConfig),
            spyOn(performance, "now").mockImplementation(() => this.now),
            spyOn(TimeService.getInstance(), "nowMs").mockImplementation(() => this.now),
            spyOn(TimeService.getInstance(), "advanceVirtualTime").mockImplementation((ms) => { this.virtualMs += ms; }),
            spyOn(videoEngine, "isLoaded").mockReturnValue(true),
            spyOn(videoEngine, "openLoaded").mockImplementation(open),
            spyOn(videoEngine, "open").mockImplementation(async (bytes) => { await this.decoderOpening; return open(bytes); }),
            spyOn(videoEngine, "close").mockImplementation((handle) => { this.movies.delete(handle); }),
            spyOn(videoEngine, "getInfo").mockImplementation((handle) => {
                const { width, height, frames, fps, sound } = movie(handle);
                return { width, height, frameCount: frames, fps, hasAudio: sound, sampleRate: 0, channels: 0, codecName: "counter" } as never;
            }),
            spyOn(videoEngine, "gotoFrame").mockImplementation((handle, frame) => { movie(handle).next = frame; return true as never; }),
            spyOn(videoEngine, "doFrame").mockImplementation((handle) => movie(handle).next < movie(handle).frames),
            spyOn(videoEngine, "nextFrame").mockImplementation((handle) => { movie(handle).next++; }),
            spyOn(videoEngine, "getFrameBgra").mockImplementation((handle) => new Uint8Array(movie(handle).width * movie(handle).height * 4)),
            spyOn(videoEngine, "setAudioPaused").mockImplementation(() => {}),
            spyOn(videoEngine, "getAudioSab").mockReturnValue(null),
            spyOn(MidiSynthOutput, "acquire").mockImplementation(() => {
                this.synthesizers++;
                return {
                    router,
                    addTicker: (ticker: (now: number) => void) => { this.tickers.add(ticker); return () => this.tickers.delete(ticker); },
                    release: () => { this.synthesizers--; },
                } as unknown as MidiSynthOutput;
            }),
        ];
        this.undo.push(() => { for (const spy of spies) spy.mockRestore(); });
    }

    dispose(): void {
        this.mci.reset();
        while (this.undo.length) this.undo.pop()!();
        resetGmBankForTests();
    }

    /** The page's side of the sound files. */
    private play({ type, payload }: HostMessage): void {
        const id = payload?.id as number;
        const voice = this.voices.get(id);
        switch (type) {
            case "audio_play_encoded": {
                const { durationMs } = probeAudio(new BufferSource(payload.data as Uint8Array))!;
                const from = (payload.startOffsetMs as number | undefined) ?? 0;
                this.voices.set(id, {
                    id, at: from, from, end: (payload.endOffsetMs as number | undefined) ?? durationMs,
                    rate: (payload.playbackRate as number | undefined) ?? 1, playing: true, loop: payload.loopCount === 0,
                });
                break;
            }
            case "audio_stop": this.voices.delete(id); break;
            case "audio_pause": voice!.playing = false; break;
            case "audio_resume": voice!.playing = true; break;
            case "audio_update": if (voice) voice.rate = payload.playbackRate as number; break;
        }
    }

    /** Lets `ms` pass in steps, with everything that is due in them. */
    async run(ms: number, until: () => boolean = () => false): Promise<void> {
        const end = this.now + ms;
        await this.settle();
        while (this.now < end && !until()) {
            const step = Math.min(TICK_MS, end - this.now);
            this.now += step;
            for (const voice of [...this.voices.values()]) {
                if (!voice.playing) continue;
                voice.at += step * voice.rate;
                if (voice.at < voice.end) continue;
                if (voice.loop) { voice.at -= voice.end; continue; }
                this.voices.delete(voice.id);
                handleAudioBridgeMessage({ type: "audio_ended", id: voice.id });
            }
            for (const ticker of [...this.tickers]) ticker(this.now);
            for (const [id, timer] of [...this.timers]) {
                if (timer.due > this.now || !this.timers.delete(id)) continue;
                timer.run();
                await this.settle();
            }
            await this.settle();
        }
    }

    private async settle(): Promise<void> {
        for (let i = 0; i < 12; i++) await Promise.resolve();
    }

    private write(address: number, text: string): number {
        this.mem.set(new TextEncoder().encode(`${text}\0`), address);
        return address;
    }

    private read(address: number): string {
        return new TextDecoder("latin1").decode(this.mem.subarray(address, this.mem.indexOf(0, address)));
    }

    /** Runs an export as the dispatcher does: a call that asks for it is made again. */
    private async call(name: string, args: number[]): Promise<number> {
        for (;;) {
            const result = this.api[name]!({} as never, this.mem, args) as number | Promise<ThunkResult>;
            if (typeof result === "number") return result;
            let answer: ThunkResult | undefined;
            void result.then((done) => { answer = done; });
            await this.run(120_000, () => answer !== undefined);
            if (!answer) throw new Error(`${name} never returned`);
            if (!answer.reissue) return answer.value ?? 0;
        }
    }

    async text(line: string, room = 256, hwnd = MCI_WINDOW): Promise<MciAnswer> {
        this.view.setUint32(ANSWER, 0, true);
        const error = await this.call("mciSendStringA", [this.write(COMMAND, line), ANSWER, room, hwnd]);
        return { error, value: this.read(ANSWER) };
    }

    /** A command whose caller may stay parked. */
    start(line: string, hwnd = MCI_WINDOW): { done: () => boolean } {
        const result = this.api.mciSendStringA!({} as never, this.mem, [this.write(COMMAND, line), 0, 0, hwnd]) as number | Promise<ThunkResult>;
        let done = typeof result === "number";
        if (typeof result !== "number") void result.then(() => { done = true; });
        return { done: () => done };
    }

    /** mciSendCommand with a structure of these values behind the callback. Texts are put in memory. */
    async command(device: number | string, message: number, flags: number, values: readonly (number | string)[] | null = []): Promise<{ error: number; block: number[] }> {
        const id = typeof device === "number" ? device : this.idOf(device);
        this.mem.fill(0, BLOCK, TEXTS + 0x800);
        this.view.setUint32(BLOCK, MCI_WINDOW, true);
        (values ?? []).forEach((value, i) => {
            this.view.setUint32(BLOCK + 4 + i * 4, typeof value === "number" ? value : this.write(TEXTS + i * 0x100, value), true);
        });
        const error = await this.call("mciSendCommandA", [id, message, flags, values ? BLOCK : 0]);
        return { error, block: Array.from({ length: 5 }, (_, i) => this.view.getInt32(BLOCK + 4 + i * 4, true)) };
    }

    idOf(name: string): number {
        return this.api.mciGetDeviceIDA!({} as never, this.mem, [this.write(COMMAND, name)]) as number;
    }
}
