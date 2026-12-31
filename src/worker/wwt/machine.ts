import type { WwtMachine, WwtModule, WwtPeImageBounds } from "./cpu-provider";
import { WwtCompiler, WwtTranslationStackOverflow, type CodeWrites } from "./translator";
import { sha256Hex } from "../savestate/chunk-store";
import { holdsPackedCode, packedAgain, type PackAgain } from "./pe-aot";
import { PeCallRecorder, peUsualTargets } from "./pe-call-targets";
import { getPeAotFile, joinSeeds, joinUsualTargets, missingSeeds, missingUsualTargets, notePeAotLookup, outgrewUsualTargets, peAotCacheKey, planPeAot, readPeAot, writePeAot } from "./pe-aot-cache";
import { PeAotCompiler } from "./pe-aot-compiler";
import { hostImprovesPeAot } from "./pe-aot-thread-count";
import type { PeAotStatus } from "./pe-aot-progress";
import type { BundlePeAot } from "./pe-aot-layer";
import { WwtWallClock } from "./wall-clock";
import { HotCode, type HotCodeImage, type HotCodeStart } from "./hot-code";
import type { HeatCpu } from "./heat-sampler";
import { locateTrap, trapAddress, WwtTrapMap, type Trap, type TrapSites } from "./traps";
import { holdsCode, IdleTranslations, type CodeSnapshot } from "./idle-translations";
import { x87Math } from "./x87-math";

const PAGE = 4096;
const PAGE_COUNT = 1 << 20;
const MAX_INSTRUCTION_BYTES = 15;
const ZERO_RUN = 64;
const TRANSLATION_WINDOW = 0x4000;
const RESUME_CHUNK = 0x400;
const IDLE_WASM_BYTES = 32 << 20;
// Retired threads can leave code on disjoint stacks. Hints are optional, so bound the scan.
const MAX_STACK_PUBLICATIONS = 64;
const STACK_WRITE_THRESHOLD = 32;
const STORE_MAP_CODE = 1;
const STORE_MAP_CODE_NEXT = 4;
const STORE_MAP_WRITTEN = 8;
// What a CPU's SMC_WRITTEN asks for. Its own translations set the first when they write code. With several
// processors only the machine sets it: marked pages may hold code that is old, or is known to be.
const LOOK_AT_MARKS = 1;
const FRAMES_ARE_OLD = 2;
/** New translations in a row for a page that rewrites itself before the host interprets it instead. */
const HOT_SMC_HITS = 16;
type WasmFn = (...args: number[]) => number;
/** Not in place: a function keeps whatever others in the same scope refer to. */
const always = <T>(value: T) => () => Promise.resolve(value);
/** Links a PE again from the bytes it was first translated from, while `current` holds. */
type RelinkImage = (current: () => boolean) => Promise<void>;

interface LinkedModule {
    /** The decoded bytes, in address order. Only precise tracking and `unwatchedCode` record them. */
    readonly code?: readonly CodeSnapshot[];
    readonly codeWrites: CodeWrites;
    /** Set for a PE whose code ignores code writes, to replace it when they start to matter. */
    readonly relink?: RelinkImage;
    readonly root?: number;
    readonly wasmBytes: number;
    readonly traps?: TrapSites;
    readonly entries: Uint32Array;
    /** Set for a PE. */
    readonly image?: HotCodeImage;
    /** Set for a module of hot functions: the images that they come from, and what its entries led to before. */
    readonly hotOf?: readonly HotCodeImage[];
    readonly replaced?: ReadonlyMap<number, { module: LinkedModule; slot: number }>;
    sourcePages: Uint32Array;
    entryPages: Set<number>;
    firstSlot: number;
    slotCount: number;
    linked?: boolean;
}

/** A translation as another processor needs it, for a function table and an instance of its own. */
export interface LinkedCode {
    readonly module: WebAssembly.Module;
    /** The bytes of `module`. A PE image has none. */
    readonly wasm?: Uint8Array<ArrayBuffer>;
    /** The guest code it was made from, as pairs of start and end. */
    readonly ranges?: Uint32Array;
    readonly firstSlot: number;
    readonly slotCount: number;
}

/** Hosts the i386 compiler's generated modules in the BottleShip worker. */
export class BottleShipMachine implements WwtMachine {
    readonly abi;
    readonly memory: WebAssembly.Memory;
    readonly table = new WebAssembly.Table({initial: 2, element: "anyfunc"});
    readonly stopAddress;
    readonly yieldAddress;
    private restartAfterSmc: number | undefined;
    private preciseFast = false;
    private hotSmcPage = -1;
    private hotSmcHits = 0;
    onHotSmc?: WwtMachine["onHotSmc"];
    private linkedBySource = new Map<number, Set<LinkedModule>>();
    private readonly idle = new IdleTranslations<LinkedModule>(IDLE_WASM_BYTES, module => this.releaseSlots(module));
    // Page contents that every translation linked on the page is known to match. Data next to
    // code makes the guest store there far more often than it changes the code.
    private readonly checkedPages = new Map<number, Uint32Array>();
    private lastStackPage = -1;
    private stackWrites = 0;
    private readonly stackCode = new Set<CodeSnapshot>();
    /** Linked translations of `stackCode` from before precise tracking: no store tells of a write to them. */
    private readonly unwatchedCode = new Set<LinkedModule>();
    private changedFrom = 0;
    private changedEnd = 0;
    readonly zeroL2;
    readonly storeMap;
    readonly tickAddr;
    /** The last value of the time stamp counter, which goes on from there on every processor. */
    private readonly tscLast;
    readonly wallClock?: WwtWallClock;
    refreshWallTimers?: () => void;
    canWriteCode?: (address: number) => boolean;
    private readonly traps?: WwtTrapMap;
    private readonly writableCodePages = new Set<number>();
    private readonly writtenPages: number[] = [];
    /** Guest threads run in parallel, so code can be written by another processor. */
    private parallel = false;
    private readonly cpus = new Set<number>();
    private tableUsed = 2;
    private parkExit?: { address: number; publish: (cpu: number, pc: number) => void };
    private parkTrampoline?: WebAssembly.Module;
    readonly natives: Record<string, WebAssembly.ImportValue> = {};
    private readonly lookupL1;
    private readonly bytes;
    private readonly words;
    private readonly allocatedL2 = new Map<number, number>();
    private readonly entriesByPage = new Map<number, Set<number>>();
    // Direct-JMP entries that take their target's slot, keyed by the target's page.
    private readonly aliasesByTargetPage = new Map<number, Map<number, number>>();
    private aliasDepth = 0;
    // Where a resumed function's region was cut. The next region starts within an
    // instruction's length below the cut.
    private readonly resumeCuts = new Set<number>();
    private readonly recycledCpus: number[] = [];
    readonly translationStats = { compiled: 0, relinked: 0, compilerMs: 0, installMs: 0, wasmBytes: 0, jumpAliases: 0,
        smcPageChecks: 0, smcStackEvictions: 0, runtimePeDemand: 0 };
    private readonly peCompiler = new PeAotCompiler();
    /**
     * Loads the compiler built with threads, for the PE translations that can use them. Its output is
     * the same, so cached translations go by the cacheId of `compiler` whichever of the two made them.
     */
    loadThreadedCompiler?: () => Promise<WebAssembly.Module | undefined>;
    private peAotWrites: Promise<unknown>[] = [];
    private imageRelinks: Promise<void> = Promise.resolve();
    private fullResets = 0;
    hotCode?: HotCode;
    /** Whether images stay as they were packed, for `hotCode`. Elsewhere it takes their code from memory again. */
    keepsImages = false;
    private hotModule?: LinkedModule;
    /** Words that the recording of `hotCode` reads: whether this worker's CPU is in translated code, and whether to look. */
    private readonly inGuest;
    private readonly heatWanted;

    endProgram(): void {
        this.peCompiler.endProgram();
        this.hotCode?.end();
        this.hotCode = undefined;
    }

    settlePeAotWrites(): Promise<unknown[]> {
        const pending = this.peAotWrites;
        this.peAotWrites = [];
        return Promise.all(pending);
    }
    private cursor: number;
    private guestMmio = false;
    private kernelRun!: WasmFn;
    private evalFlags!: WasmFn;
    codeEnd?: (address: number) => number;
    canExecute?: (address: number) => boolean;
    onFault?: WwtMachine["onFault"];
    onPreempt?: WwtMachine["onPreempt"];
    onMmio?: WwtMachine["onMmio"];
    onMiss = (cpu: number, address: number): number => this.translateAt(cpu, address >>> 0);
    /** For the other processors: a translation was linked, went out of use, or needs a longer function table. */
    onLink?: (code: LinkedCode) => void;
    onUnlink?: () => void;
    /** The slots of an unlinked translation are gone for good. */
    onRelease?: (firstSlot: number) => void;
    onTableGrowth?: () => void;
    private kernelModule!: WebAssembly.Module;

    constructor(private readonly compiler: WwtCompiler, readonly guestLimit: number,
        private readonly regionWindow = TRANSLATION_WINDOW, private readonly regionOpt = 1) {
        if (![PAGE, TRANSLATION_WINDOW, 0x10000, 0x40000].includes(regionWindow) || (regionOpt !== 0 && regionOpt !== 1)) {
            throw new RangeError("Unsupported WWT demand-translation policy");
        }
        this.abi = compiler.abi;
        this.stopAddress = this.abi.stop_address;
        this.yieldAddress = this.abi.yield_address;
        this.lookupL1 = guestLimit + this.abi.native_layout.LOOKUP_L1;
        this.zeroL2 = guestLimit + this.abi.native_layout.ZERO_L2;
        this.storeMap = guestLimit + this.abi.native_layout.STORE_MAP;
        const pages = Math.ceil((guestLimit + (256 << 20)) / 65536);
        this.memory = new WebAssembly.Memory({initial: pages, maximum: pages, shared: true});
        this.bytes = new Uint8Array(this.memory.buffer);
        this.words = new Uint32Array(this.memory.buffer);
        this.cursor = this.storeMap + PAGE_COUNT;
        this.tickAddr = this.nativeAlloc(4);
        this.tscLast = this.nativeAlloc(8);
        this.inGuest = this.nativeAlloc(4) >>> 2;
        this.heatWanted = this.nativeAlloc(4);
        if (this.abi.version === 11) {
            this.wallClock = new WwtWallClock(this.memory, this.tickAddr);
            if (compiler.memTraps) this.traps = new WwtTrapMap();
        }
        this.words.fill(this.zeroL2, this.lookupL1 / 4, this.lookupL1 / 4 + PAGE_COUNT);
        this.bytes.fill(2, this.storeMap, this.storeMap + Math.ceil(this.abi.null_limit / PAGE));
        this.bytes.fill(2, this.storeMap + Math.floor((guestLimit - 1) / PAGE), this.storeMap + PAGE_COUNT);
    }

    async init(): Promise<void> {
        this.kernelModule = new WebAssembly.Module(this.compiler.kernel());
        const kernel = new WebAssembly.Instance(this.kernelModule, {env: {
            memory: this.memory, table: this.table, lookup_l1: this.lookupL1,
            thunk_base: 0, thunk_size: 0, miss: (cpu: number, address: number) => {
                this.words[this.inGuest] = 0;
                const slot = this.onMiss(cpu, address);
                this.words[this.inGuest] = 1;
                return slot;
            },
            host_call: () => { throw new Error("WWT host call outside BottleShip thunk dispatch"); },
        }});
        this.table.set(0, kernel.exports.miss_entry as WasmFn);
        this.table.set(1, kernel.exports.resume as WasmFn);
        this.kernelRun = kernel.exports.run as WasmFn;
        const helper = this.guestLimit - 0x20000;
        this.loadModuleSync(this.compiler.translate(Uint8Array.of(0xc3), helper, [], this.guestLimit), "flags");
        const helperPage = helper >>> 12;
        this.setL1(helperPage, this.zeroL2);
        this.entriesByPage.delete(helperPage);
        this.traps?.removeAll(helper);
        this.unmarkCodePage(helperPage);
    }

    nativeAlloc(size: number, alignment = 8): number {
        const start = Math.ceil(this.cursor / alignment) * alignment;
        if (start + size > this.bytes.length) throw new RangeError("WWT native memory exhausted");
        this.cursor = start + size;
        return start;
    }

    newCpu(): number {
        const A = this.abi.cpu;
        const size = Math.max(A.SIZE, (A.CALL_TARGETS ?? 0) + (A.CALL_TARGET_SLOTS ?? 0) * 8);
        const at = this.recycledCpus.pop() ?? this.nativeAlloc(size, 64);
        this.bytes.fill(0, at, at + size);
        if (this.wallClock) this.cpus.add(at);
        this.words[(at + A.CODE_WRITABLE) >>> 2] = Number(!this.wallClock || this.writableCodePages.size > 0);
        if (A.TSC_LAST) this.words[(at + A.TSC_LAST) >>> 2] = this.tscLast;
        return at;
    }
    freeCpu(cpu: number): void {
        this.cpus.delete(cpu);
        this.recycledCpus.push(cpu);
    }

    dispose(): void {
        this.wallClock?.dispose();
        this.refreshWallTimers = undefined;
        this.parkExit = undefined;
        this.idle.clear();
        this.traps?.clear();
    }

    l1At(page: number): number { return this.words[this.lookupL1 / 4 + page]; }
    setL1(page: number, value: number): void { this.words[this.lookupL1 / 4 + page] = value; }
    lookup(address: number): number {
        return this.words[this.l1At(address >>> 12) / 4 + (address & (PAGE - 1))];
    }

    /** A cache hit does not imply that the linked module survived code invalidation. */
    linkedPeAot() {
        const images = [];
        for (const [page, modules] of this.linkedBySource) {
            for (const m of modules) {
                if (m.root !== undefined || m.sourcePages[0] !== page) continue;
                images.push({ firstEntry: m.entries[0], entries: m.entries.length, sourcePages: m.sourcePages.length,
                    codeWrites: m.codeWrites, ...(m.hotOf && { hot: true }) });
            }
        }
        return images;
    }

    private activatePreciseFast(reason: string, address: number): boolean {
        if (this.preciseFast || !this.wallClock || this.abi.fault.SMC_RESUME === undefined) return false;
        this.preciseFast = true;
        console.info(`[WWT SMC] Enabled precise code-write tracking (${reason} at 0x${address.toString(16)})`);
        const images = new Set<RelinkImage>();
        for (const modules of this.linkedBySource.values()) for (const { relink } of modules) if (relink) images.add(relink);
        // A newly published trampoline can itself trigger the mode switch. Its bytes are unchanged.
        this.dropTranslationPages(0, Math.ceil(this.guestLimit / PAGE));
        for (const relink of images) this.queueRelink(relink);
        return true;
    }

    /** One image at a time: a compiler per image would compete with the running guest for the processor. */
    private queueRelink(relink: RelinkImage): void {
        const resets = this.fullResets;
        this.imageRelinks = this.imageRelinks.then(() => relink(() => this.fullResets === resets))
            .catch(error => console.warn(`[WWT AOT] relink: ${String(error)}`));
        this.peAotWrites.push(this.imageRelinks);
    }

    registerTransientCode(start: number, end: number): void {
        if (!this.wallClock || start < 0 || end <= start || end > this.guestLimit) return;
        this.forgetTransientCode(start, end);
        if ((globalThis as { __wwtKeepStackCode?: boolean }).__wwtKeepStackCode) return;
        if (this.stackCode.size >= MAX_STACK_PUBLICATIONS) this.stackCode.delete(this.stackCode.values().next().value!);
        this.stackCode.add({ address: start, bytes: this.bytes.slice(start, end) });
    }

    private forgetTransientCode(start: number, end: number): void {
        for (const code of this.stackCode) {
            if (code.address < end && code.address + code.bytes.length > start) this.stackCode.delete(code);
        }
    }

    /** Whether all of this code that the guest can write is what the host has put on a stack. */
    private isPublishedStackCode(ranges: Uint32Array): boolean {
        for (let i = 0; i < ranges.length; i += 2) {
            if (!this.hasWritableSource(ranges.subarray(i, i + 2))) continue;
            const start = ranges[i], end = ranges[i + 1];
            let published = false;
            for (const code of this.stackCode) {
                if (code.address > start || code.address + code.bytes.length < end || !holdsCode(this.bytes, code)) continue;
                published = true;
                break;
            }
            if (!published) return false;
        }
        return true;
    }

    /** The guest reuses the stack of a trampoline that is done. Its translation must not outlive the bytes. */
    private dropOverwrittenStackCode(): void {
        for (const module of this.unwatchedCode) {
            if (!module.code!.every(piece => holdsCode(this.bytes, piece))) this.setAside(module);
        }
    }

    private retireStackCode(page: number, modules: Set<LinkedModule>): boolean {
        let retired = false;
        for (const code of this.stackCode) {
            const end = code.address + code.bytes.length;
            if (code.address >= (page + 1) * PAGE || end <= page * PAGE) continue;
            if (!holdsCode(this.bytes, code)) {
                this.stackCode.delete(code);
                continue;
            }
            for (const module of modules) {
                if (module.root === undefined || module.root < code.address || module.root >= end) continue;
                this.setAside(module);
                this.translationStats.smcStackEvictions++;
                retired = true;
            }
        }
        // Guest-generated thunks have no host publication. Tolerate short bursts
        // of writes so an occasional push does not churn the translation cache.
        if (page !== this.lastStackPage) {
            this.lastStackPage = page;
            this.stackWrites = 0;
        }
        if (!modules.size || ++this.stackWrites < STACK_WRITE_THRESHOLD) return retired;
        this.stackWrites = 0;
        if ((globalThis as { __wwtKeepGuestStackCode?: boolean }).__wwtKeepGuestStackCode) return retired;
        for (const module of modules) {
            // Crossing blocks rooted elsewhere still need ordinary write checks.
            if (module.root === undefined || module.root >>> 12 !== page || !module.code) continue;
            this.setAside(module);
            this.translationStats.smcStackEvictions++;
            retired = true;
        }
        return retired;
    }

    /**
     * Drops the translations of the code that was written. Returns whether the CPU's frames may run old code.
     * `pages`: whose marks to look at although the CPU does not ask for it, or all that may hold written code.
     */
    private flushSmc(cpu: number, resumePc?: number, pages: "asked" | "marked" | "all" = "asked"): boolean {
        const { SMC_FIRST_PAGE, SMC_END_PAGE, SMC_WRITTEN } = this.abi.cpu;
        if (SMC_END_PAGE === undefined) return false;
        if (this.unwatchedCode.size) this.dropOverwrittenStackCode();
        const endWord = (cpu + SMC_END_PAGE) >>> 2, flagWord = (cpu + (SMC_WRITTEN ?? 0)) >>> 2;
        const end = this.words[endWord], flag = SMC_WRITTEN === undefined ? 0 : this.words[flagWord];
        const written = flag === LOOK_AT_MARKS || pages !== "asked";
        if (!end && !flag && !written) return false;
        const first = this.words[(cpu + SMC_FIRST_PAGE) >>> 2];
        this.words[endWord] = 0;
        if (!this.wallClock) {
            this.invalidateTranslationPages(first, end);
            return true;
        }
        let stackPage = -1;
        if (resumePc !== undefined) {
            const esp = this.words[((cpu + this.abi.cpu.GPR) >>> 2) + 4];
            if (esp >>> 12 !== resumePc >>> 12) stackPage = esp >>> 12;
        }
        let invalidated = false;
        for (let page = first; page < end; page++) invalidated = this.checkWrittenPage(page, stackPage) || invalidated;
        if (written) invalidated = this.checkWrittenPages(pages === "all", stackPage) || invalidated;
        if (invalidated) this.publishCodeWritePolicy();
        // What was dropped here has asked this CPU too.
        if (flag || this.parallel) this.words[flagWord] = 0;
        return invalidated || flag === FRAMES_ARE_OLD;
    }

    private checkWrittenPages(all: boolean, stackPage = -1): boolean {
        let invalidated = false;
        for (const page of this.takeWrittenPages(all)) invalidated = this.checkWrittenPage(page, stackPage) || invalidated;
        return invalidated;
    }

    /** The code pages that translations made with "record" have marked. Only code the guest can write is looked for. */
    private takeWrittenPages(all: boolean): readonly number[] {
        const { writtenPages } = this;
        writtenPages.length = 0;
        for (const page of this.writableCodePages) if (all || this.isMarkedWritten(page)) writtenPages.push(page);
        // Without the marks, another processor would find the old translations until they are dropped.
        if (writtenPages.length) this.askProcessors(LOOK_AT_MARKS);
        for (const page of writtenPages) this.takeMarks(page);
        return writtenPages;
    }

    /** A store that crosses into a page marks the page it starts on. */
    private isMarkedWritten(page: number): boolean {
        const { bytes, storeMap } = this;
        return ((bytes[storeMap + page] | bytes[storeMap + page - 1]) & STORE_MAP_WRITTEN) !== 0;
    }

    private takeMarks(page: number): void {
        this.unmark(page, STORE_MAP_WRITTEN);
        this.unmark(page - 1, STORE_MAP_WRITTEN);
    }

    /** Another processor's translations change the same bytes. */
    private mark(page: number, bits: number): void { Atomics.or(this.bytes, this.storeMap + page, bits); }
    private unmark(page: number, bits: number): void { Atomics.and(this.bytes, this.storeMap + page, ~bits); }

    private unmarkCodePage(page: number): void {
        this.unmark(page, STORE_MAP_CODE);
        this.writableCodePages.delete(page);
    }

    private askProcessors(what: number): void {
        if (!this.parallel) return;
        for (const cpu of this.cpus) {
            const word = (cpu + this.abi.cpu.SMC_WRITTEN) >>> 2;
            if (this.words[word] < what) Atomics.store(this.words, word, what);
        }
    }

    /**
     * Code in a page the guest can write looks at the marks of its pages before it runs. They are taken back
     * with those of all writable code, except when the page has become read-only since.
     */
    private settleMarks(pc: number): boolean {
        if (!this.parallel) return false;
        let invalidated = false;
        for (const { sourcePages } of [...this.linkedBySource.get(pc >>> 12) ?? []]) for (const page of sourcePages) {
            if (!this.isMarkedWritten(page)) continue;
            this.askProcessors(LOOK_AT_MARKS);
            this.takeMarks(page);
            invalidated = this.checkWrittenPage(page, -1) || invalidated;
        }
        return invalidated;
    }

    private checkWrittenPage(page: number, stackPage: number): boolean {
        const modules = this.linkedBySource.get(page);
        if (!modules) return this.invalidateTranslationPages(page, page + 1);
        let invalidated = false;
        // After a stack trampoline returns, every push would otherwise scan its page.
        // Park demand code like a normal eviction. Re-entry checks its exact bytes.
        if (page === stackPage) {
            invalidated = this.retireStackCode(page, modules);
            if (!modules.size) return invalidated;
        }
        this.translationStats.smcPageChecks++;
        if (!this.findChange(page)) return invalidated;
        for (const module of modules) if (this.wasRewritten(module)) {
            this.setAside(module);
            invalidated = true;
        }
        return invalidated;
    }

    /** Finds the part of a page that differs from its last check, and takes it as checked. */
    private findChange(page: number): boolean {
        const words = this.words, start = page * (PAGE / 4), count = PAGE / 4;
        const checked = this.checkedPages.get(page);
        let from = 0, end = count;
        if (checked) {
            while (from < count && words[start + from] === checked[from]) from++;
            if (from === count) return false;
            while (words[start + end - 1] === checked[end - 1]) end--;
            for (let i = from; i < end; i++) checked[i] = words[start + i];
        } else this.checkedPages.set(page, words.slice(start, start + count));
        this.changedFrom = (start + from) * 4;
        this.changedEnd = (start + end) * 4;
        return true;
    }

    /** A translation made since the page was checked may come from other bytes than the page had then. */
    private recheckPages(code: readonly CodeSnapshot[]): void {
        for (const { address, bytes } of code) {
            const page = address >>> 12, checked = this.checkedPages.get(page);
            if (checked && !holdsCode(new Uint8Array(checked.buffer), { address: address & (PAGE - 1), bytes })) {
                this.checkedPages.delete(page);
            }
        }
    }

    private wasRewritten({ code }: LinkedModule): boolean {
        if (!code) return true;
        for (const piece of code) {
            if (piece.address < this.changedEnd && piece.address + piece.bytes.length > this.changedFrom &&
                !holdsCode(this.bytes, piece)) return true;
        }
        return false;
    }

    /** Unlink a translation, keeping one that can be checked against memory for when its bytes return. */
    private setAside(module: LinkedModule): void {
        const { code, root, wasmBytes } = module;
        this.unlinkModule(module);
        // Linking wraps the park entry, and the wrapper belongs to one binding.
        if (code && root !== undefined && !(this.parkExit && module.entries.includes(this.parkExit.address)) &&
            !(globalThis as { __wwtNoRelink?: boolean }).__wwtNoRelink) {
            this.idle.add(module, root, code, wasmBytes);
        } else this.releaseSlots(module);
    }

    private resumePreempt(cpu: number, eip: number): number {
        const wroteCode = this.flushAtPreempt(cpu, eip);
        const precise = this.preciseFast;
        if (this.onPreempt?.(cpu, eip) ?? true) return 1;
        if (!wroteCode && this.preciseFast === precise) return 0;
        this.restartAfterSmc = eip;
        return 1;
    }

    private flushAtPreempt(cpu: number, eip: number): boolean {
        return this.flushSmc(cpu, eip, this.parallel && this.isMarkedWritten(eip >>> 12) ? "marked" : "asked");
    }

    /** Which pages to look at when the CPU stops for this. */
    private pagesToCheck(fault: number): "asked" | "marked" | "all" {
        const { SMC_RESUME, PORT_OUT32, ACCESS_VIOLATION_EXECUTE } = this.abi.fault;
        if (!this.parallel || fault === PORT_OUT32 || fault === ACCESS_VIOLATION_EXECUTE) return "asked";
        // Stores that share a lookup mark their page after the last of them. A fault can come before it.
        return fault === SMC_RESUME ? "marked" : "all";
    }

    private resumeFault(cpu: number, code: number, eip: number, info: number): number {
        const fault = code >>> 0;
        const { SMC_FIRST_PAGE, SMC_END_PAGE } = this.abi.cpu, page = eip >>> 12;
        const ownPage = fault === this.abi.fault.SMC_RESUME && this.words[(cpu + SMC_FIRST_PAGE) >>> 2] === page &&
            this.words[(cpu + SMC_END_PAGE) >>> 2] === page + 1;
        const wroteCode = this.flushSmc(cpu, eip, this.pagesToCheck(fault));
        if (fault === this.abi.fault.SMC_RESUME) {
            if (this.wallClock && !wroteCode && !this.settleMarks(eip)) return 0;
            this.hotSmcHits = ownPage ? (page === this.hotSmcPage ? this.hotSmcHits + 1 : 1) : 0;
            this.hotSmcPage = ownPage ? page : -1;
            this.restartAfterSmc = eip >>> 0;
            return this.yieldAddress;
        }
        const precise = this.preciseFast;
        const next = this.onFault?.(cpu, fault, eip >>> 0, info >>> 0);
        if (next === undefined) throw new Error(`Unhandled WWT exception 0x${(code >>> 0).toString(16)} at 0x${(eip >>> 0).toString(16)}`);
        // A caller resumed by an inline return would go on in code compiled for the old
        // mode, without the code-write checks the new one needs.
        if ((wroteCode || this.preciseFast !== precise) && next !== this.yieldAddress && next !== this.stopAddress) {
            this.restartAfterSmc = next;
            return this.yieldAddress;
        }
        return next;
    }

    private releaseSlots(module: LinkedModule): void {
        for (let slot = module.firstSlot; slot < module.firstSlot + module.slotCount; slot++) {
            this.table.set(slot, null);
        }
        this.onRelease?.(module.firstSlot);
    }

    /** Take a module out of every lookup. Its table slots stay until `releaseSlots`. */
    private unlinkModule(module: LinkedModule): void {
        if (module.image && this.hotModule?.hotOf!.includes(module.image)) this.setAside(this.hotModule);
        module.linked = false;
        this.unwatchedCode.delete(module);
        this.onUnlink?.();
        this.askProcessors(FRAMES_ARE_OLD);
        for (const page of module.sourcePages) {
            const dependencies = this.linkedBySource.get(page)!;
            dependencies.delete(module);
            if (!dependencies.size) this.linkedBySource.delete(page);
        }
        for (const page of module.entryPages) {
            this.dropAliasesTargeting(page);
            const l2 = this.l1At(page);
            const entries = this.entriesByPage.get(page);
            if (l2 === this.zeroL2 || !entries) continue;
            for (const pc of entries) {
                const index = l2 / 4 + (pc & (PAGE - 1));
                const slot = this.words[index];
                if (slot < module.firstSlot || slot >= module.firstSlot + module.slotCount) continue;
                const before = module.replaced?.get(pc);
                if (before?.module.linked) {
                    this.words[index] = before.slot;
                    continue;
                }
                this.words[index] = 0;
                entries.delete(pc);
            }
            if (!entries.size) {
                this.setL1(page, this.zeroL2);
                this.entriesByPage.delete(page);
            }
        }
        if (this.wallClock) for (const page of module.sourcePages) {
            if (!this.linkedBySource.has(page) && this.l1At(page) === this.zeroL2) this.unmarkCodePage(page);
        }
        if (module.traps) this.traps?.remove(module.traps);
        if (module !== this.hotModule) return;
        this.hotModule = undefined;
        this.hotCode?.dropped();
    }

    invalidateTranslationPages(first: number, end: number, startByte = first * PAGE, endByte = end * PAGE): boolean {
        // Independent trampolines can share a page. Only the overwritten publication expires.
        if (this.stackCode.size) this.forgetTransientCode(startByte, endByte);
        return this.dropTranslationPages(first, end);
    }

    private dropTranslationPages(first: number, end: number): boolean {
        let invalidated = false;
        for (let page = first; page < end && this.linkedBySource.size; page++) {
            const dependencies = this.linkedBySource.get(page);
            if (dependencies) for (const module of dependencies) {
                this.setAside(module);
                invalidated = true;
            }
        }
        // A region can inline or directly link any entry in its source window.
        // A separate translation rooted anywhere in that window can publish entries.
        const fullReset = first === 0 && end >= Math.ceil(this.guestLimit / PAGE);
        const preciseFast = this.wallClock && this.abi.fault.SMC_RESUME !== undefined;
        const reach = preciseFast || (this.abi.fault.SMC_RESUME === undefined && !this.wallClock)
            ? 0 : this.regionWindow / PAGE;
        first = Math.max(0, first - Math.max(1, reach));
        end = Math.min(PAGE_COUNT, end + reach);
        for (let page = first; page < end; page++) {
            if (this.dropAliasesTargeting(page)) invalidated = true;
            if (this.l1At(page) !== this.zeroL2) {
                this.setL1(page, this.zeroL2);
                invalidated = true;
            }
            const entries = this.entriesByPage.get(page);
            if (entries && this.traps) for (const pc of entries) this.traps.removeAll(pc);
            this.entriesByPage.delete(page);
            if (this.wallClock && !this.linkedBySource.has(page)) this.unmarkCodePage(page);
        }
        if (fullReset) {
            this.fullResets++;
            this.checkedPages.clear();
            this.idle.clear();
            this.traps?.clear();
        }
        this.publishCodeWritePolicy();
        return invalidated;
    }

    enableMmio(): boolean {
        if (this.wallClock) throw new Error("This device needs MMIO. Select protected WWT mode.");
        if (this.guestMmio) return false;
        this.guestMmio = true;
        while (this.linkedBySource.size) {
            const modules = this.linkedBySource.values().next().value!;
            const module = modules.values().next().value!;
            this.unlinkModule(module);
            this.releaseSlots(module);
        }
        // Generated modules enter through L1. Clearing every root removes
        // future entries into the old code. WwtCpu also unwinds active
        // Wasm frames, which can still hold direct intra-module links.
        for (const page of this.entriesByPage.keys()) {
            this.setL1(page, this.zeroL2);
            this.unmark(page, STORE_MAP_CODE);
        }
        this.entriesByPage.clear();
        return true;
    }

    setParkExit(address: number, publish: (cpu: number, pc: number) => void): () => void {
        if (!this.wallClock || !Number.isInteger(address) || address <= 0 || address + 1 >= this.guestLimit) {
            throw new RangeError("Invalid WWT scheduler park address");
        }
        if (this.parkExit) this.invalidateParkEntry(this.parkExit.address);
        const binding = { address, publish };
        this.parkExit = binding;
        const slot = this.lookup(address);
        if (slot > 1) this.wrapParkEntry(address, slot);
        return () => {
            if (this.parkExit !== binding) return;
            this.invalidateParkEntry(address);
            this.parkExit = undefined;
        };
    }

    private invalidateParkEntry(address: number): void {
        this.invalidateTranslationPages(address >>> 12, ((address + 1) >>> 12) + 1);
    }

    private isParkInstruction(address: number): boolean {
        return this.bytes[address] === 0xeb && this.bytes[address + 1] === 0xfe;
    }

    private wrapParkEntry(address: number, slot: number): void {
        const binding = this.parkExit;
        if (binding?.address !== address || !this.isParkInstruction(address)) return;
        const original = this.table.get(slot);
        if (typeof original !== "function") throw new Error("Missing WWT scheduler park entry");
        const decide = (cpu: number): number => {
            if (!this.isParkInstruction(address) || this.canExecute?.(address) === false ||
                ((address & (PAGE - 1)) === PAGE - 1 && this.canExecute?.(address + 1) === false)) {
                this.invalidateParkEntry(address);
                this.restartAfterSmc = address;
                return this.yieldAddress;
            }
            if (this.parkExit !== binding) return 0;
            // Give the scheduler a boundary even if the current thread has not
            // completed its transition into a wait state.
            binding.publish(cpu, address);
            return this.yieldAddress;
        };
        // A park decision exits the kernel; otherwise tail-call the original entry.
        // Both functions and the dispatcher use the same (cpu: i32) -> pc signature.
        const body = [1, 1, 0x7f, 0x20, 0, 0x10, 0, 0x22, 1, 0x04, 0x40,
            0x20, 1, 0x0f, 0x0b, 0x20, 0, 0x12, 1, 0x0b];
        const name = (value: string) => [value.length, ...new TextEncoder().encode(value)];
        const section = (id: number, data: number[]) => [id, data.length, ...data];
        const imported = (field: string) => [...name("env"), ...name(field), 0, 0];
        this.parkTrampoline ??= new WebAssembly.Module(Uint8Array.of(
            0, 97, 115, 109, 1, 0, 0, 0,
            ...section(1, [1, 0x60, 1, 0x7f, 1, 0x7f]),
            ...section(2, [2, ...imported("decide"), ...imported("original")]),
            ...section(3, [1, 0]), ...section(7, [1, ...name("enter"), 0, 2]),
            ...section(10, [1, body.length, ...body]),
        ));
        const wrapped = new WebAssembly.Instance(this.parkTrampoline, { env: { decide, original } });
        this.table.set(slot, wrapped.exports.enter as WasmFn);
    }

    private dropAliasesTargeting(page: number): boolean {
        const pages = [page];
        let invalidated = false;
        while (pages.length) {
            const target = pages.pop()!;
            const aliases = this.aliasesByTargetPage.get(target);
            if (!aliases) continue;
            this.aliasesByTargetPage.delete(target);
            for (const [pc, slot] of aliases) {
                const source = pc >>> 12;
                const l2 = this.l1At(source);
                const index = l2 / 4 + (pc & (PAGE - 1));
                if (l2 === this.zeroL2 || this.words[index] !== slot) continue;
                this.words[index] = 0;
                this.entriesByPage.get(source)?.delete(pc);
                // A direct jump can reuse an entry which is itself an alias.
                if (source !== target) pages.push(source);
                invalidated = true;
            }
        }
        return invalidated;
    }

    /**
     * A miss on a direct JMP reuses its target's translation. Translated, the JMP is an
     * exit from its own region whenever the target lies outside it, and an exit returns the
     * target to the caller, which then unwinds every frame to the dispatcher. HLE export
     * bodies redirected to inline stubs are exactly that shape, on the hottest calls.
     */
    private aliasJump(cpu: number, address: number): number {
        if (!this.wallClock || this.aliasDepth >= 4 || (address & (PAGE - 1)) > PAGE - 5) return 0;
        // Writable jumps need their own decoded source range.
        if (this.abi.fault.SMC_RESUME !== undefined && this.isWritableCodePage(address >>> 12)) return 0;
        const b = this.bytes;
        let target: number;
        if (b[address] === 0xe9) {
            target = (address + 5 + (b[address + 1] | (b[address + 2] << 8) | (b[address + 3] << 16) | (b[address + 4] << 24))) >>> 0;
        } else if (b[address] === 0xeb) {
            target = (address + 2 + ((b[address + 1] << 24) >> 24)) >>> 0;
        } else {
            return 0;
        }
        if (target === address || target < this.abi.null_limit || target >= this.guestLimit ||
            (this.canExecute && !this.canExecute(target))) return 0;
        let slot = this.lookup(target);
        if (!slot) {
            this.aliasDepth++;
            try { slot = this.translateAt(cpu, target); } finally { this.aliasDepth--; }
        }
        if (slot <= 1) return 0;
        this.installEntry(address, slot);
        let aliases = this.aliasesByTargetPage.get(target >>> 12);
        if (!aliases) this.aliasesByTargetPage.set(target >>> 12, aliases = new Map());
        aliases.set(address, slot);
        this.translationStats.jumpAliases++;
        return slot;
    }

    /** Whether the bytes before `a` decode as a CALL: `a` is then most likely a return address. */
    private followsCall(a: number): boolean {
        const m = this.bytes;
        return (a >= 5 && m[a - 5] === 0xe8) || (a >= 6 && m[a - 6] === 0xff && (m[a - 5] & 0x38) === 0x10)
            || (a >= 2 && m[a - 2] === 0xff && (m[a - 1] & 0xf8) === 0xd0)
            || (a >= 3 && m[a - 3] === 0xff && (m[a - 2] & 0xf8) === 0x50);
    }

    /**
     * End of the region for a miss that resumes a function in the middle, or 0 for any other.
     * Only the dispatcher enters a return address, after a thread switch unwound its frames,
     * and a function can be resumed at every call it makes: translating the rest of it each
     * time is quadratic in its size. No translated frame sits above such an entry, so leaving
     * the region early costs one lookup. A region that was cut continues the same way.
     */
    private resumeEnd(address: number): number {
        const chunk = (globalThis as { __wwtResumeChunk?: number }).__wwtResumeChunk ?? RESUME_CHUNK;
        if (!this.wallClock || !chunk) return 0;
        const cut = Math.ceil(address / chunk) * chunk;
        const continues = cut - address < MAX_INSTRUCTION_BYTES && this.resumeCuts.has(cut);
        if (!continues && !this.followsCall(address)) return 0;
        return Math.ceil((address + MAX_INSTRUCTION_BYTES) / chunk) * chunk;
    }

    private zeroRunEnd(address: number, end: number): number {
        const words = ZERO_RUN >>> 2;
        let run = 0;
        for (let word = (address + 3) >>> 2, last = end >>> 2; word < last; word++) {
            if (this.words[word] !== 0) {
                run = 0;
            } else if (++run === words) {
                return Math.min(end, Math.max((word + 1 - words) << 2, address + MAX_INSTRUCTION_BYTES));
            }
        }
        return end;
    }

    private translateAt(cpu: number, address: number): number {
        if (address >= this.guestLimit || (this.canExecute && !this.canExecute(address))) {
            this.words[(cpu + this.abi.cpu.EIP) >>> 2] = this.resumeFault(cpu, this.abi.fault.ACCESS_VIOLATION_EXECUTE, address, address);
            return 1;
        }
        if (!(globalThis as { __wwtNoJumpAlias?: boolean }).__wwtNoJumpAlias) {
            const alias = this.aliasJump(cpu, address);
            if (alias) return alias;
            if (this.restartAfterSmc !== undefined) return 1;
        }
        if (this.unwatchedCode.size) this.dropOverwrittenStackCode();
        const idle = this.idle.take(address, this.bytes);
        // Before precise tracking, only published stack code is kept.
        if (idle && (!this.preciseFast || idle.codeWrites === "leave" || !idle.sourcePages.some(page => this.isWritableCodePage(page)))) {
            this.linkModule(idle, true);
            this.translationStats.relinked++;
            // Code that switches between known variants has its translations.
            this.hotSmcHits = 0;
            return this.lookup(address);
        }
        if (idle) this.releaseSlots(idle);
        const codeEnd = this.codeEnd?.(address) ?? this.guestLimit;
        const resumeEnd = this.resumeEnd(address);
        let end = Math.min(resumeEnd || address + this.regionWindow, codeEnd, this.guestLimit);
        if (codeEnd >= this.guestLimit) end = this.zeroRunEnd(address, end);
        let known: number[] = [];
        for (let page = address >>> 12; page <= (end - 1) >>> 12; page++) {
            const entries = this.entriesByPage.get(page);
            if (entries && this.l1At(page) !== this.zeroL2) for (const pc of entries) {
                if (pc > address && pc < end) known.push(pc);
            }
        }
        const start = performance.now();
        const preciseCapable = this.wallClock && this.abi.fault.SMC_RESUME !== undefined;
        let codeWrites: CodeWrites = !this.preciseFast ? "ignore" : this.isWritableCodePage(address >>> 12) ? "leave" : "record";
        let wasm: Uint8Array<ArrayBuffer>;
        let module: WebAssembly.Module;
        let ranges: Uint32Array | undefined;
        let built: number;
        let source: Uint8Array;
        for (;;) {
            try {
                // Another processor can write the code meanwhile.
                source = this.parallel ? this.bytes.slice(address, end) : this.bytes.subarray(address, end);
                wasm = this.compiler.translate(source, address, known,
                    this.guestLimit, this.guestMmio, this.regionOpt, codeWrites, this.bytes);
                built = performance.now();
                module = new WebAssembly.Module(wasm);
                if (this.isWithoutFunctions(module)) {
                    // The compiler makes no function for bytes that are no instruction.
                    this.words[(cpu + this.abi.cpu.EIP) >>> 2] = this.resumeFault(cpu, this.abi.fault.ILLEGAL_INSTRUCTION, address, address);
                    return 1;
                }
                ranges = preciseCapable ? this.demandCodeRanges(module, address.toString(16)) : undefined;
                // The region continued from read-only code into a page the guest can write.
                if (codeWrites !== "record" || !ranges || !this.hasWritableSource(ranges)) break;
                codeWrites = "leave";
            } catch (error) {
                if (!(error instanceof WwtTranslationStackOverflow)) throw error;
                // Bound the compiler's recursive CFG walk. The shortest retry
                // still has room to decode a complete x86 instruction.
                const shorterEnd = address + (end - address > PAGE ? PAGE : MAX_INSTRUCTION_BYTES);
                if (shorterEnd >= end) throw error;
                end = shorterEnd;
                known = known.filter(pc => pc < end);
            }
        }
        const unwatched = ranges !== undefined && !this.preciseFast && this.hasWritableSource(ranges);
        if (ranges && unwatched && !this.isPublishedStackCode(ranges) && this.activatePreciseFast("translation", address)) {
            // The miss may be inside older translated callers. Unwind first so no
            // unchecked continuation can execute after the new code becomes reachable.
            this.restartAfterSmc = address;
            this.words[(cpu + this.abi.cpu.EIP) >>> 2] = this.yieldAddress;
            return 1;
        }
        if (resumeEnd && end === resumeEnd && ranges && ranges[ranges.length - 1] > end - MAX_INSTRUCTION_BYTES) this.resumeCuts.add(end);
        this.installCompiledModule(module, address.toString(16), undefined, undefined, this.wallClock !== undefined,
            ranges && { root: address, source, ranges, wasm, unwatched }, codeWrites);
        if (!this.wallClock && this.abi.fault.SMC_RESUME !== undefined) {
            for (let page = address >>> 12; page <= (end - 1) >>> 12; page++) {
                this.markCodePage(page);
            }
        }
        this.translationStats.compiled++;
        this.translationStats.compilerMs += built - start;
        this.translationStats.installMs += performance.now() - built;
        this.translationStats.wasmBytes += wasm.byteLength;
        const slot = this.lookup(address);
        if (!slot) throw new Error(`Missing translated entry at 0x${address.toString(16)}`);
        return slot;
    }

    private isWithoutFunctions(module: WebAssembly.Module): boolean {
        const [map] = WebAssembly.Module.customSections(module, this.abi.funcs_section);
        return !!map && new Uint32Array(map)[0] === 0;
    }

    private demandCodeRanges(module: WebAssembly.Module, name: string): Uint32Array {
        const [dependencies] = WebAssembly.Module.customSections(module, "wwt.smc_ranges");
        if (!dependencies || dependencies.byteLength % 8) {
            throw new Error(`Invalid demand-code dependencies in ${name}`);
        }
        const ranges = new Uint32Array(dependencies);
        for (let i = 0; i < ranges.length; i += 2) {
            if (ranges[i] >= ranges[i + 1] || ranges[i + 1] > this.guestLimit) {
                throw new Error(`Invalid demand-code range in ${name}`);
            }
        }
        return ranges;
    }

    private hasWritableSource(ranges: Uint32Array): boolean {
        let last = -1;
        for (let i = 0; i < ranges.length; i += 2) {
            const end = (ranges[i + 1] - 1) >>> 12;
            for (let page = Math.max(last + 1, ranges[i] >>> 12); page <= end; page++) {
                if (this.isWritableCodePage(page)) return true;
            }
            last = end;
        }
        return false;
    }

    /** Lives as long as the image, so what it refers to must not include the file that the image was loaded from. */
    private relinker(again: PackAgain, name: string, image: WwtPeImageBounds, profile: number[],
        bundle: BundlePeAot | undefined, allowCompile: boolean, inlineProfile?: Uint8Array<ArrayBuffer>, usualTargets?: Uint8Array<ArrayBuffer>): RelinkImage {
        const ranges = image.executableRanges!;
        const executable = (address: number) => ranges.some(({ start, end }) => start <= address && address < end);
        return async current => {
            const file = await again(this.bytes);
            if (file) await this.loadPeAot(file, name, executable, () => current() && holdsPackedCode(this.bytes, file, image.base, ranges),
                profile, image, undefined, bundle, allowCompile, undefined, inlineProfile, usualTargets);
        };
    }

    async loadPeAot(file: Uint8Array<ArrayBuffer>, name: string, executable: (address: number) => boolean,
        verifyCurrent: () => boolean, profile: number[] = [], fullImage?: WwtPeImageBounds,
        onStatus?: (status: PeAotStatus) => void, bundle?: BundlePeAot, allowCompile: boolean | "background" = true,
        skipSignal?: AbortSignal, inlineProfile?: Uint8Array<ArrayBuffer>, usualTargets?: Uint8Array<ArrayBuffer>): Promise<void> {
        const guestMmio = this.guestMmio;
        if (this.wallClock && (!fullImage || !this.canLinkUpstreamImage(fullImage))) {
            onStatus?.({ phase: "fallback", reason: "ineligible" });
            return;
        }
        const policy = this.wallClock ? "upstream-linked-v1" : fullImage ? "linked-smc-v2" : "page-local-v2";
        const started = performance.now();
        let translateMs = 0;
        let translated = false;
        // Snapshot the exact bytes used for both the cache lookup and any deferred refresh.
        const edges = inlineProfile?.length && this.compiler.supportsInlineProfile ? inlineProfile.slice() : undefined;
        const learned = usualTargets?.length && this.compiler.supportsUsualTargets ? usualTargets.slice() : undefined;
        const digest = await sha256Hex(file);
        const keyFor = (mode: CodeWrites) => peAotCacheKey(digest,
            `${this.compiler.cacheId}/${this.guestLimit}/${this.compiler.flags(this.guestLimit, guestMmio, mode)}/${policy}-opt1`, edges);
        const tracked = this.wallClock && this.abi.fault.SMC_RESUME !== undefined ? fullImage : undefined;
        // The first call into mutable code must not discard its freshly linked caller.
        let codeWrites: CodeWrites = this.preciseFast || tracked?.writableTail ? "record" : "ignore";
        let key = await keyFor(codeWrites);
        if (tracked && codeWrites === "ignore") {
            // Built only after the program ran writable code, which it is then going to do again.
            const recording = await keyFor("record");
            if (bundle?.has(recording) || (allowCompile && await getPeAotFile(recording))) {
                codeWrites = "record";
                key = recording;
            }
        }
        const again = tracked && codeWrites === "ignore" ? this.keepsImages && this.compiler.supportsHotCode ? always(file) :
            packedAgain(file, digest, tracked.base, tracked.executableRanges!) : undefined;
        const relink = again && this.relinker(again, name, tracked!, profile, bundle, allowCompile !== false, inlineProfile, usualTargets);
        const cached = allowCompile ? await readPeAot(key) : null;
        const background = allowCompile && !!this.wallClock && typeof Worker !== "undefined";
        const plan = planPeAot(cached?.seeds ?? null, profile, background);
        let layerModule: WebAssembly.Module | undefined;
        const baked = plan !== "use" ? await bundle?.read(key).catch(() => undefined) : undefined;
        const bakedPlan = planPeAot(baked?.seeds ?? null, profile, background);
        if (baked && bakedPlan !== "rebuild" && (!cached || missingSeeds(baked.seeds, profile) < missingSeeds(cached.seeds, profile))) {
            layerModule = await WebAssembly.compile(baked.bytes).catch(() => undefined);
        }
        const inUse = layerModule ? baked! : plan === "rebuild" ? null : cached;
        if (!allowCompile && !inUse) {
            onStatus?.({ phase: "fallback", reason: "ineligible" });
            return;
        }
        const seeds = joinSeeds([...baked?.seeds ?? [], ...cached?.seeds ?? []], profile);
        const targets = joinUsualTargets(joinUsualTargets(baked?.usualTargets, cached?.usualTargets), learned);
        notePeAotLookup(inUse?.bytes ?? null);
        const request = { module: this.compiler.module, cacheId: this.compiler.cacheId, file, profile: seeds, guestLimit: this.guestLimit, codeWrites, inlineProfile: edges, usualTargets: targets,
            atomics: this.compiler.atomics, recordCalls: this.compiler.recordCalls, loadThreaded: this.loadThreadedCompiler };
        const store = async (wasm: Uint8Array<ArrayBuffer>) => {
            await writePeAot(key, wasm, seeds, targets);
            await bundle?.record(key);
        };
        const refreshInBackground = () => {
            const gain = missingSeeds(inUse?.seeds ?? [], profile) + missingUsualTargets(inUse?.usualTargets, learned);
            const refresh = this.peCompiler.refresh(request, key, store, gain);
            if (refresh) this.peAotWrites.push(refresh);
        };
        // A profiled runtime DLL can warm the cache for a future load. Never link
        // after returning to the guest, which may have already unmapped the DLL.
        if (allowCompile === "background" && !inUse) {
            this.translationStats.runtimePeDemand++;
            if (background && profile.length && !skipSignal?.aborted) refreshInBackground();
            onStatus?.({ phase: "fallback", reason: "skipped" });
            return;
        }
        let bytes: Uint8Array<ArrayBuffer>;
        if (inUse) {
            bytes = inUse.bytes;
            if (!layerModule) void bundle?.record(key);
        } else {
            const start = performance.now();
            if (this.wallClock && typeof Worker !== "undefined") {
                onStatus?.({ phase: "starting" });
                bytes = await this.peCompiler.compile(request, ({ startedAt, work }) => onStatus?.({ phase: "compiling", startedAt, work }), {
                    key,
                    skipSignal,
                    publish: wasm => {
                        const write = store(wasm);
                        this.peAotWrites.push(write);
                        return write;
                    },
                    trackBackground: task => this.peAotWrites.push(task),
                });
            } else {
                onStatus?.({ phase: "compiling", startedAt: performance.timeOrigin + performance.now() });
                bytes = this.compiler.translatePe(file, seeds, this.guestLimit, guestMmio, !fullImage, codeWrites, edges, targets);
            }
            translateMs = performance.now() - start;
            translated = true;
            onStatus?.({ phase: "output" });
            if (!background) await store(bytes);
        }
        const outdated = (layerModule ? bakedPlan === "use-and-refresh" && hostImprovesPeAot() : plan === "use-and-refresh")
            || (this.compiler.recordCalls && outgrewUsualTargets(inUse?.usualTargets, learned));
        if (!translated && background && outdated) refreshInBackground();
        const source = translated ? "compiler" : "cache";
        onStatus?.({ phase: "finalizing", source });
        const compiling = performance.now();
        const compiled = layerModule ?? await WebAssembly.compile(bytes);
        const superseded = this.preciseFast && codeWrites === "ignore";
        if (this.guestMmio !== guestMmio || superseded || !verifyCurrent()) {
            if (superseded && relink) this.queueRelink(relink);
            onStatus?.({ phase: "fallback", reason: "image-changed" });
            return;
        }
        if (this.wallClock && fullImage && !this.canLinkUpstreamImage(fullImage)) {
            onStatus?.({ phase: "fallback", reason: "ineligible" });
            return;
        }
        const installing = performance.now();
        // Flush unchecked callers only after the candidate passed all asynchronous checks.
        if (codeWrites !== "ignore" && !this.preciseFast) this.activatePreciseFast("PE", fullImage!.base);
        const image: HotCodeImage | undefined = again && tracked?.digest ? { digest: tracked.digest, base: tracked.base, end: tracked.end,
            code: tracked.executableRanges!, packed: again, packedDigest: digest, module: compiled, usualTargets: targets } : undefined;
        const module = this.installCompiledModule(compiled, name, executable, fullImage, false, undefined, codeWrites, relink, image);
        const report = { name, policy, codeWrites, seeds: profile.length, source, translateMs,
            lookupAndStoreMs: compiling - started - translateMs, compileModuleMs: installing - compiling,
            installMs: performance.now() - installing,
            wasmBytes: bytes.length, entries: module.entries, ...(layerModule ? { baked: true } : {}) };
        console.info("[WWT AOT] " + JSON.stringify(report));
        onStatus?.({ phase: "ready", source });
        this.hotCode?.imageLinked();
    }

    loadModuleSync(bytes: Uint8Array, name: string, canInstall?: (address: number) => boolean,
        fullImage?: WwtPeImageBounds): WwtModule & { entries: number } {
        return this.installCompiledModule(new WebAssembly.Module(bytes as Uint8Array<ArrayBuffer>), name, canInstall, fullImage);
    }

    private installCompiledModule(module: WebAssembly.Module, name: string, canInstall?: (address: number) => boolean,
        fullImage?: WwtPeImageBounds, keepExisting = false,
        demand?: { root: number; source: Uint8Array; ranges: Uint32Array; wasm: Uint8Array<ArrayBuffer>; unwatched?: boolean }, codeWrites: CodeWrites = "ignore",
        relink?: RelinkImage, image?: HotCodeImage): WwtModule & { entries: number } {
        const map = this.functionMap(module, name);
        if (canInstall && map.subarray(1).some(pc => !canInstall(pc))) {
            throw new Error(`AOT address outside executable sections in ${name}`);
        }
        let sourcePages: Uint32Array | undefined;
        let code: CodeSnapshot[] | undefined;
        if (fullImage) {
            let [dependencies] = WebAssembly.Module.customSections(module, "wwt.smc_pages");
            if (this.wallClock && fullImage.executableRanges) {
                const pages = new Set<number>();
                for (const range of fullImage.executableRanges) {
                    for (let page = range.start >>> 12; page <= (range.end - 1) >>> 12; page++) pages.add(page);
                }
                dependencies = Uint32Array.from([...pages].sort((a, b) => a - b)).buffer;
            }
            if (!dependencies || dependencies.byteLength % 4 ||
                !Number.isInteger(fullImage.base) || !Number.isInteger(fullImage.end) ||
                fullImage.base < this.abi.null_limit || fullImage.base >= fullImage.end || fullImage.end > this.guestLimit) {
                throw new Error(`Invalid PE AOT dependency metadata in ${name}`);
            }
            const pages = new Uint32Array(dependencies);
            const min = fullImage.base >>> 12;
            const max = (fullImage.end - 1) >>> 12;
            let previous = min - 1;
            for (const page of pages) {
                if (page <= previous || page > max) {
                    throw new Error(`PE AOT dependency outside the mapped image in ${name}`);
                }
                previous = page;
            }
            const declared = new Set(pages);
            if (map.subarray(1).some(pc => !declared.has(pc >>> 12))) {
                throw new Error(`PE AOT entry missing a source dependency in ${name}`);
            }
            // The stock compiler can directly link across executable pages. Only
            // install an upstream linked image while all of its source is read-only.
            if (this.wallClock && pages.some(page => this.isWritableCodePage(page))) {
                throw new Error(`Cannot link writable executable pages in ${name}`);
            }
            sourcePages = pages;
        } else if (demand) {
            // A demand input window may contain data. Track only what the compiler decoded.
            const { root, source, ranges, unwatched } = demand;
            if (this.preciseFast || unwatched) code = [];
            const pages = new Set<number>();
            for (let i = 0; i < ranges.length; i += 2) {
                const start = ranges[i], finish = ranges[i + 1];
                for (let address = start; address < finish;) {
                    const page = address >>> 12;
                    const end = Math.min(finish, (page + 1) * PAGE);
                    pages.add(page);
                    code?.push({ address, bytes: source.slice(address - root, end - root) });
                    address = end;
                }
            }
            sourcePages = Uint32Array.from(pages);
        }
        const { instance, ...linked } = this.instantiate(module, map, demand);
        this.linkModule({ code, codeWrites, relink, image, root: demand?.root, wasmBytes: demand?.wasm.byteLength ?? 0,
            sourcePages: sourcePages ?? new Uint32Array(), ...linked }, keepExisting);
        return {instance, entries: map[0]};
    }

    /** The number of its functions, then their addresses. */
    private functionMap(module: WebAssembly.Module, name: string): Uint32Array {
        const [section] = WebAssembly.Module.customSections(module, this.abi.funcs_section);
        if (!section) throw new Error(`Missing i386 function map in ${name}`);
        const map = new Uint32Array(section);
        if (map[0] !== map.length - 1) throw new Error(`Invalid i386 function map in ${name}`);
        return map;
    }

    /** Puts the functions of a module into the table, for `linkModule`. */
    private instantiate(module: WebAssembly.Module, map: Uint32Array, demand?: { ranges: Uint32Array; wasm: Uint8Array<ArrayBuffer> }) {
        const base = this.wallClock ? this.reserveUpstreamTableSlots(map[0]) : this.table.grow(map[0]);
        const instance = new WebAssembly.Instance(module, {env: {
            memory: this.memory, table: this.table, table_base: base, lookup_l1: this.lookupL1,
            store_map: this.storeMap, zero_l2: this.zeroL2, tick: this.tickAddr,
            guest_limit: this.accessLimit,
            fault: (cpu: number, code: number, pc: number, info: number) => {
                this.words[this.inGuest] = 0;
                const next = this.resumeFault(cpu, code, pc, info);
                this.words[this.inGuest] = 1;
                return next;
            },
            preempt: (cpu: number, pc: number) => {
                this.words[this.inGuest] = 0;
                const stop = this.resumePreempt(cpu, pc >>> 0);
                this.words[this.inGuest] = 1;
                return stop;
            },
            math: x87Math, sin: Math.sin, cos: Math.cos,
            mmio: (cpu: number, address: number, size: number, write: number) => this.onMmio?.(cpu, address >>> 0, size, !!write) ?? address,
            hle_out32: () => 0, hle_out32_config: 0, ...this.natives,
        }});
        this.evalFlags ??= instance.exports.eflags as WasmFn;
        this.onLink?.({ module, wasm: demand?.wasm, ranges: demand?.ranges, firstSlot: base, slotCount: map[0] });
        const entries = map.subarray(1);
        const trapSection = this.abi.traps_section && WebAssembly.Module.customSections(module, this.abi.traps_section)[0];
        // The name of a WebAssembly function in JavaScript is its number.
        const traps = this.traps && trapSection && entries.length ? { entries, words: WwtTrapMap.parse(trapSection),
            first: Number(this.table.get(base)!.name) } : undefined;
        return { instance, entries, traps, firstSlot: base, slotCount: map[0], entryPages: new Set(entries.map(pc => pc >>> 12)) };
    }

    /**
     * From now on `hotCode` finds out what the program spends its time in, or takes it from its bundle.
     * `program`: SHA-256 of the file that it was started from. `cpus`: where its registers are.
     */
    startHotCode(program: string, { records, builds, bundled, bundle, cpus }: HotCodeStart): void {
        const { wallClock, compiler } = this;
        if (!wallClock || !compiler.supportsHotCode || (!records && !bundled)) return;
        this.hotCode?.end();
        this.hotCode = new HotCode({
            compiler, guestLimit: this.guestLimit, queue: this.peCompiler, records, builds, bundle, cpus, wanted: this.heatWanted,
            memory: this.memory.buffer as unknown as SharedArrayBuffer,
            images: () => this.linkedImages(),
            usualTargets: async ({ digest, base, end, code, usualTargets }) => joinUsualTargets(usualTargets,
                await peUsualTargets(digest, base, end - base, pc => code.some(range => pc >= range.start && pc < range.end))),
            link: (module, images) => this.linkHotModule(module, images),
            record: (source, found) => wallClock.recordHeat(source, found),
            keep: task => this.peAotWrites.push(task),
        }, program, bundled);
        this.hotCode.imageLinked();
    }

    /** What the recording of `hotCode` reads of the CPU that this worker runs. */
    heatCpu(cpu: number): HeatCpu {
        const { GPR, EIP } = this.abi.cpu;
        return { runs: [[this.inGuest * 4, 1]], esp: cpu + GPR + 16, eip: cpu + EIP };
    }

    private linkedImages(): HotCodeImage[] {
        const images = new Set<HotCodeImage>();
        for (const modules of this.linkedBySource.values()) for (const { image } of modules) if (image) images.add(image);
        return [...images];
    }

    /**
     * The module's functions do the same as those of the images. Their entries lead to it from now on, and
     * back to the old ones when it goes. Frames that are in an old function finish there.
     */
    private linkHotModule(module: WebAssembly.Module, images: readonly HotCodeImage[]): Uint32Array {
        const map = this.functionMap(module, "hot functions"), entries = map.subarray(1);
        const [pages] = WebAssembly.Module.customSections(module, "wwt.smc_pages");
        const sourcePages = new Uint32Array(pages ?? new ArrayBuffer(0)), declared = new Set(sourcePages);
        const isCode = (pc: number) => images.some(({ code }) => code.some(({ start, end }) => pc >= start && pc < end));
        if (!entries.length || entries.some(pc => !isCode(pc) || !declared.has(pc >>> 12)) ||
            sourcePages.some(page => this.isWritableCodePage(page) || !images.some(({ base, end }) => page >= base >>> 12 && page * PAGE < end))) {
            throw new Error("The hot functions do not fit their images");
        }
        const older = this.hotModule;
        this.hotModule = undefined;
        if (older) this.setAside(older);
        const replaced = new Map<number, { module: LinkedModule; slot: number }>();
        for (const pc of entries) {
            const slot = this.lookup(pc);
            for (const module of slot > 1 ? this.linkedBySource.get(pc >>> 12) ?? [] : []) {
                if (slot >= module.firstSlot && slot < module.firstSlot + module.slotCount) replaced.set(pc, { module, slot });
            }
        }
        const { instance: _, ...linked } = this.instantiate(module, map);
        this.hotModule = { ...linked, codeWrites: "ignore", wasmBytes: 0, sourcePages, hotOf: images, replaced };
        // Jumps that took the old slot of their target find the new one at their next miss.
        for (const page of linked.entryPages) this.dropAliasesTargeting(page);
        this.linkModule(this.hotModule, false);
        return entries;
    }

    private linkModule(module: LinkedModule, keepExisting: boolean): void {
        const { code, entries, firstSlot, traps } = module;
        if (code) this.recheckPages(code);
        if (traps) this.traps?.add(traps);
        module.linked = true;
        if (code && !this.preciseFast) this.unwatchedCode.add(module);
        for (let i = 0; i < entries.length; i++) {
            if (!keepExisting || !this.lookup(entries[i])) this.installEntry(entries[i], firstSlot + i);
        }
        if (!entries.length) return;
        for (const page of module.sourcePages) {
            let dependencies = this.linkedBySource.get(page);
            if (!dependencies) this.linkedBySource.set(page, dependencies = new Set());
            dependencies.add(module);
            if (!this.wallClock || keepExisting) this.markCodePage(page);
        }
        // Until its page was marked as code, nothing told of a write by another processor.
        if (this.parallel && code) for (const piece of code) {
            if (holdsCode(this.bytes, piece)) continue;
            this.checkedPages.delete(piece.address >>> 12);
            this.mark(piece.address >>> 12, STORE_MAP_WRITTEN);
        }
    }

    private reserveUpstreamTableSlots(count: number): number {
        const base = this.tableUsed;
        const end = base + count;
        if (end > this.table.length) {
            this.table.grow(Math.max(this.table.length, end - this.table.length));
            this.onTableGrowth?.();
        }
        this.tableUsed = end;
        return base;
    }

    private canLinkUpstreamImage(image: WwtPeImageBounds): boolean {
        if (!image.executableRanges?.length) return false;
        for (const range of image.executableRanges) {
            for (let page = range.start >>> 12; page <= (range.end - 1) >>> 12; page++) {
                if (this.isWritableCodePage(page)) return false;
            }
        }
        return true;
    }

    private isWritableCodePage(page: number): boolean {
        const address = page * PAGE;
        return address >= this.abi.null_limit && (this.canWriteCode?.(address) ?? true);
    }

    private publishCodeWritePolicy(): void {
        if (!this.wallClock) return;
        // A guest write can clear CODE inside translated Wasm before the next host update.
        for (const page of this.writableCodePages) {
            if (!(this.bytes[this.storeMap + page] & STORE_MAP_CODE)) this.writableCodePages.delete(page);
        }
        const writable = Number(this.writableCodePages.size > 0);
        for (const cpu of this.cpus) this.words[(cpu + this.abi.cpu.CODE_WRITABLE) >>> 2] = writable;
    }

    updateCodePermissions(first: number, end: number): boolean {
        if (!this.wallClock) return false;
        // A page that stops being writable is not looked at again.
        let invalidated = this.parallel && this.checkWrittenPages(false);
        // The same bytes bring them back, so they are no reason for precise tracking.
        for (const module of this.unwatchedCode) if (module.sourcePages.some(page => page >= first && page < end)) this.setAside(module);
        for (let page = first; page < end; page++) {
            if (!(this.bytes[this.storeMap + page] & STORE_MAP_CODE) && !this.linkedBySource.has(page)) continue;
            const writable = this.isWritableCodePage(page);
            if (writable && this.activatePreciseFast("permission", page * PAGE)) return true;
            if (writable && (this.preciseFast || this.linkedBySource.has(page))) {
                invalidated = this.invalidateTranslationPages(page, page + 1) || invalidated;
            }
            if (writable && (this.bytes[this.storeMap + page] & STORE_MAP_CODE)) this.writableCodePages.add(page);
            else this.writableCodePages.delete(page);
        }
        this.publishCodeWritePolicy();
        return invalidated;
    }

    private markCodePage(page: number): void {
        this.mark(page, STORE_MAP_CODE);
        if (this.wallClock && this.isWritableCodePage(page) && !this.writableCodePages.has(page)) {
            this.writableCodePages.add(page);
            this.publishCodeWritePolicy();
        }
        // A write starting on the preceding page can straddle into this
        // code page. Keep that uncommon range check inside the map slow path.
        if (page > 0 && this.abi.fault.SMC_RESUME !== undefined) {
            this.mark(page - 1, STORE_MAP_CODE_NEXT);
        }
    }

    private installEntry(pc: number, slot: number): void {
        const page = pc >>> 12;
        let l2 = this.l1At(page);
        if (l2 === this.zeroL2) {
            l2 = this.allocatedL2.get(page) ?? this.nativeAlloc(PAGE * 4, 16);
            this.allocatedL2.set(page, l2);
            this.words.fill(0, l2 / 4, l2 / 4 + PAGE);
            this.setL1(page, l2);
            this.entriesByPage.set(page, new Set());
            this.markCodePage(page);
        }
        this.words[l2 / 4 + (pc & (PAGE - 1))] = slot;
        this.entriesByPage.get(page)!.add(pc);
        if (this.parkExit?.address === pc) this.wrapParkEntry(pc, slot);
    }

    /** Highest address that a translated access may start at. */
    private get accessLimit(): number { return this.guestLimit - this.abi.null_limit - 16; }

    /** What a processor in another worker builds its imports from. */
    processorLayout() {
        const { EIP, GPR, FS_BASE, CALL_DEPTH, PREEMPT_AT } = this.abi.cpu;
        return { memory: this.memory, kernel: this.kernelModule, tick: this.tickAddr, lookupL1: this.lookupL1, storeMap: this.storeMap,
            zeroL2: this.zeroL2, accessLimit: this.accessLimit, yieldAddress: this.yieldAddress,
            cpuFields: { EIP, GPR, FS_BASE, CALL_DEPTH, PREEMPT_AT } };
    }

    /** For guest threads that run in parallel. Before the first translation, as the compiler makes other code. */
    useAtomics(): void { this.compiler.atomics = this.parallel = true; }

    /** Whether the code that is translated from now on notes its indirect calls. */
    recordCalls(on: boolean): PeCallRecorder | undefined {
        const { CALL_TARGETS, CALL_TARGET_SLOTS } = this.abi.cpu;
        this.compiler.recordCalls = on && !!this.wallClock && !!CALL_TARGET_SLOTS;
        if (!this.compiler.recordCalls) return;
        return new PeCallRecorder(new Int32Array(this.memory.buffer), this.cpus, CALL_TARGETS, CALL_TARGET_SLOTS);
    }

    /** The access that a trap in translated code stands for. */
    trapFault(cpu: number, trap: Trap): { code: number; eip: number; address: number } | undefined {
        const site = this.traps?.at(trap);
        return site && { eip: site.eip, address: trapAddress(this.words, this.abi, cpu, site),
            code: (site.flags & this.abi.trap!.WRITE) ? this.abi.fault.ACCESS_VIOLATION_WRITE : this.abi.fault.ACCESS_VIOLATION };
    }

    /** The imports `fault`, `miss` and `preempt` of a CPU that runs in another worker. */
    remoteFault(cpu: number, code: number, eip: number, info: number): number {
        return this.remotely(() => this.resumeFault(cpu, code, eip, info));
    }
    remoteMiss(cpu: number, address: number): number { return this.remotely(() => this.onMiss(cpu, address)); }
    remotePreempt(cpu: number, eip: number): number {
        return this.remotely(() => {
            if (this.flushAtPreempt(cpu, eip)) this.restartAfterSmc = eip;
            return 0;
        });
    }

    /** Set by the calls above: the CPU's frames have to go, and its thread goes on here. */
    remoteRestart: number | undefined;

    /** This worker's own CPU may have a restart pending meanwhile. */
    private remotely(serve: () => number): number {
        const pending = this.restartAfterSmc;
        this.restartAfterSmc = undefined;
        try {
            const result = serve();
            this.remoteRestart = this.restartAfterSmc;
            return result;
        } finally {
            this.restartAfterSmc = pending;
        }
    }

    eflags(cpu: number): number {
        const A = this.abi.cpu;
        const get = (offset: number) => this.words[(cpu + offset) >>> 2];
        return this.evalFlags(get(A.FK), get(A.FR), get(A.FA), get(A.FB), get(A.FC))
            | (get(A.DF) << 10) | get(A.EFLAGS_SYS) | 2;
    }

    run(cpu: number, eip: number): number {
        const depth = this.abi.cpu.CALL_DEPTH;
        const depthWord = (cpu + depth) >>> 2;
        const savedDepth = this.wallClock && depth !== undefined ? this.words[depthWord] : undefined;
        try {
            for (;;) {
                if (this.hotSmcHits >= HOT_SMC_HITS && this.hotSmcPage === eip >>> 12 && this.onHotSmc) {
                    const { pc, hot } = this.onHotSmc(cpu, eip);
                    if (!hot) this.hotSmcHits = 0;
                    if (pc === this.yieldAddress) return pc;
                    eip = pc;
                }
                let result: number;
                this.words[this.inGuest] = 1;
                try {
                    result = this.kernelRun(cpu, eip) >>> 0;
                } catch (error) {
                    this.words[this.inGuest] = 0;
                    const trap = locateTrap(error);
                    const fault = trap && this.trapFault(cpu, trap);
                    if (!fault) throw error;
                    if (savedDepth !== undefined) this.words[depthWord] = savedDepth;
                    this.words[(cpu + this.abi.cpu.EIP) >>> 2] = fault.eip;
                    eip = this.resumeFault(cpu, fault.code, fault.eip, fault.address);
                    if (eip === this.stopAddress || eip === this.yieldAddress) return eip;
                    continue;
                } finally {
                    this.words[this.inGuest] = 0;
                    this.flushSmc(cpu);
                }
                const resume = this.restartAfterSmc;
                if (resume === undefined) return result;
                this.restartAfterSmc = undefined;
                eip = resume;
            }
        } finally {
            if (savedDepth !== undefined) this.words[depthWord] = savedDepth;
        }
    }
}
