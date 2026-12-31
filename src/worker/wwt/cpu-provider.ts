import { BottleShipMachine } from "./machine";
import type { PeAotStatus } from "./pe-aot-progress";
import type { PeCallRecorder } from "./pe-call-targets";
import type { BundlePeAot } from "./pe-aot-layer";
import { WwtCompiler, type CodeWrites } from "./translator";
import type { WwtMode } from "./mode";
import type { WwtWallClock } from "./wall-clock";
import type { HotCode, HotCodeStart } from "./hot-code";
import type { HeatCpu } from "./heat-sampler";
import { sha256Hex } from "../savestate/chunk-store";

export const WWT_ABI11_SHA256 = "8daa5cf90361a836b11d707999503317b792322cc1c10962df36f15457648b3e";
/** The same compiler source built with threads (wwt_abi11_threads.wasm). Empty: there is no such build, translate on one thread. */
export const WWT_ABI11_THREADS_SHA256: string = "f3823e1e3f5a4883278a342c44c8e471844879e70de440d6e3fb266faf6bf2af";

export interface WwtAbi {
    version: number;
    cpu64?: Record<string, number>;
    funcs64_section?: string;
    stop_address64?: number;
    yield_address64?: number;
    traps_section?: string;
    trap?: Record<string, number>;
    stop_address: number;
    yield_address: number;
    funcs_section: string;
    null_limit: number;
    native_layout: Record<string, number>;
    cpu: Record<string, number>;
    fault: Record<string, number>;
}

export interface WwtPeImageBounds {
    /** SHA-256 of the file. */
    digest?: string;
    base: number;
    end: number;
    executableRanges?: readonly { start: number; end: number }[];
    writableTail?: boolean;
}

export interface WwtModule {
    instance: WebAssembly.Instance;
}

export interface WwtMachine {
    abi: WwtAbi;
    memory: WebAssembly.Memory;
    table: WebAssembly.Table;
    natives: WebAssembly.ModuleImports;
    readonly translationStats?: Readonly<{ compiled: number; relinked: number; compilerMs: number; installMs: number; wasmBytes: number; runtimePeDemand?: number }>;
    linkedPeAot?(): { firstEntry: number; entries: number; sourcePages: number; codeWrites: CodeWrites; hot?: boolean }[];
    guestLimit: number;
    stopAddress: number;
    yieldAddress: number;
    zeroL2: number;
    storeMap: number;
    tickAddr: number;
    wallClock?: WwtWallClock;
    refreshWallTimers?: () => void;
    canWriteCode?: (pageAddress: number) => boolean;
    updateCodePermissions?(firstPage: number, endPage: number): boolean;
    setParkExit?(address: number, publish: (cpu: number, pc: number) => void): () => void;
    dispose?(): void;
    /** The guest memory is about to go to another program. */
    endProgram?(): void;
    codeEnd?: (address: number) => number;
    invalidateTranslationPages?(first: number, end: number, startByte?: number, endByte?: number): boolean;
    registerTransientCode?(start: number, end: number): void;
    canExecute?: (address: number) => boolean;
    onMiss?: (cpu: number, address: number) => number;
    onFault?: (cpu: number, code: number, eip: number, info: number) => number | undefined;
    onPreempt?: (cpu: number, eip: number) => boolean;
    onMmio?: (cpu: number, address: number, size: number, write: boolean) => number;
    /** Runs a page that keeps rewriting itself. Returns where to go on, and whether the page still does. */
    onHotSmc?: (cpu: number, eip: number) => { pc: number; hot: boolean };
    init(): Promise<void>;
    enableMmio(): boolean;
    newCpu(): number;
    freeCpu(cpu: number): void;
    nativeAlloc(size: number, alignment?: number): number;
    lookup(address: number): number;
    l1At(page: number): number;
    setL1(page: number, value: number): void;
    loadModuleSync(bytes: Uint8Array, name: string): WwtModule;
    loadPeAot(file: Uint8Array<ArrayBuffer>, name: string, executable: (address: number) => boolean,
        verifyCurrent: () => boolean, profile?: number[], fullImage?: WwtPeImageBounds,
        onStatus?: (status: PeAotStatus) => void, bundle?: BundlePeAot, allowCompile?: boolean | "background",
        skipSignal?: AbortSignal, inlineProfile?: Uint8Array<ArrayBuffer>, usualTargets?: Uint8Array<ArrayBuffer>): Promise<void>;
    recordCalls?(on: boolean): PeCallRecorder | undefined;
    readonly hotCode?: HotCode;
    keepsImages?: boolean;
    startHotCode?(program: string, start: HotCodeStart): void;
    heatCpu?(cpu: number): HeatCpu;
    eflags(cpu: number): number;
    run(cpu: number, eip: number): number;
}

/** Loads a compiler built with threads on the first call. It is optional: any failure means nothing is loaded. */
export function threadedCompilerLoader(url: string, sha256: string): () => Promise<WebAssembly.Module | undefined> {
    const load = async () => {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const bytes = await response.arrayBuffer();
        if (await sha256Hex(new Uint8Array(bytes)) !== sha256) throw new Error("unexpected SHA-256");
        return await WebAssembly.compile(bytes);
    };
    let loading: Promise<WebAssembly.Module | undefined> | undefined;
    return () => loading ??= load().catch((error: unknown) => {
        console.warn(`[WWT AOT] translating on one thread, no ${url}: ${String(error)}`);
        return undefined;
    });
}

export async function loadWwtProvider(base: string, guestLimit: number, mode: WwtMode | boolean = "fast"): Promise<BottleShipMachine> {
    const prefix = base.endsWith("/") ? base : base + "/";
    const fast = mode === "fast";
    if (typeof SharedArrayBuffer === "undefined" || globalThis.crossOriginIsolated === false) {
        throw new Error("WWT needs cross-origin isolation (COOP and COEP) for shared WebAssembly memory");
    }
    const compiler = await WwtCompiler.load(prefix + "wwt_abi11.wasm",
        fast ? "fast" : mode === true ? "protected-flat" : "protected");
    if (compiler.cacheId !== WWT_ABI11_SHA256) {
        throw new Error("Unexpected SHA-256 for the pinned WWT ABI11 provider");
    }
    if (fast ? compiler.abi.version !== 11 : compiler.abi.version !== 12) {
        throw new Error(`Unexpected WWT ABI ${compiler.abi.version} for the selected execution mode`);
    }
    const debug = globalThis as { __wwtRegionWindow?: number; __wwtRegionOpt?: number };
    const machine = new BottleShipMachine(compiler, guestLimit,
        fast ? 0x40000 : debug.__wwtRegionWindow, fast ? 0 : debug.__wwtRegionOpt);
    if (fast && WWT_ABI11_THREADS_SHA256) {
        machine.loadThreadedCompiler = threadedCompilerLoader(prefix + "wwt_abi11_threads.wasm", WWT_ABI11_THREADS_SHA256);
    }
    try {
        await machine.init();
        await machine.wallClock?.init();
        return machine;
    } catch (error) {
        machine.dispose();
        throw error;
    }
}
