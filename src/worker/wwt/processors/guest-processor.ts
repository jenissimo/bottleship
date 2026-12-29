import { CPU_VIEW_OFFSETS } from "../../core/cpu/cpu-views";
import { chaoticHandlers, chaoticWait } from "../../core/scheduler/processor-chaos";
import { crtMath } from "../../modules/crt-math-functions";
import { locateTrap } from "../traps";
import { publishWwtWallTick } from "../wall-clock-tick";
import { x87Math } from "../x87-math";
import * as P from "./protocol";
import { lockWaiter, processorWaker, StubLock } from "./stub-lock";

type WasmFn = (...args: number[]) => number;

/** Looks at the answer this many times before it sleeps: waking a thread costs more than most calls. */
const ANSWER_SPINS = 2000;
/** A thread that yields again within this many milliseconds only waits. */
const WAITING_YIELD_MS = 0.05;
/** Fields of the hypercall page (hypercall-data.ts). */
const TICK_COUNT = 0x10, PERF_COUNTER = 0x14, INSN_AT_TIME_UPDATE = 0x2c, LATEST_TIME = 0x38, CLOCK_SETTING = 0x40, OBJECTS_PAGE = 0x1c60;

/** Runs translated code in its own worker, over the main worker's guest memory and translations. */
export class GuestProcessor {
    private readonly ints: Int32Array;
    private readonly words: Uint32Array;
    private readonly times: Float64Array;
    private readonly control: number;
    private readonly table: WebAssembly.Table;
    private readonly missEntry: WasmFn;
    private readonly kernelRun: WasmFn;
    private readonly lock: StubLock;
    private readonly images: P.ProcessorImage[] = [];
    private readonly dispatchInteger: WasmFn;
    private readonly tick: Uint32Array;
    private clockSetting = 0;
    private clockOffset = -Infinity;
    private lastNow = 0;
    private yieldedAt = 0;

    constructor(private readonly start: P.ProcessorStart) {
        const { memory } = start;
        this.ints = new Int32Array(memory.buffer);
        this.words = new Uint32Array(memory.buffer);
        this.times = new Float64Array(memory.buffer, start.control, P.CONTROL_BYTES / 8);
        this.control = start.control >>> 2;
        this.tick = new Uint32Array(memory.buffer, start.tick, 1);
        this.lock = new StubLock(memory, start.lock, start.lockOwner);
        this.table = new WebAssembly.Table({ initial: 2, element: "anyfunc" });
        const kernel = new WebAssembly.Instance(start.kernel, { env: {
            memory, table: this.table, lookup_l1: start.lookupL1, thunk_base: 0, thunk_size: 0,
            miss: (_cpu: number, pc: number) => this.miss(pc >>> 0),
            host_call: () => { throw new Error("WWT host call outside BottleShip thunk dispatch"); },
        } }).exports;
        this.missEntry = kernel.miss_entry as WasmFn;
        this.kernelRun = kernel.run as WasmFn;
        this.table.set(0, this.missEntry);
        this.table.set(1, kernel.resume as WasmFn);
        const hypercall = new WebAssembly.Instance(start.hypercall, { env: {
            memory, refresh_clock: () => this.refreshClock(), crt_math: crtMath, wait_for_lock: lockWaiter(memory), wake_processors: processorWaker(memory),
            wake_waiters: (slot: number) => this.wakeWaiters(slot),
            sleep_processor: (changes: number, seen: number, ms: number) => Number(this.sleep(changes >>> 2, seen, ms)),
            yielded: () => this.countYield(),
        } }).exports;
        (hypercall.__stack_pointer as WebAssembly.Global).value = start.hypercallStackTop;
        const dispatch = hypercall.dispatch_integer_native as WasmFn;
        this.dispatchInteger = start.chaos ? chaoticHandlers(dispatch) : dispatch;
    }

    /** A translation is linked when its code is first reached. */
    addImages(images: P.ProcessorImage[]): void { for (const image of images) this.images.push(image); }

    /** Runs the thread that the main worker put into the CPU state, until it takes the processor back. */
    run(entry: number): void {
        const { cpu, cpuFields, yieldAddress } = this.start;
        this.takeAnswer();
        const depthWord = (cpu + cpuFields.CALL_DEPTH) >>> 2, depth = this.words[depthWord];
        for (let eip = entry; eip;) {
            let next: number;
            try {
                next = this.kernelRun(cpu, eip) >>> 0;
            } catch (error) {
                const trap = locateTrap(error);
                if (!trap) return this.fail(error);
                this.words[depthWord] = depth;
                next = this.call(P.CALL_TRAP, trap.entry, trap.offset, 0) >>> 0;
            }
            eip = next === yieldAddress ? this.words[this.control + P.NEXT] : next;
        }
    }

    fail(error: unknown): void {
        const message = new TextEncoder().encode(error instanceof Error ? error.stack ?? error.message : String(error)).subarray(0, 8192);
        new Uint8Array(this.start.memory.buffer).set(message, this.start.transfer);
        this.post(P.CALL_FAILED, message.length, 0, 0);
    }

    private lookup(pc: number): number {
        return this.words[this.words[(this.start.lookupL1 >>> 2) + (pc >>> 12)] / 4 + (pc & 4095)];
    }

    private miss(pc: number): number {
        const known = this.lookup(pc);
        if (known > 1 && this.linkImage(known)) return known;
        const slot = this.call(P.CALL_MISS, pc, 0, 0);
        const { ints, control } = this, length = ints[control + P.MODULE_BYTES];
        if (length) {
            ints[control + P.MODULE_BYTES] = 0;
            // V8 finds the main worker's machine code for the same bytes.
            const wasm = new Uint8Array(this.start.memory.buffer, this.start.transfer, length).slice();
            this.link(new WebAssembly.Module(wasm), ints[control + P.MODULE_FIRST], ints[control + P.MODULE_LOCKED]);
        } else if (slot > 1) this.linkImage(slot);
        return slot;
    }

    private linkImage(slot: number): boolean {
        const index = this.images.findIndex(image => image.firstSlot <= slot && slot < image.firstSlot + image.slotCount);
        if (index < 0) return this.table.get(slot) !== this.missEntry;
        const [image] = this.images.splice(index, 1);
        this.link(image!.module, image!.firstSlot, image!.lockedSlots);
        return true;
    }

    private link(module: WebAssembly.Module, firstSlot: number, lockedSlots: number): void {
        const { memory, lookupL1, storeMap, zeroL2, tick, accessLimit, lock, lockOwner, hypercallConfig } = this.start;
        new WebAssembly.Instance(module, { env: {
            memory, table: this.table, table_base: firstSlot, lookup_l1: lookupL1, store_map: storeMap, zero_l2: zeroL2,
            tick, guest_limit: accessLimit,
            fault: (_cpu: number, code: number, pc: number, info: number) => this.enterAgain(pc) || this.call(P.CALL_FAULT, code, pc, info),
            // A stub that holds the lock ends by itself in a moment.
            preempt: (_cpu: number, pc: number) => this.ints[lock >>> 2] === lockOwner ? 0 : this.call(P.CALL_PREEMPT, pc, 0, 0),
            math: x87Math, sin: Math.sin, cos: Math.cos, mmio: (_cpu: number, address: number) => address,
            hle_out32: this.dispatchInteger, hle_out32_config: hypercallConfig,
        } });
        for (let slot = firstSlot; slot < firstSlot + lockedSlots; slot++) {
            this.table.set(slot, this.lock.wrap(this.table.get(slot) as WasmFn));
        }
    }

    /** At the trap of a contended EnterCriticalSection: where to go on if its owner has left meanwhile, else 0. */
    private enterAgain(pc: number): number {
        const { ints, control } = this;
        if (pc !== ints[control + P.ENTER_TRAP]) return 0;
        this.lock.release();
        const { cpu, cpuFields, mainPreemptAt } = this.start, preemptAt = (cpu + cpuFields.PREEMPT_AT) >>> 2;
        const mainFs = (mainPreemptAt - cpuFields.PREEMPT_AT + cpuFields.FS_BASE) >>> 2;
        const free = P.waitForSection(ints, ints[(cpu + cpuFields.GPR + 4) >>> 2],
            owner => ints[(ints[mainFs] + this.start.tebThreadId) >>> 2] === owner,
            () => Atomics.load(ints, preemptAt) === P.DUE);
        return free ? ints[control + P.ENTER_RETRY] : 0;
    }

    private post(kind: number, a: number, b: number, c: number): void {
        const { ints, control } = this;
        this.lock.release();
        ints[control + P.KIND] = kind;
        ints[control + P.ARG_A] = a;
        ints[control + P.ARG_B] = b;
        ints[control + P.ARG_C] = c;
        this.times[P.CALLED_AT] = this.now();
        if (this.start.chaos) chaoticWait();
        Atomics.store(ints, control + P.STATE, P.POSTED);
        this.ring();
    }

    private ring(): void {
        const { ints, control } = this;
        Atomics.add(ints, control + P.DOORBELL, 1);
        Atomics.store(ints, this.start.mainPreemptAt >>> 2, P.DUE);
        if (Atomics.load(ints, control + P.LISTENING)) Atomics.notify(ints, control + P.DOORBELL);
    }

    /** The thread need not wait until the main worker has done it. */
    private wakeWaiters(slot: number): void {
        const { ints, control } = this;
        Atomics.or(ints, control + P.SIGNALS + (slot >>> 5), 1 << (slot & 31));
        if (this.start.chaos) chaoticWait();
        if (Atomics.exchange(ints, control + P.SIGNALLED, 1) === 0) this.ring();
    }

    /** Until the word changes, for at most that long. Returns whether the thread may stay. */
    private sleep(word: number, seen: number, ms: number): boolean {
        const { ints, times } = this, preemptAt = (this.start.cpu + this.start.cpuFields.PREEMPT_AT) >>> 2;
        if (Atomics.load(ints, this.control + P.SHARED)) return false;
        // The main worker changes both to stop the processor, this one first.
        if (Atomics.load(ints, preemptAt) !== P.DUE) {
            const since = times[P.ASLEEP_SINCE] = this.now();
            Atomics.wait(ints, word, seen, ms);
            times[P.SLEPT] += this.now() - since;
            times[P.ASLEEP_SINCE] = 0;
        }
        return Atomics.load(ints, preemptAt) !== P.DUE;
    }

    /** The scheduler chooses threads by their load, and one that waits in a loop has none. */
    private countYield(): void {
        const now = this.now(), waited = now - this.yieldedAt;
        if (waited < WAITING_YIELD_MS) this.times[P.SLEPT] += waited;
        this.yieldedAt = now;
    }

    /** Hands a request to the main worker and waits for where to go on. */
    private call(kind: number, a: number, b: number, c: number): number {
        this.post(kind, a, b, c);
        const { ints, control } = this, state = control + P.STATE;
        for (let i = 0; i < ANSWER_SPINS && Atomics.load(ints, state) !== P.RUNNING; i++);
        while (Atomics.load(ints, state) !== P.RUNNING) {
            if (Atomics.compareExchange(ints, state, P.POSTED, P.ASLEEP) !== P.RUNNING) Atomics.wait(ints, state, P.ASLEEP);
        }
        this.takeAnswer();
        return ints[control + P.RESULT];
    }

    private takeAnswer(): void {
        if (this.start.chaos) chaoticWait();
        const missing = this.ints[this.control + P.TABLE_LENGTH] - this.table.length;
        if (missing > 0) this.table.grow(missing, this.missEntry);
        const released = Atomics.load(this.ints, this.control + P.RELEASED);
        if (released) this.release(released);
        const setting = this.ints[this.control + P.CLOCK_SETTING];
        if (setting !== this.clockSetting) this.followClock(setting, -Infinity);
        // The main worker read its clock before it answered, so this one never runs ahead of it.
        this.clockOffset = Math.max(this.clockOffset, this.times[P.ANSWERED_AT] - performance.now());
    }

    /** Drops translations that are gone for good. No address leads to them any more. */
    private release(count: number): void {
        const { ints, control } = this;
        for (let at = control + P.RELEASES, end = at + 2 * count; at < end; at += 2) {
            const first = ints[at], slots = ints[at + 1];
            const image = this.images.findIndex(image => image.firstSlot === first);
            if (image >= 0) this.images.splice(image, 1);
            for (let slot = first; slot < first + slots; slot++) this.table.set(slot, this.missEntry);
        }
        Atomics.store(ints, control + P.RELEASED, 0);
    }

    private now(): number {
        const hostMs = performance.now();
        // An answer can come late, above all the message that starts a thread. The tick goes on meanwhile.
        if (this.ints[this.control + P.CLOCK_SETTING] === this.clockSetting) {
            this.clockOffset = Math.max(this.clockOffset, Atomics.load(this.tick, 0) + this.times[P.TICK_ORIGIN] - hostMs);
        }
        return this.lastNow = Math.max(this.lastNow, hostMs + this.clockOffset);
    }

    /** The clock was set, maybe back. */
    private followClock(setting: number, offset: number): void {
        this.clockSetting = setting;
        this.clockOffset = offset;
        this.lastNow = 0;
    }

    private refreshClock(): void {
        const page = this.start.hypercallPage >>> 2, main = this.words[page + OBJECTS_PAGE / 4];
        // A thread that reads the clock in a loop gets no answer that tells of a new setting.
        const setting = this.words[(main + CLOCK_SETTING) >>> 2];
        if (((setting - this.clockSetting) | 0) > 0) {
            const latest = Atomics.load(new BigInt64Array(this.words.buffer, main + LATEST_TIME, 1), 0);
            this.followClock(setting, Number(BigInt.asUintN(48, latest)) / 1000 - performance.now());
        }
        const now = this.now(), micros = Math.floor(now * 1000);
        // As on the main CPU, RDTSC keeps up with the clocks that a guest compares it with.
        // The origin comes with the setting in an answer.
        if (this.ints[this.control + P.CLOCK_SETTING] === this.clockSetting) publishWwtWallTick(this.tick, now - this.times[P.TICK_ORIGIN]);
        this.words[page + CLOCK_SETTING / 4] = this.clockSetting;
        this.words[page + TICK_COUNT / 4] = Math.floor(micros / 1000) + this.start.bootUptimeMs;
        this.words[page + PERF_COUNTER / 4] = micros;
        this.words[page + PERF_COUNTER / 4 + 1] = Math.floor(micros / 0x100000000);
        this.words[page + INSN_AT_TIME_UPDATE / 4] = this.words[(this.start.hostState + CPU_VIEW_OFFSETS.instructionCounter) >>> 2];
    }
}
