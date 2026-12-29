import { keepFilesInMemoryWhenBlocked } from "./runtime/filesystem/memory-opfs";
import { keepReadOrder } from "./runtime/filesystem/read-order";
import { parseIoProfile, profileChunkOrder, type WgbIoPolicy } from "@bottleship/formats/wgb/io-profile";
import { WwtEmulator } from "./wwt/emulator";
import type { PeAotProgress } from "./wwt/pe-aot-progress";
import { bundlePeAot } from "./wwt/pe-aot-layer";
import { offerDesktopMode } from "./core/desktop-mode";
import { guestProcessorCount, setGuestCpuMhz, V86_CPU_MHZ } from "./core/guest-cpu-identity";
import { ThunkGenerator } from "./core/thunking/thunk-generator";
import { adoptFreshGuestMemory } from "./core/memory/guest-page-dirty";
import { noteBootError, noteBootIdentity, restorePendingAtEntry, savestatesEnabled, type BundleEntryKey } from "./savestate/host";
import { RestoreFailed } from "./savestate/session";
import { registerCoreParticipants } from "./savestate/core-participants";
import { Process } from "./core/process";
import { System, type GuestImagePatch } from "./core/system";
import { applyHostJitMode, isHostJitMode, type HostJitMode } from "../utils/host-jit-policy";
import { childProcessHistory, stopChildProcesses, setChildSessionPublisher, setChildBootContext, setChildRegistrySink, forwardRegistryToChildren, win32ErrorOf, type ChildBoot, type ChildProcessPreparation } from "./core/child-process";
import { ChildStartupGate } from "./core/child-startup";
import { createChildVfsClient } from "./core/child-vfs";
import { adoptProcessIdentity } from "./core/process-identity";
import { adoptProcessStartupInfo } from "./core/process-startup-info";
import { adoptProcessIpc, beginProcessIpcLifetime } from "./core/process-ipc";
import { adoptProcessNetworkNamespace, getProcessNetworkNamespace, beginProcessNetworkLifetime, finishProcessNetworkLifetime, flushProcessNetworkNamespace } from "./core/process-network";
import type { RegistryMutation } from "./runtime/filesystem/registry";
import { ChildSessionTransport } from './core/child-session';
import { ChildFrameClock } from './core/child-frame-clock';

let childBoot: ChildBoot | null = null;
let childStartupGate: ChildStartupGate<ChildProcessPreparation> | null = null;
let childSessionTransport: ChildSessionTransport | null = null;
/** Owner writes that reached this child before its store was restored. */
const pendingRegistryDown: RegistryMutation[] = [];
let childRegistryReady = false;
let childFrameClock: ChildFrameClock | null = null;
let childImageReady: Promise<void> | null = null;
let resolveChildImageReady: (() => void) | null = null;
const postToParent = (self as unknown as Worker).postMessage.bind(self);
self.postMessage = ((message: any, options?: Transferable[] | StructuredSerializeOptions) => {
  if (childSessionTransport) childSessionTransport.post(message, Array.isArray(options) ? options : options?.transfer);
  else postToParent(message, options as Transferable[]);
}) as typeof self.postMessage;
setChildSessionPublisher((port, record) => {
  System.getInstance().inputManager.setInputBuffer(null);
  (self as unknown as Worker).postMessage({ type: 'child_session', port, imagePath: record.imagePath, record }, [port]);
}, () => System.getInstance().releaseChildSessionBroker());
/** Set by the page (set_jit_policy) or inherited by a child; applied at every v86 init. */
// @transient(host JIT policy from the page, applies to every session in this worker by design)
let hostJitMode: HostJitMode = "on";
const wwtOnly = import.meta.env.VITE_CPU_BACKEND !== "v86";
// @transient(worker CPU backend applies to all guest sessions in this worker)
let cpuBackend: "v86" | "wwt" = wwtOnly ? "wwt" : "v86";
// @transient(a worker cannot replace its initialized CPU backend in place)
let cpuBackendLocked = false;
// @transient(explicit page CPU mode; manifests are resolved independently on each boot)
let requestedWwtMode: WwtMode | undefined;
// @transient(explicit page or deployment compatibility override across game switches)
let requestedWwtMemory: unknown = import.meta.env.VITE_WWT_MEMORY;
// @transient(explicit page AOT layout carried into the CPU mode choice)
let requestedWwtLinkage: unknown;
// @transient(mode of the live CPU instance, updated when that runtime is replaced)
let activeWwtMode: WwtMode = "fast";
// @transient(processors of the live CPU instance, updated when that runtime is replaced)
let activeWwtProcessors = 1;
// @transient(game that the default number of processors was chosen for, set again with every load)
let processorsChosenFor: string | undefined;
const wwtModeFor = (manifest?: WgbManifest): WwtMode =>
  resolveWwtMode(requestedWwtMode, manifest?.emulator?.wwtMode, requestedWwtMemory, requestedWwtLinkage);
const chooseWwtProcessors = (mode: WwtMode, manifest?: WgbManifest, program?: Uint8Array): Promise<number> => {
  const wanted = manifest?.emulator?.processors;
  processorsChosenFor = manifest && processorsAreLeftToHost(wanted) ? resolveGameId(manifest) : undefined;
  return resolveWwtProcessors(mode, wanted, { id: processorsChosenFor, program });
};
/** A crash with a second processor that no thread ever used is none of its doing. */
const noteCrashForProcessors = async (cpu: WwtEmulator["cpu"], notice: Record<string, unknown>): Promise<void> => {
  if (processorsChosenFor === undefined || (activeWwtProcessors === 2 && !cpu.second?.used)) return;
  if (await noteProcessorCrash(processorsChosenFor, activeWwtProcessors)) notice.nextWithOneProcessor = true;
};
execHealth.setSinks((hint) => self.postMessage(hint), (snapshot) => {
  statsOverlay.setExecHealth(snapshot);
  const update = statsOverlay.hostSnapshot(snapshot);
  if (update) self.postMessage(update);
});
setChildBootContext(() => ({
  jitMode: hostJitMode,
  jitReason: execHealth.getPolicyReason(),
  cpuBackend,
  wwtMode: activeWwtMode,
  wwtProcessors: activeWwtProcessors,
  processorsChosenFor,
  config: EmulatorConfig.getInstance().snapshotForChild(),
  registry: System.getInstance().registry.serialize(),
  sessionObjects: shareObjects(),
  debugFlags: appliedWorkerFlags(),
}));
setChildRegistrySink((mutation, childId) => System.getInstance().registry.applyMutation(mutation, { from: 'child', id: childId }));
(globalThis as Record<string, unknown>).__childProcesses = childProcessHistory;

// Which guest thread is driving a given VFS read — the shared-cursor question can only
// be answered where every file API converges, not at one API's fast path.
(globalThis as unknown as { __curTid?: () => number }).__curTid = () => {
    try { return System.getInstance().scheduler.getCurrentThread()?.id ?? -1; } catch { return -1; }
};
import { APIRegistry } from "./core/api-registry";
import { memoryWatch } from "./core/memory/memory-watch";
import { memWriteTrap } from "./core/memory/mem-write-trap";
import { Kernel32 } from "./modules/kernel32";
import { adoptNamedObjects, namedObjects, type NamedObjectSpec } from "./modules/kernel32/named-objects";
import { adoptInheritedHandles, shareObjects } from "./modules/kernel32/inherited-handles";
import { User32 } from "./modules/user32";
import { GDI32 } from "./modules/gdi32";
import { bundledFontsReady, loadBundledFonts } from "./modules/gdi32/bundled-fonts";
import { installWindowsFonts } from "./modules/gdi32/installed-fonts";
import { ensureTempDirectories } from "./modules/kernel32/file-io-path";
import { D3D9 } from "./modules/d3d9";
import { Advapi32 } from "./modules/advapi32";
import { Ntdll } from "./modules/ntdll";
import { DSound } from "./modules/dsound";
import { WinMM } from "./modules/winmm";
import { Ole32 } from "./modules/ole32";
import { Oleaut32 } from "./modules/oleaut32";
import { Oledlg } from "./modules/oledlg";
import { DDraw } from "./modules/ddraw";
import { getOverlayCompositePlan } from "./modules/user32/dialog-overlay";
import { getGdiMenuLayer } from "./modules/user32/menu-bar";
import { dropVideoPlaneDirty, getVideoPlanePlan, isVideoPlaneDirty, notifyVideoPlaneComposited } from "./video/video-plane-policy";
import { getVirtualScreenRect } from "./modules/user32/shared-state";
import { guestViewOnPlane, setGuestView, setPresentRectListener } from "./backends/webgpu/shared/present-geometry";
import { flushHeldWindowDCs } from "./modules/user32/window";
import { DInput } from "./modules/dinput";
import { DPlayX } from "./modules/dplayx";
import { Dpnet } from "./modules/dpnet/dpnet";
import { Dpnlobby } from "./modules/dpnlobby/dpnlobby";
import { MSS32 } from "./modules/mss32";
import { SmackW32 } from "./modules/smackw32";
import { BinkW32 } from "./modules/binkw32";
import { Lgvid } from "./modules/lgvid";
import { Glide2x } from "./modules/glide2x";
import { OpenGL32 } from "./modules/opengl32";
import { Glu32 } from "./modules/glu32";
import { Wsock32 } from "./modules/wsock32";
import { Shell32 } from "./modules/shell32";
import { Shfolder } from "./modules/shfolder";
import { Shlwapi } from "./modules/shlwapi";
import { Comdlg32 } from "./modules/comdlg32";
import { Comctl32 } from "./modules/comctl32";
import { Version } from "./modules/version";
import { W32skrnl } from "./modules/w32skrnl";
import { Msvcrt } from "./modules/msvcrt";
import { Msvcp90 } from "./modules/msvcp90";
import { Msvcp140 } from "./modules/msvcp140";
import { Msvcp60 } from "./modules/msvcp60";
import { Crtdll } from "./modules/crtdll";
import { Winspool } from "./modules/winspool";
import { Dwmapi } from "./modules/dwmapi";
import { Riched32 } from "./modules/riched32";
import { Wtsapi32 } from "./modules/wtsapi32";
import { Pdh } from "./modules/pdh";
import { Powrprof } from "./modules/powrprof";
import { Faultrep } from "./modules/faultrep";
import { X3DAudio1_7 } from "./modules/x3daudio1_7";
import { XAudio2_7 } from "./modules/xaudio2_7";
import { Secur32 } from "./modules/secur32";
import { Msacm32 } from "./modules/msacm32";
import { Imm32 } from "./modules/imm32";
import { Msimg32 } from "./modules/msimg32";
import { Wing32 } from "./modules/wing32";
import { D3dxof } from "./modules/d3dxof";
import { Uxtheme } from "./modules/uxtheme";
import { Wintrust } from "./modules/wintrust";
import { Crypt32 } from "./modules/crypt32";
import { BCrypt } from "./modules/bcrypt";
import { Ws2_32 } from "./modules/ws2_32";
import { Psapi } from "./modules/psapi";
import { Iphlpapi } from "./modules/iphlpapi";
import { Tapi32 } from "./modules/tapi32";
import { Setupapi } from "./modules/setupapi";
import { Hid } from "./modules/hid";
import { Combase } from "./modules/combase";
import { Shcore } from "./modules/shcore";
import { Kernelbase } from "./modules/kernelbase";
import { XInput1_3 } from "./modules/xinput1_3";
import { Netapi32 } from "./modules/netapi32";
import { ImageHlp } from "./modules/imagehlp";
import { DbgHelp } from "./modules/dbghelp";
import { Wininet } from "./modules/wininet";
import { IFC20 } from "./modules/ifc20";
import { GdiPlus } from "./modules/gdiplus";
import { Bass } from "./modules/bass";
import { D3D8 } from "./modules/d3d8";
import { D3dim700 } from "./modules/d3dim700";
import { D3dx9 } from "./modules/d3dx9";
import { OpenAL, ALUT } from "./modules/openal/openal";
import { Quartz } from "./modules/quartz";
import { DMusic } from "./modules/dmusic";
import { Amstream } from "./modules/amstream";
import { A3d } from "./modules/a3d";
import { Avifil32 } from "./modules/avifil32";
import { Rpcrt4 } from "./modules/rpcrt4";
import { Msvfw32 } from "./modules/msvfw32";
import { createBootloader, createGDT } from "./core/bootloader";
import { extractAppIcon } from "./modules/kernel32/icon-extractor";
import {
  EMU_MEMORY_SIZE,
  EMU_VGA_MEMORY_SIZE,
  EMU_SCHEDULER_INTERVAL_MS,
  EMU_HEARTBEAT_INTERVAL_MS,
  EMU_AUDIO_SAMPLE_UPDATE_INTERVAL_MS,
  EMU_NATIVE_VIDEO_DLLS
} from "./core/cpu/emulator-config";
import { applyLayers, LayerRefusal } from "./runtime/filesystem/bundle-layers";
import { openLayerFiles } from "./runtime/filesystem/layer-files";
import { copySavesOnce } from "./runtime/filesystem/layer-saves";
import { layerSavesId, nameList } from "@bottleship/formats/wgb/content-layers";
import { MAX_WGB_ENTRYPOINT_BYTES } from "@bottleship/formats/wgb/limits";
import { WgbLoader, buildRomIndex, readBundleShaders, readEntrypointBytes, type WgbManifest, type WgbWriteFileSpec } from "./runtime/filesystem/wgb-loader";
import { parseWwtMode, resolveWwtMode, type WwtMode } from "./wwt/mode";
import { processorsAreLeftToHost, resolveWwtProcessors } from "./wwt/processors/processor-count";
import { noteProcessorCrash } from "./wwt/processors/processor-crashes";
import { WgbCache } from "./runtime/filesystem/wgb-cache";
import { isImportedBundleUrl, shouldPersistBundleUrl } from "./runtime/filesystem/wgb-cache-policy";
import { detectSourceFormat, sniffBlobHead } from "@bottleship/repack/detect";
import { blobRandomAccess } from "./runtime/filesystem/installer-opfs";
import { InnoFormatError } from "@bottleship/formats/inno";
import { SabIoSource } from "./runtime/filesystem/sab-io-source";
import type { CachedSource } from "./runtime/filesystem/cached-source";
import { RegistryPersistence } from "./runtime/filesystem/registry-persistence";
import { resolveGameId, gameIdToContainerDir } from "@bottleship/formats/wgb/container-id";
import { aotCache } from "./core/cpu/aot-cache";
import { pipelineLibrary } from "./backends/webgpu/shared/pipeline-library";
import { PathPolicy } from "./runtime/filesystem/path-policy";
import { readChangedImage } from "./runtime/filesystem/boot-image";
import { buildStagedBundle, inspectBundle, finalizeBundle, readStagedEntry, stagedProcessorAdvice, type BuildSource, type FinalizeDestination } from "./runtime/filesystem/wgb-build";
import { TimeService } from "./runtime/time";
import { resolveMessageBox } from "./runtime/dialog-bridge";
import { Logger, LogLevel, LogCategory } from "./core/logger";
import { createTickYield } from "./core/host-task";
import { recordGpuError, resetGpuErrors } from "./core/gpu-error-log";
import { resetDeviceLossContract } from "./core/gpu/gpu-device-loss-contract";
import { createStreamingWasmLoader } from "./core/wasm-loader";
import { WebGPUBackend } from "./backends/webgpu/webgpu-backend";
import { profiler } from "./core/profiler";
import { frameProfiler } from "./core/frame-profiler";
import { frameVarianceDiagnostics } from "./core/frame-variance-diagnostics";
import { framePacer } from "./core/frame-pacer";
import { EmulatorConfig } from "./core/emulator-config-manager";
import { configureNetplay, sendRoomComms } from "./net/configure-netplay";
import { lanNetwork } from "./net/lan-network";
import { networkConsent } from "./net/network-consent";
import type { NetworkStatus } from "../network-config";
import { logQualityGapsOnce, activeQualityBackend, onQualityBackendChanged, internalScaleSupport } from "./backends/webgpu/shared/quality-capabilities";
import type { QualityConfig } from "./core/quality-config";
import { videoEngine } from "../video/video-engine";
import { preemptionManager } from "./core/cpu/preemption-manager";
import { writeGuestCode } from "./core/memory/guest-code";
import { statsOverlay } from "./core/stats-overlay";
import { execHealth, type JitReason } from "./core/execution-health";
import { workerTime } from "./core/worker-time-accounting";
import { readEip, readRetiredInsns } from "./core/cpu/cpu-views";
import { hypercallDataManager } from "./core/cpu/hypercall-data";
import { d3d9WasmArena } from "./backends/webgpu/d3d9/d3d9-wasm-arena";
import { bootMark, dumpBootTimeline } from "./core/boot-timer";
import { setBootOverlayActive } from "./runtime/boot-status";
import { ThreadState } from "./core/scheduler/types";
import { allocateMainStack, mainStackReserve } from "./core/scheduler/main-stack";
import { libHleManager } from "./core/hle-lib/lib-hle-manager";
import { hookRegistry } from "./core/hooks";
import { Galaxy } from "./modules/galaxy";
import { registerFastPathMessageFunctions } from "./modules/user32/message";
import { registerFastPathFileIOFunctions } from "./modules/kernel32/file-io";
import { registerFastPathSyncFunctions } from "./modules/kernel32/sync";
import { registerFastPathTimeFunctions } from "./modules/kernel32/time/time";
import { registerFastPathLocaleFunctions } from "./modules/kernel32/locale";
import { registerFastPathHeapFunctions, registerFastPathVirtualQuery, allocateHeapSlab, resetHeapSlab } from "./modules/kernel32/memory";
import { registerFastPathMsvcrtFunctions } from "./modules/msvcrt";
import { registerFastPathPointerFunctions } from "./modules/kernel32/exception";
import { registerFastPathProcessFunctions } from "./modules/kernel32/process/process";
import { registerFastPathThreadInformation } from "./modules/ntdll/thread-information";
import { prePopulateGetProcAddressCache, registerFastPathModuleFunctions, ensureGetProcAddressDynamicExports } from "./modules/kernel32/module/module";
import { loadedHleModules, materializedHleModules, materializeHleModuleImages } from "./core/hle-module-images";
import { KERNEL32_VISTA_WARMUP_EXPORTS } from "./api/kernel32-vista-supplement";
// Load diagnostics commands (exposes frameDiagnostics to console)
import "./core/diagnostics-commands";
import { handleDbgCommand } from "./core/debug/dbg-commands";
import { debugSession } from "./core/debug/debug-session";
import { harnessService } from "./harness/service";
import { readPeHeaders } from "@bottleship/formats/pe";
import { HARNESS_RPC, HARNESS_CANCEL } from "./harness/rpc";
import "./harness/commands"; // side-effect: register all harness commands
import { appliedWorkerFlags, noteAppliedWorkerFlag } from "./harness/cmds/dbg";
// onmessage handler families (static imports — worker bundled with inlineDynamicImports).
import { handleAudioBridgeMessage } from "./worker-handlers/audio-bridge";
import { handleLoggingMessage } from "./worker-handlers/logging";
import { handleDebugMonitorMessage } from "./worker-handlers/debug-monitor";
import { handleRegistryMessage } from "./worker-handlers/registry";

bootMark("worker-script-start");

// Catch unhandled promise rejections in worker (captures truncated browser errors with full message)
self.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
    const reason = event.reason;
    const msg = reason?.message ?? reason?.toString?.() ?? String(reason ?? '(empty)');
    const stack = reason?.stack ?? '';
    Logger.error(LogCategory.SYSTEM,
        `[WORKER] Unhandled rejection: ${msg}${stack ? '\n' + stack : ''}`);
    event.preventDefault();
});

// Capture v86 WASM hard traps (e.g. "RuntimeError: memory access out of bounds" from
// main_loop) with the guest CPU state at fault time. A WASM trap bypasses our #PF/SEH
// path entirely, and v86 re-schedules do_tick so the trap storms (the JS thread wedges →
// black screen). We snapshot EIP + bytes + last thunks once, post it to the host, and
// stop v86 to break the storm so the state stays inspectable.
let __wasmTrapReported = false;
self.addEventListener('error', (event: ErrorEvent) => {
    const msg = event?.message ?? String(event?.error ?? '');
    if (__wasmTrapReported || !/out of bounds|RuntimeError|unreachable/i.test(msg)) return;
    __wasmTrapReported = true;
    try {
        const sys = System.getInstance();
        const v86: any = sys.process?.v86;
        const cpu = v86?.cpu || v86?.v86?.cpu;
        const mem8 = v86?.mem8 || cpu?.mem8;
        const eip = (cpu?.instruction_pointer?.[0] ?? 0) >>> 0;
        const esp = (cpu?.reg32?.[4] ?? 0) >>> 0;
        let bytes = '';
        if (mem8 && eip + 24 <= mem8.length) bytes = Array.from(mem8.slice(eip, eip + 24)).map((b: any) => b.toString(16).padStart(2, '0')).join(' ');
        const recent = (sys.process?.dispatcher as any)?.getLastWinApiCalls?.(10) ?? [];
        // Stack words around ESP — a wild EIP usually came from a RET popping a garbage
        // return address; the offending value is typically at [ESP-4] (just-popped) or [ESP].
        const stack: string[] = [];
        if (mem8 && cpu?.reg32 && esp >= 16 && esp + 32 <= mem8.length) {
            const view = new DataView(mem8.buffer, mem8.byteOffset, mem8.byteLength);
            for (let i = -2; i < 6; i++) stack.push(`[ESP${i < 0 ? i * 4 : '+' + i * 4}]=0x${(view.getUint32(esp + i * 4, true) >>> 0).toString(16)}`);
        }
        const regs = cpu?.reg32 ? `eax=0x${(cpu.reg32[0] >>> 0).toString(16)} ecx=0x${(cpu.reg32[1] >>> 0).toString(16)} edx=0x${(cpu.reg32[2] >>> 0).toString(16)} ebx=0x${(cpu.reg32[3] >>> 0).toString(16)} ebp=0x${(cpu.reg32[5] >>> 0).toString(16)} esi=0x${(cpu.reg32[6] >>> 0).toString(16)} edi=0x${(cpu.reg32[7] >>> 0).toString(16)}` : '';
        // Per-thread saved context EIPs — reveals if an async-wake restored a corrupt EIP.
        const sched: any = sys.scheduler;
        const threads: string[] = [];
        try { for (const [id, t] of (sched?.threads ?? new Map())) threads.push(`T${id}:state=${t.state},ctxEip=0x${((t.context?.eip ?? 0) >>> 0).toString(16)},ctxEsp=0x${((t.context?.esp ?? 0) >>> 0).toString(16)}`); } catch { /* */ }
        const curTid = sched?.currentThreadId ?? sched?.getCurrentThreadId?.();
        const info = `[WASM-TRAP] ${msg} | EIP=0x${eip.toString(16)} ESP=0x${esp.toString(16)} curThread=${curTid} | ${regs} | stack=[${stack.join(' ')}] | threads=[${threads.join(' | ')}] | last10thunks=${JSON.stringify(recent)}`;
        Logger.error(LogCategory.SYSTEM, info);
        // Keep the rich wasm_trap message for back-compat (harness/console diagnostics).
        try { (self as unknown as Worker).postMessage({ type: 'wasm_trap', message: info, eip, esp, bytes, recent, stack, regs, threads, curTid }); } catch { /* */ }
        // Route through the single crash funnel so the host shows the crash dialog
        // (with a copyable report) AND the harness 'fault' event fires — same as every
        // other crash class. Build structured regs/stackDump for the report.
        const regsObj = cpu?.reg32 ? {
            ecx: cpu.reg32[1] >>> 0, ebx: cpu.reg32[3] >>> 0, esp: cpu.reg32[4] >>> 0,
            ebp: cpu.reg32[5] >>> 0, esi: cpu.reg32[6] >>> 0, edi: cpu.reg32[7] >>> 0,
        } : null;
        const stackDump: number[] = [];
        if (mem8 && esp >= 0 && esp + 128 <= mem8.length) {
            const view = new DataView(mem8.buffer, mem8.byteOffset, mem8.byteLength);
            for (let i = 0; i < 32; i++) stackDump.push(view.getUint32(esp + i * 4, true) >>> 0);
        }
        try {
            System.getInstance().reportGuestCrash({
                reason: `WASM trap: ${msg}`,
                eip,
                threadId: typeof curTid === 'number' ? curTid : null,
                fault: { regs: regsObj, recentCalls: recent.map((r: any) => typeof r === 'string' ? r : JSON.stringify(r)), gameEsp: esp, stackDump, lastThunk: recent.length ? String(recent[recent.length - 1]) : '' },
            });
        } catch { /* reportGuestCrash also stops v86; fall through to the guard below */ }
        try { v86?.stop?.(); } catch { /* */ }
    } catch (e) { try { (self as unknown as Worker).postMessage({ type: 'wasm_trap', message: msg + ' (state read failed: ' + (e as Error)?.message + ')' }); } catch { /* */ } }
});

// Expose profiler to console for debugging
// Usage: profiler.getGetPixelStats() - shows which HDCs are being queried pixel-by-pixel
(globalThis as any).profiler = profiler;

// Expose hypercall managers for debugging
// Usage: hypercall.getCallCount(), hypercall.isEnabled(), preemption.isMultiThread()
(globalThis as any).hypercall = hypercallDataManager;
(globalThis as any).preemption = preemptionManager;
(globalThis as any).emuConfig = EmulatorConfig.getInstance();

// Define the state interface for the worker
type WorkerState = {
  width: number;
  height: number;
  ctx: OffscreenCanvasRenderingContext2D | null;
  inputBuffer: SharedArrayBuffer | null;
  inputView: Int32Array | null;
  canvas: OffscreenCanvas | null;
};

// Internal state
const state: WorkerState = {
  width: 640,
  height: 360,
  ctx: null,
  inputBuffer: null,
  inputView: null,
  canvas: null,
};

let placeholderActive = true;
/**
 * HLE-readiness gate. STRUCTURAL startup invariant: no guest instruction may execute
 * before the HLE modules are registered in the dispatcher.
 *
 * `system.process` exists from the moment the Process is constructed, but module
 * registration happens later — and `await backend.initialize(canvas)` sits in between. A
 * bundle load that landed inside that await window started the guest against an EMPTY
 * dispatch table, so every import returned ERROR_NOT_SUPPORTED (50); a DllMain that
 * called the result as a function pointer then jumped to 0x32 and the process died with
 * a wild EIP nowhere near the cause. Timing-dependent, so it reproduced roughly never
 * and then killed a user's session once.
 *
 * Gating on `system.process` alone cannot express this; a promise the load paths await
 * can, and the dispatcher asserts the same invariant from the other side
 * (markHleRegistrationComplete) so a future reordering fails loudly instead of silently.
 */
let resolveHleReady: () => void = () => { /* replaced during init */ };
let hleReady: Promise<void> = new Promise<void>((resolve) => { resolveHleReady = resolve; });
/** True once HLE registration has completed for the current v86 instance. */
let hleReadyResolved = false;

/** Called after every dispatcher.registerModule — opens the gate. */
const markHleReady = (): void => {
  if (hleReadyResolved) return;
  hleReadyResolved = true;
  System.getInstance().process?.dispatcher?.markHleRegistrationComplete?.();
  resolveHleReady();
};

/** Re-arm the gate when the emulator is torn down / restarted, so a load that arrives
 *  during a rebuild waits for the NEW registration rather than the previous one. */
const resetHleReady = (): void => {
  hleReadyResolved = false;
  hleReady = new Promise<void>((resolve) => { resolveHleReady = resolve; });
};

type BundleLoadPayload = {
  desktop?: { width: number; height: number };
  data?: Uint8Array; url?: string; blob?: Blob; blobs?: File[]; preload?: boolean; io?: WgbIoPolicy; launchId?: number;
  /** Ids of the content layers to use; without it the default ones are. */
  layers?: string[];
};
let pendingPeData: { bytes: Uint8Array; launchId: number } | null = null;
let pendingBundle: BundleLoadPayload | null = null;
/** @transient(host launch token and foreground-compile signal scoped to the current load) */
let peAotLaunch = { id: 0, skip: new AbortController() };
const beginPeAotLaunch = (id: number) => {
  if (peAotLaunch.id !== id) peAotLaunch = { id, skip: new AbortController() };
};
/** @transient(monotonic AOT progress identifier scoped to the host worker lifetime) */
let peAotAttempt = 0;
let preparedPendingBundle: { payload: BundleLoadPayload; bundle: import("./runtime/filesystem/wgb-loader").WgbBundle } | null = null;
let heartbeatInterval: number | null = null;
let schedulerInterval: number | null = null;
let registryFlushInterval: number | null = null;
let gdiPresentRafId: number | null = null;
let gdiPresentKickPending = false;
let gdiPresentDiagLogged = false;
/** Guest present serial seen at the previous animation frame — see the repaint gate in
 *  gdiPresentOnce. -1 means "no frame observed yet", which forces the first repaint. */
let gdiLastGuestPresentSerial = -1;
/** The canvas shows dialogs over the frame of the game, also after the last of them has gone. */
// @transient(what the last animation frame drew)
let gdiRectsOnCanvas = false;
let isPaused = false;
harnessService.register("win64", () => System.getInstance().guests.amd64?.status() ?? null);
let _prefetchController: AbortController | null = null;
/** Both raw and bundled PEs must finish the previous switch before publishing a new CPU. */
let loadBundleChain: Promise<void> = Promise.resolve();
let sessionNetworkReady: Promise<void> = Promise.resolve();
let networkRevision = 0;
let networkConnecting = false;
const postNetworkState = (status: NetworkStatus): void => self.postMessage({ type: "network_state", status });
const awaitSessionNetwork = async (): Promise<void> => {
  if (EmulatorConfig.getInstance().network && !lanNetwork.connected && !networkConnecting) {
    applySessionNetwork(EmulatorConfig.getInstance().network);
  }
  for (;;) {
    const revision = networkRevision;
    try { await sessionNetworkReady; }
    catch (error) { if (revision === networkRevision) throw error; }
    if (revision === networkRevision) return;
  }
};
lanNetwork.onStateChange(state => {
  const enabled = EmulatorConfig.getInstance().network !== null;
  postNetworkState({
    state: !enabled ? "offline" : state.connected ? "connected" : networkConnecting ? "connecting" : "disconnected",
    address: state.connected ? state.ipv4.join(".") : undefined,
    reason: state.reason,
  });
});
const applySessionNetwork = (value: unknown): void => {
  const revision = ++networkRevision;
  try {
    const config = EmulatorConfig.getInstance().setNetwork(value);
    networkConnecting = config !== null;
    postNetworkState({ state: config ? "connecting" : "offline" });
    sessionNetworkReady = configureNetplay(config, update => self.postMessage({ type: "room_comms_update", update })).then(() => {
      if (revision !== networkRevision) return;
      networkConnecting = false;
      postNetworkState({
        state: !config ? "offline" : lanNetwork.connected ? "connected" : "disconnected",
        address: config ? lanNetwork.ipv4.join(".") : undefined,
      });
    }, error => {
      if (revision === networkRevision) {
        networkConnecting = false;
        postNetworkState({ state: "error", reason: String(error instanceof Error ? error.message : error) });
      }
      throw error;
    });
  } catch (error) {
    networkConnecting = false;
    postNetworkState({ state: "error", reason: String(error instanceof Error ? error.message : error) });
    sessionNetworkReady = Promise.reject(error);
  }
  // A load awaits this promise; the settings screen can also connect before any load.
  void sessionNetworkReady.catch(() => {});
};
// Network permission (net/network-consent.ts). The guest waits on a parked thread while the
// host shows its dialog; the whole guest is paused meanwhile, as a modal OS prompt would
// hold a fullscreen game, and resumes once the answer (and, if granted, the relay) is in.
networkConsent.post = request => self.postMessage({ type: "network_consent_request", ...request });
networkConsent.notice = reason => self.postMessage({ type: "network_consent_notice", ...reason });
networkConsent.beforeRelease = async () => {
  if (networkConsent.state.decision !== "granted") return;
  try { await awaitSessionNetwork(); } catch { /* The guest then sees the network as down. */ }
};
// @transient(host-UI pause owned by the open permission dialog; never part of a guest snapshot)
let consentPaused = false;
networkConsent.onWaitingChange(waiting => {
  if (waiting) {
    if (isPaused || consentPaused) return;
    consentPaused = true;
    // Out of the thunk that asked: pausing stops v86, which must not happen inside its tick.
    setTimeout(() => { if (consentPaused && !isPaused) pauseEmulator(); }, 0);
  } else if (consentPaused) {
    consentPaused = false;
    if (isPaused) resumeEmulator();
  }
});
const startNetworkPermission = (): void => {
  consentPaused = false;
  networkConsent.newGame(EmulatorConfig.getInstance().network !== null);
};
/** True once a PE has been booted in this worker session (loadApp / load_bundle without page reload). */
let gameSessionActive = false;
/** The payload that booted the current game — replayed verbatim by a self re-exec. */
let lastBundlePayload: BundleLoadPayload | null = null;
/** Command line the next boot must use instead of the manifest's `args` (self re-exec). */
let pendingReExecArgs: string | null = null;
/** Harness boot-args override (load_bundle `args`): replaces the manifest's args for one
 *  load, so a diagnostic run can start at the scene instead of clicking through a menu. */
let bootArgsOverride: string | null = null;
/** VFS path of the image the next boot must run instead of the manifest's `entrypoint`
 *  (a launcher starting the game — see requestSelfReExec). */
let pendingReExecImage: string | null = null;
/** Bytes a launcher wrote into the child it created suspended, replayed after the PE loads. */
let pendingReExecPatches: GuestImagePatch[] | null = null;
/** Named kernel objects the launcher held open when it started the game — see adoptNamedObjects. */
let pendingInheritedObjects: NamedObjectSpec[] | null = null;
/** Restart requests seen in THIS worker session, newest last — see requestSelfReExec. */
const reExecRequests: Array<{ n: number; image: string; commandLine: string; patches: number; caller: string[] }> = [];
let reExecRequestCount = 0;
// Parked on globalThis rather than exported: the harness cmd modules must not import the
// worker ENTRY (a cycle), and this is the same channel __bsExecBoot already uses.
(globalThis as Record<string, unknown>).__bsReExecRequests = reExecRequests;
let registrySaveTimeout: number | null = null;
let registrySaveGeneration = 0;
/** do_tick liveness counter — incremented in the tick_hooks_before guard every v86 do_tick().
 *  If this stops advancing while is_running()===true, the v86 run loop itself died (next_tick
 *  not rescheduled); if it advances but EIP is frozen, cycle execution retired 0 (budget stuck). */
let tickBeforeCount = 0;
/** Count of cycle-budget self-heals (RUNNING thread found with cycle_limit===0 and re-armed). */
let tickHealCount = 0;
// Dead-tick-loop watchdog state (see the scheduler interval): the window is in scheduler
// intervals, long enough that a normal tick boundary never trips it.
let lastLoopTick = -1;
let lastLoopInsn = -1;
let loopStallTicks = 0;
let lastMainLoopDelay = -1;
/** When that delay was observed, so the watchdog can tell "still asleep" from "stale". */
let lastMainLoopDelayAtMs = 0;
const DEAD_TICK_LOOP_TICKS = 64;

// (Adaptive scheduler state removed — tick-boundary preemption handles context switching)

function cancelRegistryAutosave(): void {
  registrySaveGeneration++;
  if (registrySaveTimeout !== null) {
    clearTimeout(registrySaveTimeout);
    registrySaveTimeout = null;
  }
  System.getInstance().registry.setOnChange(null);
}

function installRegistryAutosave(gameId: string): void {
  const system = System.getInstance();
  registrySaveGeneration++;
  const generation = registrySaveGeneration;
  if (registrySaveTimeout !== null) {
    clearTimeout(registrySaveTimeout);
    registrySaveTimeout = null;
  }

  system.registry.setOnChange(() => {
    if (registrySaveTimeout !== null) clearTimeout(registrySaveTimeout);
    registrySaveTimeout = setTimeout(async () => {
      registrySaveTimeout = null;
      if (registrySaveGeneration !== generation) return;

      const state = system.registry.serialize();
      if (state.gameId !== gameId) return;
      await RegistryPersistence.save(gameId, state);
    }, 1000) as unknown as number;
  });
}

/**
 * The GDI/window plane is a GUEST-space image, exactly like a DDraw primary surface: every
 * paint into it uses raw guest screen coordinates. So it is sized by the guest DESKTOP mode
 * and only ever re-sized when THAT changes, never by the host canvas.
 */
const syncOverlayToGuestScreen = () => {
  const r = getVirtualScreenRect();
  const w = Math.max(1, Math.round(r.right - r.left));
  const h = Math.max(1, Math.round(r.bottom - r.top));
  System.getInstance().gdiContext.resizeOverlay(w, h);
};

/**
 * GDI presentation loop - composites overlay to screen when dirty
 */
const gdiPresentOnce = () => {
  const system = System.getInstance();
  const gdi = system.gdiContext;
  // Composite GDI/video overlay to screen.
  // When a 3D renderer (OpenGL/Glide/D3D) is active, only composite if GDI
  // overlay has new content — this handles games that use GDI for video
  // playback while an OpenGL context is technically still current.
  const renderActive = system.services.render.getActive();
  const backend = system.services.render.getBackend();
  if (backend) {
    // The video plane's own single policy — see video/video-plane-policy.ts. Asked ONCE per
    // composite so both branches below act on the same verdict.
    const videoPlan = getVideoPlanePlan();

    // This rAF loop is one of several GDI-over-frame compositors (alongside the DDraw
    // presenter's drawFrame/2D/phase-blend paths and the D3D8/D3D9/Glide present paths).
    // It applies the SAME single policy — getOverlayCompositePlan — so it can never
    // diverge from them. When the game owns the screen (DDraw exclusive fullscreen OR a
    // hardware-3D renderer presenting), GDI window output is NOT visible on real Windows,
    // so plan.mode is 'none' (nothing) or 'rects' (only live modal dialogs); never the
    // whole overlay. Without this, the loop would blit stale GDI over the game — e.g. WA
    // renders its frontend via DDraw sprites, and its full-screen MFC host dialog's gray
    // WM_ERASEBKGND would otherwise be composited over every frame.
    const plan = getOverlayCompositePlan(renderActive);

    // Held window DCs publish here, not on ReleaseDC: a software renderer that keeps its
    // GetDC for the process lifetime never releases it, and on real GDI its BitBlt is on
    // screen the moment it is drawn. Coalesced to one blit per composite, and only while
    // GDI owns the screen — under any other plan that output is not visible on Windows
    // either, so publishing it would just leak the game's window into the dialog rects.
    if (plan.mode === 'full') flushHeldWindowDCs();
    const gdiDirty = gdi.isOverlayDirty();

    if (plan.mode !== 'full') {
      // Game owns the screen. Drop stale dirty flags so a later composite (e.g. after
      // returning to the launcher) starts clean, then keep the canvas showing the last
      // frame at display rate (a 3D renderer presents at ~8-12fps and the WebGPU canvas
      // otherwise goes black between presents; the DDraw presenter lacks repaintLastFrame
      // and re-presents each Flip, so this is a no-op there). The only GDI that overlays
      // the frame here is live modal dialog rects (plan.mode === 'rects').
      if (gdiDirty) gdi.clearOverlayDirty();
      if (isVideoPlaneDirty()) dropVideoPlaneDirty();

      // Repaint only when the canvas would otherwise not hold a current frame. A repaint is
      // a full canvas presentation, and two presentations per refresh on one swap chain
      // serialize: a guest presenting AT display rate loses frames to its own repaint. The
      // sparse-presenter case this loop exists for is untouched — that serial is unchanged
      // on nearly every animation frame. Video and dialog rects force it regardless: both
      // draw onto a fresh, blank swap texture and need the frame under them restored first.
      const videoWillComposite = videoPlan.onScreen;
      const rectsWillComposite = plan.mode === 'rects' && !!backend.compositeRects;
      const guestPresentSerial = system.services.render.getGuestPresentSerial();
      const guestPresentedSinceLastFrame = guestPresentSerial !== gdiLastGuestPresentSerial;
      gdiLastGuestPresentSerial = guestPresentSerial;
      if ((rectsWillComposite || gdiRectsOnCanvas) && renderActive?.redrawBeneath) renderActive.redrawBeneath();
      else if (videoWillComposite || rectsWillComposite || !guestPresentedSinceLastFrame) renderActive?.repaintLastFrame?.();

      gdiRectsOnCanvas = rectsWillComposite;

      // The video plane is NOT GDI window output, so the overlay plan does not govern it.
      // A fullscreen movie is on screen on real Windows whether or not a 3D device exists,
      // and while it plays the guest sits in its playback loop presenting nothing — so the
      // paths that normally composite it never run. Re-composited every frame, not only when
      // dirty: repaintLastFrame above would otherwise flip the screen back to the last game
      // frame on the animation frames a 15 fps movie does not update.
      if (videoWillComposite) {
        backend.composite(videoPlan.canvas!, false);
        notifyVideoPlaneComposited(videoPlan);
        system.services.render.notifyPresent("video");
      }

      if (rectsWillComposite) {
        const overlayCanvas = gdi.getOverlayCanvas();
        if (overlayCanvas) backend.compositeRects!(overlayCanvas, plan.rects);
      }
      return;
    }

    // GDI owns the screen: nothing else presents, so the guest DESKTOP MODE is what tells the
    // compositors (and the host's pointer mapping) where the guest picture lands. Read from
    // the same authority the plane itself is sized by — the plane's own dimensions are frozen
    // for the duration of a held paint bracket and would answer for the previous mode.
    // The picture is the part of that screen the host surface shows (present-geometry).
    if (backend.publishGuestPresentRect) {
      const vs = getVirtualScreenRect();
      const view = guestViewOnPlane(
        Math.max(1, Math.round(vs.right - vs.left)), Math.max(1, Math.round(vs.bottom - vs.top)));
      backend.publishGuestPresentRect(view.w, view.h);
    }

    // Include dirty clears (hasOverlayContent=false after clearOverlay) so the GPU
    // canvas is actually cleared instead of staying stale/black.
    const gdiCanvas = (gdi.hasOverlayContent() || gdiDirty) ? gdi.getOverlayCanvas() : null;
    const videoDirty = isVideoPlaneDirty();
    const menu = gdiCanvas ? getGdiMenuLayer(gdiCanvas.width, gdiCanvas.height) : null;

    // One-shot diagnostic for GDI present loop
    if (!gdiPresentDiagLogged && (gdiDirty || (gdiCanvas !== null))) {
      gdiPresentDiagLogged = true;
      Logger.log(LogCategory.SYSTEM,
        `[GDI-PRESENT] First content: hasOverlay=${gdiCanvas !== null} dirty=${gdiDirty} renderActive=${renderActive}`);
    }

    // When a 3D renderer is active, only composite if GDI/video has fresh content.
    // Note: Never clear the canvas when a 3D renderer (D3D/OpenGL) is active —
    // the renderer owns the canvas. GDI overlay should blend on top, not replace.
    const shouldComposite = !renderActive || gdiDirty || videoDirty || menu?.changed;
    const shouldClear = !renderActive; // Only clear for GDI-only games (no 3D renderer)

    if (shouldComposite) {
      let composedAny = false;
      // The video plane goes ABOVE the window plane. On Windows the movie is a window of its
      // own (DirectShow's renderer after put_Owner, an MCI child) on top of the app window
      // that owns it, and the plane is transparent outside its dest rect, so only the rect
      // the movie covers is taken. Drawn the other way round, an app window with a painted
      // background hides the whole movie (Max Payne's movies\intro.mpg: black screen).
      const videoWillComposite = videoPlan.onScreen && (videoDirty || gdiDirty);

      if (gdiCanvas && (gdiDirty || videoWillComposite || menu?.changed)) {
        backend.composite(gdiCanvas, shouldClear);
        if (gdiDirty) {
          gdi.clearOverlayDirty();
        }
        composedAny = true;
      }

      if (videoWillComposite) {
        backend.composite(videoPlan.canvas!, shouldClear && !composedAny);
        notifyVideoPlaneComposited(videoPlan);
        composedAny = true;
      }

      if (composedAny && menu?.canvas) backend.composite(menu.canvas, false);

      if (composedAny) {
        system.services.render.notifyPresent("gdi");
      }
    }
  }

};

/**
 * The rAF chain. The re-arm below is the only thing keeping this loop alive, so a throw
 * escaping gdiPresentOnce would freeze the screen for the rest of the session. A skipped
 * frame is recoverable; a dead loop is not.
 */
const gdiPresentLoop = () => {
  if (isPaused) {
    gdiPresentRafId = null;
    return;
  }

  try {
    workerTime.measure("present", gdiPresentOnce);
  } catch (e) {
    recordGpuError("throw", "gdiPresentLoop", String(e));
    Logger.error(LogCategory.SYSTEM, `[GDI-PRESENT] present loop threw — frame skipped: ${e}`);
  }

  gdiPresentRafId = requestAnimationFrame(gdiPresentLoop);
};

/**
 * A busy guest can publish GDI between worker animation frames. Queue a macrotask
 * kick so a dirty overlay cannot wait indefinitely for a throttled/lost rAF. The
 * old request is cancelled before the normal recurring loop is restarted.
 */
const kickGdiPresentLoop = () => {
  if (isPaused || gdiPresentKickPending) return;
  gdiPresentKickPending = true;
  setTimeout(() => {
    gdiPresentKickPending = false;
    if (isPaused) return;
    if (gdiPresentRafId !== null) cancelAnimationFrame(gdiPresentRafId);
    gdiPresentRafId = null;
    gdiPresentLoop();
  }, 0);
};

/**
 * Heartbeat diagnostics - checks v86 status and logs periodically
 */
const startHeartbeat = (v86: any) => {
  if (heartbeatInterval !== null) {
    return; // Already started
  }

  let lastFrameCount = 0;
  let lastFrameTime = Date.now();
  let lastInstructionCount = 0;
  let lastSampleUpdateTime = Date.now();
  let lastEip = 0;
  let lastEipTime = Date.now();
  let eipStuckLogged = false;
  let lastExecModule = "";
  let lastExecNonThunked = false;
  let lastPendingRestores = 0;

  // Stuck-thread watchdog state
  const STUCK_THREAD_TIMEOUT_MS = 8000;
  const RECENT_WORKER_DEATH_WINDOW_MS = 30000;
  let watchdogStuckSince = 0; // timestamp when stuck condition first detected (0 = not stuck)
  let tickCountAtStuckStart = 0; // do_tick count when the stuck window opened (liveness delta at fire)
  let watchdogFired = false;  // prevent firing more than once
  let terminatedBaselineInitialized = false;
  let lastTerminatedCount = 0;
  let lastWorkerTerminationTime = 0;

  heartbeatInterval = setInterval(() => {
    if (isPaused || System.getInstance().guests.amd64) return;

    profiler.start("heartbeat");
    try {
      const system = System.getInstance();

      // Update playing samples positions (every 200ms to simulate playback progress)
      const now = Date.now();
      const sampleDeltaMs = now - lastSampleUpdateTime;
      if (sampleDeltaMs >= EMU_AUDIO_SAMPLE_UPDATE_INTERVAL_MS) {
        profiler.start("audio_update");
        const audioStart = frameProfiler.startTimer();
        const mss32 = system.process?.getModule("mss32") as any;
        if (mss32?.updatePlayingSamplesPositions) {
          mss32.updatePlayingSamplesPositions(sampleDeltaMs);
        }
        lastSampleUpdateTime = now;
        profiler.end("audio_update");
        frameProfiler.endTimer("audio", audioStart);
      }

      // Simplified heartbeat - only calculate expensive metrics every 2nd beat
      const isFullBeat = (Date.now() % 4000) < 2000; // Every other beat

      if (isFullBeat) {
        profiler.start("heartbeat_full");
        const isRunning = v86?.is_running?.() ?? false;
        const renderActive = system.services.render.getActive();
        const dispatcher = system.process?.dispatcher;
        const activeThunks = dispatcher ? (dispatcher as any).getActiveAsyncThunks?.() ?? [] : [];
        const cpu = system.process?.v86?.cpu || (system.process?.v86?.v86 && system.process?.v86?.v86.cpu);
        if (cpu && isRunning) {
          const eip = (cpu.instruction_pointer?.[0] ?? 0) >>> 0;
          const atSpinLoop = system.scheduler?.isSpinLoopAddress?.(eip) ?? false;

          // Async wait threads park at spin loop by design; don't report those as stuck EIP.
          if (!atSpinLoop && eip === lastEip) {
            if (!eipStuckLogged && (now - lastEipTime) > 1200) {
              const recent = dispatcher?.getLastWinApiCalls?.(6) ?? [];
              const mem8 = system.process?.v86?.mem8 || (system.process?.v86?.v86 && system.process?.v86?.v86.cpu.mem8);
              let bytes = "";
              if (mem8 && eip + 24 <= mem8.length) {
                bytes = ` bytes=${Array.from(mem8.slice(eip, eip + 24)).map((b: any) => b.toString(16).padStart(2, "0")).join(" ")}`;
              }
              let stackInfo = "";
              if (mem8 && cpu?.reg32) {
                const esp = cpu.reg32[4] >>> 0;
                if (esp + 24 <= mem8.length) {
                  const view = new DataView(mem8.buffer, mem8.byteOffset, mem8.byteLength);
                  const frames: string[] = [];
                  for (let i = 0; i < 5; i++) {
                    const addr = view.getUint32(esp + i * 4, true) >>> 0;
                    frames.push(`[ESP+${i * 4}]=0x${addr.toString(16)}`);
                  }
                  stackInfo = ` stack=${frames.join(" ")}`;
                }
              }
              let regsInfo = "";
              if (cpu?.reg32) {
                regsInfo =
                  ` regs=EAX=0x${(cpu.reg32[0] >>> 0).toString(16)} ECX=0x${(cpu.reg32[1] >>> 0).toString(16)} EDX=0x${(cpu.reg32[2] >>> 0).toString(16)}` +
                  ` EBX=0x${(cpu.reg32[3] >>> 0).toString(16)} ESP=0x${(cpu.reg32[4] >>> 0).toString(16)} EBP=0x${(cpu.reg32[5] >>> 0).toString(16)}`;
              }
              Logger.warn(
                LogCategory.SYSTEM,
                `[HEARTBEAT] EIP stuck at 0x${eip.toString(16)} for ${(now - lastEipTime)}ms; recent thunks=${recent.join(" | ")}${bytes}${stackInfo}${regsInfo}`
              );
              eipStuckLogged = true;
            }
          } else {
            lastEip = eip;
            lastEipTime = now;
            eipStuckLogged = false;
          }
        }

        // Check frame progress (only on full beat)
        let frameInfo = "";
        let frameDeltaForWatchdog: number | null = null;
        if (renderActive) {
          const counters = renderActive.getCounters?.();
          if (counters && typeof counters.frames === "number") {
            const currentFrames = counters.frames;
            const delta = currentFrames - lastFrameCount;
            frameDeltaForWatchdog = delta;
            const timeDelta = Date.now() - lastFrameTime;
            const fps = timeDelta > 0 ? (delta / timeDelta * 1000).toFixed(1) : "0";
            frameInfo = `, frames=${currentFrames} (+${delta}, ~${fps} FPS)`;

            // Log diagnostic when FPS drops to 0 (game might be stuck in CPU loop)
            if (delta === 0 && lastFrameCount > 0 && cpu) {
              const eip = (cpu.instruction_pointer?.[0] ?? 0) >>> 0;
              const recent = dispatcher?.getLastWinApiCalls?.(4) ?? [];
              let memInfo = "";
              let bytesInfo = "";
              const mem8 = system.process?.v86?.mem8 || (system.process?.v86?.v86 && system.process?.v86?.v86.cpu.mem8);
              // Check the suspected data structure at 0x609b18 (from HOMM3 analysis)
              if (mem8 && 0x609b30 <= mem8.length) {
                const view = new DataView(mem8.buffer, mem8.byteOffset, mem8.byteLength);
                const struct = [];
                for (let i = 0; i < 6; i++) {
                  struct.push(`+${i * 4}=0x${view.getUint32(0x609b18 + i * 4, true).toString(16)}`);
                }
                memInfo = ` struct@0x609b18=[${struct.join(", ")}]`;
              }
              // Dump instruction bytes at EIP
              if (mem8 && eip + 16 <= mem8.length) {
                bytesInfo = ` bytes@EIP=[${Array.from(mem8.slice(eip, eip + 16) as Uint8Array).map((b) => b.toString(16).padStart(2, "0")).join(" ")}]`;
              }
              Logger.warn(LogCategory.SYSTEM,
                `[HEARTBEAT] 0 FPS - EIP=0x${eip.toString(16)} recent=${recent.join("|")}${memInfo}${bytesInfo}`
              );
            }

            lastFrameCount = currentFrames;
            lastFrameTime = Date.now();
          }
        }

        // Thread diagnostics (always show when there might be issues)
        let threadInfo = "";
        const threadSummary = system.scheduler?.getThreadSummary?.();
        const switchIntent = system.scheduler?.getSwitchIntentSnapshot?.();
        const criticalRuntime = system.scheduler?.getCriticalRuntimeSnapshot?.();
        const apcTelemetry = system.scheduler?.getApcTelemetry?.();
        let hasRecentWorkerDeaths = false;
        if (threadSummary) {
          const terminatedNow = threadSummary.terminated ?? 0;
          if (!terminatedBaselineInitialized) {
            lastTerminatedCount = terminatedNow;
            terminatedBaselineInitialized = true;
          } else if (terminatedNow > lastTerminatedCount) {
            lastWorkerTerminationTime = now;
          }
          lastTerminatedCount = terminatedNow;
          hasRecentWorkerDeaths =
            terminatedNow > 0 &&
            lastWorkerTerminationTime > 0 &&
            (now - lastWorkerTerminationTime) <= RECENT_WORKER_DEATH_WINDOW_MS;

          threadInfo = `, threads=${threadSummary.total}(run=${threadSummary.running},rdy=${threadSummary.ready},wait=${threadSummary.waiting},susp=${threadSummary.suspended},cre=${threadSummary.created ?? 0})`;
          if (switchIntent) {
            threadInfo += `, switchIntent(active=${switchIntent.active ? 1 : 0},age=${switchIntent.ageMs.toFixed(1)}ms,` +
              `def=${switchIntent.deferrals},reason=${switchIntent.lastBlockReason},target=${switchIntent.targetThreadId ?? 0})`;
          }
          if (criticalRuntime) {
            threadInfo += `, criticalRt(active=${criticalRuntime.active ? 1 : 0},owner=${criticalRuntime.ownerThreadId},` +
              `gen=${criticalRuntime.generation},def=${criticalRuntime.deferredSwitchCount})`;
          }
          if (apcTelemetry) {
            threadInfo += `, apc(total=${apcTelemetry.pendingApcTotal},cur=${apcTelemetry.pendingApcByCurrent},` +
              `dispatchOnResume=${apcTelemetry.apcDispatchOnResume},target=${apcTelemetry.pendingApcTargetThreadId})`;
          }
          // Debug: If no running threads but we have threads, something is wrong
          if (threadSummary.running === 0 && threadSummary.total > 0) {
            const detailedInfo = system.scheduler?.getDetailedThreadInfo?.();
            if (detailedInfo) {
              Logger.warn(LogCategory.SYSTEM, `[THREAD DIAGNOSTIC] No RUNNING thread! Details: ${detailedInfo}`);
            }
          }
        }

        // Hypercall stats
        let hcInfo = "";
        if (hypercallDataManager.isEnabled()) {
          hcInfo = `, hc=${hypercallDataManager.getCallCount()}`;
        }

        // Only log if there's something interesting
        const pendingRestores = dispatcher ? ((dispatcher as any).pendingAsyncRestores?.length ?? 0) : 0;
        if (pendingRestores !== lastPendingRestores) {
          const pendingInfo = dispatcher?.peekPendingAsyncRestoreDescriptor?.();
          if (pendingInfo) {
            Logger.warn(
              LogCategory.SYSTEM,
              `[ASYNC-RESTORE] pendingRestores ${lastPendingRestores}->${pendingRestores} ` +
              `next={tid=${pendingInfo.threadId},gen=${pendingInfo.asyncParkGeneration},fn=0x${(pendingInfo.functionId >>> 0).toString(16)},` +
              `name=${pendingInfo.completionName},cleanup=${pendingInfo.cleanupBytes},` +
              `esp=0x${(pendingInfo.esp >>> 0).toString(16)},ret=0x${(pendingInfo.returnAddr >>> 0).toString(16)},` +
              `err=${pendingInfo.errorFlag ? 1 : 0}}`
            );
          } else {
            Logger.warn(LogCategory.SYSTEM, `[ASYNC-RESTORE] pendingRestores ${lastPendingRestores}->${pendingRestores}`);
          }
          lastPendingRestores = pendingRestores;
        }
        if (frameInfo || threadInfo || activeThunks.length > 0 || pendingRestores > 0 || !isRunning) {
          const pendingInfo = pendingRestores > 0 ? dispatcher?.peekPendingAsyncRestoreDescriptor?.() : null;
          const pendingDetail = pendingInfo
            ? `, pendingHead={tid=${pendingInfo.threadId},gen=${pendingInfo.asyncParkGeneration},fn=0x${(pendingInfo.functionId >>> 0).toString(16)},name=${pendingInfo.completionName},esp=0x${(pendingInfo.esp >>> 0).toString(16)}}`
            : "";
          Logger.log(LogCategory.SYSTEM,
            `[HEARTBEAT] v86=${isRunning}${frameInfo}${threadInfo}${hcInfo}, pendingAsync=${activeThunks.length}, pendingRestores=${pendingRestores}${pendingDetail}`
          );
        }


        // Log stuck async thunks
        if (activeThunks.length > 0) {
          for (const thunk of activeThunks) {
            const elapsed = performance.now() - thunk.startTime;
            if (elapsed > 1000) {
              Logger.warn(LogCategory.THUNK,
                `[STUCK] Async thunk "${thunk.functionName}" running for ${elapsed.toFixed(0)}ms`
              );
            }
          }
        }

        // Warn if v86 is stopped (but not during intentional yieldToHost pauses)
        if (!isRunning && system.process && !system.isExiting && !system.scheduler?.intentionalYield) {
          Logger.warn(LogCategory.SYSTEM, `[HEARTBEAT] v86 is NOT running!`);
        }

        // Stuck-thread watchdog: detect irrecoverable hang
        // Condition: EIP stuck + 0 FPS + only 1 alive thread + recent worker exits
        if (!watchdogFired && isRunning && cpu && threadSummary) {
          const eip = (cpu.instruction_pointer?.[0] ?? 0) >>> 0;
          const aliveThreads = threadSummary.total - (threadSummary.terminated ?? 0);
          // Spin loop is the normal parking spot for async thunks — EIP sitting there
          // is expected behavior, not a hang. Only flag EIP as stuck if it's in guest code.
          const atSpinLoop = system.scheduler?.isSpinLoopAddress?.(eip) ?? false;
          const eipStuck = !atSpinLoop && (eip === lastEip) && (now - lastEipTime > 2000);
          // Check 0 FPS: frame delta measured before lastFrameCount was updated
          const zeroFps = frameDeltaForWatchdog !== null && frameDeltaForWatchdog === 0 && lastFrameCount > 0;

          if (eipStuck && zeroFps && aliveThreads <= 1 && hasRecentWorkerDeaths) {
            if (watchdogStuckSince === 0) {
              watchdogStuckSince = now;
              tickCountAtStuckStart = tickBeforeCount;
            } else if (now - watchdogStuckSince >= STUCK_THREAD_TIMEOUT_MS) {
              watchdogFired = true;
              const recent = dispatcher?.getLastWinApiCalls?.(16) ?? [];
              const detailedInfo = system.scheduler?.getDetailedThreadInfo?.() ?? 'N/A';
              // Decisive liveness split for this freeze class:
              //   tickDelta≈0  → v86's do_tick run loop itself died (next_tick not rescheduled).
              //   tickDelta>0 + cycleLimit===0 → loop alive but the per-tick budget was stuck at 0
              //                                  (missed prepareForExecution restore) → 0 retired.
              //   tickDelta>0 + cycleLimit>0   → do_tick alive, budget fine → freeze is below us
              //                                  (WASM-level / genuine guest spin at one EIP).
              const tickDelta = (tickBeforeCount - tickCountAtStuckStart) >>> 0;
              const cycleLimit = preemptionManager.isInitialized() ? preemptionManager.getCycleLimit() : -1;
              const diag = `tickDelta=${tickDelta} cycleLimit=${cycleLimit} heals=${tickHealCount} intentionalYield=${system.scheduler?.intentionalYield ? 1 : 0}`;
              Logger.error(LogCategory.SYSTEM,
                `[WATCHDOG] FATAL: Game irrecoverably hung! ` +
                `EIP stuck at 0x${eip.toString(16)} for ${(now - lastEipTime)}ms, ` +
                `0 FPS for ${(now - watchdogStuckSince)}ms, ` +
                `alive=${aliveThreads} terminated=${threadSummary.terminated ?? 0}. ` +
                `${diag}. Recent thunks: ${recent.join(' | ')}`
              );
              Logger.error(LogCategory.SYSTEM, `[WATCHDOG] Thread details: ${detailedInfo}`);

              // Route through the single crash funnel (same as #PF / WASM trap / bad RET)
              // so the host shows the crash dialog + copyable report and harness 'fault' fires.
              const esp = (cpu.reg32?.[4] ?? 0) >>> 0;
              const regsObj = cpu?.reg32 ? {
                ecx: cpu.reg32[1] >>> 0, ebx: cpu.reg32[3] >>> 0, esp,
                ebp: cpu.reg32[5] >>> 0, esi: cpu.reg32[6] >>> 0, edi: cpu.reg32[7] >>> 0,
              } : null;
              const mem8 = system.process?.v86?.mem8 || (system.process?.v86?.v86 && system.process?.v86?.v86.cpu?.mem8);
              const stackDump: number[] = [];
              if (mem8 && esp >= 0 && esp + 128 <= mem8.length) {
                const view = new DataView(mem8.buffer, mem8.byteOffset, mem8.byteLength);
                for (let i = 0; i < 32; i++) stackDump.push(view.getUint32(esp + i * 4, true) >>> 0);
              }
              const curTid = system.scheduler?.getCurrentThreadId?.();
              try {
                system.reportGuestCrash({
                  reason: `Game hung: worker threads terminated, main thread stuck for ${(now - lastEipTime)}ms [${diag}]`,
                  eip,
                  threadId: typeof curTid === "number" ? curTid : null,
                  fault: {
                    regs: regsObj,
                    recentCalls: recent.map((r: unknown) => typeof r === "string" ? r : JSON.stringify(r)),
                    gameEsp: esp,
                    stackDump,
                    lastThunk: recent.length ? String(recent[recent.length - 1]) : "",
                  },
                });
              } catch { /* reportGuestCrash also stops v86 */ }
            }
          } else {
            // Condition no longer met — reset
            watchdogStuckSince = 0;
          }
        }

        profiler.end("heartbeat_full");
      }
    } catch (e) {
      Logger.error(LogCategory.SYSTEM, `[HEARTBEAT] Error: ${e}`);
    } finally {
      profiler.end("heartbeat");
    }
  }, EMU_HEARTBEAT_INTERVAL_MS) as unknown as number;
};

/**
 * Scheduler loop — lightweight fallback for when tick hooks don't fire.
 *
 * Context switching is handled by preemptAtTickBoundary() in tick_hooks_after.
 * This interval only polls timeouts and drains wakes, which is needed when
 * v86 is stopped during async operations (tick hooks don't fire then).
 */
const startScheduler = (v86: any) => {
  if (schedulerInterval !== null) {
    return; // Already started
  }

  schedulerInterval = setInterval(() => {
    if (isPaused || System.getInstance().guests.amd64) return;

    const system = System.getInstance();
    if (!system.process || system.isExiting) return;

    // pollTimeouts() may fire timers / wake event waiters → threads become READY.
    system.scheduler.pollTimeouts();

    // Deadlock detection — onTick doesn't run when v86 is halted (all threads WAITING)
    (system.scheduler as any).detectDeadlock?.();

    // Restart v86 if it has stopped while work is runnable. The guest CPU loop
    // (and its tick hooks) only runs while v86 is running; when every thread
    // parks, v86 leaves the loop. A subsequent wake — a timer firing above, an
    // event signalled by JS, or a completed async thunk — makes a thread READY
    // (or queues an async restore) but nothing re-enters the run loop to service
    // it. Without this the woken thread idles until some unrelated kick restarts
    // v86 (observed as ~1 frame / several seconds on some intros).
    // v86.run() is idempotent (main.js tick_counter guard); skip during an
    // intentional yieldToHost pause (its resume() restarts v86 itself).
    if (!system.scheduler.intentionalYield) {
      const v86 = system.process.v86 as any;
      if (v86?.run && !(v86.is_running?.() ?? false)) {
        // Live EIP of the (stopped) current thread — gates hasRunningThread to GUEST code only, so a
        // dormant spin-loop thread (winmm timer @ spinLoopAddress) does NOT trigger a restart (that
        // would execute the thunk region with a poison context → guest fault (e.g. Exception 0xee).
        const cpu = system.process.v86?.cpu || (system.process.v86 as any)?.v86?.cpu;
        const curEip = (cpu?.instruction_pointer?.[0] ?? 0) >>> 0;
        const hasWork = system.scheduler.hasRunnableThread()
          || system.scheduler.hasRunningThread(curEip)   // current thread mid-computation at guest EIP (e.g. DWN pow-LUT) — resume it
          || (system.process.dispatcher?.hasPendingAsyncRestores?.() ?? false);
        if (hasWork) v86.run();
      }
    }

    // Cycle-budget self-heal. requestImmediateExit() (async thunk park) writes cycle_limit=0
    // so v86 leaves do_many_cycles_native immediately; prepareForExecution() restores the full
    // budget on the next tick_hooks_before. If that restore is ever missed, the current RUNNING
    // thread is left with a 0 budget → v86 keeps is_running()===true but retires 0 instructions
    // per tick → silent freeze that only the watchdog notices (Re-Volt: EIP frozen mid render/
    // sound loop after a sibling thread exited). A RUNNING current thread with cycle_limit===0
    // is ALWAYS wrong (0 is valid only while the current thread is WAITING/async-parked), so
    // re-arm the budget and kick. Runs every ~1ms → near-instant recovery; no false positives.
    // Dead-tick-loop self-heal. The two kicks above cover "v86 stopped" (is_running() false)
    // and "budget stuck at 0". A third state exists and the watchdog already names it
    // (tickDelta≈0): do_tick stopped rescheduling next_tick while is_running() stays true and
    // the budget is healthy — the guest then retires NOTHING while the worker keeps servicing
    // timers, so nothing here notices. Kick run() (idempotent, and it reschedules next_tick)
    // once tick_counter AND instruction_counter have both stood still across the window while
    // a thread is RUNNING; either counter moving resets it, so this cannot fire on a guest
    // that is merely slow.
    if (!system.scheduler.intentionalYield) {
      const v86c = system.process.v86 as any;
      const inner = v86c?.v86 ?? v86c;
      const cpuC = v86c?.cpu ?? inner?.cpu;
      const tickNow = (inner?.tick_counter ?? 0) >>> 0;
      const insnNow = (cpuC?.instruction_counter?.[0] ?? 0) >>> 0;
      const cur = system.scheduler.getCurrentThread?.();
      if (tickNow !== lastLoopTick || insnNow !== lastLoopInsn) {
        lastLoopTick = tickNow; lastLoopInsn = insnNow; loopStallTicks = 0;
      } else if (cur && cur.state === ThreadState.RUNNING && (v86c?.is_running?.() ?? false)
        // next_tick(t) parks the loop for t ms ON PURPOSE. Until that sleep is due, a
        // frozen tick/instruction counter is the guest idling, not a lost callback —
        // healing it converts an idle guest into a busy DEAD_TICK_LOOP_TICKS kick loop.
        && !(lastMainLoopDelay > 0 && (performance.now() - lastMainLoopDelayAtMs) < lastMainLoopDelay)) {
        if (++loopStallTicks >= DEAD_TICK_LOOP_TICKS) {
          loopStallTicks = 0;
          tickHealCount++;
          const dispHeal = system.process.dispatcher as unknown as
            { hasPendingAsyncRestores?: () => boolean } | undefined;
          Logger.warn(LogCategory.SYSTEM,
            `[TICK-LOOP HEAL] do_tick stopped while is_running() stayed true ` +
            `(tick=${tickNow}, insn=${insnNow}, T${cur.id} RUNNING, eip=0x${((cpuC?.instruction_pointer?.[0] ?? 0) >>> 0).toString(16)}) ` +
            `mainLoopDelay=${lastMainLoopDelay} runnable=${system.scheduler.hasRunnableThread()} ` +
            `runningWork=${system.scheduler.hasRunningThread((cpuC?.instruction_pointer?.[0] ?? 0) >>> 0)} ` +
            `pendingAsync=${dispHeal?.hasPendingAsyncRestores?.() ?? "n/a"} — restarting v86`);
          v86c?.run?.();
        }
      } else {
        loopStallTicks = 0;
      }
    }

    if (!system.scheduler.intentionalYield && preemptionManager.isInitialized()) {
      const cur = system.scheduler.getCurrentThread?.();
      if (cur && cur.state === ThreadState.RUNNING && preemptionManager.getCycleLimit() === 0) {
        preemptionManager.rearmCycleBudget();
        tickHealCount++;
        // Kick unconditionally (v86.run() is idempotent via its tick_counter guard): re-arming
        // the budget revives the "do_tick alive, 0 budget" case; calling run() also reschedules
        // next_tick() to revive a "do_tick loop died but is_running() stuck true" case.
        const v86b = system.process.v86 as any;
        if (v86b?.run) v86b.run();
      }
    }
  }, EMU_SCHEDULER_INTERVAL_MS) as unknown as number;
};

/**
 * Registry flush - periodically flush access log to OPFS
 * Runs every 30 seconds to prevent data loss
 */
const startRegistryFlush = () => {
  if (registryFlushInterval !== null) {
    return; // Already started
  }

  registryFlushInterval = setInterval(async () => {
    try {
      const system = System.getInstance();
      await system.registry.flushAccessLog();
    } catch (e) {
      Logger.error(LogCategory.SYSTEM, `[REGISTRY_FLUSH] Error: ${e}`);
    }
  }, 30000) as unknown as number; // 30 seconds
};

// Placeholder drawing - only runs until PE is loaded
const drawPlaceholder = () => {
  if (!placeholderActive || !state.ctx) return;
  const ctx = state.ctx;

  // Simple background clear
  ctx.fillStyle = '#1a1a1a';
  ctx.fillRect(0, 0, state.width, state.height);

  ctx.fillStyle = '#666';
  ctx.font = '16px monospace';
  ctx.fillText('Ready - Load a PE file', 20, 30);

  requestAnimationFrame(drawPlaceholder);
};

/** How a PE load ended. "failed" means the process is already torn down and reported —
 *  the caller's boot sequence (progress "done", first-present arm, prefetch) must NOT run,
 *  or the host is told the load succeeded and keeps its launch overlay up over the crash. */
type PeLoadResult = "ok" | "queued" | "failed";

function isAmd64Image(file: Uint8Array): boolean {
  const pe = readPeHeaders(file);
  return !!pe?.is64 && pe.machine === 0x8664;
}

const loadPeData = async (peData: Uint8Array, skipReset: boolean = false, launchId = peAotLaunch.id): Promise<PeLoadResult> => {
  const system = System.getInstance();
  if (!system.process) {
    Logger.log(LogCategory.SYSTEM, "System not ready, queuing PE data");
    pendingPeData = { bytes: peData, launchId };
    return "queued";
  }
  // The Process exists but the dispatch table may still be empty (see hleReady).
  await hleReady;

  // Reset system state before loading new application
  if (!skipReset) {
    await prepareFullGameSwitch();
    await system.fileSystem.detachOverlay();
    lastBundlePayload = null;
    pendingReExecArgs = pendingReExecImage = null;
    pendingReExecPatches = pendingInheritedObjects = null;
    system.onReExecRequest = null;
    harnessService.clearCrashLatch();
    beginPeAotLaunch(launchId);
    if (await switchWwtRuntime(undefined, peData, () => { pendingPeData = { bytes: peData, launchId }; })) return "queued";
  }

  await bundledFontsReady();
  await finishProcessNetworkLifetime();
  beginProcessNetworkLifetime();
  beginProcessIpcLifetime();

  if (isAmd64Image(peData)) {
    try {
      if (childStartupGate) throw new Error("AMD64 child process startup is unsupported");
      if (pendingReExecPatches?.length) {
        pendingReExecPatches = null;
        throw new Error("AMD64 does not support i386 launcher patches");
      }
      if (savestatesEnabled()) throw new Error("AMD64 process savestates are unsupported");
      if (!skipReset) {
        system.executableName = "app.exe";
        system.executablePath = "C:\\app.exe";
        system.executableArgs = "";
      }
      placeholderActive = false;
      await system.process.v86.stop();
      await awaitSessionNetwork();
      const { Win64Process } = await import("./wwt/win64/process");
      const guestMiB = Math.max(64, Math.ceil(EmulatorConfig.getInstance().memory.ram / (1024 * 1024)));
      await Win64Process.load(system, peData, guestMiB);
      if (!skipReset) system.services.render.armFirstPresent();
      resumeEmulator();
      gameSessionActive = true;
      return "ok";
    } catch (error) {
      await system.guests.close();
      system.reportGuestCrash({ reason: `Win64 PE load failed: ${error}`, eip: 0, threadId: null });
      return "failed";
    }
  }

  // Let every HLE module settle what depends on WHICH build of its DLL the bundle ships,
  // before ANY stub for it exists: a stub's RET N is emitted into guest code, and the
  // synthetic images published below already carry those bytes, so an answer that arrives
  // later cannot reach a stub the guest holds. One module failing must not stop the load.
  for (const module of system.process.modules.values()) {
    if (!module?.prepareForBundle) continue;
    try {
      await module.prepareForBundle();
    } catch (e) {
      Logger.warn(LogCategory.SYSTEM, `prepareForBundle failed for module ${module.name}: ${e}`);
    }
  }

  // Imports mark HLE modules as loaded while loadExecutable walks the import table.
  // Publish the synthetic images first so those marks have process-local slots to target.
  materializeHleModuleImages(system.process);
  system.process.dispatcher.applyPendingRegistrations();

  // Restart placeholder drawing
  placeholderActive = true;
  if (state.ctx) {
    requestAnimationFrame(drawPlaceholder);
  }

  try {
    await awaitSessionNetwork();
    const module = await system.process.loader.loadExecutable(peData);
    Logger.log(LogCategory.SYSTEM, `Loaded PE. Entry point: 0x${module.entryPoint.toString(16)}, base: 0x${module.baseAddress.toString(16)}`);

    // Update PEB ImageBaseAddress now that we know the actual EXE base
    system.scheduler?.tebManager.updatePebImageBase(module.baseAddress);

    // Replay what the launcher wrote into this image while it was a suspended child. For
    // the encrypt-on-disk launchers those bytes ARE the decrypted code, so this has to run
    // after the image is mapped and before the first guest instruction. Addresses came from
    // the launcher's view of the child at its preferred base; anything outside the image we
    // actually mapped would be a relocation we cannot reproduce, so it is refused, loudly.
    if (pendingReExecPatches?.length) {
      const mem8 = system.process.getCurrentMemory();
      const imageEnd = (module.baseAddress + module.size) >>> 0;
      let applied = 0;
      let skipped = 0;
      for (const patch of pendingReExecPatches) {
        const addr = patch.address >>> 0;
        const binary = atob(patch.data);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i) & 0xff;
        if (addr < module.baseAddress || addr + bytes.length > imageEnd) {
          Logger.error(LogCategory.SYSTEM,
            `[ReExec] patch 0x${addr.toString(16)}+${bytes.length} falls outside the mapped image ` +
            `[0x${module.baseAddress.toString(16)}..0x${imageEnd.toString(16)}) — NOT applied`);
          skipped++;
          continue;
        }
        writeGuestCode(mem8, bytes, addr);
        applied += bytes.length;
      }
      Logger.warn(LogCategory.SYSTEM,
        `[ReExec] replayed launcher writes into the child image: ${applied} byte(s) in ` +
        `${pendingReExecPatches.length - skipped} run(s)${skipped ? `, ${skipped} refused` : ""}`);
      pendingReExecPatches = null;
    }

    // Extract app icon from PE resources and send to host page for favicon
    try {
        const mem8 = system.process.getCurrentMemory();
        const iconData = extractAppIcon(mem8, module.baseAddress);
        if (iconData) {
            const buffer = iconData.buffer.slice(iconData.byteOffset, iconData.byteOffset + iconData.byteLength);
            (self as unknown as Worker).postMessage({ type: "window_icon", data: buffer }, [buffer]);
            Logger.log(LogCategory.SYSTEM, `Sent app icon to host (${iconData.byteLength} bytes)`);
        } else {
            Logger.warn(LogCategory.SYSTEM, `No icon found in PE (RT_GROUP_ICON not present)`);
        }
    } catch (e) {
        Logger.warn(LogCategory.SYSTEM, `Icon extraction failed: ${e}`);
    }

    // Note: Apply pending registrations AFTER PE loading
    // Stubs are created during loadExecutable (processImports), so we must apply
    // JS implementations to stubs now that they exist.
    // (this also registers matching functions with hypercallDataManager)
    system.process.dispatcher.applyPendingRegistrations();
    // Before the cache: it keys on the HMODULE, and the HMODULE is the image's base.
    materializeHleModuleImages(system.process);
    // The images allocate a fresh stub per declared export, so the pass above left them
    // with no handler attached — a second pass binds them before anything can hand one out.
    system.process.dispatcher.applyPendingRegistrations();
    {
      const nativeModules = system.process.moduleRegistry.getAllModules().map((m: any) => ({
        name: m.isExecutable ? `${m.name}.exe` : `${m.name}.dll`, path: m.path,
        base: m.baseAddress, size: m.size,
        entryPoint: m.entryPoint ? (m.baseAddress + m.entryPoint) >>> 0 : 0,
      }));
      const hleModules = loadedHleModules().map(m => ({
        name: m.name === 'kernel32' ? 'KERNEL32.DLL' : `${m.name}.dll`,
        path: `C:\\Windows\\System32\\${m.name}.dll`,
        base: m.base, size: m.size, entryPoint: 0,
      }));
      // ntdll is mapped by the OS bootstrap, not by the executable import table.
      // Native startup code nevertheless finds it first in InInitializationOrder.
      if (!hleModules.some(m => m.name.toLowerCase() === 'ntdll.dll')) {
        const ntdll = materializedHleModules().find(m => m.name === 'ntdll');
        if (ntdll) hleModules.push({
          name: 'ntdll.dll', path: 'C:\\Windows\\System32\\ntdll.dll',
          base: ntdll.base, size: ntdll.size, entryPoint: 0,
        });
      }
      const allModules = [...nativeModules, ...hleModules];
      const take = (predicate: (m: typeof allModules[number]) => boolean) => {
        const i = allModules.findIndex(predicate);
        return i >= 0 ? allModules.splice(i, 1)[0] : undefined;
      };
      const loaderOrder = [
        take(m => m.name.toLowerCase().endsWith('.exe')),
        take(m => m.name.toLowerCase() === 'ntdll.dll'),
        take(m => m.name.toLowerCase() === 'kernel32.dll'),
        ...allModules,
      ].filter((m): m is typeof allModules[number] => !!m);
      system.scheduler?.tebManager.syncLoaderData(loaderOrder);
    }
    prePopulateGetProcAddressCache(system.process.dispatcher);
    ensureGetProcAddressDynamicExports(system.process.dispatcher, [
      { dll: "d3d9", name: "Direct3DShaderValidatorCreate9" },
      { dll: "d3d9", name: "DebugSetMute" },
      { dll: "w32skrnl", name: "_ImteFromHModule@4" },
      { dll: "w32skrnl", name: "_BaseAddrFromImte@4" },
      { dll: "kernel32", name: "GetDiskFreeSpaceExA" },
      { dll: "kernel32", name: "GetDiskFreeSpaceExW" },
      ...KERNEL32_VISTA_WARMUP_EXPORTS,
    ]);

    try {
        const { ensureProcessDefaultActivationContext } = await import("./modules/kernel32/process/actctx");
        await ensureProcessDefaultActivationContext(
            system.process.getCurrentMemory(),
            module.baseAddress
        );
    } catch (e) {
        Logger.warn(LogCategory.SYSTEM, `[ActCtx] preload failed: ${e}`);
    }

    // Enable WASM hypercall dispatch now that stubs are registered
    if (hypercallDataManager.isInitialized() && hypercallDataManager.getRegisteredCount() > 0) {
        hypercallDataManager.enable();
        // NOTE: Heap slab allocation deferred — allocating 4MB during init steals memory
        // from MapViewOfFile and other game loading operations. Slab will be allocated
        // lazily after the first frame when loading pressure subsides.
    }

    // Collect DLLs that need DllMain(DLL_PROCESS_ATTACH) before EXE entry
    const pendingDllInits = system.process.loader.getPendingDllInits();
    if (pendingDllInits.length > 0) {
      Logger.warn(LogCategory.SYSTEM,
        `DllMain trampoline: ${pendingDllInits.length} DLL(s): ${pendingDllInits.map(d => `${d.name}@0x${d.entryPoint.toString(16)}`).join(', ')}`);
    } else {
      Logger.warn(LogCategory.SYSTEM, `DllMain trampoline: NO DLLs with entry points queued`);
    }

    // Stop current execution
    await system.process.v86.stop();

    const cpu = system.process.v86.cpu || (system.process.v86.v86 && system.process.v86.v86.cpu);
    const mem8 = system.process.v86.mem8 || (system.process.v86.v86 && system.process.v86.v86.cpu.mem8);

    if (!cpu || !mem8) {
      // Fatal and unrecoverable: route it through the single crash funnel like every
      // other fatal class, or the host waits forever on a load that already died.
      system.reportGuestCrash({
        reason: "PE load failed: could not find CPU or memory for bootloader setup",
        eip: 0, threadId: null,
      });
      return "failed";
    }

    // Create the bootloader that will switch to protected mode and jump to PE entry
    // The bootloader now includes the GDT data bundled at offset 512
    // Allocate main thread stack from HEAP using the PE's SizeOfStackReserve.
    // The old 64KB stack at 0x80000-0x90000 was too small for games with deep call
    // stacks (e.g., UT's recursive UObject deserialization during level loading).
    const peStackReserve = module.sizeOfStackReserve || 0;
    const mainStackSize = mainStackReserve(peStackReserve);
    // Every CreateThread reserves the same, since dwStackSize only names the initial commit.
    system.scheduler?.setImageStackReserve(mainStackSize);
    let stackPointer: number;
    if (system.process?.memory) {
      const { base: stackBase, top } = allocateMainStack(system.process.memory, mainStackSize);
      stackPointer = top;
      Logger.log(LogCategory.SYSTEM,
        `Main thread stack: 0x${stackBase.toString(16)}-0x${stackPointer.toString(16)} (${(mainStackSize / 1024).toFixed(0)}KB, PE requested ${(peStackReserve / 1024).toFixed(0)}KB)`);
    } else {
      // Fallback to low-memory boot stack if HEAP not available yet
      stackPointer = 0x90000;
      Logger.warn(LogCategory.SYSTEM, `Main thread stack: fallback to 0x${stackPointer.toString(16)} (HEAP not available)`);
    }
    const wwt = system.process.v86 instanceof WwtEmulator;
    // WWT guards data accesses to the first 64 KiB. Keep the DllMain table in
    // ordinary allocated RAM while continuing to share the low-memory GDT/IDT.
    const dllTableAddress = wwt ? system.process.memory.alloc((pendingDllInits.length + 1) * 8, 'THUNK_DATA') : undefined;
    const { code: bootCode, loadAddress, startAddress, protectedEntry, gdtAddress, idtAddress, externalDllTable } =
      createBootloader(module.entryPoint, stackPointer, pendingDllInits, dllTableAddress);
    if (externalDllTable && dllTableAddress !== undefined) mem8.set(externalDllTable, dllTableAddress);

    // Write bootloader at 0x7C00 (includes code + boot sig + GDT at 0x7E00)
    writeGuestCode(mem8, bootCode, loadAddress);
    Logger.log(LogCategory.SYSTEM, `Bootloader+GDT written at 0x${loadAddress.toString(16)}, size: ${bootCode.length}`);

    // Initialize page tables in guest memory (identity-mapped).
    // Pages are all Present+RW+User. Paging is ENABLED later by thunk dispatcher
    // when bootloader signals PM+IDT ready (0xDEAD0003 marker).
    const { PageTableManager } = await import('./core/memory/page-table-manager');
    const ptm = new PageTableManager(
        () => system.process!.v86.mem8 || system.process!.v86.v86?.cpu?.mem8,
        () => cpu.wm?.exports
    );
    const { VER_PLATFORM_WIN32_WINDOWS } = await import('./core/emulator-config-manager');
    const win9x = EmulatorConfig.getInstance().osVersion.platformId === VER_PLATFORM_WIN32_WINDOWS;
    ptm.initialize(mem8.length, win9x);
    system.process!.pageTableManager = ptm;
    system.process!.addressSpace.onAccessChange = (base, size) => {
      system.scheduler.forgetPriorityMirrorsOverlapping(base, size);
      if (system.process?.v86 instanceof WwtEmulator) system.process.v86.cpu.updateCodePermissions(base, size);
    };

    // Provide stack bounds to scheduler for main thread TEB allocation
    system.scheduler.setMainStackInfo(stackPointer, mainStackSize);

    if (wwt) {
      cpu.enterProtectedMode({ eip: protectedEntry, esp: stackPointer, gdtBase: gdtAddress, idtBase: idtAddress });
    } else {
      // v86.restart() leaves the CPU in real mode. Point CS:IP at the startup image.
      if (cpu.sreg) cpu.sreg[1] = 0x0000;
      cpu.instruction_pointer[0] = startAddress;
      if (cpu.segment_offsets) {
        for (let i = 0; i < 6; i++) cpu.segment_offsets[i] = 0;
      }
    }
    Logger.log(LogCategory.SYSTEM, `Starting bootloader execution at 0x${(wwt ? protectedEntry : startAddress).toString(16)}`);

    const startLoadedImage = (): void => {
      resumeEmulator();
      framePacer.start();
      gameSessionActive = true;
    };
    await awaitSessionNetwork();
    if (childStartupGate && !childStartupGate.isPrepared) {
      childStartupGate.prepare(async preparation => {
        await awaitSessionNetwork();
        // Preserve the existing guest-image preparation in the CHILD address space.
        const imageEnd = module.baseAddress + module.size;
        for (const patch of preparation?.imagePatches ?? []) {
          const binary = atob(patch.data), bytes = Uint8Array.from(binary, ch => ch.charCodeAt(0));
          const address = patch.address >>> 0;
          if (address < module.baseAddress || address + bytes.length > imageEnd) {
            throw new Error("Child image preparation lies outside its mapped image");
          }
          writeGuestCode(system.process!.getCurrentMemory(), bytes, address);
        }
      }, startLoadedImage);
    } else startLoadedImage();
    return "ok";
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    Logger.error(LogCategory.SYSTEM, `PE load failed: ${message}`);
    // Route through the single crash funnel so the host shows the standard
    // "game crashed" dialog with a copyable report (e.g. a missing HLE API
    // discovered while generating import thunks), instead of a silent worker log.
    system.reportGuestCrash({ reason: `PE load failed: ${message}`, eip: 0, threadId: null });
    return "failed";
  }
};

const writeVfsOverride = async (path: string, data: Uint8Array): Promise<void> => {
  const vfs = System.getInstance().fileSystem;
  const handle = await vfs.open(path, 0x40000000, 2); // GENERIC_WRITE, CREATE_ALWAYS
  if (!handle) {
    throw new Error(`unable to create VFS override "${path}"`);
  }
  await vfs.write(handle, data);
  await vfs.flushFile(handle.path);
};

const decodeWriteFileSpec = (spec: WgbWriteFileSpec): Uint8Array | null => {
  if (typeof spec.text === "string") {
    return new TextEncoder().encode(spec.text);
  }
  if (typeof spec.base64 === "string") {
    const bin = atob(spec.base64);
    const data = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) data[i] = bin.charCodeAt(i);
    return data;
  }
  if (Array.isArray(spec.leDwords)) {
    const data = new Uint8Array(spec.leDwords.length * 4);
    const view = new DataView(data.buffer);
    for (let i = 0; i < spec.leDwords.length; i++) {
      view.setUint32(i * 4, spec.leDwords[i] >>> 0, true);
    }
    return data;
  }
  return null;
};

// Apply the manifest's data-driven writeFiles list: per-game config overrides that
// previously lived as hardcoded compatibility patches (e.g. Blade of Darkness forcing
// its D3D raster via Blade.config/D3d.cfg — now declared in that bundle's manifest).
const applyManifestWriteFiles = async (): Promise<void> => {
  // createDirs first: recreate installer-made empty dir trees (lost by store-only
  // ZIP packing) so both writeFiles below and the game itself find them.
  const dirs = EmulatorConfig.getInstance().createDirs;
  for (const dir of dirs) {
    try {
      System.getInstance().fileSystem.ensureDirTreeSync(dir);
      Logger.log(LogCategory.SYSTEM, `createDirs: ensured "${dir}"`);
    } catch (err) {
      Logger.error(LogCategory.SYSTEM, `createDirs: failed for "${dir}": ${err}`);
    }
  }
  const specs = EmulatorConfig.getInstance().writeFiles;
  if (!specs.length) return;
  const vfs = System.getInstance().fileSystem;
  for (const spec of specs) {
    if (spec.ifAbsent && vfs.getFileSize(spec.path) > 0) {
      Logger.log(LogCategory.SYSTEM, `writeFiles: "${spec.path}" already present, skipped (ifAbsent)`);
      continue;
    }
    const data = decodeWriteFileSpec(spec);
    if (!data) {
      Logger.warn(LogCategory.SYSTEM, `writeFiles: "${spec.path}" has no valid content (text/base64/leDwords) — skipped`);
      continue;
    }
    try {
      // mkdir -p the parent dirs first: writeVfsOverride uses CREATE_ALWAYS, which
      // returns null on a missing parent dir (faithful Win32) and would otherwise
      // silently drop the write. Emulator-side injection, like a setup step.
      vfs.ensureParentDirsSync(spec.path);
      await writeVfsOverride(spec.path, data);
      Logger.log(LogCategory.SYSTEM, `writeFiles: wrote "${spec.path}" (${data.length} bytes)`);
    } catch (err) {
      Logger.error(LogCategory.SYSTEM, `writeFiles: failed to write "${spec.path}": ${err}`);
    }
  }
};

/** Recursively merge `src` into `target` (plain objects merged, everything else replaced). */
const deepMergeInto = (target: Record<string, unknown>, src: Record<string, unknown>): void => {
  for (const k of Object.keys(src)) {
    const v = src[k];
    const cur = target[k];
    if (v && typeof v === "object" && !Array.isArray(v) && cur && typeof cur === "object" && !Array.isArray(cur)) {
      deepMergeInto(cur as Record<string, unknown>, v as Record<string, unknown>);
    } else {
      target[k] = v;
    }
  }
};

async function importInstallerBundle(source: BuildSource) {
  const staged = await buildStagedBundle(source, (phase, percent, label) => {
    self.postMessage({ type: "loading_progress", phase, percent, label });
  });
  const result = await finalizeBundle({ stagedPath: staged.stagedPath, manifest: staged.manifest, destination: "library",
    onProgress: (percent, label) => self.postMessage({ type: "loading_progress", phase: "packing", percent, label }) });
  const cached = await WgbCache.openSyncSourceForUrl("/apps/byo/" + result.cacheKey);
  if (!cached) throw new Error("Could not open imported game from browser storage");
  return WgbLoader.fromSource(cached);
}

/** Pause the scheduler before replacing guest state. */
const prepareFullGameSwitch = async (preserveBundleSource = false): Promise<void> => {
  const system = System.getInstance();
  system.setGuestPaused(true);
  isPaused = true;
  await system.guests.close();
  execHealth.reset();
  statsOverlay.reset();
  stopChildProcesses();
  if (gameSessionActive) {
    Logger.log(LogCategory.SYSTEM, "[GameSwitch] full reset before loading new game");
  }
  __wasmTrapReported = false;
  gdiPresentDiagLogged = false;
  gdiLastGuestPresentSerial = -1;
  _prefetchController?.abort();
  _prefetchController = null;
  setBootOverlayActive(false);

  cancelRegistryAutosave();
  if (system.process?.v86) {
    if (gdiPresentRafId !== null) {
      cancelAnimationFrame(gdiPresentRafId);
      gdiPresentRafId = null;
    }
    framePacer.stop();
    system.windowManager.wakeWaiters();
    try {
      await system.process.v86.stop();
    } catch (e) {
      Logger.warn(LogCategory.SYSTEM, `[GameSwitch] v86.stop failed: ${e}`);
    }
  }

  if (!preserveBundleSource) {
    const io = (globalThis as { __wgbSabIo?: SabIoSource }).__wgbSabIo;
    (globalThis as { __wgbBlockCache?: { close(): void } }).__wgbBlockCache?.close();
    await io?.closeAsync();
    (globalThis as { __wgbSabIo?: SabIoSource }).__wgbSabIo = undefined;
    (globalThis as { __wgbBlockCache?: unknown }).__wgbBlockCache = undefined;
    WgbCache.releaseMountedSource();
  }
  resetHeapSlab();
  await system.reset();
  lanNetwork.reset();
  if (state.inputBuffer) system.connectInput(state.inputBuffer);
  gameSessionActive = false;
  bootMark("system-reset-done");
};

/** Replace the WWT runtime at a clean game switch, reusing the worker's canvas. */
async function switchWwtRuntime(manifest: WgbManifest | undefined, program: Uint8Array, queueBoot: () => void): Promise<boolean> {
  const current = System.getInstance().process?.v86, mode = wwtModeFor(manifest);
  if (!(current instanceof WwtEmulator) || (activeWwtMode === mode &&
    activeWwtProcessors === await chooseWwtProcessors(mode, manifest, program))) return false;
  const canvas = state.canvas;
  if (!canvas) throw new Error("No canvas for WWT mode switch");
  queueBoot();
  await initEmulator(canvas, current);
  return true;
}

/**
 * The single host-facing "what bundle is this" post. Both load paths (load_bundle and
 * the pendingBundle path inside initEmulator) go through here — the host keys per-game touch
 * layouts on `gameId` and reads the authored `emulator.touch` tier from this message, so
 * a site that posts one field and not the other silently substitutes auto-detect for an
 * authored layout on that path.
 */
const postBundleMeta = (manifest: WgbManifest, gameId: string): void => {
  const title = typeof manifest.title === "string" ? manifest.title.trim() : "";
  const name = typeof manifest.name === "string" ? manifest.name.trim() : "";
  self.postMessage({
    type: "bundle_meta",
    name: title || name,
    gameId,
    touch: manifest.emulator?.touch ?? null,
  });
};

/** @transient(boots this worker has run; a savestate loads only on the first, into untouched module state) */
let bootsInThisWorker = 0;

const loadBundleImpl = async (payload: BundleLoadPayload) => {
  const system = System.getInstance();
  if (!system.process) {
    pendingBundle = payload;
    return;
  }
  // The Process exists but the dispatch table may still be empty (see hleReady).
  await hleReady;
  bootsInThisWorker++;

  bootMark("load-bundle-start");
  // Manifest overrides are keyed by URL and can be read while the previous game
  // shuts down and the next archive opens. Wait for them before applying any config.
  const overrideKey = payload.url ? WgbCache.keyForUrl(payload.url) : null;
  const overridePromise = overrideKey !== null ? WgbCache.getManifestOverride(overrideKey).then(override => {
    bootMark("manifest-override-read");
    return override;
  }) : null;

  // Scope the GPU-error census to this run, so report().gpuErrors answers "this game",
  // not "everything since the worker started".
  resetGpuErrors();
  // A previous run's lost devices/surfaces are not this run's state.
  resetDeviceLossContract();

  const prepared = preparedPendingBundle && preparedPendingBundle.payload === payload ? preparedPendingBundle.bundle : null;
  preparedPendingBundle = null;
  await prepareFullGameSwitch(prepared !== null);
  lastBundlePayload = payload;
  beginPeAotLaunch(payload.launchId ?? 0);

  // Restart placeholder drawing
  placeholderActive = true;
  if (state.ctx) {
    requestAnimationFrame(drawPlaceholder);
  }

  try {
    // NOTE: the writable overlay is opened AFTER the bundle's gameId is known (per-game container,
    // see below) — it can't be rooted before we know which game's container to open.
    bootMark("pre-overlay");

    let bundle = prepared;
    if (bundle) {
      // The early RAM/config probe already opened this archive and its source.
    } else if (payload.url) {
      // Prefer a cached bundle read SYNCHRONOUSLY off disk via a sync-access handle —
      // no 1.5GB BufferSource held in worker RAM, and the same OPFS copy a disk-blob
      // load of this game would use (one copy per game, not two).
      const url = payload.url;
      // A dev disk route (sidecar /wgb?path=, Vite /__wgb/?path=) is already a local file:
      // stream it, never copy it into OPFS (see wgb-cache-policy.ts).
      const persist = shouldPersistBundleUrl(url);
      bundle = persist ? await WgbLoader.fromCache(url) : null;
      if (!bundle && isImportedBundleUrl(url)) {
        throw new Error(`${WgbCache.keyForUrl(url)} is not in browser storage, or another tab has it open.`);
      }

      // Stream the bundle on demand instead of a full OPFS download — instant start,
      // NO blocking multi-GB copy (a 1.6 GB game boots after fetching just what the
      // boot path reads). Needs cross-origin isolation for the SAB I/O worker (prod
      // Pages sets COOP/COEP; the dev server too) and a Range-honoring origin (the R2
      // Pages Function serves 206). create() probes both, so any failure throws and we
      // fall through to the OPFS-download/staging path below, unchanged.
      // `preload` (catalog entry) opts a deployment out of on-demand streaming: one
      // sequential download into OPFS beats hundreds of range round-trips wherever
      // per-request latency is the cost (self-hosted stand behind a reverse proxy).
      // `__noSabIo` forces the OPFS-staged path so the streaming transport can be A/B'd
      // against a local synchronous pread — the ceiling for any transport change.
      const streamCapable = (globalThis as unknown as { crossOriginIsolated?: boolean }).crossOriginIsolated === true
        && !bundle
        && (!persist || (payload.preload !== true && payload.io?.mode !== "preload-full"))
        && (globalThis as Record<string, unknown>).__noSabIo !== true;
      let streamError: unknown = null;
      if (streamCapable) {
        try {
          // Cold reads from async-capable APIs park their guest thread; disk hits
          // keep the synchronous path. Without SAB, stage a complete local bundle.
          const sabIo = await SabIoSource.create(url);
          const src = sabIo;
          (globalThis as { __wgbSabIo?: SabIoSource }).__wgbSabIo = sabIo;
          Logger.log(LogCategory.SYSTEM, `WGB: streaming "${url}" via SAB I/O worker`);
          // Reflect the actual streaming stages (index read → entrypoint fetch) in the
          // loading UI instead of a static "Streaming" — the prefetch phase below then
          // takes over with its determinate "N / M files" bar.
          const postStreamStage = (label: string) =>
            self.postMessage({ type: "loading_progress", phase: "loading", percent: 100, label });
          postStreamStage("Streaming");
          try {
            bundle = await WgbLoader.fromSource(src, postStreamStage);
          } catch (loadErr) {
            // fromSource failed after the I/O worker spun up — terminate it so the
            // fallthrough to OPFS staging doesn't leak a live worker + its SAB.
            (globalThis as { __wgbBlockCache?: { close(): void } }).__wgbBlockCache?.close();
            await sabIo.closeAsync();
            (globalThis as unknown as { __wgbSabIo?: unknown }).__wgbSabIo = undefined;
            (globalThis as { __wgbBlockCache?: unknown }).__wgbBlockCache = undefined;
            throw loadErr;
          }
        } catch (e) {
          streamError = e;
          Logger.log(LogCategory.SYSTEM, `WGB: sync-stream unavailable (${(e as Error).message})${persist ? " — staging to OPFS" : ""}`);
        }
      }

      // The fallback below downloads the WHOLE bundle into OPFS; for a local disk bundle
      // that is the multi-GB copy this policy exists to avoid. `__noSabIo` still opts in.
      if (!bundle && !persist && (globalThis as Record<string, unknown>).__noSabIo !== true) {
        const reason = streamError instanceof Error ? streamError.message
          : streamError ? String(streamError) : "page is not cross-origin isolated";
        throw new Error(`Could not stream local bundle ${url} (${reason}). Local disk bundles are not ` +
          `copied into browser storage; check that the dev sidecar (:3001) or Vite /__wgb/ route is serving it.`);
      }

      if (!bundle) {
      const downloadToRam = async (): Promise<Uint8Array> => {
        self.postMessage({ type: "loading_progress", phase: "downloading", percent: 0, indeterminate: true, label: "0 MB" });
        const buf = await WgbCache.downloadWithProgress(url, (loaded, total) => {
          const percent = total > 0 ? Math.round(loaded / total * 100) : 0;
          const loadedMb = (loaded / 1024 / 1024).toFixed(0);
          const totalMb = total > 0 ? ` / ${(total / 1024 / 1024).toFixed(0)} MB` : " MB";
          self.postMessage({ type: "loading_progress", phase: "downloading", percent, indeterminate: !(total > 0), label: `${loadedMb}${totalMb}` });
        });
        self.postMessage({ type: "loading_progress", phase: "starting", percent: 100, label: "" });
        return buf;
      };

      let downloadedBuffer: Uint8Array | null = null;
      // Cache miss — stream the download STRAIGHT into the OPFS sync handle (no
      // monolithic RAM buffer). This is the only path that works for bundles past
      // V8's max ArrayBuffer size (~2GB) — e.g. the 2.5GB XIII bundle, where the
      // in-RAM concat throws "Array buffer allocation failed". Fall back to the
      // in-RAM download only when OPFS/SAH streaming is unavailable (smaller bundles).
      let syncSource = await WgbCache.downloadToSyncSource(url, (loaded, total) => {
        const percent = total > 0 ? Math.round(loaded / total * 100) : 0;
        const loadedMb = (loaded / 1024 / 1024).toFixed(0);
        const totalMb = total > 0 ? ` / ${(total / 1024 / 1024).toFixed(0)} MB` : " MB";
        self.postMessage({ type: "loading_progress", phase: "downloading", percent, indeterminate: !(total > 0), label: `${loadedMb}${totalMb}` });
      }).catch((e) => {
        Logger.warn(LogCategory.SYSTEM, `WGB: streaming download failed (${e}) — falling back to in-RAM`);
        return null;
      });
      if (syncSource) {
        self.postMessage({ type: "loading_progress", phase: "starting", percent: 100, label: "" });
      } else {
        downloadedBuffer = await downloadToRam();
        syncSource = await WgbCache.openSyncSourceForUrl(url);
      }

      // Prefer the off-disk sync source (no RAM copy). But the OPFS persist of a
      // large bundle can silently truncate (a partial write passes the size guard,
      // then ZipArchive.init fails "EOCD not found"). When the copy is damaged,
      // fall back to the in-RAM download — NOT fromUrl(), whose HTTP-range path
      // breaks under dev servers that ignore Range and return the whole file
      // (Content-Range 0-EOF → the EOCD tail read lands on the file START).
      const loadFromRam = async () => {
        if (!downloadedBuffer) downloadedBuffer = await downloadToRam();
        // Last resort, so this is where a URL that never served a bundle finally has to
        // say so. A dev server answers a missing .wgb with 200 + its index page, and every
        // layer downstream then reports the same useless "EOCD not found" — name the URL
        // and what actually came back instead.
        if (sniffBlobHead(downloadedBuffer) !== "wgb") {
          const preview = new TextDecoder("utf-8", { fatal: false })
            .decode(downloadedBuffer.subarray(0, 80)).replace(/\s+/g, " ").trim();
          throw new Error(
            `${url} did not return a WGB bundle — got ${downloadedBuffer.byteLength} bytes ` +
            `starting with "${preview}". Check the bundle path.`);
        }
        Logger.warn(LogCategory.SYSTEM, `WGB: loading from the in-RAM download (${(downloadedBuffer.byteLength / 1048576).toFixed(1)} MB) — OPFS cache unusable`);
        return WgbLoader.fromBuffer(downloadedBuffer);
      };
      if (syncSource) {
        try {
          bundle = await WgbLoader.fromSource(syncSource);
        } catch (e) {
          if (!(await WgbCache.dropDamagedDownload(url, e))) throw e;
          bundle = await loadFromRam();
        }
      } else {
        bundle = await loadFromRam();
      }
      } // end if (!bundle) — dev sync-stream did not already produce a bundle
    } else if (payload.blobs && payload.blobs.length) {
      bundle = await importInstallerBundle({ blobs: payload.blobs });
    } else if (payload.blob) {
      const head = new Uint8Array(await payload.blob.slice(0, 64).arrayBuffer());
      const headKind = sniffBlobHead(head);

      // Disk blobs are staged into OPFS for synchronous reads; surface that as a
      // "caching" phase so the loading overlay doesn't sit on a bare "Loading…".
      const onCacheProgress = (done: number, total: number) => {
        const doneMb = (done / 1024 / 1024).toFixed(0);
        const totalMb = (total / 1024 / 1024).toFixed(0);
        const percent = total > 0 ? Math.round(done / total * 100) : 0;
        self.postMessage({ type: "loading_progress", phase: "caching", percent, label: `${doneMb} / ${totalMb} MB` });
      };

      if (headKind === "wgb") {
        bundle = await WgbLoader.fromBlob(payload.blob, onCacheProgress);
      } else if (headKind === "unknown") {
        const msg = "Unrecognized file format";
        self.postMessage({ type: "installer_unsupported", message: msg });
        throw new Error(msg);
      } else {
        const kind = detectSourceFormat(blobRandomAccess(payload.blob));

        if (kind === "pe") {
          await loadPeData(new Uint8Array(await payload.blob.arrayBuffer()));
          return;
        }
        if (kind === "unknown" || kind === "inno-unsupported") {
          const msg = kind === "inno-unsupported"
            ? "This Inno Setup version is not supported"
            : "Unrecognized file format";
          self.postMessage({ type: "installer_unsupported", message: msg });
          throw new Error(msg);
        }
        if (kind === "inno") {
          bundle = await importInstallerBundle({ blob: payload.blob });
        } else {
          bundle = await WgbLoader.fromBlob(payload.blob, onCacheProgress);
        }
      }
    } else {
      bundle = await WgbLoader.fromBuffer(payload.data as Uint8Array);
    }

    bootMark("wgb-loaded");

    // Apply a UI-authored manifest override (manifest editor) for cached bundles — a
    // non-destructive layer merged onto the bundle's manifest, so the .wgb is never rewritten.
    // The layers chosen on the game's card are stored with it, and they go on top. A bundle that
    // comes back from a change of the runtime has both already.
    if (!bundle.layers) {
      const { layers: chosen, ...override } = await overridePromise ?? {};
      if (Object.keys(override).length) {
        const prevEntrypoint = bundle.manifest.entrypoint;
        deepMergeInto(bundle.manifest as unknown as Record<string, unknown>, override);
        Logger.log(LogCategory.SYSTEM, `WGB: applied manifest override for "${overrideKey}"`);
        // The entrypoint EXE bytes were resolved from the ORIGINAL manifest before the
        // override merged — if the override changed the entrypoint, re-read the new EXE
        // from the archive so the override actually takes effect (else we silently boot
        // the original entrypoint).
        if (bundle.manifest.entrypoint && bundle.manifest.entrypoint !== prevEntrypoint) {
          bundle.entrypointBytes = await readEntrypointBytes(bundle.archive, bundle.manifest.entrypoint);
          Logger.log(LogCategory.SYSTEM,
            `WGB: entrypoint override "${prevEntrypoint}" -> "${bundle.manifest.entrypoint}" (${bundle.entrypointBytes.length} bytes)`);
        }
      }
      const beside = overrideKey === null ? undefined : await openLayerFiles(overrideKey, file => WgbCache.openLayerSource(file));
      await applyLayers(bundle, payload.layers ?? (Array.isArray(chosen) ? chosen.map(String) : undefined), beside);
    }

    if (await switchWwtRuntime(bundle.manifest, bundle.entrypointBytes, () => {
      bootsInThisWorker--;
      pendingBundle = payload;
      preparedPendingBundle = { payload, bundle };
    })) return;
    bootMark("bundle-runtime-ready");

    // Resolve the per-game container key (WGB v2 gameId, namespaced) and open this game's writable
    // overlay (bottleship/games/<containerDir>/overlay/). On a game switch the previous overlay is
    // closed and re-rooted so game B never sees game A's files (#5 isolation). Registry persistence
    // (below) keys by this same gameId.
    const gameId = resolveGameId(bundle.manifest);
    Logger.log(LogCategory.SYSTEM, `WGB: gameId="${gameId}" container="${gameIdToContainerDir(gameId)}"`);
    // Host overlay/title: surface the manifest display name as soon as we know it
    // (covers ?game=dev&load=… where the shell would otherwise keep saying "Dev").
    postBundleMeta(bundle.manifest, gameId);
    const { layers } = bundle;
    const savesId = layerSavesId(gameId, layers?.active ?? []);
    if (layers) {
      Logger.log(LogCategory.SYSTEM, `WGB: layers: ${layers.active.map(({ id }) => id).join(", ") || "none"}, saves of "${savesId}"`);
      // The last start may have had other layers: no file may be open when the saves are copied or put aside.
      await system.fileSystem.detachOverlay();
      if (savesId !== gameId) await copySavesOnce(gameId, savesId, () =>
        self.postMessage({ type: "loading_progress", phase: "loading", percent: 100, label: "Copying saves" }));
    }
    await system.fileSystem.initOverlay(savesId);
    void pipelineLibrary.open(gameId, "main");
    void pipelineLibrary.bring(readBundleShaders(bundle.archive));
    const streamed = (globalThis as { __wgbSabIo?: SabIoSource }).__wgbSabIo?.identity();
    const blocks = (globalThis as { __wgbBlockCache?: CachedSource }).__wgbBlockCache;
    if (streamed?.etag && blocks) await keepReadOrder(gameId, `${streamed.etag}|${streamed.size}`, blocks);
    bootMark("overlay-opened");
    await system.fileSystem.ensureOverlayIndex();
    if (bundle.readStoredText) await system.fileSystem.restoreStoredNames(bundle.readStoredText);
    // Filled after manifest config is applied; AOT versioning depends on CPU flags.
    let aotPrepared: Promise<{ loaded: number; key: string } | { error: string; key?: string }> | null = null;
    // Install the per-game persist/ephemeral policy (#12): ephemeral writes stay in memory, never OPFS.
    system.fileSystem.setPathPolicy(new PathPolicy({
        ephemeral: bundle.manifest.emulator?.ephemeral,
        persistOnly: bundle.manifest.emulator?.persistOnly,
        persist: bundle.manifest.emulator?.persist,
    }));
    bootMark("overlay-init-done");

    const romRoot = bundle.manifest.rom ?? "assets";
    const romIndex = layers?.files ?? buildRomIndex(bundle.archive, romRoot);
    system.fileSystem.mountRom(bundle.archive, romRoot, romIndex);
    const setAside = await system.fileSystem.settleWrittenFiles(layers?.covered);
    const notes = [...layers?.warnings ?? []];
    if (setAside.length) notes.push(`The game changed these files while it had other layers, so they are put aside until you use those again: ${nameList(setAside)}.`);
    for (const note of notes) Logger.warn(LogCategory.SYSTEM, `WGB: ${note}`);
    if (notes.length) self.postMessage({ type: "layer_notes", notes });
    // Always set the CD redirect (null clears a prior game's redirect — no cross-game leak).
    const cdPath = bundle.manifest.emulator?.cdPath ?? null;
    system.fileSystem.setCdRedirect(cdPath);
    system.fileSystem.setCdVolumeLabel(bundle.manifest.emulator?.cdLabel ?? null);
    if (cdPath) Logger.log(LogCategory.SYSTEM, `VFS: CD-ROM drive (D:) redirected to "${cdPath}"`);
    bootMark("rom-mounted");

    // Make the config/text file class sync-readable before the CPU runs: games
    // read these via GetPrivateProfileString / msvcrt fgetc, which can't await a
    // CachedSource fault-in (see VirtualFileSystem.romPinned). E.g. Morrowind
    // aborts with "Font 0 not found in Morrowind.ini" if its INI reads as empty.
    //
    // Only the entries that need it: one the archive can already range-read
    // synchronously is sync-readable WITHOUT a RAM copy, and pinning it just moves the
    // whole file up front — on Far Cry's thousands of text files that was most of the
    // mount, paid before the CPU is allowed to run.
    {
        const configExts = new Set(['ini', 'cfg', 'conf', 'txt', 'cnt', 'inf', 'reg', 'lst']);
        const configRels: string[] = [];
        for (const [rel, entry] of romIndex) {
            if (entry.isDirectory) continue;
            const ext = rel.split('.').pop()?.toLowerCase() ?? '';
            if (!configExts.has(ext)) continue;
            if (bundle.archive.canRangeReadSync(entry)) continue;
            configRels.push(rel);
        }
        if (configRels.length > 0) {
            await system.fileSystem.pinRomFiles(configRels, 8);
        }
    }

    // Phase 1: parallel prefetch of DLLs, EXEs, and small files before loadPeData.
    // This converts serial per-DLL range requests into a parallel burst so the CPU
    // isn't stalled waiting for each import DLL to arrive.
    {
        const criticalExts = new Set(['dll', 'exe', 'drv', 'ocx', 'vxd']);
        const criticalRels: string[] = [];
        const seen = new Set<string>();

        // The image class (DLL/EXE) is here for LATENCY BATCHING: the PE loader reads each
        // import serially, so pulling them in one parallel burst removes a chain of cold
        // round trips from the critical path — a win that has nothing to do with caching.
        //
        // The "any small file" clause was a romCache warm-up, and it rests on a premise
        // that does not hold: an entry the archive can already range-read synchronously
        // gains no capability from being copied into romCache, so the burst just moves
        // the file for reads the game may never make. Keep the ones that genuinely
        // cannot be served synchronously.
        const smallCap = (globalThis as Record<string, unknown>).__legacyRomPrefetch1 === true ? 256 * 1024 : 0;
        for (const [rel, entry] of romIndex) {
            if (entry.isDirectory) continue;
            const ext = rel.split('.').pop()?.toLowerCase() ?? '';
            const small = entry.uncompressedSize < smallCap
                || (entry.uncompressedSize < 256 * 1024 && !bundle.archive.canRangeReadSync(entry));
            if (criticalExts.has(ext) || small) {
                if (!seen.has(rel)) { seen.add(rel); criticalRels.push(rel); }
            }
        }

        // Add manifest prefetch hints (simple glob support)
        if (bundle.manifest.emulator?.prefetch) {
            for (const pattern of bundle.manifest.emulator.prefetch) {
                const re = new RegExp(
                    '^' + pattern.toLowerCase()
                        .replace(/\./g, '\\.')
                        .replace(/\*\*/g, '.*')
                        .replace(/\*/g, '[^/]*') + '$'
                );
                for (const rel of romIndex.keys()) {
                    if (re.test(rel) && !seen.has(rel)) {
                        seen.add(rel);
                        criticalRels.push(rel);
                    }
                }
            }
        }

        Logger.log(LogCategory.SYSTEM, `WGB: phase1 prefetch starting — ${criticalRels.length} files`);
        const t1 = performance.now();

        // Report prefetch progress to the host loading UI as a determinate bar.
        // Throttle by integer percent so we don't spill a postMessage per file.
        let lastPct = -1;
        const onPrefetchProgress = (processed: number, total: number) => {
            if (total === 0) return;
            const percent = Math.round((processed / total) * 100);
            if (percent === lastPct) return;
            lastPct = percent;
            self.postMessage({
                type: "loading_progress",
                phase: "prefetch",
                percent,
                label: `${processed} / ${total} files`,
            });
        };
        self.postMessage({
            type: "loading_progress",
            phase: "prefetch",
            indeterminate: criticalRels.length === 0,
            percent: 0,
            label: `0 / ${criticalRels.length} files`,
        });

        // 3-second timeout — don't block startup on slow connections.
        _prefetchController?.abort();
        const phase1Controller = new AbortController();
        _prefetchController = phase1Controller;
        let phase1Timeout: ReturnType<typeof setTimeout> | null = null;
        try {
            await Promise.race([
                system.fileSystem.prefetchRomFiles(criticalRels, 8, onPrefetchProgress, phase1Controller.signal),
                new Promise<void>(r => {
                    phase1Timeout = setTimeout(() => {
                        phase1Controller.abort();
                        r();
                    }, 3000);
                }),
            ]);
        } finally {
            if (phase1Timeout !== null) clearTimeout(phase1Timeout);
            if (_prefetchController === phase1Controller) _prefetchController = null;
        }

        Logger.log(LogCategory.SYSTEM, `WGB: phase1 done in ${(performance.now() - t1) | 0}ms`);
    }
    const liveIo = (globalThis as { __wgbSabIo?: SabIoSource }).__wgbSabIo;
    if (liveIo && payload.url) {
      const policy = payload.io ?? bundle.manifest.emulator?.io ?? {};
      // No background fill for a local disk bundle: fill exists to complete the OPFS copy.
      const mode = !shouldPersistBundleUrl(payload.url) ? "stream"
        : payload.preload ? "preload-full" : policy.mode ?? "stream+fill";
      if (mode === "preload-full") {
        await liveIo.preloadFull();
      } else if (policy.profileUrl && mode !== "stream") {
        // The profile only orders preload/fill; plain "stream" (always the case for a local
        // disk route, whose ETag is a size/mtime stamp rather than the content hash a
        // profile may have been recorded against) has no use for it, so it is neither
        // fetched nor allowed to fail the boot.
        const response = await fetch(policy.profileUrl, { signal: AbortSignal.timeout(15_000), cache: "no-cache" });
        if (!response.ok) throw new Error(`WGB profile HTTP ${response.status}`);
        const profile = parseIoProfile(await response.json());
        const identity = liveIo.identity();
        if (profile.size !== identity.size || !identity.etag || profile.etag !== identity.etag
            || profile.url !== identity.url) throw new Error("WGB profile belongs to a different bundle version");
        const order = profileChunkOrder(profile, liveIo.chunkBytes);
        if (mode === "preload-profile") {
          await liveIo.preloadChunks(profileChunkOrder(profile, liveIo.chunkBytes, policy.preloadPhases ?? ["loading", "first-level"]));
        }
        liveIo.armFill(order);
      } else if (mode !== "stream") {
        if (mode === "preload-profile") throw new Error("preload-profile requires io.profileUrl");
        if (mode === "stream+fill") liveIo.armFill();
      }
    }
    bootMark("prefetch-done");

    // Video knobs come from the effective quality (user pref + manifest layer), read per frame.
    videoEngine.setQualitySource(() => EmulatorConfig.getInstance().quality);
    if (!EmulatorConfig.getInstance().skipVideo) {
        void videoEngine.ensureLoaded().then(() => {
            Logger.log(LogCategory.SYSTEM, "[VideoEngine] preloaded at boot");
        }).catch((e) => {
            Logger.warn(LogCategory.SYSTEM, `[VideoEngine] boot preload failed: ${e}`);
        });
    }

    // Registry persistence keys by the same namespaced gameId resolved above (container-scoped).
    system.registry.setGameId(savesId);

    // Baseline Windows compatibility keys expected by legacy installers/launchers.
    // Keep this before game-specific restore/seed so persisted values can override it.
    system.registry.seed({
      root: "HKLM",
      path: "Software\\Microsoft\\DirectX",
      values: [
        { name: "Version", type: "REG_SZ", data: "4.09.00.0904" }, // DirectX 9.0c (advertise the max we implement: ddraw/d3d7/d3d8/d3d9)
      ],
    });

    // Win9x OS-provided HKEY_DYN_DATA\PerfStats live-performance namespace. Real Win9x
    // exposes performance counters here (StartStat begins collection, StatData returns the
    // live value, StopStat ends it). Wine only provides the key namespace (no live data),
    // and games that poll it (NFS-PU reads HKEY_DYN_DATA\PerfStats\StatData every frame on
    // the car-select load transition) hang when the key can't even be opened. Seed the keys
    // so RegOpenKeyEx succeeds; queries under PerfStats are synthesized in advapi32
    // (simplified-faithful HLE of the Win9x perf mechanism — generic, not per-game).
    for (const k of ["PerfStats", "PerfStats\\StartStat", "PerfStats\\StopStat", "PerfStats\\StatData"]) {
      system.registry.seed({ root: "HKDD", path: k, values: [] });
    }

    // Apply the manifest registry seed (bundle DEFAULTS) BEFORE restoring persisted
    // state. seed() overwrites and restore() overwrites — "last write wins" — so the
    // persisted (game-written) values like screen resolution must be restored LAST,
    // otherwise the bundle's registry.json clobbers them back to defaults every boot.
    if (bundle.registry) {
      system.registry.seed(bundle.registry as any);
    }

    // Restore persisted (game-written) registry LAST so it overrides the bundle defaults.
    const persistedState = await RegistryPersistence.load(savesId, bundle.readStoredText);
    system.registry.restoreWithLayers(persistedState, layers?.active.flatMap(({ registry = [] }) => registry) ?? []);
    if (persistedState) Logger.log(LogCategory.SYSTEM, `Restored persisted registry for game "${savesId}"`);

    // Setup auto-save on registry changes (debounced, cancelled on game switch).
    installRegistryAutosave(savesId);

    // Apply emulator configuration from manifest (fresh per-bundle to avoid stale cross-game overrides)
    const emulatorConfig = EmulatorConfig.getInstance();
    emulatorConfig.reset();
    emulatorConfig.applyFromManifest(bundle.manifest);
    offerDesktopMode(emulatorConfig, payload.desktop);
    system.process?.applyOsEnvironment();
    // The AOT cache key includes manifest-controlled CPU flags such as relaxed FPU,
    // so prepare only after the current bundle config has been applied.
    //
    // The gate is "this game HAS saved units", not "a debug flag is set". A worker-local
    // flag cannot survive the reload that starts the next session, so a recording made
    // under one would have been loaded by nothing — the capture would look successful and
    // never be used. `prepare` refuses on a version/engine mismatch anyway, so presence is
    // the honest condition; `__aotNoAutoLoad` remains as the off switch for an A/B arm.
    aotPrepared = cpuBackend === "wwt" || (globalThis as Record<string, unknown>).__aotNoAutoLoad
      ? null
      : aotCache.prepare(gameId).catch((e) => ({ error: String(e) }));

    // Delete crash-sentinel and other stale files from CoW overlay before game starts
    if (emulatorConfig.deleteOnBoot.length > 0) {
      for (const filePath of emulatorConfig.deleteOnBoot) {
        const deleted = await system.fileSystem.deleteFile(filePath);
        Logger.log(
          LogCategory.SYSTEM,
          `deleteOnBoot: "${filePath}" ${deleted ? "deleted" : "not found (OK)"}`
        );
      }
    }

    // Always resize host canvas from config (ddraw may not be loaded yet → updateDisplayFromConfig no-op)
    await applyManifestWriteFiles();
    if (system.process) ensureTempDirectories(system.process.environment, system.fileSystem);
    await installWindowsFonts();

    // Generic UE1 first-run: detect engine + pin D3D render device in Default.ini.
    // After writeFiles so a manifest-shipped Default.ini override is the one we pin.

    // The boot publisher of the emulated display mode: until a game mode-sets, the bundle's
    // declared resolution IS the desktop, and every SM_CXSCREEN/EnumDisplaySettings reader
    // needs it. Without modeSet here emulatedDisplayMode stays null for the whole session.
    const { width, height, bpp } = emulatorConfig.screenResolution;
    System.getInstance().requestHostResize(width, height, { modeSet: true, bpp });

    // Update DDraw context display when module exists (e.g. preloaded)
    const ddraw = system.process?.getModule("ddraw") as { updateDisplayFromConfig?: () => void } | undefined;
    if (ddraw?.updateDisplayFromConfig) {
      ddraw.updateDisplayFromConfig();
    }

    // Only a new CPU can have more memory.
    if (system.process && EmulatorConfig.getInstance().memory.ram > system.process.getCurrentMemory().length) {
      Logger.warn(
        LogCategory.SYSTEM,
        `EmulatorConfig: the running CPU has less than the ${EmulatorConfig.getInstance().memory.ram / 1024 / 1024} MB of RAM from the manifest`
      );
    }

    // The guest's own copy of the program, and its path when the bundle has no such file.
    let changedImage: Uint8Array | null = null;
    let unpackedImagePath: string | null = null;

    // A launcher started another image (requestSelfReExec with a VFS path): that image is
    // the entry point for THIS boot. The VFS root is the bundle's romRoot, so the entry
    // point is romRoot + the path minus its drive.
    if (pendingReExecImage) {
      // A guest joining cwd + name yields doubled separators when cwd is a bare root
      // ("C:\" + "\RF.exe"); the archive has no such entry, so normalize before lookup.
      const rel = pendingReExecImage
        .replace(/^[a-z]:/i, "").replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\//, "");
      // Win32 paths are case-insensitive and a launcher spells its target however it
      // likes ("war3demo.exe" for a file named "War3Demo.exe").
      const lower = rel.toLowerCase();
      const [file, image] = [...romIndex].find(([name]) => name.toLowerCase() === lower) ?? [rel];
      const candidate = romRoot ? `${romRoot.replace(/\/+$/, "")}/${file}` : file;
      const found = image !== undefined;
      if (!found) {
        const path = pendingReExecImage.replace(/[\\/]+/g, "\\");
        changedImage = await readChangedImage(system.fileSystem, path);
        if (changedImage) unpackedImagePath = path;
      }
      // Parked where a probe can read it: this decision is made during the load firehose,
      // and log streaming does not survive the page reload that precedes it.
      (globalThis as Record<string, unknown>).__bsExecBoot =
        { image: pendingReExecImage, entry: candidate, romRoot, found, unpacked: unpackedImagePath !== null };
      if (image) {
        Logger.log(LogCategory.SYSTEM,
          `WGB: exec entrypoint "${bundle.manifest.entrypoint}" -> "${candidate}"`);
        bundle.manifest.entrypoint = candidate;
        bundle.entrypointBytes = await bundle.archive.readEntry(image, MAX_WGB_ENTRYPOINT_BYTES);
      } else if (!unpackedImagePath) {
        Logger.warn(LogCategory.SYSTEM,
          `WGB: exec image "${pendingReExecImage}" (entry "${candidate}") is neither in the bundle nor on the disk — booting the manifest entrypoint`);
      }
      pendingReExecImage = null;
    }

    // Extract executable name and full VFS path from entrypoint
    // e.g., entrypoint="rom/game/REVOLT.EXE", romRoot="rom" -> VFS path="C:\game\REVOLT.EXE"
    const entrypointPath = bundle.manifest.entrypoint;

    // Calculate VFS path by stripping romRoot prefix from entrypoint
    const normalizedEntrypoint = entrypointPath.replace(/\//g, '\\');
    const normalizedRomRoot = romRoot.replace(/\//g, '\\');
    let vfsRelPath = normalizedEntrypoint;
    if (vfsRelPath.toLowerCase().startsWith(normalizedRomRoot.toLowerCase() + '\\')) {
      vfsRelPath = vfsRelPath.slice(normalizedRomRoot.length + 1);
    } else if (vfsRelPath.toLowerCase().startsWith(normalizedRomRoot.toLowerCase())) {
      vfsRelPath = vfsRelPath.slice(normalizedRomRoot.length);
      if (vfsRelPath.startsWith('\\')) vfsRelPath = vfsRelPath.slice(1);
    }
    const executablePath = unpackedImagePath ?? `C:\\${vfsRelPath}`;
    const exeName = executablePath.split("\\").pop() || "app.exe";
    changedImage ??= await readChangedImage(system.fileSystem, executablePath);
    if (changedImage) {
      Logger.log(LogCategory.SYSTEM, `WGB: "${executablePath}" is the game's own copy (${changedImage.length} bytes), not the bundle's`);
    }

    // Re-installed per boot: system.reset() clears it, and a re-exec'd process must still
    // be able to re-exec again (the front-end can be reached a second time).
    system.onReExecRequest = requestSelfReExec;
    system.executableName = exeName;
    system.executablePath = executablePath;
    system.fileSystem.programDir = executablePath.slice(0, executablePath.lastIndexOf("\\") + 1);
    // The shim engine matches a process to its database entry when it starts: this boot's
    // image selects its own VirtualRegistry redirects (seeds and persisted keys above are the
    // hive's real contents and were never redirected).
    system.registry.setRedirectsForImage(emulatorConfig.registryRedirects, executablePath);
    // A self re-exec supplies the command line the LAUNCHER chose; it outranks the
    // manifest's boot args for exactly one boot, then the manifest applies again.
    system.executableArgs = pendingReExecArgs ?? bootArgsOverride ?? bundle.manifest.args ?? "";
    pendingReExecArgs = null;
    bootArgsOverride = null;
    // The launcher that started this image is, on real Windows, still running — republish the
    // names it holds so the game's "was I started by the launcher?" check sees them.
    if (pendingInheritedObjects?.length) {
      const sched = system.scheduler;
      const adopted = adoptNamedObjects(pendingInheritedObjects, {
        event: (manualReset, initialState) => sched.createEvent(manualReset, initialState),
        mutex: () => sched.createMutex(false),
        semaphore: (initialCount, maximumCount) => sched.createSemaphore(initialCount, maximumCount),
      });
      Logger.log(LogCategory.SYSTEM,
        `[ReExec] adopted ${adopted}/${pendingInheritedObjects.length} named object(s) from the launcher: ` +
        pendingInheritedObjects.map((s) => `${s.kind}:${s.name}`).join(", "));
      pendingInheritedObjects = null;
    }
    const lastSlashIdx = executablePath.lastIndexOf("\\");
    const executableDir = lastSlashIdx > 2 ? executablePath.slice(0, lastSlashIdx + 1) : "C:\\";
    system.fileSystem.setCurrentDirectory(EmulatorConfig.getInstance().workingDir || executableDir);
    Logger.log(LogCategory.SYSTEM, `Executable: name="${exeName}", path="${executablePath}", args="${system.executableArgs}"`);

    // A failed load has already torn the process down and told the host (crash dialog).
    // Everything below announces a SUCCESSFUL boot — the "done" progress post alone would
    // put the launch overlay back over that dialog and read as a hang.
    if (system.process?.v86 instanceof WwtEmulator && !isAmd64Image(changedImage ?? bundle.entrypointBytes)) {
      const pins = (import.meta.env.VITE_WGB_AOT_TRUSTED_SIGNERS ?? "").split(/\s*,\s*/).filter(Boolean);
      system.process.v86.cpu.bundlePeAot = await bundlePeAot(bundle.archive, romRoot, pins);
    }
    if (await loadPeData(changedImage ?? bundle.entrypointBytes, true) === "failed") return;
    bootMark("pe-loaded");
    if (savestatesEnabled()) {
      pauseEmulator();
      let savestateStep = "participants";
      let loadFailed: string | null = null;
      try {
        registerCoreParticipants();
        savestateStep = "layout";
        const layout = {
          thunks: system.process?.thunkGenerator.getAllStubs().map((st: { functionId: number; dllName: string; functionName: string }) => [st.functionId, `${st.dllName}:${st.functionName}`]) ?? [],
          modules: [...(system.process?.modules.keys() ?? [])],
        };
        let entries: BundleEntryKey[] = [];
        try {
          entries = bundle.archive.listEntries().map((e) => ({ name: e.name, size: e.uncompressedSize, crc32: e.crc32 }));
        } catch { entries = []; }
        savestateStep = "identity";
        await noteBootIdentity({
          gameId: savesId, manifest: bundle.manifest, entries,
          config: EmulatorConfig.getInstance().snapshotForChild(), layout,
        });
        savestateStep = "restore";
        const outcome = await restorePendingAtEntry(bootsInThisWorker === 1);
        (globalThis as Record<string, unknown>).__bsSavestateRestored = outcome;
      } catch (e) {
        const message = e instanceof Error ? (e.stack ?? e.message) : String(e);
        Logger.error(LogCategory.SYSTEM, `[SAVESTATE] ${savestateStep} at entry failed: ${message}`);
        (globalThis as Record<string, unknown>).__bsSavestateRestored = { error: String(e) };
        if (e instanceof RestoreFailed) loadFailed = e.message;
        else noteBootError(`${savestateStep}: ${message}`.slice(0, 600));
      } finally {
        if (loadFailed === null) resumeEmulator();
      }
      if (loadFailed !== null) {
        system.reportGuestCrash({ reason: `Savestate load failed: ${loadFailed}`, eip: 0, threadId: null });
        return;
      }
    }

    // AOT units must be transaction-committed BEFORE the JIT claims their pages
    // refuses a page the live JIT already owns (rc 2), and that is the whole ordering problem
    // of the track. This is the earliest point where the image is in memory. Registration is
    // gated on the per-page SHA-256, so a page that gets patched after this (hle-lib) simply
    // fails the check and keeps the ordinary JIT path. Opt-in until measured.
    //
    // loadPeData has just called resumeEmulator(), and publishing awaits — so without the
    // pause the 1 ms scheduler tick runs the guest through every await and the JIT takes
    // pages out from under us (that is where the rc-2 refusals came from). v86.run() only
    // schedules, so nothing has executed yet at this point in the microtask.
    if (aotPrepared && !system.guests.amd64) {
      try {
        const t0 = performance.now();
        pauseEmulator();
        const loaded = await aotPrepared;
        const replayed = "loaded" in loaded && loaded.loaded > 0 ? await aotCache.replay() : null;
        const ms = (performance.now() - t0) | 0;
        // Also parked where a probe can read it: this line is emitted during the load
        // firehose and streaming does not reliably survive the reload that precedes it.
        (globalThis as Record<string, unknown>).__aotBoot = { loaded, replayed, ms };
        Logger.log(LogCategory.SYSTEM, `[AOT] boot: ${JSON.stringify(loaded)} ${JSON.stringify(replayed)} in ${ms}ms`);

      } catch (e) {
        Logger.warn(LogCategory.SYSTEM, `[AOT] boot load failed (falling back to JIT): ${e}`);
      } finally {
        resumeEmulator();
      }
    }

    // Signal host that loading is done and the game is starting
    self.postMessage({ type: "loading_progress", phase: "done", percent: 100, label: "" });
    // A previous run's crash is not this run's state. Dropped HERE, not at load start:
    // tearing the old process down runs its exit paths, and one of those re-arms the
    // latch — so a clear taken any earlier is undone before the new guest exists.
    harnessService.clearCrashLatch();
    // Arm the first-present hook HERE (not at load start): the host has just switched
    // the overlay to "booting", and the guest's first real composite happens strictly
    // after this point. This makes first_present arrive AFTER "done" so the one-shot
    // crossfade-out can't be clobbered, and stops stale pre-"done" presents (previous
    // game's still-dirty GDI overlay) from firing it prematurely. See RenderService.
    system.services?.render?.armFirstPresent?.();
    // Open the boot-status window: from here until first_present, guest file opens
    // are surfaced to the loading overlay as "loading <asset>" sub-status lines.
    setBootOverlayActive(true);
    dumpBootTimeline();

    // Phase 2: progressive background prefetch of remaining ROM assets.
    // Yields the event loop between each file so game I/O stays responsive.
    _prefetchController = new AbortController();
    system.fileSystem.startProgressivePrefetch(_prefetchController.signal);
    gameSessionActive = true;
  } catch (err) {
    const error = err as Error;
    Logger.error(LogCategory.SYSTEM, `Bundle load failed: ${error.message} (${error.name})\n${error.stack}`);
    await (globalThis as { __wgbSabIo?: SabIoSource }).__wgbSabIo?.closeAsync();
    (globalThis as { __wgbSabIo?: SabIoSource }).__wgbSabIo = undefined;
    (globalThis as { __wgbBlockCache?: { close(): void } }).__wgbBlockCache?.close();
    (globalThis as { __wgbBlockCache?: unknown }).__wgbBlockCache = undefined;
    WgbCache.releaseMountedSource();
    self.postMessage({
      type: "error", message: "bundle load failed: " + error.message,
      withoutLayers: err instanceof LayerRefusal && err.without && overrideKey !== null ? { key: overrideKey, ...err.without } : null,
    });
  }
};

const loadBundle = (payload: BundleLoadPayload) => {
  loadBundleChain = loadBundleChain
    .then(() => loadBundleImpl(payload))
    .catch(err => Logger.error(LogCategory.SYSTEM, `load_bundle failed: ${err}`));
  return loadBundleChain;
};

function queuePe(bytes: Uint8Array, launchId: number): void {
  loadBundleChain = loadBundleChain
    .then(async () => { await loadPeData(bytes, false, launchId); })
    .catch(err => Logger.error(LogCategory.SYSTEM, `load_pe failed: ${err}`));
}

/**
 * Restart the guest with a new command line — the single-process realization of a
 * launcher re-execing its own image (System.isSelfImage / requestReExec).
 *
 * Replays the payload that booted this game, so the same bundle is remounted and the OPFS
 * overlay (saves, configs) carries across exactly as it does for a real relaunch.
 *
 * Deferred to a MACROTASK, never started inline. The request arrives from inside the
 * ShellExecute/CreateProcess thunk, and the teardown stops the very v86 instance that is
 * mid-call: the scheduler then tries to save a main thread whose state is unsaveable and
 * kills the process (fatal guard 0x4100). A host `load_bundle` message is itself a
 * macrotask, so this is the same proven entry the normal path uses — by then the thunk has
 * returned its SE_ERR_/PROCESS_INFORMATION value and the guest is at a clean boundary.
 */
const requestSelfReExec = (commandLine: string, imagePath?: string, imagePatches?: GuestImagePatch[]): boolean => {
  // Every route that can restart the guest funnels through here, so this is where a
  // request is recorded. A restart is a page reload, which wipes the log stream, the
  // CDP session and every in-worker ring — so a re-exec LOOP erases its own evidence
  // once per iteration. The ring is read live (harness `reExecs`); `__noReExec` refuses
  // instead of restarting, which stops the loop on its first iteration and leaves the
  // guest standing at the call for backtrace/report.
  // Diagnostic only: a stack walk over a garbage ESP/EBP chain must not be able to turn the
  // re-exec verdict into a thrown exception.
  let bt: { frames?: Array<{ moduleName: string | null; moduleOffset: number; retAddr: number }> } | undefined;
  try {
    bt = System.getInstance().process?.dispatcher?.getGuestCallStack?.(undefined, 0x400, 12);
  } catch { /* no backtrace for this request */ }
  reExecRequests.push({
    n: ++reExecRequestCount,
    image: imagePath ?? "(self)",
    commandLine,
    patches: imagePatches?.length ?? 0,
    caller: (bt?.frames ?? []).slice(0, 8).map((f) =>
      f.moduleName ? `${f.moduleName}+0x${f.moduleOffset.toString(16)}` : `0x${f.retAddr.toString(16)}`),
  });
  if (reExecRequests.length > 32) reExecRequests.shift();
  if ((globalThis as { __noReExec?: boolean }).__noReExec) {
    Logger.warn(LogCategory.SYSTEM,
      `[ReExec] REFUSED by __noReExec: image "${imagePath ?? "(self)"}" args "${commandLine}" ` +
      `(request #${reExecRequestCount}) — the guest stays alive; read \`reExecs\` for the caller`);
    return false;
  }

  // Returns whether the re-exec was ACCEPTED. A launcher that exits believing it started a
  // child, when nothing was scheduled, is a silent vanish — shell32 reports our verdict.
  if (!lastBundlePayload) {
    Logger.warn(LogCategory.SYSTEM, `[ReExec] ignored "${commandLine}" — no bundle payload to replay`);
    return false;
  }
  if (pendingReExecArgs !== null || pendingReExecImage !== null) return false; // already scheduled
  if (imagePath && !/^[a-z]:\\/i.test(imagePath)) {
    // Refuse rather than restart onto the CURRENT image: a launcher told "your child
    // started" would exit, and the session would silently reboot into the launcher again.
    Logger.warn(LogCategory.SYSTEM, `[ReExec] refused "${imagePath}" — not an absolute VFS path`);
    return false;
  }
  pendingReExecArgs = commandLine;
  pendingReExecImage = imagePath ?? null;
  pendingReExecPatches = imagePatches?.length ? imagePatches : null;
  // A launcher starting the GAME (a different image) is still running while the game boots
  // on real Windows, so the names it holds open stay visible to the child. A SELF re-exec is
  // the other pattern — the launcher hands its command line over and exits — so nothing of
  // its namespace outlives it. Snapshot here: this is the CreateProcess call itself, the
  // moment at which the parent provably still holds every handle it opened.
  pendingInheritedObjects = imagePath ? namedObjects.snapshot() : null;
  System.getInstance().isReExecPending = true;
  const payload = lastBundlePayload;
  const owner = System.getInstance();
  const generation = owner.guests.generation;
  const current = () => generation === owner.guests.generation && lastBundlePayload === payload;

  // Ask the HOST to restart us by reloading the page. A re-exec has to land in a pristine
  // process, and an in-worker teardown+reload is not that: the relaunched image boots into
  // the heavy path (level load, DDraw device, tens of thousands of surfaces) over a worker
  // that just hosted a full game, and wedges before its first present — while the very same
  // command line on a cold boot runs. The host replies by reloading, which is the cold boot.
  if (payload?.url) {
    Logger.log(LogCategory.SYSTEM,
      `[ReExec] requesting host page-reload restart, image "${pendingReExecImage ?? "(self)"}" args "${commandLine}"`);
    // Drain the VFS FIRST. The reload is a teardown that drops buffered writes, and it is
    // requested here — at CreateProcess — not at the launcher's ExitProcess, so the exit
    // path's durability barrier never runs for it. A launcher's whole job is often to write
    // something the game then reads (a detected-hardware profile, a settings file); handing
    // the game a half-written file is worse than not writing it, because a short read looks
    // like valid-but-empty data. Only a flush that stands still is given up on.
    const restart = async () => {
      if (!current()) return;
      const guest = owner.guests.amd64;
      if (guest) {
        guest.dispose();
        await guest.drainFiles();
        if (!current()) return;
      }
      await owner.settleDurableState('[ReExec]', stopChildProcesses(), current);
      if (current()) self.postMessage({
        type: "reexec", args: commandLine, url: payload.url, layers: payload.layers, image: pendingReExecImage,
        patches: pendingReExecPatches, inherited: pendingInheritedObjects,
      });
    };
    // Finish the initiating guest call before tearing down its handles.
    void Promise.resolve().then(restart);
    return true;
  }

  // No URL to replay (a bundle handed over as a Blob by "Load File…") — a page reload could
  // not find it again, so fall back to the in-worker restart. Deferred to a macrotask: the
  // request comes from inside the ShellExecute/CreateProcess thunk, and tearing down the v86
  // that is mid-call makes the scheduler kill an unsaveable main thread (fatal guard 0x4100).
  Logger.log(LogCategory.SYSTEM,
    `[ReExec] no replayable URL — in-worker restart with args "${commandLine}"`);
  setTimeout(() => { if (current()) void loadBundle(payload); }, 0);
  return true;
};

const createV86Runtime = async (canvas: OffscreenCanvas, ramSize: number) => {
  const { V86 } = await import("v86");
  // Streaming instantiation of the core module so V8's implicit wasm code cache can engage
  // across cold starts (it is keyed by URL and only fires for the *Streaming entry points —
  // v86's own loader uses the buffer form and therefore always recompiles). Falls back to the
  // buffered path by itself, so this can never be load-bearing for correctness.
  let wasmPath = import.meta.env?.DEV ? `/v86.wasm?t=${Date.now()}` : "/v86.wasm";
  const labWasmPath = (globalThis as { __v86LabWasmPath?: string }).__v86LabWasmPath;
  if (import.meta.env?.DEV && labWasmPath !== undefined) {
    if (!/^\/apps\/source-pair-lab\/engines\/[a-f0-9]{64}\.wasm$/.test(labWasmPath)) {
      throw new Error('Invalid content-addressed lab engine path');
    }
    wasmPath = labWasmPath;
  }
  const wasmLoader = createStreamingWasmLoader(wasmPath);
  // Engine identity is what was actually INSTANTIATED, never what was asked for: a lab
  // override that arrives after this point loads nothing and an A/B would compare a binary
  // against itself while reporting two arms. Reported as a hash of the fetched bytes, and
  // as an explicit failure when they could not be captured.
  const engineLoad: {
    requested: string; path: string; sha256: string | null; bytes: number | null; error: string | null;
  } = { requested: labWasmPath ?? "/v86.wasm", path: wasmPath, sha256: null, bytes: null, error: null };
  (globalThis as Record<string, unknown>).__v86EngineLoad = engineLoad;
  void wasmLoader.sourceBytes.then(async (bytes) => {
    if (!bytes) { engineLoad.error = "engine bytes not captured"; return; }
    engineLoad.bytes = bytes.byteLength;
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    engineLoad.sha256 = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
  }).catch((e) => { engineLoad.error = String(e); });

  // v86 settings
  const settings = {
    canvas,
    wasm_fn: wasmLoader.wasmFn,
    // DEV cache-bust: the worker's wasm fetch is NOT covered by a hard-reload's cache bypass,
    // so a rebuilt /v86.wasm would otherwise keep loading from the browser cache. Unique URL per
    // worker load forces a fresh fetch in dev. (Prod keeps the stable URL for HTTP caching.)
    // Kept for the fallback inside v86 (and any path that re-reads it); the actual fetch is
    // performed by wasm_fn above.
    wasm_path: wasmPath,
    memory_size: ramSize,
    vga_memory_size: EMU_VGA_MEMORY_SIZE,
    bios: { url: "/bios/seabios.bin" },
    vga_bios: { url: "/bios/vgabios.bin" },
    autostart: false,
    log_level: 0, // Disable v86 debug logging for performance
  };

  const v86 = new V86(settings);
  setGuestCpuMhz(V86_CPU_MHZ);
  // v86 sets `wasm_source` itself only on its own loading path; with a custom wasm_fn it
  // stays undefined. Restore it so the zstd helper-worker path keeps working.
  wasmLoader.sourceBytes.then(bytes => { if (bytes) (v86 as unknown as { wasm_source?: ArrayBuffer }).wasm_source = bytes; });
  return v86;
};

const initEmulator = async (canvas: OffscreenCanvas, previousWwt?: WwtEmulator) => {
  cpuBackendLocked = true;
  void loadBundledFonts();
  // Install the shared port registry before any guest can bind, including offline boots.
  getProcessNetworkNamespace();
  // Arm the HLE gate for THIS emulator instance before anything can await it.
  const previousGate = previousWwt ? { ready: hleReady, resolve: resolveHleReady, resolved: hleReadyResolved } : undefined;
  resetHleReady();
  // Try to apply RAM configuration from pending bundle if available
  let ramSize = EMU_MEMORY_SIZE;
  let wwtMode = childBoot?.wwtMode ?? (childBoot?.wwtFlatRam === false ? "protected" : wwtModeFor());
  if (childBoot) processorsChosenFor = childBoot.processorsChosenFor;
  // A launcher and its game can be of different ages: only a number that somebody asked for is inherited.
  let wwtProcessors = childBoot && processorsChosenFor === undefined
    ? await resolveWwtProcessors(wwtMode, childBoot.wwtProcessors)
    : await resolveWwtProcessors(wwtMode, undefined, { id: processorsChosenFor, program: childBoot?.bytes ?? pendingPeData?.bytes });
  if (childBoot?.config) ramSize = EmulatorConfig.getInstance().memory.ram;
  if (pendingBundle) {
    try {
      let bundle = preparedPendingBundle?.payload === pendingBundle ? preparedPendingBundle.bundle : undefined;
      if (bundle) {
        // Reuse the archive held across a WWT mode change.
      } else if (pendingBundle.url) {
        bundle = await WgbLoader.fromUrl(pendingBundle.url, pendingBundle);
      } else if (pendingBundle.blob) {
        bundle = await WgbLoader.fromBlob(pendingBundle.blob, (done, total) => {
          const doneMb = (done / 1024 / 1024).toFixed(0);
          const totalMb = (total / 1024 / 1024).toFixed(0);
          const percent = total > 0 ? Math.round(done / total * 100) : 0;
          self.postMessage({ type: "loading_progress", phase: "caching", percent, label: `${doneMb} / ${totalMb} MB` });
        });
      } else {
        bundle = await WgbLoader.fromBuffer(pendingBundle.data as Uint8Array);
      }

      preparedPendingBundle = { payload: pendingBundle, bundle };
      // Apply emulator configuration from manifest for RAM (and reset stale prior-game overrides)
      const emulatorConfig = EmulatorConfig.getInstance();
      emulatorConfig.reset();
      emulatorConfig.applyFromManifest(bundle.manifest);
      wwtMode = wwtModeFor(bundle.manifest);
      wwtProcessors = await chooseWwtProcessors(wwtMode, bundle.manifest, bundle.entrypointBytes);
      postBundleMeta(bundle.manifest, resolveGameId(bundle.manifest));
      if (bundle.manifest.emulator?.memory?.ram !== undefined) {
        ramSize = emulatorConfig.memory.ram;
        Logger.log(
          LogCategory.SYSTEM,
          `EmulatorConfig: RAM from manifest applied at v86 initialization: ${(ramSize / 1024 / 1024).toFixed(0)} MB`
        );
      }
    } catch (err) {
      // If manifest parsing fails, use default RAM
      Logger.warn(LogCategory.SYSTEM, `EmulatorConfig: Failed to parse manifest for RAM config, using default`);
    }
  }

  try {
    const wwt = cpuBackend === "wwt";
    const createWwtRuntime = async () => {
      const { createWwtCpu } = await import("./wwt/cpu");
      const canSkipPeAot = wwtMode === "fast" && typeof Worker !== "undefined";
      const cpu = await createWwtCpu({
        memorySize: ramSize,
        mode: wwtMode,
        processors: wwtProcessors,
        peAotSkipSignal: canSkipPeAot ? () => peAotLaunch.skip.signal : undefined,
        beginPeAot: module => {
          const { id: launchId, skip } = peAotLaunch;
          const attempt = ++peAotAttempt;
          return status => {
            if (!launchId || peAotLaunch.id !== launchId) return;
            const message: PeAotProgress = {
              type: "pe_aot_progress", launchId, attempt, module, canSkip: canSkipPeAot && !skip.signal.aborted, ...status,
            };
            self.postMessage(message);
          };
        },
      });
      activeWwtMode = wwtMode;
      activeWwtProcessors = wwtProcessors;
      return new WwtEmulator(cpu, error => System.getInstance().reportGuestCrash({
        reason: `WWT execution failed: ${error instanceof Error ? error.message : String(error)}`,
        eip: readEip(cpu),
        threadId: System.getInstance().scheduler.getCurrentThreadId(),
      }));
    };
    const v86 = await (wwtOnly || wwt ? createWwtRuntime() : createV86Runtime(canvas, ramSize));
    if (previousWwt) {
      previousWwt.dispose();
      if (heartbeatInterval !== null) clearInterval(heartbeatInterval);
      if (schedulerInterval !== null) clearInterval(schedulerInterval);
      heartbeatInterval = schedulerInterval = null;
    }
    const thunkGenerator = new ThunkGenerator();

    const onReady = async () => {
      self.postMessage({ type: "cpu_backend_ready", backend: wwt ? "wwt" : "v86",
        ...(wwt ? { wwtMode: activeWwtMode } : {}) });
      bootMark(wwt ? "wwt-emulator-ready" : "v86-emulator-ready");
      // Fresh wasm memory reads zero. Say so before anything writes guest RAM, so zeroing
      // sites (Process.reset, VirtualAlloc commit, slab arenas) skip pages that are already
      // zero instead of making them resident — see guest-page-dirty.ts. v86 has already
      // loaded its BIOS images below 1 MB; that range stays dirty.
      {
        const freshMem = v86.mem8 || (v86.v86 && v86.v86.cpu.mem8);
        if (freshMem) adoptFreshGuestMemory(freshMem, wwt ? 0 : 0x00100000);
      }
      const apiRegistry = APIRegistry.getInstance();

      // Create the Process environment
      const process = new Process(
        () => v86.mem8 || (v86.v86 && v86.v86.cpu.mem8),
        v86,
        thunkGenerator,
        apiRegistry
      );
      process.canvas = canvas;

      // Initialize System singleton
      const system = System.getInstance();
      system.initialize(process);
      system.i386Controls = { pause: pauseI386, resume: resumeI386 };
      if (v86 instanceof WwtEmulator) {
        const { cpu } = v86;
        system.onCrash = notice => noteCrashForProcessors(cpu, notice);
        if (guestProcessorCount() > 1) cpu.processorNumber = second => system.scheduler.processorNumberOn(second);
        if (cpu.second) {
          system.scheduler.attachSecondProcessor(cpu.second, error => v86.fail(error));
          cpu.attendSecondProcessor = () => system.scheduler.attendSecondProcessor();
        }
        v86.cpu.setCodePermissionReader(address => {
          const region = process.addressSpace.getRegion(address);
          return region?.perms.includes("w") ?? true;
        });
      }

      // Static Library HLE manager — wire before PE load so on-load hooks work.
      libHleManager.initialize({
        // Both WWT providers can translate EAGL directly. Its token hook can lose
        // pixel shader and sampler bindings, leaving only the vertex colour.
        disabledLibId: wwt ? "eagl" : undefined,
        dispatcher: process.dispatcher,
        thunkGenerator,
        getCpu: () => v86?.cpu || v86?.v86?.cpu,
        getMemory: () => v86.mem8 || (v86.v86 && v86.v86.cpu.mem8) || null,
      });
      // EAGL's token hook is the one host hook that writes D3D9 setters into the ring itself.
      process.dispatcher.guestOwnsSetterRing = wwt;

      // Universal hot-spot hook framework (module:rva SIMD hooks) — same wiring.
      hookRegistry.initialize({
        dispatcher: process.dispatcher,
        thunkGenerator,
        getMemory: () => v86.mem8 || (v86.v86 && v86.v86.cpu.mem8) || null,
      });

      // Set VFS on PELoader for real DLL loading from bundles
      process.loader.setVfs(system.fileSystem);

      //Logger.setLevel(LogLevel.VERBOSE);
      // DEBUG: Enable verbose thunk logging to see all API calls including Lock/Unlock
      // Logger.setCategoryLevel(LogCategory.THUNK, LogLevel.VERBOSE);

      // Initialize memory watch system for debugging texture loading
      const mem8 = v86.mem8 || (v86.v86 && v86.v86.cpu.mem8);
      if (mem8) {
        memoryWatch.init(mem8);
        // Optional: start periodic polling (every 500ms) to detect changes
        // memoryWatch.startPolling(500);
      }

      system.gdiContext.setCanvas(canvas);
      syncOverlayToGuestScreen();
      // The host maps every pointer coordinate into guest space, so it needs the same
      // content rect the overlay compositors use — under pillarbox/integer the picture is
      // a sub-rect of the canvas and a linear canvas->guest map is off by the bars.
      // Only the GEOMETRY travels: the guest pointer space is published separately by
      // "app_resize", and the rect's own source size is the PRESENTED TEXTURE's (a
      // supersampled Glide offscreen, say), which is not a coordinate space at all.
      setPresentRectListener((r) => {
        self.postMessage({
          type: "present_rect",
          x: r.x, y: r.y, w: r.w, h: r.h, outW: r.outW, outH: r.outH,
        });
      });
      system.setHostResizeCallback(({ x, y, width, height }) => {
        // The canvas BACKING BUFFER is the host's to size — it follows the display area, not
        // the guest mode (the picture is stretched into it at present time). The host echoes a
        // "resize" with the display-fit size, and that is its single writer.
        state.width = width;
        state.height = height;
        setGuestView(x, y, width, height);
        syncOverlayToGuestScreen();
        Logger.log(LogCategory.SYSTEM,
          `hostResize: guest view ${width}x${height} at (${x},${y}) (canvas=${state.canvas?.width ?? 0}x${state.canvas?.height ?? 0})`);
        self.postMessage({ type: "app_resize", x, y, width, height });
      });
      system.setHostCursorVisibilityCallback((visible) => {
        self.postMessage({ type: "cursor_visibility", visible });
      });
      system.setHostCursorImageCallback((image) => {
        if (image) {
          // Copy the pixels — the user object keeps owning its buffer.
          const pixels = image.pixels.slice().buffer;
          (self as unknown as Worker).postMessage({
            type: "cursor_image",
            width: image.width,
            height: image.height,
            hotspotX: image.hotspotX,
            hotspotY: image.hotspotY,
            pixels,
          }, [pixels]);
        } else {
          self.postMessage({ type: "cursor_image", pixels: null });
        }
      });
      system.setHostCursorPositionCallback((pos) => {
        self.postMessage({ type: "device_cursor_pos", x: pos ? pos.x : null, y: pos ? pos.y : null });
      });
      system.setHostMouseCaptureCallback((capture) => {
        self.postMessage({ type: "mouse_capture", capture });
      });
      system.setHostCursorWarpModeCallback((active) => {
        self.postMessage({ type: "cursor_warp", active });
      });
      system.setHostCursorClipSignalCallback((active, rect) => {
        self.postMessage({ type: "clip_cursor", clip: active, rect });
      });
      system.setHostInputResetCallback(() => {
        self.postMessage({ type: "input_reset" });
      });
      system.setHostWindowTitleCallback((title, visible) => {
        self.postMessage({ type: "window_title", title, visible });
      });

      system.services.render.onFirstPresent(() => {
        bootMark("first-present");
        setBootOverlayActive(false);
        (globalThis as { __wgbSabIo?: SabIoSource }).__wgbSabIo?.markFirstFrame();
        (globalThis as { __wgbBlockCache?: { setProfilePhase(phase: string): void } }).__wgbBlockCache?.setProfilePhase("gameplay");
        execHealth.noteFirstPresent(performance.now());
        self.postMessage({ type: "first_present" });
      });

      const renderer = new WebGPUBackend();
      try {
        await renderer.initialize(canvas);
      } catch (error) {
        Logger.warn(LogCategory.SYSTEM, `WebGPU initialization failed, trying WebGL2: ${error}`);
        await renderer.initializeWebGL2(canvas);
      }
      system.services.render.setBackend(renderer);
      self.postMessage({ type: "graphics_backend_ready", backend: renderer.kind });
      system.gdiContext.registerOverlayDirtyNotifier(kickGdiPresentLoop);
      requestAnimationFrame(gdiPresentLoop);

      // Create and register modules
      const kernel32 = new Kernel32();
      const ntdll = new Ntdll();
      const user32 = new User32();
      const gdi32 = new GDI32();
      const d3d9 = new D3D9();
      const advapi32 = new Advapi32();
      const dsound = new DSound();
      const winmm = new WinMM();
      const ole32 = new Ole32();
      const oleaut32 = new Oleaut32();
      const oledlg = new Oledlg();
      const ddraw = new DDraw();
      const dinput = new DInput();
      const dplayx = new DPlayX();
      const dpnet = new Dpnet();
      const dpnlobby = new Dpnlobby(() => dpnet.addressApi);
      const mss32 = new MSS32();
      const smackw32 = new SmackW32();
      const binkw32 = new BinkW32();
      const lgvid = new Lgvid();
      const quartz = new Quartz();
      const dmusic = new DMusic();
      const amstream = new Amstream();
      const a3d = new A3d();
      const avifil32 = new Avifil32();
      const rpcrt4 = new Rpcrt4();
      const msvfw32 = new Msvfw32();
      const glide2x = new Glide2x();
      const opengl32 = new OpenGL32();
      const glu32 = new Glu32();
      const wsock32 = new Wsock32();
      const shell32 = new Shell32();
      const shfolder = new Shfolder();
      const shlwapi = new Shlwapi();
      const comdlg32 = new Comdlg32();
      const comctl32 = new Comctl32();
      const version = new Version();
      const w32skrnl = new W32skrnl();
      const msvcrt = new Msvcrt();
      const msvcp90 = new Msvcp90();
      const msvcp140 = new Msvcp140();
      const msvcp60 = new Msvcp60();
      const crtdll = new Crtdll();
      const winspool = new Winspool();
      const dwmapi = new Dwmapi();
      const riched32 = new Riched32();
      const wtsapi32 = new Wtsapi32();
      const pdh = new Pdh();
      const powrprof = new Powrprof();
      const faultrep = new Faultrep();
      const x3daudio1_7 = new X3DAudio1_7();
      const xaudio2_7 = new XAudio2_7();
      const secur32 = new Secur32();
      const msacm32 = new Msacm32();
      const imm32 = new Imm32();
      const msimg32 = new Msimg32();
      const wing32 = new Wing32();
      const d3dxof = new D3dxof();
      const uxtheme = new Uxtheme();
      const wintrust = new Wintrust();
      const crypt32 = new Crypt32();
      const bcrypt = new BCrypt();
      const ws2_32 = new Ws2_32();
      const iphlpapi = new Iphlpapi();
      const tapi32 = new Tapi32();
      const setupapi = new Setupapi();
      const hid = new Hid();
      const combase = new Combase();
      const shcore = new Shcore();
      const kernelbase = new Kernelbase();
      const xinput1_3 = new XInput1_3();
      const netapi32 = new Netapi32();
      const psapi = new Psapi();
      const imagehlp = new ImageHlp();
      const ifc20 = new IFC20();
      const gdiplus = new GdiPlus();
      const bass = new Bass();
      const galaxy = new Galaxy();
      const d3d8 = new D3D8();
      const d3dim700 = new D3dim700();
      const d3dx9 = new D3dx9();
      const openal = new OpenAL();
      const alut = new ALUT();
      const wininet = new Wininet();

      kernel32.initialize(process);
      ntdll.initialize(process);
      user32.initialize(process);
      gdi32.initialize(process);
      d3d9.initialize(process);
      d3dx9.initialize(process);
      advapi32.initialize(process);
      dsound.initialize(process);
      winmm.initialize(process);
      ole32.initialize(process);
      oleaut32.initialize(process);
      oledlg.initialize(process);
      ddraw.initialize(process);
      dinput.initialize(process);
      dplayx.initialize(process);
      dpnet.initialize(process);
      dpnlobby.initialize(process);
      mss32.initialize(process);
      if (!EMU_NATIVE_VIDEO_DLLS) {
        smackw32.initialize(process);
        binkw32.initialize(process);
        lgvid.initialize(process);
      }
      quartz.initialize(process);
      dmusic.initialize(process);
      amstream.initialize(process);
      a3d.initialize(process);
      avifil32.initialize(process);
      rpcrt4.initialize(process);
      msvfw32.initialize(process);
      glide2x.initialize(process);
      opengl32.initialize(process);
      glu32.initialize(process);
      wsock32.initialize(process);
      shell32.initialize(process);
      shfolder.initialize(process);
      shlwapi.initialize(process);
      comdlg32.initialize(process);
      comctl32.initialize(process);
      version.initialize(process);
      w32skrnl.initialize(process);
      msvcrt.initialize(process);
      msvcp90.setMsvcrt(msvcrt);
      msvcp90.initialize(process);
      msvcp140.setMsvcrt(msvcrt);
      msvcp140.initialize(process);
      msvcp60.setMsvcrt(msvcrt);
      msvcp60.initialize(process);
      crtdll.initialize(process);
      winspool.initialize(process);
      dwmapi.initialize(process);
      riched32.initialize(process);
      wtsapi32.initialize(process);
      pdh.initialize(process);
      powrprof.initialize(process);
      faultrep.initialize(process);
      x3daudio1_7.initialize(process);
      xaudio2_7.initialize(process);
      secur32.initialize(process);
      msacm32.initialize(process);
      imm32.initialize(process);
      msimg32.initialize(process);
      wing32.initialize(process);
      d3dxof.initialize(process);
      uxtheme.initialize(process);
      wintrust.initialize(process);
      crypt32.initialize(process);
      bcrypt.initialize(process);
      ws2_32.initialize(process);
      iphlpapi.initialize(process);
      psapi.initialize(process);
      imagehlp.initialize(process);
      ifc20.initialize(process);
      gdiplus.initialize(process);
      bass.initialize(process);
      galaxy.initialize(process);
      d3d8.initialize(process);
      d3dim700.initialize(process);
      openal.initialize(process);
      alut.initialize(process);
      wininet.initialize(process);
      tapi32.initialize(process);
      setupapi.initialize(process);
      hid.initialize(process);
      combase.initialize(process);
      shcore.initialize(process);
      kernelbase.setHosts([kernel32, advapi32, shlwapi]);
      kernelbase.initialize(process);
      xinput1_3.initialize(process);
      netapi32.initialize(process);

      process.registerModule(kernel32.name, kernel32);
      process.registerModule(ntdll.name, ntdll);
      process.registerModule(user32.name, user32);
      process.registerModule(gdi32.name, gdi32);
      process.registerModule(d3d9.name, d3d9);
      process.registerModule(d3dx9.name, d3dx9);
      process.registerModule(advapi32.name, advapi32);
      process.registerModule(dsound.name, dsound);
      process.registerModule(winmm.name, winmm);
      process.registerModule(ole32.name, ole32);
      process.registerModule(oleaut32.name, oleaut32);
      process.registerModule(oledlg.name, oledlg);
      process.registerModule(ddraw.name, ddraw);
      process.registerModule(dinput.name, dinput);
      process.registerModule(dplayx.name, dplayx);
      process.registerModule(dpnet.name, dpnet);
      process.registerModule(dpnlobby.name, dpnlobby);
      process.registerModule(mss32.name, mss32);
      if (!EMU_NATIVE_VIDEO_DLLS) {
        process.registerModule(smackw32.name, smackw32);
        process.registerModule(binkw32.name, binkw32);
        process.registerModule(lgvid.name, lgvid);
      }
      process.registerModule(quartz.name, quartz);
      process.registerModule(dmusic.name, dmusic);
      process.registerModule(amstream.name, amstream);
      process.registerModule(a3d.name, a3d);
      process.registerModule(avifil32.name, avifil32);
      process.registerModule(rpcrt4.name, rpcrt4);
      process.registerModule(msvfw32.name, msvfw32);
      process.registerModule(glide2x.name, glide2x);
      process.registerModule(opengl32.name, opengl32);
      process.registerModule(glu32.name, glu32);
      process.registerModule(wsock32.name, wsock32);
      process.registerModule(shell32.name, shell32);
      process.registerModule(shfolder.name, shfolder);
      process.registerModule(shlwapi.name, shlwapi);
      process.registerModule(comdlg32.name, comdlg32);
      process.registerModule(comctl32.name, comctl32);
      process.registerModule(version.name, version);
      process.registerModule(w32skrnl.name, w32skrnl);
      process.registerModule(msvcrt.name, msvcrt);
      process.registerModule(msvcp90.name, msvcp90);
      process.registerModule(msvcp140.name, msvcp140);
      process.registerModule(msvcp60.name, msvcp60);
      process.registerModule(crtdll.name, crtdll);
      process.registerModule(winspool.name, winspool);
      process.registerModule(dwmapi.name, dwmapi);
      process.registerModule(riched32.name, riched32);
      process.registerModule(wtsapi32.name, wtsapi32);
      process.registerModule(pdh.name, pdh);
      process.registerModule(powrprof.name, powrprof);
      process.registerModule(faultrep.name, faultrep);
      process.registerModule(x3daudio1_7.name, x3daudio1_7);
      process.registerModule(xaudio2_7.name, xaudio2_7);
      process.registerModule(secur32.name, secur32);
      process.registerModule(msacm32.name, msacm32);
      process.registerModule(imm32.name, imm32);
      process.registerModule(msimg32.name, msimg32);
      process.registerModule(wing32.name, wing32);
      process.registerModule(d3dxof.name, d3dxof);
      process.registerModule(uxtheme.name, uxtheme);
      process.registerModule(wintrust.name, wintrust);
      process.registerModule(crypt32.name, crypt32);
      process.registerModule(bcrypt.name, bcrypt);
      process.registerModule(ws2_32.name, ws2_32);
      process.registerModule(psapi.name, psapi);
      process.registerModule(iphlpapi.name, iphlpapi);
      process.registerModule(tapi32.name, tapi32);
      process.registerModule(setupapi.name, setupapi);
      process.registerModule(hid.name, hid);
      process.registerModule(combase.name, combase);
      process.registerModule(shcore.name, shcore);
      process.registerModule(kernelbase.name, kernelbase);
      process.registerModule(xinput1_3.name, xinput1_3);
      process.registerModule(netapi32.name, netapi32);
      process.registerModule(imagehlp.name, imagehlp);
      const dbghelp = new DbgHelp(process);
      dbghelp.initialize(process);
      process.registerModule(dbghelp.name, dbghelp);
      process.registerModule(ifc20.name, ifc20);
      process.registerModule(gdiplus.name, gdiplus);
      process.registerModule(bass.name, bass);
      process.registerModule(galaxy.name, galaxy);
      process.registerModule(d3d8.name, d3d8);
      process.registerModule(d3dim700.name, d3dim700);
      process.registerModule(openal.name, openal);
      process.registerModule(alut.name, alut);
      process.registerModule(wininet.name, wininet);

      // Register exports with dispatcher
      process.dispatcher.registerModule(kernel32.name, kernel32.exports);
      process.dispatcher.registerModule(ntdll.name, ntdll.exports);
      process.dispatcher.registerModule(user32.name, user32.exports);
      process.dispatcher.registerModule(gdi32.name, gdi32.exports);
      process.dispatcher.registerModule(d3d9.name, d3d9.exports);
      process.dispatcher.registerModule(d3dx9.name, d3dx9.exports);
      process.dispatcher.registerModule(advapi32.name, advapi32.exports);
      process.dispatcher.registerModule(dsound.name, dsound.exports);
      process.dispatcher.registerModule(winmm.name, winmm.exports);
      process.dispatcher.registerModule(ole32.name, ole32.exports);
      process.dispatcher.registerModule(oledlg.name, oledlg.exports);
      process.dispatcher.registerModule(ddraw.name, ddraw.exports);
      process.dispatcher.registerModule(dinput.name, dinput.exports);
      process.dispatcher.registerModule(dplayx.name, dplayx.exports);
      process.dispatcher.registerModule(dpnet.name, dpnet.exports);
      process.dispatcher.registerModule(dpnlobby.name, dpnlobby.exports);
      process.dispatcher.registerModule(mss32.name, mss32.exports);
      if (!EMU_NATIVE_VIDEO_DLLS) {
        process.dispatcher.registerModule(smackw32.name, smackw32.exports);
        process.dispatcher.registerModule(binkw32.name, binkw32.exports);
        process.dispatcher.registerModule(lgvid.name, lgvid.exports);
      }
      process.dispatcher.registerModule(quartz.name, quartz.exports);
      process.dispatcher.registerModule(dmusic.name, dmusic.exports);
      process.dispatcher.registerModule(amstream.name, amstream.exports);
      process.dispatcher.registerModule(a3d.name, a3d.exports);
      process.dispatcher.registerModule(avifil32.name, avifil32.exports);
      process.dispatcher.registerModule(rpcrt4.name, rpcrt4.exports);
      process.dispatcher.registerModule(msvfw32.name, msvfw32.exports);
      process.dispatcher.registerModule(glide2x.name, glide2x.exports);
      for (const dll of [opengl32.name, ...opengl32.aliases]) process.dispatcher.registerModule(dll, opengl32.exports);
      process.dispatcher.registerModule(glu32.name, glu32.exports);
      process.dispatcher.registerModule(wsock32.name, wsock32.exports);
      process.dispatcher.registerModule(shell32.name, shell32.exports);
      process.dispatcher.registerModule(shfolder.name, shfolder.exports);
      process.dispatcher.registerModule(shlwapi.name, shlwapi.exports);
      // shfolder.dll forwarding handled by ThunkDispatcher.DLL_FORWARDS
      process.dispatcher.registerModule(comdlg32.name, comdlg32.exports);
      process.dispatcher.registerModule(comctl32.name, comctl32.exports);
      process.dispatcher.registerModule(version.name, version.exports);
      process.dispatcher.registerModule(w32skrnl.name, w32skrnl.exports);
      process.dispatcher.registerModule(msvcrt.name, msvcrt.exports);
      process.dispatcher.registerModule(msvcp90.name, msvcp90.exports);
      process.dispatcher.registerModule(msvcp140.name, msvcp140.exports);
      process.dispatcher.registerModule(msvcp60.name, msvcp60.exports);
      process.dispatcher.registerModule(crtdll.name, crtdll.exports);
      process.dispatcher.registerModule(winspool.name, winspool.exports);
      process.dispatcher.registerModule(dwmapi.name, dwmapi.exports);
      process.dispatcher.registerModule(riched32.name, riched32.exports);
      process.dispatcher.registerModule(wtsapi32.name, wtsapi32.exports);
      process.dispatcher.registerModule(pdh.name, pdh.exports);
      process.dispatcher.registerModule(powrprof.name, powrprof.exports);
      process.dispatcher.registerModule(faultrep.name, faultrep.exports);
      process.dispatcher.registerModule(x3daudio1_7.name, x3daudio1_7.exports);
      process.dispatcher.registerModule(xaudio2_7.name, xaudio2_7.exports);
      process.dispatcher.registerModule(secur32.name, secur32.exports);
      process.dispatcher.registerModule(msacm32.name, msacm32.exports);
      process.dispatcher.registerModule(imm32.name, imm32.exports);
      process.dispatcher.registerModule(msimg32.name, msimg32.exports);
      process.dispatcher.registerModule(wing32.name, wing32.exports);
      process.dispatcher.registerModule(d3dxof.name, d3dxof.exports);
      process.dispatcher.registerModule(uxtheme.name, uxtheme.exports);
      process.dispatcher.registerModule(wintrust.name, wintrust.exports);
      process.dispatcher.registerModule(crypt32.name, crypt32.exports);
      process.dispatcher.registerModule(bcrypt.name, bcrypt.exports);
      process.dispatcher.registerModule(ws2_32.name, ws2_32.exports);
      process.dispatcher.registerModule(psapi.name, psapi.exports);
      process.dispatcher.registerModule(iphlpapi.name, iphlpapi.exports);
      process.dispatcher.registerModule(tapi32.name, tapi32.exports);
      process.dispatcher.registerModule(setupapi.name, setupapi.exports);
      process.dispatcher.registerModule(hid.name, hid.exports);
      process.dispatcher.registerModule(combase.name, combase.exports);
      process.dispatcher.registerModule(shcore.name, shcore.exports);
      process.dispatcher.registerModule(kernelbase.name, kernelbase.exports);
      process.dispatcher.registerModule(xinput1_3.name, xinput1_3.exports);
      process.dispatcher.registerModule(netapi32.name, netapi32.exports);
      process.dispatcher.registerModule(imagehlp.name, imagehlp.exports);
      process.dispatcher.registerModule(dbghelp.name, dbghelp.exports);
      for (const dll of [ifc20.name, ...ifc20.aliases]) process.dispatcher.registerModule(dll, ifc20.exports);
      process.dispatcher.registerModule(gdiplus.name, gdiplus.exports);
      process.dispatcher.registerModule(bass.name, bass.exports);
      process.dispatcher.registerModule(galaxy.name, galaxy.exports);
      process.dispatcher.registerModule(d3d8.name, d3d8.exports);
      process.dispatcher.registerModule(d3dim700.name, d3dim700.exports);
      process.dispatcher.registerModule(openal.name, openal.exports);
      process.dispatcher.registerModule(alut.name, alut.exports);
      process.dispatcher.registerModule(wininet.name, wininet.exports);

      bootMark("modules-registered");

      // Every HLE module is now in the dispatch table — the guest may run.
      markHleReady();

      // Initialize WASM hypercall infrastructure (page + managers).
      // NOTE: dispatch is NOT enabled yet (hc_enabled=0) — all thunks still go through JS.
      {
        const cpu = v86?.cpu || v86?.v86?.cpu;
        if (cpu) {
          preemptionManager.initialize(cpu);
          const jitExports = cpu.wm?.exports;
          execHealth.attach({
            wwt,
            // ABI 11 only counts preemption checks and emulated exits. ABI 12
            // publishes RETIRED_INSNS into the shared CPU view at every yield.
            readInsns: wwt && activeWwtMode === "fast" ? undefined : () => readRetiredInsns(cpu),
            readInTickMs: () => workerTime.inTickTotalMs,
            readSabWaitMs: () => (globalThis as { __wgbSabIo?: SabIoSource }).__wgbSabIo?.waitMsTotal ?? 0,
            readHleCalls: () => System.getInstance().process?.dispatcher?.getHleCallCount?.(),
            readPresents: () => System.getInstance().services?.render?.getGuestPresentSerial(),
            getJitConfig: typeof jitExports?.get_jit_config === "function" ? (i: number) => jitExports.get_jit_config(i) : undefined,
          });
        }
        if (cpu?.wm?.exports?.get_hypercall_page_ptr) {
          // DEV-only experiment knob (VITE_BS_JIT_OFF): boot with the JIT disabled so a device
          // that dies inside JIT codegen can be bisected without racing dbg.jitOff() against
          // boot. Kept out of PreemptionManager, whose JIT slots must match the shipping config.
          if (import.meta.env?.DEV && import.meta.env?.VITE_BS_JIT_OFF && cpu.wm.exports.set_jit_config) {
            cpu.wm.exports.set_jit_config(0, 1);
            console.warn("[dbg] JIT DISABLED at init (VITE_BS_JIT_OFF)");
          }
          // Host policy (iOS WebKit 27 gate / ?jit=). Same placement and reason as above.
          const hostJitWrites = applyHostJitMode(cpu.wm.exports, hostJitMode);
          const appliedJit = typeof cpu.wm.exports.get_jit_config === "function"
            ? [0, 4, 12].map(i => `${i}=${cpu.wm.exports.get_jit_config(i) >>> 0}`).join(",") : "unknown";
          Logger.log(LogCategory.SYSTEM, `[JIT] host mode "${hostJitMode}" (${execHealth.getPolicyReason()}): wrote ${hostJitWrites.map(([i, v]) => `${i}=${v}`).join(",") || "nothing"}; applied ${appliedJit}`);
          hypercallDataManager.initialize(cpu, preemptionManager.getHypercallPageBase());
          // Report the effective FPU mode this bundle booted with (manifest fpuStrict OR a
          // persisted dbg.relaxedFpu(false)) so the dev toolbar "FPU: Strict/Relaxed" button
          // reflects reality instead of its default. Mirrors initialize()'s relaxedEffective.
          const fpuStrictNow = EmulatorConfig.getInstance().fpuStrict === true || !preemptionManager.isRelaxedFpuEnabled();
          self.postMessage({ type: "fpu_strict_state", strict: fpuStrictNow });
        } else if (cpu?.wwtHypercall) {
          hypercallDataManager.initialize(cpu, cpu.wwtHypercall.pageAddress, cpu.wwtHypercall.supportsHandler);
        }
        // WASM-resident D3D9 state-mirror + command arena.
        // Dual-run/shadow only by default (see d3d9-wasm-arena.ts's kill switch) — never affects
        // rendering unless explicitly enabled via dbg.d3dWasmPath(true).
        if (cpu?.wwtHypercall) {
          d3d9WasmArena.initialize({ wm: { exports: cpu.wwtHypercall.d3d9ArenaExports } });
        } else if (cpu?.wm?.exports?.get_d3d9_arena_ptr) {
          d3d9WasmArena.initialize(cpu);
        }
      }
      bootMark("hypercall-init-done");

      // Apply pending registrations after modules are registered (JS impls) and stubs for external DLLs exist
      // (this also registers matching functions with hypercallDataManager)
      process.dispatcher.applyPendingRegistrations();
      materializeHleModuleImages(process);
      // The images allocate a fresh stub per declared export, so the pass above left them
      // with no handler attached — a second pass binds them before anything can hand one out.
      process.dispatcher.applyPendingRegistrations();
      prePopulateGetProcAddressCache(process.dispatcher);
      ensureGetProcAddressDynamicExports(process.dispatcher, [
        { dll: "d3d9", name: "Direct3DShaderValidatorCreate9" },
      { dll: "d3d9", name: "DebugSetMute" },
        { dll: "w32skrnl", name: "_ImteFromHModule@4" },
        { dll: "w32skrnl", name: "_BaseAddrFromImte@4" },
        { dll: "kernel32", name: "GetDiskFreeSpaceExA" },
        { dll: "kernel32", name: "GetDiskFreeSpaceExW" },
        ...KERNEL32_VISTA_WARMUP_EXPORTS,
      ]);

      // Registered unconditionally, like every other registrar below: an `if (fn)` guard
      // around a tier cannot report its own absence, a direct import fails at build time.
      registerFastPathTimeFunctions(process.dispatcher);
      registerFastPathSyncFunctions(process.dispatcher);
      winmm.registerFastPathTimerFunctions(process.dispatcher);
      registerFastPathMessageFunctions(process.dispatcher);
      registerFastPathFileIOFunctions(process.dispatcher);
      registerFastPathLocaleFunctions(process.dispatcher);
      registerFastPathHeapFunctions(process.dispatcher);
      registerFastPathVirtualQuery(process.dispatcher);
      registerFastPathMsvcrtFunctions(process.dispatcher);
      registerFastPathPointerFunctions(process.dispatcher);
      registerFastPathProcessFunctions(process.dispatcher);
      registerFastPathThreadInformation(process.dispatcher);
      registerFastPathModuleFunctions(process.dispatcher);

      if (hypercallDataManager.isInitialized()) {
        // Enable WASM dispatch for all registered handlers
        if (hypercallDataManager.getRegisteredCount() > 0) {
          hypercallDataManager.enable();
          // NOTE: Heap slab deferred — see comment in loadPeData path above
        }

        // Configure PeekMessage starvation limit:
        // Every Nth PeekMessage call falls through to JS for scheduler/callback processing.
        // Input is safe at any limit — postMessage() eagerly sets the shared flag,
        // so real messages always cause an immediate JS fallthrough regardless of counter.
        hypercallDataManager.setPeekMessageStarvationLimit(256);

        // Configure Sleep(0) starvation limit:
        // When peer threads exist, only every 64th Sleep(0) call falls through to JS
        // for actual context switch. Others are WASM no-ops, matching real Windows
        // behavior where Sleep(0) yields the time quantum remainder (often near-zero).
        hypercallDataManager.setSleepStarvationLimit(64);

        // Configure SetEvent starvation limit:
        // Every Nth no-waiter SetEvent falls through to JS for scheduler hooks.
        hypercallDataManager.setEventStarvationLimit(512);

        // Set window offset (0,0 for fullscreen HLE)
        hypercallDataManager.updateWindowData(0, 0);
      }

      // Both engines drive the same input and scheduler at instruction boundaries.
      if (hypercallDataManager.isInitialized() || wwt) {
        const cpu = v86?.cpu || v86?.v86?.cpu;
        const v86Inner = v86?.v86 || v86;

        // v86's do_tick() runs these hooks and ONLY then calls next_tick() to reschedule
        // itself. If a hook THROWS, do_tick skips next_tick() so the run loop dies — but
        // `running`/`is_running()` stay true and no "emulator-stopped" fires. That silent
        // death defeats every restart path (startScheduler only restarts a *stopped* v86,
        // the heartbeat warn is gated on !isRunning) and only the watchdog (which requires
        // is_running===true) notices, 12 s later. Root of a class of "random hang" reports
        // (e.g. Re-Volt: a throw from preemptAtTickBoundary while a sibling thread was mid-
        // exit). Guarding the body keeps the hook returning normally → next_tick() runs →
        // the guest keeps going; a *persistent* throw escalates to the crash funnel so it's
        // visible, not an invisible freeze.
        const tickHookFailStreak: { before: number; after: number } = { before: 0, after: 0 };
        const TICK_HOOK_FAIL_LIMIT = 240; // ~>1 s of solid per-tick failures before declaring it fatal
        const guardTickHook = (label: "before" | "after", body: () => void): void => {
          if (label === "before") tickBeforeCount = (tickBeforeCount + 1) >>> 0; // do_tick liveness
          try {
            body();
            tickHookFailStreak[label] = 0;
          } catch (e) {
            const n = ++tickHookFailStreak[label];
            const eip = (cpu.instruction_pointer?.[0] ?? 0) >>> 0;
            if (n <= 3 || n % 60 === 0) {
              Logger.error(LogCategory.SYSTEM,
                `[TICK-HOOK] '${label}' threw (streak=${n}) at eip=0x${eip.toString(16)}: ` +
                `${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
            }
            if (n >= TICK_HOOK_FAIL_LIMIT) {
              tickHookFailStreak[label] = 0;
              try {
                System.getInstance().reportGuestCrash({
                  reason: `Tick hook '${label}' threw on ${n} consecutive ticks (run loop would silently hang)`,
                  eip,
                  threadId: system.scheduler?.getCurrentThreadId?.() ?? null,
                });
              } catch { /* reportGuestCrash also stops v86 */ }
            }
          }
        };

        // The tick bracket sits OUTSIDE guardTickHook so a throwing hook body still
        // closes the interval — an unbalanced bracket would silently move a whole tick
        // into the "idle" residual, which is exactly the number being measured.
        v86Inner["tick_hooks_before"] = () => { workerTime.noteTickEnter(); guardTickHook("before", () => {
          // If the current guest thread is WAITING (async thunk parked at
          // spinLoopAddress), don't grant a full quantum — v86 would honestly
          // JIT-execute JMP $ for ~5 ms before tick_hooks_after can yield.
          const curThread = system.scheduler.getCurrentThread();
          const urgentExit = !!curThread && curThread.state === ThreadState.WAITING;
          system.scheduler.noteRoundTripTick(urgentExit);
          preemptionManager.prepareForExecution(cpu, urgentExit);
          // AFTER the budget is set: an armed write trap narrows this slice to one
          // block while it waits for a faulting store to retire, and re-protects the
          // page the moment it has. No-op (one boolean) when nothing is armed.
          memWriteTrap.onTickBoundary(cpu);
          hypercallDataManager.updateTimeData();
          // After the clock advance, so the deadline is measured against this tick's now.
          const capTimers = !urgentExit && !(globalThis as { __noTimerSliceCap?: boolean }).__noTimerSliceCap;
          if (v86 instanceof WwtEmulator && v86.cpu.wallClockQuantumMs !== undefined) {
            v86.cpu.setTimerSliceMs(capTimers ? system.scheduler.timerSliceBudgetMs() : 0);
            v86.cpu.timerFiredByKind ??= () => system.scheduler.timerWheel.firedByKind;
            v86.cpu.onTimerDeadline ??= () => {
              const scheduler = system.scheduler;
              scheduler.timerWheel.poll(TimeService.getInstance().nowMs());
              if (scheduler.hasRunnableThread()) return -1;
              return (globalThis as { __noTimerSliceCap?: boolean }).__noTimerSliceCap ? 0 : scheduler.timerSliceBudgetMs();
            };
          } else if (capTimers) {
            preemptionManager.capSliceForTimerDeadline(system.scheduler.timerSliceBudgetInsns());
          }
          // Robust unified-clock activation. The one-shot enable() gates in loadPeData
          // (~651) and the v86-init block (~1389) race with stub registration and v86
          // restarts (reset_cpu re-zeroes HYPERCALL_PAGE → hc_enabled=0), so enable() was
          // observed to never fire on some titles (hc_enabled=0, vtActive=false).
          // Re-assert every tick until it sticks — this MUST be active before the guest's
          // one-time RDTSC↔QPC calibration (UE1 Core.dll GSecondsPerCycle), otherwise QPC
          // falls through to the JS wall-clock thunk while RDTSC reads the instruction-
          // interpolated page base; the two diverge within a single calibration batch
          // (ratio ≫ 1) → GSecondsPerCycle tiny → per-frame DeltaTime ≈ 0 → intro
          // splash countdown timers never decrement. enable() short-circuits
          // once isEnabled() is true, so this is cheap.
          if (!hypercallDataManager.isEnabled() &&
              hypercallDataManager.isInitialized() &&
              hypercallDataManager.getRegisteredCount() > 0) {
            hypercallDataManager.enable();
          }
          // Poll input directly from SAB — setInterval(poll, 16) macrotasks can be
          // starved by v86's microtask-chained main loop, causing stale mouse data
          // and missed clicks. Calling poll() here on every tick (~200/sec) ensures
          // mouse position and button state are always fresh.
          system.inputManager.poll();
          const mouseState = system.inputManager.getMouseState();
          hypercallDataManager.updateCursorData(mouseState.x, mouseState.y);
          // Sync message queue flag for WASM PeekMessage fast path
          hypercallDataManager.updateMessageQueueFlag(system.windowManager.hasMessages());
        }); };
        let heapSlabAllocated = false;
        let ticksSinceStart = 0;
        v86Inner["tick_hooks_after"] = (t?: number) => { guardTickHook("after", () => {
          // v86 passes main_loop()'s return: the delay next_tick() will arm its yield
          // with. A long one is the loop going to sleep on purpose, which the freeze
          // diagnostics below cannot otherwise distinguish from a lost callback.
          lastMainLoopDelay = typeof t === "number" ? t : -1;
          lastMainLoopDelayAtMs = performance.now();
          // JIT-on guest-EIP sampler (opt-in via __eipSamp). Runs between v86 JIT
          // batches (~1ms) so it observes real full-speed behavior with no starvation;
          // streams the cumulative 4KB-page histogram to the main thread (the reliable
          // channel) so a busy/exited worker never blocks readout.
          if ((globalThis as any).__eipSampOn) {
            const s: any = ((globalThis as any).__eipSamp ??= { hist: {}, n: 0 });
            const eip = (cpu.instruction_pointer?.[0] ?? 0) >>> 0;
            const page = eip & ~0xfff;
            const tid = (system.scheduler as any).currentThreadId ?? -1;
            const key = `t${tid}@${(page >>> 0).toString(16)}`;
            s.hist[key] = (s.hist[key] ?? 0) + 1;
            s.n++;
            // postMessage every tick (run is short / few ticks); hist is small.
            try { (self as any).postMessage({ type: "__eipHist", n: s.n, hist: s.hist }); } catch { /* */ }
          }
          // Tick-boundary preemptive scheduling: between ticks, CPU is at a clean
          // instruction boundary — no JIT block mid-execution. Direct register writes
          // work reliably without is_jumping. Handles: drain wakes, poll timeouts,
          // process callbacks, and quantum-based thread preemption.
          system.scheduler.preemptAtTickBoundary(cpu);

          // Lazy heap slab allocation: wait until loading pressure subsides (~500 ticks ≈ 2.5s)
          // to avoid stealing memory from MapViewOfFile during game init.
          if (hypercallDataManager.isInitialized() && !heapSlabAllocated && ++ticksSinceStart > 500) {
            heapSlabAllocated = true;
            // Slab is DEFAULT-ON (D2 corruption root-caused + fixed; see pe-loader / slab-d2-handoff).
            // __noHeapSlab forces it off (falls back to the JS process.memory + lookaside path).
            if (!(globalThis as any).__noHeapSlab) {
              allocateHeapSlab();
            }
          }
        }); execHealth.maybeSample(workerTime.noteTickExit(typeof t === "number" ? t : 0)); };

        // Replace yield-Worker with same-thread MessageChannel to eliminate cross-Worker
        // postMessage overhead (~14% CPU for Re-Volt at 1000 ticks/sec).
        // MessageChannel creates macrotasks (not microtasks) — rAF/setInterval work correctly.
        if (typeof v86Inner["register_yield_direct"] === "function") {
          v86Inner["register_yield_direct"]();
          // The next tick is queued as a host task rather than a MessagePort message
          // (see postHostTask), one in flight at a time (see createTickYield).
          v86Inner["yield"] = createTickYield((tick: number) => v86Inner["yield_callback"](tick));
          Logger.log(LogCategory.SYSTEM, "[HYPERCALL] v86 ticks queued as host tasks");
        }

        if (hypercallDataManager.isInitialized()) {
          Logger.log(LogCategory.SYSTEM,
            `[HYPERCALL] Infrastructure initialized. ` +
            `hpBase=0x${preemptionManager.getHypercallPageBase().toString(16)}`);
        }
      }

      // Pass backend to DDraw module if it exists
      if (system.services.render.getBackend() instanceof WebGPUBackend) {
        const backend = system.services.render.getBackend() as WebGPUBackend;
        const ddraw = process.getModule("ddraw") as DDraw | undefined;
        if (ddraw && typeof ddraw.setBackend === "function") {
          ddraw.setBackend(backend);
        }
        const glide2x = process.getModule("glide2x") as Glide2x | undefined;
        if (glide2x && typeof glide2x.setBackend === "function") {
          glide2x.setBackend(backend);
        }
        const opengl32 = process.getModule("opengl32") as OpenGL32 | undefined;
        if (opengl32 && typeof opengl32.setBackend === "function") {
          opengl32.setBackend(backend);
        }
      }

      // Connect input if buffer is available
      if (state.inputBuffer) {
        Logger.log(LogCategory.SYSTEM, "Connecting input buffer");
        system.connectInput(state.inputBuffer);
      } else {
        Logger.warn(LogCategory.SYSTEM, "No input buffer available!");
      }

      // Clear verbose logs from IndexedDB on startup
      Logger.clearVerboseIndexedDb().catch((err) => {
        Logger.warn(LogCategory.SYSTEM, `Failed to clear verbose logs on startup: ${err}`);
      });

      bootMark("emulator-ready-sent");
      self.postMessage({ type: "ready" });

      // Dev-mode only: load debug-config.json if present and enabled
      if (import.meta.env.DEV) {
        fetch('/debug-config.json')
          .then(r => r.ok ? r.json() : null)
          .catch(() => null)
          .then((cfg) => {
            if (cfg?.enabled) {
              const mem8 = v86.mem8 || (v86.v86 && v86.v86.cpu.mem8);
              if (mem8) {
                debugSession.setMemoryGetter(() =>
                  v86.mem8 || (v86.v86 && v86.v86.cpu.mem8) || null
                );
              }
              debugSession.start(cfg);
              Logger.log(LogCategory.SYSTEM, `[DebugSession] Auto-started from debug-config.json (preset=${cfg.preset ?? "custom"})`);
            }
          });
      }

      // Start heartbeat diagnostics
      startHeartbeat(v86);

      // Start aggressive scheduler for preemptive multitasking
      startScheduler(v86);

      // Start registry access log flush
      startRegistryFlush();

      // Every process can have children, so every store relays a write downward; the
      // child branch below adds the upward half.
      system.registry.setDownstreamSink(forwardRegistryToChildren);
      if (childBoot) {
        const boot = childBoot;
        // Initialization may have created a provisional scheduler thread while v86
        // was still in its BIOS state. Use the same clean boot boundary as a root
        // image before restoring inherited objects; otherwise that stale TEB survives
        // while the new bootloader resets FS, and CRT startup faults at fs:[0].
        await prepareFullGameSwitch();
        if (boot.sessionObjects) shareObjects(boot.sessionObjects);
        // Inherited handles hold the PARENT's values, and every object this process creates
        // from here on must be allocated around them, as a Windows child's own handles are.
        if (boot.inheritedHandles?.length) adoptInheritedHandles(boot.inheritedHandles);
        // A child is matched on its own image, not on its parent's: it inherits the bundle's
        // whole rule list in its EmulatorConfig and picks the entry that names it.
        system.registry.setRedirectsForImage(EmulatorConfig.getInstance().registryRedirects, boot.imagePath);
        if (boot.registry) system.registry.restore(boot.registry);
        // The hive is the parent's; this worker only holds a copy of it. postToParent, not
        // the overridden self.postMessage: a child that owns the screen talks to the PAGE,
        // and the page is not what persists the registry.
        system.registry.setMutationSink(mutation => postToParent({ type: 'child_registry', mutation }));
        // Writes the owner made while we were booting arrived before restore() and would
        // have been overwritten by the snapshot it lays down; they apply now instead.
        childRegistryReady = true;
        for (const mutation of pendingRegistryDown.splice(0)) {
          system.registry.applyMutation(mutation, { from: 'owner' });
        }
        system.fileSystem = createChildVfsClient(boot.io,
          request => self.postMessage({ type: 'child_io', request }), boot.currentDirectory);
        process.loader.setVfs(system.fileSystem);
        system.onProcessExit = payload => {
          // The process HAS exited, whatever the barrier managed to drain. Reporting the
          // flush failure as `error` instead would substitute a crash for an exit: the
          // guest's exit code is lost, and a parent that can no longer serve this child's
          // VFS — the exact case this barrier fails in — reads as a child that crashed.
          const report = (flushError?: unknown) => {
            if (flushError !== undefined) {
              Logger.warn(LogCategory.SYSTEM, `child exit: durability barrier failed: ${flushError}`);
            }
            self.postMessage({
              type: 'process_exit', ...payload, logs: Logger.getRecentEntries(100),
              flushError: flushError === undefined ? undefined : String(flushError),
            });
          };
          void Promise.allSettled([system.drainDurableState(), flushProcessNetworkNamespace()]).then(results => {
            const errors = results.flatMap(result => result.status === 'rejected' ? [String(result.reason)] : []);
            report(errors.length ? errors.join('; ') : undefined);
          });
        };
        system.executablePath = boot.imagePath;
        system.executableName = boot.imagePath.split(/[\\/]/).pop() ?? 'child.exe';
        system.executableArgs = boot.commandLine;
        system.executableCommandLine = boot.rawCommandLine ?? null;
        if (boot.environment) process.environment = new Map(boot.environment);
        noteBootError('this game runs as a child process, which a savestate does not cover yet');
        if (await loadPeData(boot.bytes, true) === 'ok') resolveChildImageReady?.();
      }

      if (pendingPeData) {
        const buffered = pendingPeData;
        pendingPeData = null;
        queuePe(buffered.bytes, buffered.launchId);
      }
      if (pendingBundle) {
        const buffered = pendingBundle;
        pendingBundle = null;
        loadBundle(buffered);
      }
    };
    v86.add_listener("emulator-ready", () => {
      void onReady().catch(error => {
        if (v86 instanceof WwtEmulator) v86.dispose();
        reportEmulatorInitError(error);
      });
    });
  } catch (err) {
    if (previousGate) {
      pendingBundle = null;
      pendingPeData = null;
      preparedPendingBundle = null;
      resolveHleReady();
      hleReady = previousGate.ready;
      resolveHleReady = previousGate.resolve;
      hleReadyResolved = previousGate.resolved;
      throw err;
    }
    reportEmulatorInitError(err);
  }
};

function reportEmulatorInitError(error: unknown): void {
  const message = `${cpuBackend} init failed: ${error instanceof Error ? error.message : String(error)}`;
  Logger.error(LogCategory.SYSTEM, message);
  self.postMessage({ type: "error", message });
}

/**
 * Canonical pause/resume — the ONLY correct way to stop/start the guest loop.
 * Setting the module-level `isPaused` is load-bearing: the 1ms startScheduler
 * interval re-runs v86 whenever `!isPaused` and there's runnable work, so a bare
 * v86.stop() is undone within ~1ms. The harness (tickFrames park, pause/resume,
 * breakpoint hits) routes through these via globalThis so a park/break actually holds.
 */
/**
 * The stop() a pauseEmulator() has asked for but not yet observed. v86.stop() settles a turn
 * or more after pauseEmulator returns and is_running() stays TRUE for that whole window, so a
 * resume landing inside it reads a running CPU, skips run(), and the late stop then leaves the
 * guest halted with nothing to restart it: startScheduler's kick needs a runnable thread, and a
 * guest stopped before its first instruction has none. resumeEmulator therefore re-kicks once
 * the stop it raced settles.
 */
let pendingStop: Promise<void> | null = null;

/**
 * Tell the host the guest stopped/started. A stopped guest stops feeding the streaming audio
 * ring while the worklet keeps looping it, so the host silences audio on every pause, not just
 * the ones its own button caused (harness pause, __pauseOnFault, tickFrames park, breakpoints).
 * Posted on every call, not only on change: the host dedups, and a repeat is cheap.
 */
function announceGuestPauseState(paused: boolean): void {
  self.postMessage({ type: "guest_pause_state", paused });
}

function pauseEmulator(): void {
  const system = System.getInstance();
  if (!system.guests.amd64 && !system.process?.v86) return;
  system.setGuestPaused(true);
  isPaused = true;
  system.guests.active.pause();
  announceGuestPauseState(true);
  if (gdiPresentRafId !== null) { cancelAnimationFrame(gdiPresentRafId); gdiPresentRafId = null; }
  system.windowManager.wakeWaiters();
}
function pauseI386(): void {
  const system = System.getInstance();
  if (!system.process?.v86) return;
  const v86 = system.process.v86;
  if (v86.is_running?.() ?? false) {
    const stop: Promise<void> = v86.stop()
      .then(() => Logger.log(LogCategory.SYSTEM, "[PAUSE] Emulator paused"))
      .catch((err: unknown) => Logger.error(LogCategory.SYSTEM, `[PAUSE] Error pausing emulator: ${err}`));
    pendingStop = stop;
    void stop.then(() => { if (pendingStop === stop) pendingStop = null; });
  }
}
function resumeEmulator(): void {
  if (childStartupGate && !childStartupGate.canRun) return;
  const system = System.getInstance();
  if (!system.guests.amd64 && !system.process?.v86) return;
  system.setGuestPaused(false);
  isPaused = false;
  announceGuestPauseState(false);
  if (gdiPresentRafId === null) gdiPresentRafId = requestAnimationFrame(gdiPresentLoop);
  system.guests.active.resume();
}
function resumeI386(): void {
  const system = System.getInstance();
  if (!system.process?.v86) return;
  TimeService.getInstance().notifyPauseResume();
  hypercallDataManager.resetInsnBaseline();
  const v86 = system.process.v86;
  const generation = system.guests.generation;
  const kick = (): void => {
    if (isPaused || generation !== system.guests.generation) return;
    if (System.getInstance().process?.v86 !== v86) return;   // process replaced under us
    if (!(v86.is_running?.() ?? false)) { v86.run(); Logger.log(LogCategory.SYSTEM, "[RESUME] Emulator resumed"); return; }
    // Seen from outside do_tick, running && !idle means the last tick threw out of main_loop:
    // no tick is scheduled and no stop will ever be acknowledged, so the guard above would
    // leave the CPU frozen for good. The core's run() reschedules the loop; a stale pending
    // tick, if one existed, is superseded by v86's own tick_counter check.
    const core = v86.v86;
    if (core && core["running"] && core["idle"] === false) {
      core["run"]();
      Logger.warn(LogCategory.SYSTEM, "[RESUME] v86 tick loop was dead (a tick threw) — rescheduled");
    }
  };
  const raced = pendingStop;
  kick();
  if (raced) void raced.then(kick, kick);
}
// Harness hooks (cmds/time.ts park, cmds/breakpoints.ts pause/resume, eip-breaks).
(globalThis as any).__harnessPause = pauseEmulator;
(globalThis as any).__harnessResume = resumeEmulator;

/**
 * Tell the host the EFFECTIVE quality config and which of its keys the backend now driving
 * the frame cannot honour. Sent on every set_quality AND whenever the active backend
 * changes — the guest opens its graphics API long after the host's last set_quality, so a
 * one-shot answer describes a backend that is no longer the one rendering.
 */
function postQualityState(q: QualityConfig): void {
    const gaps = logQualityGapsOnce(q);
    // `unsupported` answers "did the user ask this backend for something it cannot do".
    // That is a different question from "can this backend apply internalScale at all", and
    // only the second one lets the panel label the resolution honestly: an untouched Auto
    // is never a gap, so a backend with no internal-resolution path looks supported.
    self.postMessage({
        type: "set_quality", ok: true, quality: q, unsupported: gaps,
        backend: activeQualityBackend(), internalScale: internalScaleSupport(),
    });
}

onQualityBackendChanged(() => postQualityState(EmulatorConfig.getInstance().quality));

const handleWorkerMessage = (event: MessageEvent): void => {
  if (event.data?.type === 'child_boot') {
    if (childBoot || System.getInstance().process) return;
    childBoot = event.data as ChildBoot;
    const boot = childBoot;
    for (const [key, value] of Object.entries(boot.debugFlags ?? {})) {
      (globalThis as Record<string, unknown>)[key] = value;
      noteAppliedWorkerFlag(key);
    }
    childStartupGate = new ChildStartupGate<ChildProcessPreparation>(
      () => postToParent({ type: 'child_ready', bootId: boot.bootId, processId: boot.processIdentity?.pid ?? boot.processId }),
      error => postToParent({
        type: 'error',
        message: 'Child startup failed: ' + String(error),
        // A start that failed for a condition Windows names carries the code the launch
        // path has to map; anything else leaves it unset and reads as ERROR_BAD_EXE_FORMAT.
        win32Error: win32ErrorOf(error),
      }),
    );
    if (childBoot.processIdentity) {
      adoptProcessIdentity(childBoot.processIdentity);
      if (childBoot.ipcPort) adoptProcessIpc(childBoot.processIdentity, childBoot.ipcPort);
    }
    // Always adopted, even when the parent passed none: a worker that ran a child
    // before must not answer GetStartupInfo with the previous child's window state.
    adoptProcessStartupInfo(childBoot.startupInfo);
    if (childBoot.networkNamespace) adoptProcessNetworkNamespace(childBoot.networkNamespace);
    childImageReady = new Promise<void>(resolve => { resolveChildImageReady = resolve; });
    childSessionTransport = new ChildSessionTransport((message, transfer = []) => postToParent(message, transfer), handleWorkerMessage);
    childFrameClock = new ChildFrameClock(() => postToParent({ type: 'child_animation_request' }));
    self.requestAnimationFrame = childFrameClock.request;
    self.cancelAnimationFrame = childFrameClock.cancel;
    if (isHostJitMode(childBoot.jitMode)) hostJitMode = childBoot.jitMode;
    if (import.meta.env.VITE_WWT_EXPERIMENT === "1" && childBoot.cpuBackend === "wwt") cpuBackend = "wwt";
    execHealth.setPolicy(hostJitMode, childBoot.jitReason ?? "default");
    if (childBoot.config) EmulatorConfig.getInstance().restoreForChild(childBoot.config);
    applySessionNetwork(EmulatorConfig.getInstance().network);
    const canvas = new OffscreenCanvas(640, 480);
    state.canvas = canvas;
    void initEmulator(canvas);
    return;
  }
  if (event.data?.type === 'child_resume') {
    if (childBoot && event.data.bootId === childBoot.bootId) childStartupGate?.resume(event.data.preparation);
    return;
  }
  if (event.data?.type === 'child_hold') {
    if (childBoot && event.data.bootId === childBoot.bootId) childStartupGate?.hold();
    return;
  }
  if (event.data?.type === 'child_registry_down') {
    // The hive is the owner's and it just changed. Queue until restore() has run, or the
    // inherited snapshot lands on top of the newer value.
    if (childRegistryReady) System.getInstance().registry.applyMutation(event.data.mutation, { from: 'owner' });
    else pendingRegistryDown.push(event.data.mutation);
    return;
  }
  if (event.data?.type === 'child_animation_frame') {
    childFrameClock?.frame(event.data.time - performance.timeOrigin);
    return;
  }
  if (event.data?.type === 'child_session') {
    childSessionTransport?.attach(event.data.port);
    return;
  }
  if (event.data?.type === 'resume_session') {
    if (state.inputBuffer) System.getInstance().connectInput(state.inputBuffer);
    System.getInstance().services.render.armFirstPresent();
    System.getInstance().gdiContext.setOverlayDirty(true);
    kickGdiPresentLoop();
    return;
  }
  if (event.data?.type === 'child_surface') {
    const message = event.data;
    // An immediately exiting parent can offer the session before child boot starts.
    // Attach after its clean reset and PE load, so reset cannot discard the new input/DCs.
    void (childImageReady ?? hleReady).then(() => {
      const system = System.getInstance();
      const canvas = message.canvas as OffscreenCanvas;
      const backend = system.services.render.getBackend();
      if (!(backend instanceof WebGPUBackend)) throw new Error('Child display attachment requires the WebGPU backend');
      (backend as WebGPUBackend).attachCanvas(canvas);
      state.canvas = canvas;
      state.width = canvas.width; state.height = canvas.height;
      system.process!.canvas = canvas;
      system.gdiContext.attachScreenCanvas(canvas);
      state.inputBuffer = message.inputBuffer;
      system.connectInput(message.inputBuffer);
      system.services.render.armFirstPresent();
      system.gdiContext.setOverlayDirty(true);
      kickGdiPresentLoop();
      self.postMessage({ type: 'child_surface_ready', imagePath: system.executablePath });
    }).catch(error => self.postMessage({ type: 'error', message: String(error) }));
    return;
  }
  const message = event.data;

  if (message?.type === "dbg") {
    // Guest debugger bridge: window.dbg.<cmd>(...args) on the page -> here.
    handleDbgCommand(message.cmd, message.args);
    return;
  }

  if (message?.type === "set_cpu_backend") {
    if (!cpuBackendLocked && (wwtOnly || import.meta.env.VITE_WWT_EXPERIMENT === "1") && message.backend === "wwt") {
      cpuBackend = "wwt";
      requestedWwtMode = parseWwtMode(message.mode);
      requestedWwtMemory = message.memory ?? requestedWwtMemory;
      requestedWwtLinkage = message.linkage;
    }
    return;
  }

  if (message?.type === "set_jit_policy") {
    // Must arrive before load_bundle: the mode is applied when v86 initialises.
    if (isHostJitMode(message.mode)) hostJitMode = message.mode;
    const reason = message.reason as JitReason | undefined;
    execHealth.setPolicy(hostJitMode, reason === "query" || reason === "ios-webkit-27" || reason === "mobile" ? reason : "default");
    // JIT_DISABLED only stops compiling; a replayed AOT recording would still run modules.
    if (hostJitMode === "off") (globalThis as Record<string, unknown>).__aotNoAutoLoad = true;
    return;
  }

  if (message?.type === "set_debug_flag") {
    // Persisted debug toggles seeded from the host (localStorage) BEFORE a game loads —
    // e.g. __noHeapSlab to A/B the WASM heap slab. Survives page F5 because the host
    // replays it on every worker init. Must arrive before load_bundle (PE-load reads it).
    if (typeof message.key === "string") {
      (globalThis as any)[message.key] = message.value;
      // Recorded so harness resetWorkerFlags can drop exactly the flags this session applied.
      noteAppliedWorkerFlag(message.key);
    }
    // The log ring is normally armed by a harness call, which a page reload wipes — and a
    // re-exec IS a page reload, so the boot that follows one is the single window the
    // 50-entry default cannot cover. As a flag it is replayed before any bundle loads.
    if (message.key === "__logRingSize" && typeof message.value === "number") {
      Logger.setBufferSize(Math.max(50, Math.min(200000, message.value)));
    }
    return;
  }

  if (message?.type === "set_boot_args") {
    // The command line a self re-exec chose, replayed by the host after the page reload it
    // performed on our behalf. Must arrive BEFORE load_bundle — loadBundleImpl consumes it
    // in place of the manifest's `args` for exactly one boot.
    pendingReExecArgs = typeof message.args === "string" ? message.args : null;
    pendingReExecImage = typeof message.image === "string" && message.image ? message.image : null;
    pendingReExecPatches = Array.isArray(message.patches) && message.patches.length
      ? (message.patches as GuestImagePatch[])
      : null;
    pendingInheritedObjects = Array.isArray(message.inherited) && message.inherited.length
      ? (message.inherited as NamedObjectSpec[])
      : null;
    Logger.log(LogCategory.SYSTEM,
      `[ReExec] boot from host: image "${pendingReExecImage ?? "(manifest)"}" args "${pendingReExecArgs ?? ""}"`);
    return;
  }

  if (message?.type === "room_comms_send") {
    if (!sendRoomComms(message.request)) self.postMessage({ type: "room_comms_update", update: { kind: "error", code: "busy" } });
    return;
  }

  if (message?.type === "set_network") {
    applySessionNetwork(message.network);
    // Connecting is the user's decision; disconnecting withdraws it for this session. While
    // a prompt is open the host answers it itself, once the relay is actually up.
    if (message.network) { if (!networkConsent.state.waiting) networkConsent.decide("granted"); }
    else if (networkConsent.state.decision === "granted") networkConsent.decide("denied");
    return;
  }

  if (message?.type === "set_network_consent") {
    networkConsent.configure(message.mode === "ask" ? "ask" : "off", message.stance === "expect" || message.stance === "refuse" ? message.stance : null);
    return;
  }

  if (message?.type === "network_consent_result") {
    networkConsent.answer(Number(message.id) || 0, message.granted === true);
    return;
  }

  if (message?.type === "page_visibility") {
    System.getInstance().fileSystem?.setPageHidden(message.hidden === true);
    return;
  }

  if (message?.type === "set_session") {
    // This tab's harness session (?bs=<name>) — see src/harness/session.ts. Only used to
    // report the real on-disk path of the dumps we emit; the host does the writing.
    (globalThis as any).__bsSession = typeof message.session === "string" ? message.session : "";
    return;
  }

  if (message?.type === HARNESS_RPC) {
    // AI-agent harness RPC: {id,cmd,args} -> {id,ok,result|error}. All logic
    // lives in src/worker/harness/ (one-line route, no inline logic).
    void harnessService.dispatch(message);
    return;
  }
  if (message?.type === HARNESS_CANCEL) {
    harnessService.cancel(message.id);
    return;
  }

  if (message?.type === "peek_mem") {
    // Diagnostic: read raw guest memory from the canonical process buffer back to
    // the page (worker console is invisible to the page). Reads up to 4096 bytes.
    const { addr, len = 256, id } = message;
    try {
      const mem = System.getInstance().process?.getCurrentMemory?.();
      if (!mem) { self.postMessage({ type: "peek_mem", ok: false, id, error: "no memory" }); return; }
      const a = (addr >>> 0);
      const n = Math.max(0, Math.min(4096, len | 0));
      if (a < 0 || a + n > mem.length) {
        self.postMessage({ type: "peek_mem", ok: false, id, error: `oob (a=0x${a.toString(16)} len=${n} memLen=0x${mem.length.toString(16)})`, memLen: mem.length });
        return;
      }
      const bytes = Array.from(mem.subarray(a, a + n));
      let nonZero = 0; for (const b of bytes) if (b !== 0) nonZero++;
      self.postMessage({ type: "peek_mem", ok: true, id, addr: a, len: n, nonZero, bytes });
    } catch (e) {
      self.postMessage({ type: "peek_mem", ok: false, id, error: String(e) });
    }
    return;
  }

  if (message?.type === "__eipSampleOn") {
    // JIT-on guest-EIP sampler toggle (diagnostic): streams a per-tick EIP page
    // histogram to the main thread via {type:'__eipHist'}. Set from the same realm
    // as tick_hooks_after so the flag is visible there.
    (globalThis as any).__eipSampOn = !!message.on;
    (globalThis as any).__eipSamp = { hist: {}, n: 0 };
    return;
  }

  if (message?.type === "set_present_mode") {
    // Display pacing policy from the Settings UI: off | vsync | smooth | blend.
    // setPresentMode is registered on globalThis by diagnostics-commands. The host re-sends
    // this after each game load (present mode resets with the presenter), so it may arrive
    // before the ddraw presenter exists — setPresentMode no-ops/warns gracefully in that case.
    const mode = String(message.mode || "off");
    (globalThis as any).setPresentMode?.(mode);
    return;
  }

  if (message?.type === "set_quality") {
    // Graphics quality settings from the Settings UI / dbg.quality(). Validated + merged
    // onto the live config; the present chain + samplers read it on the next frame.
    const q = EmulatorConfig.getInstance().applyQuality(message.quality);
    Logger.log(LogCategory.SYSTEM,
      `[QUALITY] applied (aniso=${q.anisotropy} bright=${q.brightness} contrast=${q.contrast} sat=${q.saturation} aspect=${q.aspectMode} postAA=${q.postAA})`);
    // A knob the active backend cannot honor must be visible, not silently swallowed
    // (see shared/quality-capabilities.ts) — logged here AND relayed to the UI.
    postQualityState(q);
    return;
  }

  if (message?.type === "init") {
    // Check if system is already initialized
    if (System.getInstance().process) {
      Logger.log(LogCategory.SYSTEM, "System already initialized, resending ready");
      self.postMessage({ type: "ready" });
      return;
    }

    if (!message.canvas) {
      if (state.canvas) {
        Logger.log(LogCategory.SYSTEM, "init message missing canvas, but we already have one. Resending ready");
        self.postMessage({ type: "ready" });
        return;
      }
      Logger.warn(LogCategory.SYSTEM, "init message missing canvas and no existing canvas found");
      return;
    }

    const canvas = message.canvas as OffscreenCanvas;
    state.canvas = canvas;
    state.width = message.width ?? (canvas ? canvas.width : 640);
    state.height = message.height ?? (canvas ? canvas.height : 360);
    state.inputBuffer = message.inputBuffer ?? null;
    state.inputView = state.inputBuffer ? new Int32Array(state.inputBuffer) : null;

    if (canvas) {
      canvas.width = state.width;
      canvas.height = state.height;
      // Init emulator
      void initEmulator(canvas);
    }
  }

  if (message?.type === "resize") {
    state.width = message.width ?? state.width;
    state.height = message.height ?? state.height;
    const system = System.getInstance();
    // The ONE writer of the canvas backing size: the host owns the display area, and the
    // guest picture is stretched into it. canvas.width/height writes unconfigure the WebGPU
    // context (even when written the same value), so a real change must reconfigure or the
    // backend renders into a detached swap chain — hence the check.
    if (state.canvas && (state.canvas.width !== state.width || state.canvas.height !== state.height)) {
      state.canvas.width = state.width;
      state.canvas.height = state.height;
      const backend = system.services.render.getBackend();
      if (backend instanceof WebGPUBackend) {
        (backend as WebGPUBackend).reconfigure();
        // Resizing discards the canvas. A paused or static guest may never submit another frame.
        if (system.guests.amd64) system.services.render.getActive()?.repaintLastFrame?.();
      }
    }
    // The window plane is guest-space, so a HOST resize must not touch it.
    syncOverlayToGuestScreen();

    // Trigger repaint for all windows on resize
    const WM_PAINT = 0x000F;
    for (const window of system.windowManager.getAllWindows()) {
      if (window.visible) {
        system.windowManager.postMessage(window.hwnd, WM_PAINT, 0, 0);
      }
    }
  }

  if (message?.type === "load_pe") {
    if (Object.hasOwn(message, "network")) applySessionNetwork(message.network);
    startNetworkPermission();
    queuePe(message.data as Uint8Array, message.launchId ?? 0);
  }

  if (message?.type === "hle_enable") {
    const cfg = EmulatorConfig.getInstance().hleLibs;
    cfg.enable = true;
    cfg.logOnly = !!message.logOnly;
    Logger.log(LogCategory.SYSTEM, `[HLE-lib] enabled via hle_enable message (logOnly=${cfg.logOnly})`);
    return;
  }

  if (message?.type === "hle_status") {
    const cfg = EmulatorConfig.getInstance().hleLibs;
    self.postMessage({
      type: "hle_status",
      enable: cfg.enable,
      logOnly: cfg.logOnly,
      report: libHleManager.getReport(),
      nativeLeaves: libHleManager.getNativeLeafSites(),
    });
    return;
  }

  if (message?.type === "skip_pe_aot") {
    if (peAotLaunch.id !== 0 && message.launchId === peAotLaunch.id) peAotLaunch.skip.abort();
    return;
  }

  if (message?.type === "load_bundle") {
    if (Object.hasOwn(message, "network")) applySessionNetwork(message.network);
    startNetworkPermission();
    const cfg = EmulatorConfig.getInstance().hleLibs as {
      enable: boolean;
      logOnly: boolean;
      galaxy?: { enable?: boolean; hleAudio?: boolean; hleMixer?: boolean };
    };
    // Galaxy full-module HLE is PARKED. The SAB-bypass needs proper glxSample reverse-
    // engineering (some UE1 titles store raw PCM with a non-obvious USound layout; the decoded
    // glxSample is created lazily inside the native PlaySoundW we'd replace) — a
    // substantial task for later. The kernel32 FORCE_NATIVE_PACKAGE_LOAD boot fix already
    // makes Galaxy.dll load + register its UClass natively, so UE1 audio works on the
    // native path. Flip enable back on when the glxSample bring-up is done.
    cfg.galaxy = { enable: false, hleAudio: false, hleMixer: false };
    if (message.galaxyHle === true) {
      Logger.log(LogCategory.SYSTEM, `[Galaxy] HLE module parked — native audio path (galaxyHle ignored)`);
    }
    if (message.hleEnable) {
      cfg.enable = true;
      cfg.logOnly = !!message.hleLogOnly;
      Logger.log(LogCategory.SYSTEM, `[HLE-lib] enabled via load_bundle (logOnly=${cfg.logOnly})`);
    }
    // Boot straight into the scene a front-end would otherwise gate behind menu clicks.
    // The launcher's own re-exec still outranks this (it is what the guest asked for);
    // this only replaces the manifest's boot args, and only for this load.
    bootArgsOverride = typeof message.args === "string" ? message.args : null;
    loadBundle({ data: message.data, url: message.url, blob: message.blob, blobs: message.blobs,
      desktop: message.desktop, preload: message.preload, io: message.io, launchId: message.launchId,
      layers: Array.isArray(message.layers) ? message.layers.map(String) : undefined });
  }

  // --- WGB wizard build service (Stage 1) — additive, separate from the boot path above. -----
  if (message?.type === "wgb_build_start") {
    const source = (message.source ?? {}) as BuildSource;
    let last = 0;
    buildStagedBundle(source, (phase, percent, label) => {
      const now = performance.now();
      // Throttle to ~10 Hz like install_progress, but always emit terminal phases.
      if (phase !== "done" && now - last < 100) return;
      last = now;
      self.postMessage({ type: "wgb_build_progress", phase, percent, label });
    })
      .then((result) => {
        self.postMessage({
          type: "wgb_build_done",
          stagedPath: result.stagedPath,
          manifest: result.manifest,
          entries: result.entries,
          gameId: result.gameId,
          detections: result.detections,
        });
      })
      .catch((err) => {
        Logger.error(LogCategory.SYSTEM, `wgb_build_start failed: ${err}`);
        self.postMessage({ type: "wgb_build_error", message: String((err as Error)?.message ?? err) });
      });
    return;
  }

  if (message?.type === "wgb_inspect") {
    const source = (message.source ?? {}) as BuildSource;
    inspectBundle(source)
      .then((result) => {
        self.postMessage({ type: "wgb_inspect_done", manifest: result.manifest, entries: result.entries });
      })
      .catch((err) => {
        Logger.error(LogCategory.SYSTEM, `wgb_inspect failed: ${err}`);
        self.postMessage({ type: "wgb_inspect_error", message: String((err as Error)?.message ?? err) });
      });
    return;
  }

  if (message?.type === "wgb_read_entry") {
    const stagedPath = String(message.stagedPath ?? "");
    const name = String(message.name ?? "");
    readStagedEntry(stagedPath, name)
      .then((bytes) => {
        const text = new TextDecoder("utf-8").decode(bytes);
        self.postMessage({ type: "wgb_read_entry_done", name, text });
      })
      .catch((err) => {
        Logger.error(LogCategory.SYSTEM, `wgb_read_entry failed: ${err}`);
        self.postMessage({ type: "wgb_read_entry_error", name, message: String((err as Error)?.message ?? err) });
      });
    return;
  }

  if (message?.type === "wgb_processor_advice") {
    const stagedPath = String(message.stagedPath ?? "");
    stagedProcessorAdvice(stagedPath)
      .then((text) => self.postMessage({ type: "wgb_processor_advice_done", stagedPath, text }))
      .catch((err) => Logger.warn(LogCategory.SYSTEM, `wgb_processor_advice failed: ${err}`));
    return;
  }

  if (message?.type === "wgb_finalize") {
    const destination = message.destination as FinalizeDestination;
    finalizeBundle({
      stagedPath: message.stagedPath,
      manifest: message.manifest,
      registry: message.registry,
      editedFiles: message.editedFiles,
      bakeAot: message.bakeAot === true,
      aotSidecar: message.aotSidecar instanceof Blob ? message.aotSidecar : undefined,
      destination,
      onProgress: (percent, label) => {
        self.postMessage({ type: "wgb_finalize_progress", percent, label });
      },
    })
      .then((result) => {
        if (result.destination === "play") {
          // Hand the freshly-built bytes straight to the existing boot path.
          self.postMessage({ type: "wgb_finalize_done", destination, gameId: result.gameId, suggestedFilename: result.suggestedFilename });
          loadBundle({ url: `/apps/byo/${result.cacheKey}` });
          return;
        }
        if (result.destination === "download" && result.file) {
          self.postMessage({ type: "wgb_finalize_done", destination, gameId: result.gameId, suggestedFilename: result.suggestedFilename, file: result.file });
          return;
        }
        // library
        self.postMessage({ type: "wgb_finalize_done", destination, gameId: result.gameId, cacheKey: result.cacheKey, suggestedFilename: result.suggestedFilename });
      })
      .catch((err) => {
        Logger.error(LogCategory.SYSTEM, `wgb_finalize failed: ${err}`);
        self.postMessage({ type: "wgb_finalize_error", message: String((err as Error)?.message ?? err) });
      });
    return;
  }

  if (message?.type === "capture_frame") {
    const active = System.getInstance().services.render.getActive();
    if (!active) {
      self.postMessage({ type: "capture_frame", ok: false, error: "No active renderer." });
      return;
    }
    active.captureFrame()
      .then(async (blob) => {
        const buffer = await blob.arrayBuffer();
        (self as any).postMessage({ type: "capture_frame", ok: true, buffer }, [buffer]);
      })
      .catch((err) => {
        self.postMessage({ type: "capture_frame", ok: false, error: String(err) });
      });
  }

  if (message?.type === "toggle_stats_overlay") {
    statsOverlay.setEnabled(!!message.enabled, cpuBackend === "wwt" && message.host === true);
  }

  // Dev-mode strict-FPU toggle: strict=true → relaxed-FPU OFF (full 80-bit x87), strict=false → relaxed ON.
  // Routes through the PreemptionManager (single source of truth; applies live + clears JIT cache).
  if (message?.type === "set_fpu_strict") {
    if (cpuBackend === "wwt") {
      self.postMessage({ type: "fpu_strict_state", strict: false });
      return;
    }
    const strict = !!message.strict;
    const pm = (globalThis as any).preemption;
    if (pm?.setRelaxedFpu) {
      pm.setRelaxedFpu(!strict);
      console.log(`[PERF] dev toggle: strict-FPU ${strict ? "ON (relaxed DISABLED)" : "OFF (relaxed enabled)"}`);
    }
    self.postMessage({ type: "fpu_strict_state", strict });
  }

  if (message?.type === "render_stats") {
    const active = System.getInstance().services.render.getActive();
    if (!active) {
      self.postMessage({ type: "render_stats", ok: false, error: "No active renderer." });
      return;
    }
    const idle = frameVarianceDiagnostics.getIdleSummary();
    self.postMessage({
      type: "render_stats",
      ok: true,
      stats: {
        ...active.getCounters(),
        idleTotalMs: idle.totalMs,
        idleRafWaitMs: idle.rafWaitMs,
        idleYieldMs: idle.yieldMs,
        idleHltMs: idle.hltMs,
        idleUnknownMs: idle.unknownMs,
      }
    });
  }

  // Get GetPixel statistics - shows which HDCs are being queried pixel-by-pixel
  if (message?.type === "get_pixel_stats") {
    const stats = profiler.getGetPixelStats();
    self.postMessage({ type: "get_pixel_stats", ok: true, stats });
  }

  // Host audio bridge (audio_ended/started/error/position) — worker-handlers/audio-bridge.ts
  if (handleAudioBridgeMessage(message)) return;

  if (message?.type === "message_box_result") {
    resolveMessageBox(Number(message.id) || 0, Number(message.result) ?? 1);
  }

  if (message?.type === "time_mode") {
    const mode = message.mode === "manual" ? "manual" : "realtime";
    TimeService.getInstance().setMode(mode, message.nowMs, message.unixMs);
  }

  if (message?.type === "time_set") {
    if (typeof message.nowMs === "number") {
      TimeService.getInstance().setManualTime(message.nowMs, message.unixMs);
    }
  }

  if (message?.type === "time_advance") {
    if (typeof message.deltaMs === "number") {
      TimeService.getInstance().advanceByMs(message.deltaMs);
    }
  }

  if (message?.type === "replay_mode") {
    const system = System.getInstance();
    const enabled = Boolean(message.enabled);
    system.inputManager.setDeterministicMode(enabled);
  }

  if (message?.type === "input_tick") {
    const system = System.getInstance();
    system.inputManager.poll();
  }

  // Logger control (log_verbose_*, logging_global_enable, log_stream_enable,
  // log_get_recent) — worker-handlers/logging.ts
  if (handleLoggingMessage(message)) return;

  // Bridge for message-pump WM_TIMER diagnostics from main-thread console helpers.
  if (message?.type === "msg_timer_diag" || message?.type === "h3_timer_diag") {
    const replyType = message.type === "h3_timer_diag" ? "h3_timer_diag" : "msg_timer_diag";
    const g = globalThis as Record<string, any>;
    try {
      const setEnabled = g.msgTimerDiagSetEnabled ?? g.h3TimerDiagSetEnabled;
      const setInterval = g.msgTimerDiagSetIntervalMs ?? g.h3TimerDiagSetIntervalMs;
      const setQueueSkipped = g.msgTimerDiagSetQueueSkipped ?? g.h3TimerDiagSetQueueSkipped;
      const setFlushMax = g.msgTimerDiagSetFlushMax ?? g.h3TimerDiagSetFlushMax;
      const logNow = g.msgTimerDiagLogNow ?? g.h3TimerDiagLogNow;
      const getConfig = g.msgTimerDiagGetConfig ?? g.h3TimerDiagGetConfig;

      if (typeof message.enabled === "boolean" && typeof setEnabled === "function") {
        setEnabled(message.enabled);
      }
      if (typeof message.logIntervalMs === "number" && typeof setInterval === "function") {
        setInterval(message.logIntervalMs);
      }
      if (typeof message.queueSkipped === "boolean" && typeof setQueueSkipped === "function") {
        setQueueSkipped(message.queueSkipped);
      }
      if (typeof message.flushMax === "number" && typeof setFlushMax === "function") {
        setFlushMax(message.flushMax);
      }
      if (message.logNow === true && typeof logNow === "function") {
        logNow();
      }

      const config = typeof getConfig === "function" ? getConfig() : null;
      self.postMessage({ type: replyType, ok: true, config });
    } catch (error) {
      self.postMessage({ type: replyType, ok: false, error: String(error) });
    }
  }

  if (message?.type === "ui_gate_diag" || message?.type === "h3_gate_diag") {
    const replyType = message.type === "h3_gate_diag" ? "h3_gate_diag" : "ui_gate_diag";
    const g = globalThis as Record<string, any>;
    try {
      const setScreen = g.uiGateDiagSetForceScreenObj ?? g.h3GateDiagSetForceScreenObj;
      const setAdvMap = g.uiGateDiagSetForceAdvMap ?? g.h3GateDiagSetForceAdvMap;
      const setChildList = g.uiGateDiagSetForceGameScreenChildList ?? g.h3GateDiagSetForceGameScreenChildList;
      const getConfig = g.uiGateDiagGetConfig ?? g.h3GateDiagGetConfig;

      if (typeof message.forceScreenObjFallback === "boolean" && typeof setScreen === "function") {
        setScreen(message.forceScreenObjFallback);
      }
      if (typeof message.forceAdvMapFallback === "boolean" && typeof setAdvMap === "function") {
        setAdvMap(message.forceAdvMapFallback);
      }
      if (
        typeof message.forceGameScreenChildListFallback === "boolean" &&
        typeof setChildList === "function"
      ) {
        setChildList(message.forceGameScreenChildListFallback);
      }

      const config = typeof getConfig === "function" ? getConfig() : null;
      self.postMessage({ type: replyType, ok: true, config });
    } catch (error) {
      self.postMessage({ type: replyType, ok: false, error: String(error) });
    }
  }

  if (message?.type === "pause") {
    if (!System.getInstance().process?.v86) { Logger.warn(LogCategory.SYSTEM, "Cannot pause - process not initialized"); return; }
    try { pauseEmulator(); } catch (err) { Logger.error(LogCategory.SYSTEM, `[PAUSE] Error: ${err}`); }
  }

  if (message?.type === "resume") {
    if (!System.getInstance().process?.v86) { Logger.warn(LogCategory.SYSTEM, "Cannot resume - process not initialized"); return; }
    try { resumeEmulator(); } catch (err) { Logger.error(LogCategory.SYSTEM, `[RESUME] Error: ${err}`); }
  }

  // Debug/monitoring panels (memwatch_*, profiler_* / frame_pacer_enable, memory_*,
  // gpu_debug_* / frame_capture_*) — worker-handlers/debug-monitor.ts
  if (handleDebugMonitorMessage(message)) return;

  // Registry Tool (registry_get_state/get_log/clear/set_value) — worker-handlers/registry.ts
  // registry_clear also cancels the worker-owned debounced autosave via the context.
  if (handleRegistryMessage(message, { cancelRegistryAutosave })) return;
};

// Host messages run BETWEEN v86 ticks like the present chain does, so they are named
// rather than left to swell the idle residual (idleReport, roadmap 08).
const receiveMessage = (event: MessageEvent): void => { workerTime.measure("message", () => handleWorkerMessage(event)); };
// @transient(startup queue, emptied once before the first session boots)
const waitingMessages: MessageEvent[] = [];
self.onmessage = (event: MessageEvent) => { waitingMessages.push(event); };
void keepFilesInMemoryWhenBlocked(navigator.storage).then(replaced => {
  if (replaced) {
    Logger.warn(LogCategory.SYSTEM, "Persistent storage is blocked by the browser; saves last until this page closes");
    self.postMessage({ type: "storage_memory_only" });
  }
  self.onmessage = receiveMessage;
  for (const event of waitingMessages.splice(0)) receiveMessage(event);
});
