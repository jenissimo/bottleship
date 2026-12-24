/**
 * WebGPU query-set seam for IDirect3DQuery9.
 *
 * This module deliberately does not own the D3D9 Issue/GetData state machine.  It
 * owns the part that can be made real on WebGPU: lazy query-set allocation, query
 * recording, resolve/readback encoding, and the submission serial at which a result
 * can become visible.  `QueryRecordContract` mirrors the fields query.ts already uses
 * so the device/query layer can adopt this seam without inventing a second lifecycle.
 *
 * The manager never fabricates a GPU measurement.  If a device cannot allocate an
 * occlusion set or lacks timestamp-query, acquire() returns a deterministic fallback
 * handle.  An optional fallback provider may supply the existing CPU-side answer, but
 * the default result is explicitly value-less and therefore cannot be mistaken for a
 * measured sample count or timestamp.
 */

import { d3d9NoteFence, d3d9NoteFenceQueriesServed } from "./d3d9-perf";
import { recordGpuError } from "../../core/gpu-error-log";

export const D3D9_QUERYTYPE_OCCLUSION = 9;
export const D3D9_QUERYTYPE_TIMESTAMP = 10;

export type QueryId = number | string;
export type QueryKind = 'occlusion' | 'timestamp';

/** The subset of QueryRecord consumed by the GPU seam. */
export interface QueryRecordContract {
    type: number;
    begun: boolean;
    issued: boolean;
    issueSerial: number;
}

/** Structural aliases keep the manager unit-testable while accepting real WebGPU objects. */
export interface QueryManagerDevice {
    readonly features?: ReadonlySet<string>;
    /** Native WebGPU device-loss notification. Optional for deterministic unit seams. */
    readonly lost?: Promise<{ reason?: string }>;
    createQuerySet(descriptor: GPUQuerySetDescriptor): GPUQuerySet;
    createBuffer(descriptor: GPUBufferDescriptor): GPUBuffer;
    /** Optional validation-error scope. WebGPU validation errors do not throw. */
    pushErrorScope?: (filter: 'validation' | 'out-of-memory' | 'internal') => void;
    popErrorScope?: () => Promise<{ message?: string } | null>;
}

export interface QueryManagerQueue {
    submit(commandBuffers: GPUCommandBuffer[]): void;
    /** Not consulted: a readback's own mapAsync is its fence (see completeBatch). */
    onSubmittedWorkDone?(): Promise<void>;
}

// @transient(observers are registered once by the render worker at startup and hold no session data)
const batchSettledObservers = new Set<() => void>();

/**
 * Called after EVERY resolve batch settles (values written or failure recorded), on any manager
 * in this realm. A consumer that ships results elsewhere reacts per batch instead of waiting
 * for all in-flight readbacks, which never drain while each frame adds one. Returns the
 * unsubscribe.
 */
export function observeQueryBatchSettled(observer: () => void): () => void {
    batchSettledObservers.add(observer);
    return () => { batchSettledObservers.delete(observer); };
}

export type QueryPassEncoder = Pick<GPURenderPassEncoder, 'beginOcclusionQuery' | 'endOcclusionQuery'>;
export type QueryCommandEncoder = Pick<GPUCommandEncoder,
    'resolveQuerySet' | 'copyBufferToBuffer' | 'finish'> & {
    /** WebGPU exposes this when the timestamp-query feature is enabled; older DOM
     * lib versions omit it from GPUCommandEncoder, so keep the seam structural. */
    writeTimestamp?: (querySet: GPUQuerySet, queryIndex: number) => void;
};

export interface QueryFallbackContext {
    /** Return a caller-owned CPU fallback, or null to expose an explicit no-value fallback. */
    value?: (kind: QueryKind, record: QueryRecordContract) => bigint | null;
}

export interface QueryManagerOptions {
    device: QueryManagerDevice;
    queue: QueryManagerQueue;
    /** Number of slots in each lazily-created query set. */
    querySetCapacity?: number;
    /** Occlusion results are counts the executor makes (occlusion-counters.ts), not the
     *  predicates of a query set: such queries have no slot in one. */
    requireCountedOcclusion?: boolean;
    fallback?: QueryFallbackContext;
}

export type QueryCapability = {
    kind: QueryKind;
    supported: boolean;
    reason?: string;
};

export type QueryHandle = {
    id: QueryId;
    kind: QueryKind;
    mode: 'gpu' | 'fallback';
    index?: number;
    querySet?: GPUQuerySet;
    reason?: string;
};

export type QueryOperationResult =
    | { ok: true; mode: 'gpu'; index: number }
    | { ok: true; mode: 'fallback'; reason: string; value?: bigint }
    | { ok: false; reason: string };

/** Where the executor keeps the counts it made, for the readback copy. */
export interface CountedOcclusionResults {
    buffer(): GPUBuffer;
    offsetOf(id: number): number | undefined;
}

export type QueryReadback =
    | { state: 'pending'; submissionSerial: number }
    /** `sampleScale` is physical samples per guest pixel for the pass the interval was
     *  recorded in — a GPU occlusion result counts SAMPLES, and D3D9's is a guest-pixel
     *  count. `sampleScaleMixed` says the interval spanned passes of different scales, so
     *  the division below is an approximation and the caller may not call it exact. */
    | {
        state: 'ready'; submissionSerial: number; value: bigint;
        sampleScale?: number; sampleScaleMixed?: boolean;
    }
    | { state: 'fallback'; reason: string; value?: bigint }
    | { state: 'unavailable'; reason: string };

type SlotPool = {
    kind: QueryKind;
    querySet: GPUQuerySet;
    capacity: number;
    free: number[];
};

/**
 * Manager-side half of the query lifecycle ledger (query.ts owns the D3D9 half). Every
 * counter here names a query that silently stopped being measured — the failure mode a
 * pixel count cannot express, because a stale or synthesized answer looks exactly like a
 * measured one to the app.
 */
export type QueryManagerCounters = {
    /** Re-arms demoted to fallback because the displaced generation's pool was full. */
    poolExhaustedFallbacks: number;
    /** Queries demoted because their pool or interval cannot fit one render pass. */
    passSplitFallbacks: number;
    /** Generations displaced by a re-arm while their readback was still in flight. */
    displacedGenerations: number;
    /** Displaced generations retired by device loss or manager destruction. */
    displacedLost: number;
};

type RecordState = {
    id: QueryId;
    key: string;
    kind: QueryKind;
    record: QueryRecordContract;
    mode: 'gpu' | 'fallback';
    pool?: SlotPool;
    index?: number;
    reason?: string;
    fallbackValue?: bigint;
    began: boolean;
    precise?: boolean;
    recorded: boolean;
    encoded: boolean;
    submitted: boolean;
    submissionSerial?: number;
    /** BEGIN was encoded in a command buffer that was submitted before END arrived. */
    splitSubmission?: number;
    value?: bigint;
    error?: string;
    releaseRequested: boolean;
    /** Physical samples per guest pixel of the pass BEGIN was recorded in. */
    sampleScale?: number;
    /** BEGIN was re-recorded in a pass of a different scale — the count mixes both. */
    sampleScaleMixed?: boolean;
};

type BatchEntry = {
    state: RecordState;
    byteOffset: number;
};

export type QueryResolveBatch = {
    status: 'encoded' | 'submitted' | 'completed' | 'empty' | 'rejected';
    submissionSerial: number;
    entries: readonly BatchEntry[];
    resolveBuffer?: GPUBuffer;
    readbackBuffer?: GPUBuffer;
    completion: Promise<void>;
    /** Resolve-time validation scope, kept open through queue.submit when possible. */
    validation?: Promise<string | null>;
    finishValidationScope?: () => Promise<string | null>;
    reason?: string;
};

/** WebGPU usage bits are constants in browsers, but keeping literals here makes the seam
 * usable in Bun/unit tests without installing a fake global GPUBufferUsage object. */
export const QUERY_MANAGER_BUFFER_USAGE = {
    MAP_READ: 0x0001,
    COPY_SRC: 0x0004,
    COPY_DST: 0x0008,
    QUERY_RESOLVE: 0x0200,
} as const;

const MAP_MODE_READ = 0x0001;
const RESULT_BYTES = 8;
const RESOLVE_ALIGNMENT = 256;
const MAX_QUERY_SET_CAPACITY = 4096;
/** Settled resolve/readback buffers kept per (kind, size) for the next batch. A readback settles
 *  a frame or more after its submit and a title can resolve dozens of batches a frame, so the
 *  steady state needs that many in flight plus spares; each is a few bytes. */
const SPARE_BUFFERS_PER_SIZE = 64;

/** Demotions caused by slot pressure rather than by a missing capability: a later re-arm
 *  may put the query back on the GPU path once its pool has free slots again. */
// @transient(constant table, identical in every session)
const TRANSIENT_FALLBACK_REASONS = new Set([
    'query-pool-exhausted-in-pass',
    'occlusion-pass-pool-split',
    'occlusion-interval-pass-split',
]);

function keyOf(id: QueryId): string {
    return `${typeof id}:${String(id)}`;
}

function kindForType(type: number): QueryKind | null {
    if (type === D3D9_QUERYTYPE_OCCLUSION) return 'occlusion';
    if (type === D3D9_QUERYTYPE_TIMESTAMP) return 'timestamp';
    return null;
}

function validSerial(serial: number): boolean {
    return Number.isSafeInteger(serial) && serial > 0;
}

function destroyGpuObject(object: { destroy?: () => void } | undefined): void {
    try {
        object?.destroy?.();
    } catch {
        // Device loss can make destroy() throw in mocks and in a few browser implementations.
        // Query state is still retired below, so a late poll cannot claim a GPU result.
    }
}

/**
 * Owns WebGPU query resources for one D3D9 device.  A pool is allocated only when a
 * query of that kind is first acquired; exhausted pools grow in another query set so
 * an in-flight readback is never overwritten by a later D3D query.
 */
import { Logger, LogCategory } from "../../core/logger";

export class D3D9QueryManager {
    private reportedErrors = new Set<string>();
    private readonly device: QueryManagerDevice;
    private readonly queue: QueryManagerQueue;
    private readonly capacity: number;
    private readonly fallback: QueryFallbackContext | undefined;
    private readonly requireCountedOcclusion: boolean;
    private readonly pools = new Map<QueryKind, SlotPool[]>();
    private readonly records = new Map<string, RecordState>();
    /** A displaced generation is no longer reachable from `records`, but still owns its
     *  slot until its batch retires; every walk over the live records must also walk this
     *  set or the generation is invisible to device loss and destruction. */
    private readonly displaced = new Set<RecordState>();
    private readonly capabilityFailures = new Map<QueryKind, string>();
    private readonly counters: QueryManagerCounters = {
        poolExhaustedFallbacks: 0, passSplitFallbacks: 0,
        displacedGenerations: 0, displacedLost: 0,
    };
    private readonly inflight = new Set<Promise<void>>();
    private settleWaiters: Array<() => void> = [];
    /**
     * Resolve/readback buffers of settled batches, by kind and size. A batch used to create and
     * destroy its own pair; at dozens of batches a frame that churn is GPU-process work for
     * buffers that hold 8 bytes per query. Only a pair whose batch completed cleanly (mapped,
     * read, unmapped) comes back here; any failure path still destroys it.
     */
    private readonly spareBuffers = new Map<string, GPUBuffer[]>();
    private disposed = false;
    private submittedSerial = 0;
    private reservedSerial = 0;
    private deviceLost = false;
    private deviceLossReason = 'device-lost';
    private activeOcclusionPass: QueryPassEncoder | null = null;
    private activeOcclusionState: RecordState | null = null;

    constructor(options: QueryManagerOptions) {
        this.device = options.device;
        this.queue = options.queue;
        // A pass can bind only one set; use WebGPU's full set capacity before splitting pools.
        this.capacity = Math.min(MAX_QUERY_SET_CAPACITY,
            Math.max(1, Math.trunc(options.querySetCapacity ?? MAX_QUERY_SET_CAPACITY)));
        this.fallback = options.fallback;
        this.requireCountedOcclusion = options.requireCountedOcclusion === true;
        if (options.device.lost) {
            void options.device.lost.then((info) => {
                this.markDeviceLost(`device-lost${info?.reason ? `:${info.reason}` : ''}`);
            }).catch(() => {
                this.markDeviceLost('device-lost');
            });
        }
    }

    /** Query capability is deterministic and side-effect free; allocation remains lazy. */
    getCapability(kind: QueryKind): QueryCapability {
        if (this.deviceLost) return { kind, supported: false, reason: this.deviceLossReason };
        if (kind === 'occlusion' && this.requireCountedOcclusion && !this.device.features?.has('float32-blendable'))
            return {kind,supported:false,reason:'counted-occlusion-feature-missing'};
        const failure = this.capabilityFailures.get(kind);
        if (failure) return { kind, supported: false, reason: failure };
        if (kind === 'timestamp' && !this.device.features?.has('timestamp-query')) {
            return { kind, supported: false, reason: 'timestamp-query-feature-missing' };
        }
        if (typeof this.device.createQuerySet !== 'function') {
            return { kind, supported: false, reason: 'create-query-set-unavailable' };
        }
        return { kind, supported: true };
    }

    /** Current host-side observation of the submission boundary. */
    getSubmittedSerial(): number {
        return this.submittedSerial;
    }

    /** Reserve the next serial in this manager's sole queue-submission domain. */
    allocateSubmissionSerial(): number {
        this.reservedSerial = Math.max(this.reservedSerial, this.submittedSerial) + 1;
        return this.reservedSerial;
    }

    /** True when an occlusion BEGIN crossed a command-buffer submission boundary. */
    needsRebegin(id: QueryId): boolean {
        if (this.requireCountedOcclusion) return false;
        const state = this.records.get(keyOf(id));
        return !state?.precise && state?.splitSubmission !== undefined;
    }

    /** WebGPU loss is surfaced as D3DERR_DEVICELOST by query.ts before polling data. */
    isDeviceLost(): boolean {
        return this.deviceLost;
    }

    getDeviceLossReason(): string {
        return this.deviceLossReason;
    }

    /**
     * Notify the manager that a queue submission boundary was observed externally.  This
     * is the hook query.ts can use alongside its existing notifyDeviceSubmission() seam;
     * actual readback completion still comes from the queue/map promise for GPU batches.
     */
    notifySubmitted(serial: number): void {
        if (this.deviceLost || !validSerial(serial)) return;
        this.reservedSerial = Math.max(this.reservedSerial, serial);
        if (serial <= this.submittedSerial) return;
        this.submittedSerial = serial;
        if (this.requireCountedOcclusion) return; // counters go on across submissions
        // WebGPU query begin/end are render-pass scoped. If a helper or an otherwise
        // query-free frame submits while an occlusion query is open, the pair cannot be
        // continued in the next command buffer. Mark it for a fresh begin at END instead
        // of leaving the manager waiting for a resolve that can never be encoded.
        for (const state of this.records.values()) {
            if (state.mode !== 'gpu' || state.kind !== 'occlusion'
                || state.precise || !state.began || state.recorded || state.encoded || state.submitted) continue;
            state.splitSubmission = serial;
            state.began = false;
        }
    }

    /** Lazily reserve one query-set slot for a QueryRecord. */
    acquire(id: QueryId, record: QueryRecordContract): QueryHandle {
        const key = keyOf(id);
        const existing = this.records.get(key);
        if (existing) {
            // A COM pointer may be recycled while the old GPU readback is still in
            // flight. Never hand the new logical query the old slot: its completion
            // would otherwise be reported for the new object. Keep the old state
            // reachable from its batch and replace the map entry with an explicit
            // no-value fallback for the new object.
            if (existing.mode === 'gpu' && (existing.encoded || existing.submitted || existing.releaseRequested)) {
                const replacement = this.createFallbackState(
                    id,
                    key,
                    existing.kind,
                    record,
                    'query-id-reused-before-retire',
                );
                this.records.set(key, replacement);
                return this.handleFor(replacement);
            }
            return this.handleFor(existing);
        }

        const kind = kindForType(record.type);
        if (!kind) {
            const state: RecordState = {
                id, key, kind: 'timestamp', record, mode: 'fallback',
                reason: `query-type-${record.type}-not-managed`,
                began: false, recorded: false, encoded: false, submitted: false, releaseRequested: false,
            };
            this.records.set(key, state);
            return this.handleFor(state);
        }

        const capability = this.getCapability(kind);
        if (!capability.supported) {
            const state = this.createFallbackState(id, key, kind, record, capability.reason!);
            this.records.set(key, state);
            return this.handleFor(state);
        }

        const slot = this.isCounted(kind) ? undefined : this.allocateSlot(kind);
        if (slot === null) {
            const reason = this.capabilityFailures.get(kind) ?? 'query-set-allocation-failed';
            const state = this.createFallbackState(id, key, kind, record, reason);
            this.records.set(key, state);
            return this.handleFor(state);
        }

        const index = slot?.free.pop();
        const state: RecordState = {
            id, key, kind, record, mode: 'gpu', pool: slot, index,
            began: false, recorded: false, encoded: false, submitted: false, releaseRequested: false,
        };
        this.records.set(key, state);
        return this.handleFor(state);
    }

    private isCounted(kind: QueryKind): boolean {
        return kind === 'occlusion' && this.requireCountedOcclusion;
    }

    /** Re-arm a D3D9 query object for a fresh BEGIN/END interval. A guest may issue a
     * new interval before the previous GPU readback retires. In that case the logical
     * query advances to a fresh slot while the old generation remains owned by its
     * resolve batch; completing that batch must not overwrite or reclaim the new state. */
    rearm(id: QueryId, record: QueryRecordContract): QueryHandle | null {
        const key = keyOf(id);
        const state = this.records.get(key);
        if (!state) return this.acquire(id, record);
        // The same gate acquire() applies: device loss makes every kind unsupported, and a
        // GPU slot handed out past it can only pend forever.
        const capability = this.getCapability(state.kind);
        if (state.mode === 'gpu' && !capability.supported) {
            return this.replaceWithFallback(id, key, state, record, capability.reason!);
        }
        if (state.mode === 'gpu' && (state.encoded || state.submitted)) {
            // WebGPU binds ONE occlusion set per render pass, so a generation that lands in
            // a different pool would cost the whole pass its queries. Prefer the displaced
            // generation's own pool and, when it is full, demote this one query instead.
            const slot = this.isCounted(state.kind) ? undefined
                : state.kind === 'occlusion' && state.pool
                ? (state.pool.free.length > 0 ? state.pool : null)
                : this.allocateSlot(state.kind);
            if (slot === null) {
                this.counters.poolExhaustedFallbacks++;
                return this.replaceWithFallback(id, key, state, record, 'query-pool-exhausted-in-pass');
            }
            const index = slot?.free.pop();

            // The old state is still referenced by its BatchEntry. Retire that
            // generation after readback, while making the replacement immediately
            // visible to BEGIN/END and GetData through the records map.
            state.releaseRequested = true;
            this.displaced.add(state);
            this.counters.displacedGenerations++;
            const replacement: RecordState = {
                id, key, kind: state.kind, record,
                mode: 'gpu', pool: slot, index,
                began: false, recorded: false, encoded: false, submitted: false,
                releaseRequested: false,
            };
            this.records.set(key, replacement);
            return this.handleFor(replacement);
        }
        // Slot pressure is transient: without this retry the one query demoted for a full
        // pool or a split pass would stay on the CPU path for the life of the object.
        if (state.mode === 'fallback' && capability.supported
            && state.reason !== undefined && TRANSIENT_FALLBACK_REASONS.has(state.reason)) {
            const slot = this.allocateSlot(state.kind);
            if (slot) {
                state.mode = 'gpu';
                state.pool = slot;
                state.index = slot.free.pop()!;
                state.reason = undefined;
                state.fallbackValue = undefined;
            }
        }
        state.record = record;
        state.began = false;
        state.recorded = false;
        state.encoded = false;
        state.submitted = false;
        state.submissionSerial = undefined;
        state.splitSubmission = undefined;
        state.value = undefined;
        state.error = undefined;
        state.releaseRequested = false;
        state.sampleScale = undefined;
        state.sampleScaleMixed = undefined;
        return this.handleFor(state);
    }

    /** Replace the current generation with a fallback one. An in-flight generation keeps
     *  its slot until its batch retires, so it is displaced rather than reclaimed. */
    private replaceWithFallback(
        id: QueryId,
        key: string,
        state: RecordState,
        record: QueryRecordContract,
        reason: string,
    ): QueryHandle {
        if (state.mode === 'gpu' && (state.encoded || state.submitted)) {
            state.releaseRequested = true;
            this.displaced.add(state);
            this.counters.displacedGenerations++;
        } else {
            this.reclaim(state);
        }
        const replacement = this.createFallbackState(id, key, state.kind, record, reason);
        this.records.set(key, replacement);
        return this.handleFor(replacement);
    }

    /**
     * Return the occlusion query set required by the active render pass. WebGPU allows only
     * one set per pass, so the queries that live in another pool are demoted to their
     * explicit fallback here — refusing the set instead would cost EVERY occlusion query in
     * the pass its measurement, and the caller resolves this before the pass is opened, so
     * nothing has been begun against the losing pool yet.
     */
    getOcclusionQuerySet(ids: readonly QueryId[]): GPUQuerySet | null {
        let querySet: GPUQuerySet | undefined;
        let split: RecordState[] | undefined;
        for (const id of ids) {
            const state = this.records.get(keyOf(id));
            if (!state || state.kind !== 'occlusion' || state.mode !== 'gpu') continue;
            const candidate = state.pool?.querySet;
            if (!candidate) { (split ??= []).push(state); continue; }
            if (!querySet) querySet = candidate;
            else if (querySet !== candidate) (split ??= []).push(state);
        }
        if (split) for (const state of split) this.demoteToFallback(state, 'occlusion-pass-pool-split');
        return querySet ?? null;
    }

    /** Lifecycle counters for dbg.d3d9Perf(); every one names a query that stopped being
     *  measured, which no pixel count can express on its own. */
    getCounters(): QueryManagerCounters {
        return { ...this.counters };
    }

    resetCounters(): void {
        this.counters.poolExhaustedFallbacks = 0;
        this.counters.passSplitFallbacks = 0;
        this.counters.displacedGenerations = 0;
        this.counters.displacedLost = 0;
    }

    /**
     * Begin an occlusion query in the caller's active render pass.
     *
     * `sampleScale` is the pass's physical samples per guest pixel. It is recorded here
     * because this is the only point that knows which target the interval is measured on;
     * poll() hands it back so a guest-visible pixel count can be expressed in guest pixels.
     */
    beginOcclusion(
        id: QueryId, pass: QueryPassEncoder, record?: QueryRecordContract, sampleScale = 1,
    ): QueryOperationResult {
        const state = this.records.get(keyOf(id));
        if (!state || state.kind !== 'occlusion') return { ok: false, reason: 'occlusion-query-not-acquired' };
        if (state.mode === 'fallback') return this.fallbackResult(state, record);
        if (state.submitted || state.encoded) return { ok: false, reason: 'occlusion-query-already-submitted' };
        if (state.began) return { ok: false, reason: 'occlusion-query-already-begun' };
        const reason = 'begin-occlusion-query-failed';
        if (!this.runValidationScoped(state, reason, () => pass.beginOcclusionQuery(state.index!))) {
            return { ok: false, reason };
        }
        state.began = true;
        this.activeOcclusionPass = pass;
        this.activeOcclusionState = state;
        const scale = Number.isFinite(sampleScale) && sampleScale > 0 ? sampleScale : 1;
        if (state.sampleScale !== undefined && state.sampleScale !== scale) state.sampleScaleMixed = true;
        state.sampleScale = scale;
        return { ok: true, mode: 'gpu', index: state.index! };
    }

    /** Attachment counters survive render-pass boundaries; native predicates do not. */
    beginCountedOcclusion(id: QueryId, scale = 1): void {
        const state = this.records.get(keyOf(id));
        if (!state || state.kind !== 'occlusion' || state.mode !== 'gpu') return;
        state.precise = true;
        state.began = true;
        state.sampleScale = scale;
    }

    /** The interval goes on in another pass, which may render at another scale. */
    continueCountedOcclusion(id: QueryId, scale: number): void {
        const state = this.records.get(keyOf(id));
        if (state?.precise && state.began && state.sampleScale !== scale) state.sampleScaleMixed = true;
    }

    /** An END was issued and the frame that holds the interval is not submitted yet. */
    awaitsSubmission(id: QueryId): boolean {
        const state = this.records.get(keyOf(id));
        return state !== undefined && state.mode === 'gpu' && state.record.issued
            && !state.encoded && !state.submitted && state.value === undefined && !state.error;
    }

    endCountedOcclusion(id: QueryId): void {
        const state = this.records.get(keyOf(id));
        if (!state?.precise || !state.began) return;
        state.began = false;
        state.recorded = true;
    }

    /** The executor cannot measure the current interval of `id`: GetData has to say so rather
     *  than wait for a count that will never come. */
    failOcclusion(id: QueryId, reason: string): void {
        const state = this.records.get(keyOf(id));
        if (state?.kind === 'occlusion' && state.mode === 'gpu' && !state.encoded && !state.submitted) this.failState(state, reason);
    }

    /** End an occlusion query in the caller's active render pass. */
    endOcclusion(id: QueryId, pass: QueryPassEncoder, record?: QueryRecordContract): QueryOperationResult {
        const state = this.records.get(keyOf(id));
        if (!state || state.kind !== 'occlusion') return { ok: false, reason: 'occlusion-query-not-acquired' };
        if (state.mode === 'fallback') return this.fallbackResult(state, record);
        if (state.submitted || state.encoded) return { ok: false, reason: 'occlusion-query-already-submitted' };
        if (!state.began) return { ok: false, reason: 'occlusion-query-begin-missing' };
        const reason = 'end-occlusion-query-failed';
        if (!this.runValidationScoped(state, reason, () => pass.endOcclusionQuery())) {
            return { ok: false, reason };
        }
        state.began = false;
        state.recorded = true;
        this.activeOcclusionPass = null;
        this.activeOcclusionState = null;
        return { ok: true, mode: 'gpu', index: state.index! };
    }

    /** WebGPU forbids ending a pass with an open query. Without segment accumulation,
     * a split D3D9 interval has no complete measurement and must stay value-less. */
    closeOcclusionPass(pass: QueryPassEncoder): void {
        if (this.activeOcclusionPass !== pass) return;
        const state = this.activeOcclusionState!;
        this.activeOcclusionPass = null;
        this.activeOcclusionState = null;
        if (this.runValidationScoped(state, 'end-occlusion-query-failed', () => pass.endOcclusionQuery())) {
            this.demoteToFallback(state, 'occlusion-interval-pass-split');
        }
    }

    /** Encode one timestamp write at the D3D9 END point. */
    writeTimestamp(id: QueryId, encoder: QueryCommandEncoder, record?: QueryRecordContract): QueryOperationResult {
        const state = this.records.get(keyOf(id));
        if (!state || state.kind !== 'timestamp') return { ok: false, reason: 'timestamp-query-not-acquired' };
        if (state.mode === 'fallback') return this.fallbackResult(state, record);
        if (state.submitted || state.encoded) return { ok: false, reason: 'timestamp-query-already-submitted' };
        if (typeof encoder.writeTimestamp !== 'function') {
            state.error = 'write-timestamp-unavailable';
            return { ok: false, reason: 'write-timestamp-unavailable' };
        }
        const reason = 'write-timestamp-failed';
        if (!this.runValidationScoped(state, reason, () =>
            encoder.writeTimestamp!(state.pool!.querySet, state.index!))) {
            return { ok: false, reason };
        }
        state.recorded = true;
        return { ok: true, mode: 'gpu', index: state.index! };
    }

    /**
     * Encode resolveQuerySet + copy-to-readback commands into a command encoder.  The
     * caller then passes the returned batch to submit(), which owns the serial/readback
     * transition. Records without a GPU slot remain on their explicit fallback path.
     */
    encodeResolves(
        encoder: QueryCommandEncoder,
        ids: readonly QueryId[],
        submissionSerial: number,
        counted?: CountedOcclusionResults,
    ): QueryResolveBatch {
        if (!validSerial(submissionSerial)) {
            return this.rejectedBatch(submissionSerial, 'invalid-submission-serial');
        }

        const entries: BatchEntry[] = [];
        for (const id of ids) {
            const state = this.records.get(keyOf(id));
            if (!state || state.mode !== 'gpu') continue;
            if (state.encoded || state.submitted) continue;
            if (!state.recorded || state.error) continue;
            if (!state.record.issued) continue;
            if (!validSerial(state.record.issueSerial) || state.record.issueSerial > submissionSerial) {
                continue;
            }
            if (state.precise && counted?.offsetOf(Number(id)) === undefined) continue;
            state.error = undefined;
            entries.push({ state, byteOffset: entries.length * RESULT_BYTES });
        }
        if (entries.length === 0) {
            return {
                status: 'empty', submissionSerial, entries: [],
                completion: Promise.resolve(),
            };
        }

        const byteLength = entries.length * RESULT_BYTES;
        let resolveBuffer: GPUBuffer | undefined;
        let readbackBuffer: GPUBuffer;
        let scopePushed = false;
        const push = this.device.pushErrorScope;
        const pop = this.device.popErrorScope;
        try {
            if (typeof push === 'function' && typeof pop === 'function') {
                push.call(this.device, 'validation');
                scopePushed = true;
            }
            if (entries.some((entry) => !entry.state.precise)) {
                const resolveSize = (entries.length - 1) * RESOLVE_ALIGNMENT + RESULT_BYTES;
                resolveBuffer = this.takeSpareBuffer('resolve', resolveSize) ?? this.device.createBuffer({
                    label: 'D3D9 query resolve',
                    size: resolveSize,
                    usage: QUERY_MANAGER_BUFFER_USAGE.QUERY_RESOLVE | QUERY_MANAGER_BUFFER_USAGE.COPY_SRC,
                });
            }
            // Counted batches hold as many queries as fit a pass: a size class makes them reusable.
            const readbackSize = resolveBuffer ? byteLength : 2 ** Math.ceil(Math.log2(byteLength));
            readbackBuffer = this.takeSpareBuffer('readback', readbackSize) ?? this.device.createBuffer({
                label: 'D3D9 query readback',
                size: readbackSize,
                usage: QUERY_MANAGER_BUFFER_USAGE.COPY_DST | QUERY_MANAGER_BUFFER_USAGE.MAP_READ,
            });
            for (let i = 0; i < entries.length; i++) {
                const { state, byteOffset } = entries[i]!;
                if (state.precise) {
                    // Neighbours in the totals and in the readback go as one copy.
                    const from = counted!.offsetOf(Number(state.id))!;
                    let bytes = RESULT_BYTES;
                    state.encoded = true;
                    state.submissionSerial = submissionSerial;
                    for (; i + 1 < entries.length; i++, bytes += RESULT_BYTES) {
                        const next = entries[i + 1]!.state;
                        if (!next.precise || counted!.offsetOf(Number(next.id)) !== from + bytes) break;
                        next.encoded = true;
                        next.submissionSerial = submissionSerial;
                    }
                    encoder.copyBufferToBuffer(counted!.buffer(), from, readbackBuffer, byteOffset, bytes);
                    continue;
                }
                const resolveOffset = i * RESOLVE_ALIGNMENT;
                encoder.resolveQuerySet(state.pool!.querySet, state.index!, 1, resolveBuffer!, resolveOffset);
                encoder.copyBufferToBuffer(resolveBuffer!, resolveOffset, readbackBuffer, byteOffset, RESULT_BYTES);
                state.encoded = true;
                state.submissionSerial = submissionSerial;
            }
        } catch {
            if (scopePushed && typeof pop === 'function') void pop.call(this.device).catch(() => undefined);
            destroyGpuObject(resolveBuffer);
            destroyGpuObject(readbackBuffer!);
            for (const entry of entries) entry.state.encoded = false;
            return this.rejectedBatch(submissionSerial, 'query-resolve-encoding-failed');
        }

        const batch: QueryResolveBatch = {
            status: 'encoded', submissionSerial, entries,
            resolveBuffer, readbackBuffer, completion: Promise.resolve(),
        };
        if (scopePushed && typeof pop === 'function') {
            let finished = false;
            batch.finishValidationScope = () => {
                if (finished) return batch.validation ?? Promise.resolve(null);
                finished = true;
                try {
                    batch.validation = Promise.resolve(pop.call(this.device)).then((error) => {
                        if (!error) return null;
                        const detail = typeof error.message === 'string' && error.message.length > 0
                            ? `:${error.message}` : '';
                        return `query-resolve-validation-failed${detail}`;
                    }).catch(() => 'query-resolve-validation-scope-failed');
                } catch {
                    batch.validation = Promise.resolve('query-resolve-validation-scope-failed');
                }
                return batch.validation;
            };
        }
        return batch;
    }

    /** Submit a previously encoded batch and start its asynchronous availability transition. */
    submit(encoder: QueryCommandEncoder, batch: QueryResolveBatch): void {
        if (batch.status !== 'encoded' || !batch.readbackBuffer) return;
        try {
            this.queue.submit([encoder.finish()]);
        } catch {
            void batch.finishValidationScope?.();
            batch.status = 'rejected';
            batch.reason = 'query-submit-failed';
            for (const entry of batch.entries) {
                entry.state.encoded = false;
                entry.state.error = batch.reason;
                if (entry.state.releaseRequested) this.reclaim(entry.state);
            }
            destroyGpuObject(batch.resolveBuffer);
            destroyGpuObject(batch.readbackBuffer);
            return;
        }

        batch.status = 'submitted';
        this.notifySubmitted(batch.submissionSerial);
        for (const entry of batch.entries) entry.state.submitted = true;
        const validation = batch.finishValidationScope?.() ?? Promise.resolve(null);
        batch.validation = validation;
        batch.completion = this.track(this.completeBatch(batch));
    }

    /** Mark a batch as submitted when its command encoder was submitted together with
     * another render pass. D3D9 batches share one command buffer, so calling submit() here
     * would incorrectly queue a second buffer; this hook preserves ordering while reusing
     * the same asynchronous readback transition. */
    markSubmitted(batch: QueryResolveBatch): void {
        if (batch.status !== 'encoded' || !batch.readbackBuffer) return;
        batch.status = 'submitted';
        this.notifySubmitted(batch.submissionSerial);
        for (const entry of batch.entries) entry.state.submitted = true;
        const validation = batch.finishValidationScope?.() ?? Promise.resolve(null);
        batch.validation = validation;
        batch.completion = this.track(this.completeBatch(batch));
    }

    /**
     * Abandon an encoded batch when its command buffer is discarded before the
     * submission boundary.  Without this transition, the records remain encoded
     * forever and a guest polling GetData can never observe progress or release
     * the query-set slots.  The executor should call this from its frame-failure
     * path before dropping the encoder.
     */
    abandon(batch: QueryResolveBatch, reason = 'query-batch-abandoned'): void {
        if (batch.status !== 'encoded') return;
        void batch.finishValidationScope?.();
        batch.status = 'rejected';
        batch.reason = reason;
        batch.completion = Promise.resolve();
        for (const entry of batch.entries) {
            entry.state.encoded = false;
            entry.state.submitted = false;
            entry.state.error = reason;
            if (entry.state.releaseRequested) this.reclaim(entry.state);
        }
        destroyGpuObject(batch.resolveBuffer);
        destroyGpuObject(batch.readbackBuffer);
    }

    /** A resolve readback is still in flight: a result that will arrive without new work. */
    hasInflight(): boolean {
        return this.inflight.size > 0;
    }

    /** Resolves when the next batch settles, or after `ms`. */
    nextSettled(ms: number): Promise<void> {
        return new Promise((resolve) => {
            const timer = setTimeout(resolve, ms);
            this.settleWaiters.push(() => { clearTimeout(timer); resolve(); });
        });
    }

    /** Resolve once every readback submitted so far has settled. */
    async settled(): Promise<void> {
        while (this.inflight.size) await Promise.allSettled([...this.inflight]);
    }

    private track(completion: Promise<void>): Promise<void> {
        this.inflight.add(completion);
        void completion.finally(() => this.inflight.delete(completion));
        return completion;
    }

    /** Awaitable test/integration hook for the asynchronous map transition. */
    async waitForBatch(batch: QueryResolveBatch): Promise<void> {
        await batch.completion;
    }

    poll(id: QueryId): QueryReadback {
        const state = this.records.get(keyOf(id));
        if (!state) return { state: 'unavailable', reason: 'query-not-acquired' };
        const failure = state.error ?? (state.mode === 'fallback' ? state.reason : undefined);
        if (failure && !this.reportedErrors.has(failure) && this.reportedErrors.size < 16) {
            this.reportedErrors.add(failure);
            Logger.warn(LogCategory.D3D9, `[Query] result unavailable: ${failure}`);
        }
        if (state.mode === 'fallback') {
            return {
                state: 'fallback', reason: state.reason!,
                ...(state.fallbackValue === undefined ? {} : { value: state.fallbackValue }),
            };
        }
        if (state.error) return { state: 'fallback', reason: state.error };
        if (state.value !== undefined) {
            return {
                state: 'ready', submissionSerial: state.submissionSerial!, value: state.value,
                ...(state.sampleScale === undefined ? {} : { sampleScale: state.sampleScale }),
                ...(state.sampleScaleMixed ? { sampleScaleMixed: true } : {}),
            };
        }
        return { state: 'pending', submissionSerial: state.submissionSerial ?? state.record.issueSerial };
    }

    /** Retire a record; an in-flight slot is returned only after its readback resolves. */
    release(id: QueryId, record?: QueryRecordContract): void {
        const key = keyOf(id);
        const state = this.records.get(key);
        if (!state) return;
        // Release callbacks capture the logical QueryRecord. If its numeric COM
        // pointer has already been recycled, an old callback must not release the
        // replacement object's fallback/slot.
        if (record && state.record !== record) return;
        if (state.mode === 'gpu' && (state.encoded || state.submitted)) {
            state.releaseRequested = true;
            return;
        }
        this.reclaim(state);
    }

    destroy(): void {
        this.disposed = true;
        this.activeOcclusionPass = null;
        this.activeOcclusionState = null;
        for (const pools of this.pools.values()) {
            for (const pool of pools) destroyGpuObject(pool.querySet);
        }
        this.pools.clear();
        this.destroySpareBuffers();
        for (const state of this.records.values()) state.error = 'query-manager-destroyed';
        for (const state of this.displaced) {
            state.error = 'query-manager-destroyed';
            this.counters.displacedLost++;
        }
        this.displaced.clear();
        this.records.clear();
        this.deviceLost = true;
        this.deviceLossReason = 'query-manager-destroyed';
    }

    private createFallbackState(
        id: QueryId,
        key: string,
        kind: QueryKind,
        record: QueryRecordContract,
        reason: string,
    ): RecordState {
        const value = this.fallback?.value?.(kind, record) ?? null;
        return {
            id, key, kind, record, mode: 'fallback', reason,
            ...(value === null ? {} : { fallbackValue: value }),
            began: false, recorded: false, encoded: false, submitted: false, releaseRequested: false,
        };
    }

    /** Move one live query off the GPU path in place, keeping its identity in `records`. */
    private demoteToFallback(state: RecordState, reason: string): void {
        this.counters.passSplitFallbacks++;
        state.mode = 'fallback';
        state.reason = reason;
        state.began = false;
        state.recorded = false;
        const value = this.fallback?.value?.(state.kind, state.record) ?? null;
        if (value !== null) state.fallbackValue = value;
        // An in-flight slot belongs to its batch; only an idle one can be freed here.
        if (state.encoded || state.submitted) {
            state.releaseRequested = true;
        } else if (state.pool && state.index !== undefined) {
            state.pool.free.push(state.index);
            state.index = undefined;
            state.pool = undefined;
        }
    }

    private fallbackResult(state: RecordState, record?: QueryRecordContract): QueryOperationResult {
        const value = record ? (this.fallback?.value?.(state.kind, record) ?? state.fallbackValue) : state.fallbackValue;
        return {
            ok: true, mode: 'fallback', reason: state.reason!,
            ...(value === undefined || value === null ? {} : { value }),
        };
    }

    private handleFor(state: RecordState): QueryHandle {
        return {
            id: state.id, kind: state.kind, mode: state.mode,
            ...(state.index === undefined ? {} : { index: state.index }),
            ...(state.pool === undefined ? {} : { querySet: state.pool.querySet }),
            ...(state.reason === undefined ? {} : { reason: state.reason }),
        };
    }

    private allocateSlot(kind: QueryKind): SlotPool | null {
        let pools = this.pools.get(kind);
        if (!pools) {
            pools = [];
            this.pools.set(kind, pools);
        }
        const available = pools.find((pool) => pool.free.length > 0);
        if (available) return available;

        try {
            const querySet = this.device.createQuerySet({
                label: `D3D9 ${kind} queries`,
                type: kind,
                count: this.capacity,
            });
            const pool: SlotPool = {
                kind, querySet, capacity: this.capacity,
                free: Array.from({ length: this.capacity }, (_, i) => this.capacity - i - 1),
            };
            pools.push(pool);
            return pool;
        } catch {
            this.capabilityFailures.set(kind, 'create-query-set-failed');
            return null;
        }
    }

    private rejectedBatch(serial: number, reason: string): QueryResolveBatch {
        return {
            status: 'rejected', submissionSerial: serial, entries: [],
            completion: Promise.resolve(), reason,
        };
    }

    /**
     * WebGPU validation errors are reported through an error scope rather than
     * thrown by begin/end/write operations.  Keep the synchronous API used by the
     * command encoder while asynchronously converting a scope error into a
     * terminal query state, so a failed operation cannot strand GetData in S_FALSE.
     */
    private runValidationScoped(
        state: RecordState,
        reason: string,
        operation: () => void,
    ): boolean {
        const push = this.device.pushErrorScope;
        const pop = this.device.popErrorScope;
        if (typeof push !== 'function' || typeof pop !== 'function') {
            try {
                operation();
                return true;
            } catch {
                this.failState(state, reason);
                return false;
            }
        }

        let pushed = false;
        try {
            push.call(this.device, 'validation');
            pushed = true;
            operation();
        } catch {
            if (pushed) void pop.call(this.device).catch(() => undefined);
            this.failState(state, reason);
            return false;
        }

        try {
            void pop.call(this.device).then((error) => {
                if (!error) return;
                const detail = typeof error.message === 'string' && error.message.length > 0
                    ? `:${error.message}` : '';
                this.failState(state, `${reason}${detail}`);
            }).catch(() => {
                this.failState(state, reason);
            });
        } catch {
            this.failState(state, reason);
        }
        return true;
    }

    private failState(state: RecordState, reason: string): void {
        state.error = reason;
        state.began = false;
        state.recorded = false;
        if (!state.encoded && !state.submitted && state.releaseRequested) this.reclaim(state);
    }

    private takeSpareBuffer(kind: 'resolve' | 'readback', size: number): GPUBuffer | null {
        return this.spareBuffers.get(`${kind}:${size}`)?.pop() ?? null;
    }

    /** Back to the spare pool, or destroyed when the manager can no longer use it. */
    private recycleBuffer(kind: 'resolve' | 'readback', buffer: GPUBuffer): void {
        const size = (buffer as { size?: number }).size;
        if (this.deviceLost || this.disposed || typeof size !== 'number') {
            destroyGpuObject(buffer);
            return;
        }
        const key = `${kind}:${size}`;
        let spare = this.spareBuffers.get(key);
        if (!spare) this.spareBuffers.set(key, spare = []);
        if (spare.length >= SPARE_BUFFERS_PER_SIZE) destroyGpuObject(buffer);
        else spare.push(buffer);
    }

    private destroySpareBuffers(): void {
        for (const spare of this.spareBuffers.values()) for (const buffer of spare) destroyGpuObject(buffer);
        this.spareBuffers.clear();
    }

    private async completeBatch(batch: QueryResolveBatch): Promise<void> {
        const resolveBuffer = batch.resolveBuffer;
        const readbackBuffer = batch.readbackBuffer;
        if (!readbackBuffer) return;
        let failureReason = 'query-readback-failed';
        let reusable = false;
        try {
            // One fence per resolve BATCH, not per GetData: GetData itself is a synchronous
            // spin-polled thunk and never parks the guest.
            d3d9NoteFence("queryBatch");
            d3d9NoteFenceQueriesServed(batch.entries.length);
            // mapAsync is itself the fence: it resolves only once the queue has finished every
            // submitted use of this per-batch buffer, and it is issued after the submit that
            // writes it. The validation verdict is awaited alongside, but still decides first:
            // an invalid submit leaves the buffer mappable with bytes nobody measured.
            const [validation, map] = await Promise.allSettled([
                batch.validation ?? Promise.resolve(null),
                readbackBuffer.mapAsync(MAP_MODE_READ, 0, batch.entries.length * RESULT_BYTES),
            ]);
            const validationError = validation.status === 'fulfilled'
                ? validation.value : 'query-resolve-validation-scope-failed';
            if (validationError) {
                failureReason = validationError;
                // The scope spans the frame's finish and submit, so the draws were lost as well.
                recordGpuError("scope", "d3d9QueryBatch.validation", validationError);
                if (map.status === 'fulfilled') readbackBuffer.unmap();
                throw new Error(validationError);
            }
            if (map.status === 'rejected') throw map.reason;
            const mapped = readbackBuffer.getMappedRange(0, batch.entries.length * RESULT_BYTES);
            const view = new DataView(mapped);
            for (const entry of batch.entries) {
                if (entry.state.error) {
                    entry.state.encoded = false;
                    entry.state.submitted = false;
                    if (entry.state.releaseRequested) this.reclaim(entry.state);
                    continue;
                }
                entry.state.value = view.getBigUint64(entry.byteOffset, true);
                entry.state.encoded = false;
                entry.state.submitted = false;
                if (entry.state.releaseRequested) this.reclaim(entry.state);
            }
            readbackBuffer.unmap();
            reusable = true;
        } catch {
            for (const entry of batch.entries) {
                entry.state.encoded = false;
                entry.state.submitted = false;
                entry.state.error = entry.state.error ?? failureReason;
                if (entry.state.releaseRequested) this.reclaim(entry.state);
            }
        } finally {
            batch.status = 'completed';
            if (reusable) {
                if (resolveBuffer) this.recycleBuffer('resolve', resolveBuffer);
                this.recycleBuffer('readback', readbackBuffer);
            } else {
                destroyGpuObject(resolveBuffer);
                destroyGpuObject(readbackBuffer);
            }
            for (const wake of this.settleWaiters.splice(0)) wake();
            for (const observer of batchSettledObservers) {
                try { observer(); } catch { /* an observer cannot fail the batch */ }
            }
        }
    }

    private markDeviceLost(reason: string): void {
        if (this.deviceLost) return;
        this.deviceLost = true;
        this.deviceLossReason = reason;
        for (const state of this.records.values()) {
            state.error = reason;
            state.began = false;
            state.recorded = false;
            state.encoded = false;
            state.submitted = false;
            if (state.releaseRequested) this.reclaim(state);
        }
        for (const state of [...this.displaced]) {
            state.error = reason;
            state.began = false;
            state.recorded = false;
            state.encoded = false;
            state.submitted = false;
            this.counters.displacedLost++;
            this.reclaim(state);
        }
        for (const pools of this.pools.values()) {
            for (const pool of pools) destroyGpuObject(pool.querySet);
        }
        this.pools.clear();
        this.destroySpareBuffers();
    }

    /** Idempotent: the state stays reachable from an in-flight batch, so a late
     * readback continuation can call this again — freeing one slot index twice
     * would hand two future queries the same query-set slot. */
    private reclaim(state: RecordState): void {
        state.releaseRequested = false;
        this.displaced.delete(state);
        if (state.pool && state.index !== undefined) {
            state.pool.free.push(state.index);
            state.index = undefined;
        }
        // A numeric COM pointer can be recycled before an old GPU readback
        // retires. Do not let the old batch delete the replacement state.
        if (this.records.get(state.key) === state) this.records.delete(state.key);
    }
}
