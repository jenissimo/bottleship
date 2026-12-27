/**
 * Render pipelines a title used in earlier sessions, built again before it asks for them.
 *
 * The driver compiles a pipeline's shaders when the pipeline is created, tens of milliseconds a
 * stage. A D3D title sets state and draws, so we learn which pipeline it needs at the draw, and
 * the synchronous createRenderPipeline there holds up the frame. The browser keeps compiled
 * shaders between sessions only in a cache of a few megabytes for every site together, less than
 * one level of a shader-heavy title.
 *
 * Attached to a device, the library remembers the descriptor of every pipeline built on it (WGSL,
 * layouts, fixed state). In the next session it builds those pipelines with
 * createRenderPipelineAsync, a few at a time and in the order the title last needed them, and a
 * synchronous request for one of them is answered with the finished object. A request it cannot
 * answer goes to the device unchanged, so the library decides only when a pipeline is compiled,
 * never which one. While the device builds one of those the library starts none of its own.
 */

import { deflate, inflate } from "../../../savestate/chunk-store";
import { Logger, LogCategory } from "../../../core/logger";
import {
    contentKey, joinBytes, opfsLibraryStore, parseLibrary, pipelineFrame, retainRecent, serializeLibrary,
    sessionFrame, textFrame, usedFrame, type DeviceRole, type LibraryPipeline, type LibraryStore, type PipelineSpec,
} from "./pipeline-library-file";
import { RecentModules } from "./shader-modules";

/** Builds in flight. The driver takes them one by one, and a synchronous build waits for those
 *  ahead of it, so more would only make that wait longer. */
const MAX_IN_FLIGHT = 2;
const KEEP_SESSIONS = 16;
const MAX_PIPELINES = 4096;
const MAX_TEXT_BYTES = 4 * 1024 * 1024;
const FLUSH_DELAY_MS = 4000;
/** From this many distinct requests on, a session of which the log knows less than a quarter has
 *  outdated it: an update changed the text of the shaders. */
const OUTDATED_FROM = 256;

/** A shader module's or a pipeline layout's text, hashed when first needed. */
class NamedText {
    private known: string | null = null;
    constructor(readonly text: string) {}
    get key(): string { return this.known ??= contentKey(this.text); }
}

type DeviceCalls = Pick<GPUDevice, "createShaderModule" | "createBindGroupLayout" | "createPipelineLayout"
    | "createRenderPipeline" | "createRenderPipelineAsync" | "pushErrorScope" | "popErrorScope">;

export interface PipelineLibraryStats {
    title: string | null;
    /** Pipelines known from earlier sessions, and how far building them has come. */
    known: number;
    built: number;
    failed: number;
    waiting: number;
    buildMs: number;
    /** Distinct pipelines the title asked for: found ready, known but not ready, never seen. */
    ready: number;
    late: number;
    fresh: number;
    /** Known ones given up because the title hardly asked for any. */
    outdated: number;
    logBytes: number;
    writeErrors: number;
}

const emptyStats = (): PipelineLibraryStats => ({
    title: null, known: 0, built: 0, failed: 0, waiting: 0, buildMs: 0, ready: 0, late: 0, fresh: 0, outdated: 0,
    logBytes: 0, writeErrors: 0,
});

export class PipelineLibrary {
    /** The title whose pipelines these are; null records and builds nothing. */
    title: string | null = null;
    private stats = emptyStats();
    private store: LibraryStore | null = null;
    private session = 0;
    private gaveUp = false;

    /** Known texts and pipelines: deflated from the log, plain from this session. */
    private texts = new Map<string, Uint8Array | string>();
    private pipelines = new Map<string, Pick<LibraryPipeline, "spec">>();
    private queue: string[] = [];

    private device: DeviceCalls | null = null;
    private next = 0;
    private inFlight = 0;
    /** The title's own builds that the device is at. */
    private awaited = 0;
    private built = new Map<string, GPURenderPipeline>();
    private requested = new Set<string>();
    private modulesByKey = new RecentModules<Promise<GPUShaderModule>>();
    private layoutsByKey = new Map<string, Promise<GPUPipelineLayout>>();

    private recorded = new Set<string>();
    private newTexts: string[] = [];
    private newPipelines: string[] = [];
    private newUses: string[] = [];
    private sessionWritten = false;
    private timer: ReturnType<typeof setTimeout> | undefined;
    private writes: Promise<void> = Promise.resolve();

    /** Route `device`'s pipeline creation through the library. A replacement device starts over. */
    attach(device: GPUDevice): void {
        const calls: DeviceCalls = {
            createShaderModule: device.createShaderModule.bind(device),
            createBindGroupLayout: device.createBindGroupLayout.bind(device),
            createPipelineLayout: device.createPipelineLayout.bind(device),
            createRenderPipeline: device.createRenderPipeline.bind(device),
            createRenderPipelineAsync: device.createRenderPipelineAsync.bind(device),
            pushErrorScope: device.pushErrorScope.bind(device),
            popErrorScope: device.popErrorScope.bind(device),
        };
        const modules = new WeakMap<GPUShaderModule, NamedText>();
        const groups = new WeakMap<GPUBindGroupLayout, string>();
        const layouts = new WeakMap<GPUPipelineLayout, NamedText>();
        device.createShaderModule = (desc) => {
            const module = calls.createShaderModule(desc);
            modules.set(module, new NamedText(desc.code));
            return module;
        };
        device.createBindGroupLayout = (desc) => {
            const layout = calls.createBindGroupLayout(desc);
            groups.set(layout, JSON.stringify([...desc.entries]));
            return layout;
        };
        device.createPipelineLayout = (desc) => {
            const layout = calls.createPipelineLayout(desc);
            const entries = [...desc.bindGroupLayouts].map((group) => group ? groups.get(group) : "null");
            if (entries.every((entry) => entry !== undefined)) layouts.set(layout, new NamedText(`[${entries.join(",")}]`));
            return layout;
        };
        const request = (desc: GPURenderPipelineDescriptor): GPURenderPipeline | null => {
            if (this.title === null || this.device !== calls) return null;
            const layout = typeof desc.layout === "string" ? undefined : layouts.get(desc.layout);
            const vertex = modules.get(desc.vertex.module);
            const fragment = desc.fragment ? modules.get(desc.fragment.module) : null;
            return layout && vertex && fragment !== undefined ? this.request(desc, layout, vertex, fragment) : null;
        };
        device.createRenderPipeline = (desc) => request(desc) ?? calls.createRenderPipeline(desc);
        device.createRenderPipelineAsync = async (desc) => {
            const ready = request(desc);
            if (ready) return ready;
            this.awaited++;
            try {
                return await calls.createRenderPipelineAsync(desc);
            } finally {
                this.awaited--;
                this.pump();
            }
        };

        this.device = calls;
        this.built.clear();
        this.requested.clear();
        this.modulesByKey.clear();
        this.layoutsByKey.clear();
        this.queue = [...this.pipelines.keys()];
        this.next = 0;
        this.pump();
    }

    /** Take over the pipelines of `gameId`, which this device role recorded in earlier sessions. */
    async open(gameId: string | null, role: DeviceRole, store?: LibraryStore): Promise<void> {
        if (gameId === this.title) return;
        void this.flush();
        const session = this.stats = emptyStats();
        this.title = session.title = (globalThis as { __noPipelineLibrary?: boolean }).__noPipelineLibrary ? null : gameId;
        this.store = this.title === null ? null : store ?? opfsLibraryStore(this.title, role);
        this.session = 1;
        this.sessionWritten = false;
        this.gaveUp = false;
        this.texts.clear();
        this.pipelines.clear();
        this.recorded.clear();
        this.built.clear();
        this.requested.clear();
        this.queue = [];
        this.next = 0;
        const from = this.store;
        const log = await from?.read().catch(() => null);
        if (!log || !from || this.store !== from) return;
        const image = parseLibrary(log), kept = retainRecent(image, KEEP_SESSIONS, MAX_PIPELINES);
        if (image.damaged || kept.pipelines.size < image.pipelines.size) this.write(() => from.replace(serializeLibrary(kept)));
        this.session = image.session + 1;
        session.logBytes = log.length;
        session.known = kept.pipelines.size;
        for (const [key, deflated] of kept.texts) if (!this.texts.has(key)) this.texts.set(key, deflated);
        for (const [key, pipeline] of kept.pipelines) this.pipelines.set(key, pipeline);
        this.queue = [...kept.pipelines.keys()];
        this.pump();
    }

    getStats(): PipelineLibraryStats {
        return { ...this.stats, waiting: this.queue.length - this.next + this.inFlight };
    }

    /** Append what this session added. Runs by itself a few seconds after a new pipeline. */
    flush(): Promise<void> {
        clearTimeout(this.timer);
        this.timer = undefined;
        const store = this.store;
        if (!store || !this.newUses.length) return this.writes;
        const texts = this.newTexts.map((key) => [key, this.texts.get(key) as string] as const);
        const specs = this.newPipelines.map((key) => this.pipelines.get(key)!.spec);
        const tail = [...specs.map(pipelineFrame), ...(this.sessionWritten ? [] : [sessionFrame(this.session)]), usedFrame(this.newUses)];
        this.sessionWritten = true;
        this.newTexts = [];
        this.newPipelines = [];
        this.newUses = [];
        return this.write(async () => {
            const frames: Uint8Array[] = [];
            for (const [key, text] of texts) frames.push(textFrame(key, await deflate(new TextEncoder().encode(text))));
            await store.append(joinBytes([...frames, ...tail]));
        });
    }

    /** A write that fails (quota, a closed tab) loses hints; the next session compiles on demand. */
    private write(run: () => Promise<void>): Promise<void> {
        const stats = this.stats;
        return this.writes = this.writes.then(run).catch(() => { stats.writeErrors++; });
    }

    private request(desc: GPURenderPipelineDescriptor, layout: NamedText, vertex: NamedText, fragment: NamedText | null): GPURenderPipeline | null {
        const { layout: _layout, label: _label, vertex: { module: _vs, ...vertexState }, fragment: fragmentDesc, ...fixed } = desc;
        const state: PipelineSpec["state"] = { ...fixed, vertex: vertexState };
        if (fragmentDesc) {
            const { module: _fs, ...fragmentState } = fragmentDesc;
            state.fragment = fragmentState;
        }
        const spec = JSON.stringify({ layout: layout.key, vertex: vertex.key, fragment: fragment?.key ?? null, state } satisfies PipelineSpec);
        const key = contentKey(spec);
        const ready = this.built.get(key) ?? null;
        if (!this.requested.has(key)) {
            this.requested.add(key);
            if (ready) this.stats.ready++;
            else if (this.pipelines.has(key)) this.stats.late++;
            else this.stats.fresh++;
        }
        this.record(key, spec, [layout, vertex, fragment]);
        const asked = this.requested.size;
        if (!this.gaveUp && this.stats.known > 0 && asked >= OUTDATED_FROM && 4 * (asked - this.stats.fresh) < asked) this.giveUpUnused();
        return ready;
    }

    /** Stop building what this title no longer asks for. The jump in the session's number makes the
     *  next open() drop it from the log. */
    private giveUpUnused(): void {
        this.gaveUp = true;
        this.queue = [];
        this.next = 0;
        for (const key of this.pipelines.keys()) {
            if (this.recorded.has(key)) continue;
            this.pipelines.delete(key);
            this.built.delete(key);
            this.stats.outdated++;
        }
        this.session += KEEP_SESSIONS;
        this.sessionWritten = false;
        this.newUses = [...this.recorded];
    }

    private record(key: string, spec: string, texts: Array<NamedText | null>): void {
        if (this.recorded.has(key)) return;
        if (!this.pipelines.has(key)) {
            // Only this session's count: an update can replace every shader, and what the log holds of
            // the old ones must not keep the new ones out. open() trims the log, newest first.
            if (this.recorded.size >= MAX_PIPELINES) return;
            this.pipelines.set(key, { spec });
            this.newPipelines.push(key);
            for (const text of texts) {
                if (!text || this.texts.has(text.key)) continue;
                this.texts.set(text.key, text.text);
                this.newTexts.push(text.key);
            }
        }
        this.recorded.add(key);
        this.newUses.push(key);
        this.timer ??= setTimeout(() => { void this.flush(); }, FLUSH_DELAY_MS);
    }

    private pump(): void {
        const device = this.device;
        if (!device || this.title === null || this.awaited > 0) return;
        while (this.inFlight < MAX_IN_FLIGHT && this.next < this.queue.length) {
            const key = this.queue[this.next++]!;
            if (this.requested.has(key)) continue;
            this.inFlight++;
            void this.prebuild(device, key, this.stats).finally(() => { this.inFlight--; this.pump(); });
        }
        if (this.inFlight === 0) {
            this.modulesByKey.clear();
            this.layoutsByKey.clear();
        }
    }

    private async prebuild(device: DeviceCalls, key: string, stats: PipelineLibraryStats): Promise<void> {
        try {
            const spec = JSON.parse(this.pipelines.get(key)!.spec) as PipelineSpec;
            const create = <T>(name: string, make: (text: string) => T): Promise<T> =>
                this.text(name).then((text) => scoped(device, () => make(text)));
            const module = (name: string) => this.modulesByKey.get(name, () => create(name, (code) => device.createShaderModule({ code })));
            let layoutReady = this.layoutsByKey.get(spec.layout);
            if (!layoutReady) this.layoutsByKey.set(spec.layout, layoutReady = create(spec.layout, (text) => device.createPipelineLayout({
                bindGroupLayouts: (JSON.parse(text) as Array<GPUBindGroupLayoutEntry[] | null>)
                    .map((entries) => entries && device.createBindGroupLayout({ entries })),
            })));
            const [layout, vertex, fragment] = await Promise.all([
                layoutReady,
                module(spec.vertex), spec.fragment === null ? null : module(spec.fragment),
            ]);
            if (this.device !== device || stats !== this.stats || this.requested.has(key)) return;
            const started = performance.now();
            const pipeline = await device.createRenderPipelineAsync({
                ...spec.state, layout, vertex: { ...spec.state.vertex, module: vertex },
                fragment: fragment && spec.state.fragment ? { ...spec.state.fragment, module: fragment } : undefined,
            });
            if (this.device !== device || stats !== this.stats) return;
            this.built.set(key, pipeline);
            stats.built++;
            stats.buildMs += performance.now() - started;
        } catch (error) {
            // Another adapter, or a pipeline that never was valid: the title's own request answers for it.
            if (stats.failed++ === 0) Logger.warn(LogCategory.SYSTEM, `[WEBGPU] a remembered pipeline did not build: ${error}`);
        }
    }

    private async text(key: string): Promise<string> {
        const stored = this.texts.get(key);
        if (stored === undefined) throw new Error(`text ${key} is gone`);
        const text = typeof stored === "string" ? stored : new TextDecoder().decode(await inflate(stored, MAX_TEXT_BYTES));
        if (contentKey(text) !== key) throw new Error(`text ${key} is damaged`);
        return text;
    }
}

/** Create an object whose validation error is ours to drop, not the device's uncaptured one. */
function scoped<T>(device: DeviceCalls, make: () => T): T {
    device.pushErrorScope("validation");
    try {
        return make();
    } finally {
        void device.popErrorScope().catch(() => undefined);
    }
}

/** This worker's library: one title and one GPU device at a time. */
// @transient(a cache of compiled pipelines keyed by title; open() replaces its content when the title changes)
export const pipelineLibrary = new PipelineLibrary();
