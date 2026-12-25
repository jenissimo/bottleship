import { crtMath } from "../modules/crt-math-functions";
import type { WwtMachine } from "./cpu-provider";
import { lockWaiter, processorWaker } from "./processors/stub-lock";

const ABI_VERSION = 1;
const PAGE_SIZE = 0x14000;
const STACK_SIZE = 0x10000;
/** Real time after which a clock read republishes the guest clock; bounds how far a polled
 *  QPC/GetTickCount can lag the host (performance.now() itself resolves to ~5 us). */
const CLOCK_REPUBLISH_MS = 0.05;
/**
 * Handlers whose data the guest's own stubs change too: Interlocked* and the uncontended critical
 * section. Between two processors only those stubs and the host's functions keep the order.
 */
// @transient(constant set)
const ONE_PROCESSOR_HANDLERS = new Set([7, 8, 9, 10, 11, 12]);
/** In place of the offset of a retired count the CPU does not keep (hypercall.rs). */
const NO_RETIRED = 0xffff_ffff;

interface HypercallExports extends WebAssembly.Exports {
    __stack_pointer: WebAssembly.Global;
    abi_version(): number;
    supports_handler(handlerId: number): number;
    dispatch(page: number, storeMap: number, cpuStateBase: number, functionId: number): number;
    guest_span_readable(cpuStateBase: number, address: number, length: number): number;
    dispatch_integer_native(config: number, wwtCpu: number): number;
}

export interface WwtHypercall {
    /** For one more instance over the same memory, with a page and a stack of its own. */
    readonly module: WebAssembly.Module;
    readonly pageBytes: number;
    readonly stackBytes: number;
    readonly pageAddress: number;
    /** The next clock read is not served from the page as it is. */
    expireClock(): void;
    readonly d3d9ArenaExports: WebAssembly.Exports;
    readonly directInteger?: {
        readonly configAddress: number;
        dispatch(configAddress: number, wwtCpu: number): number;
    };
    supportsHandler(handlerId: number): boolean;
    dispatch(functionId: number): boolean;
    dispatchInteger(functionId: number): boolean | null;
}

/**
 * What `dispatch_integer_native` needs of a processor (hypercall.rs). `retired`: the offset of its count, if it keeps one.
 */
export function allocateHandlerConfig(machine: WwtMachine, page: number, hostState: number, retired: number | undefined): number {
    const { GPR, FPU_TOP, FPU_TAG, FPU_ST, FPU_I64_VALID } = machine.abi.cpu;
    const fpu = [FPU_TOP, FPU_TAG, FPU_ST].every(offset => offset > 0) ? [FPU_TOP, FPU_TAG, FPU_ST, FPU_I64_VALID ?? 0] : [0, 0, 0, 0];
    const config = [page, machine.storeMap, hostState, GPR, retired ?? NO_RETIRED, Number(!!machine.wallClock), ...fpu];
    const address = machine.nativeAlloc(4 * config.length, 4);
    new Uint32Array(machine.memory.buffer, address, config.length).set(config);
    return address;
}

async function loadWasmAsset(file: string): Promise<ArrayBuffer> {
    const base = import.meta.env?.BASE_URL ?? "/";
    const response = await fetch(base + file);
    if (!response.ok) throw new Error(`WWT could not load ${file} (${response.status})`);
    return response.arrayBuffer();
}

export async function installWwtHypercall(
    machine: WwtMachine,
    guestSize: number,
    cpuStateBase: number,
    assets?: { hypercall: BufferSource; d3d9Arena: BufferSource },
    processors = 1,
): Promise<WwtHypercall> {
    const [bytes, arenaBytes] = await Promise.all([
        assets?.hypercall ?? loadWasmAsset("wwt-hypercall.wasm"),
        assets?.d3d9Arena ?? loadWasmAsset("wwt-d3d9-arena.wasm"),
    ]);
    if (!Number.isSafeInteger(machine.storeMap) || machine.storeMap < machine.guestLimit) {
        throw new Error("WWT provider did not expose its native store map");
    }
    if (!Number.isSafeInteger(cpuStateBase) || cpuStateBase < machine.guestLimit ||
        (cpuStateBase & 0xfff) !== 0 || cpuStateBase + 0x1000 > machine.memory.buffer.byteLength) {
        throw new Error("WWT CPU compatibility state must be in reserved native memory");
    }
    const pageAddress = machine.nativeAlloc(PAGE_SIZE, 64);
    const stackBottom = machine.nativeAlloc(STACK_SIZE, 64);
    // Between publishes the clock handlers interpolate from retired instructions with an
    // upper-bound slope, so a guest that polls the clock in a loop sees it nearly stand still
    // and leaves the loop only at the next publish. The ticker cell steps every 3-5 ms in a
    // browser worker, which made every QPC/timeGetTime wait overshoot by most of a step.
    let publishedAtMs = -Infinity;
    const refreshClock = () => {
        if (!machine.refreshWallTimers) return;
        const now = performance.now();
        if (now - publishedAtMs < CLOCK_REPUBLISH_MS) return;
        // RDTSC reads the ticker cell, which can remain frozen in a background tab.
        machine.wallClock?.publish(now);
        machine.refreshWallTimers();
        publishedAtMs = now;
    };
    const { module, instance } = await WebAssembly.instantiate(bytes, { env: {
        memory: machine.memory, refresh_clock: refreshClock, crt_math: crtMath, wait_for_lock: lockWaiter(machine.memory),
        wake_processors: processorWaker(machine.memory),
        // Only another processor's thread waits or signals without the scheduler.
        wake_waiters: () => {}, sleep_processor: () => 0,
    } });
    const wasm = instance.exports as HypercallExports;
    if (wasm.abi_version?.() !== ABI_VERSION) throw new Error("WWT hypercall ABI mismatch");
    wasm.__stack_pointer.value = stackBottom + STACK_SIZE;
    const storeMap = machine.storeMap;
    const page = new Uint8Array(machine.memory.buffer, pageAddress, PAGE_SIZE);
    const dispatch = (id: number) => {
        if (id > 0 && id < 0x10000) {
            const handler = page[id < 4096 ? 0x100 + id : 0x4000 + id - 4096];
            if (handler === 1 || handler === 3) refreshClock();
        }
        return wasm.dispatch(pageAddress, storeMap, cpuStateBase, id) !== 0;
    };
    const supported = Uint8Array.from({ length: 256 }, (_unused, id) =>
        processors > 1 && ONE_PROCESSOR_HANDLERS.has(id) ? 0 : wasm.supports_handler(id));
    const { GPR, RETIRED_INSNS, SIZE } = machine.abi?.cpu ?? {};
    let directInteger: WwtHypercall["directInteger"];
    const isField = (offset: number, size: number) =>
        Number.isInteger(offset) && offset >= 0 && offset % 4 === 0 && offset + size <= SIZE!;
    if (GPR !== undefined && SIZE !== undefined && isField(GPR, 32) &&
        (RETIRED_INSNS === undefined || isField(RETIRED_INSNS, 4))) {
        const configAddress = allocateHandlerConfig(machine, pageAddress, cpuStateBase, RETIRED_INSNS);
        directInteger = { configAddress, dispatch: wasm.dispatch_integer_native };
    }

    // The D3D9 arena owns its buffers. Its original DrawUP kernel gets a single
    // guarded copy from WWT memory using the crate's existing GuestMem interface.
    const guest = new Uint8Array(machine.memory.buffer, 0, guestSize);
    let arenaMemory: WebAssembly.Memory;
    const { instance: arena } = await WebAssembly.instantiate(arenaBytes, { env: {
        read_guest: (address: number, destination: number, length: number): number => {
            const src = address >>> 0, dst = destination >>> 0, size = length >>> 0;
            const memory = new Uint8Array(arenaMemory.buffer);
            if (src + size > guestSize || dst + size > memory.length || !wasm.guest_span_readable(cpuStateBase, src, size)) return 0;
            memory.set(guest.subarray(src, src + size), dst);
            return 1;
        },
    } });
    arenaMemory = arena.exports.memory as WebAssembly.Memory;
    (arena.exports.initialize_guest_reader as () => void)();

    return {
        module,
        pageBytes: PAGE_SIZE,
        stackBytes: STACK_SIZE,
        pageAddress,
        expireClock: () => { publishedAtMs = -Infinity; },
        d3d9ArenaExports: arena.exports,
        directInteger,
        supportsHandler: id => supported[id] === 1,
        dispatch,
        dispatchInteger: id => {
            if (id <= 0 || id >= 0x10000 || page[8] === 0) return null;
            const handler = page[id < 4096 ? 0x100 + id : 0x4000 + id - 4096];
            if ((handler >= 17 && handler <= 45) || supported[handler] !== 1) return null;
            return dispatch(id);
        },
    };
}
