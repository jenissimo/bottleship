/**
 * Split engine contracts.
 *
 * One device class runs in two roles over one call stream: the guest-facing FRONT (state and
 * guest-visible effects, no GPU) and the render TWIN (GPU work, no guest-visible effects). The
 * engine records the front's API surface and replays it on the twin; a PROFILE tells it what
 * that surface is for one API. A new API registers a profile here (front side, passed to
 * attachSplit), a screen with the render client (SplitRenderClient.registerScreen) and a twin
 * kind in twin-kinds.ts (render-worker side), all keyed by the same `kind`.
 */

import type { LogCategory } from "../../core/logger";
import type { RemoteGpuLifecycle, SplitQueryChannel, SplitQueryResult, SplitQueryResultTable } from "./remote-state";
import type { SplitReplayStats } from "./replay";

/** 'both' is the single device; 'front' and 'render' are the two halves of a split one. */
export type SplitRole = "both" | "front" | "render";

export type SplitTextureFetch = (texPtr: number, method: string) => Promise<{ data: Uint8Array | null; answer: unknown }>;

export interface SplitPresentedRgba { rgba: Uint8Array; width: number; height: number }

/** One depth-stencil image: `width`/`height` as the guest declared it, `image*` as allocated. */
export interface SplitDepthImage {
    /** "scratch" is the stand-in for a bound surface whose size differs from its color target. */
    kind: "surface" | "texture" | "scratch";
    ptr: number;
    width: number;
    height: number;
    format: GPUTextureFormat;
    imageWidth: number;
    imageHeight: number;
    depth: Float32Array;
    stencil: Uint8Array | null;
}

/** What the engine sets and asks on a device of either role. */
export interface SplitDevice {
    role: SplitRole;
    renderTwin: SplitDevice | null;
    /** On a twin, while it replays a call: the answer the front gave to it. */
    splitFrontResult: unknown;
    /** Methods that are done with their byte arguments when they return. Replay hands those a
     *  view of the record, which the next records overwrite; every other method gets a copy. */
    readonly splitBorrowedBytes?: ReadonlySet<string>;
    /** On a front whose frames come from the render worker: the canvas edge arrives with them. */
    splitFramesRemote: boolean;
    /** Awaited by the front's Present: resolves once few enough frames are in flight. */
    splitPresentGate: (() => Promise<void>) | null;
    /** splitPresentGate's synchronous check: true when Present need not wait for it. */
    splitPresentReady?: (() => boolean) | null;
    /** On a front: the twin's level-0 shadow of a texture once its readbacks settled, and the
     *  last answer `method` gave there. */
    splitFetchTexture: SplitTextureFetch | null;
    /** The render worker's GPUDevice is a remote front's loss source. */
    adoptSplitLossSource(source: RemoteGpuLifecycle): void;
    /** The level-0 CPU shadow of a texture, copied (what splitFetchTexture answers with). */
    copyTextureShadow(texPtr: number): Uint8Array | null;
    readPresentedRgba?(): Promise<SplitPresentedRgba | null>;
    capturePresentedLayer?(): Promise<Blob | null>;
    /** Savestate: the back buffer as the twin rendered it. */
    readSavestateBackbuffer?(): Promise<SplitPresentedRgba | null>;
    /** On a front: readSavestateBackbuffer, answered by the twin once it is current. */
    splitReadSavestateBackbuffer?: (() => Promise<SplitPresentedRgba | null>) | null;
    /** Savestate: the single-sampled depth-stencil images as the twin rendered them. */
    readSavestateDepth?(): Promise<SplitDepthImage[]>;
    splitReadSavestateDepth?: (() => Promise<SplitDepthImage[]>) | null;
    /** Render worker: a shipped batch is replayed, so the queries that ended in it go to the GPU. */
    submitSplitQueries?(): void;
    /** Render worker: query generations this twin resolved since the last call, each once. */
    collectSplitQueryResults?(): SplitQueryResult[];
    splitQueryHostCounters?(): Record<string, unknown> | null;
    /** Render worker: what must settle before this twin replays `method`; null when nothing. */
    splitReplayGate?: ((method: string) => Promise<void> | null) | null;
}

export type SplitArgs = unknown[];

/** Rewrites a call whose arguments point into guest memory into one that carries the bytes.
 *  Runs BEFORE the front executes (lock state it reads is cleared by the call). A large
 *  typed array in the result may be a VIEW of guest memory (unlock captures): it is read only
 *  after the front's call, which must not write the locked range, and is copied into the queue
 *  before the record returns. Null: the call is not recorded. */
export type SplitTransform<F> = (front: F, args: SplitArgs) => [string, SplitArgs] | null;

/** Records one call; `result` is the answer the twin's must match (omitted: none). */
export type SplitEmit = (name: string, args: SplitArgs, result?: unknown) => void;

/** Calls whose effect on the twin is their OUTPUT, known only after the front ran them: the
 *  records `emit`ted here replace the call's own. */
export type SplitPostRecord<F> = (front: F, args: SplitArgs, result: unknown, emit: SplitEmit) => void;

export interface SplitProfile<F extends SplitDevice = SplitDevice> {
    /** The render worker's twin kind for this API (twin-kinds.ts). */
    readonly kind: string;
    readonly logCategory: LogCategory;
    /** API calls that change device state: recorded, then replayed on the twin. Only the API
     *  surface, never internal helpers: an async method's code after an `await` runs outside
     *  the outer call and would record its own internals as fresh calls. */
    readonly recorded: readonly string[];
    /** Queries whose answer lives on the GPU side: brought current, then asked of an
     *  in-process twin (a remote twin cannot answer synchronously). */
    readonly delegated: readonly string[];
    /** Calls after which the twin must be current (the front's answer or the screen needs it). */
    readonly fences: ReadonlySet<string>;
    /** GPU readbacks: fences only when the call started one (returned a Promise). */
    readonly readbackFences: ReadonlySet<string>;
    /** Fences that end a frame: with a render-worker twin the call answers once no more than
     *  presentDepth() frames are in flight — at once when the worker is not behind. A profile
     *  whose device gates its own Present (splitPresentGate) leaves this out. */
    readonly frameFences?: ReadonlySet<string>;
    readonly transforms: Readonly<Partial<Record<string, SplitTransform<F>>>>;
    readonly postRecords: Readonly<Partial<Record<string, SplitPostRecord<F>>>>;
    /** Recorded calls the front also makes from inside another call or a ring drain (a resource
     *  retired by a rebinding): recorded after that call or drained range, so the twin is told
     *  the front's decision instead of deriving it from state only the front has. */
    readonly nestedRecorded?: ReadonlySet<string>;
    /** Recorded calls the twin cannot perform yet: counted and named instead of desynchronizing. */
    readonly unsupported: ReadonlySet<string>;
    /** Getters both roles answer from their own state; equal after a flush. */
    readonly audited: ReadonlyArray<readonly [string, readonly unknown[]]>;
    /** Frames the guest may run ahead of the render worker. */
    presentDepth(): number;
    /** Plain data the render worker's twin kind builds this front's twin from. Its frames land
     *  on the screen the API registered with the render client under `kind`. */
    twinOptions(front: F): Record<string, unknown>;
    /** Wiring a remote front needs beyond the engine's own. */
    attachRemote?(front: F, link: SplitRemoteLink): void;
    /** Around the front applying a drained guest ring range, whose bytes enter the queue right
     *  after: what drainEnd emits reaches the twin ahead of those entries. */
    drainBegin?(front: F): void;
    drainEnd?(front: F, emit: SplitEmit): void;
    /** Bracket queue execution on this worker (the twin's registries, muted API counters). */
    replayBegin?(): void;
    replayEnd?(): void;
}

export interface SplitRemoteLink {
    readonly screen: RemoteTwinScreen;
    /** Bring the twin current: ship everything recorded. */
    flush(): void;
    /** Query boundaries in stream order, answers from the worker's result table. */
    queryChannel(): SplitQueryChannel;
}

/** A remote twin's frames on this worker: imported ImageBitmaps, composited here. */
export interface SplitScreenLayer {
    presentFrame(bitmap: ImageBitmap, meta: unknown): void;
    repaintLastFrame(): void;
    getLastPresentDrawCount(): number | null;
    getStats(): unknown;
}

/** What a remote front asks of its screen, answered here or where the frame was rendered. */
export interface RemoteTwinScreen {
    repaintLastFrame(): void;
    getLastPresentDrawCount(): number | null;
    capturePresentedLayer(): Promise<Blob | null>;
    readPresentedRgba(): Promise<SplitPresentedRgba | null>;
    readSavestateBackbuffer(): Promise<SplitPresentedRgba | null>;
    readSavestateDepth(): Promise<SplitDepthImage[]>;
}

/**
 * The render twins in another worker (render-client.ts). The front ships the queue there
 * instead of executing it; the twins' replay statistics come back asynchronously.
 */
export interface SplitRemote {
    /** Start the twin; returns the emulator-worker side of its screen. */
    createTwin<F extends SplitDevice>(slot: number, profile: SplitProfile<F>, front: F): RemoteTwinScreen;
    fetchTexture(slot: number, texPtr: number, method: string): Promise<{ data: Uint8Array | null; answer: unknown }>;
    /** Hand over queue bytes [0, end), the split record id and the method names numbered so far.
     *  The queue's buffer goes along: `queue` is detached after. */
    ship(queue: Uint8Array, end: number, splitRecordId: number, methodNames: readonly string[]): void;
    /** A buffer of at least `bytes` for the next queue, contents undefined. */
    queueBuffer(bytes: number): ArrayBuffer;
    replayStats(reset: boolean): SplitReplayStats | null;
    waitForBacklog(depth: number): Promise<void>;
    /** The frame just shipped is in flight; true when no more than `depth` are, so the
     *  guest goes on without waiting. Called once per frame, right after its ship. */
    presentBacklogWithin(depth: number): boolean;
    /** After presentBacklogWithin said no: resolves once no more than `depth` are in flight. */
    waitForPresentBacklog(depth: number): Promise<void>;
    /** Query generations the worker resolved, answered from here by the guest's polls. */
    readonly queryResults: SplitQueryResultTable;
    /** The worker's GPUDevice: the loss source of every front it renders for. */
    readonly gpuLifecycle: RemoteGpuLifecycle;
    timestampQuerySupported(): boolean;
    occlusionQuerySupported?(): boolean;
}

/** The dispatcher's WBUF queue, as the stream uses it. */
export interface SplitDispatcher {
    registerQueuePayloadHandler(handler: (mem8: Uint8Array, mem32: Uint32Array, ptr: number) => void): number;
    enqueuePayloadById(id: number, h0: number, h1: number, h2: number, h3: number,
        src: Uint8Array, srcOffset: number, byteCount: number, tail?: Uint8Array | null): boolean;
    executeWbufQueue(): void;
    /** Bytes queued and not executed or shipped yet. */
    queuedWbufBytes(): number;
    setWbufSplitClient(client: import("../../core/thunking/thunk-dispatcher").WbufSplitClient | null): void;
}
