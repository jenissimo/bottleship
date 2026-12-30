/**
 * FilterGraphObject — COM object implementing IGraphBuilder, IMediaControl, IMediaEvent, etc.
 *
 * Uses sub-object pattern: QI for different IIDs returns separate guest memory pointers
 * with different VTable layouts, all mapping to the same FilterGraphObject handle.
 */

import { parseSmfSong } from "../../core/audio/smf-events";
import { BaseComObject, type ComBaseState } from "../../core/com/base-com-object";
import { CaptureRefusal, objectCodecs } from "../../savestate/object-codecs";
import { renderMidiWave } from "./midi-wave";
import { SystemResourceProvider } from "../../core/resources/system-resource-provider";
import { allocateComObject } from "../../core/com/com-memory";
import { Logger, LogCategory } from "../../core/logger";
import { System } from "../../core/system";
import { TimerKind } from "../../core/scheduler/types";
import { setTimerHandler } from "../../core/scheduler/timer-wheel";
import { TimeService } from "../../runtime/time";
import { EncodedAudioSession } from "../../core/audio/encoded-audio-session";
import { videoEngine } from "../../../video/video-engine";
import { VideoFrameViews } from "../../video/video-routing-types";
import {
    IID_IGraphBuilder,
    IID_IMediaControl,
    IID_IMediaPosition,
    IID_IMediaEvent,
    IID_IMediaEventEx,
    IID_IMediaSeeking,
    IID_IVideoWindow,
    IID_IBasicAudio,
    IID_IBasicVideo,
    IID_IFilterGraph,
    IID_IMediaFilter,
    IID_IPersist,
    TIME_FORMAT_MEDIA_TIME,
    S_OK,
    E_NOINTERFACE,
    EC_COMPLETE,
    FilterState,
} from "./constants";

/** One entry of the graph's event queue (IMediaEvent::GetEvent out-params). */
export type MediaEvent = { code: number; param1: number; param2: number };

interface FilterGraphState {
    base: ComBaseState;
    state: FilterState;
    video: [width: number, height: number, fps: number, frameCount: number];
    audio: {
        bytes: string | null;
        /** The MIDI file; the wave rendered from it is rendered again instead of being saved. */
        midi?: string;
        name?: string;
        mime: string;
        sampleRate: number;
        duration: number;
        position: number;
        stop: number;
        preroll: number;
        rate: number;
        volume: number;
        balance: number;
    };
    seekFormat: string;
    interfaces: Array<[iid: string, address: number]>;
    notify: [hwnd: number, message: number, instanceData: number];
    owner: number;
    notified: boolean;
    complete: boolean;
    events: MediaEvent[];
}

setTimerHandler(TimerKind.QUARTZ_VIDEO, (handle, _arg, wheelId) => {
    const graph = SystemResourceProvider.getInstance().getComObject(handle);
    if (graph instanceof FilterGraphObject) graph.onPlaybackTimer(wheelId);
});

export class FilterGraphObject extends BaseComObject {
    state: FilterState = FilterState.STOPPED;

    // Video engine session
    engineHandle: number = 0;
    videoWidth: number = 0;
    videoHeight: number = 0;
    videoFps: number = 0;
    videoFrameCount: number = 0;
    private frameDecodeCount = 0;
    private videoRoutingOpen = false;

    private readonly audio = new EncodedAudioSession();
    midiSource: Uint8Array | null = null;
    private renderVersion = 0;
    audioStopTime: number = 0;
    audioPrerollTime: number = 0;
    audioVolume: number = 0; // DirectShow centibels, 0 = full volume
    audioBalance: number = 0; // DirectShow balance, -10000..10000

    // IMediaSeeking time format. We only honour MEDIA_TIME (100ns) and FRAME; everything
    // is computed internally in seconds and converted on the boundary.
    seekTimeFormat: string = TIME_FORMAT_MEDIA_TIME;

    // Sub-object addresses: IID -> guest memory address
    subObjects: Map<string, number> = new Map();

    // IMediaEventEx::SetNotifyWindow registration
    notifyHwnd: number = 0;
    notifyMsg: number = 0;
    notifyInstanceData: number = 0;

    /** IVideoWindow::put_Owner — HWND the VMR/video renderer reparents into. */
    videoOwnerHwnd: number = 0;
    /** Set once EC_COMPLETE has been posted; reset by RenderFile for graph reuse. */
    completionNotified = false;

    // DirectShow event queue. GetEvent POPS — an event is delivered exactly once and the
    // queue then runs dry (E_ABORT), which is how a drain loop terminates. Re-answering a
    // sticky "graph is completed" state instead spins such a loop forever (GTA III's intro
    // handler drains until GetEvent fails).
    private eventQueue: MediaEvent[] = [];
    /** Guards EC_COMPLETE against being queued twice for one RenderFile. */
    private completionEventRaised = false;

    // Playback timer — TimerWheel id, 0 = none scheduled (TimerWheel ids start at 1).
    private playbackTimer: number = 0;
    private frameInterval = 0;
    private nextFrameDeadline = 0;
    private completionResolvers: Array<() => void> = [];

    constructor(vtableAddress: number) {
        super(IID_IGraphBuilder, vtableAddress);
    }

    static registerSavestateCodec(): void {
        objectCodecs.add<FilterGraphObject>({
            tag: "quartz-filter-graph-v1",
            matches: (value): value is FilterGraphObject => value instanceof FilterGraphObject,
            capture: (graph, _ref, blob): FilterGraphState => {
                if (graph.completionResolvers.length > 0) throw new CaptureRefusal("quartz: a thread waits for the end of the media");
                // A finished movie is only its length and its events; its decoder is not needed again.
                if (graph.playbackTimer !== 0 || (graph.engineHandle > 0 && graph.state !== FilterState.COMPLETED)) {
                    throw new CaptureRefusal("quartz: a movie is open");
                }
                const audio = graph.audio.capture();
                return {
                    base: BaseComObject.captureComBase(graph),
                    state: graph.state,
                    video: [graph.videoWidth, graph.videoHeight, graph.videoFps, graph.videoFrameCount],
                    audio: {
                        bytes: audio.bytes && !graph.midiSource ? blob(audio.bytes.slice()) : null,
                        ...(graph.midiSource && { midi: blob(graph.midiSource.slice()) }),
                        ...(audio.name !== undefined && { name: audio.name }),
                        mime: audio.mimeType, sampleRate: audio.sampleRate, duration: audio.duration, position: audio.position,
                        stop: graph.audioStopTime, preroll: graph.audioPrerollTime, rate: audio.rate,
                        volume: graph.audioVolume, balance: graph.audioBalance,
                    },
                    seekFormat: graph.seekTimeFormat,
                    interfaces: [...graph.subObjects],
                    notify: [graph.notifyHwnd, graph.notifyMsg, graph.notifyInstanceData],
                    owner: graph.videoOwnerHwnd,
                    notified: graph.completionNotified,
                    complete: graph.completionEventRaised,
                    events: graph.eventQueue.map(event => ({ ...event })),
                };
            },
            restore: (saved: FilterGraphState, io) => {
                const graph = BaseComObject.restoreComBase(() => new FilterGraphObject(saved.base.vtable), saved.base);
                const { audio } = saved;
                graph.state = saved.state;
                [graph.videoWidth, graph.videoHeight, graph.videoFps, graph.videoFrameCount] = saved.video;
                graph.audio.restore({
                    bytes: audio.bytes === null ? null : io.blob(audio.bytes),
                    mimeType: audio.mime, sampleRate: audio.sampleRate, duration: audio.duration,
                    position: audio.position, rate: audio.rate,
                    volume: graph.centibelToLinear(audio.volume), pan: audio.balance / 10000,
                }, { api: "DirectShow", name: audio.name });
                graph.midiSource = audio.midi === undefined ? null : io.blob(audio.midi);
                graph.audioStopTime = audio.stop;
                graph.audioPrerollTime = audio.preroll;
                graph.audioVolume = audio.volume;
                graph.audioBalance = audio.balance;
                graph.seekTimeFormat = saved.seekFormat;
                graph.subObjects = new Map(saved.interfaces);
                [graph.notifyHwnd, graph.notifyMsg, graph.notifyInstanceData] = saved.notify;
                graph.videoOwnerHwnd = saved.owner;
                graph.completionNotified = saved.notified;
                graph.completionEventRaised = saved.complete;
                graph.eventQueue = saved.events.map(event => ({ ...event }));
                return graph;
            },
        });
    }

    /** The part of a restore that needs the host: renders a MIDI file again and goes on playing. */
    async resumeAfterRestore(): Promise<void> {
        if (this.midiSource) {
            const song = parseSmfSong(this.midiSource);
            const wave = song && await renderMidiWave(song);
            if (!wave) throw new Error("quartz: the MIDI file of the save could not be rendered");
            this.audio.bytes = wave.bytes;
            this.audio.sampleRate = wave.sampleRate;
        }
        if (this.audioBytes && this.state === FilterState.RUNNING) this.startPlayback();
    }

    get audioBytes(): Uint8Array | null {
        return this.audio.bytes;
    }

    get audioSampleRate(): number {
        return this.audio.sampleRate;
    }

    get audioDuration(): number {
        return this.audio.duration;
    }

    get audioRate(): number {
        return this.audio.rate;
    }

    /**
     * Override QueryInterface to return different guest pointers for different interfaces.
     * Each interface needs its own VTable, so we allocate separate COM objects.
     */
    queryInterface(riid: string, ppvObject: number, memory: Uint8Array): number {
        if (ppvObject === 0 || ppvObject + 4 > memory.length) {
            return 0x80004003; // E_POINTER
        }

        const view = new DataView(memory.buffer, memory.byteOffset, memory.byteLength);
        const normalizedRiid = riid.replace(/[{}]/g, "").toLowerCase();
        const normalizedIUnknown = "00000000-0000-0000-c000-000000000046";

        // IUnknown or IGraphBuilder or IFilterGraph → return primary address
        if (normalizedRiid === normalizedIUnknown ||
            normalizedRiid === IID_IGraphBuilder ||
            normalizedRiid === IID_IFilterGraph ||
            normalizedRiid === IID_IMediaFilter ||
            normalizedRiid === IID_IPersist) {
            this.addRef();
            const address = SystemResourceProvider.getInstance().getAddressForHandle(this.handle);
            if (address === null) {
                view.setUint32(ppvObject, 0, true);
                return 0x80004005;
            }
            view.setUint32(ppvObject, address >>> 0, true);
            Logger.log(LogCategory.COM, `[Quartz] QI ${riid} -> primary 0x${address.toString(16)}`);
            return S_OK;
        }

        // Check known sub-interfaces
        const supportedIIDs = [
            IID_IMediaControl,
            IID_IMediaPosition,
            IID_IMediaEvent,
            IID_IMediaEventEx,
            IID_IMediaSeeking,
            IID_IVideoWindow,
            IID_IBasicAudio,
            IID_IBasicVideo,
        ];

        if (!supportedIIDs.includes(normalizedRiid)) {
            Logger.warn(LogCategory.COM, `[Quartz] QI ${riid} -> E_NOINTERFACE`);
            view.setUint32(ppvObject, 0, true);
            return E_NOINTERFACE;
        }

        // Check if we already allocated a sub-object for this IID
        let subAddr = this.subObjects.get(normalizedRiid);
        if (subAddr !== undefined) {
            this.addRef();
            view.setUint32(ppvObject, subAddr >>> 0, true);
            Logger.log(LogCategory.COM, `[Quartz] QI ${riid} -> cached sub-object 0x${subAddr.toString(16)}`);
            return S_OK;
        }

        // Allocate a new sub-object with the appropriate VTable
        const quartzModule = System.getInstance().process?.modules.get("quartz") as any;
        if (!quartzModule?.vtables) {
            Logger.error(LogCategory.COM, `[Quartz] QI ${riid}: quartz module not found`);
            view.setUint32(ppvObject, 0, true);
            return E_NOINTERFACE;
        }

        // Map IID to VTable name
        let vtableName: string;
        if (normalizedRiid === IID_IMediaControl) vtableName = "IMediaControl";
        else if (normalizedRiid === IID_IMediaPosition) vtableName = "IMediaPosition";
        // IMediaEventEx is a strict superset of IMediaEvent — always hand out the Ex
        // vtable so SetNotifyWindow (slot 13, +0x34) exists past IMediaEvent's 13 slots.
        else if (normalizedRiid === IID_IMediaEvent || normalizedRiid === IID_IMediaEventEx) vtableName = "IMediaEventEx";
        else if (normalizedRiid === IID_IBasicVideo) vtableName = "IBasicVideo";
        else if (normalizedRiid === IID_IMediaSeeking) vtableName = "IMediaSeeking";
        else if (normalizedRiid === IID_IVideoWindow) vtableName = "IVideoWindow";
        else if (normalizedRiid === IID_IBasicAudio) vtableName = "IBasicAudio";
        else {
            view.setUint32(ppvObject, 0, true);
            return E_NOINTERFACE;
        }

        const vtableInfo = quartzModule.vtables[vtableName];
        if (!vtableInfo) {
            Logger.error(LogCategory.COM, `[Quartz] QI: VTable ${vtableName} not found`);
            view.setUint32(ppvObject, 0, true);
            return E_NOINTERFACE;
        }

        // Allocate a new COM object in guest memory with this VTable
        const process = System.getInstance().process!;
        subAddr = allocateComObject(process.memory, memory, vtableInfo.address);

        // Map the new address to the same handle so thunks find this FilterGraphObject
        SystemResourceProvider.getInstance().mapAddressToHandle(subAddr, this.handle);

        // Cache for future QI calls
        this.subObjects.set(normalizedRiid, subAddr);
        // IMediaEventEx also returns IMediaEvent sub-object
        if (normalizedRiid === IID_IMediaEventEx) {
            this.subObjects.set(IID_IMediaEvent, subAddr);
        }

        this.addRef();
        view.setUint32(ppvObject, subAddr >>> 0, true);
        Logger.verbose(LogCategory.COM, `[Quartz] QI ${riid} -> new sub-object 0x${subAddr.toString(16)} vtable=${vtableName}`);
        return S_OK;
    }

    prepareVideoSession(
        handle: number,
        width: number,
        height: number,
        fps: number,
        frameCount: number,
    ): void {
        this.engineHandle = handle;
        this.videoWidth = width;
        this.videoHeight = height;
        this.videoFps = fps;
        this.videoFrameCount = frameCount;
        this.frameDecodeCount = 0;
        this.openVideoRouting();
    }

    resetForRender(): number {
        this.stopPlayback();
        this.closeVideoRouting();
        if (this.engineHandle > 0) {
            try {
                videoEngine.close(this.engineHandle);
            } catch {}
        }
        this.engineHandle = 0;
        this.videoWidth = 0;
        this.videoHeight = 0;
        this.videoFps = 0;
        this.videoFrameCount = 0;
        this.frameDecodeCount = 0;
        this.audio.close();
        this.midiSource = null;
        this.audioStopTime = 0;
        this.audioPrerollTime = 0;
        this.seekTimeFormat = TIME_FORMAT_MEDIA_TIME;
        this.completionNotified = false;
        this.completionEventRaised = false;
        this.eventQueue.length = 0;
        this.videoOwnerHwnd = 0;
        this.state = FilterState.STOPPED;
        return ++this.renderVersion;
    }

    /** Post WM_PAINT to the video owner so WaitMessage/GetMessage loops repaint. */
    private notifyVideoPaint(): void {
        const hwnd = this.videoOwnerHwnd || this.notifyHwnd;
        if (!hwnd) return;
        System.getInstance().windowManager.postMessage(hwnd, 0x000F /* WM_PAINT */, 0, 0);
    }

    stillRendering(version: number): boolean {
        return version === this.renderVersion;
    }

    prepareAudio(bytes: Uint8Array, mimeType: string, sampleRate: number, duration: number, file?: string): void {
        this.audio.open(bytes, { mimeType, sampleRate, duration }, { api: "DirectShow", name: file });
        this.audioStopTime = this.audioDuration;
        this.audioPrerollTime = 0;
        this.state = FilterState.STOPPED;
    }

    setAudioVolume(volumeCentibels: number): void {
        this.audioVolume = Math.max(-10000, Math.min(0, volumeCentibels | 0));
        this.audio.update({ volume: this.centibelToLinear(this.audioVolume) });
    }

    setAudioBalance(balance: number): void {
        this.audioBalance = Math.max(-10000, Math.min(10000, balance | 0));
        this.audio.update({ pan: this.audioBalance / 10000 });
    }

    setAudioRate(rate: number): void {
        if (!Number.isFinite(rate) || rate <= 0) rate = 1;
        this.audio.update({ rate: Math.max(0.01, Math.min(16, rate)) });
    }

    seekAudio(seconds: number): void {
        this.audio.seek(seconds);
    }

    /**
     * Total media length in seconds, used by both IMediaPosition (REFTIME) and
     * IMediaSeeking (REFERENCE_TIME). Audio sessions know their duration; video is
     * frameCount/fps.
     */
    getMediaDurationSeconds(): number {
        if (this.audioBytes) return this.audioDuration;
        return this.videoFps > 0 ? this.videoFrameCount / this.videoFps : 0;
    }

    /**
     * Current play position in seconds — the value IMediaPosition::get_CurrentPosition and
     * IMediaSeeking::GetCurrentPosition report. DirectShow drives this off the graph's
     * reference clock, and games commonly play a clip with `Run()` then spin
     * `while (get_CurrentPosition() < get_Duration()) { PumpMessages(); Sleep(); }` to wait
     * for end-of-stream. It therefore MUST advance and REACH the media duration when
     * playback finishes — a video session that always reported 0 (the old behavior) wedges
     * such a loop forever (Max Payne's intro: black-screen hang, never reaches the menu).
     *
     * Audio-only session: the host AudioEngine clock (pinned to duration once COMPLETED).
     * Video session: the clip's own audio track is the reference clock, so ride it clamped
     * to duration; fall back to decoded-frame progress for a silent video; and once the
     * graph reaches COMPLETED, return the full duration so the wait definitively terminates.
     */
    getMediaPositionSeconds(): number {
        if (this.audioBytes) {
            return this.state === FilterState.COMPLETED
                ? this.getMediaDurationSeconds()
                : this.audio.position;
        }
        if (this.engineHandle > 0) {
            const dur = this.getMediaDurationSeconds();
            if (this.state === FilterState.COMPLETED) return dur;
            const audioClk = videoEngine.getAudioClockSeconds(this.engineHandle);
            if (audioClk >= 0) return dur > 0 ? Math.min(audioClk, dur) : audioClk;
            return this.videoFps > 0 ? this.frameDecodeCount / this.videoFps : 0;
        }
        return this.state === FilterState.COMPLETED ? this.getMediaDurationSeconds() : 0;
    }

    /** Seek to an absolute position in seconds (audio only; video is a no-op). */
    seekMediaSeconds(seconds: number): void {
        if (this.audioBytes) this.audio.seek(seconds);
    }

    handleAudioStarted(id: number): void {
        if (this.audio.handleStarted(id)) Logger.log(LogCategory.COM, `[Quartz] audio started id=${id}`);
    }

    handleAudioEnded(id: number): void {
        if (!this.audio.handleEnded(id)) return;
        this.markCompleted();
        Logger.log(LogCategory.COM, `[Quartz] audio ended id=${id}`);
    }

    handleAudioError(id: number, error: string): void {
        if (!this.audio.handleError(id)) return;
        Logger.warn(LogCategory.COM, `[Quartz] audio error id=${id}: ${error}`);
        this.markCompleted();
    }

    handleAudioPosition(id: number, positionFrames: number): void {
        this.audio.handlePosition(id, positionFrames);
    }

    /**
     * IMediaEventEx::SetNotifyWindow — register or clear the completion notify target.
     * hwnd=NULL clears the window (lMsg/lInstanceData ignored per DirectShow).
     */
    setNotifyWindow(hwnd: number, msg: number, instanceData: number): void {
        const prevHwnd = this.notifyHwnd;
        if (hwnd === 0) {
            this.notifyHwnd = 0;
            this.notifyMsg = 0;
            this.notifyInstanceData = 0;
            if (prevHwnd !== 0) {
                Logger.verbose(LogCategory.COM,
                    `[Quartz] SetNotifyWindow: cleared notify (was hwnd=0x${prevHwnd.toString(16)})`);
            }
            return;
        }

        this.notifyHwnd = hwnd >>> 0;
        this.notifyMsg = msg >>> 0;
        this.notifyInstanceData = instanceData | 0;
        Logger.log(LogCategory.COM,
            `[Quartz] SetNotifyWindow(hwnd=0x${this.notifyHwnd.toString(16)}, ` +
            `msg=0x${this.notifyMsg.toString(16)}, data=0x${(this.notifyInstanceData >>> 0).toString(16)})`);

        // Graph may already be COMPLETED (skipVideo / instant EOF) — deliver pending EC_COMPLETE.
        this.postCompletionNotify();
    }

    /**
     * The graph reached end-of-stream. Idempotent: EC_COMPLETE is queued once per
     * RenderFile, so a drain loop sees it exactly once and then hits an empty queue.
     */
    markCompleted(): void {
        const wasCompleted = this.state === FilterState.COMPLETED;
        this.state = FilterState.COMPLETED;
        if (!wasCompleted) this.resolveWaiters();
        if (!this.completionEventRaised) {
            this.completionEventRaised = true;
            this.eventQueue.push({ code: EC_COMPLETE, param1: 0, param2: 0 });
        }
        this.postCompletionNotify();
    }

    /** IMediaEvent::GetEvent — pop the oldest queued event, or null when the queue is dry. */
    dequeueEvent(): MediaEvent | null {
        return this.eventQueue.shift() ?? null;
    }

    /**
     * Post the EC_COMPLETE notification to the window registered via SetNotifyWindow.
     * Followed by a WM_NULL: game loops commonly check their "video done" flag only
     * after GetMessage returns, and the flag is set while dispatching the notify —
     * without a trailing message the loop re-blocks in GetMessage forever (Blade of
     * Darkness boot hang).
     */
    postCompletionNotify(): void {
        if (this.completionNotified || !this.notifyHwnd || !this.notifyMsg) return;
        if (this.state !== FilterState.COMPLETED) return;
        this.completionNotified = true;
        const system = System.getInstance();
        system.windowManager.postMessage(this.notifyHwnd, this.notifyMsg, 0, this.notifyInstanceData);
        system.windowManager.postMessage(this.notifyHwnd, 0 /* WM_NULL */, 0, 0);
        system.scheduler.wakeMessageWaiters();
        Logger.log(LogCategory.COM,
            `[Quartz] posted EC_COMPLETE notify msg=0x${this.notifyMsg.toString(16)} ` +
            `hwnd=0x${this.notifyHwnd.toString(16)}`);
    }

    /**
     * Start video playback loop.
     */
    startPlayback(): void {
        if (this.audioBytes) {
            // A rendered MIDI is a long PCM image: stream it, so that it starts at the seek target.
            this.audio.play({ stream: this.midiSource !== null });
            this.state = FilterState.RUNNING;
            Logger.log(LogCategory.COM, `[Quartz] audio play bytes=${this.audioBytes.byteLength} rate=${this.audioRate}`);
            return;
        }

        if (this.state === FilterState.RUNNING) return;
        if (this.state === FilterState.COMPLETED) {
            // Already done (e.g. skipVideo completed RenderFile instantly) — Run() on a
            // completed graph must still surface EC_COMPLETE to both event channels.
            this.markCompleted();
            return;
        }
        this.state = FilterState.RUNNING;
        this.notifyVideoPaint();

        if (this.engineHandle <= 0) {
            // No valid video — mark completed immediately
            this.markCompleted();
            return;
        }

        // videoEngine imported at module level
        const frameInterval = 1000 / (this.videoFps || 30);
        // Drift-correcting schedule: anchor to a fixed deadline grid (nextFrameDeadline +=
        // frameInterval) rather than re-arming "now + frameInterval" after each frame. The
        // naive form lets per-frame decode/route time (I-frame vs P-frame cost, GC pauses,
        // etc.) accumulate as drift on top of the interval instead of being absorbed by a
        // shorter wait before the next frame — same timer-jitter bug class as the frame
        // pacer's own documented history (Re-Volt/HoMM3 lump-sum compensation jitter).
        //
        // Scheduled via the scheduler's TimerWheel, NOT host setTimeout: a busy-spinning
        // guest thread starves host macrotasks (same class as mss32/timer.ts's Miles AIL
        // timer and the HP Galaxy audio livelock), so a raw setTimeout callback can be
        // delayed arbitrarily long behind guest CPU usage. The wheel is polled in-band
        // with guest execution at every thunk boundary, so it fires even under load.
        this.frameInterval = frameInterval;
        this.nextFrameDeadline = TimeService.getInstance().nowMs() + frameInterval;
        this.decodeFrame();
    }

    onPlaybackTimer(wheelId: number): void {
        if (this.playbackTimer === wheelId) this.decodeFrame();
    }

    private decodeFrame(): void {
        if (this.state !== FilterState.RUNNING) return;

        const ok = videoEngine.doFrame(this.engineHandle);
        if (!ok) {
            this.finishVideoPlayback();
            return;
        }

        this.frameDecodeCount++;
        this.routeDecodedFrame();
        this.notifyVideoPaint();
        videoEngine.nextFrame(this.engineHandle);

        this.nextFrameDeadline += this.frameInterval;
        const now = TimeService.getInstance().nowMs();
        const delay = Math.max(0, this.nextFrameDeadline - now);
        const scheduler = System.getInstance().scheduler;
        if (scheduler) {
            this.playbackTimer = scheduler.timerWheel.add(delay, false, TimerKind.QUARTZ_VIDEO, this.handle, now);
        }
    }

    /**
     * Stop playback.
     */
    stopPlayback(): void {
        this.audio.stop(true);

        if (this.playbackTimer !== 0) {
            System.getInstance().scheduler?.timerWheel.cancel(this.playbackTimer);
            this.playbackTimer = 0;
        }
        if (this.engineHandle > 0) {
            this.closeVideoRouting();
        }
        this.state = FilterState.STOPPED;
    }

    pausePlayback(): void {
        if (this.audio.pause()) {
            this.state = FilterState.PAUSED;
            return;
        }
        if (this.state === FilterState.RUNNING) {
            this.state = FilterState.PAUSED;
        }
    }

    /**
     * Wait until playback completes. Resolves true on completion, false when the
     * timeout expires first; timeoutMs null waits forever, 0 only polls.
     */
    waitForCompletion(timeoutMs: number | null): Promise<boolean> {
        if (this.state === FilterState.COMPLETED) return Promise.resolve(true);
        if (timeoutMs === 0) return Promise.resolve(false);

        return new Promise<boolean>((resolve) => {
            if (timeoutMs === null) {
                this.completionResolvers.push(() => resolve(true));
                return;
            }
            const onComplete = () => {
                clearTimeout(timer);
                resolve(true);
            };
            const timer = setTimeout(() => {
                const idx = this.completionResolvers.indexOf(onComplete);
                if (idx >= 0) this.completionResolvers.splice(idx, 1);
                resolve(false);
            }, timeoutMs);
            this.completionResolvers.push(onComplete);
        });
    }

    private resolveWaiters(): void {
        const resolvers = this.completionResolvers.splice(0);
        for (const r of resolvers) r();
    }

    private centibelToLinear(centibels: number): number {
        if (centibels <= -10000) return 0;
        if (centibels >= 0) return 1;
        return Math.pow(10, centibels / 2000);
    }

    protected destroy(): void {
        this.renderVersion++;
        this.stopPlayback();
        this.resolveWaiters();
        this.closeVideoRouting();

        if (this.engineHandle > 0) {
            try {
                videoEngine.close(this.engineHandle);
            } catch {}
            this.engineHandle = 0;
        }

        Logger.log(LogCategory.COM, `[Quartz] FilterGraphObject destroyed`);
    }

    private buildFrameViews(): VideoFrameViews {
        const pal8 = videoEngine.getFramePal8(this.engineHandle);
        return {
            width: this.videoWidth,
            height: this.videoHeight,
            frameIndex: this.frameDecodeCount,
            frameDurationMs: this.videoFps > 0 ? 1000 / this.videoFps : 66,
            decodedAtMs: performance.now(),
            bgra: videoEngine.getFrameBgra(this.engineHandle),
            rgb565: videoEngine.getFrameRgb565(this.engineHandle),
            pal8Indices: pal8?.indices ?? null,
            paletteBgra: pal8?.palette ?? null,
        };
    }

    private routeDecodedFrame(): void {
        const routing = System.getInstance().videoRouting;
        const guestHandle = this.handle;
        const frame = this.buildFrameViews();
        routing.onFrameDecoded({
            codec: "quartz",
            guestHandle,
            frame,
            hasAppManagedSink: false,
            targetHint: null,
            legacyPrimarySink: null,
            explicitDdrawSink: null,
            explicitGlideSink: null,
        });
        routing.onFrameFinalize({
            codec: "quartz",
            guestHandle,
            hasAppManagedSink: false,
            targetHint: null,
            legacyPrimarySink: null,
            explicitDdrawSink: null,
            explicitGlideSink: null,
        });
    }

    private openVideoRouting(): void {
        if (this.videoRoutingOpen) return;
        System.getInstance().videoRouting.openSession({
            codec: "quartz",
            guestHandle: this.handle,
            width: this.videoWidth,
            height: this.videoHeight,
            fps: this.videoFps,
        });
        this.videoRoutingOpen = true;
    }

    private closeVideoRouting(): void {
        if (!this.videoRoutingOpen) return;
        System.getInstance().videoRouting.closeSession("quartz", this.handle);
        this.videoRoutingOpen = false;
    }

    private finishVideoPlayback(): void {
        this.markCompleted();
        this.closeVideoRouting();
        (self as any).postMessage({ type: "video_end" });
        if (this.playbackTimer !== 0) {
            System.getInstance().scheduler?.timerWheel.cancel(this.playbackTimer);
            this.playbackTimer = 0;
        }
    }
}
