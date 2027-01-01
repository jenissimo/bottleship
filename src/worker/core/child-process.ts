import { childProcessIdentity, type ProcessIdentityBoot } from './process-identity';
import { createChildProcessIpc, getProcessIpc } from './process-ipc';
import { CHILD_IO_BYTES, createChildVfsServer, settleWithin } from './child-vfs';
import { Logger, LogCategory } from './logger';
import { noteSharedBuffer } from '../../utils/shared-buffer-census';
import { createChildNetworkNamespace, type NetworkNamespaceBoot } from './process-network';
import type { VirtualFileSystem } from '../runtime/filesystem/vfs';
import type { RegistryMutation, RegistryStore } from '../runtime/filesystem/registry';
import type { GuestImagePatch } from './system';
import type { HostJitMode } from '../../utils/host-jit-policy';
import type { ProcessStartupInfo } from './process-startup-info';
import { ChildWorkerPreload } from './child-worker-preload';
import { modeForProgram } from '../wwt/program-mode';

export interface ChildProcessPreparation { imagePatches?: GuestImagePatch[]; }

/**
 * The Win32 errors a child start can name. Spelled out here rather than imported from
 * kernel32: core/ must not depend on the module layer, and the launch path (which maps
 * them onto CreateProcess/WinExec) is the only consumer.
 */
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_PATH_NOT_FOUND = 3;
// 193 is what CreateProcess reports for a file that is not a Win32 image. 11 is a
// different code, ERROR_BAD_FORMAT, which only WinExec hands back as its own answer.
const ERROR_BAD_EXE_FORMAT = 193;

/** A child start that failed for a condition Windows itself names. */
class ChildStartFailure extends Error {
    constructor(message: string, readonly win32Error: number) {
        super(message);
        this.name = 'ChildStartFailure';
    }
}

/**
 * The Win32 code a start failure carries, if it carries one. Only a positive integer
 * counts: a reported 0 would fail the launch with GetLastError 0, which is not an error
 * code any caller can act on. A failure with no code keeps ERROR_BAD_EXE_FORMAT, the
 * answer for a child that could not load or prepare its image at all.
 */
export function win32ErrorOf(error: unknown): number | undefined {
    const reported = (error as { win32Error?: unknown } | null)?.win32Error;
    return typeof reported === 'number' && Number.isInteger(reported) && reported > 0 ? reported : undefined;
}

/**
 * Windows separates "nothing at that path" from "a directory on the way is missing".
 * The caller resolved this path already, so reaching here means it went away in
 * between; report what is true now rather than assuming.
 */
function missingImageError(vfs: VirtualFileSystem, imagePath: string): ChildStartFailure {
    const cut = Math.max(imagePath.lastIndexOf('\\'), imagePath.lastIndexOf('/'));
    let directory = cut > 0 ? imagePath.slice(0, cut) : '';
    if (/^[a-z]:$/i.test(directory)) directory += '\\';
    const code = directory && !vfs.directoryExists(directory) ? ERROR_PATH_NOT_FOUND : ERROR_FILE_NOT_FOUND;
    return new ChildStartFailure(`Cannot open child image: ${imagePath}`, code);
}

/**
 * One handle a child inherits (CreateProcess with bInheritHandles = TRUE). It is installed
 * at the SAME value in the child: the parent passes the number itself, on the command line
 * or in the environment. Only object kinds that can be held across workers are described;
 * the parent logs the ones it could not carry (see modules/kernel32/inherited-handles.ts).
 */
export type InheritedHandleSpec = {
    handle: number;
    access: number;
} & ({
    kind: 'process' | 'thread';
    pid: number;
    tid?: number;
    ownerPid: number;
    imageName: string;
    imagePath?: string;
    commandLine: string;
    currentDirectory: string;
    terminated: boolean;
    exitCode: number;
} | {
    kind: 'event' | 'mutex' | 'semaphore';
    /** In the table of session objects. */
    slot: number;
});

export interface ChildProcessRequest {
    processId?: number;
    startSuspended?: boolean;
    imagePath: string;
    commandLine: string;
    currentDirectory: string;
    rawCommandLine?: string;
    environment?: [string, string][];
    /** The caller's lpStartupInfo, already copied out of its memory. */
    startupInfo?: ProcessStartupInfo;
    /** The parent's inheritable handles, when it asked for them to be inherited. */
    inheritedHandles?: InheritedHandleSpec[];
}

export interface ChildBoot extends ChildProcessRequest {
    type: 'child_boot';
    bootId: number;
    bytes: Uint8Array;
    io: SharedArrayBuffer;
    networkNamespace?: NetworkNamespaceBoot;
    processIdentity?: ProcessIdentityBoot;
    ipcPort?: MessagePort;
    config?: Record<string, unknown>;
    registry?: ReturnType<RegistryStore['serialize']>;
    /** Events, mutexes and semaphores of all processes, with their names (session-objects.ts). */
    sessionObjects?: SharedArrayBuffer;
    /** The parent's host JIT mode: the page that decided it is not this worker's. */
    jitMode?: HostJitMode;
    /** What the page told the parent about the device. */
    appleMobile?: boolean;
    cpuBackend?: 'v86' | 'wwt';
    /** What the page or the bundle asked for. */
    wwtMode?: import("../wwt/mode").WwtMode;
    /** What this program needs, when nobody asked: a launcher and its game can differ. */
    programWwtMode?: import("../wwt/mode").WwtMode;
    wwtProcessors?: number;
    /** The game whose crash decides about them next time, if nobody asked for a number. */
    processorsChosenFor?: string;
    /** Why the page chose it, so the child labels its own JIT mode the same way. */
    jitReason?: 'default' | 'query' | 'ios-webkit-27' | 'mobile';
    /** The debug flags the parent applied, applied before the child boots: the host replays
     *  its own copy only once the child takes the screen, after the guest has started. */
    debugFlags?: Record<string, unknown>;
}

export interface ChildProcessRecord extends ChildProcessRequest {
    started: number;
    finished?: number;
    exitCode?: number;
    error?: string;
    backend?: 'worker' | 'host';
    /** This child got a fresh worker whose module load had started before the request. */
    workerPreloaded?: boolean;
    needsSession?: string;
    fileMutations?: number;
    mutationPaths?: string[];
    session?: boolean;
    guestExitCode?: number;
    fault?: unknown;
    logs?: unknown;
    /** Which teardown step outlived its budget, if the record was settled without it. */
    stalled?: string;
}

/**
 * Ceiling on a child's teardown drain. `completion` settling is what makes the guest's
 * process handle stop being STILL_ACTIVE, so a cleanup or a flush that never settles is
 * an unbounded guest hang with nothing to see. The budget is on the WAIT only: the drain
 * keeps running, and the owning process flushes again at its own exit barrier.
 */
let CHILD_DRAIN_BUDGET_MS = 30_000;
/** A test that must observe the ceiling fire cannot wait out the shipping one. */
export function setChildDrainBudgetForTests(ms: number): void { CHILD_DRAIN_BUDGET_MS = ms; }

/** Records a teardown step that outlived its budget, and says what the caller gets instead. */
function stall(record: ChildProcessRecord, step: string): void {
    record.stalled = record.stalled ? `${record.stalled}, ${step}` : step;
    Logger.warn(LogCategory.SYSTEM,
        `Child process "${record.imagePath}": ${step} did not settle within ${CHILD_DRAIN_BUDGET_MS}ms — ` +
        `signalling its handle anyway; the operation is still running and its bytes are not lost, ` +
        `but the guest may read this child's output before it lands`);
}

export interface ChildProcessTask {
    record: ChildProcessRecord;
    completion: Promise<number>;
    /** The mapped image and final network/IPC lifetime are ready before any guest instruction. */
    ready: Promise<void>;
    resume?(preparation?: ChildProcessPreparation): void;
    holdStartup?(): void;
    terminate(exitCode: number): void;
    cancel(): void;
    promote?(): boolean;
    /** Guest lifetime can end before this worker's descendant VFS broker is released. */
    onGuestExit?: (exitCode: number) => void;
}

export interface ChildExecutionContext {
    signal: AbortSignal;
    record: ChildProcessRecord;
    checkActive(): void;
    onStop(cleanup: () => void | Promise<void>): void;
}

export class ChildProcessCancelled extends Error {
    constructor() { super('Parent session ended'); }
}

export class ChildNeedsSession extends Error {
    constructor(readonly record: ChildProcessRecord, detail: string) {
        super(`Child "${record.imagePath}" cannot run headless: ${detail}`);
    }
}

export const childProcessHistory: ChildProcessRecord[] = [];
const active = new Set<ChildProcessTask>();
// @transient(unbooted worker, discarded at the process reset boundary)
const childWorkers = new ChildWorkerPreload();
let nextChildBootId = 1;
const unfinished = new Set<ChildProcessRecord>();
let publishSession: ((port: MessagePort, record: ChildProcessRecord) => void) | undefined;
let sessionFinished: (() => void) | undefined;
let bootContext: (() => Pick<ChildBoot, 'config' | 'registry' | 'sessionObjects' | 'jitMode' | 'jitReason' | 'appleMobile' | 'cpuBackend' | 'wwtMode' | 'wwtProcessors' | 'processorsChosenFor' | 'debugFlags'>) | undefined;
export function setChildBootContext(provider: typeof bootContext): void { bootContext = provider; }

/** Applies a child's registry write to THIS process's store — the registry is system-wide,
 *  so the child's hive is ours, and only we hold the gameId and the autosave that persist it. */
let applyChildRegistry: ((mutation: RegistryMutation, childId: number) => void) | undefined;
export function setChildRegistrySink(apply: typeof applyChildRegistry): void { applyChildRegistry = apply; }

/** Live children that can still be handed a registry write made above them. */
const registryRelays = new Map<number, (mutation: RegistryMutation) => void>();
let nextRegistryRelay = 1;

/**
 * Relay one registry write DOWN to this process's live children.
 *
 * The other half of the child→owner forwarding: the hive is system-wide, so a parent that
 * writes while its child runs must be visible to that child too. `exceptChildId` excludes
 * the child a mutation came from, which is what keeps the relay from bouncing forever.
 */
export function forwardRegistryToChildren(mutation: RegistryMutation, exceptChildId?: number): void {
    for (const [id, send] of registryRelays) {
        if (id === exceptChildId) continue;
        try { send(mutation); } catch (e) {
            Logger.warn(LogCategory.SYSTEM, `Registry relay to child ${id} failed: ${e}`);
        }
    }
}

/** The page keeps the parent worker as the VFS broker, and talks directly to this port. */
export function setChildSessionPublisher(publish: typeof publishSession, finished?: () => void): void {
    publishSession = publish; sessionFinished = finished;
}
export function hasChildSession(): boolean { return [...active].some(task => task.record.session); }
export function promoteChildSession(record: ChildProcessRecord): boolean {
    for (const task of active) if (task.record === record) return task.promote?.() ?? false;
    return false;
}

export function pendingChildHandoff(): ChildProcessRecord | null {
    // Set order breaks ties even when the host clock gives two launches the same timestamp.
    let newest: ChildProcessRecord | null = null;
    for (const record of unfinished) newest = record;
    return newest;
}

/** Stops execution immediately; await the result before replacing/resetting the shared VFS. */
export function stopChildProcesses(keepSession = false): Promise<void> {
    childWorkers.reset();
    const tasks = [...active].filter(task => !keepSession || !task.record.session);
    for (const task of tasks) task.cancel();
    unfinished.clear();
    return Promise.allSettled(tasks.map(task => task.completion)).then(() => {});
}

/** Registers the lifetime before invoking a backend: ExitProcess may be the next guest instruction. */
export function startChildExecution(
    vfs: VirtualFileSystem, request: ChildProcessRequest,
    execute: (context: ChildExecutionContext) => Promise<number>,
    backend: 'worker' | 'host' = 'worker',
): ChildProcessTask {
    const record: ChildProcessRecord = { imagePath: request.imagePath, commandLine: request.commandLine,
        currentDirectory: request.currentDirectory, started: performance.now(), backend };
    childProcessHistory.push(record);
    if (childProcessHistory.length > 32) childProcessHistory.shift();
    unfinished.add(record);
    const controller = new AbortController();
    const cleanups: Array<() => void | Promise<void>> = [];
    const drains: Promise<void>[] = [];
    let stopped = false;
    let settled = false;
    let forcedExit: number | undefined;
    const clean = (cleanup: () => void | Promise<void>) => {
        try { drains.push(Promise.resolve(cleanup())); }
        catch (error) { drains.push(Promise.reject(error)); }
        // Cleanup can begin synchronously on TerminateProcess, before completion awaits it.
        void drains[drains.length - 1]!.catch(() => {});
    };
    const stopResources = () => {
        if (stopped) return;
        stopped = true;
        for (const cleanup of cleanups) clean(cleanup);
        cleanups.length = 0;
    };
    const context: ChildExecutionContext = {
        signal: controller.signal, record,
        checkActive: () => { if (controller.signal.aborted) throw new ChildProcessCancelled(); },
        onStop: cleanup => { if (stopped) clean(cleanup); else cleanups.push(cleanup); },
    };
    const task: ChildProcessTask = {
        record, completion: null as unknown as Promise<number>, ready: Promise.resolve(),
        terminate: code => {
            if (settled || controller.signal.aborted) return;
            forcedExit = code >>> 0;
            unfinished.delete(record);
            controller.abort();
            stopResources();
        },
        cancel: () => {
            if (settled) { unfinished.delete(record); return; }
            forcedExit = undefined;
            unfinished.delete(record);
            controller.abort();
            stopResources();
        },
    };
    active.add(task);
    task.completion = (async () => {
        try {
            let code = 0;
            let failure: unknown;
            try { code = await execute(context); } catch (error) { failure = error; }
            stopResources();
            // In-flight VFS work must settle before handles become signalled, including
            // forced exit — but only within a budget: this await is what the guest's
            // WaitForSingleObject on the child handle ultimately blocks on.
            const drained = Promise.all(drains);
            if (await settleWithin(drained, CHILD_DRAIN_BUDGET_MS)) stall(record, 'cleanup drain');
            else await drained;
            if (forcedExit === undefined) {
                context.checkActive();
                if (failure !== undefined) throw failure;
            }
            const flushed = vfs.flushAll();
            void flushed.catch(() => {}); // its owner logs it; an unbounded wait must not be the only handler
            if (await settleWithin(flushed, CHILD_DRAIN_BUDGET_MS)) stall(record, 'vfs.flushAll');
            else await flushed;
            if (forcedExit === undefined) context.checkActive();
            record.exitCode = (forcedExit ?? code) >>> 0;
            unfinished.delete(record);
            return record.exitCode;
        } catch (error) {
            record.error = String(error);
            throw error;
        } finally {
            settled = true;
            record.finished = performance.now();
            stopResources();
            active.delete(task);
            if (record.session && (!controller.signal.aborted || forcedExit !== undefined)) sessionFinished?.();
        }
    })();
    return task;
}

export function startChildProcess(vfs: VirtualFileSystem, request: ChildProcessRequest,
    createWorker?: () => Worker,
    onSessionRequest?: (record: ChildProcessRecord) => boolean,
): ChildProcessTask {
    const inherited = bootContext?.();
    const bootId = nextChildBootId++;
    let readySettled = false, loaded = false, resumeSent = false;
    let resumeRequested = !request.startSuspended;
    let preparation: ChildProcessPreparation | undefined;
    let resolveReady!: () => void, rejectReady!: (error: unknown) => void;
    const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    // Headless callers may only observe completion; a startup failure still rejects ready.
    void ready.catch(() => {});
    const settleReady = (error?: unknown): void => {
        if (readySettled) return;
        readySettled = true;
        if (error !== undefined) rejectReady(error); else resolveReady();
    };
    let worker: Worker | null = null;
    let offered = false;
    let alive = true;
    let task!: ChildProcessTask;
    const sendResume = (): void => {
        if (!worker || !alive || !loaded || !resumeRequested || resumeSent) return;
        resumeSent = true;
        worker.postMessage({ type: 'child_resume', bootId, preparation });
    };
    const offer = () => {
        if (!worker || !task.record.session || offered || !alive) return;
        const channel = new MessageChannel();
        worker.postMessage({ type: 'child_session', port: channel.port1 }, [channel.port1]);
        publishSession!(channel.port2, task.record);
        offered = true;
    };
    task = startChildExecution(vfs, request, async context => {
        context.onStop(() => {
            alive = false;
            if (context.signal.aborted) settleReady(new ChildProcessCancelled());
        });
        const readImage = async (path: string): Promise<Uint8Array | null> => {
            const file = await vfs.open(path, 0x80000000, 3);
            context.checkActive();
            if (!file) return null;
            const bytes = new Uint8Array(vfs.getFileSize(file.path));
            let offset = 0;
            while (offset < bytes.length) {
                const chunk = await vfs.read(file, bytes.length - offset);
                context.checkActive();
                if (!chunk.length) throw new Error(`Short read of child image: ${path}`);
                bytes.set(chunk, offset);
                offset += chunk.length;
            }
            return bytes;
        };
        const bytes = await readImage(request.imagePath);
        if (!bytes) throw missingImageError(vfs, request.imagePath);
        // Nothing to load: an empty file is not a Win32 image, and the child would wait
        // for a readiness it can never signal.
        if (!bytes.length) throw new ChildStartFailure(`Child image is empty: ${request.imagePath}`, ERROR_BAD_EXE_FORMAT);
        const folder = request.imagePath.slice(0, Math.max(request.imagePath.lastIndexOf('\\'), request.imagePath.lastIndexOf('/')) + 1);
        const programWwtMode = inherited?.cpuBackend === 'wwt' && !inherited.wwtMode
            ? await modeForProgram(request.imagePath, bytes, async name =>
                vfs.statEntry(folder + name)?.kind === 'file' ? await readImage(folder + name) ?? undefined : undefined)
            : undefined;
        const io = noteSharedBuffer('child-io', new SharedArrayBuffer(CHILD_IO_BYTES));
        const serve = createChildVfsServer(vfs, io, path => {
            context.record.fileMutations = (context.record.fileMutations ?? 0) + 1;
            const paths = context.record.mutationPaths ??= [];
            if (paths.length < 16 && !paths.includes(path)) paths.push(path);
        });
        const identity = childProcessIdentity(request.processId);
        const child = createWorker ? createWorker() : childWorkers.acquire(vfs, context.record,
            active.size === 1 && !request.startSuspended && !context.record.session);
        const ipc = createChildProcessIpc(identity.pid);
        let network;
        try { network = createChildNetworkNamespace(identity.pid); }
        catch (error) { ipc.close(); child.terminate(); throw error; }
        worker = child;
        const registryId = nextRegistryRelay++;
        registryRelays.set(registryId, mutation => child.postMessage({ type: 'child_registry_down', mutation }));
        let animationFrame: number | null = null;
        context.onStop(() => {
            registryRelays.delete(registryId);
            if (animationFrame !== null) cancelAnimationFrame(animationFrame);
            child.onmessage = null;
            child.onerror = null;
            child.onmessageerror = null;
            child.terminate();
            network.close();
            ipc.close();
            return serve.close();
        });
        return new Promise<number>((resolve, reject) => {
            let done = false;
            const finish = (code?: number, error?: Error) => {
                if (done) return;
                done = true;
                settleReady(error ?? new Error('Child exited before image readiness'));
                context.signal.removeEventListener('abort', aborted);
                if (error) reject(error); else resolve(code!);
            };
            const aborted = () => finish(undefined, new ChildProcessCancelled());
            context.signal.addEventListener('abort', aborted, { once: true });
            child.onerror = event => finish(undefined, new Error(event.message));
            child.onmessageerror = () => finish(undefined, new Error('Child worker message could not be decoded'));
            child.onmessage = event => {
                if (done || context.signal.aborted) return;
                const message = event.data;
                if (message.type === 'child_ready') {
                    if (message.bootId !== bootId || message.processId !== identity.pid || loaded) return;
                    loaded = true;
                    settleReady();
                    sendResume();
                }
                else if (message.type === 'child_io') void serve(message.request);
                else if (message.type === 'child_registry') applyChildRegistry?.(message.mutation, registryId);
                else if (message.type === 'child_session' && publishSession) {
                    // An already-exiting child can itself be the VFS broker for a live
                    // descendant. Forward its port without starting either image again.
                    task.record.session = true;
                    unfinished.delete(task.record);
                    publishSession(message.port, message.record);
                }
                else if (message.type === 'child_animation_request') {
                    if (animationFrame === null) animationFrame = requestAnimationFrame(now => {
                        animationFrame = null;
                        if (!done && !context.signal.aborted) child.postMessage({ type: 'child_animation_frame', time: performance.timeOrigin + now });
                    });
                }
                else if (message.type === 'process_exit') {
                    getProcessIpc().markProcessExited(identity.pid, message.exitCode >>> 0);
                    context.record.fault = message.fault;
                    context.record.logs = message.logs;
                    // The child exited; its barrier did not drain. Not a crash, but the
                    // record must say so or the failure is invisible from up here.
                    if (message.flushError) context.record.stalled = `child exit flush: ${message.flushError}`;
                    if (message.broker) {
                        context.record.guestExitCode = message.exitCode >>> 0;
                        task.onGuestExit?.(message.exitCode >>> 0);
                        return;
                    }
                    finish(message.exitCode >>> 0);
                } else if (message.type === 'error' || message.type === 'crash') {
                    const failure = new Error(message.message ?? message.reason ?? 'Child process crashed');
                    // A child that knows which Win32 error its startup failed with
                    // reports it under a dedicated field; the kernel32 launch path reads
                    // only this one, so a generic `code` (a DOMException, an errno from
                    // somewhere else) cannot pose as a Win32 error.
                    if (typeof message.win32Error === 'number') {
                        (failure as Error & { win32Error?: number }).win32Error = message.win32Error;
                    }
                    finish(undefined, failure);
                } else if ((message.type === 'window_title' && message.visible !== false) || ['message_box_shown', 'show_message_box', 'show_file_dialog'].includes(message.type)) {
                    // Such a box never reaches the window_title callback when it has an owner, or
                    // when the page draws it. Each is the child saying it wants the one screen, and the
                    // queued messages replay to the page on attach.
                    const detail = message.type === 'window_title'
                        ? `it opened a titled top-level window (${JSON.stringify(message.title)})`
                        : `it opened a message box (${JSON.stringify(message.caption)}: ${JSON.stringify(message.text)})`;
                    context.record.needsSession = detail;
                    if (!task.record.session && !(onSessionRequest?.(task.record) ?? task.promote?.())) {
                        finish(undefined, new ChildNeedsSession(context.record, detail));
                    }
                }
            };
            child.postMessage({ type: 'child_boot', ...request, ...inherited, programWwtMode, bootId, bytes, io,
                networkNamespace: network.boot, processIdentity: identity, ipcPort: ipc.port } satisfies ChildBoot, [network.boot.port, ipc.port]);
            offer();
        });
    });
    task.ready = ready;
    task.resume = state => {
        if (!alive || resumeSent) return;
        preparation = state;
        resumeRequested = true;
        sendResume();
    };
    task.holdStartup = () => {
        if (!alive) return;
        resumeRequested = false;
        if (resumeSent && worker) {
            resumeSent = false;
            worker.postMessage({ type: 'child_hold', bootId });
        }
    };
    void task.completion.catch(error => settleReady(error));
    task.promote = () => {
        if (!alive || !publishSession) return false;
        task.record.session = true;
        unfinished.delete(task.record);
        offer();
        return true;
    };
    return task;
}

/** Harness convenience; CreateProcess binds the returned task to its process record instead. */
export function runChildProcess(vfs: VirtualFileSystem, request: ChildProcessRequest,
    createWorker?: () => Worker,
): Promise<number> {
    return startChildProcess(vfs, request, createWorker).completion;
}

/** Child process workers that are booting, running, or not yet reaped. */
export function liveChildProcessCount(): number {
    return active.size + unfinished.size;
}
