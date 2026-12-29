/**
 * XAudio2_7.dll, a COM server without functions of its own: XAudio2Create is inline code of XAudio2.h that asks
 * CoCreateInstance for the class. This file is the interface: structures in guest memory, voices as guest objects,
 * callbacks into the program. What a voice plays and how it gets to the speakers is in core/audio/xaudio2.
 *
 * The release build of the DLL checks almost nothing and faults on wrong pointers. Where it answers S_OK to a call that
 * makes no sense, so do we; where it faults we return the documented error.
 */

import type { IModule } from "../core/module";
import type { Process } from "../core/process";
import type { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import { FILTER_LOW_PASS, i32ToFloat } from "../../audio/audio-ring-buffer";
import { SourceBuffer, readSourceFormat } from "../core/audio/xaudio2/source-data";
import { PASS_MS, Send, SourceVoice, Voice, VoiceGraph, type VoiceFilter } from "../core/audio/xaudio2/voices";
import { LEAD_SECONDS } from "../core/audio/sound-queue";
import { StalledOutput } from "../core/audio/stalled-output";
import { ensureAudioStatsSab } from "./audio-stats-sab";
import { BaseComObject, ComObjectFactory } from "../core/com/base-com-object";
import { allocateComObject, comVtableOwner, freeComObject } from "../core/com/com-memory";
import { InterfaceRegistry } from "../core/com/interface-registry";
import { HleComServer } from "../core/com/hle-com-server";
import { readGuidFromMem } from "../core/com/typelib/typelib-types";
import { Logger, LogCategory } from "../core/logger";
import { SystemResourceProvider } from "../core/resources/system-resource-provider";
import { TimerKind } from "../core/scheduler/types";
import { System } from "../core/system";
import { TimeService } from "../runtime/time";
import { createVTablesFromDescriptor, type VTableInfo } from "../api/adapters/module-adapter";
import { IXAPO, IXAudio2, xaudio2_7Module } from "../api/xaudio2_7.api";
import { isValidAddress } from "../core/memory/address-guard";
import { Mem } from "../core/memory/mem-accessor";
import { CaptureRefusal } from "../savestate/object-codecs";
import { savestateParticipants, savestatesEnabled } from "../savestate/participant";

const S_OK = 0, E_POINTER = 0x80004003, E_OUTOFMEMORY = 0x8007000e;
const XAUDIO2_E_INVALID_CALL = 0x88960001;
const CLSID_XAUDIO2 = "5a508685-a254-4fba-9b82-9a24b00306af", CLSID_VOLUME_METER = "cac1105f-619b-4d04-831a-44e1cbf12d57";

/** The structures of XAudio2.h, packed to one byte. */
export const XAUDIO2_BUFFER_OFFSETS = {
    Flags: 0, AudioBytes: 4, pAudioData: 8, PlayBegin: 12, PlayLength: 16, LoopBegin: 20, LoopLength: 24, LoopCount: 28, pContext: 32,
} as const;
export const XAUDIO2_VOICE_STATE_OFFSETS = { pCurrentBufferContext: 0, BuffersQueued: 4, SamplesPlayed: 8 } as const;
export const XAUDIO2_VOICE_DETAILS_OFFSETS = { CreationFlags: 0, InputChannels: 4, InputSampleRate: 8 } as const;
export const XAUDIO2_FILTER_PARAMETERS_OFFSETS = { Type: 0, Frequency: 4, OneOverQ: 8 } as const;
export const XAUDIO2_DEVICE_DETAILS_OFFSETS = { DeviceID: 0, DisplayName: 512, Role: 1024, OutputFormat: 1028 } as const;
export const XAUDIO2_PERFORMANCE_DATA_OFFSETS = {
    AudioCyclesSinceLastQuery: 0, TotalCyclesSinceLastQuery: 8, CurrentLatencyInSamples: 28, ActiveSourceVoiceCount: 36, TotalSourceVoiceCount: 40,
    ActiveSubmixVoiceCount: 44, ActiveMatrixMixCount: 52,
} as const;
const B = XAUDIO2_BUFFER_OFFSETS, S = XAUDIO2_VOICE_STATE_OFFSETS, V = XAUDIO2_VOICE_DETAILS_OFFSETS, F = XAUDIO2_FILTER_PARAMETERS_OFFSETS;
const D = XAUDIO2_DEVICE_DETAILS_OFFSETS, P = XAUDIO2_PERFORMANCE_DATA_OFFSETS;
const SIZEOF_BUFFER = 36, SIZEOF_VOICE_STATE = 16, SIZEOF_PERFORMANCE_DATA = 64, SIZEOF_DEVICE_DETAILS = 1068, SIZEOF_METER_LEVELS = 12;

const MAX_QUEUED_BUFFERS = 64, MAX_CHANNELS = 64, LOOP_INFINITE = 255, END_OF_STREAM = 0x40, SEND_USEFILTER = 0x80;
const DEVICE_RATE = 48000, DEVICE_CHANNELS = 2, GLOBAL_DEFAULT_DEVICE = 0xf;
/** Source voices take the ids of their rings from here on; other modules use other ranges. */
const RING_ID_BASE = 0x58000000;

const VoiceCallback = { PassStart: 0, PassEnd: 1, StreamEnd: 2, BufferStart: 3, BufferEnd: 4, LoopEnd: 5 } as const;

interface Effect { meter: VolumeMeter | null; enabled: boolean }

/** The arguments of a call that was posted to the thread of the callbacks. */
type Posted = number[] | null;

/** A voice as the program sees it. */
interface GuestVoice {
    engine: XAudio2Engine;
    voice: Voice;
    address: number;
    /** IXAudio2VoiceCallback, or 0. */
    callback: number;
    /** The arguments of the calls that were made for it: they name the voice in the queue of posted calls. */
    posted: WeakSet<number[]>;
    lastPass: Posted;
    /** DestroyVoice waits for the callback that runs. */
    whenReturned: (() => void) | null;
    effects: Effect[];
}

class XAudio2Engine extends BaseComObject {
    readonly graph = new VoiceGraph();
    readonly voices = new Set<GuestVoice>();
    readonly callbacks: number[] = [];
    lastPass: Posted = null;
    lastQuery = 0;
    /** Set by the module when the engine gets its first voice. */
    whenGone: (() => void) | null = null;
    constructor(table: number) { super(IXAudio2.iid!, table); }
    protected destroy(): void { this.whenGone?.(); }
}

class VolumeMeter extends BaseComObject {
    constructor(table: number) { super(IXAPO.iid!, table); }
    protected destroy(): void {}
}

/** A callback that a program leaves empty is only a return, perhaps behind the jump of an incremental link or a stack frame. */
export function isEmptyFunction(address: number): boolean {
    let at = address;
    for (let jumps = 0; jumps < 3 && Mem.readUint8(at) === 0xe9; jumps++) at = (at + 5 + (Mem.readInt32(at + 1) ?? 0)) >>> 0;
    if (Mem.readUint32(at) === 0x5dec8b55) at += 4; // push ebp; mov ebp, esp; pop ebp
    const code = Mem.readUint8(at);
    return code === 0xc3 || code === 0xc2;
}

function isPending(posted: Posted): boolean {
    return posted !== null && System.getInstance().scheduler.isTimerCallbackPending(call => call.args === posted);
}

export class XAudio2_7 implements IModule {
    name = "xaudio2_7";
    exports: Record<string, ThunkImplementation> = {};
    private process!: Process;
    private tables: Record<string, VTableInfo> = {};
    private server!: HleComServer;
    private engines = new Set<XAudio2Engine>();
    private voices = new Map<number, GuestVoice>();
    private nextRingId = RING_ID_BASE;
    private passTimer: number | null = null;
    private warnedEffect = false;
    private readonly stalled = new StalledOutput();

    get vtables(): Record<string, VTableInfo> { return this.tables; }

    initialize(process: Process): void {
        this.process = process;
        InterfaceRegistry.getInstance().registerFromModuleDescriptor(xaudio2_7Module);
        this.recreateVTables();
        ComObjectFactory.register(IXAudio2.iid!, XAudio2Engine);
        ComObjectFactory.register(IXAPO.iid!, VolumeMeter);
        this.server = new HleComServer(process, xaudio2_7Module, () => this.tables, [
            { clsid: CLSID_XAUDIO2, interfaces: ["IXAudio2"] }, { clsid: CLSID_VOLUME_METER, interfaces: ["IXAPO"] },
        ]);
        this.server.install(this.exports);
        this.installEngine();
        this.installVoice();
        this.installEffect();
        System.getInstance().scheduler?.timerWheel.bind(TimerKind.XAUDIO2_PASS, () => this.pass());
        if (savestatesEnabled()) this.registerSavestate();
    }

    reset(): void {
        this.server?.reset();
        for (const engine of this.engines) engine.graph.dispose();
        this.engines.clear();
        this.voices.clear();
        this.stopTimer();
    }
    recreateVTables(): void { this.tables = createVTablesFromDescriptor(this.process, xaudio2_7Module); }
    reregisterExports(process: Process): void { this.process = process; }

    /** The queues, their rings and what callbacks are on the way have no savestate form, so a program with an engine is refused by name. */
    private registerSavestate(): () => void {
        return savestateParticipants.add({
            id: 'xaudio2_7', version: 1, order: 60, covers: ["xaudio2_7"], schema: { state: [] },
            capture: () => {
                const alive = SystemResourceProvider.getInstance().getAllComObjects().some(object => comVtableOwner(object.vtableAddress) === this.name);
                if (alive) throw new CaptureRefusal(`xaudio2_7: an XAudio2 engine with ${this.voices.size} voices is alive; their sound queues cannot be saved`);
                return {};
            },
            verify: () => {},
            restore: () => this.reset(),
        });
    }

    // ─── Engine ───

    private installEngine(): void {
        const engine = (address: number): XAudio2Engine | null => {
            const object = SystemResourceProvider.getInstance().getComObjectByAddress(address >>> 0);
            return object instanceof XAudio2Engine ? object : null;
        };
        const on = (run: (engine: XAudio2Engine, args: number[], mem: Uint8Array) => number): ThunkImplementation => (_ctx, mem, args) => {
            const object = engine(args[0]!);
            return object ? run(object, args, mem) : XAUDIO2_E_INVALID_CALL;
        };
        this.exports["IXAudio2_QueryInterface"] = (_ctx, mem, args) => {
            const object = engine(args[0]!), out = args[2]! >>> 0;
            if (!object || !isValidAddress(mem, out, 4, "rw")) return E_POINTER;
            return object.queryInterface(readGuidFromMem(mem, args[1]! >>> 0), out, mem);
        };
        this.exports["IXAudio2_AddRef"] = (_ctx, _mem, args) => engine(args[0]!)?.addRef() ?? 0;
        this.exports["IXAudio2_Release"] = (_ctx, _mem, args) => engine(args[0]!)?.release() ?? 0;
        this.exports["IXAudio2_GetDeviceCount"] = on((_engine, args, mem) => {
            const out = args[1]! >>> 0;
            if (!isValidAddress(mem, out, 4, "rw")) return E_POINTER;
            Mem.writeUint32(out, 1);
            return S_OK;
        });
        this.exports["IXAudio2_GetDeviceDetails"] = on((_engine, args, mem) => {
            const out = args[2]! >>> 0;
            if (args[1]) return XAUDIO2_E_INVALID_CALL; // past the last device; the output stays as it is
            if (!isValidAddress(mem, out, SIZEOF_DEVICE_DETAILS, "rw")) return E_POINTER;
            writeDeviceDetails(out);
            return S_OK;
        });
        this.exports["IXAudio2_Initialize"] = () => S_OK;
        this.exports["IXAudio2_RegisterForCallbacks"] = on((engine, args) => {
            const callback = args[1]! >>> 0;
            if (callback && !engine.callbacks.includes(callback)) engine.callbacks.push(callback);
            this.keep(engine);
            // The thread that callbacks run on has to be made inside a call of the program.
            System.getInstance().scheduler?.ensureTimerPumpThread();
            return S_OK;
        });
        this.exports["IXAudio2_UnregisterForCallbacks"] = on((engine, args) => {
            const callback = args[1]! >>> 0, at = engine.callbacks.indexOf(callback);
            if (at < 0) return S_OK;
            engine.callbacks.splice(at, 1);
            // The program may free the object as soon as this returns.
            System.getInstance().scheduler?.cancelTimerCallbacks(call => call.args?.length === 1 && call.args[0] === callback);
            return S_OK;
        });
        this.exports["IXAudio2_CreateMasteringVoice"] = on((engine, args, mem) => {
            const channels = args[2]! >>> 0, rate = args[3]! >>> 0;
            if (args[5] || channels > MAX_CHANNELS) return XAUDIO2_E_INVALID_CALL;
            return this.create(engine, new Voice("master", channels || DEVICE_CHANNELS, rate || DEVICE_RATE, args[4]! >>> 0), args[1]! >>> 0, 0, args[6]! >>> 0, mem);
        });
        this.exports["IXAudio2_CreateSubmixVoice"] = on((engine, args, mem) => {
            const channels = args[2]! >>> 0, rate = args[3]! >>> 0;
            if (!engine.graph.master || !channels || channels > MAX_CHANNELS || !rate) return XAUDIO2_E_INVALID_CALL;
            return this.create(engine, new Voice("submix", channels, rate, args[4]! >>> 0, args[5]! >>> 0), args[1]! >>> 0, args[6]! >>> 0, args[7]! >>> 0, mem);
        });
        this.exports["IXAudio2_CreateSourceVoice"] = on((engine, args, mem) => {
            const at = args[2]! >>> 0, format = isValidAddress(mem, at, 16) ? readSourceFormat(at) : null;
            if (!format || !engine.graph.master || format.channels > MAX_CHANNELS) {
                if (!format) Logger.warn(LogCategory.SYSTEM, `xaudio2: no voice for wave format 0x${(Mem.readUint16(at) ?? 0).toString(16)}`);
                return XAUDIO2_E_INVALID_CALL;
            }
            let guest: GuestVoice | null = null;
            const buffer = (slot: number) => (b: SourceBuffer): void => { if (guest) this.post(guest, slot, [b.context]); };
            const end = buffer(VoiceCallback.BufferEnd);
            const voice: SourceVoice = new SourceVoice(format, args[3]! >>> 0, i32ToFloat(args[4]! | 0), this.nextRingId++, {
                started: buffer(VoiceCallback.BufferStart), looped: buffer(VoiceCallback.LoopEnd),
                ended: b => {
                    end(b);
                    if (b.endOfStream && !voice.flushing && guest) this.post(guest, VoiceCallback.StreamEnd, []);
                },
            });
            const hr = this.create(engine, voice, args[1]! >>> 0, args[6]! >>> 0, args[7]! >>> 0, mem);
            if (hr !== S_OK) {
                voice.queue.dispose();
                return hr;
            }
            guest = this.voices.get(Mem.readUint32(args[1]! >>> 0)!)!;
            guest.callback = args[5]! >>> 0;
            if (guest.callback) System.getInstance().scheduler?.ensureTimerPumpThread();
            return S_OK;
        });
        this.exports["IXAudio2_StartEngine"] = on(engine => {
            engine.graph.setRunning(true);
            return S_OK;
        });
        this.exports["IXAudio2_StopEngine"] = on(engine => {
            engine.graph.setRunning(false);
            return S_OK;
        });
        this.exports["IXAudio2_CommitChanges"] = on((engine, args) => {
            engine.graph.commit(args[1]! >>> 0);
            return S_OK;
        });
        this.exports["IXAudio2_SetDebugConfiguration"] = () => S_OK;
        this.exports["IXAudio2_GetPerformanceData"] = on((engine, args, mem) => {
            const out = args[1]! >>> 0;
            if (!isValidAddress(mem, out, SIZEOF_PERFORMANCE_DATA, "rw")) return S_OK;
            for (let at = 0; at < SIZEOF_PERFORMANCE_DATA; at += 4) Mem.writeUint32(out + at, 0);
            const sources = [...engine.graph.sources()], submixes = [...engine.graph.voices].filter(v => v.kind === "submix").length, active = sources.filter(v => v.started).length;
            // Programs divide by the total. Our mixing takes none of the time of the guest's processor.
            const now = TimeService.getInstance().nowMs();
            Mem.writeUint32(out + P.TotalCyclesSinceLastQuery, Math.max(1, Math.round((now - engine.lastQuery) * 1000)));
            engine.lastQuery = now;
            Mem.writeUint32(out + P.CurrentLatencyInSamples, DEVICE_RATE * LEAD_SECONDS);
            Mem.writeUint32(out + P.ActiveSourceVoiceCount, active);
            Mem.writeUint32(out + P.TotalSourceVoiceCount, sources.length);
            Mem.writeUint32(out + P.ActiveSubmixVoiceCount, submixes);
            Mem.writeUint32(out + P.ActiveMatrixMixCount, active + submixes);
            return S_OK;
        });
    }

    /** Makes the guest object of a voice. `sends` and `effects` are the guest's lists or 0. */
    private create(engine: XAudio2Engine, voice: Voice, out: number, sends: number, effects: number, mem: Uint8Array): number {
        if (!isValidAddress(mem, out, 4, "rw")) return E_POINTER;
        const ways = sends ? this.readSends(engine, sends) : null;
        if (sends && !ways) return XAUDIO2_E_INVALID_CALL;
        let address: number;
        try {
            address = allocateComObject(this.process.memory, this.process.getCurrentMemory(), this.tables.IXAudio2SourceVoice!.address) >>> 0;
        } catch {
            return E_OUTOFMEMORY;
        }
        const guest: GuestVoice = { engine, voice, address, callback: 0, posted: new WeakSet(), lastPass: null, whenReturned: null, effects: [] };
        engine.graph.add(voice, ways);
        engine.voices.add(guest);
        this.voices.set(address, guest);
        this.keep(engine);
        this.setEffects(guest, effects);
        Mem.writeUint32(out, address);
        return S_OK;
    }

    private readSends(engine: XAudio2Engine, list: number): { to: Voice; usesFilter: boolean }[] | null {
        const count = Mem.readUint32(list) ?? 0, at = Mem.readUint32(list + 4) ?? 0, sends: { to: Voice; usesFilter: boolean }[] = [];
        for (let i = 0; i < count; i++) {
            const to = this.voices.get(Mem.readUint32(at + i * 8 + 4) ?? 0);
            if (!to || to.engine !== engine || to.voice.kind === "source") return null;
            sends.push({ to: to.voice, usesFilter: ((Mem.readUint32(at + i * 8) ?? 0) & SEND_USEFILTER) !== 0 });
        }
        return sends;
    }

    /** Comes back when no callback of the voice is due or running any more: the program frees what they use. */
    private destroyVoice(guest: GuestVoice): number | Promise<number> {
        // The function has no result: the DLL leaves the voice as it is, with all that goes through it.
        if (guest.engine.graph.isUsed(guest.voice)) {
            Logger.warn(LogCategory.SYSTEM, `xaudio2: DestroyVoice of a ${guest.voice.kind} voice that others send to does nothing`);
            return S_OK;
        }
        const scheduler = System.getInstance().scheduler, ofVoice = (call: { args?: number[] }): boolean => call.args !== undefined && guest.posted.has(call.args);
        scheduler?.cancelTimerCallbacks(ofVoice);
        this.removeVoice(guest);
        const pump = this.process.getModule("winmm") as { timerThreadId?: number } | undefined;
        // From inside a callback this would wait for itself. Windows does; we do not.
        if (!scheduler?.isTimerCallbackPending(ofVoice) || scheduler.getCurrentThreadId() === pump?.timerThreadId) return S_OK;
        return new Promise(resolve => { guest.whenReturned = () => resolve(S_OK); });
    }

    private removeVoice(guest: GuestVoice): void {
        this.setEffects(guest, 0);
        guest.engine.graph.remove(guest.voice);
        guest.engine.voices.delete(guest);
        this.voices.delete(guest.address);
        freeComObject(this.process.memory, guest.address);
    }

    /** The engine has something to do in every pass from now on, until it is released. */
    private keep(engine: XAudio2Engine): void {
        engine.whenGone ??= () => {
            for (const guest of [...engine.voices]) {
                System.getInstance().scheduler?.cancelTimerCallbacks(call => call.args !== undefined && guest.posted.has(call.args));
                this.removeVoice(guest);
            }
            engine.graph.dispose();
            this.engines.delete(engine);
            if (this.engines.size === 0) this.stopTimer();
        };
        this.engines.add(engine);
        const scheduler = System.getInstance().scheduler;
        // Scheduler time, not a host timer: a guest thread that spins must not starve the sound.
        if (this.passTimer === null && scheduler) this.passTimer = scheduler.timerWheel.add(PASS_MS, true, TimerKind.XAUDIO2_PASS, 0, TimeService.getInstance().nowMs());
    }

    private stopTimer(): void {
        if (this.passTimer !== null) System.getInstance().scheduler?.timerWheel.cancel(this.passTimer);
        this.passTimer = null;
    }

    // ─── Processing ───

    private pass(): void {
        const unheard = this.stalled.elapsed(ensureAudioStatsSab(), performance.now());
        for (const engine of this.engines) {
            const { graph } = engine, calls = graph.isRunning && !isPending(engine.lastPass) ? engine.callbacks : [];
            for (const callback of calls) engine.lastPass = this.call(callback, 0, [callback]) ?? engine.lastPass;
            for (const guest of engine.voices) {
                const { voice } = guest;
                if (!(voice instanceof SourceVoice)) continue;
                // A program that is still in the callback of the last pass has not kept up; more of them would not help.
                const due = guest.callback !== 0 && voice.started && graph.isRunning && !isPending(guest.lastPass);
                if (due) guest.lastPass = this.post(guest, VoiceCallback.PassStart, [voice.bytesRequired]);
                if (unheard > 0) voice.queue.playUnheard(unheard);
                voice.queue.pump();
                if (due) guest.lastPass = this.post(guest, VoiceCallback.PassEnd, []) ?? guest.lastPass;
            }
            for (const callback of calls) engine.lastPass = this.call(callback, 1, [callback]) ?? engine.lastPass;
        }
    }

    /** Calls a method of IXAudio2VoiceCallback on the thread that the program's timers run on, soon but not now. */
    private post(guest: GuestVoice, slot: number, args: number[]): Posted {
        const posted = guest.callback ? this.call(guest.callback, slot, [guest.callback, ...args], () => guest.whenReturned?.()) : null;
        if (posted) guest.posted.add(posted);
        return posted;
    }

    /** `args` begins with the object. */
    private call(object: number, slot: number, args: number[], returned?: () => void): Posted {
        const method = Mem.readUint32((Mem.readUint32(object) ?? 0) + slot * 4) ?? 0;
        if (!method || isEmptyFunction(method)) return null;
        return System.getInstance().scheduler?.postTimerCallback(method, args, returned) ? args : null;
    }

    // ─── Voices ───

    private installVoice(): void {
        const on = (run: (guest: GuestVoice, args: number[], mem: Uint8Array) => number | void | Promise<number>): ThunkImplementation => (_ctx, mem, args) => {
            const guest = this.voices.get(args[0]! >>> 0);
            return guest ? run(guest, args, mem) ?? S_OK : XAUDIO2_E_INVALID_CALL;
        };
        const source = (run: (voice: SourceVoice, graph: VoiceGraph, args: number[], mem: Uint8Array) => number | void): ThunkImplementation =>
            on((guest, args, mem) => guest.voice instanceof SourceVoice ? run(guest.voice, guest.engine.graph, args, mem) : XAUDIO2_E_INVALID_CALL);
        const change = ({ engine, voice }: GuestVoice, set: number, run: () => void): void => engine.graph.change(voice, set >>> 0, run);
        const sendTo = (guest: GuestVoice, destination: number): Send | undefined => destination
            ? guest.voice.sends.find(send => send.to === this.voices.get(destination >>> 0)?.voice)
            : guest.voice.sends[0];

        this.exports["IXAudio2SourceVoice_GetVoiceDetails"] = on(({ voice }, args, mem) => {
            const out = args[1]! >>> 0;
            if (!isValidAddress(mem, out, 12, "rw")) return;
            Mem.writeUint32(out + V.CreationFlags, voice.flags & 4 ? voice.flags | 2 : voice.flags);
            Mem.writeUint32(out + V.InputChannels, voice.channels);
            Mem.writeUint32(out + V.InputSampleRate, voice.rate);
        });
        this.exports["IXAudio2SourceVoice_SetOutputVoices"] = on((guest, args) => {
            const list = args[1]! >>> 0, sends = list ? this.readSends(guest.engine, list) : null;
            if (guest.voice.kind === "master" || list && !sends) return XAUDIO2_E_INVALID_CALL;
            guest.engine.graph.connect(guest.voice, sends);
        });
        this.exports["IXAudio2SourceVoice_DestroyVoice"] = on(guest => this.destroyVoice(guest));

        this.exports["IXAudio2SourceVoice_SetVolume"] = on((guest, args) => {
            const volume = guest.voice.askedVolume = i32ToFloat(args[1]! | 0);
            change(guest, args[2]!, () => {
                guest.voice.volume = volume;
                guest.engine.graph.update(guest.voice);
            });
        });
        this.exports["IXAudio2SourceVoice_GetVolume"] = on(({ voice }, args) => void Mem.writeFloat32(args[1]! >>> 0, voice.askedVolume));
        this.exports["IXAudio2SourceVoice_SetChannelVolumes"] = on((guest, args, mem) => {
            const count = Math.min(args[1]! >>> 0, guest.voice.channels), volumes = new Float32Array(count);
            if (!isValidAddress(mem, args[2]! >>> 0, count * 4) || !Mem.readFloat32Into(args[2]! >>> 0, count, volumes)) return XAUDIO2_E_INVALID_CALL;
            guest.voice.askedChannelVolumes.set(volumes);
            change(guest, args[3]!, () => {
                guest.voice.channelVolumes.set(volumes);
                guest.engine.graph.update(guest.voice);
            });
        });
        this.exports["IXAudio2SourceVoice_GetChannelVolumes"] = on(({ voice }, args) => {
            for (let c = 0; c < Math.min(args[1]! >>> 0, voice.channels); c++) Mem.writeFloat32((args[2]! >>> 0) + c * 4, voice.askedChannelVolumes[c]!);
        });
        this.exports["IXAudio2SourceVoice_SetOutputMatrix"] = on((guest, args, mem) => {
            const send = sendTo(guest, args[1]!), sources = args[2]! >>> 0, outputs = args[3]! >>> 0, at = args[4]! >>> 0;
            if (!send || !sources || !outputs || sources > MAX_CHANNELS || outputs > MAX_CHANNELS) return XAUDIO2_E_INVALID_CALL;
            const matrix = new Float32Array(sources * outputs), { channels } = guest.voice;
            if (!isValidAddress(mem, at, matrix.length * 4) || !Mem.readFloat32Into(at, matrix.length, matrix)) return XAUDIO2_E_INVALID_CALL;
            const set = (to: Float32Array): void => {
                for (let d = 0; d < Math.min(outputs, send.to.channels); d++) for (let c = 0; c < Math.min(sources, channels); c++) to[d * channels + c] = matrix[d * sources + c]!;
            };
            set(send.askedMatrix);
            change(guest, args[5]!, () => {
                set(send.matrix);
                guest.engine.graph.update(guest.voice);
            });
        });
        this.exports["IXAudio2SourceVoice_GetOutputMatrix"] = on((guest, args) => {
            const send = sendTo(guest, args[1]!), sources = args[2]! >>> 0, outputs = args[3]! >>> 0, { channels } = guest.voice;
            if (!send) return;
            for (let d = 0; d < Math.min(outputs, send.to.channels); d++) for (let c = 0; c < Math.min(sources, channels); c++) {
                Mem.writeFloat32((args[4]! >>> 0) + (d * sources + c) * 4, send.askedMatrix[d * channels + c]!);
            }
        });

        const readFilter = (at: number, mem: Uint8Array): VoiceFilter | null => isValidAddress(mem, at, 12)
            ? { type: Mem.readUint32(at + F.Type)!, frequency: Mem.readFloat32(at + F.Frequency)!, damping: Mem.readFloat32(at + F.OneOverQ)! } : null;
        const writeFilter = (at: number, filter: VoiceFilter | null, mem: Uint8Array): void => {
            if (!isValidAddress(mem, at, 12, "rw")) return;
            Mem.writeUint32(at + F.Type, filter?.type ?? FILTER_LOW_PASS);
            Mem.writeFloat32(at + F.Frequency, filter?.frequency ?? 1);
            Mem.writeFloat32(at + F.OneOverQ, filter?.damping ?? 1);
        };
        const setFilter = (guest: GuestVoice, filter: VoiceFilter | null, at: number, set: number, mem: Uint8Array): number => {
            const values = readFilter(at >>> 0, mem);
            if (!filter || !values) return XAUDIO2_E_INVALID_CALL;
            change(guest, set, () => {
                Object.assign(filter, values);
                guest.engine.graph.update(guest.voice);
            });
            return S_OK;
        };
        this.exports["IXAudio2SourceVoice_SetFilterParameters"] = on((guest, args, mem) => setFilter(guest, guest.voice.filter, args[1]!, args[2]!, mem));
        this.exports["IXAudio2SourceVoice_GetFilterParameters"] = on(({ voice }, args, mem) => writeFilter(args[1]! >>> 0, voice.filter, mem));
        this.exports["IXAudio2SourceVoice_SetOutputFilterParameters"] = on((guest, args, mem) => setFilter(guest, sendTo(guest, args[1]!)?.filter ?? null, args[2]!, args[3]!, mem));
        this.exports["IXAudio2SourceVoice_GetOutputFilterParameters"] = on((guest, args, mem) => writeFilter(args[2]! >>> 0, sendTo(guest, args[1]!)?.filter ?? null, mem));

        this.exports["IXAudio2SourceVoice_SetEffectChain"] = on((guest, args) => this.setEffects(guest, args[1]! >>> 0));
        const enable = (enabled: boolean): ThunkImplementation => on((guest, args) => {
            const effect = guest.effects[args[1]! >>> 0];
            if (!effect) return XAUDIO2_E_INVALID_CALL;
            change(guest, args[2]!, () => { effect.enabled = enabled; });
        });
        this.exports["IXAudio2SourceVoice_EnableEffect"] = enable(true);
        this.exports["IXAudio2SourceVoice_DisableEffect"] = enable(false);
        this.exports["IXAudio2SourceVoice_GetEffectState"] = on((guest, args) => void Mem.writeUint32(args[2]! >>> 0, guest.effects[args[1]! >>> 0]?.enabled ? 1 : 0));
        // The volume meter has nothing to set, and what another effect would do with its parameters is not heard.
        this.exports["IXAudio2SourceVoice_SetEffectParameters"] = on((guest, args) => guest.effects[args[1]! >>> 0] ? S_OK : XAUDIO2_E_INVALID_CALL);
        this.exports["IXAudio2SourceVoice_GetEffectParameters"] = on((guest, args, mem) => {
            const effect = guest.effects[args[1]! >>> 0], at = args[2]! >>> 0, size = args[3]! >>> 0;
            if (!effect || !isValidAddress(mem, at, size, "rw")) return XAUDIO2_E_INVALID_CALL;
            if (!effect.meter) {
                Mem.writeBytes(at, new Uint8Array(size));
                return;
            }
            if (size < SIZEOF_METER_LEVELS) return XAUDIO2_E_INVALID_CALL;
            this.writeLevels(guest, at, effect.enabled);
        });

        this.exports["IXAudio2SourceVoice_Start"] = source((voice, graph, args) => graph.change(voice, args[2]! >>> 0, () => graph.start(voice)));
        this.exports["IXAudio2SourceVoice_Stop"] = source((voice, graph, args) => graph.change(voice, args[2]! >>> 0, () => graph.stop(voice)));
        this.exports["IXAudio2SourceVoice_SubmitSourceBuffer"] = source((voice, _graph, args, mem) => {
            const at = args[1]! >>> 0;
            if (!isValidAddress(mem, at, SIZEOF_BUFFER) || voice.queue.length >= MAX_QUEUED_BUFFERS) return XAUDIO2_E_INVALID_CALL;
            const u32 = (offset: number): number => Mem.readUint32(at + offset) ?? 0;
            const bytes = u32(B.AudioBytes), data = u32(B.pAudioData);
            if (bytes && !isValidAddress(mem, data, bytes)) return XAUDIO2_E_INVALID_CALL;
            const buffer = new SourceBuffer(voice.format, data, bytes, u32(B.pContext));
            buffer.begin = u32(B.PlayBegin);
            if (u32(B.PlayLength)) buffer.end = buffer.begin + u32(B.PlayLength);
            buffer.loopBegin = u32(B.LoopBegin);
            buffer.loopEnd = u32(B.LoopLength) ? buffer.loopBegin + u32(B.LoopLength) : buffer.end;
            // A loop that ends before the part that plays, or begins behind it, is none.
            if (buffer.loopEnd > buffer.begin && buffer.loopBegin < buffer.end) buffer.loops = u32(B.LoopCount) >= LOOP_INFINITE ? Infinity : u32(B.LoopCount);
            buffer.endOfStream = (u32(B.Flags) & END_OF_STREAM) !== 0;
            voice.queue.submit(buffer);
        });
        this.exports["IXAudio2SourceVoice_FlushSourceBuffers"] = source(voice => voice.flush(voice.started));
        this.exports["IXAudio2SourceVoice_Discontinuity"] = source(voice => {
            const { last } = voice.queue;
            if (last) last.endOfStream = true;
        });
        this.exports["IXAudio2SourceVoice_ExitLoop"] = source((voice, graph, args) => graph.change(voice, args[1]! >>> 0, () => voice.queue.exitLoop()));
        this.exports["IXAudio2SourceVoice_GetState"] = source((voice, _graph, args, mem) => {
            const out = args[1]! >>> 0;
            if (!isValidAddress(mem, out, SIZEOF_VOICE_STATE, "rw")) return;
            voice.queue.pump();
            const played = voice.samplesPlayed;
            Mem.writeUint32(out + S.pCurrentBufferContext, voice.queue.first?.context ?? 0);
            Mem.writeUint32(out + S.BuffersQueued, voice.queue.length);
            Mem.writeUint32(out + S.SamplesPlayed, played >>> 0);
            Mem.writeUint32(out + S.SamplesPlayed + 4, Math.floor(played / 0x100000000));
        });
        this.exports["IXAudio2SourceVoice_SetFrequencyRatio"] = source((voice, graph, args) => {
            // Read now: by the time of CommitChanges the array holds the arguments of another call.
            const ratio = i32ToFloat(args[1]! | 0);
            graph.change(voice, args[2]! >>> 0, () => voice.setRatio(ratio));
        });
        this.exports["IXAudio2SourceVoice_GetFrequencyRatio"] = source((voice, _graph, args) => void Mem.writeFloat32(args[1]! >>> 0, voice.frequencyRatio));
        this.exports["IXAudio2SourceVoice_SetSourceSampleRate"] = source((voice, _graph, args) => {
            if (!args[1]) return XAUDIO2_E_INVALID_CALL;
            voice.setRate(args[1] >>> 0);
        });
    }

    // ─── Effects ───

    private setEffects(guest: GuestVoice, chain: number): void {
        const before = guest.effects, count = chain ? Mem.readUint32(chain) ?? 0 : 0, at = chain ? Mem.readUint32(chain + 4) ?? 0 : 0;
        guest.effects = [];
        for (let i = 0; i < Math.min(count, 64); i++) {
            const object = SystemResourceProvider.getInstance().getComObjectByAddress(Mem.readUint32(at + i * 12) ?? 0), meter = object instanceof VolumeMeter ? object : null;
            meter?.addRef();
            guest.effects.push({ meter, enabled: Mem.readUint32(at + i * 12 + 4) !== 0 });
            if (meter || this.warnedEffect) continue;
            this.warnedEffect = true;
            Logger.warn(LogCategory.SYSTEM, "xaudio2: an effect of the program itself is on a voice; it is not heard");
        }
        for (const effect of before) effect.meter?.release();
    }

    /** XAUDIO2FX_VOLUMEMETER_LEVELS: two arrays of floats, each may be missing, and their count. */
    private writeLevels({ engine, voice }: GuestVoice, at: number, enabled: boolean): void {
        const peaks = new Float32Array(voice.channels), rms = new Float32Array(voice.channels), count = Math.min(voice.channels, Mem.readUint32(at + 8) ?? 0);
        if (enabled) engine.graph.levels(voice, peaks, rms, voice.rate);
        [peaks, rms].forEach((levels, i) => {
            const out = Mem.readUint32(at + i * 4) ?? 0;
            if (out) for (let c = 0; c < count; c++) Mem.writeFloat32(out + c * 4, levels[c]!);
        });
    }

    private installEffect(): void {
        const meter = (address: number): VolumeMeter | null => {
            const object = SystemResourceProvider.getInstance().getComObjectByAddress(address >>> 0);
            return object instanceof VolumeMeter ? object : null;
        };
        this.exports["IXAPO_QueryInterface"] = (_ctx, mem, args) => {
            const object = meter(args[0]!), out = args[2]! >>> 0;
            if (!object || !isValidAddress(mem, out, 4, "rw")) return E_POINTER;
            return object.queryInterface(readGuidFromMem(mem, args[1]! >>> 0), out, mem);
        };
        this.exports["IXAPO_AddRef"] = (_ctx, _mem, args) => meter(args[0]!)?.addRef() ?? 0;
        this.exports["IXAPO_Release"] = (_ctx, _mem, args) => meter(args[0]!)?.release() ?? 0;
    }
}

function writeDeviceDetails(out: number): void {
    const text = (at: number, value: string): void => { for (let i = 0; i < 256; i++) Mem.writeUint16(at + i * 2, i < value.length ? value.charCodeAt(i) : 0); };
    text(out + D.DeviceID, "{0.0.0.00000000}.{b0771e5a-0000-4000-8000-000000000001}");
    text(out + D.DisplayName, "BottleShip Audio Out");
    Mem.writeUint32(out + D.Role, GLOBAL_DEFAULT_DEVICE);
    // WAVEFORMATEXTENSIBLE: 32-bit floats for the left and the right speaker.
    const format = out + D.OutputFormat, align = DEVICE_CHANNELS * 4;
    [0xfffe | DEVICE_CHANNELS << 16, DEVICE_RATE, DEVICE_RATE * align, align | 32 << 16, 22 | 32 << 16, 3, 3, 0x00100000, 0xaa000080, 0x719b3800]
        .forEach((value, i) => Mem.writeUint32(format + i * 4, value >>> 0));
}