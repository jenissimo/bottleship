import { CPU_VIEW_OFFSETS as V, cpuViewsForBuffer } from "../core/cpu/cpu-views";
import { decodeF80, F80_SIZE, FPU_ST_OFFSET } from "../core/fpu-helper";
import { EmulatorConfig, VER_PLATFORM_WIN32_WINDOWS } from "../core/emulator-config-manager";
import { GUEST_CPU_SIGNATURE, guestProcessorCount, setGuestCpuMhz, setGuestProcessorCount, WWT_CPU_MHZ } from "../core/guest-cpu-identity";
import { loadWwtProvider, type WwtMachine } from "./cpu-provider";
import type { BottleShipMachine } from "./machine";
import { GuestProcessorClient } from "./processors/guest-processor-client";
import { DUE } from "./processors/protocol";
import { deliverProtectedFault, emulateDescriptorInstruction, emulateProtectedInstruction, updateSegment } from "./cpu-protected";
import { emulateWwtPortIo } from "./port-io";
import { packMappedPe, peLinkData, type PeLinkData, readOnlyCodePrefix } from "./pe-aot";
import { PeAotCompileSkippedError, PeAotCompileTimeoutError } from "./pe-aot-compiler";
import type { PeAotStatus } from "./pe-aot-progress";
import type { BundlePeAot } from "./pe-aot-layer";
import { peUsualTargets, type PeCallRecorder } from "./pe-call-targets";
import type { HotList } from "./hot-list";
import { hostBuildsHotCode, hostImprovesPeAot, hostRecordsHeat } from "./pe-aot-thread-count";
import { PeProfileRecorder, peProfileEntries, peInlineProfile } from "./pe-profile";
import { peAotCacheStats } from "./pe-aot-cache";
import { sha256Hex } from "../savestate/chunk-store";
import { installWwtHypercall, type WwtHypercall } from "./hypercall";
import { readCallSamples, type CallSampleCursor } from "./call-samples";
import { WwtMmio } from "./mmio";
import { TimeService } from "../runtime/time";
import type { WwtMode } from "./mode";
import { WWT_SLICE_MS, WWT_WALL_QUANTUM_MS, wwtSliceMs } from "./wall-clock";
import { runSmcPage } from "./hot-smc";

const PAGE = 0x1000;
const ARITHMETIC_FLAGS = 0x8d5;
const SYSTEM_FLAGS = 0x00247300;
const EFLAGS_DIRECTION = 0x400;
interface PeImage { name: string; base: number; end: number; linkData?: PeLinkData; runtime: boolean; digest?: string }
const DEFAULT_SLICE_BUDGET = 500_003;
/** Between two looks at the clock. */
const SMC_BATCH_INSNS = 16384;
const FPU_STACK_EMPTY = 816;
const FPU_STACK_TOP = 1032;
const FPU_CONTROL = 1036;
const FPU_STATUS = 1040;
const XMM = 832;
// The existing BottleShip FPU helpers use this marker for binary64 values stored in an F80 slot.
const RELAXED_TAG = 0x7ffe;

type WritePort = (value: number) => void;
type ReadPort = () => number;
interface PortDevice {
    device?: unknown;
    read8?: ReadPort;
    read16?: ReadPort;
    read32?: ReadPort;
    write8?: WritePort;
    write16?: WritePort;
    write32?: WritePort;
}

class WwtIo {
    readonly ports: Array<PortDevice | undefined> = [];
    readonly mmio = new WwtMmio();

    constructor(private readonly enableMmio: () => void) {}

    mmap_register(...args: Parameters<WwtMmio["register"]>): () => void {
        const release = this.mmio.register(...args);
        try {
            this.enableMmio();
            return release;
        } catch (error) {
            release();
            throw error;
        }
    }

    register_write(port: number, device: unknown, write8?: WritePort, write16?: WritePort, write32?: WritePort): void {
        this.ports[port] = { ...this.ports[port], device, write8, write16, write32 };
    }

    register_read(port: number, device: unknown, read8?: ReadPort, read16?: ReadPort, read32?: ReadPort): void {
        this.ports[port] = { ...this.ports[port], device, read8, read16, read32 };
    }
}

interface WwtCpuOptions {
    providerBase?: string;
    memorySize: number;
    directHypercall?: boolean;
    mode?: WwtMode;
    flatRam?: boolean;
    /** 2: one more guest thread runs in a worker of its own. Fast mode only. */
    processors?: number;
    beginPeAot?: (name: string) => (status: PeAotStatus) => void;
    peAotSkipSignal?: () => AbortSignal;
}

interface ProtectedModeRegisters {
    eip: number;
    esp: number;
    gdtBase: number;
    idtBase: number;
}

export async function createWwtCpu(options: WwtCpuOptions): Promise<WwtCpu> {
    const { memorySize, providerBase = "/wwt-provider/", directHypercall = true } = options;
    if (!Number.isSafeInteger(memorySize) || memorySize <= 0 || memorySize % 0x10000 !== 0) {
        throw new RangeError("WWT guest RAM must be a positive multiple of 64 KiB");
    }
    // BottleShip implements host thunks in its own PE address space. Passing the
    // real RAM limit lets the compiler specialize bounds and lookup-table addresses.
    const machine = await loadWwtProvider(providerBase, memorySize, options.mode ?? options.flatRam);
    const processors = machine.wallClock ? options.processors ?? 1 : 1;
    setGuestProcessorCount(processors);
    setGuestCpuMhz(WWT_CPU_MHZ);
    try {
        const cpuStateBase = machine.nativeAlloc(PAGE, PAGE);
        const hypercall = await installWwtHypercall(machine, memorySize, cpuStateBase, undefined, processors);
        const portable = directHypercall ? hypercall.directInteger : undefined;
        machine.natives.hle_out32 = portable?.dispatch ?? (() => 0);
        machine.natives.hle_out32_config = portable?.configAddress ?? 0;
        const cpu = new WwtCpu(machine, memorySize, hypercall, cpuStateBase, options.beginPeAot, options.peAotSkipSignal);
        if (processors > 1) cpu.addProcessor(machine);
        return cpu;
    } catch (error) {
        machine.dispose?.();
        throw error;
    }
}

export class WwtCpu {
    readonly guestLayoutTailGuard = PAGE;
    readonly io = new WwtIo(() => {
        if (this.machine.enableMmio()) this.requestYield();
    });
    readonly mem8: Uint8Array;
    readonly mem16: Uint16Array;
    readonly mem32s: Int32Array;
    readonly wasm_memory: WebAssembly.Memory;
    readonly wm;
    readonly reg32;
    readonly reg16: Uint16Array;
    readonly reg8: Uint8Array;
    readonly instruction_pointer;
    readonly previous_ip;
    readonly instruction_counter;
    readonly flags;
    readonly flags_changed;
    readonly last_op1;
    readonly last_op_size;
    readonly last_result;
    readonly segment_offsets;
    readonly segment_is_null;
    readonly segment_limits;
    readonly sreg;
    readonly cr;
    readonly cpl;
    readonly prefixes;
    readonly protected_mode;
    readonly is_32;
    readonly memory_size;
    readonly mxcsr;
    readonly fpu_simd_dirty;
    readonly gdtr_offset: Int32Array;
    readonly gdtr_size: Int32Array;
    readonly idtr_offset: Int32Array;
    readonly idtr_size: Int32Array;
    readonly in_hlt: Uint8Array;
    readonly stack_size_32: Int32Array;
    readonly dreg: Int32Array;
    readonly reg_xmm: Int32Array;
    readonly fpu_stack_empty: Uint8Array;
    readonly fpu_stack_ptr: Uint8Array;
    readonly fpu_control_word: Uint16Array;
    readonly fpu_status_word: Uint16Array;
    readonly independentMmxRegisters: Uint8Array;

    is_jumping = false;
    private readonly data: DataView;
    private readonly hostState: DataView;
    private readonly guestStates = new Map<number, DataView>();
    private readonly words: Int32Array;
    private readonly bytes: Uint8Array;
    private readonly cycleBudget: Uint32Array;
    private readonly pageTlb: Uint32Array;
    private managedPageDirectory = 0;
    private profileRecorder?: PeProfileRecorder;
    private callRecorder?: PeCallRecorder;
    private readonly moduleRanges: Array<{ start: number; end: number; writable: boolean }> = [];
    private readonly peImages: PeImage[] = [];
    private readonly untranslatable = new Set<number>();
    private readonly pageLimit: number;
    private cpu: number;
    private sliceDeadline = 0;
    private yieldRequested = false;
    private running = false;
    private faultCount = 0;
    private readonly recentPorts = new Uint32Array(8 * 6);
    private portCursor = 0;
    private readonly recentMisses = new Uint32Array(12);
    private missCursor = 0;
    private readonly retirePortIo = () => this.retireEmulatedInstruction(this.cpu);
    private readonly allowOpenBus = () =>
        EmulatorConfig.getInstance().osVersion.platformId === VER_PLATFORM_WIN32_WINDOWS;
    // Executing the stub's RET in the host hands the translated caller its own return
    // address, so it continues inline instead of unwinding every frame to the dispatcher.
    private inlineReturn = true;
    private readonly contract = { thunks: 0, integerThunks: 0, inlineReturns: 0, unwinds: 0, thunkYields: 0, preemptYields: 0,
        missAfterCall: 0, missOther: 0, missRepeat: 0, missSinceResume: 0, timerExtensions: 0 };
    private readonly missedOnce = new Set<number>();
    private resumedSlice = false;
    private readonly yieldCauses = { slices: 0, timerCappedSlices: 0, requested: 0 };
    /** Guest exits by the x87 precision-control field in force (PC=00, 01, 10, 11). */
    private readonly precisionControlExits = [0, 0, 0, 0];
    timerFiredByKind?: () => readonly number[];
    /** Serves due timers without ending the slice. Returns the next timer's budget in ms, 0 for
     *  none, or -1 when they left work that only a slice boundary can do (a thread to run). */
    onTimerDeadline?: () => number;
    private sliceStart = 0;
    private sliceCapped = false;
    private inbandTimers = true;
    /** One more processor, in a worker of its own. */
    second?: GuestProcessorClient;
    /** Lets the scheduler give the second processor its thread and serve it. The host registers hold the current thread. */
    attendSecondProcessor?: () => void;
    /** The number of the processor that the thread here, or on the second one, runs on. */
    processorNumber?: (second: boolean) => number;
    private clockRunning = false;

    constructor(
        private readonly machine: WwtMachine,
        memorySize: number,
        readonly wwtHypercall: WwtHypercall,
        readonly cpuStateBase: number,
        private readonly beginPeAot?: WwtCpuOptions["beginPeAot"],
        private readonly peAotSkipSignal?: WwtCpuOptions["peAotSkipSignal"],
    ) {
        this.wasm_memory = machine.memory;
        const buffer = this.wasm_memory.buffer;
        // Keep the compatibility state in native memory. Guest resets and Win9x
        // accesses can then use page zero without changing host CPU registers.
        this.bytes = new Uint8Array(buffer);
        this.words = new Int32Array(buffer);
        this.data = new DataView(buffer);
        this.hostState = new DataView(buffer, cpuStateBase, PAGE);
        this.mem8 = new Uint8Array(buffer, 0, memorySize);
        this.mem16 = new Uint16Array(buffer, 0, memorySize >>> 1);
        this.mem32s = new Int32Array(buffer, 0, memorySize >>> 2);
        this.pageLimit = memorySize / PAGE;
        const views = cpuViewsForBuffer(buffer, cpuStateBase);
        this.reg32 = views.reg32;
        this.reg16 = new Uint16Array(buffer, cpuStateBase + V.reg32, 16);
        this.reg8 = new Uint8Array(buffer, cpuStateBase + V.reg32, 32);
        this.instruction_pointer = views.instructionPointer;
        this.previous_ip = views.previousIp;
        this.instruction_counter = views.instructionCounter;
        this.flags = views.flags;
        this.flags_changed = views.flagsChanged;
        this.last_op1 = views.lastOp1;
        this.last_op_size = views.lastOpSize;
        this.last_result = views.lastResult;
        this.segment_offsets = views.segmentOffsets;
        this.segment_is_null = views.segmentIsNull;
        this.segment_limits = views.segmentLimits;
        this.sreg = views.sreg;
        this.cr = views.cr;
        this.cpl = views.cpl;
        this.prefixes = views.prefixes;
        this.protected_mode = views.protectedMode;
        this.is_32 = views.is32;
        this.memory_size = views.memorySize;
        this.mxcsr = views.mxcsr;
        this.fpu_simd_dirty = views.fpuSimdDirty;
        this.idtr_size = new Int32Array(buffer, cpuStateBase + 564, 1);
        this.idtr_offset = new Int32Array(buffer, cpuStateBase + 568, 1);
        this.gdtr_size = new Int32Array(buffer, cpuStateBase + 572, 1);
        this.gdtr_offset = new Int32Array(buffer, cpuStateBase + 576, 1);
        this.in_hlt = new Uint8Array(buffer, cpuStateBase + 616, 1);
        this.stack_size_32 = new Int32Array(buffer, cpuStateBase + 808, 1);
        this.dreg = new Int32Array(buffer, cpuStateBase + 684, 8);
        this.reg_xmm = new Int32Array(buffer, cpuStateBase + XMM, 32);
        this.fpu_stack_empty = new Uint8Array(buffer, cpuStateBase + FPU_STACK_EMPTY, 1);
        this.fpu_stack_ptr = new Uint8Array(buffer, cpuStateBase + FPU_STACK_TOP, 1);
        this.fpu_control_word = new Uint16Array(buffer, cpuStateBase + FPU_CONTROL, 1);
        this.fpu_status_word = new Uint16Array(buffer, cpuStateBase + FPU_STATUS, 1);
        this.independentMmxRegisters = new Uint8Array(buffer, cpuStateBase + FPU_ST_OFFSET + 8 * F80_SIZE, 8 * 8);
        this.cpu = this.newCpu();
        const budgetAddress = machine.nativeAlloc(4, 4);
        this.cycleBudget = new Uint32Array(buffer, budgetAddress, 1);
        const tlbBytes = (machine.abi.cpu.PAGE_TLB_SLOTS ?? 0) * 8;
        const tlbBase = tlbBytes === 0 ? 0 : machine.nativeAlloc(tlbBytes, 8);
        this.pageTlb = new Uint32Array(buffer, tlbBase, tlbBytes >>> 2);
        this.wm = {
            wasm_table: machine.table,
            exports: {
                memory: this.wasm_memory,
                ...(machine.wallClock && machine.setParkExit ? {
                    set_wwt_park_exit: (address: number) =>
                        machine.setParkExit!(address, (cpu, eip) => this.publishGuestState(cpu, eip)),
                } : {}),
                get_cycle_budget_ptr: () => budgetAddress,
                full_clear_tlb: () => this.invalidatePaging(),
                get_relaxed_fpu: () => 1,
                jit_dirty_cache: (start: number, end: number) => this.invalidateCode(start, end),
                jit_clear_cache_js: () => this.invalidateCode(0, memorySize),
            },
        };
        machine.codeEnd = address => this.codeEnd(address);
        machine.canExecute = address => address >= 0 && address < this.mem8.length
            && this.translateAddress(address, false) === address;
        const translateMiss = machine.onMiss;
        if (translateMiss) {
            machine.onMiss = (cpu, address) => {
                this.recentMisses[this.missCursor++ % this.recentMisses.length] = address;
                this.profileRecorder?.miss(address);
                this.classifyMiss(address >>> 0);
                return translateMiss(cpu, address);
            };
        }
        machine.onFault = (cpu, code, eip, info) => this.handleFault(cpu, code, eip, info);
        machine.onPreempt = (cpu, eip) => this.preempt(cpu, eip);
        if (machine.abi.fault.SMC_RESUME !== undefined) {
            machine.onHotSmc = (cpu, eip) => this.runHotSmc(cpu, eip);
        }
        machine.onMmio = (cpu, address, size, write) => {
            const offset = this.machine.abi.cpu.MMIO_DATA;
            if (offset === undefined) return address;
            return this.io.mmio.transfer(address, size, write, this.data, cpu + offset,
                this.mem8.length, this.translateMmio, this.invalidateMmio);
        };
        this.reset();
    }

    private peAotGeneration = 0;
    bundlePeAot?: BundlePeAot;
    /** What the bundle says that its programs spend their time in, by the SHA-256 of their files. */
    bundleHotCode?: ReadonlyMap<string, HotList>;
    /** How many frames the program has shown. */
    readPresents?: () => number | undefined;
    private wallDeadline = 0;
    private timerSliceMs = 0;
    private readCodePermission?: (address: number) => boolean;
    private readonly codeWriteOverrides = new Map<number, boolean>();

    get wallClockQuantumMs(): number | undefined {
        return this.machine.wallClock ? WWT_WALL_QUANTUM_MS : undefined;
    }

    setTimerSliceMs(ms: number): void { this.timerSliceMs = ms; }

    /** Brings the running slice's deadline forward: the scheduler has a switch to make then. */
    capRunningSlice(ms: number): void {
        const clock = this.machine.wallClock;
        if (!clock || !this.running) return;
        const deadline = clock.now() + Math.ceil(ms);
        if (deadline >= this.wallDeadline) return;
        this.wallDeadline = deadline;
        this.sliceCapped = true;
        this.armPreemption();
    }

    /** The guest stops here for the deadline, or at once for a request of the second processor. */
    private armPreemption(): void {
        const { PREEMPT_AT } = this.machine.abi.cpu;
        Atomics.store(this.words, (this.cpu + PREEMPT_AT) >>> 2, this.wallDeadline);
        // It writes the same word, after its request.
        if (this.second?.calling || this.second?.signalled) this.setCpuWord(this.cpu, PREEMPT_AT, DUE);
    }

    addProcessor(machine: BottleShipMachine): void {
        machine.useAtomics();
        this.second = new GuestProcessorClient(machine, {
            hostState: { address: this.cpuStateBase, bytes: PAGE },
            publish: (cpu, eip) => this.publishGuestState(cpu, eip),
            apply: cpu => this.applyHostState(cpu),
            started: () => this.setClockRunning(this.clockRunning),
        }, this.wwtHypercall, this.newCpu(), this.cpu + machine.abi.cpu.PREEMPT_AT);
    }

    /**
     * Returns whether the current thread can go on in its translated frames. The scheduler may have
     * run another one meanwhile, or have given this one to the second processor.
     */
    private attend(): boolean {
        const eip = this.instruction_pointer[0], esp = this.reg32[4], fs = this.segment_offsets[4];
        this.attendSecondProcessor?.();
        return eip === this.instruction_pointer[0] && esp === this.reg32[4] && fs === this.segment_offsets[4];
    }

    setClockRunning(running: boolean): void {
        this.clockRunning = running;
        this.machine.wallClock?.setRunning(running || !!this.second?.busy);
    }
    dispose(): void {
        void this.callRecorder?.flush();
        this.second?.dispose();
        this.machine.dispose?.();
    }

    setCodePermissionReader(canWrite: (address: number) => boolean): void {
        this.readCodePermission = canWrite;
        this.machine.canWriteCode = address => this.canWriteCode(address);
    }

    updateCodePermissions(base: number, size: number): void {
        if (!this.machine.wallClock || !this.readCodePermission || size <= 0) return;
        const first = base >>> 12;
        const end = Math.min(this.pageLimit, Math.ceil((base + size) / PAGE));
        // The Windows loader's allocation record normally covers the whole image.
        // Once VirtualProtect changes an executable page, use its explicit protection.
        for (const range of this.moduleRanges) {
            const from = Math.max(first, range.start >>> 12);
            const to = Math.min(end, Math.ceil(range.end / PAGE));
            for (let page = from; page < to; page++) {
                this.codeWriteOverrides.set(page, this.readCodePermission(page * PAGE));
            }
        }
        if (this.machine.updateCodePermissions?.(first, end) && this.running) this.requestYield();
    }

    private canWriteCode(address: number): boolean {
        const overridden = this.codeWriteOverrides.get(address >>> 12);
        if (overridden !== undefined) return overridden;
        let executable = false;
        for (const range of this.moduleRanges) {
            if (range.start >= address + PAGE || address >= range.end) continue;
            if (range.writable) return true;
            executable = true;
        }
        return executable ? false : (this.readCodePermission?.(address) ?? true);
    }

    reset(): void {
        // The scheduler takes its thread back later, and until then nobody answers it.
        if (this.second?.busy) this.second.stop();
        this.peAotGeneration++;
        this.machine.endProgram?.();
        this.bundlePeAot = undefined;
        this.bundleHotCode = undefined;
        this.profileRecorder?.reset();
        this.profileRecorder = undefined;
        void this.callRecorder?.flush();
        this.callRecorder = undefined;
        this.bytes.fill(0, this.cpuStateBase, this.cpuStateBase + PAGE);
        this.invalidatePaging();
        this.managedPageDirectory = 0;
        this.memory_size[0] = this.mem8.length;
        this.flags[0] = 2;
        this.mxcsr[0] = 0x1f80;
        this.fpu_control_word[0] = 0x037f;
        this.fpu_stack_empty[0] = 0xff;
        this.cycleBudget[0] = DEFAULT_SLICE_BUDGET;
        this.moduleRanges.length = 0;
        this.peImages.length = 0;
        this.untranslatable.clear();
        this.codeWriteOverrides.clear();
        this.timerSliceMs = 0;
        this.machine.wallClock?.reset();
        this.invalidateCode(0, this.mem8.length);
        this.machine.freeCpu(this.cpu);
        this.cpu = this.newCpu();
        this.yieldRequested = false;
        this.faultCount = 0;
        this.portCursor = 0;
        this.missCursor = 0;
    }

    enterProtectedMode({ eip, esp, gdtBase, idtBase }: ProtectedModeRegisters): void {
        this.instruction_pointer[0] = eip;
        this.previous_ip[0] = eip;
        this.reg32[4] = esp;
        this.gdtr_offset[0] = gdtBase;
        this.gdtr_size[0] = 31;
        this.idtr_offset[0] = idtBase;
        this.idtr_size[0] = 2047;
        this.sreg.set([0x10, 0x08, 0x10, 0x10, 0x18, 0x10]);
        for (let segment = 0; segment < 6; segment++) {
            updateSegment(this, this.data, segment, this.sreg[segment]);
        }
        this.cr[0] = 0x23; // PE, MP and NE; no x87 emulation.
        this.protected_mode[0] = 1;
        this.is_32[0] = 1;
        this.stack_size_32[0] = 1;
        this.in_hlt[0] = 0;
    }

    /** Captured between worker turns, after WWT has published its architectural registers. */
    saveRegisters(override: import("../savestate/participant").CpuOverride | null) {
        if (this.running) throw new Error("WWT register capture inside an active CPU slice");
        const registers = this.bytes.slice(this.cpuStateBase, this.cpuStateBase + PAGE);
        if (override) {
            const copy = cpuViewsForBuffer(registers.buffer);
            const {eax, ecx, edx, ebx, esp, ebp, esi, edi, eip, eflags} = override;
            copy.reg32.set([eax, ecx, edx, ebx, esp, ebp, esi, edi]);
            copy.instructionPointer[0] = copy.previousIp[0] = eip;
            copy.flags[0] = eflags;
            copy.flagsChanged[0] = 0;
        }
        return {format: "wwt-i386-1", memorySize: this.mem8.length, registers};
    }

    validateRegisterSnapshot(snapshot: unknown): Uint8Array {
        const s = snapshot as Partial<ReturnType<WwtCpu["saveRegisters"]>> | null;
        if (!s || s.format !== "wwt-i386-1" || s.memorySize !== this.mem8.length ||
            !(s.registers instanceof Uint8Array) || s.registers.length !== PAGE) {
            throw new Error("Incompatible WWT register snapshot");
        }
        return s.registers;
    }

    restoreRegisters(snapshot: unknown): void {
        if (this.running) throw new Error("WWT register restore inside an active CPU slice");
        this.bytes.set(this.validateRegisterSnapshot(snapshot), this.cpuStateBase);
        this.peAotGeneration++;
        this.invalidatePaging();
        // OSR ids, Wasm table slots and native call depths belong to the old run.
        this.invalidateCode(0, this.mem8.length);
        this.machine.freeCpu(this.cpu);
        this.cpu = this.newCpu();
        this.applyHostState(this.cpu);
        const retired = this.machine.abi.cpu.RETIRED_INSNS;
        if (retired !== undefined) this.setCpuWord(this.cpu, retired, this.instruction_counter[0]);
        this.yieldRequested = false;
    }

    setIdentityPageTableDirectory(address: number): void {
        this.managedPageDirectory = address >>> 0;
        this.invalidatePaging();
    }

    invalidatePaging(): void {
        this.pageTlb.fill(0);
    }

    get_eflags(): number { return this.flags[0] >>> 0; }
    get_seg_base(index: number): number { return this.segment_offsets[index] >>> 0; }
    translate_address_system_read(address: number): number {
        const physical = this.translateAddress(address >>> 0, false);
        if (physical === undefined) throw new RangeError("WWT unreadable guest address");
        return physical;
    }
    translate_address_system_write(address: number): number {
        const physical = this.translateAddress(address >>> 0, true);
        if (physical === undefined) throw new RangeError("WWT unwritable guest address");
        return physical;
    }

    private readonly translateMmio = (address: number, write: boolean) => this.translateAddress(address, write, true);
    private readonly invalidateMmio = (start: number, end: number) => this.invalidateCode(start, end);

    private translateAddress(address: number, write: boolean, external = false): number | undefined {
        if (!(this.cr[0] & 0x80000000)) return address < this.mem8.length ? address : undefined;
        const directory = (this.cr[3] & -PAGE) >>> 0;
        if (directory === 0) return undefined;
        const pdeAt = directory + (address >>> 22) * 4;
        if (pdeAt + 4 > this.mem8.length) return undefined;
        const pde = this.data.getUint32(pdeAt, true);
        if ((pde & 0x81) !== 1 || (write && !(pde & 2))) return undefined;
        const pteAt = ((pde & -PAGE) >>> 0) + ((address >>> 12) & 1023) * 4;
        if (pteAt + 4 > this.mem8.length) return undefined;
        const pte = this.data.getUint32(pteAt, true);
        if ((pte & 1) === 0 || (write && !(pte & 2))) return undefined;
        const physical = ((pte & -PAGE) | (address & (PAGE - 1))) >>> 0;
        return physical < this.mem8.length || external ? physical : undefined;
    }

    fpu_get_sti_f64(index: number): number {
        return this.readFpuSlot((this.fpu_stack_ptr[0] + index) & 7);
    }

    getCallSamples(after?: CallSampleCursor) {
        return readCallSamples(this.machine.abi.cpu, this.words, this.cpu, this.peAotGeneration, after);
    }

    getTranslationStats() {
        const { EVENT_COUNTERS, EVENT_COUNT, SIZE } = this.machine.abi.cpu;
        const eventCounters = EVENT_COUNTERS >= 0 && EVENT_COUNT > 0 && EVENT_COUNTERS + EVENT_COUNT * 4 <= SIZE
            ? Array.from({ length: EVENT_COUNT }, (_, i) => this.cpuWord(this.cpu, EVENT_COUNTERS + 4 * i) >>> 0)
            : undefined;
        return { ...this.machine.translationStats, ...(eventCounters && { eventCounters }), peAotCache: peAotCacheStats(), contract: { ...this.contract },
            peImages: this.peImages.filter(image => image.digest).map(({ name, base, end, digest }) => ({ name, base, end, digest })),
            linkedPeAot: this.machine.linkedPeAot?.(),
            yieldCauses: { ...this.yieldCauses, timerFiredByKind: this.timerFiredByKind?.().slice() },
            untranslatable: [...this.untranslatable], precisionControlExits: [...this.precisionControlExits] };
    }

    requestYield(): void {
        if (this.running && !this.yieldRequested) this.yieldCauses.requested++;
        this.yieldRequested = true;
    }

    stop(): void { this.requestYield(); }

    /** Runs whenever the emulator yields to the host, too often to write down calls. */
    flushPeProfile(): Promise<void> | undefined { return this.profileRecorder?.flush(); }

    main_loop(): number {
        if (this.running || this.in_hlt[0] || this.cycleBudget[0] === 0) return 0;
        this.yieldRequested = false;
        // Diagnostic switches back to the unwinding contract, for same-build A/B.
        const flags = globalThis as { __wwtNoInlineReturn?: boolean; __wwtNoInbandTimers?: boolean };
        this.inlineReturn = !flags.__wwtNoInlineReturn;
        this.inbandTimers = !flags.__wwtNoInbandTimers;
        const clock = this.machine.wallClock;
        if (clock) {
            clock.setRunning(true);
            const duration = wwtSliceMs(this.timerSliceMs);
            const deadline = clock.arm(duration);
            if (deadline === undefined) return 1;
            this.wallDeadline = deadline;
            this.sliceStart = deadline - Math.ceil(duration);
            this.sliceCapped = duration < WWT_SLICE_MS;
            if (this.sliceCapped) this.yieldCauses.timerCappedSlices++;
            this.yieldCauses.slices++;
            const now = performance.now();
            this.callRecorder?.poll(now);
            this.machine.hotCode?.poll(now, this.readPresents?.() ?? 0);
        } else {
            this.sliceDeadline = performance.now() + WWT_SLICE_MS;
        }
        this.running = true;
        try {
            // RDTSC uses the same virtual clock as QPC and GetTickCount.
            if (!clock) this.words[this.machine.tickAddr >>> 2] = TimeService.getInstance().nowMs();
            const A = this.machine.abi.cpu;
            if (clock) {
                this.armPreemption();
            } else if (A.RETIRED_INSNS !== undefined) {
                const deadline = (this.cpuWord(this.cpu, A.RETIRED_INSNS) + this.cycleBudget[0]) >>> 0;
                this.setCpuWord(this.cpu, A.PREEMPT_AT, deadline);
            } else {
                this.setCpuWord(this.cpu, A.PREEMPT_AT, 0);
            }
            this.applyHostState(this.cpu);
            const eip = this.instruction_pointer[0] >>> 0;
            this.resumedSlice = true;
            const result = this.machine.run(this.cpu, eip);
            if (result === this.machine.stopAddress) {
                this.publishGuestState(this.cpu, eip);
                this.in_hlt[0] = 1;
            }
        } finally {
            this.running = false;
        }
        return 0;
    }

    cycle(): void { this.main_loop(); }
    do_many_cycles(): void { this.main_loop(); }

    async registerPeImage(name: string, base: number, size: number, file: Uint8Array, runtime = false): Promise<void> {
        const image: PeImage = { name, base, end: base + size, runtime };
        this.peImages.push(image);
        await this.linkPeImage(image, file);
    }

    /** An image that a savestate brought along. relinkPeImages() links it once its memory is there. */
    addRestoredPeImage(name: string, base: number, size: number, file: Uint8Array, digest: string): void {
        const image: PeImage = { name, base, end: base + size, runtime: true, digest };
        this.peImages.push(image);
        try { image.linkData = peLinkData(file); }
        catch (error) { console.warn(`[WWT AOT] ${name}: ${String(error)}`); }
    }

    /** After a savestate was loaded into memory. */
    async relinkPeImages(): Promise<void> {
        for (const image of [...this.peImages]) if (image.digest && image.linkData) await this.linkPeImage(image);
    }

    private async linkPeImage(image: PeImage, original?: Uint8Array): Promise<void> {
        const { name, base, runtime } = image, size = image.end - base;
        const options = globalThis as {
            __wwtPeAot?: boolean | "learn" | "auto" | string[];
            __wwtPeAotLinkage?: "page-local" | "full";
            __wwtBackgroundDllAot?: boolean;
            /**
             * Whether to learn where indirect calls go, whatever the host. false also keeps what was
             * learned out of new translations, but not those in the cache.
             */
            __wwtRecordCalls?: boolean;
            __wwtPeUsualTargets?: unknown;
            /** Whether to find out what the program spends its time in and build a module of that, whatever the host. false also leaves out what the bundle says. */
            __wwtHotModule?: boolean;
        };
        const fast = this.machine.wallClock !== undefined;
        const defaultFast = fast && options.__wwtPeAot === undefined;
        const hasOpfs = typeof globalThis.navigator?.storage?.getDirectory === "function";
        const selector = options.__wwtPeAot ?? (fast ? true : hasOpfs ? "auto" : undefined);
        if (selector !== true && selector !== "learn" && selector !== "auto" && (!Array.isArray(selector) || !selector.includes(name.toLowerCase()))) return;
        if (base < 0 || size <= 0 || base + size > this.mem8.length) return;
        const ranges = this.moduleRanges.filter(range => range.start >= base && range.end <= base + size);
        if (ranges.length === 0) return;
        const reportFailure = (error: unknown) => console.warn(`[WWT AOT] ${name}: ${String(error)}`);
        const generation = this.peAotGeneration;
        const bundle = this.bundlePeAot;
        let onStatus: ((status: PeAotStatus) => void) | undefined;
        try {
            const file = image.linkData ??= peLinkData(original!);
            const digest = image.digest ??= await sha256Hex(original!);
            const executable = (pc: number) => ranges.some(range => range.start <= pc && pc < range.end);
            const saved = selector === "learn" ? [] : await peProfileEntries(digest, base, size);
            // Keep the canonical RVA order and leave obsolete, non-executable entries
            // out of the cache key for the current image.
            const profile = defaultFast ? saved.filter(executable) : saved;
            if (this.peAotGeneration !== generation) return;
            const learnCalls = fast && hasOpfs && (options.__wwtRecordCalls ?? hostImprovesPeAot());
            this.callRecorder ??= this.machine.recordCalls?.(learnCalls);
            this.callRecorder?.watch(digest, base, base + size);
            const records = fast && (options.__wwtHotModule ?? hostRecordsHeat());
            this.machine.keepsImages = records;
            // Everything but the program itself is registered as a DLL.
            if (fast && options.__wwtHotModule !== false && !/\.dll$/i.test(name)) {
                this.machine.startHotCode?.(digest, { records, builds: records || hostBuildsHotCode(), bundled: this.bundleHotCode?.get(digest), bundle, cpus: this.heatCpus });
            }
            const learnOnly = selector === "learn" || (selector === "auto" && !profile.length);
            if (!learnOnly && fast && options.__wwtPeAotLinkage === "page-local") return;
            if (learnOnly || (defaultFast && hasOpfs)) {
                this.profileRecorder ??= new PeProfileRecorder();
                this.profileRecorder.watch(digest, base, ranges);
            }
            if (learnOnly && (selector === "learn" || !bundle?.hasLayer)) return;
            const skipSignal = this.peAotSkipSignal?.();
            const publish = this.beginPeAot?.(name);
            if (publish) {
                onStatus = status => {
                    if (this.peAotGeneration === generation) publish(status);
                };
                onStatus({ phase: "lookup" });
            }
            const packed = packMappedPe(this.mem8.subarray(base, base + size), file, base);
            const linkage = fast ? "full" : (options.__wwtPeAotLinkage ?? (selector === "auto" ? "full" : "page-local"));
            const prefix = fast ? readOnlyCodePrefix(packed, base, ranges) : undefined;
            const imageBounds = linkage === "full" ? {
                digest, base, end: prefix?.end ?? base + size, executableRanges: prefix?.ranges ?? ranges,
                writableTail: !!prefix,
            } : undefined;
            const canInstall = prefix ? (pc: number) => pc < prefix.end && executable(pc) : executable;
            const inlineProfile = fast ? peInlineProfile(digest, base, size, canInstall) : undefined;
            const callsKnown = options.__wwtPeUsualTargets || (hasOpfs && options.__wwtRecordCalls !== false);
            const usualTargets = fast && callsKnown ? await peUsualTargets(digest, base, size, canInstall) : undefined;
            if (this.peAotGeneration !== generation) return;
            // A busy background compiler can decline a DLL on every launch. Link
            // before LoadLibrary returns unless explicitly testing deferred compilation.
            const build = defaultFast && runtime && options.__wwtBackgroundDllAot === true
                ? "background" : !learnOnly;
            await this.machine.loadPeAot(prefix?.file ?? packed, name, canInstall, () => {
                if (this.peAotGeneration !== generation) return false;
                const fresh = packMappedPe(this.mem8.subarray(base, base + size), file, base);
                return fresh.length === packed.length && fresh.every((byte, index) => byte === packed[index]);
            }, prefix ? profile.filter(canInstall) : profile, imageBounds, onStatus, bundle, build, skipSignal, inlineProfile, usualTargets);
        } catch (error) {
            if (error instanceof PeAotCompileSkippedError) {
                onStatus?.({ phase: "fallback", reason: "skipped" });
                return;
            }
            reportFailure(error);
            onStatus?.(error instanceof PeAotCompileTimeoutError
                ? { phase: "fallback", reason: "timeout", budgetMs: error.budgetMs }
                : { phase: "fallback", reason: "error" });
        }
    }

    /** Lives as long as the program does, so it must not come from where its file is known. */
    private readonly heatCpus = () => [this.machine.heatCpu!(this.cpu), ...this.second ? [this.second.heatCpu] : []];

    registerCodeRange(start: number, end: number, writable = true): void {
        if (start < 0 || end > this.mem8.length || start >= end) return;
        if (this.machine.wallClock) {
            for (let page = start >>> 12; page < Math.ceil(end / PAGE); page++) this.codeWriteOverrides.delete(page);
        }
        this.moduleRanges.push({ start, end, writable });
    }

    private codeEnd(address: number): number {
        for (let i = this.moduleRanges.length - 1; i >= 0; i--) {
            const range = this.moduleRanges[i];
            if (range.start <= address && address < range.end) return range.end;
        }
        // Keep default translation local to a page, with room to decode a straddling instruction.
        return this.machine.wallClock ? this.mem8.length : Math.min((address & ~(PAGE - 1)) + PAGE + 14, this.mem8.length);
    }

    registerTransientCode(start: number, end: number): void {
        this.machine.registerTransientCode?.(start, end);
    }

    invalidateCode(start: number, end: number): void {
        if (this.machine.invalidateTranslationPages) {
            const invalidated = this.machine.invalidateTranslationPages(start >>> 12,
                Math.min(this.pageLimit, Math.ceil(end / PAGE)), start, end);
            if (invalidated && this.running) this.requestYield();
            return;
        }
        // Include the preceding page: the final instruction there may straddle the write.
        const firstPage = Math.max(0, (start >>> 12) - 1);
        const endPage = Math.min(this.pageLimit, Math.ceil(end / PAGE));
        for (let page = firstPage; page < endPage; page++) {
            if (this.machine.l1At(page) !== this.machine.zeroL2) this.machine.setL1(page, this.machine.zeroL2);
        }
    }

    private newCpu(): number {
        const cpu = this.machine.newCpu();
        const { CPU_SIGNATURE, CPU_COUNT } = this.machine.abi.cpu;
        this.setCpuWord(cpu, CPU_SIGNATURE, GUEST_CPU_SIGNATURE);
        this.setCpuWord(cpu, CPU_COUNT, guestProcessorCount());
        return cpu;
    }

    private cpuWord(cpu: number, offset: number): number { return this.words[(cpu + offset) >>> 2]; }
    private setCpuWord(cpu: number, offset: number, value: number): void { this.words[(cpu + offset) >>> 2] = value; }

    // A CPU state above 2 GiB makes absolute typed-array and DataView offsets
    // non-int32, and V8 then deoptimizes the per-exit sync code for good. Views
    // based at the state blocks keep every offset small.
    private guestState(cpu: number): DataView {
        let view = this.guestStates.get(cpu);
        if (!view) this.guestStates.set(cpu, view = new DataView(this.data.buffer, cpu, this.machine.abi.cpu.SIZE));
        return view;
    }

    private readFpuSlot(index: number): number {
        const at = FPU_ST_OFFSET + index * F80_SIZE;
        const exponent = this.hostState.getUint16(at + 8, true);
        return exponent === RELAXED_TAG
            ? this.hostState.getFloat64(at, true)
            : decodeF80(this.hostState.getUint32(at, true), this.hostState.getUint32(at + 4, true), exponent);
    }

    private applyHostState(cpu: number): void {
        const A = this.machine.abi.cpu;
        const g = this.guestState(cpu);
        this.words.set(this.reg32, (cpu + A.GPR) >>> 2);
        this.setCpuWord(cpu, A.EIP, this.instruction_pointer[0]);
        this.setCpuWord(cpu, A.FS_BASE, this.segment_offsets[4]);
        this.setCpuWord(cpu, A.GS_BASE, this.segment_offsets[5]);
        if (this.processorNumber) this.setCpuWord(cpu, A.CPU_NUMBER, this.processorNumber(cpu !== this.cpu));
        if (A.PAGE_DIRECTORY !== undefined) {
            const directory = (this.cr[0] & 0x80000000) ? ((this.cr[3] & -PAGE) || -1) >>> 0 : 0;
            this.setCpuWord(cpu, A.PAGE_DIRECTORY, directory);
            this.setCpuWord(cpu, A.PAGE_RAM_SIZE, this.mem8.length);
            if (A.PAGE_TLB !== undefined) {
                const cache = directory !== 0 && directory === this.managedPageDirectory && this.pageTlb.length > 0
                    && !(globalThis as { __wwtNoTlb?: boolean }).__wwtNoTlb;
                this.setCpuWord(cpu, A.PAGE_TLB, cache ? this.pageTlb.byteOffset : 0);
            }
            if (A.PAGE_HAS_MMIO !== undefined) this.setCpuWord(cpu, A.PAGE_HAS_MMIO, Number(this.io.mmio.hasApertures));
        }
        for (let segment = 0; segment < 6; segment++) g.setUint16(A.SEG_SEL + 2 * segment, this.sreg[segment], true);
        const flags = this.flags[0];
        this.setCpuWord(cpu, A.FK, 0);
        this.setCpuWord(cpu, A.FR, flags & ARITHMETIC_FLAGS);
        this.setCpuWord(cpu, A.DF, (flags & EFLAGS_DIRECTION) >>> 10);
        this.setCpuWord(cpu, A.EFLAGS_SYS, flags & SYSTEM_FLAGS);
        this.setCpuWord(cpu, A.FPU_TOP, this.fpu_stack_ptr[0] & 7);
        g.setUint16(A.FPU_CW, this.fpu_control_word[0], true);
        g.setUint16(A.FPU_SW, this.fpu_status_word[0] & ~0x3800, true);
        g.setUint8(A.FPU_TAG, ~this.fpu_stack_empty[0]);
        let i64Valid = A.FPU_I64_VALID !== undefined ? g.getUint8(A.FPU_I64_VALID) : 0;
        for (let i = 0; i < 8; i++) {
            const at = A.FPU_ST + i * 8;
            const value = this.readFpuSlot(i);
            if ((i64Valid & (1 << i)) !== 0 &&
                !Object.is(g.getFloat64(at, true), value)) i64Valid &= ~(1 << i);
            g.setFloat64(at, value, true);
        }
        if (A.FPU_I64_VALID !== undefined) g.setUint8(A.FPU_I64_VALID, i64Valid & g.getUint8(A.FPU_TAG));
        this.setCpuWord(cpu, A.MXCSR, this.mxcsr[0]);
        this.bytes.copyWithin(cpu + A.XMM, this.reg_xmm.byteOffset, this.reg_xmm.byteOffset + 128);
        this.bytes.set(this.independentMmxRegisters, cpu + A.MMX);
    }

    private publishGuestState(cpu: number, eip: number): void {
        const A = this.machine.abi.cpu;
        const g = this.guestState(cpu);
        const h = this.hostState;
        if (A.RETIRED_INSNS !== undefined) this.instruction_counter[0] = this.cpuWord(cpu, A.RETIRED_INSNS) >>> 0;
        this.reg32.set(this.words.subarray((cpu + A.GPR) >>> 2, ((cpu + A.GPR) >>> 2) + 8));
        this.instruction_pointer[0] = eip;
        this.flags[0] = this.machine.eflags(cpu);
        this.flags_changed[0] = 0;
        this.segment_offsets[4] = this.cpuWord(cpu, A.FS_BASE);
        this.segment_offsets[5] = this.cpuWord(cpu, A.GS_BASE);
        for (let segment = 0; segment < 6; segment++) this.sreg[segment] = g.getUint16(A.SEG_SEL + 2 * segment, true);
        this.fpu_stack_ptr[0] = this.cpuWord(cpu, A.FPU_TOP) & 7;
        this.fpu_control_word[0] = g.getUint16(A.FPU_CW, true);
        this.precisionControlExits[(this.fpu_control_word[0] >> 8) & 3]++;
        this.fpu_status_word[0] = g.getUint16(A.FPU_SW, true);
        this.fpu_stack_empty[0] = ~g.getUint8(A.FPU_TAG);
        for (let i = 0; i < 8; i++) {
            const at = FPU_ST_OFFSET + i * F80_SIZE;
            h.setFloat64(at, g.getFloat64(A.FPU_ST + i * 8, true), true);
            h.setUint32(at + 8, RELAXED_TAG, true);
        }
        this.mxcsr[0] = this.cpuWord(cpu, A.MXCSR);
        this.bytes.copyWithin(this.reg_xmm.byteOffset, cpu + A.XMM, cpu + A.XMM + 128);
        this.independentMmxRegisters.set(this.bytes.subarray(cpu + A.MMX, cpu + A.MMX + this.independentMmxRegisters.byteLength));
        this.fpu_simd_dirty[0] = 1;
    }

    /**
     * Interprets a page that rewrites itself. A translation of such code lasts for one write.
     * Going on in the interpreter until the slice ends, and again in the next one, keeps the
     * translator out of a loop that decrypts megabytes.
     */
    private runHotSmc(cpu: number, entry: number): { pc: number; hot: boolean } {
        const { abi, wallClock, yieldAddress } = this.machine;
        // The slices that this loop ends with are the main CPU's.
        if (cpu !== this.cpu) return { pc: entry, hot: false };
        const A = abi.cpu;
        const directory = A.PAGE_DIRECTORY === undefined ? 0 : this.cpuWord(cpu, A.PAGE_DIRECTORY) >>> 0;
        if ((directory && directory !== this.managedPageDirectory) || this.io.mmio.hasApertures ||
            this.segment_offsets[1] !== 0 || this.segment_offsets[2] !== 0 || this.segment_offsets[3] !== 0) return { pc: entry, hot: false };
        const firstReg = (cpu + A.GPR) >>> 2;
        const canAccess = (address: number, write: boolean) => address >= abi.null_limit && address + 4 <= this.mem8.length &&
            !(write && directory && address >= directory && address < directory + 1025 * PAGE) &&
            this.translateAddress(address, write) === address;
        const counted = !wallClock && A.RETIRED_INSNS !== undefined;
        for (let pc = entry; ;) {
            if (this.shouldYield() && this.preempt(cpu, pc)) return { pc: yieldAddress, hot: true };
            let budget = SMC_BATCH_INSNS;
            const retired = counted ? this.cpuWord(cpu, A.RETIRED_INSNS!) >>> 0 : 0;
            if (counted) {
                const remaining = (this.cpuWord(cpu, A.PREEMPT_AT) - retired) >>> 0;
                if ((remaining === 0 || remaining > 0x7fffffff) && this.preempt(cpu, pc)) return { pc: yieldAddress, hot: true };
                budget = Math.min(remaining, budget);
            }
            const regs = this.words.subarray(firstReg, firstReg + 8);
            const result = runSmcPage(this.data, regs, pc, this.machine.eflags(cpu), budget, canAccess);
            if (!result.retired) return { pc, hot: true };
            pc = result.pc;
            for (const page of result.writtenPages) this.invalidateCode(page * PAGE, (page + 1) * PAGE);
            if (counted) this.setCpuWord(cpu, A.RETIRED_INSNS!, retired + result.retired);
            this.setCpuWord(cpu, A.FK, 0);
            this.setCpuWord(cpu, A.FR, result.flags & ARITHMETIC_FLAGS);
            this.setCpuWord(cpu, A.EIP, pc);
            if (result.quiet || result.retired < budget) return { pc, hot: !result.quiet };
        }
    }

    private shouldYield(): boolean {
        if (this.yieldRequested || this.cycleBudget[0] === 0) return true;
        const clock = this.machine.wallClock;
        return clock ? clock.now() >= this.wallDeadline : performance.now() >= this.sliceDeadline;
    }

    /**
     * True when the slice must end here. Ending it unwinds every translated frame, and the
     * thread later re-enters at return addresses that need translations of their own; a
     * deadline the timer wheel set only to fire host timers is served in place instead.
     * `publish` is false where the host registers are already the current state.
     */
    private yieldAtDeadline(cpu: number, eip: number, publish: boolean): boolean {
        if (!this.shouldYield()) return false;
        const clock = this.machine.wallClock;
        if (this.yieldRequested || this.cycleBudget[0] === 0 || !clock || !this.sliceCapped || !this.onTimerDeadline
            || !this.inbandTimers) return true;
        const now = clock.now();
        const end = this.sliceStart + WWT_SLICE_MS;
        if (now >= end) return true;
        if (publish) this.publishGuestState(cpu, eip);
        const ip = this.instruction_pointer[0], sp = this.reg32[4], fs = this.segment_offsets[4];
        const budget = this.onTimerDeadline();
        // A timer that redirected this thread or woke another needs the boundary.
        if (budget < 0 || this.yieldRequested || ip !== this.instruction_pointer[0] || sp !== this.reg32[4]
            || fs !== this.segment_offsets[4]) return true;
        const next = budget > 0 ? Math.min(end, now + Math.ceil(budget)) : end;
        this.sliceCapped = next < end;
        this.wallDeadline = next;
        this.armPreemption();
        this.contract.timerExtensions++;
        return false;
    }

    private preempt(cpu: number, eip: number): boolean {
        const A = this.machine.abi.cpu;
        if (this.machine.wallClock) {
            if (this.second) {
                // The stub that holds the lock ends by itself in a moment.
                if (this.second.lock.held) return false;
                if (this.second.calling || this.second.signalled) {
                    this.publishGuestState(cpu, eip);
                    if (!this.attend()) return true;
                }
                this.armPreemption();
            }
            if (!this.yieldAtDeadline(cpu, eip, true)) return false;
            this.contract.preemptYields++;
            this.publishGuestState(cpu, eip);
            return true;
        }
        // A provider without instruction budgets calls here at backward edges, with
        // PREEMPT_AT set to the frozen tick. Count those observed retirements only.
        if (A.RETIRED_INSNS === undefined) {
            this.instruction_counter[0]++;
            if (!this.shouldYield()) return false;
        }
        this.publishGuestState(cpu, eip);
        return true;
    }

    private retireEmulatedInstruction(cpu: number): void {
        const retired = this.machine.abi.cpu.RETIRED_INSNS;
        this.instruction_counter[0]++;
        if (retired !== undefined) this.setCpuWord(cpu, retired, this.instruction_counter[0]);
    }

    /** Diagnostic: a return address, a first-time target, or code translated before. */
    private classifyMiss(a: number): void {
        const m = this.mem8;
        const afterCall = (a >= 5 && m[a - 5] === 0xe8) || (a >= 6 && m[a - 6] === 0xff && (m[a - 5] & 0x38) === 0x10)
            || (a >= 2 && m[a - 2] === 0xff && (m[a - 1] & 0xf8) === 0xd0)
            || (a >= 3 && m[a - 3] === 0xff && (m[a - 2] & 0xf8) === 0x50);
        if (afterCall) this.contract.missAfterCall++; else this.contract.missOther++;
        if (this.missedOnce.has(a)) this.contract.missRepeat++; else this.missedOnce.add(a);
        if (this.resumedSlice) this.contract.missSinceResume++;
    }

    /** Bytes a RET at `at` pops after the return address, or -1 when `at` holds no RET. */
    private returnPop(at: number): number {
        if (at + 3 > this.mem8.length) return -1;
        const opcode = this.mem8[at];
        if (opcode === 0xc3) return 0;
        return opcode === 0xc2 ? this.mem8[at + 1] | (this.mem8[at + 2] << 8) : -1;
    }

    /** Exact OUT DX,EAX used by the BottleShip thunk stubs. A handler that needs nothing
     *  of the host works on the registers of the CPU that called, which may be the second one.
     *  Returns the next guest address, false when declined, null when not a stub. */
    private dispatchIntegerPort(cpu: number, eip: number): number | false | null {
        if (this.mem8[eip] !== 0xef || !this.io.ports[0xb077]?.write32) return null;
        const A = this.machine.abi.cpu;
        const regs = (cpu + A.GPR) >>> 2;
        if ((this.words[regs + 2] & 0xffff) !== 0xb077) return null;
        const native = this.wwtHypercall.directInteger;
        const dispatched = native?.dispatch(native.configAddress, cpu) ?? 0;
        if (dispatched <= 0) return dispatched < 0 ? false : null;
        const retired = A.RETIRED_INSNS;
        let next = eip + 1;
        let counter = retired === undefined ? this.instruction_counter[0] : this.cpuWord(cpu, retired) >>> 0;
        const pop = this.inlineReturn ? this.returnPop(next) : -1;
        const esp = this.words[regs + 4] >>> 0;
        if (pop >= 0 && esp + 4 <= this.mem8.length) {
            next = this.data.getUint32(esp, true);
            this.words[regs + 4] = esp + 4 + pop;
            this.instruction_counter[0] = counter = (counter + 1) >>> 0;
            this.contract.inlineReturns++;
        }
        this.contract.integerThunks++;
        this.setCpuWord(cpu, A.EIP, next);
        if (retired !== undefined) this.setCpuWord(cpu, retired, counter);
        return next;
    }

    private handleFault(cpu: number, code: number, eip: number, info: number): number | undefined {
        // Misses between a slice resuming and its first HLE call are mostly the outer frames
        // of an unwound stack re-entering at their return addresses.
        this.resumedSlice = false;
        // A stub that leaves for the host is done with its data.
        const main = cpu === this.cpu;
        const { second } = this;
        if (main && second) {
            second.lock.release();
            if (second.isContendedEnter(eip)) {
                const again = second.enterAgain(this.words[(cpu + this.machine.abi.cpu.GPR + 4) >>> 2]);
                if (again) return again;
                if (second.calling) {
                    // The owner may need the answer before it can leave. This thread comes back to the same trap.
                    this.publishGuestState(cpu, eip);
                    this.attend();
                    const yieldNow = this.yieldAtDeadline(cpu, this.instruction_pointer[0] >>> 0, false);
                    this.applyHostState(cpu);
                    return yieldNow ? this.machine.yieldAddress : this.instruction_pointer[0] >>> 0;
                }
            }
        }
        const F = this.machine.abi.fault;
        const directDeclined = code === F.PORT_OUT32 && (info | 0) < 0;
        if (code === F.PORT_OUT32) code = F.PRIVILEGED_INSTRUCTION;
        const portable = directDeclined ? false
            : code === F.PRIVILEGED_INSTRUCTION ? this.dispatchIntegerPort(cpu, eip) : null;
        if (typeof portable === "number") {
            if (!main || !this.yieldAtDeadline(cpu, portable, true)) return portable;
            this.contract.thunkYields++;
            this.publishGuestState(cpu, portable);
            this.previous_ip[0] = eip;
            return this.machine.yieldAddress;
        }
        this.publishGuestState(cpu, eip);
        this.previous_ip[0] = eip;

        const id = this.reg32[0];
        const esp = this.reg32[4] >>> 0;
        const returnAddress = esp + 4 <= this.mem8.length ? this.data.getUint32(esp, true) : 0;
        const portIo = (code === F.PRIVILEGED_INSTRUCTION || code === F.ILLEGAL_INSTRUCTION)
            && emulateWwtPortIo(this, eip, this.retirePortIo, portable !== false, this.allowOpenBus);
        if (portIo) {
            const index = (this.portCursor++ % (this.recentPorts.length / 6)) * 6;
            this.recentPorts[index] = id;
            this.recentPorts[index + 1] = eip;
            this.recentPorts[index + 2] = esp;
            this.recentPorts[index + 3] = returnAddress;
            this.recentPorts[index + 4] = this.instruction_pointer[0];
            this.recentPorts[index + 5] = this.reg32[4];
        }
        const privileged = ((code === F.GENERAL_PROTECTION || code === F.PRIVILEGED_INSTRUCTION)
            && emulateProtectedInstruction(this, this.data, eip))
            || ((code === F.GENERAL_PROTECTION || code === F.UNSUPPORTED)
                && emulateDescriptorInstruction(this, this.data, eip));
        if (!portIo && !privileged) {
            if (code === F.UNSUPPORTED) this.logUntranslatable(eip);
            if (this.faultCount++ < 8) this.logGuestFault(code, eip, info);
            const present = (this.cr[0] & 0x80000000) !== 0 && this.translateAddress(info, false, true) !== undefined;
            if (!deliverProtectedFault(this, this.data, F, code, eip, info, present)) return undefined;
        } else if (privileged) {
            this.retireEmulatedInstruction(cpu);
        }
        if (portIo) {
            this.contract.thunks++;
            // A handler that completed synchronously leaves EIP on the instruction after OUT.
            // Running that RET here is what the guest would execute next, including a parked
            // thunk whose [ESP] now names the spin loop.
            const after = (eip + 1) >>> 0;
            const pop = this.inlineReturn && this.mem8[eip] === 0xef && (this.instruction_pointer[0] >>> 0) === after
                ? this.returnPop(after) : -1;
            const esp = this.reg32[4] >>> 0;
            if (pop >= 0 && esp + 4 <= this.mem8.length) {
                this.instruction_pointer[0] = this.data.getUint32(esp, true);
                this.reg32[4] = esp + 4 + pop;
                this.retireEmulatedInstruction(cpu);
                this.contract.inlineReturns++;
            } else {
                this.contract.unwinds++;
            }
        }
        if (main && second) this.attend();
        const yieldNow = main && (this.in_hlt[0] !== 0 || this.yieldAtDeadline(cpu, this.instruction_pointer[0] >>> 0, false));
        this.applyHostState(cpu);
        if (yieldNow) {
            if (portIo) this.contract.thunkYields++;
            return this.machine.yieldAddress;
        }
        return this.instruction_pointer[0] >>> 0;
    }

    /** Once per address: the instruction the compiler could not translate, raised as #UD. */
    private logUntranslatable(eip: number): void {
        if (this.untranslatable.has(eip)) return;
        this.untranslatable.add(eip);
        const image = this.peImages.find(range => range.base <= eip && eip < range.end);
        const at = image ? `${image.name}+0x${(eip - image.base).toString(16)}` : `0x${eip.toString(16)}`;
        const bytes = Array.from(this.mem8.subarray(eip, eip + 15), value => value.toString(16).padStart(2, "0")).join(" ");
        console.warn(`[WWT] untranslatable instruction at ${at} bytes=[${bytes}]: raising #UD (STATUS_ILLEGAL_INSTRUCTION)`);
    }

    private logGuestFault(code: number, eip: number, info: number): void {
        const hex = (value: number) => (value >>> 0).toString(16);
        const regs = Array.from(this.reg32, hex);
        const bytes = Array.from(this.mem8.subarray(eip, eip + 15), value => hex(value).padStart(2, "0")).join(" ");
        console.warn(`[WWT] guest fault code=0x${hex(code)} eip=0x${hex(eip)} info=0x${hex(info)}`
            + ` flags=0x${hex(this.flags[0])} fs=0x${hex(this.segment_offsets[4])} bytes=[${bytes}]`
            + ` EAX=${regs[0]} ECX=${regs[1]} EDX=${regs[2]} EBX=${regs[3]}`
            + ` ESP=${regs[4]} EBP=${regs[5]} ESI=${regs[6]} EDI=${regs[7]}`);
        if (this.faultCount === 1) {
            const ports: string[] = [];
            for (let i = Math.max(0, this.portCursor - this.recentPorts.length / 6); i < this.portCursor; i++) {
                const at = (i % (this.recentPorts.length / 6)) * 6;
                ports.push(Array.from(this.recentPorts.subarray(at, at + 6), hex).join(":"));
            }
            const misses: string[] = [];
            for (let i = Math.max(0, this.missCursor - this.recentMisses.length); i < this.missCursor; i++) {
                misses.push(hex(this.recentMisses[i % this.recentMisses.length]));
            }
            console.warn(`[WWT] last ports (id:EIP:ESP:return:resume EIP:resume ESP) ${ports.join(" ")}; misses ${misses.join(" ")}`);
        }
    }
}
