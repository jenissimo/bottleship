import type { GammaRampData } from "../../core/gamma-service";
/**
 * The split engine's render worker.
 *
 * Replays the fronts' queue — ring entries and recorded calls — into render twins on this
 * worker's one GPUDevice, each built by the twin kind its front's profile names
 * (twin-kinds.ts). It has no guest memory and no emulator: the stream carries every byte a
 * call needs, and the registries the ring handlers read are filled by twin-only records.
 * Messages are handled strictly in arrival order, so a request is answered only after every
 * batch shipped before it has been replayed.
 */

import { WBUF_ARG_PAYLOAD } from "../../core/thunking/wbuf-format";
import { isRingRegistration, walkSplitQueue, type EntryGate } from "./queue-walk";
import { RENDER_TWIN_KINDS } from "./twin-kinds";
import { REPLY_LATER, type RenderRequest, type RenderTwinFactory, type RenderTwinHost } from "./render-twin";
import type { SplitDevice } from "./types";
import type { SplitQueryResult } from "./remote-state";
import { PictureBellRope, sharedNow, type FinishedPicture, type PictureBellLine } from "./picture-bell";

type RingHandler = (mem8: Uint8Array, mem32: Uint32Array, ptr: number) => void;

/** `kinds`: the twin kinds to load before reporting ready (the API that started the worker). */
interface InitMessage { type: "init"; webgl2: boolean; flags: Record<string, unknown>; kinds: string[] }
interface TwinMessage { type: "twin"; slot: number; kind: string; options: Record<string, unknown> }
interface QueueMessage {
    type: "queue"; batch: number; bytes: ArrayBuffer; end: number; splitRecordId: number;
    methodBase: number; methodNames: string[]; handlers: Array<[number, string, number]> | null;
}
interface FlagsMessage { type: "flags"; flags: Record<string, unknown> }
/** The emulator worker's present target and quality: the internal scale is resolved from them. */
interface TargetMessage { type: "target"; width: number; height: number; quality: unknown }
interface GammaMessage { type: "gamma"; ramp: GammaRampData | null }
/** The running title: this device builds the pipelines it recorded for that title before. */
interface PipelineLibraryMessage { type: "pipelineLibrary"; gameId: string | null }
interface BundledPipelinesMessage { type: "bundledPipelines"; log: Uint8Array }
interface PictureBellMessage { type: "pictureBell"; line: PictureBellLine | null }
type InMessage = InitMessage | TwinMessage | QueueMessage | RenderRequest | FlagsMessage | TargetMessage | GammaMessage | PipelineLibraryMessage | BundledPipelinesMessage | PictureBellMessage;

// Filled by init: the modules are imported only after the flags they read at load are set.
let replayer: import("./replay").SplitReplayer | null = null;
// @transient(render-worker lifetime: a twin kind stays loaded for the worker, which no guest session owns)
const loadedKinds = new Map<string, RenderTwinFactory>();
// @transient(render-worker lifetime: the kind each twin slot was built by, for as long as the twin lives)
const slotKinds = new Map<number, string>();
const handlersByName = new Map<string, RingHandler>();
let handlerTable: Array<RingHandler | null> = [];
// @transient(render-worker lifetime: registered with the ring handlers of the same kind)
const gatesByName = new Map<string, EntryGate>();
// @transient(render-worker lifetime: rebuilt with the handler table)
let gateTable: Array<EntryGate | null> = [];
let argCounts = new Int32Array(0);
// @transient(render-worker lifetime: the last handler table shipped, rebuilt when a later kind adds ring handlers)
let lastHandlers: { entries: Array<[number, string, number]>; splitRecordId: number } | null = null;
const unknownIds = new Set<number>();
const walk = { batches: 0, entries: 0, records: 0, unknown: 0, malformed: 0, handlerThrows: 0 };
// @transient(render-worker lifetime: the emulator worker sends it again when it has another CPU)
let pictureBell: PictureBellRope | null = null;
// @transient(render-worker lifetime: a count that no bell starts again)
let pictures = 0;
// @transient(render-worker lifetime: the picture of the batch that is replayed)
let pictureSent: FinishedPicture | null = null;
const finishPicture = (): FinishedPicture => ({ number: ++pictures, finishedAt: sharedNow() });
let presentCanvas: OffscreenCanvas | null = null;
let renderBackend: import("../../backends/webgpu/webgpu-backend").WebGPUBackend | null = null;
/** This worker's device lifecycle as [status, generation]: the fronts' loss source. */
let gpuSnapshot: (() => [string, number]) | null = null;
/** GPU errors since the last retired batch, collapsed by kind|site|message; they ride back with
 *  it so the emulator worker's census — the one `report()` reads — sees this device too. */
const pendingGpuErrors = new Map<string, [string, string, string, number]>();

function post(msg: unknown): void {
    (self as unknown as Worker).postMessage(msg);
}

function applyFlags(flags: Record<string, unknown>): void {
    for (const [k, v] of Object.entries(flags)) (globalThis as Record<string, unknown>)[k] = v;
}

const host: RenderTwinHost = {
    backend: () => {
        if (!renderBackend) throw new Error("render worker: twin before the backend");
        return renderBackend;
    },
    postFrame: (slot, bitmap, meta) => {
        pictureSent = finishPicture();
        (self as unknown as Worker).postMessage({ type: "frame", slot, bitmap, meta, picture: pictureSent }, [bitmap]);
    },
    captureRingHandlers: (register) => captureRingHandlers(register),
    gateRingHandler: (name, gate) => { gatesByName.set(name, gate); },
    scheduleQueryResults: () => scheduleQueryResults(),
};

async function loadKind(kind: string): Promise<RenderTwinFactory> {
    const loaded = loadedKinds.get(kind);
    if (loaded) return loaded;
    const descriptor = RENDER_TWIN_KINDS[kind];
    if (!descriptor) throw new Error(`render worker: no twin kind "${kind}"`);
    const factory = await descriptor.load(host);
    loadedKinds.set(kind, factory);
    // Its ring handlers name entries the current table could not resolve.
    if (lastHandlers) rebuildHandlerTable(lastHandlers.entries, lastHandlers.splitRecordId);
    return factory;
}

async function init(msg: InitMessage): Promise<void> {
    applyFlags(msg.flags);
    const [{ SplitReplayer }, { WebGPUBackend }, { System }, gpuErrors, lifecycle] = await Promise.all([
        import("./replay"),
        import("../../backends/webgpu/webgpu-backend"),
        import("../../core/system"),
        import("../../core/gpu-error-log"),
        import("../../core/gpu/gpu-device-lifecycle"),
    ]);
    gpuErrors.setGpuErrorForwarder((kind, site, message) => {
        const key = `${kind}|${site}|${message}`;
        const seen = pendingGpuErrors.get(key);
        if (seen) seen[3]++;
        else pendingGpuErrors.set(key, [kind, site, message, 1]);
    });
    for (const kind of msg.kinds) await loadKind(kind);

    const backend = new WebGPUBackend();
    // Resized to the emulator worker's canvas by the first `target` message, before any queue.
    presentCanvas = new OffscreenCanvas(1024, 768);
    if (msg.webgl2) await backend.initializeWebGL2(presentCanvas, true);
    else await backend.initialize(presentCanvas);
    renderBackend = backend;
    System.getInstance().services.render.setBackend(backend);
    gpuSnapshot = () => [lifecycle.gpuDeviceLifecycle.status(), lifecycle.gpuDeviceLifecycle.generation()];
    // Posted at the transition, not with the next batch: a guest whose Present now fails may
    // stop shipping batches, and its cooperative-level poll must still see the change.
    lifecycle.registerGpuDeviceObserver("split-render-worker", {
        onDeviceLost: () => post({ type: "gpuLifecycle", gpu: gpuSnapshot!() }),
        onDeviceRecreated: () => post({ type: "gpuLifecycle", gpu: gpuSnapshot!() }),
    });
    replayer = new SplitReplayer();
    post({ type: "ready", gpu: gpuSnapshot(), timestampQuery: backend.getDevice()?.features.has("timestamp-query") === true });
}

/** Run the front's handler registration against a dispatcher that keeps only the ring handlers,
 *  keyed as the front's names table spells them ("dll:function"). */
function captureRingHandlers(register: (dispatcher: never) => void): void {
    const keep = (dll: string, name: string, ...rest: unknown[]): void => {
        const handler = rest.find((r) => typeof r === "function") as RingHandler | undefined;
        if (handler) handlersByName.set(`${dll.toLowerCase()}:${name}`, handler);
    };
    const dispatcher = new Proxy({} as Record<string, unknown>, {
        get: (_t, prop) => {
            if (typeof prop !== "string") return undefined;
            if (isRingRegistration(prop)) return keep;
            // Guest stubs and FastPath traps belong to the front; declining them is the answer.
            if (prop.includes("Guest") || prop.includes("IncRef")) return undefined;
            if (prop === "wbufDeferring") return () => false;
            return () => undefined;
        },
    });
    register(dispatcher as never);
}

function rebuildHandlerTable(entries: Array<[number, string, number]>, splitRecordId: number): void {
    lastHandlers = { entries, splitRecordId };
    let max = splitRecordId;
    for (const [id] of entries) if (id > max) max = id;
    handlerTable = new Array(max + 1).fill(null);
    gateTable = new Array(max + 1).fill(null);
    argCounts = new Int32Array(max + 1);
    for (const [id, name, argCount] of entries) {
        const sep = name.indexOf(":");
        const key = `${name.slice(0, sep).toLowerCase()}:${name.slice(sep + 1)}`;
        const handler = handlersByName.get(key);
        if (!handler) { unknownIds.add(id); continue; }
        handlerTable[id] = handler;
        gateTable[id] = gatesByName.get(key) ?? null;
        argCounts[id] = argCount;
    }
    argCounts[splitRecordId] = WBUF_ARG_PAYLOAD;
    gateTable[splitRecordId] = (m32, ptr) => replayer!.recordGate(m32, ptr);
}

async function replayQueue(msg: QueueMessage): Promise<void> {
    if (!replayer) throw new Error("render worker: queue before init");
    if (msg.handlers) rebuildHandlerTable(msg.handlers, msg.splitRecordId);
    for (let i = 0; i < msg.methodNames.length; i++) replayer.methodNames[msg.methodBase + i] = msg.methodNames[i]!;
    const u8 = new Uint8Array(msg.bytes);
    const u32 = new Uint32Array(msg.bytes, 0, msg.bytes.byteLength >>> 2);
    const r = replayer;
    walk.batches++;
    for (let from = 0; ;) {
        const result = walkSplitQueue(u8, u32, msg.end, handlerTable, argCounts, msg.splitRecordId,
            (m8, m32, ptr) => r.replayRecord(m8, m32, ptr), gateTable, from);
        walk.entries += result.entries;
        walk.records += result.records;
        walk.unknown += result.unknown;
        walk.handlerThrows += result.handlerThrows;
        if (result.malformedAt >= 0) {
            walk.malformed++;
            post({ type: "error", message: `queue batch ${msg.batch}: no stride at +${result.malformedAt}; rest of batch dropped` });
        }
        if (result.firstThrow && walk.handlerThrows <= 3) post({ type: "error", message: result.firstThrow });
        if (!result.paused) break;
        await result.paused.settled;
        from = result.paused.offset;
    }
    const errors = pendingGpuErrors.size ? [...pendingGpuErrors.values()] : undefined;
    pendingGpuErrors.clear();
    for (const twin of r.twins.values()) twin.submitSplitQueries?.();
    const results = collectQueryResults();
    // The batch's buffer goes back for the next ship to fill: a fresh megabyte-sized buffer per
    // frame costs its page faults on the guest thread. Transferring detaches it here, so a view a
    // handler kept past the walk reads nothing rather than the next frame's bytes.
    (self as unknown as Worker).postMessage({
        type: "retired", batch: msg.batch, gpuErrors: errors, gpu: gpuSnapshot?.(),
        queryResults: results.length ? results : undefined, bytes: msg.bytes,
    }, [msg.bytes]);
    if (pictureSent) pictureBell?.ring(pictureSent.number);
    pictureSent = null;
    drainQueryReadbacks();
}

function collectQueryResults(): SplitQueryResult[] {
    const out: SplitQueryResult[] = [];
    if (!replayer) return out;
    for (const twin of replayer.twins.values()) {
        if (!twin.collectSplitQueryResults) continue;
        for (const r of twin.collectSplitQueryResults()) out.push(r);
    }
    return out;
}

// @transient(coalescing flag: true only between a settled batch and the post it queued in the same turn)
let queryPostScheduled = false;

/** Occlusion/timestamp values land when their readback maps, after the batch retired: each
 *  settled batch sends what became answerable on its own, off the message chain so replay is
 *  not held up. Batches settling in one turn share a message; collect() reports a generation
 *  once, so this and `retired` cannot both carry it. */
function scheduleQueryResults(): void {
    if (queryPostScheduled) return;
    queryPostScheduled = true;
    queueMicrotask(() => {
        queryPostScheduled = false;
        const results = collectQueryResults();
        if (results.length) post({ type: "queryResults", queryResults: results });
    });
}

let queryDrainScheduled = false;

/** A submit made by an async replay (a twin Present awaiting its frame) can make a generation
 *  answerable without a readback: collect once those replays settle. */
function drainQueryReadbacks(): void {
    if (queryDrainScheduled || !replayer) return;
    queryDrainScheduled = true;
    void replayer.settled().finally(() => {
        queryDrainScheduled = false;
        scheduleQueryResults();
    });
}

/** The twins one kind built, by slot. */
function twinsOfKind(kind: string): Map<number, SplitDevice> {
    const out = new Map<number, SplitDevice>();
    for (const [slot, twin] of replayer?.twins ?? []) if (slotKinds.get(slot) === kind) out.set(slot, twin);
    return out;
}

/** The first loaded kind's perf ledger: the API that started the worker. */
function perfSnapshot(): unknown {
    for (const factory of loadedKinds.values()) if (factory.perfSnapshot) return factory.perfSnapshot();
    return null;
}

/** A request only a kind answers; undefined when none does. */
async function kindRequest(msg: RenderRequest): Promise<unknown> {
    for (const [kind, descriptor] of Object.entries(RENDER_TWIN_KINDS)) {
        const handler = descriptor.requests?.[msg.kind];
        if (!handler) continue;
        return await handler(msg, {
            twins: twinsOfKind(kind),
            factory: loadedKinds.get(kind) ?? null,
            reply: (value) => post({ type: "reply", id: msg.id, value }),
        });
    }
    return undefined;
}

async function answer(msg: RenderRequest): Promise<void> {
    let value: unknown = null;
    try {
        switch (msg.kind) {
            case "packet": {
                if (!renderBackend || !presentCanvas) throw new Error("packet before render worker initialization");
                const { replayRenderPacket } = await import("./render-packets");
                const reply = await replayRenderPacket(renderBackend, presentCanvas, msg);
                const gpuErrors = pendingGpuErrors.size ? [...pendingGpuErrors.values()] : undefined;
                pendingGpuErrors.clear();
                const picture = reply.transfer.some(part => part instanceof ImageBitmap) ? finishPicture() : undefined;
                (self as unknown as Worker).postMessage({ type: "reply", id: msg.id, value: reply.value, gpuErrors, picture }, reply.transfer);
                if (picture) pictureBell?.ring(picture.number);
                return;
            }
            case "stats":
                value = {
                    replay: replayer?.takeStats(msg.reset === true) ?? null,
                    walk: { ...walk, unknownIds: [...unknownIds].slice(0, 32), handlersKnown: handlersByName.size },
                    perf: perfSnapshot(),
                    queries: replayer
                        ? [...replayer.twins].filter(([, t]) => t.splitQueryHostCounters)
                            .map(([slot, t]) => ({ slot, ...t.splitQueryHostCounters!() }))
                        : null,
                    gpu: gpuSnapshot?.() ?? null,
                };
                break;
            case "audit": {
                // splitAuditRemote: the twin's side of each audited getter, in stream order.
                const twin = replayer?.twins.get(msg.slot ?? 0) as unknown as Record<string, (...a: unknown[]) => unknown> | undefined;
                const getters = (msg as unknown as { getters?: Array<[string, unknown[]]> }).getters ?? [];
                const { canonicalAnswer } = await import("./replay");
                value = twin ? getters.map(([name, args]) => typeof twin[name] === "function" ? canonicalAnswer(twin[name]!(...args)) : "") : null;
                break;
            }
            case "textureData": {
                // Stream order already put every batch shipped before this request ahead of it;
                // the readbacks those batches started finish asynchronously.
                await replayer?.settled();
                const twin = replayer?.twins.get(msg.slot ?? 0);
                value = { data: twin?.copyTextureShadow(msg.texPtr ?? 0) ?? null, answer: replayer?.lastAsyncAnswer.get(msg.method ?? "") };
                break;
            }
            case "gpuCensus": {
                const census = await import("../../core/gpu/gpu-resource-census");
                const opts = msg as unknown as { arm?: boolean; sites?: boolean; reset?: boolean };
                if (opts.arm) census.armGpuResourceCensus("renderWorker", { sites: opts.sites, reset: opts.reset });
                value = census.gpuResourceCensus();
                break;
            }
            case "pipelineLibrary": {
                const { pipelineLibrary } = await import("../../backends/webgpu/shared/pipeline-library");
                value = pipelineLibrary.getStats();
                break;
            }
            case "pipelineSources": {
                const { pipelineLibrary } = await import("../../backends/webgpu/shared/pipeline-library");
                value = (await pipelineLibrary.exportSources())?.log ?? null;
                break;
            }
            case "markThread":
                // harness threadMarks: names this thread in a trace (analyze-trace --thread split-render).
                performance.mark("bottleship.thread", { detail: "split-render" });
                value = true;
                break;
            case "loseDevice":
                // Harness: the real loss path of this worker's device (WebGPUBackend.forceDeviceLoss).
                value = renderBackend ? await renderBackend.forceDeviceLoss() : null;
                break;
            case "savestateBackbuffer": {
                const twin = replayer?.twins.get(msg.slot ?? 0);
                if (!twin?.readSavestateBackbuffer) throw new Error("the render twin is unavailable");
                value = { backbuffer: await twin.readSavestateBackbuffer() };
                break;
            }
            case "savestateDepth": {
                const twin = replayer?.twins.get(msg.slot ?? 0);
                if (!twin?.readSavestateDepth) throw new Error("the render twin is unavailable");
                value = { depth: await twin.readSavestateDepth() };
                break;
            }
            case "presentedRgba": {
                const twin = replayer?.twins.get(msg.slot ?? 0);
                value = twin?.readPresentedRgba ? await twin.readPresentedRgba() : null;
                break;
            }
            case "capture": {
                const twin = replayer?.twins.get(msg.slot ?? 0);
                const blob = twin?.capturePresentedLayer ? await twin.capturePresentedLayer() : null;
                value = blob ? new Uint8Array(await blob.arrayBuffer()) : null;
                break;
            }
            default: {
                const answered = await kindRequest(msg);
                if (answered === REPLY_LATER) return;
                value = answered === undefined ? { error: `unknown request ${msg.kind}` } : answered;
            }
        }
    } catch (e) {
        value = { error: String(e) };
    }
    post({ type: "reply", id: msg.id, value });
}

let chain: Promise<void> = Promise.resolve();

self.onmessage = (e: MessageEvent<InMessage>) => {
    const msg = e.data;
    chain = chain.then(async () => {
        switch (msg.type) {
            case "init": await init(msg); break;
            case "flags": applyFlags(msg.flags); break;
            case "pictureBell": pictureBell = msg.line && new PictureBellRope(msg.line); break;
            case "pipelineLibrary": {
                const { pipelineLibrary } = await import("../../backends/webgpu/shared/pipeline-library");
                await pipelineLibrary.open(msg.gameId, "render");
                break;
            }
            case "bundledPipelines": {
                const { pipelineLibrary } = await import("../../backends/webgpu/shared/pipeline-library");
                await pipelineLibrary.bring(Promise.resolve(msg.log));
                break;
            }
            case "gamma": {
                if (!renderBackend) throw new Error("render worker: gamma before init");
                const ramp = msg.ramp;
                if (ramp) renderBackend.updateGammaLUT(ramp.red, ramp.green, ramp.blue, ramp.isIdentity);
                else renderBackend.clearGammaLUT();
                break;
            }
            case "target": {
                if (!presentCanvas) throw new Error("render worker: target before init");
                const width = Math.max(1, msg.width | 0), height = Math.max(1, msg.height | 0);
                if (presentCanvas.width !== width) presentCanvas.width = width;
                if (presentCanvas.height !== height) presentCanvas.height = height;
                const { EmulatorConfig } = await import("../../core/emulator-config-manager");
                EmulatorConfig.getInstance().quality = msg.quality as never;
                break;
            }
            case "twin": {
                if (!replayer) throw new Error("render worker: twin before init");
                const factory = await loadKind(msg.kind);
                replayer.addTwin(msg.slot, factory.create(msg.slot, msg.options), factory.logCategory);
                slotKinds.set(msg.slot, msg.kind);
                break;
            }
            case "queue": await replayQueue(msg); break;
            case "request": await answer(msg); break;
        }
    }).catch((err) => {
        post({ type: "error", message: `${msg.type}: ${String((err as Error)?.stack ?? err)}` });
    });
};
