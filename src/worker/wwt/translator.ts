import { jumpTableWindows } from "./jump-table-windows";
import type { WwtAbi } from "./cpu-provider";
import type { PeAotThreadStart } from "./pe-aot-thread-protocol";
import { MAX_INLINE_EDGES } from "./pe-profile";
// wwt_translate C ABI flags (crates/wwt-wasm/src/lib.rs).
const FLAG_NO_SMC_CHECKS = 1 << 1;
const FLAG_X64 = 1 << 2;
const FLAG_MEM64 = 1 << 3;
const FLAG_MEM_TRAPS = 1 << 4;
const FLAG_SMC_DEOPT = 1 << 5;
const FLAG_SOURCE_RANGES = 1 << 6;
const FLAG_SMC_RECORD = 1 << 7;
const FLAG_PROTECTED = 1 << 8;
// Only with FLAG_PROTECTED.
const FLAG_MMIO = 1 << 9;
const FLAG_FLAT = 1 << 10;
const FLAG_PAGE_LOCAL_PE = 1 << 11;
// LOCK and XCHG become atomic operations. Only for fast code.
const FLAG_ATOMICS = 1 << 12;
// Always so with FLAG_PROTECTED.
const FLAG_PORT_OUT32 = 1 << 13;
// Indirect calls without a usual target note where they go (pe-call-targets.ts).
const FLAG_RECORD_CALLS = 1 << 14;

// @transient(browser WebAssembly trap stack capability, independent of the guest)
let supportsTrapOffsets: boolean | undefined;
function canMapWasmTrap(): boolean {
    if (supportsTrapOffsets !== undefined) return supportsTrapOffsets;
    // (module (func (export "f") unreachable))
    const probe = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0,
        1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 7, 5, 1, 1, 102, 0, 0, 10, 5, 1, 3, 0, 0, 11);
    const f = new WebAssembly.Instance(new WebAssembly.Module(probe)).exports.f as () => void;
    try {
        f();
    } catch (error) {
        return supportsTrapOffsets = error instanceof WebAssembly.RuntimeError &&
            /wasm-function\[\d+\]:0x[0-9a-f]+/i.test(error.stack ?? "");
    }
    return supportsTrapOffsets = false;
}

const HEAP_LIMIT = 3.75 * 1024 ** 3;
// At least the threaded compiler's own data and first stack.
const SHARED_HEAP_INITIAL = 8 << 20;
const WASM_PAGE = 1 << 16;

type TranslatePe = (file: number, length: number, profile: number, profileCount: number,
    optLevel: number, flags: number) => number;
export type PeProgressSink = (phase: number, completed: number, total: number) => void;

interface TranslatorExports {
    memory: WebAssembly.Memory;
    wwt_alloc(length: number): number;
    wwt_free(address: number, length: number): void;
    wwt_kernel(): number;
    wwt_kernel_code64(): number;
    wwt_abi(): number;
    wwt_abi_protected(): number;
    wwt_translate_pe: TranslatePe;
    wwt_translate_pe_with_progress?: TranslatePe;
    wwt_translate_pe_with_inline_profile?(file: number, length: number, profile: number, profileCount: number,
        optLevel: number, flags: number, edges: number, edgeCount: number, progress: number): number;
    wwt_translate_pe_with_call_profile?(file: number, length: number, profile: number, profileCount: number,
        optLevel: number, flags: number, edges: number, edgeCount: number, targets: number, targetCount: number, progress: number): number;
    wwt_hot_image?(file: number, length: number, functions: number, facts: number, functionCount: number): number;
    wwt_translate_hot?(places: number, placeCount: number, targets: number, targetCount: number, mostInstructions: number,
        optLevel: number, flags: number, progress: number): number;
    wwt_translate_with_data?(code: number, length: number, base: bigint, entries: number, entryCount: number,
        known: number, knownCount: number, optLevel: number, flags: number, data: number, dataLength: number): number;
    wwt_translate(code: number, length: number, base: bigint, entries: number, entryCount: number,
        known: number, knownCount: number, optLevel: number, flags: number): number;
    // Only the threaded compiler has these.
    __tls_size?: WebAssembly.Global;
    __tls_align?: WebAssembly.Global;
    wwt_thread_new?(tlsSize: number, tlsAlign: number): number;
    wwt_threads_end?(): void;
}

export class WwtTranslationStackOverflow extends Error {}
export class WwtPeRefused extends Error {}

/** The machine to compile for: the fast one, the protected one, or the protected one without page tables. */
export type WwtTarget = "fast" | "protected" | "protected-flat";

/**
 * What fast code does when it stores to a page that holds translated code: nothing, mark the
 * page for the host, or leave the translation at once. Code the guest can write has to leave,
 * because the store may have changed the next instruction. Any other code only has to mark the
 * page, because writable code has the host look at the marked pages before it runs.
 */
export type CodeWrites = "ignore" | "record" | "leave";

/** What one module of the hot functions of several images is made from. */
export interface HotCodeInput {
    /** Packed PE files with the functions and facts of their modules (`wwt.funcs`, `wwt.facts`). */
    readonly images: readonly { file: Uint8Array<ArrayBuffer>; functions: Uint32Array; facts: Uint8Array }[];
    /** Addresses in the functions, the most important first. */
    readonly places: Uint32Array;
    /** Pairs of the return address of an indirect call and its usual target. */
    readonly targets: Uint32Array;
    readonly mostInstructions: number;
}

/** Owns the allocations returned by the CPU compiler's C API. Its heap is separate from guest RAM. */
export class WwtCompiler {
    readonly abi: WwtAbi;
    readonly memTraps: boolean;
    /** Built with threads: its heap is a shared memory, which other workers' instances can use too. */
    readonly threaded: boolean;
    /** The guest runs on more than one processor. */
    atomics = false;
    recordCalls = false;
    private wasm: TranslatorExports;

    private constructor(readonly module: WebAssembly.Module, readonly target: WwtTarget, readonly cacheId: string,
        private readonly peProgress?: PeProgressSink, private readonly heapLimit = HEAP_LIMIT) {
        this.threaded = WebAssembly.Module.imports(module).some(({ kind }) => kind === "memory");
        this.wasm = this.instantiate();
        this.abi = JSON.parse(new TextDecoder().decode(this.take(
            target === "fast" ? this.wasm.wwt_abi() : this.wasm.wwt_abi_protected())));
        this.memTraps = target === "fast" && canMapWasmTrap();
    }

    static fromAbi11Module(module: WebAssembly.Module, cacheId: string, peProgress?: PeProgressSink,
        heapLimit = HEAP_LIMIT): WwtCompiler {
        const compiler = new WwtCompiler(module, "fast", cacheId, peProgress, heapLimit);
        if (compiler.abi.version !== 11) throw new Error("Expected WWT ABI 11 compiler");
        return compiler;
    }

    static async load(url: string, target: WwtTarget): Promise<WwtCompiler> {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`WWT CPU compiler: HTTP ${response.status} at ${url}`);
        return WwtCompiler.fromBytes(await response.arrayBuffer(), target);
    }

    static async fromBytes(bytes: BufferSource, target: WwtTarget): Promise<WwtCompiler> {
        const [module, digest] = await Promise.all([
            WebAssembly.compile(bytes), crypto.subtle.digest("SHA-256", bytes),
        ]);
        const cacheId = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2,"0")).join("");
        return new WwtCompiler(module, target, cacheId);
    }

    /** What another worker needs to help with this compiler's translations. */
    newThread(): PeAotThreadStart {
        const { memory, wwt_thread_new, __tls_size, __tls_align } = this.wasm;
        const at = wwt_thread_new!(__tls_size!.value, __tls_align!.value) >>> 0;
        const [stackTop, tls] = new Uint32Array(memory.buffer, at, 2);
        return { module: this.module, memory, stackTop: stackTop!, tls: tls! };
    }

    /** Lets the helping workers return to their event loop. */
    endThreads(): void {
        this.wasm.wwt_threads_end!();
    }

    /** Part of what a cached translation goes by. Recording is not: code with and without it do the same. */
    flags(guestLimit: number, guestMmio = false, codeWrites: CodeWrites = "ignore"): number {
        const fixedLimit = guestLimit % (1 << 20) === 0 ? (guestLimit / (1 << 20)) << 16 : 0;
        if (this.target === "fast") {
            if (guestMmio) throw new Error("Fast WWT has no MMIO lowering. Use protected WWT.");
            // Until the machine turns precise tracking on, no page holding a translation is
            // writable (turning it on drops every translation and unwinds first), so
            // cpu.CODE_WRITABLE stays 0 and a code-write check could never take its branch.
            return fixedLimit | FLAG_PORT_OUT32 | (this.memTraps ? FLAG_MEM_TRAPS : 0) | (this.atomics ? FLAG_ATOMICS : 0)
                | (codeWrites === "ignore" ? FLAG_NO_SMC_CHECKS : codeWrites === "record" ? FLAG_SMC_RECORD : FLAG_SMC_DEOPT);
        }
        return fixedLimit | FLAG_PROTECTED | (guestMmio ? FLAG_MMIO : this.target === "protected-flat" ? FLAG_FLAT : 0);
    }

    private get recording(): number { return this.recordCalls ? FLAG_RECORD_CALLS : 0; }

    kernel(): Uint8Array<ArrayBuffer> {
        return this.take(this.wasm.wwt_kernel());
    }

    kernelX64(memory64: boolean): Uint8Array<ArrayBuffer> {
        this.x64Flags(memory64);
        return memory64 ? this.take(this.wasm.wwt_kernel_code64()) : this.kernel();
    }

    private x64Flags(memory64: boolean): number {
        if (this.target !== "fast" || !this.abi.cpu64 || this.abi.version !== 11) {
            throw new Error("x64 requires the fast ABI 11 compiler");
        }
        // The kernel imports the memory bounds. A fixed MiB limit is an i386-only encoding.
        return FLAG_X64 | (memory64 ? FLAG_MEM64 : 0);
    }

    translate(memory: Uint8Array, address: number, known: number[], guestLimit: number, guestMmio = false, optLevel = 1, codeWrites: CodeWrites = "ignore", guest?: Uint8Array): Uint8Array<ArrayBuffer> {
        const flags = this.flags(guestLimit, guestMmio, codeWrites) | this.recording | (this.target === "fast" ? FLAG_SOURCE_RANGES : 0);
        return this.translateRegion(memory, address, known, optLevel, flags, address, guest, guestLimit);
    }

    /** `entry` is where the first function begins, when that is not the first byte. */
    translateX64(memory: Uint8Array, address: bigint, memory64: boolean, entry = address): Uint8Array<ArrayBuffer> {
        if (address < 0n || address + BigInt(memory.length) > (memory64 ? 1n << 64n : 1n << 32n)) {
            throw new RangeError("x64 region exceeds its address space");
        }
        return this.translateRegion(memory, address, [], 1, this.x64Flags(memory64), entry);
    }

    private translateRegion(memory: Uint8Array, address: number | bigint, known: number[], optLevel: number, flags: number,
        entry = address, guest?: Uint8Array, guestLimit?: number): Uint8Array<ArrayBuffer> {
        const ex = this.wasm;
        // Wasm exposes wasm32 pointers as signed JS i32 values.
        const code = ex.wwt_alloc(memory.length) >>> 0;
        const count = known.length + 1;
        const entries = ex.wwt_alloc(count * 8) >>> 0;
        let data = 0, length = 0;
        try {
            const copy = new Uint8Array(ex.memory.buffer, code, memory.length);
            copy.set(memory);
            if (ex.wwt_translate_with_data && guest && this.target === "fast" && optLevel > 0 &&
                memory.length <= 4096 && typeof address === "number") {
                const hints = jumpTableWindows(copy, address, guest, guestLimit);
                if (hints) {
                    data = ex.wwt_alloc(hints.length) >>> 0;
                    length = hints.length;
                    new Uint8Array(ex.memory.buffer, data, length).set(hints);
                }
            }
            const args = new DataView(ex.memory.buffer, entries, count * 8);
            args.setBigUint64(0, BigInt(entry), true);
            known.forEach((value, index) => args.setBigUint64((index + 1) * 8, BigInt(value), true));
            const output = this.invokeTranslation(() => length
                ? ex.wwt_translate_with_data!(code, memory.length, BigInt(address), entries, 1,
                    entries + 8, known.length, optLevel, flags, data, length)
                : ex.wwt_translate(code, memory.length, BigInt(address), entries, 1,
                    entries + 8, known.length, optLevel, flags));
            if (output.length === 0) throw new Error(`WWT translation failed at 0x${address.toString(16)}`);
            return output;
        } finally {
            if (ex === this.wasm) {
                if (length) ex.wwt_free(data, length);
                ex.wwt_free(entries, count * 8);
                ex.wwt_free(code, memory.length);
            }
        }
    }

    get supportsInlineProfile(): boolean {
        return this.target === "fast" && typeof this.wasm.wwt_translate_pe_with_inline_profile === "function";
    }

    get supportsUsualTargets(): boolean {
        return this.target === "fast" && typeof this.wasm.wwt_translate_pe_with_call_profile === "function";
    }

    translatePe(file: Uint8Array, profile: number[], guestLimit: number, guestMmio: boolean, pageLocal = true,
        codeWrites: CodeWrites = "ignore", inlineProfile?: Uint8Array<ArrayBuffer>, usualTargets?: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
        const flags = this.flags(guestLimit, guestMmio, codeWrites) | this.recording |
            (this.target !== "fast" && pageLocal ? FLAG_PAGE_LOCAL_PE : 0);
        return this.translateImage(file, profile, flags, inlineProfile, usualTargets);
    }

    translatePe64(file: Uint8Array, memory64: boolean): Uint8Array<ArrayBuffer> {
        return this.translateImage(file, [], this.x64Flags(memory64));
    }

    private translateImage(file: Uint8Array, profile: number[], flags: number,
        inlineProfile?: Uint8Array<ArrayBuffer>, usualTargets?: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
        const ex = this.wasm;
        const input = ex.wwt_alloc(file.length) >>> 0;
        const withEdges = this.supportsInlineProfile && inlineProfile?.length && inlineProfile.length % 8 === 0 &&
            inlineProfile.length <= MAX_INLINE_EDGES * 8 ? ex.wwt_translate_pe_with_inline_profile : undefined;
        const seedBytes = Math.max(profile.length, 1) * 8;
        const edgeBytes = withEdges ? inlineProfile!.length : 0;
        const withTargets = this.supportsUsualTargets && usualTargets?.length ? ex.wwt_translate_pe_with_call_profile : undefined;
        const targetBytes = withTargets ? usualTargets!.length : 0;
        const profileBytes = seedBytes + edgeBytes + targetBytes;
        const seeds = ex.wwt_alloc(profileBytes) >>> 0;
        try {
            new Uint8Array(ex.memory.buffer, input, file.length).set(file);
            const view = new DataView(ex.memory.buffer, seeds, seedBytes);
            if (withEdges) new Uint8Array(ex.memory.buffer, seeds + seedBytes, edgeBytes).set(inlineProfile!);
            if (withTargets) new Uint8Array(ex.memory.buffer, seeds + seedBytes + edgeBytes, targetBytes).set(usualTargets!);
            profile.forEach((value, index) => view.setBigUint64(index * 8, BigInt(value), true));
            const translate = (this.peProgress && ex.wwt_translate_pe_with_progress) || ex.wwt_translate_pe;
            const wasm = this.invokeTranslation(() => withTargets
                ? withTargets(input, file.length, seeds, profile.length, 1, flags, seeds + seedBytes, edgeBytes / 8,
                    seeds + seedBytes + edgeBytes, targetBytes / 8, Number(!!this.peProgress))
                : withEdges
                ? withEdges(input, file.length, seeds, profile.length, 1, flags, seeds + seedBytes, edgeBytes / 8, Number(!!this.peProgress))
                : translate(input, file.length, seeds, profile.length, 1, flags), Boolean(this.peProgress));
            if (wasm.length === 0) throw new WwtPeRefused("WWT could not translate the linked PE");
            return wasm;
        } finally {
            if (ex === this.wasm) {
                ex.wwt_free(seeds, profileBytes);
                ex.wwt_free(input, file.length);
            }
        }
    }

    get supportsHotCode(): boolean {
        return this.target === "fast" && typeof this.wasm.wwt_translate_hot === "function";
    }

    /** One module of the hot functions of images whose code ignores code writes. */
    translateHot({ images, places, targets, mostInstructions }: HotCodeInput, guestLimit: number): Uint8Array<ArrayBuffer> {
        const ex = this.wasm, held: Array<[address: number, length: number]> = [];
        const lend = (data: Uint8Array | Uint32Array) => {
            const address = ex.wwt_alloc(data.byteLength) >>> 0;
            held.push([address, data.byteLength]);
            new Uint8Array(ex.memory.buffer, address, data.byteLength).set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
            return address;
        };
        const release = () => {
            for (const [address, length] of held.splice(0)) if (ex === this.wasm) ex.wwt_free(address, length);
        };
        try {
            for (const { file, functions, facts } of images) {
                ex.wwt_hot_image!(lend(file), file.length, lend(functions), lend(facts), functions.length);
                release();
            }
            const wasm = this.invokeTranslation(() => ex.wwt_translate_hot!(lend(places), places.length, lend(targets), targets.length / 2,
                mostInstructions, 1, this.flags(guestLimit), Number(!!this.peProgress)), true);
            if (wasm.length === 0) throw new WwtPeRefused("WWT could not translate the hot functions");
            return wasm;
        } finally { release(); }
    }

    private checkHeapLimit(): void {
        if (this.wasm.memory.buffer.byteLength > this.heapLimit) {
            throw new Error(`PE translation exceeded ${this.heapLimit / 2 ** 20} MiB`);
        }
    }

    private instantiate(): TranslatorExports {
        const progress = this.peProgress;
        const imports = { bottleship: { pe_progress: progress
            ? (phase: number, completed: number, total: number) => { this.checkHeapLimit(); progress(phase, completed, total); }
            : () => {},
            // Only helping threads ask, and theirs is in pe-aot-thread.worker.ts.
            pe_thread_limit: () => 0 } };
        if (!this.threaded) return new WebAssembly.Instance(this.module, imports).exports as unknown as TranslatorExports;
        const memory = new WebAssembly.Memory({ initial: SHARED_HEAP_INITIAL / WASM_PAGE,
            maximum: Math.floor(this.heapLimit / WASM_PAGE), shared: true });
        const { exports } = new WebAssembly.Instance(this.module, { ...imports, env: { memory } });
        return { ...exports, memory } as unknown as TranslatorExports;
    }

    private invokeTranslation(translate: () => number, checkHeapLimit = false): Uint8Array<ArrayBuffer> {
        let result: number;
        try {
            result = translate();
        } catch (error) {
            if (!(error instanceof Error) || !/^(Maximum call stack size exceeded\.?|too much recursion)$/i.test(error.message)) {
                // Other threads may hold a lock of this heap for good.
                if (this.threaded) this.wasm = this.instantiate();
                throw error;
            }
            // A Wasm stack overflow can leave the Rust stack pointer and heap
            // in use by abandoned frames. Discard that instance before retrying.
            this.wasm = this.instantiate();
            throw new WwtTranslationStackOverflow(error.message, { cause: error });
        }
        if (checkHeapLimit) this.checkHeapLimit();
        return this.take(result);
    }

    private take(pointer: number): Uint8Array<ArrayBuffer> {
        const address = pointer >>> 0;
        const length = new DataView(this.wasm.memory.buffer).getUint32(address, true);
        try {
            return new Uint8Array(this.wasm.memory.buffer, address + 4, length).slice();
        } finally {
            this.wasm.wwt_free(address, length + 4);
        }
    }
}
