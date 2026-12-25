import { cpuViews } from "../core/cpu/cpu-views";
import { getCPU } from "../core/thunking/thunk-utils";

/** A 64-bit result as the ABI returns it: the low half in EAX, the high half in EDX. */
export function returnInt64(v86: unknown, value: bigint | number): number {
    const bits = BigInt(value);
    const cpu = getCPU(v86);
    if (cpu) cpuViews(cpu).reg32[2] = Number((bits >> 32n) & 0xffffffffn) | 0;
    return Number(bits & 0xffffffffn) >>> 0;
}

/** A signed 64-bit argument from its two words. */
export const int64Argument = (low: number, high: number): number => (high | 0) * 0x100000000 + (low >>> 0);
