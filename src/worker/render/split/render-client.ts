/**
 * The split engine's render worker, emulator-worker side.
 *
 * Front devices record into the WBUF queue as in the in-process split; at every fence the
 * queue's bytes go here instead of being executed, and the render worker replays them into its
 * own twins on its own GPUDevice — one worker and one device for every API's twins. The worker
 * has no guest memory: everything it needs rides in the stream (payloads, recorded calls) or in
 * the handler table sent alongside.
 */

import type { RemoteTwinScreen, SplitDepthImage, SplitDevice, SplitProfile, SplitRemote, SplitScreenLayer } from "./types";
import type { WebGPUBackend } from "../../backends/webgpu/webgpu-backend";
import { System } from "../../core/system";
import { gammaService } from "../../core/gamma-service";
import type { SplitReplayStats } from "./replay";
import { Logger, type LogCategory } from "../../core/logger";
import { EmulatorConfig } from "../../core/emulator-config-manager";
import { recordGpuError, type GpuErrorKind } from "../../core/gpu-error-log";
import { pipelineLibrary } from "../../backends/webgpu/shared/pipeline-library";
import { hostStall } from "../../runtime/host-stall";
import { PictureWaits, type FinishedPicture, type PictureBell } from "./picture-bell";
import {
    RemoteGpuLifecycle, SplitQueryResultTable, type RemoteGpuStatus, type SplitQueryResult,
} from "./remote-state";

export interface RenderHandlerSource {
    getWbufHandlerGeneration(): number;
    describeTransportSafeHandlers(): { generation: number; entries: Array<[number, string, number]> };
}

/** Who starts the render worker: its twin kind is loaded before the worker reports ready, and
 *  its name and log category label the worker's own messages. */
export interface SplitRenderClientOwner {
    kind: string;
    label: string;
    logCategory: LogCategory;
    packetOnly?: boolean;
}

/** Every primitive `__flag` on the worker's globalThis: the render worker's own switches must
 *  read what this worker's do, or an A/B measures one arm on one side only. */
function snapshotFlags(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(globalThis)) {
        if (!key.startsWith("__")) continue;
        const v = (globalThis as Record<string, unknown>)[key];
        if (v === null || typeof v === "boolean" || typeof v === "number" || typeof v === "string") out[key] = v;
    }
    return out;
}

export interface RenderWorkerCounters {
    batches: number;
    bytes: number;
    retiredBatch: number;
    maxInFlight: number;
    /** Most Present-bearing batches unretired as a Present let the guest go (<= depth). */
    maxPresentsInFlight: number;
    backpressureWaits: number;
    /** Queues started in a buffer the worker handed back (no fresh allocation). */
    recycledBatches: number;
}

const SPLIT_POOL_BUFFERS = 8;
/** Room for an early ship (64 KB queued) plus the ring drain that crossed it. */
const SPLIT_QUEUE_BUFFER_BYTES = 128 * 1024;

/**
 * A buffer of at least `bytes` for the queue. A batch ships by transfer and takes the queue's
 * buffer along, so the next queue starts in one the worker returned with an earlier batch when
 * one is large enough, else in a new one. A buffer that is too small waits for a smaller
 * request; beyond SPLIT_POOL_BUFFERS the smallest goes. `recycle` off always allocates.
 */
export function takeSplitQueueBuffer(pool: ArrayBuffer[], bytes: number, recycle: boolean,
    counters: { recycledBatches: number }): ArrayBuffer {
    let fit = -1;
    let smallest = 0;
    if (!recycle) pool.length = 0;
    for (let i = 0; i < pool.length; i++) {
        const size = pool[i]!.byteLength;
        if (size >= bytes && (fit < 0 || size < pool[fit]!.byteLength)) fit = i;
        if (size < pool[smallest]!.byteLength) smallest = i;
    }
    if (fit >= 0) {
        counters.recycledBatches++;
        return pool.splice(fit, 1)[0]!;
    }
    if (pool.length >= SPLIT_POOL_BUFFERS) pool.splice(smallest, 1);
    // A multiple of four: the queue is also viewed as dwords.
    return new ArrayBuffer(Math.max(SPLIT_QUEUE_BUFFER_BYTES, (bytes + (bytes >> 2) + 4095) & ~4095));
}

/** Shipped batches that carry a Present and are not retired yet: the frames in flight. */
export class SplitPresentBacklog {
    private readonly serials: number[] = [];

    /** A Present just shipped in batch `batch` (the latest), unless that batch already retired. */
    notePresent(batch: number, retiredBatch: number): void {
        if (batch <= retiredBatch || this.serials[this.serials.length - 1] === batch) return;
        this.serials.push(batch);
    }

    retire(retiredBatch: number): void {
        while (this.serials.length && this.serials[0]! <= retiredBatch) this.serials.shift();
    }

    inFlight(): number { return this.serials.length; }
}

let client: SplitRenderClient | null = null;

/** The one render worker, started by the first split device of any API. */
export function getSplitRenderClient(handlers?: RenderHandlerSource, owner?: SplitRenderClientOwner): SplitRenderClient | null {
    if (!client && handlers && owner && !renderWorkerFailed) client = new SplitRenderClient(handlers, owner);
    return client;
}

/** Set once the render worker failed to come up: every later device stays single. */
let renderWorkerFailed = false;

/**
 * The render client, once its worker holds a GPU device — or null, and the caller keeps a single
 * device. A GPU-less front with no twin would present nothing and report a lost device forever.
 */
export async function acquireSplitRenderClient(handlers: RenderHandlerSource, owner: SplitRenderClientOwner,
    timeoutMs = 10_000): Promise<SplitRenderClient | null> {
    const c = getSplitRenderClient(handlers, owner);
    if (!c) return null;
    if (await c.whenReady(timeoutMs)) return c;
    renderWorkerFailed = true;
    client = null;
    c.terminate();
    Logger.warn(owner.logCategory, `[split] render worker unavailable (${c.lastError ?? "timeout"}); ${owner.label} stays on one device`);
    return null;
}

export class SplitRenderClient implements SplitRemote {
    private readonly worker: Worker;
    private sentHandlerGeneration = -1;
    private sentMethodCount = 0;
    private batch = 0;
    private lastStats: SplitReplayStats | null = null;
    private readonly pending = new Map<number, (value: unknown) => void>();
    private readonly retireWaiters: Array<() => void> = [];
    private readonly screens = new Map<number, SplitScreenLayer>();
    /** Per profile kind: where that API's remote frames are composited on this worker. */
    private readonly screenFactories = new Map<string, (front: never) => SplitScreenLayer>();
    /** Frames that arrived for a slot with no screen (closed unshown). */
    orphanFrames = 0;
    private nextRequest = 1;
    private targetWidth = 0;
    private targetHeight = 0;
    private targetQuality: unknown = null;
    readonly counters: RenderWorkerCounters = {
        batches: 0, bytes: 0, retiredBatch: 0, maxInFlight: 0, maxPresentsInFlight: 0, backpressureWaits: 0, recycledBatches: 0,
    };
    private readonly presents = new SplitPresentBacklog();
    /** Batch buffers the worker returned on `retired`, for the next queues to fill. */
    private readonly returnedBuffers: ArrayBuffer[] = [];
    lastError: string | null = null;
    readonly queryResults = new SplitQueryResultTable();
    readonly gpuLifecycle = new RemoteGpuLifecycle();
    /** The worker device's timestamp-query feature, once it reported in. */
    private workerTimestampQuery: boolean | null = null;
    private readyState: boolean | null = null;
    private readonly readyWaiters: Array<(ok: boolean) => void> = [];
    private readonly log: LogCategory;
    private readonly label: string;

    constructor(private readonly handlers: RenderHandlerSource, owner: SplitRenderClientOwner) {
        this.log = owner.logCategory;
        this.label = owner.label;
        this.worker = new Worker(new URL("./render-worker.ts", import.meta.url), { type: "module", name: "split-render" });
        this.worker.onmessage = (e: MessageEvent) => this.onMessage(e.data);
        this.worker.onerror = (e: ErrorEvent) => {
            this.lastError = `${e.message} @ ${e.filename}:${e.lineno}`;
            Logger.error(this.log, `[split] render worker error: ${this.lastError}`);
            this.settleReady(false);
        };
        const webgl2 = System.getInstance().services.render.getBackend()?.kind === "webgl2";
        this.worker.postMessage({ type: "init", webgl2, flags: snapshotFlags(), kinds: owner.packetOnly ? [] : [owner.kind] });
        this.syncPipelineLibrary();
    }

    /** The title whose pipelines the worker's device should build ahead: this worker's own. */
    private sentLibraryTitle: string | null = null;

    private syncPipelineLibrary(): void {
        if (pipelineLibrary.title === this.sentLibraryTitle) return;
        const gameId = this.sentLibraryTitle = pipelineLibrary.title;
        this.worker.postMessage({ type: "pipelineLibrary", gameId });
        void pipelineLibrary.bundled.then((log) => {
            if (log && this.sentLibraryTitle === gameId) this.worker.postMessage({ type: "bundledPipelines", log });
        });
    }

    /** True once the worker reported a live GPU device; false on an init failure or timeout. */
    whenReady(timeoutMs: number): Promise<boolean> {
        if (this.readyState !== null) return Promise.resolve(this.readyState);
        return new Promise((resolve) => {
            const timer = setTimeout(() => this.settleReady(false), timeoutMs);
            this.readyWaiters.push((ok) => { clearTimeout(timer); resolve(ok); });
        });
    }

    terminate(): void { this.worker.terminate(); }

    private settleReady(ok: boolean): void {
        if (this.readyState !== null) return;
        this.readyState = ok;
        for (const wake of this.readyWaiters.splice(0)) wake(ok);
    }

    /** An API's screen for its fronts' frames, registered before its first twin. */
    registerScreen<F extends SplitDevice>(kind: string, factory: (front: F) => SplitScreenLayer): void {
        this.screenFactories.set(kind, factory as (front: never) => SplitScreenLayer);
    }

    createTwin<F extends SplitDevice>(slot: number, profile: SplitProfile<F>, front: F): RemoteTwinScreen {
        const screen = this.screenFactories.get(profile.kind) as ((front: F) => SplitScreenLayer) | undefined;
        if (!screen) throw new Error(`[split] no screen registered for ${profile.kind}`);
        this.syncPipelineLibrary();
        this.worker.postMessage({ type: "twin", slot, kind: profile.kind, options: profile.twinOptions(front) });
        const layer = screen(front);
        this.screens.set(slot, layer);
        return {
            repaintLastFrame: () => layer.repaintLastFrame(),
            getLastPresentDrawCount: () => layer.getLastPresentDrawCount(),
            capturePresentedLayer: async () => {
                const png = await this.request("capture", { slot }) as Uint8Array | null;
                return png && png.length ? new Blob([png.slice()], { type: "image/png" }) : null;
            },
            readPresentedRgba: async () =>
                await this.request("presentedRgba", { slot }) as { rgba: Uint8Array; width: number; height: number } | null,
            readSavestateBackbuffer: async () => {
                const reply = await this.request("savestateBackbuffer", { slot }) as {
                    backbuffer?: { rgba: Uint8Array; width: number; height: number } | null;
                    error?: string;
                } | null;
                if (reply?.backbuffer === undefined) throw new Error(reply?.error ?? "the render twin did not respond");
                return reply.backbuffer;
            },
            readSavestateDepth: async () => {
                const reply = await this.request("savestateDepth", { slot }) as {
                    depth?: SplitDepthImage[];
                    error?: string;
                } | null;
                if (reply?.depth === undefined) throw new Error(reply?.error ?? "the render twin did not respond");
                return reply.depth;
            },
        };
    }

    screenStats(): Record<number, unknown> {
        const out: Record<number, unknown> = {};
        for (const [slot, layer] of this.screens) out[slot] = layer.getStats();
        return out;
    }

    /** Until the worker reports its device, this worker's own answers: both request their
     *  device through the same WebGPUBackend code from the same adapter. */
    occlusionQuerySupported(): boolean {
        const backend = System.getInstance().services.render.getBackend() as WebGPUBackend | null;
        return backend?.getDevice()?.features.has('float32-blendable' as GPUFeatureName) === true;
    }

    timestampQuerySupported(): boolean {
        if (this.workerTimestampQuery !== null) return this.workerTimestampQuery;
        const backend = System.getInstance().services.render.getBackend() as WebGPUBackend | null;
        return backend?.getDevice()?.features.has("timestamp-query") === true;
    }

    async fetchTexture(slot: number, texPtr: number, method: string): Promise<{ data: Uint8Array | null; answer: unknown }> {
        const reply = await this.request("textureData", { slot, texPtr, method }) as { data?: Uint8Array | null; answer?: unknown } | null;
        return { data: reply?.data ?? null, answer: reply?.answer };
    }

    /** The render worker picks the internal scale from the present target and quality, both
     *  owned here; it gets them again whenever either changes, ahead of the batch they affect. */
    private sentGammaGeneration = 0;

    private syncGammaRamp(): void {
        const generation = gammaService.getGeneration();
        if (generation === this.sentGammaGeneration) return;
        this.worker.postMessage({ type: "gamma", ramp: gammaService.captureRamp() });
        this.sentGammaGeneration = generation;
    }

    private bell: PictureBell | null = null;
    readonly pictureWaits = new PictureWaits();

    /** The bell belongs to the CPU, which another program may replace. `__noPictureBell` is for A/B. */
    private syncPictureBell(): void {
        const cpu = System.getInstance().process?.v86?.cpu as { pictureBell?: PictureBell } | undefined;
        const bell = (globalThis as { __noPictureBell?: boolean }).__noPictureBell ? null : cpu?.pictureBell ?? null;
        if (bell === this.bell) return;
        this.bell = bell;
        this.worker.postMessage({ type: "pictureBell", line: bell?.line ?? null });
    }

    private syncPresentTarget(): void {
        const backend = System.getInstance().services.render.getBackend() as WebGPUBackend | null;
        const size = backend?.getCanvasSize();
        const quality = EmulatorConfig.getInstance().quality;
        if (!size || size.width <= 0 || size.height <= 0) return;
        if (size.width === this.targetWidth && size.height === this.targetHeight && quality === this.targetQuality) return;
        this.targetWidth = size.width;
        this.targetHeight = size.height;
        this.targetQuality = quality;
        this.worker.postMessage({ type: "target", width: size.width, height: size.height, quality });
    }

    ship(queue: Uint8Array, end: number, splitRecordId: number, methodNames: readonly string[]): void {
        this.syncPresentTarget();
        this.syncPictureBell();
        const generation = this.handlers.getWbufHandlerGeneration();
        const table = generation !== this.sentHandlerGeneration ? this.handlers.describeTransportSafeHandlers() : null;
        if (table) this.sentHandlerGeneration = table.generation;
        const bytes = queue.buffer as ArrayBuffer;
        const newNames = methodNames.slice(this.sentMethodCount);
        const methodBase = this.sentMethodCount;
        this.sentMethodCount = methodNames.length;
        const batch = ++this.batch;
        this.counters.batches++;
        this.counters.bytes += end;
        const inFlight = batch - this.counters.retiredBatch;
        if (inFlight > this.counters.maxInFlight) this.counters.maxInFlight = inFlight;
        this.worker.postMessage({
            type: "queue", batch, bytes, end, splitRecordId, methodBase, methodNames: newNames,
            handlers: table?.entries ?? null,
        }, [bytes]);
    }

    queueBuffer(bytes: number): ArrayBuffer {
        const recycle = !(globalThis as { __d3d9SplitNoQueueRecycle?: boolean }).__d3d9SplitNoQueueRecycle;
        return takeSplitQueueBuffer(this.returnedBuffers, bytes, recycle, this.counters);
    }

    /** The last replay statistics the worker reported; a fresh report is requested each call. */
    replayStats(reset: boolean): SplitReplayStats | null {
        void this.request("stats", { reset }).then((s) => { this.lastStats = (s as { replay: SplitReplayStats }).replay; });
        return this.lastStats;
    }

    /** Ask the render worker something; answered in stream order, after everything shipped. */
    request(kind: string, payload: Record<string, unknown> = {}, transfer: Transferable[] = []): Promise<unknown> {
        const id = this.nextRequest++;
        return new Promise((resolve, reject) => {
            this.pending.set(id, resolve);
            try {
                this.worker.postMessage({ type: "request", id, kind, ...payload }, transfer);
            } catch (error) {
                this.pending.delete(id);
                reject(error);
            }
        });
    }

    /**
     * Resolve once no more than `depth` shipped FRAMES are still being replayed. Awaited by the
     * front's Present after it shipped its frame: the guest may run at most `depth` frames ahead
     * of the pixels, and the queue stays bounded when the render worker is the slower side.
     * Counted in Present-bearing batches, not batches: mid-frame ships (query FLUSH, readback
     * fences) would otherwise shrink the window to a fraction of a frame.
     */
    async waitForBacklog(depth: number): Promise<void> {
        await null; // the Present's own batch ships in the same turn, after this was called
        if (!this.presentBacklogWithin(depth)) await this.waitForPresentBacklog(depth);
    }

    presentBacklogWithin(depth: number): boolean {
        this.presents.notePresent(this.batch, this.counters.retiredBatch);
        if (this.presents.inFlight() > depth) return false;
        this.notePresentsInFlight();
        return true;
    }

    waitForPresentBacklog(depth: number): Promise<void> {
        return hostStall.during(this.backlogRetired(depth));
    }

    private async backlogRetired(depth: number): Promise<void> {
        while (this.presents.inFlight() > depth) {
            this.counters.backpressureWaits++;
            await new Promise<void>((resolve) => this.retireWaiters.push(resolve));
        }
        this.notePresentsInFlight();
    }

    /** Taken as the guest is let go: above `depth` only if the gate itself failed. */
    private notePresentsInFlight(): void {
        const frames = this.presents.inFlight();
        if (frames > this.counters.maxPresentsInFlight) this.counters.maxPresentsInFlight = frames;
    }

    /** Submit an API packet in the same order as twin calls. */
    packet(api: string, slot: number, command: unknown, transfer: Transferable[] = []): Promise<unknown> {
        this.syncPresentTarget();
        this.syncPictureBell();
        this.syncPipelineLibrary();
        this.syncGammaRamp();
        return this.request("packet", { api, slot, command }, transfer);
    }

    private applyGpu([status, generation]: [RemoteGpuStatus, number]): void {
        const before = this.gpuLifecycle.status();
        this.gpuLifecycle.apply(status, generation);
        if (before !== status) {
            Logger[status === "ok" ? "log" : "error"](this.log,
                `[split] render worker GPU device ${status} (generation ${generation}): ${this.label} devices follow it`);
        }
    }

    setFlag(name: string, value: unknown): void {
        this.worker.postMessage({ type: "flags", flags: { [name]: value } });
    }

    private onMessage(msg: {
        type: string; id?: number; batch?: number; value?: unknown; message?: string;
        slot?: number; bitmap?: ImageBitmap; meta?: unknown;
        gpuErrors?: Array<[string, string, string, number]>;
        queryResults?: SplitQueryResult[];
        gpu?: [RemoteGpuStatus, number];
        timestampQuery?: boolean;
        bytes?: ArrayBuffer;
        picture?: FinishedPicture;
    }): void {
        if (msg.picture) {
            this.bell?.hear(msg.picture.number);
            this.pictureWaits.note(msg.picture.finishedAt);
        }
        switch (msg.type) {
            case "frame": {
                const layer = this.screens.get(msg.slot ?? -1);
                if (layer && msg.bitmap && msg.meta) layer.presentFrame(msg.bitmap, msg.meta);
                else { this.orphanFrames++; msg.bitmap?.close(); }
                return;
            }
            case "ready":
                this.workerTimestampQuery = msg.timestampQuery === true;
                if (msg.gpu) this.gpuLifecycle.apply(msg.gpu[0], msg.gpu[1]);
                this.settleReady(!msg.gpu || msg.gpu[0] === "ok");
                return;
            case "gpuLifecycle":
                if (msg.gpu) this.applyGpu(msg.gpu);
                return;
            case "queryResults":
                if (msg.queryResults) this.queryResults.accept(msg.queryResults);
                return;
            case "retired":
                this.counters.retiredBatch = msg.batch ?? this.counters.retiredBatch;
                this.presents.retire(this.counters.retiredBatch);
                if (msg.bytes && this.returnedBuffers.length < SPLIT_POOL_BUFFERS) this.returnedBuffers.push(msg.bytes);
                if (msg.gpu) this.applyGpu(msg.gpu);
                if (msg.queryResults) this.queryResults.accept(msg.queryResults);
                if (msg.gpuErrors) {
                    for (const [kind, site, message, count] of msg.gpuErrors) {
                        recordGpuError(kind as GpuErrorKind, `renderWorker:${site}`, message, count);
                    }
                }
                if (this.retireWaiters.length) for (const wake of this.retireWaiters.splice(0)) wake();
                return;
            case "reply": {
                if (msg.gpuErrors) {
                    for (const [kind, site, message, count] of msg.gpuErrors) {
                        recordGpuError(kind as GpuErrorKind, `renderWorker:${site}`, message, count);
                    }
                }
                const resolve = this.pending.get(msg.id!);
                this.pending.delete(msg.id!);
                resolve?.(msg.value);
                return;
            }
            case "error":
                this.lastError = msg.message ?? "unknown";
                // A worker that never got a device renders nothing: that is a lost device.
                if (msg.message?.startsWith("init:")) {
                    this.applyGpu(["unavailable", this.gpuLifecycle.generation()]);
                    this.settleReady(false);
                }
                Logger.error(this.log, `[split] render worker: ${this.lastError}`);
                return;
        }
    }
}
