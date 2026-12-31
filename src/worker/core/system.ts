import { disconnectApartment, hasApartmentCalls } from "./com/apartment-dispatch";
import { comApartments } from "./com/apartment";

import { Process } from "./process";
import { GuestSessions } from "./guest-session";
import { stopChildProcesses, hasChildSession } from "./child-process";
import { settleWhileMoving, settleWithin } from "./child-vfs";
import { finishProcessNetworkLifetime } from "./process-network";
import { finishProcessIpcLifetime } from "./process-ipc";
import { WindowManager } from "../runtime/windowing/window-manager";
import { GDIContext } from "../modules/gdi32/context";
import { InputManager } from "../runtime/input/input-manager";
import type { DDrawContext } from "../modules/ddraw/context";
import { Logger, LogCategory } from "./logger";
import { RuntimeServices } from "../runtime/runtime-services";
import { VirtualFileSystem } from "../runtime/filesystem/vfs";
import { RegistryStore } from "../runtime/filesystem/registry";
import { SystemResourceProvider } from "./resources/system-resource-provider";
import { ComResourceManager } from "./com/com-resource";
import { APIRegistry } from "./api-registry";
import { Scheduler } from "./scheduler";
import { GpuResourceManager } from "./gpu/gpu-resource-manager";
import { memoryWatch } from "./memory/memory-watch";
import { profiler, Profiler } from "./profiler";
import { leaseRegistry } from "./memory/lease-registry";
import { memoryEventBuffer } from "./memory/memory-event-buffer";
import { faultRecorder, unhandledFaultReason } from "./memory/fault-recorder";
import { loadDiagnostics } from "./diagnostics/load-diagnostics";
import { processCrtBinding } from "./crt-binding";
import { dllChoices } from './dll-policy';
import { serializeCpu } from "../harness/serialize";
import { buildHarnessReport, type HarnessReport } from "../harness/build-report";
import { frameProfiler } from "./frame-profiler";
import { resetProcessStartupInfo } from "./process-startup-info";
import { VideoRoutingService } from "../video/video-routing-service";
import { harnessBus } from "../harness/event-bus";
import { debugOutputRing } from "./diagnostics/debug-output-ring";
import { TimeService } from "../runtime/time";
import { videoEngine } from "../../video/video-engine";
import { libHleManager } from "./hle-lib/lib-hle-manager";
import { hookRegistry } from "./hooks";
import { resetSehDispatchState } from "./seh-dispatch";
import { namedObjects } from "../modules/kernel32/named-objects";
import { hasWaitingModalPump } from "../modules/user32/modal-dialog-state";
import { hasSentMessages } from "../winapi/user32/sent-messages";
import { resetMessageBoxes } from "../runtime/dialog-bridge";
import { hypercallDataManager } from "./cpu/hypercall-data";
import { sessionState, type SessionResetFailure } from "./session-state";
import type { PointerClipRect } from "./pointer-policy";

/**
 * The crash payload posted to the host (`process_exit{crashed:true, fault}`) and
 * emitted on the harness bus. One shape for EVERY crash class — unhandled AV,
 * bad return address (thunk stack desync), WASM trap — so the host UI and the
 * harness `waitForEvent('fault')` see a single, uniform report. Mirrors the
 * host-side `CrashFault` in App.tsx.
 */
export interface CrashFaultPayload {
    win64?: HarnessReport["win64"];
    /** Human label for the crash class, e.g. "Unhandled access violation". */
    reason: string;
    eip: number;
    faultAddr: number;
    errorCode: number;
    threadId: number | null;
    lastThunk: string;
    regs: { ecx: number; ebx: number; esp: number; ebp: number; esi: number; edi: number } | null;
    /** Alias of lastThunks — kept for older readers of process_exit.fault. */
    recentCalls: string[];
    gameEsp: number;
    stackDump: number[];
    // --- harness.report() fields (via buildHarnessReport) + crash-only extras below ---
    cpu?: HarnessReport["cpu"];
    backtrace?: HarnessReport["backtrace"];
    lastThunks?: HarnessReport["lastThunks"];
    stubs?: HarnessReport["stubs"];
    getProcMisses?: HarnessReport["getProcMisses"];
    silentStubs?: HarnessReport["silentStubs"];
    recentGetProc?: HarnessReport["recentGetProc"];
    faults?: HarnessReport["faults"];
    /** Recent C++ exceptions (decoded type/message + caught/unhandled outcome). An
     *  `unhandled` entry is the usual root of an MSVC/UE "Runtime Error! terminate". */
    cxxExceptions?: HarnessReport["cxxExceptions"];
    /** @deprecated Use faults — same data, kept for older host builds. */
    recentFaults?: Array<{ eip: number; faultAddr: number; lastThunk: string; threadId: number | null; kind: string }>;
    kernelHandles?: HarnessReport["kernelHandles"];
    threads?: HarnessReport["threads"];
    /** Scheduler/async-restore state captured at fatal time. */
    schedulerDetail?: string | null;
    /** Recent async restore / scheduler events, newest last. */
    asyncRestoreTrace?: string[];
    /** Recent WinAPI calls made by the CRASHING thread (oldest..newest), each tagged
     *  with ESP + [esp]. Isolated from a busy peer thread that floods the global ring;
     *  reveals a wild/corrupt ESP directly. */
    crashThreadCalls?: string[];
    /** True for a process-fatal crash; absent for a per-thread fault the process survived. */
    fatal?: boolean;
    /** Set when the crashing thread entered a thunk with ESP outside its stack
     *  (stack/control-flow corruption tripwire). */
    wildEsp?: string | null;
    /** Set when the crashing thread entered a thunk with EBP that is neither in the thread stack,
     *  the synthetic thunk/vtable band, nor committed-writable memory (frame-pointer corruption
     *  tripwire — a mis-popped saved-EBP landing in unmapped/RO guest memory; the Re-Volt wedge). */
    wildEbp?: string | null;
    /** Set when an async-restore found v86 had executed a stub RET N that disagreed with the
     *  recorded cleanup (the wrong/double-RET-N corruption vector — names the offending thunk). */
    asyncRetMismatch?: string | null;
    /** Escape forensics (bootloader/stack escape only): RET-shape suspect slot, SEH-window
     *  cross-reference, guard-violation cross-reference. A MATCH line names the culprit. */
    escapeAnalysis?: string[];
    /** Parked-stack write-guard violations (newest last) — JS machinery caught writing a
     *  parked thread's LIVE stack range, with the JS stack at write time (plant-time
     *  tripwire for the 0x7c07 corruption class). */
    stackGuardViolations?: string[];
    /** Recent SEH catch dispatches (newest last): catch target, frame EBP, continuation
     *  ESP (+fallback flag), and the descent window each trampoline executed in. */
    sehDispatchTrace?: string[];
}

/** Guest cursor shape forwarded to the host (RGBA pixels + hotspot). */
export interface HostCursorImage {
    width: number;
    height: number;
    pixels: Uint8Array;
    hotspotX: number;
    hotspotY: number;
}

/**
 * A run of bytes a launcher wrote into a child it had created SUSPENDED, to be replayed
 * into the image once the restart has mapped it. `data` is base64 because this crosses the
 * page reload through sessionStorage.
 */
export interface GuestImagePatch {
    address: number;
    data: string;
}

/** One module's static-TLS (`__declspec(thread)`) template, as the PE TLS directory declares it. */
export interface ImplicitTlsEntry {
    tlsIndex: number;
    templateStart: number;  // guest VA of template data
    templateSize: number;
    zeroFillSize: number;
    moduleName: string;
}

/** A rectangle of the virtual screen, in screen coordinates. */
export interface HostView { x: number; y: number; width: number; height: number }

export class System {
    private static instance: System;
    public process: Process | null = null;
    /** @refuse(AMD64 CPU and GPU state have no i386 savestate representation) */
    readonly guests = new GuestSessions<NonNullable<HarnessReport["win64"]>>({
        currentThreadId: () => this.scheduler?.getCurrentThreadId() ?? 0,
        pause: () => this.i386Controls?.pause(),
        resume: () => this.i386Controls?.resume(),
    });
    i386Controls?: { pause(): void; resume(): void };

    // Subsystems
    public windowManager: WindowManager;
    public gdiContext: GDIContext;
    public ddrawContext: DDrawContext | null = null;
    public inputManager: InputManager;
    public services: RuntimeServices;
    public videoRouting: VideoRoutingService;
    public fileSystem: VirtualFileSystem;
    public registry: RegistryStore;
    public resourceProvider: SystemResourceProvider;
    public comResourceManager: ComResourceManager;
    public apiRegistry: APIRegistry;
    public scheduler: Scheduler;
    public profiler: Profiler = profiler;
    public isExiting: boolean = false;
    /** How this process ended, recorded at the exit notification while the exit-time
     *  report is still the one taken before teardown. Null while the process runs. */
    public lastExit: { exitCode: number | null; crashed: boolean; atMs: number; report: unknown } | null = null;
    /** A launcher's re-exec is scheduled: the image is being RESTARTED, so its exit
     *  must not surface as "the game exited" (see postProcessExitWhenDurable). */
    public isReExecPending: boolean = false;
    public isCleaningUp: boolean = false;  // Set when game is in cleanup mode
    public isPaused: boolean = false;  // Set when emulator is paused

    private _releaseCount: number = 0;
    private _releaseResetTimeout: any = null;
    /** Set once reportGuestCrash has fired — drops storming traps after teardown. */
    private _crashReported: boolean = false;

    // GPU Resource Manager for deferred destruction of GPU textures
    // Prevents race condition where textures are destroyed before GPU finishes reading them
    public gpuResourceManager: GpuResourceManager | null = null;

    setGuestPaused(paused: boolean): void {
        // Charge the interval under its old state, including the final interval before a pause.
        if (!this.guests.amd64) this.scheduler?.accumThreadCpu();
        this.isPaused = paused;
    }

    /**
     * Called when a COM object is released. Tracks release frequency to detect cleanup mode.
     */
    trackComRelease(): void {
        this._releaseCount++;

        // If we see multiple releases in quick succession, enter cleanup mode
        // Increased threshold to 15 to avoid false positives during scene transitions (e.g. in Re-Volt)
        if (this._releaseCount >= 15) {
            if (!this.isCleaningUp) {
                Logger.log(LogCategory.SYSTEM, 'Detected cleanup mode - massive COM release');
                this.isCleaningUp = true;

                // Don't set isExiting/gracefulStop immediately here.
                // Let the app continue if it's just a scene transition.
                // We only log it for now to see if it's a real shutdown.
            }
        }

        // Telemetry: log CPU state during cleanup mode for diagnostics
        if (this.process?.v86) {
            try {
                const cpu = this.process.v86.cpu || (this.process.v86.v86 && this.process.v86.v86.cpu);
                if (cpu) {
                    const csValue = cpu.sreg?.[1];
                    const eipValue = cpu.instruction_pointer?.[0];
                    const csHex = typeof csValue === "number" ? `0x${csValue.toString(16)}` : String(csValue ?? "unknown");
                    const eipHex = typeof eipValue === "number" ? `0x${eipValue.toString(16)}` : String(eipValue ?? "unknown");

                    if (this.isCleaningUp) {
                        Logger.verbose(LogCategory.SYSTEM,
                            `Cleanup mode telemetry: release_count=${this._releaseCount}, CS=${csHex}, EIP=${eipHex}`);
                    }

                    // Safety stop: if CS becomes invalid, stop immediately to avoid v86 panic
                    if (!this.isExiting && (csValue === 0 || csValue === null || csValue === undefined)) {
                        Logger.warn(LogCategory.SYSTEM,
                            `Detected invalid CS (${csHex}) during COM release, stopping emulator`);
                        this.isCleaningUp = true;
                        this.isExiting = true;
                        this.gracefulStop();
                        return;
                    }
                }
            } catch (e) {
                // Ignore telemetry errors
            }
        }

        // Reset counter after a short delay
        if (this._releaseResetTimeout) {
            clearTimeout(this._releaseResetTimeout);
        }
        this._releaseResetTimeout = setTimeout(() => {
            this._releaseCount = 0;
        }, 100);
    }

    /**
     * Gracefully stop the emulator
     * Atomic CPU state modification to prevent race conditions during shutdown
     */
    private gracefulStop(): void {
        const proc = this.process;
        if (!proc?.v86) return;

        const cpu = proc.v86.cpu || (proc.v86.v86 && proc.v86.v86.cpu);
        const mem8 = proc.v86.mem8 || (proc.v86.v86 && proc.v86.v86.cpu.mem8);

        if (!cpu || !mem8) {
            Logger.warn(LogCategory.SYSTEM, 'Cannot gracefully stop: CPU or memory not available');
            try {
                proc.v86.stop();
            } catch (e) {
                // Ignore errors during stop
            }
            return;
        }

        try {
            // Atomic CPU state modification for safe shutdown
            // First, disable interrupts if possible to stop further async triggers
            if (cpu.flags !== undefined) {
                cpu.flags[0] &= ~0x200; // Clear IF (Interrupt Flag)
            }

            // Step 1: Ensure CS selector is valid (prevents IRET panic)
            // If it's already null, the panic is imminent, so we MUST fix it now
            const currentCS = cpu.sreg?.[1] ?? 0;
            if (currentCS === 0) {
                if (cpu.sreg) cpu.sreg[1] = 0x08;
            }

            // Step 2: Set is_jumping flag to prevent v86 from executing next instruction in old flow
            if (cpu.is_jumping !== undefined) {
                cpu.is_jumping = true;
            }

            // Step 3: Hard-wire EIP to a known safe halt location
            // We use a dedicated high-memory address for the halt loop
            const haltAddr = 0x01F80020;
            mem8[haltAddr] = 0xEB; // JMP rel8
            mem8[haltAddr + 1] = 0xFE; // -2 (jump to self)

            const csBase = (cpu.get_seg_base && cpu.get_seg_base(1)) || 0;
            cpu.instruction_pointer[0] = (csBase + haltAddr) >>> 0;

            Logger.log(LogCategory.SYSTEM, `CPU Halted: CS=0x${(cpu.sreg?.[1] ?? 0).toString(16)}, EIP=0x${cpu.instruction_pointer[0].toString(16)}`);
        } catch (e) {
            Logger.warn(LogCategory.SYSTEM, `Error during CPU halt: ${e}`);
        }

        // Force stop v86 loop
        try {
            proc.v86.stop();
        } catch (e) {
            // Ignore stop errors
        }
    }
    public executableName: string = "app.exe";  // Name of the main executable (from manifest)
    public executablePath: string = "C:\\app.exe";  // Full VFS path to the executable
    public executableArgs: string = "";  // Command-line arguments from manifest
    public executableCommandLine: string | null = null;

    /**
     * Installed by the worker: restart the guest process with a new command line.
     *
     * Returns whether the restart was ACCEPTED. The worker refuses when it has no replayable
     * bundle payload and when a re-exec is already scheduled, and a refusal must reach the
     * caller: ShellExecute answering "launched" for a child that will never exist makes the
     * launcher exit and the app simply vanish. `void` is read as acceptance only so a host
     * that has not been updated keeps working.
     */
    public onReExecRequest: ((commandLine: string, imagePath?: string, imagePatches?: GuestImagePatch[]) => boolean | void) | null = null;

    /**
     * True when `file` (optionally relative to `directory`) names the image THIS process
     * was started from.
     *
     * A process launching its own image is a re-exec, not a child: the launcher hands the
     * new command line over and exits. Single-process HLE cannot spawn a child, but it CAN
     * reproduce a re-exec exactly — restart with those arguments. Common in front-end
     * launchers that pick a map/save/renderer and relaunch (UE1's Game.exe re-running
     * itself as `Game.exe <map> -SAVESLOT=n`).
     */
    public isSelfImage(file: string, directory: string = ""): boolean {
        const target = this.resolveImagePath(file, directory);
        if (!target) return false;
        return target.toLowerCase() === this.executablePath.trim().replace(/\//g, "\\").toLowerCase();
    }

    /**
     * `file` (optionally relative to `directory`) as a full VFS path, resolved the way
     * CreateProcess/ShellExecute resolve it: an absolute path as given, otherwise against
     * the stated working directory, otherwise against the image's own directory.
     */
    public resolveImagePath(file: string, directory: string = ""): string {
        const clean = (s: string): string => s.trim().replace(/^"+|"+$/g, "").replace(/\//g, "\\");
        let target = clean(file);
        if (!target) return "";
        if (!/^[a-z]:\\/i.test(target)) {
            const self = clean(this.executablePath);
            const base = clean(directory) || self.slice(0, self.lastIndexOf("\\") + 1);
            target = (base.endsWith("\\") ? base : base + "\\") + target.replace(/^\\+/, "");
        }
        // Collapse "." / ".." and doubled separators the way Win32 canonicalizes a path
        // before it opens the image. A launcher naming its child ".\setup.exe" is ordinary
        // (Mafia's does), and an uncollapsed "C:\.\setup.exe" matches neither the running
        // image nor a bundle entry — so the launch silently falls back to the manifest
        // entrypoint, which for a self-launching game is the launcher again, forever.
        const drive = /^[a-z]:/i.test(target) ? target.slice(0, 2) : "";
        const parts: string[] = [];
        for (const seg of target.slice(drive.length).split("\\")) {
            if (!seg || seg === ".") continue;
            if (seg === "..") parts.pop();
            else parts.push(seg);
        }
        return `${drive}\\${parts.join("\\")}`;
    }

    /**
     * Ask the worker to restart with `commandLine`, running `imagePath` instead of the
     * current image when given. False if unsupported or refused.
     *
     * One process hosts one image, so a launcher starting the GAME is served the same way
     * a launcher relaunching ITSELF is: restart, mounting the same bundle, with the new
     * image as the entry point. The parent does not survive — which is what a launcher
     * that exits right after CreateProcess does anyway, and the only single-process
     * reading of "run this instead" available to us.
     *
     * `imagePatches` carry what the launcher wrote into the child while it was suspended —
     * for the encrypt-on-disk launchers that is the decrypted code itself, so the restart
     * has to replay it or the new process runs ciphertext.
     */
    public requestReExec(commandLine: string, imagePath?: string, imagePatches?: GuestImagePatch[]): boolean {
        if (!this.onReExecRequest) return false;
        const accepted = this.onReExecRequest(commandLine, imagePath, imagePatches) !== false;
        if (!accepted) {
            Logger.warn(LogCategory.SYSTEM,
                `Re-exec refused by the host for "${imagePath ?? this.executablePath}" "${commandLine}"`);
        }
        return accepted;
    }

    /**
     * Implicit TLS entries from PE modules using __declspec(thread).
     * Each entry records the TLS index and template data location so that
     * new threads (CreateThread) can initialize their own TLS data copies.
     */
    public implicitTlsEntries: ImplicitTlsEntry[] = [];
    private hostResize: ((view: HostView) => void) | null = null;
    private hostCursorVisibility: ((visible: boolean) => void) | null = null;
    private hostCursorVisibleState: boolean | null = null;
    private hostCursorImage: ((image: HostCursorImage | null) => void) | null = null;
    private hostCursorPosition: ((pos: { x: number; y: number } | null) => void) | null = null;
    private hostCursorPositionState: string | null = null;
    private hostCursorWarpMode: ((active: boolean) => void) | null = null;
    private hostCursorWarpModeState = false;
    private hostCursorClipSignal: ((active: boolean, rect: PointerClipRect | null) => void) | null = null;
    private hostCursorClipSignalState: string | null = null;
    private hostMouseCapture: ((capture: boolean) => void) | null = null;
    private hostMouseCaptureState: boolean | null = null;
    private hostWindowTitle: ((title: string, visible: boolean) => void) | null = null;

    private constructor() {
        this.windowManager = new WindowManager();
        this.gdiContext = new GDIContext();
        this.inputManager = new InputManager(this.windowManager, () => this.guests.active.currentThreadId());
        this.windowManager.setKeyStateCallback((packed, threadId) => {
            this.inputManager.applyMessageKeyState(packed, threadId || this.guests.active.currentThreadId());
        });
        this.services = new RuntimeServices();
        this.videoRouting = new VideoRoutingService(this.services.render);
        this.fileSystem = new VirtualFileSystem();
        this.registry = new RegistryStore();
        this.resourceProvider = SystemResourceProvider.getInstance();
        this.comResourceManager = new ComResourceManager();
        this.apiRegistry = APIRegistry.getInstance();
        this.scheduler = new Scheduler({ enabled: true });
        this.windowManager.setQuitSource({
            pending: (threadId) => {
                if (this.guests.amd64) return this.guests.amd64.quit.pending(threadId);
                // Optional call: test fixtures install a partial scheduler without getQuitState.
                const quit = this.scheduler.getQuitState?.(threadId);
                return quit?.posted ? { exitCode: quit.exitCode } : null;
            },
            consume: (threadId) => {
                if (this.guests.amd64) this.guests.amd64.quit.consume(threadId);
                else this.scheduler.clearQuitFlag(threadId);
            },
        });
        this.registerSessionState();
    }

    /** Per-session stores that System.reset() walks (see session-state.ts), in reset order. */
    private registerSessionState(): void {
        const add = (id: string, phase: 'game-switch' | 'subsystems', reset: () => void) =>
            sessionState.register({ id, phase, reset });
        add('time', 'game-switch', () => TimeService.getInstance().resetForGameSwitch());
        add('video-engine', 'game-switch', () => videoEngine.closeAll());
        add('lib-hle', 'game-switch', () => libHleManager.resetOnGameSwitch());
        add('hooks', 'game-switch', () => hookRegistry.reset());
        add('debug-output', 'game-switch', () => debugOutputRing.clear());
        // Flush deferred destroys (return-to-pool), then wipe the pool — sizes/formats
        // from game A must not be handed to game B. clear() alone would drop the pending
        // queue without destroying those textures.
        add('gpu-resources', 'game-switch', () => {
            this.gpuResourceManager?.flushPendingDestruction();
            this.gpuResourceManager?.clear();
        });
        add('hypercall-tables', 'game-switch', () => {
            hypercallDataManager.resetDispatchTable();
            hypercallDataManager.resetThreadSuspendTable();
        });
        // PE-loader TLS templates are guest VAs that die with Process.reset().
        add('implicit-tls', 'game-switch', () => { this.implicitTlsEntries = []; });

        add('load-diagnostics', 'subsystems', () => loadDiagnostics.reset());
        add('crt-binding', 'subsystems', () => processCrtBinding.reset());
        add('dll-choices', 'subsystems', () => dllChoices.reset());
        add('window-manager', 'subsystems', () => this.windowManager.reset());
        add('gdi', 'subsystems', () => this.gdiContext.reset());
        add('input', 'subsystems', () => this.inputManager.reset());
        add('services', 'subsystems', () => this.services.reset());
        add('video-routing', 'subsystems', () => this.videoRouting.reset());
        add('com-resources', 'subsystems', () => this.comResourceManager.reset());
        add('scheduler', 'subsystems', () => this.scheduler.reset());
        add('memory-watch', 'subsystems', () => memoryWatch.reset());
        // Surfaces are gone after Process.reset, so their leases are stale.
        add('leases', 'subsystems', () => leaseRegistry.reset());
        add('memory-events', 'subsystems', () => memoryEventBuffer.reset());
        // In-flight exceptions and active-catch records are keyed by TEB.
        add('seh-dispatch', 'subsystems', () => resetSehDispatchState());
        // Named mutex/event/semaphore refcounts: a fresh run must not resolve the previous game's names.
        add('named-objects', 'subsystems', () => namedObjects.reset());
        add('profiler', 'subsystems', () => profiler.reset());
        add('frame-profiler', 'subsystems', () => frameProfiler.reset());
        // The parent's STARTUPINFO and the child's copies of its strings are addresses in
        // this image; the next game must not inherit either.
        add('process-startup-info', 'subsystems', () => resetProcessStartupInfo());
    }

    /**
     * A failed per-session reset is the cross-game leak the registry exists to prevent, so it
     * is logged as an error and collected for the caller of reset(); the remaining entries
     * still run, as the module reset() loop does.
     */
    private resetSessionPhase(phase: 'game-switch' | 'subsystems', failures: SessionResetFailure[]): void {
        for (const failure of sessionState.resetPhase(phase)) {
            Logger.error(LogCategory.SYSTEM, `Failed to reset session state "${failure.id}": ${failure.error}`);
            failures.push(failure);
        }
    }

    static getInstance(): System {
        if (!System.instance) {
            System.instance = new System();
            (globalThis as any).System = System;
            (globalThis as any).instance = System.instance; // For debugging
        }
        return System.instance;
    }

    initialize(process: Process): void {
        this.process = process;
        hypercallDataManager.setNonqueuedMessageProbe(() => hasApartmentCalls(this.process) || hasSentMessages());
        this.scheduler.initialize(process);
        this.videoRouting.reset();

        // Wire scheduler ↔ dispatcher callbacks (one-way: scheduler invokes dispatcher)
        const dispatcher = process.dispatcher;
        this.scheduler.onThreadSwitchCallback = (oldId, newId) => {
            dispatcher.onThreadSwitch(oldId, newId);
        };
        this.scheduler.onPollAsyncRestores = (cpu, source) => {
            return dispatcher.tryApplyPendingAsyncRestoreAtSafePoint(cpu, source);
        };
        this.scheduler.onHasPendingAsyncRestores = () => {
            return dispatcher.hasPendingAsyncRestores();
        };
        this.scheduler.onThreadTerminated = tid => {
            dispatcher.discardSehContextsFor(tid);
            disconnectApartment(this.process, tid);
            comApartments.leaveThread(tid);
            if (!this.isExiting) this.windowManager.threadEnded(tid);
        };
        this.scheduler.onHasMessageWaiters = () => this.windowManager.hasWaiters() || hasWaitingModalPump();
        this.scheduler.onThreadOwnsSuspendedFrame = (threadId) => {
            return dispatcher.threadOwnsSuspendedFrame(threadId);
        };
        this.scheduler.onUnhandledGuestFault = (threadId, eip) => {
            // Faithful: an unhandled exception on the main thread terminates the
            // PROCESS (not an infinite one-thread spin that freezes the whole
            // emulator). The fault handler already populated faultRecorder;
            // reportGuestCrash merges it in.
            this.reportGuestCrash({ reason: unhandledFaultReason(faultRecorder.last()), eip, threadId });
        };

        Logger.log(LogCategory.SYSTEM, 'System initialized');
    }

    /**
     * Build a harness-grade diagnostic snapshot while guest state is still live.
     * Used by both crash teardown and clean ExitProcess.
     */
    buildProcessExitReport(exitCode: number): CrashFaultPayload {
        const cpu = serializeCpu() as CrashFaultPayload["cpu"];
        const esp = (cpu?.regs?.esp ?? 0) >>> 0;
        const eip = (cpu?.eip ?? 0) >>> 0;
        let threadId: number | null = null;
        try {
            threadId = (this.scheduler as { getCurrentThreadId?: () => number })?.getCurrentThreadId?.() ?? null;
        } catch { /* */ }

        const fault: CrashFaultPayload = {
            reason: `ExitProcess(code=${exitCode >>> 0})`,
            eip,
            faultAddr: 0,
            errorCode: exitCode >>> 0,
            threadId,
            lastThunk: "",
            regs: null,
            recentCalls: [],
            gameEsp: esp,
            stackDump: [],
        };
        this.enrichFaultReport(fault);
        return fault;
    }

    /** The network goodbye is a courtesy and is given up on; the guest's writes are not. */
    private static readonly EXIT_NETWORK_BUDGET_MS = 3000;
    private exitNotified = false;
    public onProcessExit: ((payload: Record<string, unknown>) => void) | null = null;
    /** Set for the life of the CPU. The host hears of the crash once this is through, with what it added to the notice. */
    onCrash: ((notice: Record<string, unknown>) => Promise<void>) | null = null;
    private crashHandled: Promise<unknown> | undefined;
    private static readonly CRASH_HANDLER_BUDGET_MS = 1000;

    /**
     * THE single process-exit notification. `process_exit` is the host's cue that the
     * tab may be torn down, so it must not be posted while the guest's last writes are
     * still buffered: the overlay's OPFS commit is DEBOUNCED, and a reload or a close
     * inside that window drops whatever has not landed. The loss is per written RANGE,
     * not a truncation, so a settings file saved on the way out comes back with a hole
     * in it — and a config whose first byte is NUL reads as empty to the app that wrote
     * it, which is exactly how "the game saved my settings and lost them" happens.
     *
     * The registry is the other half of that state and is debounced the same way, so it
     * drains here too — a launcher that writes its config and exits is the common case,
     * not the corner one.
     *
     * Idempotent: a process exits once, however many exit paths report it.
     */
    private brokerExit: Record<string, unknown> | null = null;

    releaseChildSessionBroker(): void {
        if (!this.brokerExit || hasChildSession()) return;
        const payload = this.brokerExit;
        this.brokerExit = null;
        this.exitNotified = false;
        this.postProcessExitWhenDurable(payload);
    }

    postProcessExitWhenDurable(payload: Record<string, unknown>): void {
        if (this.exitNotified) return;
        this.exitNotified = true;
        if (!this.lastExit) {
            const crashed = payload.crashed === true;
            this.lastExit = {
                exitCode: typeof payload.exitCode === 'number' ? payload.exitCode >>> 0 : null,
                crashed, atMs: performance.now(), report: payload.fault ?? null,
            };
            // Synchronous, before the durability barrier: a harness wait parked on this
            // guest ends now, not when the host's process_exit arrives.
            if (!this.isReExecPending) {
                try { harnessBus.emit('guestExit', { exitCode: this.lastExit.exitCode, crashed }); } catch { /* */ }
            }
        }
        resetMessageBoxes();
        // The exit code travels with the death notice: a process holding an inherited handle
        // to this one reads it from GetExitCodeProcess without asking anybody.
        finishProcessIpcLifetime(typeof payload.exitCode === 'number' ? payload.exitCode : undefined);
        const exitingProcess = this.process, generation = exitingProcess?.resetGeneration;
        const session = this.guests.generation;
        const currentLifetime = () => this.guests.generation === session &&
            this.process === exitingProcess && this.process?.resetGeneration === generation;
        const cleanFiles = () => currentLifetime() ? this.cleanupProcessFilesQuietly() : undefined;
        const networkFinished = Promise.resolve().then(() => {
            if (currentLifetime()) return finishProcessNetworkLifetime();
        }).catch(error => Logger.warn(LogCategory.SYSTEM, `process exit: network drain failed: ${error}`));
        if (hasChildSession()) {
            this.brokerExit = payload;
            // Guest threads have exited; this worker still owns the live child's VFS.
            // The child reports its own final exit over the page's foreground port.
            const notifyParent = this.onProcessExit;
            void Promise.all([stopChildProcesses(true).then(cleanFiles), networkFinished])
                .then(() => currentLifetime() ? this.drainDurableState() : undefined)
                .then(() => { if (currentLifetime()) notifyParent?.({ ...payload, broker: true }); })
                .catch(error => Logger.warn(LogCategory.SYSTEM, `parent exit flush failed: ${error}`));
            return;
        }
        const childrenStopped = stopChildProcesses();
        if (this.onProcessExit) {
            const onExit = this.onProcessExit;
            void Promise.all([childrenStopped.then(cleanFiles), networkFinished])
                .then(() => this.crashHandled)
                .then(() => { if (currentLifetime()) onExit(payload); });
            return;
        }
        // A launcher exiting into its own re-exec is a restart, not an exit — but the
        // page reload that serves it is exactly the teardown that drops buffered
        // writes, so the barrier still runs; only the host dialog is suppressed.
        const notifyHost = !this.isReExecPending;
        const post = (loss: { unsavedFiles?: string[]; flushStalled?: boolean }): void => {
            if (!notifyHost || !currentLifetime()) return;
            try {
                (self as unknown as { postMessage: (m: unknown) => void })
                    .postMessage({ type: "process_exit", ...payload, ...loss });
            } catch { /* not in a worker context (tests) — ignore */ }
        };
        void Promise.all([
            this.settleDurableState('process exit', childrenStopped.then(cleanFiles), currentLifetime),
            settleWithin(networkFinished, System.EXIT_NETWORK_BUDGET_MS),
            this.crashHandled,
        ]).then(([loss]) => post(loss));
    }

    async settleDurableState(what: string, before: Promise<unknown>, current?: () => boolean): Promise<{ unsavedFiles?: string[]; flushStalled?: boolean }> {
        const fs = this.fileSystem;
        const progress = () => fs.overlayWriteProgress();
        if (await settleWhileMoving(before, progress))
            Logger.warn(LogCategory.SYSTEM, `${what}: process cleanup stopped making progress — saving what is here`);
        if (current && !current()) return {};
        const drained = this.drainDurableState()
            .catch(e => Logger.warn(LogCategory.SYSTEM, `${what}: flushAll failed: ${e}`));
        const flushStalled = await settleWhileMoving(drained, progress);
        if (current && !current()) return {};
        const unsavedFiles = fs.unsavedOverlayFiles();
        if (!flushStalled && !unsavedFiles.length) return {};
        Logger.error(LogCategory.SYSTEM, `${what}: ${flushStalled ? 'flushAll stopped making progress' : 'OPFS refused writes'} — ` +
            `${unsavedFiles.length} file(s) not saved: ${unsavedFiles.slice(0, 20).join(', ')}`);
        return { unsavedFiles, ...(flushStalled ? { flushStalled } : {}) };
    }

    /** Everything the guest wrote that is still only in memory: the overlay's debounced
     *  OPFS commits and the registry's debounced container write. */
    async drainDurableState(): Promise<void> {
        await Promise.all([
            this.fileSystem.flushAll(),
            this.registry.flush().catch((e) =>
                Logger.warn(LogCategory.SYSTEM, `process exit: registry flush failed: ${e}`)),
        ]);
    }

    /** Exit-time file cleanup is logged if it fails and never blocks the durable drain or the host notification. */
    private cleanupProcessFilesQuietly(): Promise<void> {
        return this.cleanupProcessFiles().catch(error =>
            Logger.warn(LogCategory.SYSTEM, `process exit: file cleanup failed: ${error}`));
    }

    async cleanupProcessFiles(): Promise<void> {
        if (this.guests.amd64) return this.guests.amd64.drainFiles();
        const modules = this.process?.modules;
        if (!modules) return;
        // DLL aliases may refer to one module object. Invoke its lifecycle once.
        await Promise.all(Array.from(new Set(modules.values()), module => module.cleanupProcessFiles?.()));
    }

    /**
     * THE single crash funnel. Every fatal guest-side crash class — unhandled AV
     * (#PF), bad return address (thunk stack desync), WASM hard trap (OOB) —
     * routes here so there is exactly ONE place that: builds the uniform fault
     * report (merging the live faultRecorder breadcrumbs under the caller's
     * explicit fields), tears the process down cleanly (flush VFS, terminate all
     * threads, stop v86), tells the host to show the crash dialog with a
     * copyable report, and folds the same payload onto the harness bus so
     * `waitForEvent('fault')` resolves for ALL crash classes.
     *
     * Idempotent: the first caller wins; storming traps after teardown are dropped.
     */
    reportGuestCrash(opts: {
        reason: string;
        eip: number;
        threadId?: number | null;
        /** Explicit fields override the faultRecorder breadcrumbs (used when there
         *  was no #PF, e.g. a bad return address or a WASM trap). */
        fault?: Partial<CrashFaultPayload>;
    }): void {
        if (this._crashReported) return;
        this._crashReported = true;

        const rec = this.guests.amd64 ? null : faultRecorder.last();
        const ov = opts.fault ?? {};
        const fault: CrashFaultPayload = {
            reason: opts.reason,
            eip: (opts.eip >>> 0),
            faultAddr: (ov.faultAddr ?? rec?.faultAddr ?? 0) >>> 0,
            errorCode: (ov.errorCode ?? rec?.errorCode ?? 0) >>> 0,
            threadId: opts.threadId ?? rec?.threadId ?? null,
            lastThunk: ov.lastThunk ?? rec?.lastThunk ?? "",
            regs: ov.regs ?? rec?.regs ?? null,
            recentCalls: ov.recentCalls ?? rec?.recentCalls ?? [],
            gameEsp: (ov.gameEsp ?? rec?.gameEsp ?? 0) >>> 0,
            stackDump: ov.stackDump ?? rec?.stackDump ?? [],
            escapeAnalysis: ov.escapeAnalysis,
        };

        this.enrichFaultReport(fault);

        // Outlives the teardown below so harness.report() can still name the cause
        // even when the crash predates any guest execution (e.g. PE link failure).
        loadDiagnostics.noteFailure({
            reason: fault.reason,
            eip: fault.eip,
            faultAddr: fault.faultAddr,
            threadId: fault.threadId,
            lastThunk: fault.lastThunk,
        });

        const location = fault.win64 ? `RIP=${fault.win64.rip} addr=${fault.win64.faultAddress ?? "?"}`
            : `EIP=0x${fault.eip.toString(16)} addr=0x${fault.faultAddr.toString(16)}`;
        Logger.error(LogCategory.SYSTEM,
            `Process crash: ${fault.reason} — ${location} thread=T${fault.threadId ?? "?"} ` +
            `lastThunk=${fault.lastThunk || "unknown"}`);

        this.isExiting = true;
        if (this.guests.amd64) this.guests.amd64.dispose();
        else {
            this.scheduler.terminateAllThreads(0xC0000005); // STATUS_ACCESS_VIOLATION
            try { this.process?.v86?.stop?.(); } catch { /* best-effort */ }
        }

        // Host UI: full fault record → "The game crashed" dialog + copyable report.
        // Gated on the durability barrier: a game that crashes after writing its save
        // deserves the same guarantee as one that exits cleanly.
        const notice: Record<string, unknown> = { exitCode: 0xC0000005, crashed: true, fault };
        if (this.onCrash) this.crashHandled = settleWithin(this.onCrash(notice), System.CRASH_HANDLER_BUDGET_MS);
        this.postProcessExitWhenDurable(notice);

        // Harness: one event for every crash class, not just #PF AVs. `fatal`
        // separates this from reportGuestThreadFault, whose process keeps running —
        // only the fatal one may abort a script's waits.
        try { harnessBus.emit('fault', { ...fault, fatal: true }); } catch { /* */ }
    }

    /**
     * Non-fatal sibling of reportGuestCrash: an unhandled #GP/#UD on a WORKER
     * thread terminated that thread but the process keeps running. Emits the same
     * fault-grade payload on the harness bus (so `waitForEvent('fault')` and
     * `faults()` see it) WITHOUT tearing the process down or notifying the host.
     */
    reportGuestThreadFault(opts: {
        reason: string;
        eip: number;
        threadId: number | null;
        exceptionCode: number;
    }): void {
        const rec = faultRecorder.last();
        const fault: CrashFaultPayload = {
            reason: opts.reason,
            eip: opts.eip >>> 0,
            faultAddr: (rec?.faultAddr ?? 0) >>> 0,
            errorCode: opts.exceptionCode >>> 0,
            threadId: opts.threadId ?? rec?.threadId ?? null,
            lastThunk: rec?.lastThunk ?? "",
            regs: rec?.regs ?? null,
            recentCalls: rec?.recentCalls ?? [],
            gameEsp: (rec?.gameEsp ?? 0) >>> 0,
            stackDump: rec?.stackDump ?? [],
        };
        this.enrichFaultReport(fault);

        Logger.error(LogCategory.SYSTEM,
            `Thread fault (survivable): ${fault.reason} — EIP=0x${fault.eip.toString(16)} ` +
            `status=0x${fault.errorCode.toString(16)} thread=T${fault.threadId ?? "?"} ` +
            `lastThunk=${fault.lastThunk || "unknown"}`);

        try { harnessBus.emit('fault', fault); } catch { /* */ }
    }

    /** Harness-grade enrichment while guest state is still live. */
    private enrichFaultReport(fault: CrashFaultPayload): void {
        try {
            const report = buildHarnessReport(fault.gameEsp || undefined);
            if (report.win64) {
                fault.win64 = report.win64;
                fault.threadId ??= report.win64.tid;
                fault.lastThunks = fault.recentCalls = report.win64.lastThunks;
                fault.lastThunk = report.win64.lastThunks.at(-1) ?? fault.lastThunk;
                return;
            }

            if (report.cpu) {
                fault.cpu = report.cpu;
                if (!fault.regs && report.cpu.regs) {
                    const r = report.cpu.regs as { ecx: number; ebx: number; esp: number; ebp: number; esi: number; edi: number };
                    fault.regs = { ecx: r.ecx, ebx: r.ebx, esp: r.esp, ebp: r.ebp, esi: r.esi, edi: r.edi };
                }
            }
            fault.backtrace = report.backtrace;
            fault.lastThunks = report.lastThunks;
            fault.recentCalls = report.lastThunks;
            if (!fault.lastThunk && report.lastThunk) fault.lastThunk = report.lastThunk;
            fault.stubs = report.stubs;
            fault.getProcMisses = report.getProcMisses;
            fault.silentStubs = report.silentStubs;
            fault.recentGetProc = report.recentGetProc;
            fault.faults = report.faults;
            fault.cxxExceptions = report.cxxExceptions;
            fault.kernelHandles = report.kernelHandles;
            fault.threads = report.threads;
            fault.stackGuardViolations = report.stackGuardViolations;
            fault.sehDispatchTrace = report.sehDispatchTrace;

            const dispatcher = this.process?.dispatcher as {
                getLastWinApiCallsForThread?: (threadId: number, count?: number) => string[];
                getLastWildEspNote?: () => string | null;
                getLastWildEbpNote?: () => string | null;
                getLastAsyncRetMismatchNote?: () => string | null;
            } | undefined;

            const sched = this.scheduler as {
                getDetailedThreadInfo?: () => string;
                getAsyncRestoreTrace?: () => string[];
            } | undefined;
            fault.schedulerDetail = sched?.getDetailedThreadInfo?.() ?? null;
            fault.asyncRestoreTrace = sched?.getAsyncRestoreTrace?.().slice(-32) ?? [];

            if (fault.threadId != null && dispatcher?.getLastWinApiCallsForThread) {
                fault.crashThreadCalls = dispatcher.getLastWinApiCallsForThread(fault.threadId, 24);
            }
            fault.wildEsp = dispatcher?.getLastWildEspNote?.() ?? null;
            fault.wildEbp = dispatcher?.getLastWildEbpNote?.() ?? null;
            fault.asyncRetMismatch = dispatcher?.getLastAsyncRetMismatchNote?.() ?? null;
        } catch (e) {
            Logger.warn(LogCategory.SYSTEM, `enrichFaultReport failed (${e instanceof Error ? e.message : String(e)})`);
        }
    }

    setHostResizeCallback(callback: (view: HostView) => void): void {
        this.hostResize = callback;
    }

    /**
     * The guest wants the host surface to be this size. Every mode-setting path funnels
     * through here, so this is also where the EMULATED DISPLAY MODE is published.
     *
     * There is exactly ONE host canvas and it IS the emulated screen, so its size and the
     * emulated display mode cannot legitimately disagree — and when they did, everything
     * that reports the desktop size (GetSystemMetrics(SM_CXSCREEN), EnumDisplaySettings,
     * where a fullscreen window gets placed, and therefore where a click lands) was reading
     * a different number from the one on screen. A D3D9 fullscreen device left the mode at
     * the manifest's, so an 800x600 client sat centred in a 1024x768 desktop and every click
     * was off by the centring offset. Publishing here makes the two agree by construction.
     *
     * `modeSet` is OPT-IN and means "this width/height IS the screen": a real
     * ChangeDisplaySettings / SetDisplayMode / a FULLSCREEN device. It must NOT be passed for
     * a window size or for a WINDOWED backbuffer — those are sizes INSIDE the desktop, and
     * publishing one as the mode makes SM_CXSCREEN/SM_CYSCREEN, EnumDisplaySettings and
     * fullscreen placement report the window as the desktop (and silently rewrites
     * ddrawContext.display without reallocating a single surface).
     */
    requestHostResize(
        width: number,
        height: number,
        opts?: { modeSet?: boolean; bpp?: number; refreshRate?: number },
    ): void {
        if (opts?.modeSet === true && width > 0 && height > 0) {
            const display = this.ddrawContext?.display;
            if (display) {
                display.width = width;
                display.height = height;
                if (opts?.bpp) display.bpp = opts.bpp;
                if (opts?.refreshRate) display.refresh = opts.refreshRate;
            }
            const changed = this.emulatedDisplayMode?.width !== width || this.emulatedDisplayMode?.height !== height;
            this.emulatedDisplayMode = {
                width, height,
                bpp: opts?.bpp ?? this.emulatedDisplayMode?.bpp ?? 0,
                refreshRate: opts?.refreshRate ?? this.emulatedDisplayMode?.refreshRate ?? 0,
            };
            if (changed) {
                Logger.log(LogCategory.SYSTEM,
                    `[DISPLAY-MODE] ${width}x${height}${opts?.bpp ? `x${opts.bpp}` : ""} published as the emulated display mode`);
            }
        }
        if (this.hostViewSelector) this.refreshHostView();
        else this.publishHostView(0, 0, width, height);
    }

    /**
     * The part of the virtual screen the host surface shows, in screen coordinates. The
     * host maps its pointer onto this rectangle and publishes SCREEN coordinates, so a
     * view that does not start at the screen origin needs nothing from the cursor path.
     */
    private hostViewRect: HostView | null = null;
    private hostViewSelector: ((out: HostView) => void) | null = null;
    private readonly hostViewScratch: HostView = { x: 0, y: 0, width: 0, height: 0 };

    get hostView(): HostView | null {
        return this.hostViewRect;
    }

    /** The one rule that derives the view from the windows and the mode (host-view-policy). */
    setHostViewSelector(selector: ((out: HostView) => void) | null): void {
        this.hostViewSelector = selector;
    }

    /** Re-derive the view; publishes only when it changed. */
    refreshHostView(): void {
        const selector = this.hostViewSelector;
        if (!selector) return;
        const v = this.hostViewScratch;
        selector(v);
        const cur = this.hostViewRect;
        if (cur && cur.x === v.x && cur.y === v.y && cur.width === v.width && cur.height === v.height) return;
        if (v.width <= 0 || v.height <= 0) return;
        this.publishHostView(v.x, v.y, v.width, v.height);
    }

    private publishHostView(x: number, y: number, width: number, height: number): void {
        this.hostViewRect = { x, y, width, height };
        if (this.hostResize) this.hostResize(this.hostViewRect);
    }

    /**
     * The published emulated display mode, or null before any mode-set. The authoritative
     * value for anything that must agree on "how big is the screen" — read this rather than
     * a per-subsystem copy. `ddrawContext.display` is kept in step for the DDraw readers.
     */
    public emulatedDisplayMode: { width: number; height: number; bpp: number; refreshRate: number } | null = null;

    setHostCursorVisibilityCallback(callback: (visible: boolean) => void): void {
        this.hostCursorVisibility = callback;
    }

    setHostWindowTitleCallback(callback: (title: string, visible: boolean) => void): void {
        this.hostWindowTitle = callback;
    }

    /** Digits/whitespace stripped — what stays constant while an engine rewrites its FPS. */
    private lastWindowTitleSkeleton: string | null = null;

    /** Single choke point for every top-level title change (CreateWindow, WM_SETTEXT,
     *  SetWindowText). Logged because a whole class of engines reports fatal asserts by
     *  rewriting the frame title — but a title that only differs in its NUMBERS is an FPS
     *  counter, and logging that at every frame is a permanent per-frame line in the
     *  firehose. Those still reach the ring at verbose. */
    notifyWindowTitle(title: string, source = "?", visible = true): void {
        const skeleton = title.replace(/[\d.,:\s]+/g, "");
        if (skeleton !== this.lastWindowTitleSkeleton) {
            this.lastWindowTitleSkeleton = skeleton;
            Logger.log(LogCategory.USER32, `[WINDOW-TITLE] via=${source} ${JSON.stringify(title)}`);
        } else {
            Logger.verbose(LogCategory.USER32, `[WINDOW-TITLE] via=${source} ${JSON.stringify(title)}`);
        }
        if (this.hostWindowTitle) this.hostWindowTitle(title, visible);
    }

    requestHostCursorVisible(visible: boolean): void {
        if (this.hostCursorVisibleState === visible) return;
        this.hostCursorVisibleState = visible;
        if (this.hostCursorVisibility) {
            this.hostCursorVisibility(visible);
        }
    }

    setHostCursorImageCallback(callback: (image: HostCursorImage | null) => void): void {
        this.hostCursorImage = callback;
    }

    setHostCursorWarpModeCallback(callback: (active: boolean) => void): void {
        this.hostCursorWarpMode = callback;
    }

    /** Cursor-warp capture (user32 warp-burst detection) → host pointer-lock intent. */
    requestHostCursorWarpMode(active: boolean): void {
        if (this.hostCursorWarpModeState === active) return;
        this.hostCursorWarpModeState = active;
        if (this.hostCursorWarpMode) {
            this.hostCursorWarpMode(active);
        }
    }

    setHostCursorClipSignalCallback(callback: (active: boolean, rect: PointerClipRect | null) => void): void {
        this.hostCursorClipSignal = callback;
    }

    /**
     * ClipCursor confinement (see core/pointer-policy). We clamp guest-visible positions
     * ourselves, but the HOST pointer is a second, unconfined pointer: without the rect it
     * keeps travelling past the wall and the two diverge by exactly the drift. So the rect
     * travels with the claim, the way Wine hands its driver the rect to grab against.
     */
    requestHostCursorClipSignal(active: boolean, rect: PointerClipRect | null): void {
        const key = active && rect ? `${rect.left},${rect.top},${rect.right},${rect.bottom}` : String(active);
        if (this.hostCursorClipSignalState === key) return;
        this.hostCursorClipSignalState = key;
        this.hostCursorClipSignal?.(active, rect);
    }

    /**
     * Forward the installed cursor's image to the host so it renders the guest's
     * pointer shape (real Windows: the system draws whatever SetCursor installed).
     * Dedup lives with the cursor-state owner (user32 shared-state) — this is
     * pure transport. null = no shape installed.
     */
    requestHostCursorImage(image: HostCursorImage | null): void {
        if (this.hostCursorImage) {
            this.hostCursorImage(image);
        }
    }

    setHostCursorPositionCallback(callback: (pos: { x: number; y: number } | null) => void): void {
        this.hostCursorPosition = callback;
    }

    /**
     * Where the host must draw the pointer when that is NOT the pointer's own position:
     * a SOFTWARE D3D device cursor is a sprite the runtime composites, and moving it never
     * moved the OS pointer, so the host cannot infer it. null = the pointer position again.
     */
    requestHostCursorPosition(pos: { x: number; y: number } | null): void {
        const key = pos ? `${pos.x},${pos.y}` : null;
        if (this.hostCursorPositionState === key) return;
        this.hostCursorPositionState = key;
        this.hostCursorPosition?.(pos);
    }

    setHostMouseCaptureCallback(callback: (capture: boolean) => void): void {
        this.hostMouseCapture = callback;
    }

    /** Game switch: the host must release every input producer it owns. */
    setHostInputResetCallback(callback: () => void): void {
        this.inputManager.setHostInputResetCallback(callback);
    }

    /**
     * Assert/release relative-mouse capture independently of ShowCursor/ClipCursor.
     * Transport only: the exclusive-DirectInput fact and the pointer suppression that
     * comes with it are derived together in core/pointer-policy, the sole caller.
     */
    requestHostMouseCapture(capture: boolean): void {
        if (this.hostMouseCaptureState === capture) return;
        this.hostMouseCaptureState = capture;
        if (this.hostMouseCapture) {
            this.hostMouseCapture(capture);
        }
    }

    /**
     * Connect input buffer and start polling
     */
    connectInput(buffer: SharedArrayBuffer): void {
        this.inputManager.setInputBuffer(buffer);
        this.inputManager.startPolling(8); // ~120 FPS polling

        // When guest is about to wait in GetMessage, poll with forceEnqueue so pending input is flushed into queue.
        // We do NOT gate enqueue on hasWaiters(): apps using PeekMessage (e.g. game loops) never have a waiter.
        this.windowManager.setInputPollCallback(() => {
            this.inputManager.poll(true);
        });
        Logger.log(LogCategory.SYSTEM, 'Input poll callback connected to message queue');
    }

    /**
     * Reset all system state - clear all subsystems. Resolves to the per-session stores whose
     * reset threw (empty when the switch is clean); see resetSessionPhase().
     */
    async reset(): Promise<SessionResetFailure[]> {
        await this.guests.close();
        const sessionResetFailures: SessionResetFailure[] = [];
        this.brokerExit = null;
        finishProcessIpcLifetime();
        await stopChildProcesses();
        this.executableCommandLine = null;
        this.onProcessExit = null;
        Logger.log(LogCategory.SYSTEM, 'Resetting system state');

        // Save registry state and flush access log before reset
        const gameId = this.registry.serialize().gameId;
        if (gameId) {
            try {
                const state = this.registry.serialize();
                await Promise.all([
                    import('../runtime/filesystem/registry-persistence').then(({ RegistryPersistence }) =>
                        RegistryPersistence.save(gameId, state)
                    ),
                    this.registry.flushAccessLog(),
                ]);
                Logger.log(LogCategory.SYSTEM, `Saved registry state for game "${gameId}" before reset`);
            } catch (error) {
                Logger.error(LogCategory.SYSTEM, `Failed to save registry on reset: ${error}`);
            }
        }

        // Per-game singletons that must not leak into the next load.
        this.registry.reset();
        await this.cleanupProcessFiles();
        this.fileSystem.reset();
        this.resetSessionPhase('game-switch', sessionResetFailures);

        // Stop and restart v86 if running to fully reset CPU/MMU/JIT state
        if (this.process?.v86) {
            try {
                // We use restart() to fully reset the emulator internal state
                // This is much more reliable than manual register patching
                this.process.v86.restart();
                const cpu = (this.process.v86 as any)?.cpu || (this.process.v86 as any)?.v86?.cpu;
                try {
                    (globalThis as any).__applyDbgConfig?.(cpu?.wm?.exports);
                } catch (e) {
                    Logger.warn(LogCategory.SYSTEM, `Failed to re-apply guest debugger config after v86 restart: ${e}`);
                }
                // Ensure it's stopped so we can patch memory/registers safely
                this.process.v86.stop();
            } catch (e) {
                Logger.warn(LogCategory.SYSTEM, `Failed to restart v86: ${e}`);
            }
        }

        // Reset all modules if they have a reset method
        if (this.process) {
            for (const module of this.process.modules.values()) {
                if (module && typeof module.reset === 'function') {
                    try {
                        module.reset();
                    } catch (e) {
                        Logger.warn(LogCategory.SYSTEM, `Failed to reset module ${module.name}: ${e}`);
                    }
                }
            }
        }

        // Per-GAME host state. An in-worker game switch ("Load File…", no page reload) keeps
        // this object, so a mode published without a bpp would fall back to the PREVIOUS
        // title's — a 16-bit game reading 32bpp out of GetDeviceCaps/EnumDisplaySettings.
        // Same for the cursor states, whose de-dup would swallow the new game's first call.
        this.emulatedDisplayMode = null;
        this.hostCursorPositionState = null;
        this.hostCursorWarpModeState = false;
        this.hostCursorVisibleState = null;
        this.hostMouseCaptureState = null;
        this.hostCursorClipSignalState = null;
        this.lastWindowTitleSkeleton = null;

        this.isExiting = false;
        this.lastExit = null;
        this.isPaused = false;
        this.isCleaningUp = false;
        this._releaseCount = 0;
        this._crashReported = false; // fresh game → allow a new crash report
        // Both latches are per-PROCESS, not per-worker: an in-worker game switch
        // ("Load File…", a launcher's in-worker re-exec) keeps this System alive, and a
        // latch left standing silently disables the host's exit/crash dialog for every
        // game loaded after the first — the failure looks like a hang, not an error.
        this.exitNotified = false;
        this.isReExecPending = false;

        this.resetSessionPhase('subsystems', sessionResetFailures);

        // Reset process if exists
        if (this.process) {
            await this.process.reset();
            // Process.reset() clears HEAP and rewinds its allocator. The old PEB/TEB
            // addresses would otherwise be handed to the first guest allocation and
            // silently overwritten while FS still points at them.
            this.scheduler.tebManager.initProcess(
                () => this.process!.getCurrentMemory(),
                this.process.memory,
            );
        }

        // Recreate vtables after memory reset (memory at 0x03000000+ gets zeroed)
        // Modules that use vtables need to recreate them after process.reset()
        if (this.process) {
            for (const module of this.process.modules.values()) {
                if (module?.recreateVTables) {
                    try {
                        module.recreateVTables();
                    } catch (e) {
                        Logger.warn(LogCategory.SYSTEM, `Failed to recreate vtables for module ${module.name}: ${e}`);
                    }
                }

                // Re-register data exports (cleared by thunkGenerator.reset())
                if (module?.reregisterExports && this.process) {
                    try {
                        module.reregisterExports(this.process);
                    } catch (e) {
                        Logger.warn(LogCategory.SYSTEM, `Failed to re-register exports for module ${module.name}: ${e}`);
                    }
                }

                // Re-register module exports in dispatcher (since dispatcher was reset)
                if (module && module.exports) {
                    for (const dll of [module.name, ...(module.aliases ?? [])]) {
                        this.process.dispatcher.registerModule(dll, module.exports);
                    }
                }
            }
        }

        Logger.log(LogCategory.SYSTEM, 'System reset complete');
        return sessionResetFailures;
    }

    /**
     * Initialize GPU Resource Manager for deferred destruction of GPU textures.
     * This prevents race conditions where textures are destroyed before GPU finishes executing commands.
     */
    initializeGpuResourceManager(): void {
        this.gpuResourceManager = new GpuResourceManager();
        Logger.log(LogCategory.SYSTEM, 'GPU Resource Manager initialized');
    }
}
