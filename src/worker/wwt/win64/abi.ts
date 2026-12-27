import type { WwtAbi } from "../cpu-provider";
import type { Win64Memory } from "./memory";

const ARG_GPR = [1, 2, 8, 9] as const;
export type Win64Handler = (call: Win64Call) => bigint | number | void;

/** Arguments keep their original position, including this and hidden return-buffer pointers. */
export class Win64Call {
    private readonly gpr: number;
    private readonly xmm: number;
    private readonly state: DataView;
    readonly gsBase: number;
    constructor(readonly memory: Win64Memory, readonly cpu: number, abi: Pick<WwtAbi, "cpu" | "cpu64">) {
        if (!abi.cpu64) throw new Error("Missing Win64 register layout");
        this.gpr = abi.cpu64.GPR;
        this.gsBase = abi.cpu64.GS_BASE;
        this.xmm = abi.cpu.XMM;
        this.state = new DataView(memory.wasm.buffer, cpu, abi.cpu64.SIZE);
    }

    reg(index: number): bigint { return this.state.getBigUint64(this.gpr + 8 * index, true); }
    setReg(index: number, value: bigint): void { this.state.setBigUint64(this.gpr + 8 * index, value, true); }
    setGs(teb: bigint): void { this.state.setBigUint64(this.gsBase, teb, true); }
    get rsp(): bigint { return this.reg(4); }

    arg(index: number): bigint {
        return index < 4 ? this.reg(ARG_GPR[index]) : this.memory.u64(this.rsp + BigInt(8 + index * 8));
    }

    u32(index: number): number { return Number(BigInt.asUintN(32, this.arg(index))); }
    i32(index: number): number { return Number(BigInt.asIntN(32, this.arg(index))); }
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
    invoke(handler: Win64Handler): bigint {
        const result = handler(this);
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
    private readonly modules = new Map<string, Map<string | number, bigint>>();
    constructor(private readonly memory: Win64Memory) {}

    thunk(handler: Win64Handler): bigint {
        const at = this.memory.thunkBase + this.handlers.size * 16;
        if (at >= this.memory.limit) throw new RangeError("Win64 thunk space exhausted");
        this.handlers.set(BigInt(at), handler);
        return BigInt(at);
    }

    define(dll: string, symbol: string | number, handler: Win64Handler): bigint {
        const name = dll.toLowerCase();
        let exports = this.modules.get(name);
        if (!exports) this.modules.set(name, exports = new Map());
        if (exports.has(symbol)) throw new Error(`Duplicate Win64 export ${dll}!${symbol}`);
        const address = this.thunk(handler);
        exports.set(symbol, address);
        return address;
    }

    readonly resolve = (dll: string, symbol: string | number): bigint | undefined =>
        this.modules.get(dll.toLowerCase())?.get(symbol);

    dispatch(call: Win64Call, at: bigint): bigint {
        const handler = this.handlers.get(at);
        if (!handler) throw new Error(`Unknown Win64 thunk 0x${at.toString(16)}`);
        return call.invoke(handler);
    }
}
