import type { WwtCompiler } from "../translator";
import { WwtWallClock, WWT_SLICE_MS } from "../wall-clock";
import { x87Math } from "../x87-math";
import { Win64Call, Win64Imports } from "./abi";
import { EXECUTE, PAGE, Win64AccessViolation, Win64Memory, WRITE } from "./memory";
import { mapPe64, packMappedPe64, parsePe64, type MappedPe64 } from "./pe64";
import { walkWin64Stack } from "./unwind";
import { decodeSse3, type Sse3Instruction } from "./sse3";

const MIB = 1024 * 1024;
const L2_BYTES = PAGE * 4;
const WASM_PAGE = 65536;
/** No instruction is longer. */
const INSTRUCTION = 15;
const INT3 = 0xcc;
type Word = number | bigint;
const unsigned = (v: Word) => typeof v === "bigint" ? BigInt.asUintN(64, v) : BigInt(v >>> 0);

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((byte, i) => byte === b[i]);

/** Code that was translated, as it was then. */
interface Translated {
    readonly bytes: Uint8Array;
    /** Table slots by the address of the function. */
    readonly slots: Map<number, number>;
}

export function hasMemory64(): boolean {
    return WebAssembly.validate(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 5, 4, 1, 7, 1, 1));
}

function sharedMemory(pages: number, memory64: boolean): WebAssembly.Memory {
    if (!memory64) return new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
    if (!hasMemory64()) throw new Error("This WebAssembly engine does not support shared Memory64");
    try {
        const size = BigInt(pages);
        const options = { address: "i64", initial: size, maximum: size, shared: true };
        return new WebAssembly.Memory(options as unknown as WebAssembly.MemoryDescriptor);
    } catch {
        // Older V8 versions use the proposal's original descriptor.
        const options = { index: "i64", initial: pages, maximum: pages, shared: true };
        return new WebAssembly.Memory(options);
    }
}

export interface Win64Options {
    memory64?: boolean;
    guestMiB?: number;
    nativeMiB?: number;
}

export type Win64Boundary =
    | { kind: "sleep"; milliseconds: number }
    | { kind: "async"; work: Promise<number | bigint | void> }
    | { kind: "thread-exit"; exitCode: number }
    | { kind: "preempt" }
    | { kind: "exit"; exitCode: number };

export interface Win64Context {
    readonly call: Win64Call;
    readonly tid: number;
    readonly stack: bigint;
    readonly tlsBlock: bigint;
    expected: bigint;
    pc: bigint;
}

/** One PE process on the ABI 11 fast kernel. The native tables never overlap its VA range. */
export class Win64Machine {
    readonly memory: Win64Memory;
    readonly memory64: boolean;
    readonly imports: Win64Imports;
    call: Win64Call;
    private context?: Win64Context;
    private readonly spareCpus: number[] = [];
    private readonly initialState: Uint8Array;
    private threadStart = 0n;
    private readonly starters = new WeakMap<Win64Call, { start: bigint; param: bigint; callbacks: bigint[] }>();
    readonly stop: bigint;
    private readonly yieldPc: bigint;
    readonly stats = { entries: 0, misses: 0, hostCalls: 0, polls: 0, sse3: 0 };
    private readonly sse3 = new Map<bigint, Sse3Instruction>();
    private readonly unsupported = Symbol("WWT unsupported instruction");
    private readonly table = new WebAssembly.Table({ element: "anyfunc", initial: 2 });
    private readonly l1: Uint32Array | BigUint64Array;
    private readonly zeroL2: number;
    private readonly stores: Uint8Array;
    private readonly pages = new Map<number, number>();
    private readonly tick: number;
    private readonly run: (cpu: Word, entry: Word) => Word;
    wallClock?: WwtWallClock;
    private deadline = 0;
    private nativeNext: number;
    private watchdog = 0;
    private stackBottom = 0n;
    private stackTop = 0n;
    private entry = 0n;
    private running = false;
    private started = false;
    private nextPc = 0n;
    private faultPc?: bigint;
    private inHostCall = false;
    private image?: Pick<MappedPe64, "headers" | "baseAddress">;
    /** The pages of the image as long as nobody can have changed its code. Then all of it is translated ahead. */
    private fixed?: { readonly first: number; readonly end: number };
    /** Other code is translated page by page, when it runs. It can change at any time. */
    private readonly translated = new Map<number, Translated>();
    /** Instructions that end in the next page. */
    private readonly crossing = new Map<number, Translated>();
    /** Wasm frames can be of functions that were translated from other code than there is now. */
    private stale = false;
    private expectedReturn = 0n;
    private boundary: Win64Boundary | undefined;
    private terminated = false;

    constructor(private readonly compiler: WwtCompiler, options: Win64Options = {}) {
        const abi = compiler.abi;
        this.memory64 = options.memory64 ?? hasMemory64();
        const kernel = new WebAssembly.Module(compiler.kernelX64(this.memory64));
        const limit = (options.guestMiB ?? 64) * MIB;
        const size = limit + (options.nativeMiB ?? 32) * MIB;
        if (!Number.isSafeInteger(size) || size % WASM_PAGE || size <= limit ||
            size > (this.memory64 ? 16384 : 4096) * MIB) throw new RangeError("Invalid WWT memory size");
        const memory = sharedMemory(size / WASM_PAGE, this.memory64);
        this.memory = new Win64Memory(memory, limit);
        this.memory.codeChanged = page => this.forget(page);
        this.imports = new Win64Imports(this.memory);
        this.stop = BigInt(this.memory64 ? abi.stop_address64! : abi.stop_address >>> 0);
        this.yieldPc = BigInt(this.memory64 ? abi.yield_address64! : abi.yield_address >>> 0);
        this.nativeNext = limit + abi.native_layout.LOOKUP_L1;
        const count = this.memory64 ? limit / PAGE + 1 : 1 << 20;
        const l1 = this.take(count * (this.memory64 ? 8 : 4));
        this.zeroL2 = this.take(L2_BYTES);
        this.l1 = this.memory64
            ? new BigUint64Array(memory.buffer, l1, count).fill(BigInt(this.zeroL2))
            : new Uint32Array(memory.buffer, l1, count).fill(this.zeroL2);
        const storeSize = Math.max(1 << 20, limit / PAGE);
        this.stores = new Uint8Array(memory.buffer, this.take(storeSize), storeSize);
        this.stores.fill(2, 0, abi.null_limit / PAGE);
        this.stores.fill(2, limit / PAGE - 1);
        const cpu = this.take(abi.cpu64!.SIZE);
        this.call = new Win64Call(this.memory, cpu, abi);
        const state = new DataView(memory.buffer, cpu, abi.cpu64!.SIZE);
        state.setUint16(abi.cpu.FPU_CW, 0x37f, true);
        state.setUint32(abi.cpu.MXCSR, 0x1f80, true);
        state.setUint32(abi.cpu.EFLAGS_SYS, 0x200, true);
        state.setUint32(abi.cpu.CODE_WRITABLE, 1, true);
        if (abi.cpu.TSC_LAST) state.setBigUint64(abi.cpu.TSC_LAST, BigInt(this.take(8)), true);
        [0x2b, 0x33, 0x2b, 0x2b, 0x53, 0x2b].forEach((selector, i) =>
            state.setUint16(abi.cpu.SEG_SEL + 2 * i, selector, true));
        this.initialState = new Uint8Array(memory.buffer, cpu, abi.cpu64!.SIZE).slice();
        this.tick = this.take(16);
        const { exports } = new WebAssembly.Instance(kernel, { env: {
            memory, table: this.table, lookup_l1: this.constant(l1),
            code_pages: this.constant(limit / PAGE),
            thunk_base: this.constant(this.memory.thunkBase), thunk_size: this.constant(WASM_PAGE),
            host_call: (_cpu: Word, at: Word) => {
                this.stats.hostCalls++;
                this.faultPc = unsigned(at);
                this.inHostCall = true;
                const pc = this.imports.dispatch(this.call, this.faultPc);
                this.inHostCall = false;
                this.faultPc = undefined;
                if (this.stale) {
                    this.stale = false;
                    if (this.started) this.boundary ??= { kind: "preempt" };
                }
                // Win64Call has already popped the return PC. Save that exact PC across a parked import.
                if (this.boundary || this.deadlineReached()) {
                    this.nextPc = pc;
                    return this.word(this.yieldPc);
                }
                return this.word(pc);
            },
            miss: (_cpu: Word, at: Word) => this.miss(unsigned(at)),
        } });
        this.table.set(0, exports.miss_entry);
        this.table.set(1, exports.resume);
        this.run = exports.run as typeof this.run;
    }

    async initClock(): Promise<void> {
        if (this.wallClock) throw new Error("WWT clock already initialized");
        const clock = new WwtWallClock(this.memory.wasm, this.tick);
        await clock.init();
        this.wallClock = clock;
    }

    // An import or emulated instruction may complete after the deadline without
    // passing a translated back edge. Its side effects and return PC are final.
    private deadlineReached(): boolean {
        if (!this.started || !this.wallClock || this.wallClock.now() < this.deadline) return false;
        this.boundary = { kind: "preempt" };
        return true;
    }

    private constant(value: number): WebAssembly.Global | number {
        return this.memory64 ? new WebAssembly.Global({ value: "i64" }, BigInt(value)) : value;
    }

    private word(address: Word): Word {
        if (this.memory64) return BigInt(address);
        if (address < 0 || address > 0xffff_ffff) throw new RangeError("Guest PC exceeds WWT memory32");
        return Number(address);
    }

    private take(bytes: number): number {
        const start = Math.ceil(this.nativeNext / PAGE) * PAGE;
        if (start + bytes > this.memory.wasm.buffer.byteLength) throw new RangeError("WWT native area exhausted");
        this.nativeNext = start + bytes;
        return start;
    }

    private register(pc: number, slot: number): void {
        if (!this.memory.valid(pc, 1, EXECUTE)) throw new Error(`Non-executable WWT entry 0x${pc.toString(16)}`);
        const page = Math.floor(pc / PAGE);
        let l2 = Number(this.l1[page]);
        if (l2 === this.zeroL2) {
            l2 = this.pages.get(page) ?? this.take(L2_BYTES);
            this.pages.set(page, l2);
            new Uint32Array(this.memory.wasm.buffer, l2, PAGE).fill(0);
            this.l1[page] = this.word(l2);
            this.stores[page] |= 1;
        }
        new DataView(this.memory.wasm.buffer, l2, L2_BYTES).setUint32(pc % PAGE * 4, slot, true);
        this.stats.entries++;
    }

    /** Lookups find no code in the page any more. A store of translated code does the same. */
    private unregister(page: number): void {
        if (!(this.stores[page]! & 1)) return;
        this.l1[page] = this.word(this.zeroL2);
        this.stores[page]! &= ~1;
    }

    /** The code in the page changes. */
    private forget(page: number): void {
        const { fixed } = this;
        if (fixed && page >= fixed.first && page < fixed.end) {
            // Its functions call each other without a lookup.
            this.fixed = undefined;
            this.sse3.clear();
            for (let i = fixed.first; i < fixed.end; ++i) this.unregister(i);
        } else if (this.translated.has(page)) this.unregister(page);
        else return;
        this.stale = true;
    }

    /** The program says that it has written code, anywhere when `size` is 0. */
    codeWritten(address: number, size: number): void {
        if (!size) {
            for (const page of this.translated.keys()) this.forget(page);
            return;
        }
        const end = Math.min(address + size, this.memory.limit);
        for (let page = Math.floor(address / PAGE); page * PAGE < end; ++page) {
            if (this.translated.has(page)) this.forget(page);
        }
    }

    /** Returns the table slot of each function in the module. */
    private install(bytes: Uint8Array<ArrayBuffer>): Map<number, number> {
        const module = new WebAssembly.Module(bytes);
        const abi = this.compiler.abi;
        const name = this.memory64 ? abi.funcs64_section! : abi.funcs_section;
        const [entries] = WebAssembly.Module.customSections(module, name);
        if (!entries || entries.byteLength < 4) throw new Error(`Missing WWT section ${name}`);
        const list = new DataView(entries);
        const count = list.getUint32(0, true);
        if (entries.byteLength !== 4 + count * (this.memory64 ? 8 : 4)) throw new Error("Invalid WWT function table");
        const base = this.table.grow(count);
        new WebAssembly.Instance(module, { env: {
            memory: this.memory.wasm, table: this.table, table_base: base,
            lookup_l1: this.constant(this.l1.byteOffset), zero_l2: this.constant(this.zeroL2),
            store_map: this.constant(this.stores.byteOffset), tick: this.constant(this.tick),
            guest_limit: this.constant(this.memory.limit - abi.null_limit - 16),
            code_pages: this.constant(this.memory.limit / PAGE),
            math: x87Math, sin: Math.sin, cos: Math.cos,
            preempt: (_cpu: Word, pc: Word) => {
                this.stats.polls++;
                // Synchronous fixture invocations have no worker to advance the clock.
                if (!this.wallClock || !this.started) {
                    if (--this.watchdog < 0) throw new Error(`WWT runaway call at 0x${unsigned(pc).toString(16)}`);
                    return 0;
                }
                this.nextPc = unsigned(pc);
                this.boundary = { kind: "preempt" };
                return 1;
            },
            fault: (_cpu: Word, code: number, pc: Word, info: Word) => {
                this.faultPc = unsigned(pc);
                if ((code >>> 0) === (abi.fault.UNSUPPORTED >>> 0)) throw this.unsupported;
                throw new Error(`WWT fault ${code} at RIP 0x${unsigned(pc).toString(16)}, info 0x${unsigned(info).toString(16)}`);
            },
        } });
        const slots = new Map<number, number>();
        for (let i = 0; i < count; ++i) {
            slots.set(this.memory64 ? Number(list.getBigUint64(4 + 8 * i, true)) : list.getUint32(4 + 4 * i, true), base + i);
        }
        return slots;
    }

    private isFixed(pc: Word): boolean {
        const page = Math.floor(Number(pc) / PAGE);
        return !!this.fixed && page >= this.fixed.first && page < this.fixed.end;
    }

    private miss(pc: bigint): number {
        this.stats.misses++;
        this.faultPc = pc;
        const at = Number(pc);
        const slot = this.isFixed(pc) ? this.translateImage(at) : at % PAGE > PAGE - INSTRUCTION ? this.translateCrossing(at) : this.translatePage(at);
        if (!slot) throw new Error(`WWT did not compile RIP 0x${pc.toString(16)}`);
        this.faultPc = undefined;
        return slot;
    }

    /** Code of the image that nobody has seen when it was translated. */
    private translateImage(at: number): number | undefined {
        let size = PAGE - at % PAGE;
        // An instruction can cross the end of its first page.
        if (this.memory.valid(at + size, PAGE, EXECUTE)) size += PAGE;
        const slots = this.install(this.compiler.translateX64(this.memory.bytes(at, size, EXECUTE), BigInt(at), this.memory64));
        for (const [pc, slot] of slots) this.register(pc, slot);
        return slots.get(at);
    }

    /** One page, so that a change in it makes only its own functions useless. Calls to other pages look them up. */
    private translatePage(at: number): number | undefined {
        const page = Math.floor(at / PAGE), bytes = this.memory.bytes(page * PAGE, PAGE, EXECUTE);
        let known = this.translated.get(page);
        if (!known || !sameBytes(known.bytes, bytes)) this.translated.set(page, known = { bytes: bytes.slice(), slots: new Map() });
        let slot = known.slots.get(at);
        if (slot === undefined) {
            const code = this.compiler.translateX64(bytes, BigInt(page * PAGE), this.memory64, BigInt(at));
            for (const [pc, slot] of this.install(code)) {
                if (pc % PAGE > PAGE - INSTRUCTION) continue;
                known.slots.set(pc, slot);
                this.register(pc, slot);
            }
            slot = known.slots.get(at);
        } else this.register(at, slot);
        return slot;
    }

    /**
     * Code where an instruction may end in the next page. A lookup would miss a change there, so such code has
     * no entry and comes here every time.
     */
    private translateCrossing(at: number): number | undefined {
        const first = PAGE - at % PAGE, bytes = new Uint8Array(first + INSTRUCTION).fill(INT3);
        bytes.set(this.memory.bytes(at, first, EXECUTE));
        if (this.memory.valid(at + first, INSTRUCTION, EXECUTE)) bytes.set(this.memory.bytes(at + first, INSTRUCTION, EXECUTE), first);
        let known = this.crossing.get(at);
        if (!known || !sameBytes(known.bytes, bytes)) {
            this.crossing.set(at, known = { bytes, slots: this.install(this.compiler.translateX64(bytes, BigInt(at), this.memory64)) });
        }
        return known.slots.get(at);
    }

    load(file: Uint8Array, base?: bigint, startup: "invoke" | "scheduled" = "invoke"): bigint {
        if (this.entry) throw new Error("Win64 process already loaded");
        const h = parsePe64(file);
        if (!h.entryPointRva) throw new Error("Win64 executable has no entry point");
        if (base !== undefined && !this.memory.canMap(base, h.sizeOfImage)) throw new RangeError("Unavailable Win64 image base");
        const fits = this.memory.canMap(h.preferredBase, h.sizeOfImage);
        const image = mapPe64(file, {
            resolveImport: this.imports.resolve,
            maxImageBytes: Math.min(this.memory.limit, 256 * MIB),
            baseAddress: base ?? (fits ? h.preferredBase : this.memory.findSpace(h.sizeOfImage)),
        });
        if (!image.regions.some(r => r.execute && r.rva <= h.entryPointRva && h.entryPointRva < r.rva + r.size)) {
            throw new Error("Win64 entry point is not executable");
        }
        if (h.sizeOfStackReserve > BigInt(this.memory.limit) || h.sizeOfStackCommit > h.sizeOfStackReserve) {
            throw new RangeError("Invalid Win64 stack size");
        }
        // A program that can change its code usually does, for example because it is packed.
        const code = image.regions.some(r => r.write && r.execute) ? undefined : this.compiler.translatePe64(packMappedPe64(image), this.memory64);
        this.memory.writeGuestCode(image);
        this.image = { headers: image.headers, baseAddress: image.baseAddress };
        const size = Math.max(WASM_PAGE, Number(h.sizeOfStackReserve));
        const bottom = this.memory.allocate(size);
        this.stackBottom = bottom;
        this.stackTop = bottom + BigInt(size);
        // TEB.TlsSlots extends into the second page on Win64.
        const teb = this.memory.allocate(4 * PAGE);
        const peb = teb + 2n * BigInt(PAGE);
        const tls = peb + BigInt(PAGE);
        this.memory.set64(teb + 8n, this.stackTop);
        this.memory.set64(teb + 16n, bottom);
        this.memory.set64(teb + 0x30n, teb);
        this.memory.set64(teb + 0x40n, 0x10n);
        this.memory.set64(teb + 0x48n, 0x14n);
        this.memory.set64(teb + 0x58n, tls);
        this.memory.set64(teb + 0x60n, peb);
        this.memory.set64(peb + 0x10n, image.baseAddress);
        this.call.setGs(teb);
        this.call.setReg(4, this.stackTop);
        if (code) {
            for (const [pc, slot] of this.install(code)) this.register(pc, slot);
            this.fixed = { first: Number(image.baseAddress) / PAGE, end: Math.ceil((Number(image.baseAddress) + h.sizeOfImage) / PAGE) };
        }
        const { callbacks, block: tlsBlock } = this.setupTls(image, tls);
        this.entry = image.entryPoint;
        this.context = { call: this.call, tid: 0x14, stack: bottom, tlsBlock, pc: this.entry, expected: 0n };
        if (startup === "scheduled" && callbacks.length) {
            // TLS imports may park, just like a secondary thread's attach callbacks.
            let index = 0;
            const attach = (): import("./abi").Win64Result => index < callbacks.length
                ? { address: callbacks[index++], args: [image.baseAddress, 1n, 0n], complete: attach }
                : { address: this.entry, args: [], complete: result => result };
            this.context.pc = this.imports.thunk(attach, "process attach");
            return this.entry;
        }
        try {
            for (const callback of callbacks) this.invoke([image.baseAddress, 1n, 0n], callback);
        } catch (error) {
            this.entry = 0n;
            throw error;
        }
        return this.entry;
    }

    /** The static TLS slot is independent of TEB.TlsSlots. */
    private setupTls(image: Pick<MappedPe64, "headers" | "baseAddress">, tls: bigint) {
        const dir = image.headers.dataDirectories[9];
        if (!dir || (!dir.rva && !dir.size)) return { callbacks: [], block: 0n };
        const start = image.baseAddress, end = start + BigInt(image.headers.sizeOfImage);
        if (dir.size < 40 || !dir.rva || dir.rva + dir.size > image.headers.sizeOfImage) {
            throw new Error("Invalid Win64 TLS directory");
        }
        const d = this.memory.view(start + BigInt(dir.rva), 40);
        const from = d.getBigUint64(0, true), to = d.getBigUint64(8, true);
        const index = d.getBigUint64(16, true), list = d.getBigUint64(24, true);
        if (to < from || ((from || to) && (from < start || to > end)) || index < start || index + 4n > end) {
            throw new Error("Invalid Win64 TLS template");
        }
        const callbacks: bigint[] = [];
        if (list) {
            for (let p = list; ; p += 8n) {
                if (p < start || p + 8n > end) throw new Error("Unterminated Win64 TLS callback table");
                const callback = this.memory.u64(p);
                if (!callback) break;
                if (callback < start || callback >= end || !this.memory.valid(callback, 1, EXECUTE)) {
                    throw new Error("Invalid Win64 TLS callback");
                }
                callbacks.push(callback);
            }
        }
        const bytes = Number(to - from);
        const block = this.memory.allocate(Math.max(1, bytes + d.getUint32(32, true)));
        try {
            if (bytes) this.memory.bytes(block, bytes, WRITE).set(this.memory.bytes(from, bytes));
            this.memory.set64(tls, block);
            this.memory.set32(index, 0);
            return { callbacks, block };
        } catch (error) {
            this.memory.free(block);
            throw error;
        }
    }

    suspend(boundary: Win64Boundary): void {
        if (!this.started || !this.running || this.boundary) throw new Error("Cannot park this Win64 call");
        this.boundary = boundary;
    }

    suspendAsync(work: Promise<number | bigint | void>): void {
        this.suspend({ kind: "async", work });
    }

    get activeContext(): Win64Context {
        if (!this.context) throw new Error("No Win64 thread");
        return this.context;
    }

    createThread(tid: number, start: bigint, param: bigint, requested: number, reserve: boolean): Win64Context {
        const image = this.image!;
        const size = Math.ceil(Math.max(WASM_PAGE, requested,
            reserve && requested ? 0 : Number(image.headers.sizeOfStackReserve)) / WASM_PAGE) * WASM_PAGE;
        const memory = this.memory;
        const stack = memory.allocate(size);
        const top = stack + BigInt(size);
        let teb = 0n, tlsBlock = 0n, cpu: number | undefined;
        try {
            teb = memory.allocate(3 * PAGE);
            const tls = teb + 2n * BigInt(PAGE);
            memory.set64(teb + 8n, top);
            memory.set64(teb + 16n, stack);
            memory.set64(teb + 0x30n, teb);
            memory.set64(teb + 0x40n, 0x10n);
            memory.set64(teb + 0x48n, BigInt(tid));
            memory.set64(teb + 0x58n, tls);
            memory.set64(teb + 0x60n, memory.u64(this.call.teb + 0x60n));
            const { callbacks, block } = this.setupTls(image, tls);
            tlsBlock = block;
            cpu = this.spareCpus.pop() ?? this.take(this.initialState.length);
            new Uint8Array(memory.wasm.buffer, cpu, this.initialState.length).set(this.initialState);
            const call = new Win64Call(memory, cpu, this.compiler.abi);
            call.setGs(teb);
            if (!this.threadStart) this.threadStart = this.imports.thunk(c => {
                const boot = this.starters.get(c)!;
                this.starters.delete(c);
                let index = 0;
                const invoke = (reason: number, code: bigint): import("./abi").Win64Result => {
                    if (index < boot.callbacks.length) return {
                        address: boot.callbacks[index++], args: [image.baseAddress, BigInt(reason), 0n],
                        complete: () => invoke(reason, code),
                    };
                    if (reason === 3) return code;
                    index = 0;
                    return { address: boot.start, args: [boot.param], complete: value => invoke(3, value) };
                };
                return invoke(2, 0n);
            }, "thread entry");
            this.starters.set(call, { start, param, callbacks });
            call.enter(this.stop, top, []);
            return { call, tid, stack, tlsBlock, pc: this.threadStart, expected: call.rsp + 8n };
        } catch (error) {
            if (cpu !== undefined) this.spareCpus.push(cpu);
            if (tlsBlock) memory.free(tlsBlock);
            if (teb) memory.free(teb);
            memory.free(stack);
            throw error;
        }
    }

    releaseThread(thread: Win64Context): void {
        if (thread.tid === 0x14) return;
        // The guest can overwrite its TLS vector. Only release allocations owned by this context.
        if (thread.tlsBlock) this.memory.free(thread.tlsBlock);
        this.memory.free(thread.call.teb);
        this.memory.free(thread.stack);
        this.spareCpus.push(thread.call.cpu);
    }

    private selectThread(next: Win64Context): void {
        if (this.context === next) return;
        if (!this.started || !this.context) throw new Error("Win64 process has not started");
        this.context.pc = this.nextPc;
        this.context = next;
        this.call = next.call;
        this.nextPc = next.pc;
        this.expectedReturn = next.expected;
    }

    /** No extra call frame on resume. WWT unwinds its Wasm frames while the Windows stack remains live. */
    runSlice(thread?: Win64Context, durationMs = WWT_SLICE_MS): Win64Boundary {
        if (!this.entry || this.running || this.terminated) throw new Error("Win64 process is not ready");
        if (thread) this.selectThread(thread);
        if (!this.started) {
            this.call.enter(this.stop, this.stackTop, []);
            this.expectedReturn = this.call.rsp + 8n;
            this.activeContext.expected = this.expectedReturn;
            this.started = true;
            this.nextPc = this.activeContext.pc;
        }
        this.boundary = undefined;
        try {
            const clock = this.wallClock;
            if (clock) {
                clock.setRunning(true);
                clock.publish(performance.now());
                const deadline = clock.arm(durationMs);
                // Epoch rotation needs the ticker's acknowledgement before re-entry.
                if (deadline === undefined) return { kind: "preempt" };
                this.deadline = deadline;
                this.call.setPreemptAt(deadline);
            }
            const exit = this.execute(this.nextPc);
            if (exit === this.yieldPc && this.boundary) {
                const result: Win64Boundary = this.takeBoundary();
                this.terminated = result.kind === "exit";
                return result;
            }
            if (exit !== this.stop || this.call.rsp !== this.expectedReturn) throw new Error("Invalid Win64 process return");
            if (this.activeContext.tid !== 0x14) {
                return { kind: "thread-exit", exitCode: Number(this.call.reg(0) & 0xffffffffn) };
            }
            this.terminated = true;
            return { kind: "exit", exitCode: Number(this.call.reg(0) & 0xffffffffn) };
        } catch (error) {
            this.terminated = true;
            throw error;
        }
    }

    private takeBoundary(): Win64Boundary {
        const boundary = this.boundary!;
        this.boundary = undefined;
        return boundary;
    }

    get resumeAddress(): bigint { return this.started ? this.nextPc : this.entry; }
    get instructionPointer(): bigint { return this.faultPc ?? this.resumeAddress; }

    faultStack() {
        if (!this.image || this.faultPc === undefined) return;
        const { headers, baseAddress } = this.image;
        return walkWin64Stack(this.memory, this.call, headers, baseAddress, this.faultPc, 32, this.stop, this.inHostCall);
    }

    private execute(pc: bigint): bigint {
        const depth = new DataView(this.memory.wasm.buffer, this.call.cpu + this.compiler.abi.cpu.CALL_DEPTH, 4);
        const saved = depth.getUint32(0, true);
        this.watchdog = 1_000_000;
        this.running = true;
        try {
            for (;;) {
                try {
                    return unsigned(this.run(this.word(this.call.cpu), this.word(pc)));
                } catch (e) {
                    if (e !== this.unsupported || this.faultPc === undefined) throw e;
                    depth.setUint32(0, saved, true);
                    const at = this.faultPc;
                    let op = this.sse3.get(at);
                    if (!op) {
                        op = decodeSse3(this.memory, at);
                        if (!op) throw new Error("Unsupported AMD64 instruction at RIP 0x" + at.toString(16));
                        if (this.isFixed(at)) this.sse3.set(at, op);
                    }
                    pc = op(this.call);
                    ++this.stats.sse3;
                    this.faultPc = undefined;
                    if (this.deadlineReached()) {
                        this.nextPc = pc;
                        return this.yieldPc;
                    }
                }
            }
        } finally {
            depth.setUint32(0, saved, true);
            this.running = false;
        }
    }

    invoke(args: readonly bigint[] = [], pc = this.entry): bigint {
        if (!this.entry || this.running || this.started) throw new Error("Win64 process is not ready");
        if (!this.memory.valid(pc, 1, EXECUTE)) throw new Win64AccessViolation(pc, 1, EXECUTE);
        if (this.stackTop - this.stackBottom < BigInt(Math.max(4, args.length) * 8 + 23)) {
            throw new RangeError("Win64 arguments exceed the stack");
        }
        try {
            this.call.enter(this.stop, this.stackTop, args);
            const expected = this.call.rsp + 8n;
            const exit = this.execute(pc);
            if (exit !== this.stop || this.call.rsp !== expected) throw new Error(`Invalid Win64 return at 0x${exit.toString(16)}`);
            return this.call.reg(0);
        } finally {
            this.call.setReg(4, this.stackTop);
        }
    }
}
