import type { WwtCompiler } from "../translator";
import { x87Math } from "../x87-math";
import { Win64Call, Win64Imports } from "./abi";
import { EXECUTE, PAGE, Win64AccessViolation, Win64Memory, WRITE } from "./memory";
import { mapPe64, packMappedPe64, parsePe64, type MappedPe64 } from "./pe64";

const MIB = 1024 * 1024;
const L2_BYTES = PAGE * 4;
const WASM_PAGE = 65536;
type Word = number | bigint;
const unsigned = (v: Word) => typeof v === "bigint" ? BigInt.asUintN(64, v) : BigInt(v >>> 0);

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
    maxPolls?: number;
}

/** One synchronous PE process on the ABI 11 fast kernel. The native tables never overlap its VA range. */
export class Win64Machine {
    readonly memory: Win64Memory;
    readonly memory64: boolean;
    readonly imports: Win64Imports;
    readonly call: Win64Call;
    readonly stop: bigint;
    readonly stats = { entries: 0, misses: 0, hostCalls: 0, polls: 0 };
    private readonly table = new WebAssembly.Table({ element: "anyfunc", initial: 2 });
    private readonly l1: Uint32Array | BigUint64Array;
    private readonly zeroL2: number;
    private readonly stores: Uint8Array;
    private readonly pages = new Map<number, number>();
    private readonly tick: number;
    private readonly run: (cpu: Word, entry: Word) => Word;
    private readonly maxPolls: number;
    private nativeNext: number;
    private pollsRemaining = 0;
    private stackBottom = 0n;
    private stackTop = 0n;
    private entry = 0n;
    private running = false;

    constructor(private readonly compiler: WwtCompiler, options: Win64Options = {}) {
        const abi = compiler.abi;
        this.memory64 = options.memory64 ?? hasMemory64();
        const kernel = new WebAssembly.Module(compiler.kernelX64(this.memory64));
        const limit = (options.guestMiB ?? 64) * MIB;
        const size = limit + (options.nativeMiB ?? 32) * MIB;
        if (!Number.isSafeInteger(size) || size % WASM_PAGE || size <= limit ||
            size > (this.memory64 ? 16384 : 4096) * MIB) throw new RangeError("Invalid WWT memory size");
        this.maxPolls = options.maxPolls ?? 1_000_000;
        if (!Number.isSafeInteger(this.maxPolls) || this.maxPolls <= 0) throw new RangeError("Invalid WWT poll budget");
        const memory = sharedMemory(size / WASM_PAGE, this.memory64);
        this.memory = new Win64Memory(memory, limit);
        this.imports = new Win64Imports(this.memory);
        this.stop = BigInt(this.memory64 ? abi.stop_address64! : abi.stop_address >>> 0);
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
        [0x2b, 0x33, 0x2b, 0x2b, 0x53, 0x2b].forEach((selector, i) =>
            state.setUint16(abi.cpu.SEG_SEL + 2 * i, selector, true));
        this.tick = this.take(16);
        const { exports } = new WebAssembly.Instance(kernel, { env: {
            memory, table: this.table, lookup_l1: this.constant(l1),
            code_pages: this.constant(limit / PAGE),
            thunk_base: this.constant(this.memory.thunkBase), thunk_size: this.constant(WASM_PAGE),
            host_call: (_cpu: Word, at: Word) => {
                this.stats.hostCalls++;
                return this.word(this.imports.dispatch(this.call, unsigned(at)));
            },
            miss: (_cpu: Word, at: Word) => this.miss(unsigned(at)),
        } });
        this.table.set(0, exports.miss_entry);
        this.table.set(1, exports.resume);
        this.run = exports.run as typeof this.run;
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

    private register(pc: bigint, slot: number): void {
        if (!this.memory.valid(pc, 1, EXECUTE)) throw new Error(`Non-executable WWT entry 0x${pc.toString(16)}`);
        const page = Math.floor(Number(pc) / PAGE);
        let l2 = Number(this.l1[page]);
        if (l2 === this.zeroL2) {
            l2 = this.pages.get(page) ?? this.take(L2_BYTES);
            this.pages.set(page, l2);
            new Uint32Array(this.memory.wasm.buffer, l2, PAGE).fill(0);
            this.l1[page] = this.word(l2);
            this.stores[page] |= 1;
        }
        new DataView(this.memory.wasm.buffer, l2, L2_BYTES).setUint32(Number(pc % 4096n) * 4, slot, true);
        this.stats.entries++;
    }

    private install(bytes: Uint8Array<ArrayBuffer>, requested?: bigint): number {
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
                if (--this.pollsRemaining < 0) throw new Error(`WWT poll budget exceeded at 0x${unsigned(pc).toString(16)}`);
                return 0;
            },
            fault: (_cpu: Word, code: number, pc: Word, info: Word) => {
                throw new Error(`WWT fault ${code} at RIP 0x${unsigned(pc).toString(16)}, info 0x${unsigned(info).toString(16)}`);
            },
        } });
        let result = 0;
        for (let i = 0; i < count; ++i) {
            const pc = this.memory64 ? list.getBigUint64(4 + 8 * i, true) : BigInt(list.getUint32(4 + 4 * i, true));
            this.register(pc, base + i);
            if (requested === pc) result = base + i;
        }
        return result;
    }

    private miss(pc: bigint): number {
        this.stats.misses++;
        let size = PAGE - Number(pc % BigInt(PAGE));
        // An instruction can cross the end of its first page.
        if (this.memory.valid(pc + BigInt(size), PAGE, EXECUTE)) size += PAGE;
        const code = this.memory.bytes(pc, size, EXECUTE);
        const slot = this.install(this.compiler.translateX64(code, pc, this.memory64), pc);
        if (!slot) throw new Error(`WWT did not compile RIP 0x${pc.toString(16)}`);
        return slot;
    }

    load(file: Uint8Array, base?: bigint): bigint {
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
        if (image.regions.some(r => r.write && r.execute)) throw new Error("Win64 writable code is unsupported");
        if (!image.regions.some(r => r.execute && r.rva <= h.entryPointRva && h.entryPointRva < r.rva + r.size)) {
            throw new Error("Win64 entry point is not executable");
        }
        if (h.sizeOfStackReserve > BigInt(this.memory.limit) || h.sizeOfStackCommit > h.sizeOfStackReserve) {
            throw new RangeError("Invalid Win64 stack size");
        }
        const code = this.compiler.translatePe64(packMappedPe64(image), this.memory64);
        this.memory.writeGuestCode(image);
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
        this.install(code);
        const callbacks = this.setupTls(image, tls);
        this.entry = image.entryPoint;
        try {
            for (const callback of callbacks) this.invoke([image.baseAddress, 1n, 0n], callback);
        } catch (error) {
            this.entry = 0n;
            throw error;
        }
        return this.entry;
    }

    /** Single process image, one initial thread. The static TLS slot is independent of TEB.TlsSlots. */
    private setupTls(image: MappedPe64, tls: bigint): bigint[] {
        const dir = image.headers.dataDirectories[9];
        if (!dir || (!dir.rva && !dir.size)) return [];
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
        if (bytes) this.memory.bytes(block, bytes, WRITE).set(this.memory.bytes(from, bytes));
        this.memory.set64(tls, block);
        this.memory.set32(index, 0);
        return callbacks;
    }

    invoke(args: readonly bigint[] = [], pc = this.entry): bigint {
        if (!this.entry || this.running) throw new Error("Win64 process is not ready");
        if (!this.memory.valid(pc, 1, EXECUTE)) throw new Win64AccessViolation(pc, 1, EXECUTE);
        if (this.stackTop - this.stackBottom < BigInt(Math.max(4, args.length) * 8 + 23)) {
            throw new RangeError("Win64 arguments exceed the stack");
        }
        this.running = true;
        this.pollsRemaining = this.maxPolls;
        const depth = new DataView(this.memory.wasm.buffer, this.call.cpu + this.compiler.abi.cpu.CALL_DEPTH, 4);
        const saved = depth.getUint32(0, true);
        try {
            this.call.enter(this.stop, this.stackTop, args);
            const expected = this.call.rsp + 8n;
            const exit = unsigned(this.run(this.word(this.call.cpu), this.word(pc)));
            if (exit !== this.stop || this.call.rsp !== expected) throw new Error(`Invalid Win64 return at 0x${exit.toString(16)}`);
            return this.call.reg(0);
        } finally {
            depth.setUint32(0, saved, true);
            this.call.setReg(4, this.stackTop);
            this.running = false;
        }
    }
}
