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
 * createRenderPipelineAsync, several at a time and in the order the title last needed them, and a
 * synchronous request for one of them is answered with the finished object. A request it cannot
 * answer goes to the device unchanged, so the library decides only when a pipeline is compiled,
 * never which one. While the device builds one of those the library starts none of its own.
 *
 * Where a backend can say what a pipeline was made from (rememberSource), that is what is remembered:
 * the title's own shaders and state. The descriptor is then made again by the linker of the day
 * (makeSources), and a bundle can bring the list of a title nobody has played on this machine yet.
 */

import { deflate, inflate } from "../../../savestate/chunk-store";
import { Logger, LogCategory } from "../../../core/logger";
import {
    bundleLog, contentKey, joinBytes, opfsLibraryStore, parseLibrary, pipelineFrame, retainRecent, serializeLibrary,
    predatesSources, sessionFrame, textFrame, usedFrame, type DeviceRole, type LibraryImage, type LibraryPipeline, type LibraryStore,
    type PipelineSource, type PipelineSpec,
} from "./pipeline-library-file";
import { BuildWidth } from "./build-width";
import { RecentModules } from "./shader-modules";

/** How far the library looks past pipelines whose shaders are being built. */
const MAX_PASSED_OVER = 64;
const KEEP_SESSIONS = 16;
const MAX_PIPELINES = 4096;
const MAX_TEXT_BYTES = 4 * 1024 * 1024;
const FLUSH_DELAY_MS = 4000;
/** From this many distinct requests on, a session of which the log knows less than a quarter has
 *  outdated it: an update changed the text of the shaders. */
const OUTDATED_FROM = 256;

/** A text a pipeline names, hashed when first needed. */
export class NamedText {
    private known: string | null = null;
    constructor(readonly text: string) {}
    get key(): string { return this.known ??= contentKey(this.text); }
}

/** What the title made a pipeline of. */
export interface TitlePipeline extends Omit<PipelineSource, "program" | "vertex" | "fragment"> {
    program: NamedText;
    vertex: NamedText;
    fragment: NamedText | null;
}

/** A backend's way back from a source and the texts it names to the descriptor. */
export interface SourceMaker {
    make(source: PipelineSource, texts: { program: string; vertex: string; fragment: string | null }): GPURenderPipelineDescriptor;
    /** Nothing is left to make for now. */
    rest(): void;
}

/** A known pipeline whose turn it is. */
interface Due { key: string; spec: PipelineSpec | PipelineSource; shaders: string }

type DeviceCalls = Pick<GPUDevice, "createShaderModule" | "createBindGroupLayout" | "createPipelineLayout"
    | "createRenderPipeline" | "createRenderPipelineAsync" | "pushErrorScope" | "popErrorScope">;

export interface PipelineLibraryStats {
    title: string | null;
    /** Pipelines known from earlier sessions or from the bundle, and how far building them has come. */
    known: number;
    /** Those only the bundle knew. */
    bundled: number;
    /** How many are built at a time, and what a new shader took at the widths tried before. */
    width: number;
    widths: ReadonlyArray<readonly [width: number, ms: number]>;
    built: number;
    failed: number;
    waiting: number;
    buildMs: number;
    /** Making descriptors out of sources, on this thread. */
    makeMs: number;
    /** Distinct pipelines the title asked for: found ready, known but not ready, never seen. */
    ready: number;
    late: number;
    fresh: number;
    /** Known ones given up because the title hardly asked for any. */
    outdated: number;
    logBytes: number;
    writeErrors: number;
}

// @transient(a constant)
const NO_LOG: Promise<Uint8Array | null> = Promise.resolve(null);

const emptyStats = (): PipelineLibraryStats => ({
    title: null, known: 0, bundled: 0, width: 0, widths: [], built: 0, failed: 0, waiting: 0, buildMs: 0, makeMs: 0, ready: 0, late: 0, fresh: 0, outdated: 0,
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
    /** What this title's own log holds, texts and pipelines. The rest is the bundle's. */
    private logged = new Set<string>();
    private queue: string[] = [];
    /** Sources whose backend has yet to come, by API. */
    private idle = new Map<string, string[]>();
    private makers = new Map<string, SourceMaker>();
    private sources = new WeakMap<GPURenderPipelineDescriptor, TitlePipeline>();

    private device: DeviceCalls | null = null;
    private next = 0;
    private readonly width: BuildWidth;
    /** The shaders of the builds in flight. The driver knows them only when a build has ended, so another
     *  pipeline of the same ones, with other fixed state, waits here and then costs next to nothing. */
    private building = new Set<string>();
    private passedOver: Due[] = [];
    /** The title's own builds that the device is at. */
    private awaited = 0;
    private textsOf: (desc: GPURenderPipelineDescriptor) => DescriptorTexts | null = () => null;
    /** The shaders this device has compiled, by stage and text. */
    private compiled = new Set<string>();
    /** By the key of the descriptor. */
    private built = new Map<string, GPURenderPipeline>();
    private requested = new Set<string>();
    /** The source each descriptor was first made of. Others lead to it too: they differ in what its shaders ignore. */
    private sourceOf = new Map<string, string>();
    /** Those others, each with that first one. */
    private echoes = new Map<string, string>();
    private asked = 0;
    private modulesByKey = new RecentModules<Promise<GPUShaderModule>>();
    private layoutsByKey = new Map<string, Promise<GPUPipelineLayout>>();

    private recorded = new Set<string>();
    private newTexts: string[] = [];
    private newPipelines: string[] = [];
    private newUses: string[] = [];
    private sessionWritten = false;
    private timer: ReturnType<typeof setTimeout> | undefined;
    private writes: Promise<void> = Promise.resolve();

    constructor(processors = globalThis.navigator?.hardwareConcurrency ?? 0) {
        this.width = new BuildWidth(processors);
    }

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
        const textsOf = (desc: GPURenderPipelineDescriptor): DescriptorTexts | null => {
            const layout = typeof desc.layout === "string" ? undefined : layouts.get(desc.layout);
            const vertex = modules.get(desc.vertex.module);
            const fragment = desc.fragment ? modules.get(desc.fragment.module) : null;
            return layout && vertex && fragment !== undefined ? [layout, vertex, fragment] : null;
        };
        const request = (desc: GPURenderPipelineDescriptor): GPURenderPipeline | null => {
            const texts = this.title === null || this.device !== calls ? null : textsOf(desc);
            return texts && this.request(desc, texts);
        };
        this.textsOf = textsOf;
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
        this.compiled.clear();
        this.built.clear();
        this.requested.clear();
        this.sourceOf.clear();
        this.echoes.clear();
        this.asked = 0;
        this.modulesByKey.clear();
        this.layoutsByKey.clear();
        for (const maker of this.makers.values()) maker.rest();
        this.idle.clear();
        this.queue = [...this.pipelines.keys()];
        this.passedOver = [];
        this.next = 0;
        this.pump();
    }

    /** `desc`, which a pipeline is about to be created from, was made of `source`. */
    rememberSource(desc: GPURenderPipelineDescriptor, source: TitlePipeline): void {
        if (this.title !== null) this.sources.set(desc, source);
    }

    /** From now on `maker` can make the descriptors of `api`'s sources, on the attached device. */
    makeSources(api: string, maker: SourceMaker): void {
        this.makers.set(api, maker);
        this.queue.push(...this.idle.get(api) ?? []);
        this.idle.delete(api);
        this.pump();
    }

    /** The log a bundle can carry: every source known here, one for each pipeline as far as they were made. Null from a
     *  library that made none: it only holds what earlier sessions and the bundle knew, and the drawing one has that too. */
    async exportSources(): Promise<{ log: Uint8Array; pipelines: number } | null> {
        if (this.asked === 0 && this.sourceOf.size === 0) return null;
        const texts = new Map<string, Uint8Array>();
        for (const [key, text] of this.texts) texts.set(key, typeof text === "string" ? await deflate(new TextEncoder().encode(text)) : text);
        // Asked for in this session first, then as they were read.
        const pipelines = new Map<string, LibraryPipeline>();
        for (const key of [...this.recorded, ...this.pipelines.keys()]) {
            const spec = this.pipelines.get(key)?.spec, first = this.echoes.get(key);
            if (spec && !pipelines.has(key) && !(first !== undefined && this.pipelines.has(first))) pipelines.set(key, { spec, session: 1, order: pipelines.size });
        }
        return bundleLog([{ session: 1, texts, pipelines, damaged: false }]);
    }

    /** The log the title's bundle has, for the libraries of other devices. */
    bundled: Promise<Uint8Array | null> = NO_LOG;
    private opened: Promise<void> = Promise.resolve();

    /** Take over the pipelines of `gameId` that this device role recorded in earlier sessions. */
    open(gameId: string | null, role: DeviceRole, store?: LibraryStore): Promise<void> {
        return gameId === this.title ? this.opened : this.opened = this.openLog(gameId, role, store);
    }

    /** And, after them, those of the log its bundle brings. */
    async bring(bundled: Promise<Uint8Array | null>): Promise<void> {
        const session = this.stats;
        if (this.title === null) return;
        this.bundled = bundled;
        const [log] = await Promise.all([bundled, this.opened]);
        if (!log || session !== this.stats) return;
        const before = this.pipelines.size;
        this.take(retainRecent(parseLibrary(log), Infinity, Math.max(0, MAX_PIPELINES - before)));
        session.bundled = this.pipelines.size - before;
        session.known += session.bundled;
        this.pump();
    }

    private take(image: LibraryImage): void {
        for (const [key, deflated] of image.texts) if (!this.texts.has(key)) this.texts.set(key, deflated);
        for (const [key, pipeline] of image.pipelines) {
            if (this.pipelines.has(key)) continue;
            this.pipelines.set(key, pipeline);
            this.queue.push(key);
        }
    }

    private async openLog(gameId: string | null, role: DeviceRole, store?: LibraryStore): Promise<void> {
        void this.flush();
        const session = this.stats = emptyStats();
        this.title = session.title = (globalThis as { __noPipelineLibrary?: boolean }).__noPipelineLibrary ? null : gameId;
        this.store = this.title === null ? null : store ?? opfsLibraryStore(this.title, role);
        this.session = 1;
        this.sessionWritten = false;
        this.gaveUp = false;
        this.bundled = NO_LOG;
        this.texts.clear();
        this.pipelines.clear();
        this.logged.clear();
        this.idle.clear();
        this.makers.clear();
        this.recorded.clear();
        this.built.clear();
        this.requested.clear();
        this.sourceOf.clear();
        this.echoes.clear();
        this.asked = 0;
        this.queue = [];
        this.passedOver = [];
        this.next = 0;
        const from = this.store;
        const log = await from?.read().catch(() => null);
        if (!from || this.store !== from) return;
        if (log) {
            // The WGSL of another version would be built for nothing and take the room of the bundle's list.
            const image = parseLibrary(predatesSources(log) ? new Uint8Array() : log), kept = retainRecent(image, KEEP_SESSIONS, MAX_PIPELINES);
            if (image.damaged || kept.pipelines.size < image.pipelines.size) this.write(() => from.replace(serializeLibrary(kept)));
            this.session = image.session + 1;
            session.logBytes = log.length;
            this.take(kept);
            for (const key of [...kept.texts.keys(), ...kept.pipelines.keys()]) this.logged.add(key);
        }
        session.known = this.pipelines.size;
        this.pump();
    }

    getStats(): PipelineLibraryStats {
        const waiting = this.queue.length - this.next + this.passedOver.length + this.building.size;
        return { ...this.stats, width: this.width.value, widths: this.width.tried, waiting };
    }

    /** Append what this session added. Runs by itself a few seconds after a new pipeline. */
    flush(): Promise<void> {
        clearTimeout(this.timer);
        this.timer = undefined;
        const store = this.store;
        if (!store || !this.newUses.length) return this.writes;
        const texts = this.newTexts.map((key) => [key, this.texts.get(key)!] as const);
        const specs = this.newPipelines.map((key) => this.pipelines.get(key)!.spec);
        const tail = [...specs.map(pipelineFrame), ...(this.sessionWritten ? [] : [sessionFrame(this.session)]), usedFrame(this.newUses)];
        this.sessionWritten = true;
        this.newTexts = [];
        this.newPipelines = [];
        this.newUses = [];
        return this.write(async () => {
            const frames: Uint8Array[] = [];
            for (const [key, text] of texts) frames.push(textFrame(key, typeof text === "string" ? await deflate(new TextEncoder().encode(text)) : text));
            await store.append(joinBytes([...frames, ...tail]));
        });
    }

    /** A write that fails (quota, a closed tab) loses hints; the next session compiles on demand. */
    private write(run: () => Promise<void>): Promise<void> {
        const stats = this.stats;
        return this.writes = this.writes.then(run).catch(() => { stats.writeErrors++; });
    }

    private request(desc: GPURenderPipelineDescriptor, texts: DescriptorTexts): GPURenderPipeline | null {
        const spec = pipelineSpec(desc, texts), key = contentKey(spec), source = this.sources.get(desc);
        const named = source ? sourceSpec(source) : spec, first = this.sourceOf.get(key);
        const name = first !== undefined && this.pipelines.has(first) ? first : source ? contentKey(named) : key;
        if (source) this.sourceOf.set(key, name);
        const ready = this.built.get(key) ?? null;
        if (!ready) for (const stage of stagesOf(texts[1].key, texts[2]?.key)) this.compiled.add(stage);
        if (!this.requested.has(key)) {
            this.requested.add(key).add(name);
            this.asked++;
            if (ready) this.stats.ready++;
            else if (this.pipelines.has(name) || this.pipelines.has(key)) this.stats.late++;
            else this.stats.fresh++;
        }
        this.record(name, named, source ? [source.program, source.vertex, source.fragment] : texts);
        const asked = this.asked;
        if (!this.gaveUp && this.stats.known > 0 && asked >= OUTDATED_FROM && 4 * (asked - this.stats.fresh) < asked) this.giveUpUnused();
        return ready;
    }

    /** Stop building what this title no longer asks for. The jump in the session's number makes the
     *  next open() drop it from the log. */
    private giveUpUnused(): void {
        this.gaveUp = true;
        this.queue = [];
        this.passedOver = [];
        this.next = 0;
        this.idle.clear();
        for (const key of this.pipelines.keys()) {
            if (this.recorded.has(key)) continue;
            this.pipelines.delete(key);
            this.stats.outdated++;
        }
        for (const key of this.built.keys()) if (!this.requested.has(key)) this.built.delete(key);
        this.session += KEEP_SESSIONS;
        this.sessionWritten = false;
        this.newUses = [...this.recorded];
    }

    private record(key: string, spec: string, texts: ReadonlyArray<NamedText | null>): void {
        if (this.recorded.has(key)) return;
        if (!this.logged.has(key)) {
            // Only this session's count: an update can replace every shader, and what the log holds of
            // the old ones must not keep the new ones out. open() trims the log, newest first.
            if (this.recorded.size >= MAX_PIPELINES) return;
            this.logged.add(key);
            this.pipelines.set(key, { spec });
            this.newPipelines.push(key);
            for (const text of texts) {
                if (!text || this.logged.has(text.key)) continue;
                this.logged.add(text.key);
                if (!this.texts.has(text.key)) this.texts.set(text.key, text.text);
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
        while (this.building.size < this.width.value) {
            const due = this.takeDue();
            if (!due) break;
            this.building.add(due.shaders);
            void this.prebuild(device, due.key, due.spec, this.stats).finally(() => { this.building.delete(due.shaders); this.pump(); });
        }
        if (this.building.size === 0) {
            this.modulesByKey.clear();
            this.layoutsByKey.clear();
            for (const maker of this.makers.values()) maker.rest();
        }
    }

    /** The next pipeline whose shaders nobody is building. */
    private takeDue(): Due | null {
        this.passedOver = this.passedOver.filter(({ key }) => !this.requested.has(key));
        const free = this.passedOver.findIndex(({ shaders }) => !this.building.has(shaders));
        if (free >= 0) return this.passedOver.splice(free, 1)[0]!;
        while (this.next < this.queue.length && this.passedOver.length < MAX_PASSED_OVER) {
            const key = this.queue[this.next++]!;
            if (this.requested.has(key)) continue;
            const spec = JSON.parse(this.pipelines.get(key)!.spec) as PipelineSpec | PipelineSource;
            if ("api" in spec && !this.makers.has(spec.api)) {
                const waiting = this.idle.get(spec.api);
                if (waiting) waiting.push(key);
                else this.idle.set(spec.api, [key]);
                continue;
            }
            const shaders = `${"api" in spec ? spec.program : ""}/${spec.vertex}/${spec.fragment}`, due = { key, spec, shaders };
            if (!this.building.has(due.shaders)) return due;
            this.passedOver.push(due);
        }
        return null;
    }

    private async prebuild(device: DeviceCalls, key: string, spec: PipelineSpec | PipelineSource, stats: PipelineLibraryStats): Promise<void> {
        try {
            const stale = (): boolean => this.device !== device || stats !== this.stats || this.requested.has(key);
            const desc = "api" in spec ? await this.fromSource(device, spec, stats, stale) : await this.fromSpec(device, spec);
            if (!desc || stale()) return;
            let stages: string[];
            if ("api" in spec) {
                const texts = this.textsOf(desc);
                if (!texts) throw new Error("a source made a pipeline of foreign objects");
                stages = stagesOf(texts[1].key, texts[2]?.key);
                const source = key;
                key = contentKey(pipelineSpec(desc, texts));
                const first = this.sourceOf.get(key);
                if (first === undefined) this.sourceOf.set(key, source);
                else if (first !== source) {
                    this.echoes.set(source, first);
                    return; // built, asked for by the title, or in flight
                }
                if (this.requested.has(key) || this.built.has(key)) return;
            } else stages = stagesOf(spec.vertex, spec.fragment);
            const unknown = stages.filter((stage) => !this.compiled.has(stage)).length;
            const started = performance.now(), width = this.width.value;
            const pipeline = await device.createRenderPipelineAsync(desc);
            if (this.device !== device || stats !== this.stats) return;
            const ms = performance.now() - started;
            this.built.set(key, pipeline);
            stats.built++;
            stats.buildMs += ms;
            for (const stage of stages) this.compiled.add(stage);
            // The title's own builds would have held this one up.
            if (this.awaited === 0) this.width.built(ms, unknown, width);
        } catch (error) {
            // Another adapter, or a pipeline that never was valid: the title's own request answers for it.
            if (stats.failed++ === 0) Logger.warn(LogCategory.SYSTEM, `[WEBGPU] a remembered pipeline did not build: ${error}`);
        }
    }

    private async fromSource(device: DeviceCalls, source: PipelineSource, stats: PipelineLibraryStats, stale: () => boolean): Promise<GPURenderPipelineDescriptor | null> {
        const [program, vertex, fragment] = await Promise.all([
            this.text(source.program), this.text(source.vertex), source.fragment === null ? null : this.text(source.fragment),
        ]);
        const maker = this.makers.get(source.api);
        if (!maker || stale()) return null;
        const started = performance.now();
        try {
            return scoped(device, () => maker.make(source, { program, vertex, fragment }));
        } finally {
            stats.makeMs += performance.now() - started;
        }
    }

    private async fromSpec(device: DeviceCalls, spec: PipelineSpec): Promise<GPURenderPipelineDescriptor> {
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
        return {
            ...spec.state, layout, vertex: { ...spec.state.vertex, module: vertex },
            fragment: fragment && spec.state.fragment ? { ...spec.state.fragment, module: fragment } : undefined,
        };
    }

    private async text(key: string): Promise<string> {
        const stored = this.texts.get(key);
        if (stored === undefined) throw new Error(`text ${key} is gone`);
        const text = typeof stored === "string" ? stored : new TextDecoder().decode(await inflate(stored, MAX_TEXT_BYTES));
        if (contentKey(text) !== key) throw new Error(`text ${key} is damaged`);
        return text;
    }
}

/** Layout, vertex and fragment module of a descriptor. */
type DescriptorTexts = readonly [layout: NamedText, vertex: NamedText, fragment: NamedText | null];

/** What the driver compiles for a pipeline: a text once for each stage it is used in. */
function stagesOf(vertex: string, fragment: string | null | undefined): string[] {
    return fragment ? [`v${vertex}`, `f${fragment}`] : [`v${vertex}`];
}

function pipelineSpec(desc: GPURenderPipelineDescriptor, [layout, vertex, fragment]: DescriptorTexts): string {
    const { layout: _layout, label: _label, vertex: { module: _vs, ...vertexState }, fragment: fragmentDesc, ...fixed } = desc;
    const state: PipelineSpec["state"] = { ...fixed, vertex: vertexState };
    if (fragmentDesc) {
        const { module: _fs, ...fragmentState } = fragmentDesc;
        state.fragment = fragmentState;
    }
    return JSON.stringify({ layout: layout.key, vertex: vertex.key, fragment: fragment?.key ?? null, state } satisfies PipelineSpec);
}

function sourceSpec({ api, program, vertex, fragment, state }: TitlePipeline): string {
    return JSON.stringify({ api, program: program.key, vertex: vertex.key, fragment: fragment?.key ?? null, state } satisfies PipelineSource);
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
