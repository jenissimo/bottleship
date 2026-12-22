import type { WwtAbi } from "./cpu-provider";
import type { PeAotThreadStart } from "./pe-aot-thread.worker";
import { MAX_INLINE_EDGES } from "./pe-profile";
// wwt_translate C ABI flags (crates/wwt-wasm/src/lib.rs).
const FLAG_GUEST_MMIO = 1 << 5;
const ABI11_FLAG_NO_SMC_CHECKS = 1 << 1;
const ABI11_FLAG_SMC_DEOPT = 1 << 5;
const ABI11_FLAG_SOURCE_RANGES = 1 << 6;
const ABI11_FLAG_SMC_RECORD = 1 << 7;
const FLAG_FLAT_RAM = 1 << 6;
const FLAG_PAGE_LOCAL_PE = 1 << 7;
const FLAG_INLINE_PAGE_WALK = 1 << 8;
const FLAG_LINKED_PE = 1 << 9;
const FLAG_SMC_DEOPT = 1 << 10;
const FLAG_MEM_TRAPS = 1 << 4;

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
const HEAP_STEP = 64 << 20;
const HEAP_MIN_STEP = 16 << 20;
const HEAP_RESERVE_HEADROOM = 16 << 20;
// At least the threaded compiler's own data and first stack.
const SHARED_HEAP_INITIAL = 8 << 20;
const WASM_PAGE = 1 << 16;

type TranslatePe = (file: number, length: number, profile: number, profileCount: number,
    optLevel: number, flags: number) => number;
type PeProgressSink = (phase: number, completed: number, total: number) => void;

interface TranslatorExports {
    memory: WebAssembly.Memory;
    wwt_alloc(length: number): number;
    wwt_free(address: number, length: number): void;
    wwt_kernel(): number;
    wwt_abi(): number;
    wwt_pe_aot_policy_version?(): number;
    wwt_translate_pe: TranslatePe;
    wwt_translate_pe_with_progress?: TranslatePe;
    wwt_translate_pe_with_inline_profile?(file: number, length: number, profile: number, profileCount: number,
        optLevel: number, flags: number, edges: number, edgeCount: number, progress: number): number;
    wwt_translate(code: number, length: number, base: bigint, entries: number, entryCount: number,
        known: number, knownCount: number, optLevel: number, flags: number): number;
    // Only the threaded compiler has these.
    __tls_size?: WebAssembly.Global;
    __tls_align?: WebAssembly.Global;
    wwt_thread_new?(tlsSize: number, tlsAlign: number): number;
    wwt_thread_limit?(): number;
}

export class WwtTranslationStackOverflow extends Error {}

/**
 * What ABI 11 code does when it stores to a page that holds translated code: nothing, mark the
 * page for the host, or leave the translation at once. Code the guest can write has to leave,
 * because the store may have changed the next instruction. Any other code only has to mark the
 * page, because writable code has the host look at the marked pages before it runs.
 */
export type CodeWrites = "ignore" | "record" | "leave";

/** Owns the allocations returned by the CPU compiler's C API. Its heap is separate from guest RAM. */
export class WwtCompiler {
    readonly abi: WwtAbi;
    readonly memTraps: boolean;
    /** Built with threads: its heap is a shared memory, which other workers' instances can use too. */
    readonly threaded: boolean;
    private wasm: TranslatorExports;
    private heapMark = Infinity;

    private constructor(readonly module: WebAssembly.Module, readonly flatRam: boolean,
        private readonly inlinePageWalk: boolean, readonly cacheId: string,
        private readonly peProgress?: PeProgressSink, private readonly heapLimit = HEAP_LIMIT) {
        this.threaded = WebAssembly.Module.imports(module).some(({ kind }) => kind === "memory");
        this.wasm = this.instantiate();
        this.abi = JSON.parse(new TextDecoder().decode(this.take(this.wasm.wwt_abi())));
        this.memTraps = this.abi.version === 11 && canMapWasmTrap();
    }

    static fromAbi11Module(module: WebAssembly.Module, cacheId: string, peProgress?: PeProgressSink,
        heapLimit = HEAP_LIMIT): WwtCompiler {
        const compiler = new WwtCompiler(module, false, false, cacheId, peProgress, heapLimit);
        if (compiler.abi.version !== 11) throw new Error("Expected WWT ABI 11 compiler");
        return compiler;
    }

    static async load(url: string, flatRam = false, inlinePageWalk = false): Promise<WwtCompiler> {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`WWT CPU compiler: HTTP ${response.status} at ${url}`);
        return WwtCompiler.fromBytes(await response.arrayBuffer(), flatRam, inlinePageWalk);
    }

    static async fromBytes(bytes: BufferSource, flatRam = false, inlinePageWalk = false): Promise<WwtCompiler> {
        const [module, digest] = await Promise.all([
            WebAssembly.compile(bytes), crypto.subtle.digest("SHA-256", bytes),
        ]);
        const cacheId = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2,"0")).join("");
        return new WwtCompiler(module, flatRam, inlinePageWalk, cacheId);
    }

    /** What another worker needs to help with this compiler's translations. */
    newThread(): PeAotThreadStart {
        const { memory, wwt_thread_new, __tls_size, __tls_align } = this.wasm;
        const at = wwt_thread_new!(__tls_size!.value, __tls_align!.value) >>> 0;
        const [stackTop, tls] = new Uint32Array(memory.buffer, at, 2);
        return { module: this.module, memory, stackTop: stackTop!, tls: tls! };
    }

    /** The cell that says how many threads may help. Any worker can change it during a translation. */
    get threadLimit(): Int32Array {
        return new Int32Array(this.wasm.memory.buffer, this.wasm.wwt_thread_limit!() >>> 0, 1);
    }

    flags(guestLimit: number, guestMmio = false, codeWrites: CodeWrites = "ignore"): number {
        const fixedLimit = guestLimit % (1 << 20) === 0 ? (guestLimit / (1 << 20)) << 16 : 0;
        if (this.abi.version === 11) {
            if (guestMmio) throw new Error("WWT ABI11 has no MMIO lowering. Use protected WWT.");
            // Until the machine turns precise tracking on, no page holding a translation is
            // writable (turning it on drops every translation and unwinds first), so
            // cpu.CODE_WRITABLE stays 0 and a code-write check could never take its branch.
            const precise = this.abi.fault.SMC_RESUME !== undefined;
            return fixedLimit | (this.memTraps ? FLAG_MEM_TRAPS : 0)
                | (!precise ? 0 : codeWrites === "ignore" ? ABI11_FLAG_NO_SMC_CHECKS
                    : codeWrites === "record" ? ABI11_FLAG_SMC_RECORD : ABI11_FLAG_SMC_DEOPT);
        }
        return fixedLimit | (guestMmio ? FLAG_GUEST_MMIO : this.flatRam ? FLAG_FLAT_RAM : 0)
            | (this.inlinePageWalk ? FLAG_INLINE_PAGE_WALK : 0)
            | (this.abi.fault.SMC_RESUME !== undefined ? FLAG_SMC_DEOPT : 0);
    }

    kernel(): Uint8Array<ArrayBuffer> {
        return this.take(this.wasm.wwt_kernel());
    }

    translate(memory: Uint8Array, address: number, known: number[], guestLimit: number, guestMmio = false, optLevel = 1, codeWrites: CodeWrites = "ignore"): Uint8Array<ArrayBuffer> {
        const ex = this.wasm;
        // Wasm exposes wasm32 pointers as signed JS i32 values.
        const code = ex.wwt_alloc(memory.length) >>> 0;
        const count = known.length + 1;
        const entries = ex.wwt_alloc(count * 8) >>> 0;
        try {
            new Uint8Array(ex.memory.buffer, code, memory.length).set(memory);
            const args = new DataView(ex.memory.buffer, entries, count * 8);
            args.setBigUint64(0, BigInt(address), true);
            known.forEach((value, index) => args.setBigUint64((index + 1) * 8, BigInt(value), true));
            const reportsRanges = this.abi.version === 11 && this.abi.fault.SMC_RESUME !== undefined;
            const flags = this.flags(guestLimit, guestMmio, codeWrites) | (reportsRanges ? ABI11_FLAG_SOURCE_RANGES : 0);
            const output = this.invokeTranslation(() => ex.wwt_translate(code, memory.length, BigInt(address), entries, 1,
                entries + 8, known.length, optLevel, flags));
            if (output.length === 0) throw new Error(`WWT translation failed at 0x${address.toString(16)}`);
            return output;
        } finally {
            if (ex === this.wasm) {
                ex.wwt_free(entries, count * 8);
                ex.wwt_free(code, memory.length);
            }
        }
    }

    get supportsInlineProfile(): boolean {
        return this.abi.version === 11 && typeof this.wasm.wwt_translate_pe_with_inline_profile === "function";
    }

    translatePe(file: Uint8Array, profile: number[], guestLimit: number, guestMmio: boolean, pageLocal = true,
        codeWrites: CodeWrites = "ignore", inlineProfile?: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
        const ex = this.wasm;
        const policy = ex.wwt_pe_aot_policy_version?.() ?? 0;
        if (this.abi.version !== 11 && (policy < (pageLocal ? 1 : 2) || !pageLocal && this.abi.fault.SMC_RESUME === undefined)) {
            throw new Error("WWT compiler lacks the requested PE AOT policy");
        }
        if (this.peProgress) this.reserveHeap(Math.max(HEAP_STEP, file.length * 4));
        const input = ex.wwt_alloc(file.length) >>> 0;
        const withEdges = this.supportsInlineProfile && inlineProfile?.length && inlineProfile.length % 8 === 0 &&
            inlineProfile.length <= MAX_INLINE_EDGES * 8 ? ex.wwt_translate_pe_with_inline_profile : undefined;
        const seedBytes = Math.max(profile.length, 1) * 8;
        const edgeBytes = withEdges ? inlineProfile!.length : 0;
        const profileBytes = seedBytes + edgeBytes;
        const seeds = ex.wwt_alloc(profileBytes) >>> 0;
        try {
            new Uint8Array(ex.memory.buffer, input, file.length).set(file);
            const view = new DataView(ex.memory.buffer, seeds, seedBytes);
            if (withEdges) new Uint8Array(ex.memory.buffer, seeds + seedBytes, edgeBytes).set(inlineProfile!);
            profile.forEach((value, index) => view.setBigUint64(index * 8, BigInt(value), true));
            const flags = this.flags(guestLimit, guestMmio, codeWrites) |
                (this.abi.version === 11 ? 0 : pageLocal ? FLAG_PAGE_LOCAL_PE : FLAG_LINKED_PE);
            const translate = (this.peProgress && ex.wwt_translate_pe_with_progress) || ex.wwt_translate_pe;
            const wasm = this.invokeTranslation(() => withEdges
                ? withEdges(input, file.length, seeds, profile.length, 1, flags, seeds + seedBytes, edgeBytes / 8, Number(!!this.peProgress))
                : translate(input, file.length, seeds, profile.length, 1, flags), Boolean(this.peProgress));
            if (wasm.length === 0) throw new Error("WWT could not translate the linked PE");
            return wasm;
        } finally {
            if (ex === this.wasm) {
                ex.wwt_free(seeds, profileBytes);
                ex.wwt_free(input, file.length);
            }
        }
    }

    // Rust's allocator grows linear memory by the bytes it needs right now. A whole-PE
    // translation then calls memory.grow thousands of times, which in Chrome costs
    // milliseconds each and stalls Wasm compilation in other workers. Keep a
    // geometric reserve instead, taken as one allocation and released to the allocator.
    private reserveHeap(bytes: number): void {
        const ex = this.wasm;
        const size = ex.memory.buffer.byteLength;
        const length = Math.min(bytes, this.heapLimit - size - HEAP_RESERVE_HEADROOM);
        if (length >= HEAP_MIN_STEP) {
            try {
                const at = ex.wwt_alloc(length) >>> 0;
                if (at) ex.wwt_free(at, length);
            } catch {
                this.heapMark = this.heapLimit;
                return;
            }
        }
        this.checkHeapLimit();
        this.heapMark = Math.min(ex.memory.buffer.byteLength, this.heapLimit);
    }

    private checkHeapLimit(): void {
        if (this.wasm.memory.buffer.byteLength > this.heapLimit) {
            throw new Error(`PE translation exceeded ${this.heapLimit / 2 ** 20} MiB`);
        }
    }

    private growHeap(): void {
        const size = this.wasm.memory.buffer.byteLength;
        if (size <= this.heapMark) return;
        this.checkHeapLimit();
        this.reserveHeap(Math.max(HEAP_STEP, size >>> 1));
    }

    private instantiate(): TranslatorExports {
        const progress = this.peProgress;
        const imports = { bottleship: { pe_progress: progress
            ? (phase: number, completed: number, total: number) => { this.growHeap(); progress(phase, completed, total); }
            : () => {} } };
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
