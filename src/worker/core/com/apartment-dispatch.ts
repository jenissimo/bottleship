import type { Process } from "../process";
import { comApartments } from "./apartment";
import { System } from "../system";
import { hypercallDataManager } from "../cpu/hypercall-data";
import { Mem } from "../memory/mem-accessor";
import { ThreadState } from "../scheduler/types";
import { writeGuestCode } from "../memory/guest-code";
import { resolveHleExportAddress } from "../thunking/export-resolver";
import { runGuestRoutine, type GuestRoutine } from "../thunking/guest-routine";
import type { ThunkResult, X86Context } from "../thunking/thunk-dispatcher";

export const RPC_E_DISCONNECTED = 0x80010108;
const E_FAIL = 0x80004005;

type MessageRetrieval = "GetMessageW" | "PeekMessageW";

interface ApartmentRequest {
    routine: GuestRoutine;
    settle(value: number): void;
}

class ApartmentDispatch {
    private readonly waiting = new Map<number, ApartmentRequest[]>();
    private readonly active = new Map<number, Set<ApartmentRequest>>();
    private readonly reentry = new Map<MessageRetrieval, number>();

    constructor(private readonly process: Process) {
        process.onReset(() => this.reset());
    }

    reset(): void {
        for (const tid of this.waiting.keys()) this.disconnect(tid);
        for (const tid of this.active.keys()) this.disconnect(tid);
        this.reentry.clear();
    }

    get busy(): boolean {
        return this.waiting.size !== 0 || this.active.size !== 0;
    }

    waiters(tid?: number): boolean {
        return tid === undefined ? this.waiting.size !== 0 : this.waiting.has(tid);
    }

    send(tid: number, create: () => GuestRoutine): Promise<number> {
        const system = System.getInstance();
        const thread = system.scheduler.getThreadStateById(tid);
        if (!comApartments.model(tid) || !thread || thread.state === ThreadState.TERMINATED) {
            return Promise.resolve(RPC_E_DISCONNECTED);
        }
        return new Promise(resolve => {
            let queue = this.waiting.get(tid);
            if (!queue) this.waiting.set(tid, queue = []);
            queue.push({ routine: create(), settle: resolve });
            // The empty-queue WASM fast path must still enter JS for nonqueued COM calls.
            hypercallDataManager.updateMessageQueueFlag(true);
            system.scheduler.wakeMessageWaiters(tid);
            system.scheduler.wakeEarlyFromIdleYield();
        });
    }

    disconnect(tid: number): void {
        const waiting = this.waiting.get(tid) ?? [];
        this.waiting.delete(tid);
        const running = this.active.get(tid);
        this.active.delete(tid);
        for (const request of waiting) request.settle(RPC_E_DISCONNECTED);
        for (const request of running ?? []) request.settle(RPC_E_DISCONNECTED);
    }

    private *run(tid: number, request: ApartmentRequest): GuestRoutine {
        let active = this.active.get(tid);
        if (!active) this.active.set(tid, active = new Set());
        active.add(request);
        let result = E_FAIL;
        try {
            result = comApartments.model(tid) ? yield* request.routine : RPC_E_DISCONNECTED;
        } finally {
            active.delete(request);
            if (this.active.get(tid) === active && active.size === 0) this.active.delete(tid);
            request.settle(result);
        }
        return 0;
    }

    pump(
        tid: number, ctx: X86Context, mem: Uint8Array, name: MessageRetrieval, stackCleanup: number, caller?: number,
    ): ThunkResult | null {
        const queue = this.waiting.get(tid);
        if (!queue?.length) return null;
        const request = queue.shift()!;
        if (!queue.length) {
            this.waiting.delete(tid);
            hypercallDataManager.updateMessageQueueFlag(System.getInstance().windowManager.hasMessages());
        }
        let retry = this.reentry.get(name);
        if (!retry) {
            const target = resolveHleExportAddress(this.process.dispatcher, "user32", name);
            try {
                retry = target ? this.process.memory.alloc(5, "THUNK_DATA", "rx") : 0;
            } catch {
                retry = 0;
            }
            if (!retry) {
                request.settle(E_FAIL);
                return null;
            }
            const code = new Uint8Array(5);
            code[0] = 0xe9; // JMP rel32; the original API and return address are still on the stack.
            new DataView(code.buffer).setInt32(1, target - retry - 5, true);
            writeGuestCode(this.process.getCurrentMemory(), code, retry);
            this.reentry.set(name, retry);
            mem = this.process.getCurrentMemory();
        }
        if (caller !== undefined && !Mem.writeUint32(ctx.esp, caller)) {
            request.settle(E_FAIL);
            return null;
        }
        const result = runGuestRoutine(ctx, mem, this.run(tid, request), stackCleanup, "COM apartment dispatch", retry);
        if (typeof result === "number") {
            request.settle(E_FAIL);
            return null;
        }
        return result;
    }
}

// @participant(ole32)
const dispatchers = new WeakMap<Process, ApartmentDispatch>();

export function callApartment(process: Process, tid: number, routine: () => GuestRoutine): Promise<number> {
    let dispatch = dispatchers.get(process);
    if (!dispatch) {
        dispatch = new ApartmentDispatch(process);
        dispatchers.set(process, dispatch);
    }
    return dispatch.send(tid, routine);
}

export function resetApartmentDispatch(process: Process): void {
    dispatchers.get(process)?.reset();
}

export function hasLiveApartmentDispatch(process: Process): boolean {
    return dispatchers.get(process)?.busy ?? false;
}

export function disconnectApartment(process: Process | null, tid: number): void {
    if (process) dispatchers.get(process)?.disconnect(tid);
}

export function hasApartmentCalls(process: Process | null, tid?: number): boolean {
    return process !== null && (dispatchers.get(process)?.waiters(tid) ?? false);
}

export function pumpApartmentCalls(
    process: Process | null, tid: number, ctx: X86Context, mem: Uint8Array,
    name: MessageRetrieval, cleanup: number, caller?: number,
): ThunkResult | null {
    return process ? dispatchers.get(process)?.pump(tid, ctx, mem, name, cleanup, caller) ?? null : null;
}
