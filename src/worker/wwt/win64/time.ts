import { TimeService } from "../../runtime/time";
import type { Win64Call, Win64Handler } from "./abi";
import type { Win64Machine } from "./machine";
import { WRITE } from "./memory";

const UNIX_EPOCH_MS = 11_644_473_600_000n;
const TICKS_PER_MS = 10_000n;
const INVALID_PARAMETER = 87;

function elapsedMs(): number {
    const clock = TimeService.getInstance();
    // The i386 instruction clock does not advance while its CPU is parked.
    return clock.getMode() === "manual" ? clock.nowMs() : clock.wallMs();
}

export function win64FileTime(): bigint {
    return (BigInt(Math.trunc(TimeService.getInstance().nowUnixMs())) + UNIX_EPOCH_MS) * TICKS_PER_MS;
}

function writeSystemTime(call: Win64Call, address: bigint, date: Date, local: boolean): void {
    const output = call.memory.view(address, 16, WRITE);
    output.setUint16(0, local ? date.getFullYear() : date.getUTCFullYear(), true);
    output.setUint16(2, 1 + (local ? date.getMonth() : date.getUTCMonth()), true);
    output.setUint16(4, local ? date.getDay() : date.getUTCDay(), true);
    output.setUint16(6, local ? date.getDate() : date.getUTCDate(), true);
    output.setUint16(8, local ? date.getHours() : date.getUTCHours(), true);
    output.setUint16(10, local ? date.getMinutes() : date.getUTCMinutes(), true);
    output.setUint16(12, local ? date.getSeconds() : date.getUTCSeconds(), true);
    output.setUint16(14, local ? date.getMilliseconds() : date.getUTCMilliseconds(), true);
}

function invalidDate(call: Win64Call): number {
    call.memory.set32(call.teb + 0x68n, INVALID_PARAMETER);
    return 0;
}

function systemTimeToFileTime(call: Win64Call): number {
    const input = call.memory.view(call.arg(0), 16);
    const year = input.getUint16(0, true), month = input.getUint16(2, true), day = input.getUint16(6, true);
    const hour = input.getUint16(8, true), minute = input.getUint16(10, true);
    const second = input.getUint16(12, true), ms = input.getUint16(14, true);
    if (year < 1601 || year > 30827 || !month || month > 12 || !day || day > 31 ||
        hour > 23 || minute > 59 || second > 59 || ms > 999) return invalidDate(call);
    // Date.UTC normalizes invalid month lengths. SYSTEMTIME ignores wDayOfWeek, but rejects overflow.
    const instant = Date.UTC(year, month - 1, day, hour, minute, second, ms);
    if (new Date(instant).getUTCDate() !== day) return invalidDate(call);
    call.memory.set64(call.arg(1), (BigInt(instant) + UNIX_EPOCH_MS) * TICKS_PER_MS);
    return 1;
}

function fileTimeToSystemTime(call: Win64Call): number {
    const ticks = call.memory.u64(call.arg(0));
    if (ticks >= 1n << 63n) return invalidDate(call);
    writeSystemTime(call, call.arg(1), new Date(Number(ticks / TICKS_PER_MS - UNIX_EPOCH_MS)), false);
    return 1;
}

export function installWin64Time(machine: Win64Machine): void {
    const kernel = (name: string, fn: Win64Handler) => machine.imports.define("kernel32.dll", name, fn);
    const now = () => new Date(TimeService.getInstance().nowUnixMs());
    const uptime = () => Math.floor(elapsedMs() + TimeService.GUEST_BOOT_UPTIME_MS);
    kernel("GetSystemTime", c => writeSystemTime(c, c.arg(0), now(), false));
    kernel("GetLocalTime", c => writeSystemTime(c, c.arg(0), now(), true));
    kernel("GetSystemTimeAsFileTime", c => c.memory.set64(c.arg(0), win64FileTime()));
    kernel("SystemTimeToFileTime", systemTimeToFileTime);
    kernel("FileTimeToSystemTime", fileTimeToSystemTime);
    kernel("QueryPerformanceCounter", c => {
        c.memory.set64(c.arg(0), BigInt(Math.floor(elapsedMs() * 1000)));
        return 1;
    });
    kernel("QueryPerformanceFrequency", c => {
        c.memory.set64(c.arg(0), 1_000_000n);
        return 1;
    });
    kernel("GetTickCount", () => uptime() >>> 0);
    kernel("GetTickCount64", () => BigInt(uptime()));
    machine.imports.define("winmm.dll", "timeGetTime", () => uptime() >>> 0);
}
