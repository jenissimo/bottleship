/**
 * POWRPROF.dll: power information of a desktop machine without a battery.
 */

import type { IModule } from "../core/module";
import type { Process } from "../core/process";
import type { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import { Mem } from "../core/memory/mem-accessor";
import { Logger, LogCategory } from "../core/logger";
import { GUEST_CPU_MHZ, guestProcessorCount } from "../core/guest-cpu-identity";
import { System } from "../core/system";

const STATUS_SUCCESS = 0;
const STATUS_ACCESS_VIOLATION = 0xc0000005;
const STATUS_INVALID_PARAMETER = 0xc000000d;
const STATUS_BUFFER_TOO_SMALL = 0xc0000023;

const ERROR_FILE_NOT_FOUND = 2;
const ERROR_INVALID_PARAMETER = 87;

/** The machine has one power scheme, "Home/Office Desk": the first of XP and its default on mains power. */
const HOME_OFFICE_DESK = 0;

/** Where Windows keeps the processor policy of each scheme, below HKEY_LOCAL_MACHINE. */
const PROCESSOR_POLICIES_KEY = "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Controls Folder\\PowerCfg\\ProcessorPolicies";

const MACHINE_PROCESSOR_POWER_POLICY_SIZE = 156;
const PROCESSOR_POWER_POLICY_SIZE = 76;
const PO_THROTTLE_NONE = 0;
const PO_THROTTLE_ADAPTIVE = 3;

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
    const out = new Uint32Array(guestProcessorCount() * 6);
    for (let i = 0; i < guestProcessorCount(); i++) {
        // Number, MaxMhz, CurrentMhz, MhzLimit, MaxIdleState, CurrentIdleState
        out.set([i, GUEST_CPU_MHZ, GUEST_CPU_MHZ, GUEST_CPU_MHZ, 0, 0], i * 6);
    }
    return new Uint8Array(out.buffer);
}

/**
 * MACHINE_PROCESSOR_POWER_POLICY: +0 Revision, then a PROCESSOR_POWER_POLICY for mains and one
 * for battery. Each has one idle state (C1) that is never left for a deeper one: +0 Revision,
 * +4 DynamicThrottle, +8 flags, +12 PolicyCount, +16 Policy[3].
 */
function defaultProcessorPolicy(): Uint8Array {
    const out = new DataView(new ArrayBuffer(MACHINE_PROCESSOR_POWER_POLICY_SIZE));
    out.setUint32(0, 1, true);
    [PO_THROTTLE_NONE, PO_THROTTLE_ADAPTIVE].forEach((throttle, i) => {
        const at = 4 + i * PROCESSOR_POWER_POLICY_SIZE;
        out.setUint32(at, 1, true);
        out.setUint8(at + 4, throttle);
        out.setUint32(at + 12, 1, true);
    });
    return new Uint8Array(out.buffer);
}

function readProcessorPolicy(scheme: number): Uint8Array {
    const { registry } = System.getInstance();
    const key = registry.open("HKLM", `${PROCESSOR_POLICIES_KEY}\\${scheme}`);
    const stored = key && registry.getValue(key, "Policies");
    // The registry holds binary data as hex digits.
    return stored ? Uint8Array.from(String(stored.data).match(/../g) ?? [], (byte) => parseInt(byte, 16)) : defaultProcessorPolicy();
}

function writeProcessorPolicy(scheme: number, policy: Uint8Array): void {
    const { registry } = System.getInstance();
    const { key } = registry.createKey("HKLM", `${PROCESSOR_POLICIES_KEY}\\${scheme}`);
    const data = Array.from(policy, (byte) => byte.toString(16).padStart(2, "0")).join("");
    registry.setValue(key, "Policies", { name: "Policies", type: "REG_BINARY", data });
}

/** BOOLEAN FALSE with the reason in GetLastError. */
function fail(error: number): number {
    System.getInstance().scheduler.setLastError(error);
    return 0;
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

        // BOOLEAN GetActivePwrScheme(PUINT puiID)
        this.exports["GetActivePwrScheme"] = (_ctx, _mem, args) => {
            const id = args[0]! >>> 0;
            return id !== 0 && Mem.writeUint32(id, HOME_OFFICE_DESK) ? 1 : fail(ERROR_INVALID_PARAMETER);
        };

        // BOOLEAN SetActivePwrScheme(UINT uiID, PGLOBAL_POWER_POLICY, PPOWER_POLICY). The policies
        // change monitor, disk and sleep timeouts, which this machine does not have.
        this.exports["SetActivePwrScheme"] = (_ctx, _mem, args) =>
            args[0]! >>> 0 === HOME_OFFICE_DESK ? 1 : fail(ERROR_FILE_NOT_FOUND);

        // BOOLEAN ReadProcessorPwrScheme(UINT uiID, PMACHINE_PROCESSOR_POWER_POLICY)
        this.exports["ReadProcessorPwrScheme"] = (_ctx, _mem, args) => {
            const [scheme = 0, output = 0] = args.map((a) => a >>> 0);
            if (scheme !== HOME_OFFICE_DESK) return fail(ERROR_FILE_NOT_FOUND);
            return output !== 0 && Mem.writeBytes(output, readProcessorPolicy(scheme)) ? 1 : fail(ERROR_INVALID_PARAMETER);
        };

        // BOOLEAN WriteProcessorPwrScheme(UINT uiID, PMACHINE_PROCESSOR_POWER_POLICY)
        this.exports["WriteProcessorPwrScheme"] = (_ctx, _mem, args) => {
            const [scheme = 0, input = 0] = args.map((a) => a >>> 0);
            if (scheme !== HOME_OFFICE_DESK) return fail(ERROR_FILE_NOT_FOUND);
            const policy = input ? Mem.readBytes(input, MACHINE_PROCESSOR_POWER_POLICY_SIZE) : null;
            if (!policy) return fail(ERROR_INVALID_PARAMETER);
            writeProcessorPolicy(scheme, policy);
            return 1;
        };
    }

    reset(): void {}
}
