import { CPU_VIEW_OFFSETS } from "../../core/cpu/cpu-views";
import { hypercallDataManager } from "../../core/cpu/hypercall-data";
import { eventSlotForKernelHandle, KERNEL_EVENT_HANDLE_BASE } from "../../core/cpu/hypercall-event-mirror";
import { setGuestStubLock } from "../../core/guest-stub-lock";
import { chaoticWait, processorChaos } from "../../core/scheduler/processor-chaos";
import type { AwayLoad, SecondProcessor } from "../../core/scheduler/second-processor";
import { TEB_OFFSETS } from "../../core/teb-manager";
import { TimeService } from "../../runtime/time";
import { allocateHandlerConfig, type WwtHypercall } from "../hypercall";
import type { HeatCpu } from "../heat-sampler";
import type { BottleShipMachine, LinkedCode } from "../machine";
import * as P from "./protocol";
import { processorWaker, StubLock } from "./stub-lock";

const MAIN = 1, SECOND = 2;
const PAGE = 4096;
const TRANSFER_BYTES = 1 << 20;
/** More than a large game links, so that the other worker's table seldom has to follow. */
const TABLE_LENGTH = 1 << 18;
const STOP_TIMEOUT_MS = 5000;
/** Looks for a request this many times before it sleeps. */
const REQUEST_SPINS = 2000;

/**
 * Native handlers (hypercall.rs) that need only the thread's registers, its TEB and guest memory, the
 * clock, or, under the lock, the heap slab and the mirrors of the kernel objects. The others share state
 * with the scheduler or change it, and stay with the main worker.
 */
// @transient(constant set)
const LOCAL_HANDLERS = new Set([
    1, 3, 4, 5, 6,                                              // clock, last error
    17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30,     // math
    31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45,
    51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62,             // memory and strings
    63, 120,                                                    // Sleep(0), SwitchToThread
    64, 86,                                                     // TLS
    70, 71,                                                     // HeapAlloc, HeapFree
    72, 80, 81,                                                 // SetEvent, ReleaseMutex, WaitForSingleObject
    66, 67, 68, 73, 74, 75, 76, 77, 78, 79, 84, 85, 87, 88, 89, 90, 91, 92, 93, 94,
]);
/** The hypercall page (hypercall-data.ts): its dispatch tables as start and length, and fields by their offsets. */
const DISPATCH_TABLES = [[0x100, 0x1000], [0x4000, 0xf000]];
const ENABLED = 0x08, LAST_ERROR = 0x24, TEB_BASE = 0x28, MIPS_ESTIMATE = 0x30, CURRENT_THREAD_ID = 0x34, HAS_RUNNABLE_PEERS = 0x9c,
    TLS_ALLOCATED = 0xb8, TLS_SLOTS = 64, EVENT_STARVATION_LIMIT = 0x1c4c, STUB_LOCK = 0x1c58, STUB_LOCK_OWNER = 0x1c5c,
    OBJECTS_PAGE = 0x1c60, OBJECT_CHANGES = 0x1c68, WAITS_FOR = 0x1c6c;

interface SharedCode extends Omit<LinkedCode, "wasm"> {
    /** What goes through the transfer buffer, until it does. */
    wasm?: Uint8Array;
    locked: boolean;
    /** Never sent. */
    home: boolean;
    sent: boolean;
}

interface Range { start: number; end: number }

function intersects(ranges: Uint32Array | number[], others: readonly Range[]): boolean {
    return others.some(({ start, end }) => {
        for (let i = 0; i < ranges.length; i += 2) if (ranges[i] < end && ranges[i + 1] > start) return true;
        return false;
    });
}

/** What the client needs of the main CPU. */
export interface ProcessorHost {
    /** The compatibility registers that the host functions use. */
    readonly hostState: { address: number; bytes: number };
    /** The host's registers from those of a translated CPU, and back. */
    publish(cpu: number, eip: number): void;
    apply(cpu: number): void;
    /** A guest thread runs in the other worker now. */
    started(): void;
}

/** The main worker's end of a processor in another worker. */
export class GuestProcessorClient implements SecondProcessor {
    readonly lock: StubLock;
    private readonly ints: Int32Array;
    private readonly bytes: Uint8Array;
    private readonly times: Float64Array;
    private readonly control: number;
    private readonly transfer: number;
    private readonly page: number;
    /** The other worker's copy of the compatibility registers, for its native handlers. */
    private readonly hostState: number;
    private readonly savedRegisters: Uint8Array;
    private readonly layout: P.ProcessorStart;
    /** Until a thread is chosen for the processor there is none: many games never keep two busy. */
    private worker?: Worker;
    private readonly wakeProcessors: (changes: number) => void;
    private readonly code: SharedCode[] = [];
    /** Translations that the other worker still has, though they are gone for good. */
    private readonly released: SharedCode[] = [];
    private readonly lockedRanges: Range[] = [];
    private readonly homeRanges: Range[] = [];
    private failure?: Error;
    private ready = false;
    /** The other worker is inside a run, where it sees an answer and no message. */
    private inGuest = false;
    private occupied = false;
    private wanted = false;
    /** Code was dropped that its frames may go on in. */
    private stale = false;
    private unwind = false;
    /** The code that asked for a look at written pages is still as it was, and goes on where it is. */
    private unchanged = false;
    /** The table slot that answers a miss, 0 for none. */
    private slot = 0;
    private threadId = 0;
    private teb = 0;
    private loads = new Map<number, AwayLoad>();
    /** Up to when, on the guest's clock, the load has the thread's time, and how long the processor had slept then. */
    private countedUntil = 0;
    private sleptUntil = 0;
    private dispatchVersion = -1;
    private readonly chaos = processorChaos();

    /** `cpu`: its registers. `mainPreemptAt`: the word that makes the main CPU look for requests. */
    constructor(private readonly machine: BottleShipMachine, private readonly host: ProcessorHost,
        private readonly hypercall: WwtHypercall, private readonly cpu: number, mainPreemptAt: number) {
        const { memory } = machine;
        this.ints = new Int32Array(memory.buffer);
        this.bytes = new Uint8Array(memory.buffer);
        this.wakeProcessors = processorWaker(memory);
        const control = machine.nativeAlloc(P.CONTROL_BYTES, 128);
        this.control = control >>> 2;
        this.times = new Float64Array(memory.buffer, control, P.CONTROL_BYTES / 8);
        this.transfer = machine.nativeAlloc(TRANSFER_BYTES, 64);
        const lock = machine.nativeAlloc(64, 64);
        this.lock = new StubLock(memory, lock, MAIN);
        setGuestStubLock(this.lock);
        const { pageBytes, stackBytes, pageAddress } = hypercall;
        this.ints[(pageAddress + STUB_LOCK_OWNER) >>> 2] = MAIN;
        this.ints[(pageAddress + STUB_LOCK) >>> 2] = lock;
        this.page = machine.nativeAlloc(pageBytes, 64);
        const stack = machine.nativeAlloc(stackBytes, 64);
        this.hostState = machine.nativeAlloc(PAGE, PAGE);
        const hypercallConfig = allocateHandlerConfig(machine, this.page, this.hostState, undefined);
        this.savedRegisters = new Uint8Array(host.hostState.bytes);

        this.ints[this.control + P.TABLE_LENGTH] = Math.max(TABLE_LENGTH, machine.table.length);
        machine.onLink = code => this.share(code);
        machine.onUnlink = () => this.dropFrames();
        machine.onRelease = firstSlot => this.forget(firstSlot);
        machine.onTableGrowth = () => this.growTable();

        this.layout = { ...machine.processorLayout(), hypercall: hypercall.module, lockOwner: SECOND, control, cpu,
            mainPreemptAt, transfer: this.transfer, lock, hypercallConfig, hypercallPage: this.page,
            hypercallStackTop: stack + stackBytes, hostState: this.hostState, bootUptimeMs: TimeService.GUEST_BOOT_UPTIME_MS,
            tebThreadId: TEB_OFFSETS.clientIdThread, chaos: this.chaos };
    }

    prepare(): boolean {
        if (!this.worker) {
            this.worker = new Worker(new URL("./guest-processor.worker.ts", import.meta.url), { type: "module" });
            this.worker.onmessage = () => { this.ready = true; };
            this.worker.onerror = event => { this.failure = new Error(event.message || "The second guest processor failed"); };
            this.worker.postMessage({ start: this.layout } satisfies P.ProcessorMessage);
            this.postImages();
        }
        return this.ready;
    }

    /** Whether a thread was ever chosen for the processor. */
    get used(): boolean { return this.worker !== undefined; }
    get idle(): boolean { return this.ready && !this.occupied; }
    get calling(): boolean { return this.occupied && Atomics.load(this.ints, this.control + P.STATE) !== P.RUNNING; }
    get signalled(): boolean { return Atomics.load(this.ints, this.control + P.SIGNALLED) !== 0; }
    /** Whether a guest thread is there, so that the guest's clock has to go on without the main CPU. */
    get busy(): boolean { return this.occupied; }

    get heatCpu(): HeatCpu {
        const word = (index: number) => (this.control + index) * 4, { GPR, EIP } = this.machine.abi.cpu;
        return { esp: this.cpu + GPR + 16, eip: this.cpu + EIP,
            runs: [[word(P.IN_GUEST), 1], [word(P.STATE), P.RUNNING], [word(2 * P.ASLEEP_SINCE), 0], [word(2 * P.ASLEEP_SINCE + 1), 0]] };
    }

    clearRanges(): void { this.lockedRanges.length = this.homeRanges.length = 0; }
    addLockedRange(start: number, end: number): void { this.lockedRanges.push({ start, end }); }
    addHomeRange(start: number, end: number): void { this.homeRanges.push({ start, end }); }

    setContendedEnter(trap: number, retry: number): void {
        this.ints[this.control + P.ENTER_TRAP] = trap;
        this.ints[this.control + P.ENTER_RETRY] = retry;
    }

    isContendedEnter(pc: number): boolean { return pc === this.ints[this.control + P.ENTER_TRAP]; }

    /** For the main CPU at that trap: where to go on if the owner has left meanwhile, else 0. */
    enterAgain(section: number): number {
        const { ints, control } = this;
        const free = P.waitForSection(ints, section, owner => this.occupied && owner === this.threadId, () => this.calling);
        return free ? ints[control + P.ENTER_RETRY] : 0;
    }

    canRun(eip: number): boolean {
        if (intersects([eip, eip + 1], this.homeRanges)) return false;
        const slot = this.machine.lookup(eip);
        return slot <= 1 || !this.findCode(slot)?.home;
    }

    dispose(): void {
        this.worker?.terminate();
        this.ints[(this.hypercall.pageAddress + STUB_LOCK) >>> 2] = 0;
        setGuestStubLock(null);
    }

    saveRegisters(): void {
        const { address, bytes } = this.host.hostState;
        this.savedRegisters.set(this.bytes.subarray(address, address + bytes));
    }

    restoreRegisters(): void {
        const { address } = this.host.hostState, counter = (address + CPU_VIEW_OFFSETS.instructionCounter) >>> 2;
        // It only counts up: the guest's clocks go by it.
        const retired = this.ints[counter];
        this.bytes.set(this.savedRegisters, address);
        this.ints[counter] = retired;
    }

    takeSignals(): number[] {
        if (this.chaos) chaoticWait();
        const { ints, control } = this, handles: number[] = [];
        Atomics.store(ints, control + P.SIGNALLED, 0);
        for (let word = 0; word < P.SIGNAL_WORDS; word++) {
            if (ints[control + P.SIGNALS + word] === 0) continue;
            for (let bits = Atomics.exchange(ints, control + P.SIGNALS + word, 0) >>> 0; bits; bits &= bits - 1) {
                handles.push(KERNEL_EVENT_HANDLE_BASE + 4 * (32 * word + 31 - Math.clz32(bits & -bits)));
            }
        }
        return handles;
    }

    waitsFor(handle: number): boolean {
        const slot = eventSlotForKernelHandle(handle);
        return this.occupied && slot !== null && this.ints[(this.page + WAITS_FOR) >>> 2] === slot + 1;
    }

    /** Adds what the thread did until then. */
    private count(until: number): void {
        const { times } = this, since = times[P.ASLEEP_SINCE], slept = times[P.SLEPT] + (since ? Math.max(0, until - since) : 0);
        this.loadOf(this.threadId).ms += Math.max(0, until - this.countedUntil - (slept - this.sleptUntil));
        this.countedUntil = until;
        this.sleptUntil = slept;
    }

    private loadOf(threadId: number): AwayLoad {
        let load = this.loads.get(threadId);
        if (!load) this.loads.set(threadId, load = { ms: 0, calls: 0 });
        return load;
    }

    takeLoads(): Map<number, AwayLoad> {
        if (this.occupied && !this.calling) this.count(TimeService.getInstance().nowMs());
        const { loads } = this;
        this.loads = new Map();
        return loads;
    }

    setShared(shared: boolean): void { Atomics.store(this.ints, this.control + P.SHARED, Number(shared)); }

    setWanted(wanted: boolean): void {
        this.wanted = wanted;
        this.ints[(this.page + HAS_RUNNABLE_PEERS) >>> 2] = Number(wanted);
    }

    start(eip: number, threadId: number): void {
        const { ints, cpu } = this, { FPU_I64_VALID, FS_BASE } = this.machine.abi.cpu;
        const { address, bytes } = this.host.hostState;
        this.bytes[cpu + FPU_I64_VALID] = 0;
        this.host.apply(cpu);
        this.bytes.copyWithin(this.hostState, address, address + bytes);
        this.teb = ints[(cpu + FS_BASE) >>> 2] >>> 0;
        this.threadId = threadId;
        this.updateHostCalls();
        this.occupied = true;
        this.host.started();
        this.slot = 0;
        this.unchanged = false;
        // Frames that asked whether to go on keep their registers in locals, and those are not this thread's.
        if (this.inGuest) this.goOn(eip, ints[this.control + P.KIND] === P.CALL_PREEMPT);
        else this.post(eip);
    }

    serve(): number {
        if (this.chaos) chaoticWait();
        const { ints, control, machine, cpu } = this;
        const a = ints[control + P.ARG_A] >>> 0, b = ints[control + P.ARG_B] >>> 0;
        this.count(this.times[P.CALLED_AT]);
        this.loadOf(this.threadId).calls++;
        this.unwind = false;
        this.slot = 0;
        this.unchanged = false;
        // The thread has seen a later time than the main CPU's clocks may still show.
        this.hypercall.expireClock();
        switch (ints[control + P.KIND]) {
            case P.CALL_FAULT: {
                const next = machine.remoteFault(cpu, a, b, ints[control + P.ARG_C] >>> 0);
                this.unchanged = next === 0 && a === machine.abi.fault.SMC_RESUME;
                return this.moved(next, b);
            }
            case P.CALL_PREEMPT: return this.moved(machine.remotePreempt(cpu, a), a);
            case P.CALL_TRAP: {
                const fault = this.trapFault(a, b, ints[control + P.ARG_C]);
                ints[(cpu + machine.abi.cpu.EIP) >>> 2] = fault.eip;
                return this.moved(machine.remoteFault(cpu, fault.code, fault.eip, fault.address), fault.eip);
            }
            case P.CALL_MISS: {
                const known = machine.lookup(a);
                const slot = known > 1 ? known : machine.remoteMiss(cpu, a);
                if (slot <= 1) return this.moved(ints[(cpu + machine.abi.cpu.EIP) >>> 2] >>> 0, a);
                this.slot = slot;
                return a;
            }
            default:
                this.host.publish(cpu, ints[(cpu + machine.abi.cpu.EIP) >>> 2] >>> 0);
                throw new Error(`Second guest processor: ${this.message()}`);
        }
    }

    resume(eip: number): void {
        const { ints, control, machine } = this, code = this.slot ? this.findCode(this.slot) : undefined;
        this.updateHostCalls();
        if (code && !code.sent) {
            const { wasm, firstSlot } = code;
            if (!wasm || wasm.length > TRANSFER_BYTES) return this.sendImages(eip);
            code.sent = true;
            this.bytes.set(wasm, this.transfer);
            ints[control + P.MODULE_FIRST] = firstSlot;
            ints[control + P.MODULE_BYTES] = wasm.length;
            ints[control + P.MODULE_LOCKED] = code.locked ? code.slotCount : 0;
            // The other worker has them now.
            code.wasm = undefined;
        }
        this.goOn(eip, this.unwind);
    }

    load(eip: number): void {
        this.occupied = false;
        this.host.publish(this.cpu, eip);
    }

    release(): void { this.occupied = false; }

    stop(): number {
        this.waitForStop();
        const { ints, control } = this, a = ints[control + P.ARG_A] >>> 0, b = ints[control + P.ARG_B] >>> 0;
        this.machine.remotePreempt(this.cpu, a);
        switch (ints[control + P.KIND]) {
            case P.CALL_FAULT: return b;
            case P.CALL_TRAP: return this.trapFault(a, b, ints[control + P.ARG_C]).eip;
            case P.CALL_FAILED: throw new Error(`Second guest processor: ${this.message()}`);
            default: return a;
        }
    }

    wait(ms: number): boolean {
        const { ints, control } = this;
        if (this.failure) throw this.failure;
        const seen = Atomics.load(ints, control + P.DOORBELL);
        for (let i = 0; i < REQUEST_SPINS; i++) if (this.calling || this.signalled) return true;
        Atomics.store(ints, control + P.LISTENING, 1);
        if (!this.calling && !this.signalled) Atomics.wait(ints, control + P.DOORBELL, seen, ms);
        Atomics.store(ints, control + P.LISTENING, 0);
        return this.calling || this.signalled;
    }

    private waitForStop(): void {
        const deadline = performance.now() + STOP_TIMEOUT_MS;
        // It may be waiting for the lock.
        const locked = this.lock.held;
        this.lock.release();
        Atomics.store(this.ints, (this.cpu + this.machine.abi.cpu.PREEMPT_AT) >>> 2, P.DUE);
        this.wakeProcessors(this.hypercall.pageAddress + OBJECT_CHANGES);
        while (!this.calling) {
            this.wait(1);
            if (performance.now() > deadline) throw new Error("The second guest processor does not stop");
        }
        if (locked) this.lock.acquire();
    }

    /** `next`: where the host functions sent the thread, 0 for on from `eip`. */
    private moved(next: number, eip: number): number {
        const restart = this.machine.remoteRestart;
        if (restart === undefined) return next || eip;
        this.unwind = true;
        return restart;
    }

    /** Answers the call. Translated frames compare the address with the one they expect, unless their code is gone. */
    private goOn(eip: number, unwind: boolean): void {
        const { ints, control, machine } = this, kind = ints[control + P.KIND];
        unwind ||= this.stale || (kind === P.CALL_PREEMPT && eip !== ints[control + P.ARG_A] >>> 0);
        ints[control + P.NEXT] = eip;
        const address = unwind ? machine.yieldAddress : eip;
        if (kind === P.CALL_PREEMPT) {
            ints[control + P.RESULT] = Number(unwind);
        } else if (kind === P.CALL_MISS) {
            // Slot 1 returns the address in the registers.
            ints[control + P.RESULT] = unwind ? 1 : this.slot || 1;
            ints[(this.cpu + machine.abi.cpu.EIP) >>> 2] = address;
        } else {
            ints[control + P.RESULT] = this.unchanged && !unwind ? 0 : address;
        }
        this.setRunning();
    }

    private setRunning(): void {
        const { ints, control } = this;
        const time = TimeService.getInstance();
        this.stale = false;
        this.passReleases();
        this.times[P.ANSWERED_AT] = this.countedUntil = time.nowMs();
        ints[control + P.CLOCK_SETTING] = time.settings;
        this.times[P.TICK_ORIGIN] = time.fromPerformanceNow(this.machine.wallClock!.origin);
        this.sleptUntil = this.times[P.SLEPT];
        if (this.chaos) chaoticWait();
        Atomics.store(ints, (this.cpu + this.machine.abi.cpu.PREEMPT_AT) >>> 2, P.NEVER);
        if (Atomics.exchange(ints, control + P.STATE, P.RUNNING) === P.ASLEEP) Atomics.notify(ints, control + P.STATE);
    }

    private post(eip: number): void {
        this.setRunning();
        this.inGuest = true;
        this.worker!.postMessage({ run: eip } satisfies P.ProcessorMessage);
    }

    private sendImages(eip: number): void {
        this.goOn(0, true);
        this.postImages();
        this.post(eip);
    }

    /** PE images, and what was translated before there was a worker, go as messages, which it reads only outside the guest. */
    private postImages(): void {
        const images: P.ProcessorImage[] = [];
        for (const code of this.code) {
            if (code.sent || code.home || (code.wasm && code.wasm.length <= TRANSFER_BYTES)) continue;
            code.sent = true;
            code.wasm = undefined;
            const { module, firstSlot, slotCount } = code;
            images.push({ module, firstSlot, slotCount, lockedSlots: code.locked ? slotCount : 0 });
        }
        this.worker!.postMessage({ images } satisfies P.ProcessorMessage);
    }

    private share(code: LinkedCode): void {
        const { ranges, firstSlot, slotCount } = code, { table } = this.machine;
        const locked = !!ranges && intersects(ranges, this.lockedRanges);
        if (locked) for (let slot = firstSlot; slot < firstSlot + slotCount; slot++) {
            table.set(slot, this.lock.wrap(table.get(slot) as (cpu: number) => number));
        }
        const home = !!ranges && intersects(ranges, this.homeRanges);
        this.code.push({ ...code, wasm: home || !this.worker ? undefined : code.wasm, locked, home, sent: false });
    }

    private findCode(slot: number): SharedCode | undefined {
        const code = this.code[this.indexOf(slot)];
        return code && slot < code.firstSlot + code.slotCount ? code : undefined;
    }

    /** Where the last translation is that starts at the slot or before it. */
    private indexOf(slot: number): number {
        let low = 0, high = this.code.length - 1;
        while (low < high) {
            const middle = (low + high + 1) >>> 1;
            if (this.code[middle].firstSlot <= slot) low = middle; else high = middle - 1;
        }
        return low;
    }

    private forget(firstSlot: number): void {
        const at = this.indexOf(firstSlot), code = this.code[at];
        if (code?.firstSlot !== firstSlot) return;
        this.code.splice(at, 1);
        if (code.sent) this.released.push(code);
    }

    /** The other worker reads the list when it goes on, which can be after the next answer. */
    private passReleases(): void {
        const { ints, control, released } = this;
        if (!released.length || Atomics.load(ints, control + P.RELEASED)) return;
        const count = Math.min(released.length, P.RELEASE_LIMIT);
        for (let i = 0; i < count; i++) {
            const { firstSlot, slotCount } = released.pop()!;
            ints[control + P.RELEASES + 2 * i] = firstSlot;
            ints[control + P.RELEASES + 2 * i + 1] = slotCount;
        }
        Atomics.store(ints, control + P.RELEASED, count);
    }

    private dropFrames(): void {
        this.stale = true;
        if (this.occupied && !this.calling) Atomics.store(this.ints, (this.cpu + this.machine.abi.cpu.PREEMPT_AT) >>> 2, P.DUE);
    }

    /** Its table has to have a slot before its thread can find it. */
    private growTable(): void {
        if (this.occupied) this.waitForStop();
        const length = this.control + P.TABLE_LENGTH;
        this.ints[length] = Math.max(this.ints[length], this.machine.table.length);
    }

    private updateHostCalls(): void {
        const { bytes, ints, page } = this, main = this.hypercall.pageAddress;
        if (this.dispatchVersion !== hypercallDataManager.dispatchVersion) {
            this.dispatchVersion = hypercallDataManager.dispatchVersion;
            bytes.copyWithin(page, main, main + this.hypercall.pageBytes);
            ints[(page + STUB_LOCK_OWNER) >>> 2] = SECOND;
            ints[(page + OBJECTS_PAGE) >>> 2] = main;
            // The scheduler hears of no SetEvent there anyway.
            ints[(page + EVENT_STARVATION_LIMIT) >>> 2] = 0;
            for (const [from, length] of DISPATCH_TABLES) {
                for (let at = page + from; at < page + from + length; at++) if (!LOCAL_HANDLERS.has(bytes[at])) bytes[at] = 0;
            }
        }
        ints[(page + CURRENT_THREAD_ID) >>> 2] = this.threadId;
        ints[(page + TEB_BASE) >>> 2] = this.teb;
        ints[(page + LAST_ERROR) >>> 2] = ints[(this.teb + TEB_OFFSETS.lastError) >>> 2];
        // The threads of the main CPU cannot run there: Sleep(0) and SwitchToThread do not give way to them.
        ints[(page + HAS_RUNNABLE_PEERS) >>> 2] = Number(this.wanted);
        ints[(page + ENABLED) >>> 2] = ints[(main + ENABLED) >>> 2];
        ints[(page + MIPS_ESTIMATE) >>> 2] = ints[(main + MIPS_ESTIMATE) >>> 2];
        bytes.copyWithin(page + TLS_ALLOCATED, main + TLS_ALLOCATED, main + TLS_ALLOCATED + TLS_SLOTS);
    }

    private trapFault(entry: number, offset: number, index: number) {
        const fault = this.machine.trapFault(this.cpu, { entry, offset, index });
        if (!fault) throw new Error(`Second guest processor: unknown trap in x86_${entry.toString(16)} at 0x${offset.toString(16)}`);
        return fault;
    }

    private message(): string {
        const length = this.ints[this.control + P.ARG_A];
        return new TextDecoder().decode(this.bytes.slice(this.transfer, this.transfer + length));
    }
}
