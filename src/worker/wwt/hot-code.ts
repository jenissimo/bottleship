import type { CodeRange, Heat, HeatCpu, HeatSource } from "./heat-sampler";
import { hotListOf, mergeHotLists, outgrewCalls, placeHotList, readHotList, shareOfLooks, writeHotList, type HotImage, type HotList } from "./hot-list";
import type { PackAgain } from "./pe-aot";
import { peAotCacheKey, readPeAot, writePeAot } from "./pe-aot-cache";
import type { PeAotCompiler } from "./pe-aot-compiler";
import type { BundlePeAot } from "./pe-aot-layer";
import { heatPauseMs } from "./pe-aot-thread-count";
import type { HotCodeInput, WwtCompiler } from "./translator";

/** About a minute of play, three on a host with few processors. */
const LOOKS = 40_000;
/** With no new image for this long, the program is loaded. */
const QUIET_MS = 20_000;
/** From one recording to the next, twice as long each time: a loading screen can look like play, and a game has many parts. */
const REST_MS = 300_000;
const POLL_MS = 250;
/** A loading screen shows a frame now and then. */
const LEAST_PRESENTS = 2;
/** What runs changes a little all the time. With less of it in the module, another one pays. */
const COVERED = 0.8;
/** Crysis and Half-Life 2 gained nothing from more. */
const MOST_INSTRUCTIONS = 300_000;
const MOST_BYTES = 24 << 20;
const BUILD_BUDGET_MS = 20_000;
/** Kept in place of a module that took too long or did not work out, so that not every start tries again. */
const NO_MODULE = Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0);

/** A linked image whose code nobody can write. */
export interface HotCodeImage {
    /** SHA-256 of its file. */
    readonly digest: string;
    readonly base: number;
    readonly end: number;
    readonly code: readonly CodeRange[];
    /** What its module was translated from, and the SHA-256 of that. */
    readonly packed: PackAgain;
    readonly packedDigest: string;
    readonly module: WebAssembly.Module;
    /** As in its translation: pairs of the return address of an indirect call and its usual target, or 0. */
    readonly usualTargets?: Uint8Array<ArrayBuffer>;
}

export interface HotCodeHost {
    readonly compiler: WwtCompiler;
    readonly guestLimit: number;
    readonly queue: Pick<PeAotCompiler, "refresh">;
    readonly memory: SharedArrayBuffer;
    /** A word for `HeatSource.wanted`. */
    readonly wanted: number;
    /** Whether this host finds out what the program spends its time in. Others know only what its bundle brings. */
    readonly records: boolean;
    /** Whether it builds a module. Others only take one that is ready. */
    readonly builds: boolean;
    /** The bundle's own translations. */
    readonly bundle?: Pick<BundlePeAot, "read" | "record">;
    images(): HotCodeImage[];
    /** What is known by now for `HotCodeImage.usualTargets`. */
    usualTargets(image: HotCodeImage): Promise<Uint8Array | undefined>;
    /** Puts the module in front of those of its images, and returns its entries. Throws if it does not fit them. */
    link(module: WebAssembly.Module, images: readonly HotCodeImage[]): Uint32Array;
    cpus(): HeatCpu[];
    record(source: HeatSource | undefined, found?: (heat: Heat) => void): void;
    /** Work that a caller may wait for. */
    keep(task: Promise<unknown>): void;
}

export interface HotCodeStart extends Pick<HotCodeHost, "records" | "builds" | "bundle" | "cpus"> {
    /** The list that the program's bundle brings. */
    readonly bundled?: HotList;
}

const section = (module: WebAssembly.Module, name: string) => WebAssembly.Module.customSections(module, name)[0];

/**
 * Keeps one module of the functions that the program spends its time in, over all of its images: there
 * they call each other directly, and the engine inlines them. The sampler tells which they are, or the
 * bundle does until then. The list and the module are kept for the next start.
 */
export class HotCode {
    private list: Promise<HotList | undefined>;
    private recording = false;
    private presents = 0;
    private nextPoll = 0;
    private recordAt = performance.now() + QUIET_MS;
    private restMs = REST_MS;
    /** Of the module that is linked, or on its way. */
    private key: string | undefined;
    /** Of the module that is linked. */
    private entries: ReadonlySet<number> = new Set();
    private ended = false;

    /** `program`: SHA-256 of the file that it was started from. `bundled`: the list that its bundle brings. */
    constructor(private readonly host: HotCodeHost, readonly program: string, private readonly bundled?: HotList) {
        this.list = host.records ? readHotList(program).then(own => own ?? bundled) : Promise.resolve(bundled);
    }

    /** What is known by now, for its bundle. */
    known(): Promise<HotList | undefined> {
        return this.list;
    }

    imageLinked(): void {
        this.recordAt = Math.max(this.recordAt, performance.now() + QUIET_MS);
        this.stopRecording();
        this.host.keep(this.install(true).catch(error => this.fail(error)));
    }

    /** The module is not in use any more: the program wrote to one of its pages, or an image is gone. */
    dropped(): void {
        this.key = undefined;
        this.entries = new Set();
    }

    end(): void {
        this.ended = true;
        this.stopRecording();
    }

    private stopRecording(): void {
        if (this.recording) this.host.record(undefined);
        this.recording = false;
    }

    /** `presents`: how many frames the program has shown. */
    poll(now: number, presents: number): void {
        if (now < this.nextPoll) return;
        this.nextPoll = now + POLL_MS;
        const plays = presents - this.presents >= LEAST_PRESENTS;
        this.presents = presents;
        Atomics.store(new Int32Array(this.host.memory), this.host.wanted >>> 2, Number(plays));
        if (this.recording || !plays || now < this.recordAt) return;
        // An image of the list that did not come until now is not needed every time.
        if (!this.key) this.host.keep(this.install(false).catch(error => this.fail(error)));
        if (this.host.records) this.record(now);
        else this.recordAt = Infinity;
    }

    private record(now: number): void {
        const { host } = this, code = host.images().flatMap(image => image.code).sort((a, b) => a.start - b.start);
        if (!code.length) {
            this.recordAt = now + QUIET_MS;
            return;
        }
        this.recording = true;
        host.record({ memory: host.memory, cpus: host.cpus(), guestLimit: host.guestLimit, code, wanted: host.wanted,
            looks: LOOKS, pauseMs: heatPauseMs() }, heat => {
            this.recording = false;
            this.recordAt = this.nextPoll + this.restMs;
            this.restMs *= 2;
            host.keep(this.learn(heat).catch(error => this.fail(error)));
        });
    }

    private async learn(heat: Heat): Promise<void> {
        const linked = this.host.images(), targets = new Map<number, number>();
        for (const known of await Promise.all(linked.map(image => this.host.usualTargets(image)))) {
            const pairs = new Uint32Array(known?.slice().buffer ?? new ArrayBuffer(0));
            for (let i = 0; i < pairs.length; i += 2) if (pairs[i + 1]) targets.set(pairs[i]!, pairs[i + 1]!);
        }
        const known = await this.list;
        if (this.ended) return;
        const images = linked.map(describe).filter(image => image !== undefined), found = hotListOf(heat, images, targets);
        const covered = shareOfLooks(heat, images, this.entries);
        console.info(`[WWT HOT] recorded ${heat.looks} looks, the module covers ${Math.round(covered * 100)} %`);
        if (known && this.key && covered >= COVERED && !outgrewCalls(known, found)) return;
        const list = known ? mergeHotLists(known, found, images) : found;
        if (!list.images.length) return;
        this.list = Promise.resolve(list);
        await writeHotList(this.program, list);
        await this.install(false);
    }

    /** `complete`: only once all images of the list are there. */
    private async install(complete: boolean): Promise<void> {
        const list = await this.list;
        if (!list || this.ended) return;
        const { host } = this, images = host.images(), placed = placeHotList(list, images, complete);
        if (!placed) return;
        const { compiler, guestLimit } = host, used = placed.used.map(at => images[at]!);
        const key = await peAotCacheKey(Uint8Array.from(new Uint8Array(placed.places.buffer)),
            ["hot-v1", compiler.cacheId, guestLimit, compiler.flags(guestLimit), MOST_INSTRUCTIONS, ...used.map(image => image.packedDigest)].join("/"),
            new Uint8Array(placed.targets.slice().buffer));
        if (this.ended || this.key === key) return;
        this.key = key;
        const baked = await host.bundle?.read(key).catch(() => undefined), stored = baked ?? await readPeAot(key);
        if (stored?.bytes.length === NO_MODULE.length) return;
        // Only a module of the bundle's own list can be of use to others that have the bundle.
        const remember = () => { if (list === this.bundled) void host.bundle?.record(key); };
        if (stored) {
            if (!baked) remember();
            return this.link(stored.bytes, key, used, baked ? "bundle" : "cache");
        }
        if (!host.builds) return;
        const memory = new Uint8Array(host.memory), hot: HotCodeInput["images"][number][] = [];
        for (const image of used) {
            const described = describe(image), file = described && await image.packed(memory);
            // Without a file the program has changed its code since.
            if (!file) return;
            hot.push({ file, functions: described.functions, facts: described.facts });
        }
        if (this.ended || this.key !== key) return;
        let usable = false;
        const built = host.queue.refresh({ module: compiler.module, cacheId: compiler.cacheId, guestLimit, atomics: compiler.atomics,
            hot: { images: hot, places: placed.places, targets: placed.targets, mostInstructions: MOST_INSTRUCTIONS } }, key, async wasm => {
            if (wasm.length > MOST_BYTES) throw new Error(`a module of ${wasm.length} bytes is too large`);
            usable = true;
            await writePeAot(key, wasm);
            remember();
            await this.link(wasm, key, used, "compiler");
        }, Infinity, BUILD_BUDGET_MS);
        if (built) host.keep(built.catch(error => this.fail(error)).then(() => usable || this.ended ? undefined : writePeAot(key, NO_MODULE)));
    }

    private async link(bytes: Uint8Array<ArrayBuffer>, key: string, images: readonly HotCodeImage[], source: string): Promise<void> {
        const module = await WebAssembly.compile(bytes);
        // Another list can have come meanwhile, or an image can have gone.
        if (this.ended || this.key !== key) return;
        const linked = this.host.images();
        if (!images.every(image => linked.includes(image))) return this.dropped();
        const start = performance.now();
        this.entries = new Set(this.host.link(module, images));
        console.info("[WWT HOT] " + JSON.stringify({ source, functions: this.entries.size, images: images.length, wasmBytes: bytes.length, linkMs: performance.now() - start }));
    }

    private fail(error: unknown): void {
        console.warn(`[WWT HOT] ${String(error)}`);
    }
}

function describe({ digest, base, end, module }: HotCodeImage): HotImage | undefined {
    const functions = section(module, "wwt.funcs"), facts = section(module, "wwt.facts");
    if (!functions || !facts || functions.byteLength !== 4 + 4 * facts.byteLength) return;
    return { digest, base, end, functions: new Uint32Array(functions, 4), facts: new Uint8Array(facts) };
}
