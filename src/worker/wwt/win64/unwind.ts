import type { Win64Call } from "./abi";
import { EXECUTE, type Win64Memory } from "./memory";
import type { Pe64Headers } from "./pe64";

// https://learn.microsoft.com/en-us/cpp/build/exception-handling-x64
const EXCEPTION_DIRECTORY = 3;
const CHAININFO = 4;
const RSP = 4;
const ENTRY_SIZE = 12;

interface RuntimeFunction {
    begin: number;
    end: number;
    info: number;
}

interface Operation {
    offset: number;
    op: number;
    reg: number;
    value: number;
}

interface UnwindInfo {
    prolog: number;
    fp: number;
    bias: number;
    operations: Operation[];
    chain?: RuntimeFunction;
}

interface StackTrace {
    frames: { rip: bigint; rsp: bigint }[];
    reason?: string;
}

function nonvolatile(reg: number): boolean {
    return reg === 3 || reg === 5 || reg === 6 || reg === 7 || reg >= 12;
}

function runtimeFunction(view: DataView, offset: number): RuntimeFunction {
    return {
        begin: view.getUint32(offset, true), end: view.getUint32(offset + 4, true),
        info: view.getUint32(offset + 8, true),
    };
}

function decodeOperations(view: DataView, count: number, prolog: number, fp: number, chained: boolean): Operation[] {
    const operations: Operation[] = [];
    let previous = prolog;
    let established = false;
    let pushes = false;
    // CountOfCodes includes operand slots. Only opcode slots carry a CodeOffset.
    for (let i = 0; i < count;) {
        const at = 4 + 2 * i;
        const offset = view.getUint8(at), code = view.getUint8(at + 1);
        const op = code & 15, reg = code >>> 4;
        if (offset > previous) throw new Error("Invalid unwind prolog order");
        previous = offset;
        const slots = op === 1 ? 2 + reg : op === 4 || op === 8 ? 2 : op === 5 || op === 9 ? 3 : 1;
        if (i + slots > count) throw new Error("Truncated unwind operand");
        i += slots;
        let value = slots === 2 ? view.getUint16(at + 2, true) : slots === 3 ? view.getUint32(at + 2, true) : 0;
        if (chained && op !== 4 && op !== 5) throw new Error("Unsupported chained unwind operation");
        if (pushes && op !== 0 && op !== 10) throw new Error("Invalid unwind push order");
        switch (op) {
            case 0: // UWOP_PUSH_NONVOL
                if (!nonvolatile(reg)) throw new Error("Invalid pushed nonvolatile register");
                pushes = true;
                break;
            case 1: // UWOP_ALLOC_LARGE
                if (!reg) value *= 8;
                if (reg > 1 || !value || value % 8) throw new Error("Invalid large unwind allocation");
                break;
            case 2: value = 8 * (reg + 1); break;
            case 3: // UWOP_SET_FPREG
                if (!fp || reg || established) throw new Error("Invalid unwind frame register");
                established = true;
                break;
            case 4: case 5: case 8: case 9: {
                const width = op >= 8 ? 16 : 8;
                if (slots === 2) value *= width;
                if (established || value % width || (width === 8 ? !nonvolatile(reg) : reg < 6)) {
                    throw new Error("Invalid saved register in unwind info");
                }
                break;
            }
            case 10:
                if (reg > 1 || i !== count) throw new Error("Invalid unwind machine frame");
                break;
            default: throw new Error(`Unsupported unwind opcode ${op}`);
        }
        operations.push({ offset, op, reg, value });
    }
    if (fp && !established && !chained) throw new Error("Missing unwind frame setup");
    return operations;
}

/** A private register copy for one diagnostic. No exception or termination handler is invoked. */
export class Unwinder {
    private readonly regs: bigint[];
    private readonly low: bigint;
    private readonly high: bigint;
    private readonly table?: DataView;

    constructor(private readonly memory: Win64Memory, call: Pick<Win64Call, "reg" | "teb" | "rsp">,
        private readonly headers: Pe64Headers, private readonly base: bigint,
        private readonly readStack?: (at: bigint, size: number) => DataView) {
        this.regs = Array.from({ length: 16 }, (_, i) => call.reg(i));
        const teb = call.teb;
        this.low = teb ? memory.u64(teb + 16n) : this.rsp;
        this.high = teb ? memory.u64(teb + 8n) : BigInt(memory.limit);
        if (this.high > BigInt(memory.limit) || this.low >= this.high) throw new Error("Invalid TEB stack bounds");
        const dir = headers.dataDirectories[EXCEPTION_DIRECTORY];
        if (!dir || (!dir.rva && !dir.size)) return;
        if (!dir.size || dir.size % ENTRY_SIZE || dir.size / ENTRY_SIZE > 1_000_000) {
            throw new Error("Invalid .pdata table size");
        }
        const table = this.table = this.data(dir.rva, dir.size, ".pdata");
        // An unsorted table can turn a non-leaf lookup miss into an invented return address.
        let end = 0;
        for (let at = 0; at < dir.size; at += ENTRY_SIZE) {
            const begin = table.getUint32(at, true);
            if (!begin || begin < end) throw new Error("Invalid .pdata table order");
            end = table.getUint32(at + 4, true);
            if (begin >= end || end > headers.sizeOfImage) throw new Error("Invalid .pdata function range");
        }
    }

    get rsp(): bigint { return this.regs[RSP]; }
    private set rsp(value: bigint) { this.regs[RSP] = value; }
    reg(index: number): bigint { return this.regs[index]; }

    private inSection(rva: number, size: number, execute = false): boolean {
        return rva > 0 && rva + size <= this.headers.sizeOfImage && this.headers.sections.some(s =>
            (!execute || (s.characteristics & 0x20000000) !== 0) && rva >= s.virtualAddress
            && rva + size <= s.virtualAddress + Math.max(s.virtualSize, s.rawSize));
    }

    private data(rva: number, size: number, label = ".xdata"): DataView {
        if (rva % 4 || !this.inSection(rva, size)) throw new Error(`Invalid ${label} bounds or alignment`);
        return this.memory.view(this.base + BigInt(rva), size);
    }

    executable(pc: bigint): boolean {
        const rva = pc - this.base;
        return rva >= 0n && rva < BigInt(this.headers.sizeOfImage)
            && this.inSection(Number(rva), 1, true) && this.memory.valid(pc, 1, EXECUTE);
    }

    lookupEntry(rva: number): bigint | undefined {
        if (!this.table) return;
        let low = 0, high = this.table.byteLength / ENTRY_SIZE;
        while (low < high) {
            const mid = (low + high) >>> 1;
            const fn = runtimeFunction(this.table, mid * ENTRY_SIZE);
            if (rva < fn.begin) high = mid;
            else if (rva >= fn.end) low = mid + 1;
            else return this.base + BigInt(this.headers.dataDirectories[EXCEPTION_DIRECTORY].rva + mid * ENTRY_SIZE);
        }
    }

    private readInfo(fn: RuntimeFunction): UnwindInfo {
        if (fn.end <= fn.begin || !this.inSection(fn.begin, fn.end - fn.begin, true)) {
            throw new Error("Invalid runtime function range");
        }
        const header = this.data(fn.info, 4);
        const version = header.getUint8(0) & 7, flags = header.getUint8(0) >>> 3;
        const prolog = header.getUint8(1), count = header.getUint8(2), frame = header.getUint8(3);
        const fp = frame & 15, bias = frame & 0xf0;
        if (version !== 1) throw new Error(`Unsupported unwind version ${version}`);
        if (flags > CHAININFO || prolog > fn.end - fn.begin || (fp ? !nonvolatile(fp) : bias)) {
            throw new Error("Invalid .xdata header");
        }
        const tail = 4 + ((count + 1) & ~1) * 2;
        const chained = flags === CHAININFO;
        const view = this.data(fn.info, tail + (chained ? ENTRY_SIZE : flags ? 4 : 0));
        if (flags && !chained && !this.inSection(view.getUint32(tail, true), 1, true)) {
            throw new Error("Invalid exception handler RVA");
        }
        const operations = decodeOperations(view, count, prolog, fp, chained);
        return { prolog, fp, bias, operations, chain: chained ? runtimeFunction(view, tail) : undefined };
    }

    private stack(at: bigint, size: number): DataView {
        if (at < this.low || at + BigInt(size) > this.high || at % 8n) throw new Error("Invalid Win64 stack bounds or alignment");
        return this.readStack ? this.readStack(at, size) : this.memory.view(at, size);
    }

    pop(): bigint {
        const value = this.stack(this.rsp, 8).getBigUint64(0, true);
        this.rsp += 8n;
        return value;
    }

    checkStack(): void { this.stack(this.rsp, 8); }

    // https://learn.microsoft.com/en-us/cpp/build/prolog-and-epilog
    private epilog(pc: bigint, fn: RuntimeFunction, fp: number): bigint | undefined {
        const length = Math.min(64, fn.end - Number(pc - this.base));
        const bytes = this.memory.bytes(pc, length, EXECUTE);
        const code = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        let pos = 0;
        function requireBytes(n: number): void {
            if (pos + n > length) throw new Error("Incomplete Win64 epilog");
        }
        if ((bytes[0] & 0xfe) === 0x48 && (bytes[1] === 0x81 || bytes[1] === 0x83 || bytes[1] === 0x8d)) {
            requireBytes(3);
        }
        if (bytes[0] === 0x48 && (bytes[1] === 0x81 || bytes[1] === 0x83) && bytes[2] === 0xc4) {
            const small = bytes[1] === 0x83;
            requireBytes(small ? 4 : 7);
            const delta = small ? code.getInt8(3) : code.getInt32(3, true);
            if (delta < 0 || delta % 8) throw new Error("Invalid epilog stack adjustment");
            this.rsp += BigInt(delta);
            pos = small ? 4 : 7;
        } else if ((bytes[0] & 0xfe) === 0x48 && bytes[1] === 0x8d && (bytes[2] & 0x38) === 0x20) {
            const mod = bytes[2] >>> 6, reg = (bytes[2] & 7) + (bytes[0] & 1) * 8;
            if (!fp || reg !== fp || (reg & 7) === 4 || (mod !== 1 && mod !== 2)) {
                throw new Error("Unsupported frame-pointer epilog");
            }
            requireBytes(mod === 1 ? 4 : 7);
            this.rsp = this.regs[reg] + BigInt(mod === 1 ? code.getInt8(3) : code.getInt32(3, true));
            pos = mod === 1 ? 4 : 7;
        }
        for (;;) {
            requireBytes(1);
            const rex = (bytes[pos] & 0xf0) === 0x40 ? bytes[pos] : 0;
            const at = pos + (rex ? 1 : 0);
            const op = bytes[at];
            requireBytes(at - pos + (op === 0xf3 || op === 0xff ? 2 : 1));
            if (op >= 0x58 && op <= 0x5f) {
                const reg = op - 0x58 + (rex & 1) * 8;
                if (reg === RSP) throw new Error("Unsupported POP RSP epilog");
                this.regs[reg] = this.pop();
                pos = at + 1;
                continue;
            }
            if (op === 0xc3 || (op === 0xf3 && bytes[at + 1] === 0xc3)) return this.pop();
            if (op === 0xc2) {
                requireBytes(at + 3 - pos);
                const ret = this.pop();
                this.rsp += BigInt(code.getUint16(at + 1, true));
                return ret;
            }
            if (op === 0xe9 || op === 0xeb) {
                const n = op === 0xe9 ? 5 : 2;
                requireBytes(at + n - pos);
                const target = Number(pc - this.base) + at + n
                    + (op === 0xe9 ? code.getInt32(at + 1, true) : code.getInt8(at + 1));
                if (target < fn.begin || target >= fn.end) throw new Error("Unsupported tail-jump epilog");
            }
            if (pos || op === 0xc9 || (op === 0xff && (bytes[at + 1] & 0x38) === 0x20)) {
                throw new Error("Incomplete or unsupported Win64 epilog");
            }
            return;
        }
    }

    caller(pc: bigint, entry?: bigint): bigint {
        const rva = Number(pc - this.base);
        entry ??= this.lookupEntry(rva);
        if (!entry) return this.pop();
        let fn = runtimeFunction(this.memory.view(entry, ENTRY_SIZE), 0);
        if (rva < fn.begin || rva >= fn.end) throw new Error("Invalid function table entry for PC");
        let info = this.readInfo(fn);
        let offset = rva - fn.begin;
        if (offset >= info.prolog) {
            const ret = this.epilog(pc, fn, info.fp);
            if (ret !== undefined) return ret;
        }
        const frame = info.fp ? this.regs[info.fp] - BigInt(info.bias) : this.rsp;
        const seen = new Set<number>();
        for (;;) {
            if (seen.has(fn.info) || seen.size >= 16) throw new Error("Invalid unwind chain");
            seen.add(fn.info);
            for (const code of info.operations) {
                if (code.offset > offset) continue;
                const { op, reg, value } = code;
                switch (op) {
                    case 0: this.regs[reg] = this.pop(); break;
                    case 1: case 2: this.rsp += BigInt(value); break;
                    case 3: this.rsp = frame; break;
                    case 4: case 5: this.regs[reg] = this.stack(frame + BigInt(value), 8).getBigUint64(0, true); break;
                    // XMM values cannot affect a diagnostic stack walk. Still validate the entire save.
                    case 8: case 9: this.stack(frame + BigInt(value), 16); break;
                    case 10: {
                        const saved = this.stack(this.rsp, 40 + reg * 8);
                        this.rsp = saved.getBigUint64(24 + reg * 8, true);
                        return saved.getBigUint64(reg * 8, true);
                    }
                }
            }
            if (!info.chain) return this.pop();
            fn = info.chain;
            const parent = this.readInfo(fn);
            if (parent.fp !== info.fp || parent.bias !== info.bias) throw new Error("Inconsistent chained frame setup");
            info = parent;
            offset = info.prolog;
        }
    }
}

export function walkWin64Stack(memory: Win64Memory, call: Win64Call, headers: Pe64Headers,
    base: bigint, rip: bigint, limit = 32, stop?: bigint, inHostCall = false): StackTrace {
    const frames: StackTrace["frames"] = [];
    if (!Number.isInteger(limit) || limit <= 0) return { frames };
    try {
        frames.push({ rip, rsp: call.rsp });
        const state = new Unwinder(memory, call, headers, base);
        if (!inHostCall && !state.executable(rip)) throw new Error("RIP outside executable image");
        state.checkStack();
        while (frames.length < Math.min(limit, 256)) {
            const previous = state.rsp;
            // An intercepted import has a normal Windows return address but no guest prolog.
            rip = inHostCall ? state.pop() : state.caller(rip);
            inHostCall = false;
            if (!rip || rip === stop) return { frames };
            if (state.rsp <= previous) throw new Error("Unwind did not advance RSP");
            if (!state.executable(rip)) throw new Error(`Return outside executable image at 0x${rip.toString(16)}`);
            state.checkStack();
            frames.push({ rip, rsp: state.rsp });
        }
        return { frames, reason: "Win64 frame limit reached" };
    } catch (error) {
        return { frames, reason: error instanceof Error ? error.message : String(error) };
    }
}
