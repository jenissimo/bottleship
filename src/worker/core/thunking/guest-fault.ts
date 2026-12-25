import {System} from "../system";
import {getCPU} from "./thunk-utils";
import type {ThunkResult} from "./thunk-dispatcher";

const STATUS_ACCESS_VIOLATION = 0xc0000005;

function endUnhandled(code: number): ThunkResult {
    const system = System.getInstance();
    system.isExiting = true;
    system.scheduler.exitThread(code);
    return {value: 0, terminated: true};
}

/** Use only where the native API lets an application buffer fault escape to SEH.
 * The caller publishes any native-observed partial output before dispatching.
 */
export function raiseGuestAccessViolation(
    ctx: {esp: number}, mem: Uint8Array, badAddress: number,
    access: "r" | "w", cleanupBytes: number,
): ThunkResult {
    const process = System.getInstance().process, cpu = getCPU(process?.v86);
    return (cpu && process?.dispatcher?.setupGuestAccessViolationDispatch(
        cpu, mem, ctx.esp, badAddress, access === "w", cleanupBytes,
    )) || endUnhandled(STATUS_ACCESS_VIOLATION);
}

/** A processor exception without parameters that the native function would have caused, such as a division by zero. */
export function raiseGuestException(
    ctx: {esp: number}, mem: Uint8Array, code: number, cleanupBytes: number,
): ThunkResult {
    const process = System.getInstance().process, cpu = getCPU(process?.v86);
    return (cpu && process?.dispatcher?.setupCxxExceptionX86Dispatch(
        cpu, mem, ctx.esp, code, 0, 0, 0, cleanupBytes,
    )) || endUnhandled(code);
}