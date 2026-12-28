import type { WwtAbi } from "../cpu-provider";
import { handleValue } from "../../winapi/guest";
import { EXECUTE, WRITE, type Win64Memory } from "./memory";

const ARG_GPR = [1, 2, 8, 9] as const;
export interface Win64Callback {
    address: bigint;
    args: readonly bigint[];
    complete: (value: bigint) => Win64Result;
}
export type Win64Result = bigint | number | void | Win64Callback;
export type Win64Handler = (call: Win64Call) => Win64Result;

/** Arguments keep their original position, including this and hidden return-buffer pointers. */
export class Win64Call {
    readonly frames: { rsp: bigint; after: bigint; complete: Win64Callback["complete"] }[] = [];
    private readonly gpr: number;
    private readonly xmm: number;
    private readonly state: DataView;
    private readonly xmmViews: DataView[];
    readonly gsBase: number;
    constructor(readonly memory: Win64Memory, readonly cpu: number, private readonly abi: Pick<WwtAbi, "cpu" | "cpu64">) {
        if (!abi.cpu64) throw new Error("Missing Win64 register layout");
        this.gpr = abi.cpu64.GPR;
        this.gsBase = abi.cpu64.GS_BASE;
        this.xmm = abi.cpu.XMM;
        this.state = new DataView(memory.wasm.buffer, cpu, abi.cpu64.SIZE);
        this.xmmViews = Array.from({ length: 16 }, (_, index) => {
            const slot = this.vector(index);
            return new DataView(slot.buffer, slot.byteOffset, 16);
        });
    }

    reg(index: number): bigint { return this.state.getBigUint64(this.gpr + 8 * index, true); }
    setReg(index: number, value: bigint): void { this.state.setBigUint64(this.gpr + 8 * index, value, true); }
    setGs(teb: bigint): void { this.state.setBigUint64(this.gsBase, teb, true); }
    setPreemptAt(deadline: number): void { this.state.setUint32(this.abi.cpu.PREEMPT_AT, deadline, true); }
    get teb(): bigint { return this.state.getBigUint64(this.gsBase, true); }
    get rsp(): bigint { return this.reg(4); }
    get mxcsr() { return this.state.getUint32(this.abi.cpu.MXCSR, true); }
    set mxcsr(n: number) { this.state.setUint32(this.abi.cpu.MXCSR, n, true); }
    get controlWord() { return this.state.getUint16(this.abi.cpu.FPU_CW, true); }
    set controlWord(n: number) { this.state.setUint16(this.abi.cpu.FPU_CW, n, true); }
    vector(index: number) {
        const offset = index < 8 ? this.xmm + index * 16 : this.abi.cpu64!.XMM8 + (index - 8) * 16;
        return new Uint8Array(this.state.buffer, this.cpu + offset, 16);
    }
    vectorView(index: number): DataView { return this.xmmViews[index]; }

    arg(index: number): bigint {
        return index < 4 ? this.reg(ARG_GPR[index]) : this.memory.u64(this.rsp + BigInt(8 + index * 8));
    }

    private half(index: number, offset: 0 | 4): number {
        return index < 4 ? this.state.getUint32(this.gpr + 8 * ARG_GPR[index] + offset, true)
            : this.memory.u32(Number(this.rsp) + 8 + index * 8 + offset);
    }

    u32(index: number): number { return this.half(index, 0); }
    i32(index: number): number { return this.half(index, 0) | 0; }
    upper(index: number): number { return this.half(index, 4); }
    /** A pointer or SIZE_T. Exact below 2^53, and guest memory ends long before. */
    ptr(index: number): number { return this.half(index, 0) + this.half(index, 4) * 2 ** 32; }
    handle(index: number): number { return handleValue(this.half(index, 0), this.half(index, 4)); }
    f32(index: number): number {
        return index < 4 ? this.state.getFloat32(this.xmm + 16 * index, true)
            : this.memory.view(this.rsp + BigInt(8 + 8 * index), 4).getFloat32(0, true);
    }
    f64(index: number): number {
        return index < 4 ? this.state.getFloat64(this.xmm + 16 * index, true)
            : this.memory.view(this.rsp + BigInt(8 + 8 * index), 8).getFloat64(0, true);
    }
    returnFloat(value: number, double = false): void {
        if (double) this.state.setFloat64(this.xmm, value, true);
        else this.state.setFloat32(this.xmm, value, true);
    }

    /** No stack cleanup on Win64. The caller owns the home space and any additional argument slots. */
    invoke(handler: Win64Handler, redirect?: (call: Win64Call, callback: Win64Callback) => bigint): bigint {
        const result = handler(this);
        if (typeof result === "object") {
            if (!redirect) throw new Error("Missing Win64 callback dispatcher");
            return redirect(this, result);
        }
        if (result !== undefined) this.setReg(0, typeof result === "bigint" ? result : BigInt(result >>> 0));
        const rsp = this.rsp;
        const next = this.memory.u64(rsp);
        this.setReg(4, rsp + 8n);
        return next;
    }

    enter(address: bigint, stackTop: bigint, args: readonly bigint[]): void {
        const rsp = ((stackTop - BigInt(Math.max(4, args.length) * 8)) & ~15n) - 8n;
        this.setReg(4, rsp);
        this.memory.set64(rsp, address);
        for (let i = 0; i < args.length; ++i) {
            if (i < 4) this.setReg(ARG_GPR[i], args[i]);
            else this.memory.set64(rsp + BigInt(8 + 8 * i), args[i]);
        }
    }
}

/** WWT routes misses in the reserved host range directly to host_call. No x86 stubs are executable here. */
export class Win64Imports {
    private readonly handlers = new Map<bigint, Win64Handler>();
    private readonly labels = new Map<bigint, string>();
    private readonly history = new BigUint64Array(32);
    private calls = 0;
    private readonly modules = new Map<string, Map<string | number, bigint>>();
    private returnThunk = 0n;
    constructor(private readonly memory: Win64Memory) {}

    thunk(handler: Win64Handler, label = "callback return"): bigint {
        const at = this.memory.thunkBase + this.handlers.size * 16;
        if (at >= this.memory.limit) throw new RangeError("Win64 thunk space exhausted");
        this.handlers.set(BigInt(at), handler);
        this.labels.set(BigInt(at), label);
        return BigInt(at);
    }

    define(dll: string, symbol: string | number, handler: Win64Handler): bigint {
        const name = dll.toLowerCase();
        let exports = this.modules.get(name);
        if (!exports) this.modules.set(name, exports = new Map());
        if (exports.has(symbol)) throw new Error(`Duplicate Win64 export ${dll}!${symbol}`);
        const address = this.thunk(handler, `${name}!${symbol}`);
        exports.set(symbol, address);
        return address;
    }

    readonly resolve = (dll: string, symbol: string | number): bigint | undefined =>
        this.modules.get(dll.toLowerCase())?.get(symbol);

    hasModule(dll: string): boolean { return this.modules.has(dll.toLowerCase()); }
    exportsOf(dll: string): ReadonlyMap<string | number, bigint> | undefined {
        return this.modules.get(dll.toLowerCase());
    }

    private readonly redirect = (call: Win64Call, cb: Win64Callback): bigint => {
        // A window class can name DefWindowProc itself.
        if (!this.handlers.has(cb.address) && !call.memory.valid(cb.address, 1, EXECUTE)) throw new Error("Invalid Win64 callback address");
        if (!this.returnThunk) this.returnThunk = this.thunk(c => {
            const frame = c.frames.pop();
            if (!frame || c.rsp !== frame.after) throw new Error("Unbalanced Win64 callback return");
            c.setReg(4, frame.rsp);
            return frame.complete(c.reg(0));
        });
        // Leave the importing function's return address intact. A nested message loop can park here.
        const rsp = call.rsp;
        const bytes = Math.max(4, cb.args.length) * 8 + 23;
        if (!call.memory.valid(rsp - BigInt(bytes), bytes, WRITE)) throw new RangeError("Win64 callback stack exhausted");
        call.enter(this.returnThunk, rsp, cb.args);
        call.frames.push({ rsp, after: call.rsp + 8n, complete: cb.complete });
        return cb.address;
    };

    dispatch(call: Win64Call, at: bigint): bigint {
        this.history[this.calls++ & 31] = at;
        const handler = this.handlers.get(at);
        if (!handler) throw new Error(`Unknown Win64 thunk 0x${at.toString(16)}`);
        return call.invoke(handler, this.redirect);
    }

    recent(): string[] {
        const calls: string[] = [];
        for (let i = Math.max(0, this.calls - this.history.length); i < this.calls; ++i) {
            const at = this.history[i & 31];
            calls.push(this.labels.get(at) ?? "0x" + at.toString(16));
        }
        return calls;
    }
}
