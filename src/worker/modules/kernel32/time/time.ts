// Time-related functions for kernel32
// Sleep, SleepEx and the fast paths of the clocks. The rest is in winapi/kernel32/time.ts

import { type HleDispatcher, ThunkImplementation, FastPathImplementation } from '../../../core/thunking/thunk-dispatcher';
import { TimeService } from '../../../runtime/time';
import { Logger, LogCategory } from '../../../core/logger';
import { System } from '../../../core/system';
import { WAIT_BLOCKED_NO_SWITCH, WAIT_IO_COMPLETION } from '../../../core/scheduler/types';
import { deliverPendingApcs } from '../sync';
import { exports32 } from '../../../winapi/guest32';
import { TIME_EXPORTS } from '../../../winapi/kernel32/time';


export const exports: Record<string, ThunkImplementation> = {};
// @transient(diagnostics)
let lastSleepLog = 0;
// @transient(diagnostics)
let sleepCallCount = 0;
// @transient(diagnostics)
let lastSleepMs = 0;
// Sleep is the top thunk in spin-yield titles, and "how many" is useless without
// "of what": a Sleep(0) yield and a Sleep(2) block are different bugs, and the
// last-value-seen the line used to print names neither.
const sleepArgHist = { zero: 0, one: 0, two: 0, more: 0 };
// @transient(diagnostics)
let lastSleepExApcDepth = -1;
// @transient(diagnostics)
let sleepExStormUnchangedTicks = 0;
// @transient(diagnostics)
let lastSleepExStormWarnMs = 0;

/**
 * Register fast path implementations for high-frequency time functions
 */
export function registerFastPathTimeFunctions(dispatcher: HleDispatcher): void {
    if (dispatcher && typeof dispatcher.registerFastPath === 'function') {
        dispatcher.registerFastPath('kernel32', 'GetTickCount', TimeService.fastPathGetTickCount);
        dispatcher.registerFastPath('winmm', 'timeGetTime', TimeService.fastPathGetTickCount);
        dispatcher.registerFastPath('kernel32', 'QueryPerformanceCounter', TimeService.fastPathQueryPerformanceCounter);
        dispatcher.registerFastPath('kernel32', 'QueryPerformanceFrequency', TimeService.fastPathQueryPerformanceFrequency);

        // Sleep(0) fast path: skip full thunk when no context switch is needed.
        // D2 calls Sleep(0) ~600K times in 20s. When no other thread is runnable,
        // this is a pure no-op — avoid UD2 trap → JS marshal → scheduler round-trip.
        const fastPathSleep: FastPathImplementation = (esp: number, dataView: DataView): number | null => {
            const dwMilliseconds = dataView.getUint32(esp + 4, true);

            if (dwMilliseconds === 0) {
                const sched = System.getInstance().scheduler;
                if (!sched.hasOtherRunnableThreads(sched.getCurrentThreadId())) {
                    return 0; // No-op: no peer to yield to
                }
            }

            // Non-zero sleep or actual peers to yield to → full thunk
            return null;
        };
        dispatcher.registerFastPath('kernel32', 'Sleep', fastPathSleep);

        Logger.log(LogCategory.KERNEL32, 'Registered fast path for time functions');
    }
}

function initTimeFunctions(): void {
    Object.assign(exports, exports32(TIME_EXPORTS));

    exports['Sleep'] = (ctx, mem, args) => {
        const dwMilliseconds = args[0] >>> 0;
        const now = performance.now();
        sleepCallCount += 1;
        lastSleepMs = dwMilliseconds;
        if (dwMilliseconds === 0) sleepArgHist.zero++;
        else if (dwMilliseconds === 1) sleepArgHist.one++;
        else if (dwMilliseconds === 2) sleepArgHist.two++;
        else sleepArgHist.more++;
        if (now - lastSleepLog >= 1000) {
            Logger.log(
                LogCategory.KERNEL32,
                `Sleep: calls=${sleepCallCount} lastMs=${lastSleepMs} ` +
                `ms0=${sleepArgHist.zero} ms1=${sleepArgHist.one} ms2=${sleepArgHist.two} ms3+=${sleepArgHist.more}`
            );
            lastSleepLog = now;
            sleepCallCount = 0;
            sleepArgHist.zero = sleepArgHist.one = sleepArgHist.two = sleepArgHist.more = 0;
        }

        const sched = System.getInstance().scheduler;
        // Let sleepWithContext handle the runnable-thread check internally

        // Read return address from stack
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const returnAddr = view.getUint32(ctx.esp, true);
        const postReturnEsp = ctx.esp + 8;  // Sleep: 4 (ret addr) + 4 (1 arg)

        if (returnAddr < 0x100000 || returnAddr >= 0x80000000) {
            Logger.error(LogCategory.KERNEL32,
                `Sleep: BAD returnAddr=0x${returnAddr.toString(16)} ESP=0x${ctx.esp.toString(16)} — skipping block`);
            return 0;
        }

        // Cache the current thread id before sleepWithContext (which may switch threads).
        const sleepThreadId = sched.getCurrentThreadId();

        const sleepResult = sched.sleepWithContext(
            dwMilliseconds,
            returnAddr,
            postReturnEsp,
            { ecx: ctx.ecx, edx: ctx.edx, ebx: ctx.ebx, ebp: ctx.ebp, esi: ctx.esi, edi: ctx.edi, eflags: ctx.eflags }
        );
        if (dwMilliseconds === 0 && sched.hasOtherRunnableThreads(sleepThreadId)) {
            sched.requestSwitch();
        }
        if (sleepResult === WAIT_BLOCKED_NO_SWITCH) {
            return { value: 0, blockedNoSwitch: true, stackCleanup: 4 };
        }
        return 0;
    };

    exports['SleepEx'] = (ctx, mem, args) => {
        const dwMilliseconds = args[0] >>> 0;
        const bAlertable = args[1] !== 0;
        const system = System.getInstance();
        const sched = system.scheduler;
        const now = performance.now();
        sleepCallCount += 1;
        lastSleepMs = dwMilliseconds;
        if (now - lastSleepLog >= 1000) {
            const apcDepth = sched.getApcTelemetry?.().pendingApcTotal ?? 0;
            if (bAlertable && sleepCallCount >= 20000) {
                if (apcDepth === lastSleepExApcDepth) {
                    sleepExStormUnchangedTicks++;
                } else {
                    sleepExStormUnchangedTicks = 0;
                }
                if (sleepExStormUnchangedTicks >= 2 && (now - lastSleepExStormWarnMs) >= 2000) {
                    lastSleepExStormWarnMs = now;
                    Logger.warn(
                        LogCategory.KERNEL32,
                        `SleepEx storm: calls=${sleepCallCount}/s alertable=1 apcDepth=${apcDepth} (no APC progress)`
                    );
                }
            }
            lastSleepExApcDepth = apcDepth;
            Logger.log(
                LogCategory.KERNEL32,
                `SleepEx: calls=${sleepCallCount} lastMs=${lastSleepMs} alertable=${bAlertable ? 1 : 0}`
            );
            lastSleepLog = now;
            sleepCallCount = 0;
        }

        if (bAlertable) {
            const apcResult = deliverPendingApcs(ctx, 'SleepEx:APC', 8);
            if (apcResult) return apcResult;
        }

        // Use post-return context path (same model as Sleep) because SleepEx is called from thunk code.
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const returnAddr = view.getUint32(ctx.esp, true);
        const postReturnEsp = ctx.esp + 12;  // SleepEx: 4 (ret addr) + 8 (2 args)

        const sleepExResult = sched.sleepWithContext(
            dwMilliseconds,
            returnAddr,
            postReturnEsp,
            { ecx: ctx.ecx, edx: ctx.edx, ebx: ctx.ebx, ebp: ctx.ebp, esi: ctx.esi, edi: ctx.edi, eflags: ctx.eflags },
            bAlertable
        );
        if (dwMilliseconds === 0 && sched.hasOtherRunnableThreads(sched.getCurrentThreadId())) {
            sched.requestSwitch();
        }
        if (sleepExResult === WAIT_BLOCKED_NO_SWITCH) {
            return { value: 0, blockedNoSwitch: true, stackCleanup: 8 };
        }
        if (sleepExResult === WAIT_IO_COMPLETION) {
            return WAIT_IO_COMPLETION;
        }
        return 0;
    };

}

initTimeFunctions();
