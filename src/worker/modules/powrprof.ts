/**
 * POWRPROF.dll: power information of a desktop machine without a battery.
 */

import type { IModule } from "../core/module";
import type { Process } from "../core/process";
import type { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import { Mem } from "../core/memory/mem-accessor";
import { Logger, LogCategory } from "../core/logger";
import { GUEST_CPU_MHZ, GUEST_NUMBER_OF_PROCESSORS } from "../core/guest-cpu-identity";

const STATUS_SUCCESS = 0;
const STATUS_ACCESS_VIOLATION = 0xc0000005;
const STATUS_INVALID_PARAMETER = 0xc000000d;
const STATUS_BUFFER_TOO_SMALL = 0xc0000023;

// POWER_INFORMATION_LEVEL (wdm.h), the levels that only read.
const SystemPowerCapabilities = 4;
const SystemBatteryState = 5;
const ProcessorInformation = 11;
const SystemPowerInformation = 12;
const LastWakeTime = 14;
const LastSleepTime = 15;
const SystemExecutionState = 16;

/** SYSTEM_POWER_CAPABILITIES. No sleep states: only shutdown (S5) and a power button. */
function powerCapabilities(): Uint8Array {
    const out = new Uint8Array(76);
    out[0] = 1;    // PowerButtonPresent
    out[7] = 1;    // SystemS5
    out[15] = 100; // ProcessorMinThrottle
    out[16] = 100; // ProcessorMaxThrottle
    return out;
}

/** SYSTEM_BATTERY_STATE: on mains, BatteryPresent = 0. */
function batteryState(): Uint8Array {
    const out = new Uint8Array(32);
    out[0] = 1; // AcOnLine
    return out;
}

/** One PROCESSOR_POWER_INFORMATION per processor, at full speed. */
function processorInformation(): Uint8Array {
    const out = new Uint32Array(GUEST_NUMBER_OF_PROCESSORS * 6);
    for (let i = 0; i < GUEST_NUMBER_OF_PROCESSORS; i++) {
        // Number, MaxMhz, CurrentMhz, MhzLimit, MaxIdleState, CurrentIdleState
        out.set([i, GUEST_CPU_MHZ, GUEST_CPU_MHZ, GUEST_CPU_MHZ, 0, 0], i * 6);
    }
    return new Uint8Array(out.buffer);
}

function query(level: number): Uint8Array | null {
    switch (level) {
        case SystemPowerCapabilities: return powerCapabilities();
        case SystemBatteryState: return batteryState();
        case ProcessorInformation: return processorInformation();
        case SystemPowerInformation: return new Uint8Array(16);
        // Interrupt time of the last resume and suspend: this machine never slept.
        case LastWakeTime:
        case LastSleepTime: return new Uint8Array(8);
        case SystemExecutionState: return new Uint8Array(4);
        default: return null;
    }
}

export class Powrprof implements IModule {
    name = "powrprof";
    exports: Record<string, ThunkImplementation> = {};

    initialize(_process: Process): void {
        // NTSTATUS CallNtPowerInformation(POWER_INFORMATION_LEVEL, PVOID in, ULONG inLen, PVOID out, ULONG outLen)
        this.exports["CallNtPowerInformation"] = (_ctx, _mem, args) => {
            const [level = 0, input = 0, inputLength = 0, output = 0, outputLength = 0] = args.map((a) => a >>> 0);
            const data = query(level);
            if (!data) {
                Logger.warn(LogCategory.SYSTEM, `CallNtPowerInformation: level ${level} is not supported`);
                return STATUS_INVALID_PARAMETER;
            }
            if (input !== 0 || inputLength !== 0 || output === 0) return STATUS_INVALID_PARAMETER;
            if (outputLength < data.length) return STATUS_BUFFER_TOO_SMALL;
            return Mem.writeBytes(output, data) ? STATUS_SUCCESS : STATUS_ACCESS_VIOLATION;
        };

        // BOOLEAN GetPwrCapabilities(PSYSTEM_POWER_CAPABILITIES)
        this.exports["GetPwrCapabilities"] = (_ctx, _mem, args) => {
            const output = args[0]! >>> 0;
            return output !== 0 && Mem.writeBytes(output, powerCapabilities()) ? 1 : 0;
        };
    }

    reset(): void {}
}
