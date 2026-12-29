/**
 * The split call stream: a front device's API calls to its render twin, for every API profile
 * (types.ts).
 *
 * The guest talks to the FRONT device exactly as before. Every API call it makes from outside
 * the device is also recorded, arguments serialized at call time, into the WBUF queue next to
 * the ring entries the front drained; the TWIN replays the queue through the same code at the
 * fences (Present, GPU readbacks). Both run the same class over the same stream, so their state
 * stays equal by construction; the front skips GPU work, the twin skips guest-visible effects.
 * Every record carries the front's answer, and the twin's must match it (DIVERGENCE otherwise).
 *
 * One stream per dispatcher (it owns the queue's split client): every split device, of any
 * API, records into it under its own slot.
 */

import { SplitEncoder, type SplitRefTable } from "./codec";
import { SplitReplayer, canonicalAnswer, comparableAnswer, emptyReplayStats, type SplitReplayStats } from "./replay";
import { Logger } from "../../core/logger";
import { WBUF_PAYLOAD_MAX_BYTES } from "../../core/thunking/wbuf-format";
import type { SplitQueryChannel } from "./remote-state";
import type {
    SplitArgs, SplitDevice, SplitDispatcher, SplitEmit, SplitPostRecord, SplitProfile, SplitRemote, SplitTransform,
} from "./types";

type Args = SplitArgs;
type Fn = (...args: Args) => unknown;

function lastViewBytes(args: Args): number {
    const last = args.length > 0 ? args[args.length - 1] : undefined;
    return ArrayBuffer.isView(last) ? last.byteLength : 0;
}

export interface SplitRecordStats {
    recorded: number;
    recordedBytes: number;
    /** Queue bytes `__splitDropReplay` discarded instead of replaying. */
    droppedBytes: number;
    fences: number;
    /** Frame fences that waited for the render worker (frameFences). */
    frameGateParks: number;
    /** Ships ahead of a fence. */
    earlyShips: number;
    unsupported: Record<string, number>;
    encodeErrors: Record<string, number>;
    frontCallsDuringReplay: Record<string, number>;
}

export type SplitStats = SplitRecordStats & SplitReplayStats;

/** Part size of a record that exceeds WBUF_PAYLOAD_MAX_BYTES. */
const RECORD_PART_BYTES = 16 * 1024 * 1024;

/** Queued bytes that are worth a message of their own. */
const EARLY_SHIP_BYTES = 64 * 1024;

const noRefs: SplitRefTable = { idOf: () => undefined, twinOf: () => undefined };

class SplitStream {
    private readonly methodIds = new Map<string, number>();
    private readonly methodNames: string[] = [];
    /** In-process twins replay here; a remote twin replays in the render worker. */
    private readonly replayer = new SplitReplayer();
    private readonly slots = new Map<SplitDevice, number>();
    /** The profile each slot was attached with: its log category names the slot's records. */
    private readonly slotProfiles: SplitProfile[] = [];
    /** Every attached profile, once each: their replay brackets enclose every queue run. */
    private readonly profiles: SplitProfile[] = [];
    /** Nested `nestedRecorded` calls waiting for their outer call: slot, name, args per entry. */
    private readonly deferred: unknown[] = [];
    /** Fronts whose profile adds records at the end of a ring drain. */
    private readonly drainHooks: Array<{ front: SplitDevice; profile: SplitProfile; emit: SplitEmit }> = [];
    private nextSlot = 0;
    private readonly encoder = new SplitEncoder(noRefs);
    private depth = 0;
    private suppress = 0;
    private replaying = 0;
    private readonly queueId: number;
    /** Batches shipped to the render worker. */
    private shipSerial = 0;
    readonly stats: SplitRecordStats = {
        recorded: 0, recordedBytes: 0, droppedBytes: 0, fences: 0, frameGateParks: 0, earlyShips: 0, unsupported: {}, encodeErrors: {}, frontCallsDuringReplay: {},
    };

    constructor(private readonly dispatcher: SplitDispatcher, private readonly remote: SplitRemote | null) {
        this.queueId = dispatcher.registerQueuePayloadHandler((m8, m32, ptr) => this.replayer.replayRecord(m8, m32, ptr));
        dispatcher.setWbufSplitClient({
            // Latched: the flag chose the devices' roles at creation, and a front has no GPU to
            // fall back on, so a runtime flag change must not stop the stream.
            armed: () => true,
            drainBegin: () => {
                if (this.suppress++ !== 0) return;
                for (const h of this.drainHooks) h.profile.drainBegin?.(h.front);
            },
            drainEnd: () => {
                if (--this.suppress !== 0) return;
                for (const h of this.drainHooks) h.profile.drainEnd!(h.front, h.emit);
            },
            drainQueued: () => this.shipEarly(),
            replayBegin: () => {
                this.replaying++;
                for (const p of this.profiles) p.replayBegin?.();
            },
            replayEnd: () => {
                for (let i = this.profiles.length - 1; i >= 0; i--) this.profiles[i]!.replayEnd?.();
                this.replaying--;
            },
            ship: (queue: Uint8Array, end: number) => {
                if (remote) {
                    remote.ship(queue, end, this.queueId, this.methodNames);
                    this.shipSerial++;
                    return true;
                }
                // `__splitDropReplay` (debug): the emulator thread's cost of a split whose twin
                // is elsewhere — record, encode, queue — with nothing replayed here.
                if ((globalThis as { __splitDropReplay?: boolean }).__splitDropReplay !== true) return false;
                this.stats.droppedBytes += end;
                return true;
            },
            queueBuffer: (bytes: number) => remote ? remote.queueBuffer(bytes) : null,
        });
    }

    private methodId(name: string): number {
        let id = this.methodIds.get(name);
        if (id === undefined) {
            id = this.methodNames.length;
            this.methodNames.push(name);
            this.replayer.methodNames.push(name);
            this.methodIds.set(name, id);
        }
        return id;
    }

    attach(profile: SplitProfile, front: SplitDevice, twin: SplitDevice | null): void {
        if (!this.profiles.includes(profile)) this.profiles.push(profile);
        front.role = "front";
        const slot = this.nextSlot++;
        this.slots.set(front, slot);
        this.slotProfiles[slot] = profile;
        if (profile.drainEnd) {
            this.drainHooks.push({ front, profile: profile as SplitProfile, emit: (n, a, r) => this.record(slot, n, a, r) });
        }
        if (twin) {
            twin.role = "render";
            front.renderTwin = twin;
            this.replayer.addTwin(slot, twin, profile.logCategory);
            front.splitFetchTexture = async (texPtr, method) => {
                this.flush();
                await this.replayer.settled();
                return { data: twin.copyTextureShadow(texPtr), answer: this.replayer.lastAsyncAnswer.get(method) };
            };
            if (twin.readSavestateBackbuffer) {
                front.splitReadSavestateBackbuffer = async () => {
                    this.flush();
                    await this.replayer.settled();
                    return twin.readSavestateBackbuffer!();
                };
            }
            if (twin.readSavestateDepth) {
                front.splitReadSavestateDepth = async () => {
                    this.flush();
                    await this.replayer.settled();
                    return twin.readSavestateDepth!();
                };
            }
        } else if (this.remote) {
            const remote = this.remote;
            const screen = remote.createTwin(slot, profile, front);
            front.splitFramesRemote = true;
            const depth = profile.presentDepth();
            front.splitPresentGate = () => remote.waitForBacklog(depth);
            front.splitPresentReady = () => remote.presentBacklogWithin(depth);
            front.splitFetchTexture = (texPtr, method) => {
                this.flush();
                return remote.fetchTexture(slot, texPtr, method);
            };
            front.splitReadSavestateBackbuffer = () => {
                this.flush();
                return screen.readSavestateBackbuffer();
            };
            front.splitReadSavestateDepth = () => {
                this.flush();
                return screen.readSavestateDepth();
            };
            profile.attachRemote?.(front, {
                screen,
                flush: () => this.flush(),
                queryChannel: () => this.queryChannel(front, remote),
            });
            front.adoptSplitLossSource(remote.gpuLifecycle);
        }
        const proto = Object.getPrototypeOf(front) as Record<string, unknown>;
        for (const name of profile.recorded) {
            const orig = proto[name];
            if (typeof orig !== "function") {
                Logger.warn(profile.logCategory, `[split] recorded method ${name} does not exist`);
                continue;
            }
            (front as unknown as Record<string, unknown>)[name] = this.recordingWrapper(slot, profile, name, orig as Fn);
        }
        // A remote twin cannot answer synchronously: the front's own copy of these stands in.
        if (!twin) return;
        for (const name of profile.delegated) {
            if (typeof proto[name] !== "function") continue;
            (front as unknown as Record<string, unknown>)[name] = (...args: Args) => {
                this.flush();
                return ((twin as unknown as Record<string, Fn>)[name]).apply(twin, args);
            };
        }
    }

    private recordingWrapper(slot: number, profile: SplitProfile, name: string, orig: Fn): Fn {
        const stream = this;
        const post = profile.postRecords[name];
        const site: RecordSite = {
            slot, name, orig,
            transform: profile.transforms[name], post,
            emit: post ? (n, a, r) => this.record(slot, n, a, r) : null,
            unsupported: profile.unsupported.has(name), fence: profile.fences.has(name),
            readbackFence: profile.readbackFences.has(name),
            frame: profile.frameFences?.has(name) === true,
            nested: profile.nestedRecorded?.has(name) === true,
        };
        // Fixed arity and no `arguments`: the ring handlers and state-block applies call these
        // ~20k times a frame with recording suppressed, and a function that names `arguments`
        // materializes it on every call. No recorded method takes more than ten arguments.
        return function (this: SplitDevice, a0?: unknown, a1?: unknown, a2?: unknown, a3?: unknown, a4?: unknown,
            a5?: unknown, a6?: unknown, a7?: unknown, a8?: unknown, a9?: unknown): unknown {
            if (stream.depth !== 0 || stream.suppress !== 0) {
                const result = orig.call(this, a0, a1, a2, a3, a4, a5, a6, a7, a8, a9);
                if (site.nested && stream.replaying === 0) stream.deferNested(site, [a0, a1, a2, a3, a4, a5, a6, a7, a8, a9]);
                return result;
            }
            return stream.recordCall(this, site, a0, a1, a2, a3, a4, a5, a6, a7, a8, a9);
        };
    }

    /** The outermost call of a recorded method. Trailing `undefined` arguments are dropped: no
     *  recorded method reads `arguments.length` or has a rest parameter, so a missing argument
     *  and an explicit `undefined` are the same call on both sides. */
    private recordCall(device: SplitDevice, site: RecordSite, a0: unknown, a1: unknown, a2: unknown, a3: unknown,
        a4: unknown, a5: unknown, a6: unknown, a7: unknown, a8: unknown, a9: unknown): unknown {
        const { slot, name, orig } = site;
        if (this.replaying !== 0) {
            // A twin path reached the FRONT (a registry that is not replay-aware): the call
            // runs, but on the wrong device and outside the stream order.
            this.stats.frontCallsDuringReplay[name] = (this.stats.frontCallsDuringReplay[name] ?? 0) + 1;
            return orig.call(device, a0, a1, a2, a3, a4, a5, a6, a7, a8, a9);
        }
        const args: Args = [a0, a1, a2, a3, a4, a5, a6, a7, a8, a9];
        let argc = args.length;
        while (argc > 0 && args[argc - 1] === undefined) argc--;
        args.length = argc;
        if (site.unsupported) this.stats.unsupported[name] = (this.stats.unsupported[name] ?? 0) + 1;
        let recName = name;
        let recArgs = args;
        let record = true;
        if (site.transform) {
            const t = site.transform(device, args);
            if (t === null) record = false;
            else { recName = t[0]; recArgs = t[1]; }
        }
        const viewBytes = record && site.transform ? lastViewBytes(recArgs) : 0;
        this.depth++;
        let result: unknown;
        try {
            result = orig.apply(device, args);
        } finally {
            this.depth--;
        }
        if (viewBytes !== 0 && lastViewBytes(recArgs) !== viewBytes) {
            this.stats.encodeErrors[name] = (this.stats.encodeErrors[name] ?? 0) + 1;
            if (this.stats.encodeErrors[name] === 1) {
                Logger.error(this.slotProfiles[slot]!.logCategory, `[split] ${name}: captured view lost its ${viewBytes} bytes during the call (detached guest memory?)`);
            }
            record = false;
        }
        if (site.post) site.post(device, args, result, site.emit!);
        else if (record) this.record(slot, recName, recArgs, result);
        if (this.deferred.length !== 0) this.recordDeferred();
        if (site.fence) {
            this.flush();
            if (site.frame && this.remote) return this.gateFrame(this.remote, this.slotProfiles[slot]!, result);
        } else if (site.readbackFence && result !== null && typeof result === "object"
            && typeof (result as Promise<unknown>).then === "function") this.flush();
        else this.shipEarly();
        return result;
    }

    private record(slot: number, name: string, args: Args, result: unknown): void {
        const enc = this.encoder;
        enc.reset();
        let arg = -1;
        try {
            enc.value(comparableAnswer(result), "result");
            enc.value(args.length, "argc");
            const last = args.length - 1;
            for (arg = 0; arg < last; arg++) enc.value(args[arg], name);
            if (last >= 0) enc.value(args[last], name, true);
        } catch (e) {
            if (arg >= 0) e = new Error(`${name}(arg ${arg}): ${String(e)}`);
            this.stats.encodeErrors[name] = (this.stats.encodeErrors[name] ?? 0) + 1;
            if (this.stats.encodeErrors[name] === 1) Logger.error(this.slotProfiles[slot]!.logCategory, `[split] ${String(e)}`);
            return;
        }
        const tail = enc.tail;
        if (tail !== null && tail.byteLength !== enc.tailLength) {
            this.stats.encodeErrors[name] = (this.stats.encodeErrors[name] ?? 0) + 1;
            if (this.stats.encodeErrors[name] === 1) {
                Logger.error(this.slotProfiles[slot]!.logCategory, `[split] ${name}: payload view is ${tail.byteLength} bytes, encoded ${enc.tailLength} (detached guest memory?)`);
            }
            return;
        }
        const bytes = enc.length + (tail === null ? 0 : tail.length);
        if (!this.enqueue(this.methodId(name), slot, enc.bytes, enc.length, tail)) {
            this.stats.encodeErrors[name] = (this.stats.encodeErrors[name] ?? 0) + 1;
            Logger.error(this.slotProfiles[slot]!.logCategory, `[split] queue rejected ${name} (${bytes} bytes)`);
            return;
        }
        this.stats.recorded++;
        this.stats.recordedBytes += bytes;
    }

    /** A frame fence's answer, held back while the render worker is `presentDepth` frames
     *  behind: synchronous (no park) whenever it is not. */
    private gateFrame(remote: SplitRemote, profile: SplitProfile, result: unknown): unknown {
        const depth = profile.presentDepth();
        if (remote.presentBacklogWithin(depth)) return result;
        this.stats.frameGateParks++;
        return remote.waitForPresentBacklog(depth).then(() => result);
    }

    /** Queue one record. One larger than a queue payload (a 4096x4096 surface with depth and
     *  stencil is 80 MiB) goes in parts, which the replayer joins before it decodes them. */
    private enqueue(method: number, slot: number, head: Uint8Array, headBytes: number, tail: Uint8Array | null): boolean {
        const total = headBytes + (tail === null ? 0 : tail.length);
        if (total <= WBUF_PAYLOAD_MAX_BYTES) {
            return this.dispatcher.enqueuePayloadById(this.queueId, method, slot, 0, 0, head, 0, headBytes, tail);
        }
        let at = 0;
        for (const [src, length] of [[head, headBytes], [tail, total - headBytes]] as const) {
            for (let offset = 0; src !== null && offset < length;) {
                const bytes = Math.min(RECORD_PART_BYTES, length - offset);
                if (!this.dispatcher.enqueuePayloadById(this.queueId, method, slot, total, at, src, offset, bytes)) return false;
                offset += bytes;
                at += bytes;
            }
        }
        return true;
    }

    /** A nested call of a `nestedRecorded` method: it reaches the twin after the call it ran
     *  in (recorded once that returns) or after the ring range it was drained from. */
    deferNested(site: RecordSite, args: Args): void {
        let argc = args.length;
        while (argc > 0 && args[argc - 1] === undefined) argc--;
        args.length = argc;
        this.deferred.push(site.slot, site.name, args);
    }

    private recordDeferred(): void {
        const d = this.deferred;
        for (let i = 0; i < d.length; i += 3) this.record(d[i] as number, d[i + 1] as string, d[i + 2] as Args, undefined);
        d.length = 0;
    }

    /** The render worker this stream ships to; null when it replays in this worker. */
    shipsTo(): SplitRemote | null {
        return this.remote;
    }

    slotOf(front: SplitDevice): number | undefined {
        return this.slots.get(front);
    }

    /** Bring the twins current: run (or ship) everything queued. */
    flush(): void {
        if (this.replaying !== 0) return;
        if (this.deferred.length !== 0) this.recordDeferred();
        this.stats.fences++;
        this.dispatcher.executeWbufQueue();
    }

    /**
     * Hand what is recorded so far to the render worker while the guest builds the rest. A frame
     * shipped whole at its Present leaves the worker idle until then, and an engine that reads the
     * last frame's occlusion counts first thing in the next one waits for the entire replay.
     */
    private shipEarly(): void {
        if (!this.remote) return;
        const limit = (globalThis as { __splitEarlyShipBytes?: number }).__splitEarlyShipBytes ?? EARLY_SHIP_BYTES;
        if (this.dispatcher.queuedWbufBytes() < limit) return;
        this.stats.earlyShips++;
        this.dispatcher.executeWbufQueue();
    }

    /** Record a synthetic twin-only call (registering an object the modules built). */
    recordTwinCall(front: SplitDevice, name: string, args: Args): boolean {
        const slot = this.slots.get(front);
        if (slot === undefined || this.suppress !== 0) return false;
        this.record(slot, name, args, undefined);
        return true;
    }

    /**
     * A profile's query boundaries reach the worker's query host in stream order, so an END
     * lands after the draws it fences; each END carries the generation token the answer will
     * name.
     */
    private queryChannel(front: SplitDevice, remote: SplitRemote): SplitQueryChannel {
        const table = remote.queryResults;
        const op = (name: string, queryPtr: number, arg: number): boolean =>
            this.recordTwinCall(front, "twinQuery", [name, queryPtr >>> 0, arg >>> 0]);
        return {
            timestampSupported: () => remote.timestampQuerySupported(),
            occlusionSupported: () => remote.occlusionQuerySupported?.() ?? true,
            create: (queryPtr, type) => { if (!op("create", queryPtr, type)) table.counters.unrecorded++; },
            begin: (queryPtr, previous) => {
                table.forget(previous);
                if (!op("begin", queryPtr, 0)) table.counters.unrecorded++;
            },
            end: (queryPtr, previous, shipReady) => {
                table.forget(previous);
                const token = shipReady ? table.mint() : table.expect();
                if (!op("end", queryPtr, token)) {
                    table.counters.unrecorded++;
                    table.settle({ token, state: "unavailable", reason: "boundary-not-recorded" });
                }
                return token;
            },
            flush: (queryPtr, token) => {
                table.counters.flushes++;
                op("flush", queryPtr, token);
                this.flush();
            },
            shipMark: () => this.shipSerial + 1,
            shipped: (mark) => this.shipSerial >= mark,
            release: (queryPtr, token) => {
                table.forget(token);
                op("release", queryPtr, 0);
            },
            result: (token) => table.result(token),
            settledWithin: (token, ms) => table.settledWithin(token, ms),
            noteAnswered: () => table.noteAnswered(),
            noteShipReadyAnswered: () => table.noteShipReadyAnswered(),
        };
    }

    replayStats(reset: boolean): SplitReplayStats {
        return this.remote ? (this.remote.replayStats(reset) ?? emptyReplayStats()) : this.replayer.takeStats(reset);
    }
}

/** A recorded method's per-name constants, resolved once when the wrapper is installed. */
interface RecordSite {
    readonly nested: boolean;
    readonly slot: number;
    readonly name: string;
    readonly orig: Fn;
    readonly transform: SplitTransform<SplitDevice> | undefined;
    readonly post: SplitPostRecord<SplitDevice> | undefined;
    /** Records into this site's slot, for `post`. */
    readonly emit: SplitEmit | null;
    readonly unsupported: boolean;
    readonly fence: boolean;
    readonly readbackFence: boolean;
    readonly frame: boolean;
}

let stream: SplitStream | null = null;

/**
 * Split a device the modules just created: an in-process twin, or (remote) the render worker's.
 * The first attach picks the stream's dispatcher and remote: one queue carries every kind, so
 * it replays in one place. A later device follows it — its twin is the render worker's when
 * the stream ships there, whatever it asked — and false means it asked for the render worker
 * of a stream that replays here: the caller attaches again with an in-process twin.
 */
export function attachSplit<F extends SplitDevice>(profile: SplitProfile<F>, front: F, twin: F | null,
    dispatcher: SplitDispatcher, remote: SplitRemote | null): boolean {
    stream ??= new SplitStream(dispatcher, remote);
    const shipsTo = stream.shipsTo();
    if (shipsTo && remote !== shipsTo) {
        Logger.warn(profile.logCategory, `[split] the stream ships to the render worker: this ${profile.kind} device's twin is that worker's too`);
    } else if (!shipsTo && remote && !twin) {
        Logger.warn(profile.logCategory, `[split] the stream replays in this worker: this ${profile.kind} device gets an in-process twin`);
        return false;
    }
    stream.attach(profile as unknown as SplitProfile, front, shipsTo ? null : twin);
    Logger.log(profile.logCategory, `[split] ${shipsTo ? "render-worker" : "in-process"} twin attached; the front records, the twin draws`);
    return true;
}

/** A front of the live stream: twin-only records may name it. */
export function splitRecordsFor(front: SplitDevice | undefined): front is SplitDevice {
    return stream !== null && front !== undefined && front.role === "front";
}

/** Record a synthetic twin-only call for `front` (an object the modules built, a binding). */
export function splitRecordTwinCall(front: SplitDevice, name: string, args: unknown[]): boolean {
    return stream?.recordTwinCall(front, name, args) ?? false;
}

/** `replay` supplies the twin side when the caller already holds it (the render worker's
 *  awaited report); otherwise the stream's own replayer answers. */
export function splitStats(reset = false, replay?: SplitReplayStats): (SplitStats & { attached: boolean }) | null {
    if (!stream) return null;
    const out = { attached: true, ...JSON.parse(JSON.stringify(stream.stats)) as SplitRecordStats, ...(replay ?? stream.replayStats(reset)) };
    if (reset) {
        const s = stream.stats;
        s.recorded = 0; s.recordedBytes = 0; s.droppedBytes = 0; s.fences = 0; s.frameGateParks = 0; s.earlyShips = 0;
        s.unsupported = {}; s.encodeErrors = {}; s.frontCallsDuringReplay = {};
    }
    return out;
}

export function splitFlush(): void { stream?.flush(); }

/** Test hook: the next attach starts a fresh stream on its own dispatcher. */
export function resetSplitStreamForTests(): void { stream = null; }

/** Compare front and in-process twin state with the profile's audited getters; names each
 *  getter that differs. Equal after a flush, or the stream lost or reordered something. */
export function splitAudit<F extends SplitDevice>(profile: SplitProfile<F>, fronts: Iterable<F>): { devices: number; checked: number; differences: string[] } {
    stream?.flush();
    const differences: string[] = [];
    let checked = 0;
    let count = 0;
    for (const front of fronts) {
        const twin = front.renderTwin;
        if (!twin) continue;
        count++;
        for (const [name, args] of profile.audited) {
            const f = (front as unknown as Record<string, Fn>)[name];
            const t = (twin as unknown as Record<string, Fn>)[name];
            if (typeof f !== "function" || typeof t !== "function") continue;
            checked++;
            const a = canonical(f.apply(front, args as unknown[]));
            const b = canonical(t.apply(twin, args as unknown[]));
            if (a !== b) differences.push(`${name}(${args.join(",")}): front ${a.slice(0, 160)} | twin ${b.slice(0, 160)}`);
        }
    }
    return { devices: count, checked, differences };
}

/** splitAudit for fronts whose twins are in the render worker: the front's getters are read
 *  at the flush, the twins' once the worker has replayed everything shipped up to it. */
export async function splitAuditRemote<F extends SplitDevice>(profile: SplitProfile<F>, fronts: Iterable<F>,
    request: (kind: string, payload: Record<string, unknown>) => Promise<unknown>,
): Promise<{ devices: number; checked: number; differences: string[] }> {
    if (!stream) return { devices: 0, checked: 0, differences: [] };
    stream.flush();
    const getters = profile.audited.map(([name, args]) => [name, [...args]]);
    const pending: Array<[string[], Promise<unknown>]> = [];
    for (const front of fronts) {
        const slot = stream.slotOf(front);
        if (front.renderTwin || slot === undefined) continue;
        const own = profile.audited.map(([name, args]) => {
            const f = (front as unknown as Record<string, Fn>)[name];
            return typeof f === "function" ? canonicalAnswer(f.apply(front, args as unknown[])) : "";
        });
        pending.push([own, request("audit", { slot, getters })]);
    }
    const differences: string[] = [];
    let checked = 0;
    for (const [own, answer] of pending) {
        const theirs = await answer as string[] | null;
        if (!theirs) { differences.push("render worker: no twin answered the audit"); continue; }
        profile.audited.forEach(([name, args], i) => {
            if (!own[i] && !theirs[i]) return;
            checked++;
            if (own[i] !== theirs[i]) differences.push(`${name}(${args.join(",")}): front ${own[i]!.slice(0, 160)} | twin ${String(theirs[i]).slice(0, 160)}`);
        });
    }
    return { devices: pending.length, checked, differences };
}

const canonical = canonicalAnswer;
