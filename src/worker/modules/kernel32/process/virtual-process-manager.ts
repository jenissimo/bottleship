import { Logger, LogCategory } from '../../../core/logger';
import { System } from '../../../core/system';
import { SystemResourceProvider } from '../../../core/resources/system-resource-provider';
import { MAXIMUM_SUSPEND_COUNT, ERROR_SIGNAL_REFUSED } from '../../../core/scheduler/types';
import { ERROR_INVALID_HANDLE } from '../../../core/thunking/thunk-errors';
import type { ChildProcessPreparation } from '../../../core/child-process';

interface ChildRuntime {
    terminate(exitCode: number): void;
    cancel(): void;
    resume?(preparation?: ChildProcessPreparation): void;
    holdStartup?(): void;
}

/** What GetCurrentProcess returns. */
const CURRENT_PROCESS = 0xffffffff;
const STILL_ACTIVE = 259;
const CREATE_SUSPENDED = 0x00000004;
const AUTO_EXIT_DELAY_MS = 1;

/** The last component of a path written with either separator. */
const baseName = (path: string): string => {
    const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
    return slash >= 0 ? path.slice(slash + 1) : path;
};

import { currentProcessId as VIRTUAL_CURRENT_PROCESS_ID, allocateProcessId, getProcessIdentity } from '../../../core/process-identity';
export { currentProcessId as VIRTUAL_CURRENT_PROCESS_ID } from '../../../core/process-identity';

/** Whether `handle` names the process of the caller. Undefined when it names no process. */
export function isOwnProcess(handle: number): boolean | undefined {
    if (handle === CURRENT_PROCESS) return true;
    const id = getVirtualProcessManager().getProcessIdByHandle(handle);
    return id === null ? undefined : id === VIRTUAL_CURRENT_PROCESS_ID;
}

export interface VirtualProcessInfo {
    processHandle: number;
    threadHandle: number;
    processId: number;
    threadId: number;
}

export interface VirtualProcessSnapshotEntry {
    pid: number;
    parentPid: number;
    exeName: string;
}

export interface VirtualThreadSnapshotEntry {
    tid: number;
    ownerPid: number;
    basePri: number;
}

interface VirtualThreadContext {
    edi: number;
    esi: number;
    ebx: number;
    edx: number;
    ecx: number;
    eax: number;
    ebp: number;
    eip: number;
    eflags: number;
    esp: number;
}

interface VirtualThreadRecord {
    handle: number;
    threadId: number;
    processPid: number;
    suspendCount: number;
    started: boolean;
    terminated: boolean;
    exitCode: number;
    autoExitTimerId: ReturnType<typeof setTimeout> | null;
    runtimeBacked: boolean;
    context: VirtualThreadContext;
    startupPreparation?: ChildProcessPreparation;
}

interface VirtualProcessRecord {
    handle: number;
    pid: number;
    parentPid: number;
    imageName: string;
    /** The executable the lookup settled on, when it settled on one. */
    imagePath?: string;
    commandLine: string;
    currentDirectory: string;
    terminated: boolean;
    exitCode: number;
    primaryThreadHandle: number;
    primaryThreadId: number;
    isCurrentProcess: boolean;
    runtime?: ChildRuntime;
    /**
     * A process another worker runs, known here only through an inherited handle. Its
     * handles signal when the process-IPC layer reports the pid dead; `ownerPid` is the
     * process whose manager holds its runtime (the one TerminateProcess has to ask).
     */
    foreign?: { ownerPid: number };
}

/** What a process or thread handle needs to be re-created in a process that inherits it. */
export interface ForeignHandleDescription {
    kind: 'process' | 'thread';
    pid: number;
    tid?: number;
    /** The process that can terminate `pid`: its creator, or `pid` itself when nobody here created it. */
    ownerPid: number;
    imageName: string;
    imagePath?: string;
    commandLine: string;
    currentDirectory: string;
    terminated: boolean;
    exitCode: number;
}

interface CreateVirtualProcessParams {
    applicationName: string;
    commandLine: string;
    /** The executable the lookup settled on, when it settled on one. */
    imagePath?: string;
    currentDirectory: string;
    creationFlags: number;
    /**
     * A real child runtime owns this process's lifetime, so the exit code is that runtime's
     * to report. The auto-exit below exists because nothing runs an ordinary virtual child;
     * leaving it armed here would signal completion a millisecond after CreateProcess and a
     * waiting parent would read its helper's output before the helper wrote it.
     */
    runtimeBacked?: boolean;
}

export class VirtualProcessManager {
    private readonly resourceProvider = SystemResourceProvider.getInstance();
    private processesByHandle = new Map<number, VirtualProcessRecord>();
    private processesByPid = new Map<number, VirtualProcessRecord>();
    private threadsByHandle = new Map<number, VirtualThreadRecord>();
    private threadsByTid = new Map<number, VirtualThreadRecord>();
    private nextTid = 0x100000;
    private currentProcessHandle = 0;

    private isLiveEventHandle(handle: number): boolean {
        const kobj = this.resourceProvider.getKernelObject(handle) as { kind?: string } | null;
        return kobj?.kind === 'event';
    }

    private pruneStaleHandles(): void {
        for (const [handle, proc] of this.processesByHandle) {
            if (this.isLiveEventHandle(handle)) continue;
            this.processesByHandle.delete(handle);
            if (this.currentProcessHandle === handle) {
                this.currentProcessHandle = 0;
            }
        }

        for (const [handle, thread] of this.threadsByHandle) {
            if (this.isLiveEventHandle(handle)) continue;
            this.threadsByHandle.delete(handle);
        }
    }

    private ensureCurrentProcessRecord(): VirtualProcessRecord {
        this.pruneStaleHandles();

        const current = this.processesByPid.get(VIRTUAL_CURRENT_PROCESS_ID);
        if (current) {
            if (this.currentProcessHandle === 0 || !this.isLiveEventHandle(this.currentProcessHandle)) {
                const handle = System.getInstance().scheduler.createEvent(true, current.terminated);
                this.currentProcessHandle = handle;
                this.processesByHandle.set(handle, current);
            }
            return current;
        }

        if (this.currentProcessHandle !== 0) {
            const existing = this.processesByHandle.get(this.currentProcessHandle);
            if (existing) {
                return existing;
            }
            this.currentProcessHandle = 0;
        }

        const system = System.getInstance();
        const handle = system.scheduler.createEvent(true, false);
        const imageName = system.executableName || 'app.exe';
        const commandLine = system.executableArgs || '';
        const process: VirtualProcessRecord = {
            handle,
            pid: VIRTUAL_CURRENT_PROCESS_ID,
            parentPid: getProcessIdentity().parentPid,
            imageName,
            commandLine,
            currentDirectory: 'C:\\',
            terminated: false,
            exitCode: STILL_ACTIVE,
            primaryThreadHandle: 0,
            primaryThreadId: 0,
            isCurrentProcess: true,
        };

        this.currentProcessHandle = handle;
        this.processesByHandle.set(handle, process);
        this.processesByPid.set(process.pid, process);
        return process;
    }

    private createProcessAliasHandle(process: VirtualProcessRecord): number {
        const handle = System.getInstance().scheduler.createEvent(true, process.terminated);
        this.processesByHandle.set(handle, process);
        return handle;
    }

    private createThreadAliasHandle(thread: VirtualThreadRecord): number {
        const handle = System.getInstance().scheduler.createEvent(true, thread.terminated);
        this.threadsByHandle.set(handle, thread);
        return handle;
    }

    /**
     * The executable a process is named after. The resolved image wins when there is
     * one: for a bare command line the first word is only the first thing the lookup
     * tried, and `c:\program files\my app\tool.exe` would otherwise be named after a
     * directory fragment the walk happened to stop on.
     */
    private deriveImageName(applicationName: string, commandLine: string, imagePath?: string): string {
        const resolved = imagePath ? baseName(imagePath.trim()) : '';
        if (resolved) return resolved;
        const tokenSource = applicationName.trim() || commandLine.trim();
        if (!tokenSource) return 'child.exe';

        let token = tokenSource;
        if (token.startsWith('"')) {
            const endQuote = token.indexOf('"', 1);
            token = endQuote > 1 ? token.slice(1, endQuote) : token.slice(1);
        } else {
            const firstSpace = token.search(/\s/);
            token = firstSpace > 0 ? token.slice(0, firstSpace) : token;
        }

        return baseName(token) || 'child.exe';
    }

    private createDefaultThreadContext(): VirtualThreadContext {
        return {
            edi: 0,
            esi: 0,
            ebx: 0,
            edx: 0,
            ecx: 0,
            eax: 0,
            ebp: 0,
            eip: 0x00400000,
            eflags: 0x00000202,
            esp: 0x0012ff00,
        };
    }

    private startThreadExecution(thread: VirtualThreadRecord, preparation?: ChildProcessPreparation): void {
        if (thread.terminated || thread.suspendCount > 0) return;
        if (thread.runtimeBacked) {
            if (!thread.started) {
                thread.started = true;
                thread.startupPreparation = preparation;
                this.processesByPid.get(thread.processPid)?.runtime?.resume?.(preparation);
            }
            return;
        }
        if (thread.autoExitTimerId !== null) return;

        thread.started = true;
        thread.autoExitTimerId = setTimeout(() => {
            thread.autoExitTimerId = null;
            this.terminateThread(thread.handle, 0);
        }, AUTO_EXIT_DELAY_MS);
    }

    private setThreadTerminated(thread: VirtualThreadRecord, exitCode: number): void {
        if (thread.terminated) return;
        thread.terminated = true;
        thread.exitCode = exitCode >>> 0;
        thread.suspendCount = 0;
        if (thread.autoExitTimerId !== null) {
            clearTimeout(thread.autoExitTimerId);
            thread.autoExitTimerId = null;
        }

        const system = System.getInstance();
        for (const [handle, rec] of this.threadsByHandle) {
            if (rec === thread) {
                system.scheduler.setEvent(handle);
            }
        }
    }

    private setProcessTerminated(process: VirtualProcessRecord, exitCode: number): void {
        if (process.terminated) return;
        process.terminated = true;
        process.exitCode = exitCode >>> 0;

        const system = System.getInstance();
        for (const [handle, rec] of this.processesByHandle) {
            if (rec === process) {
                system.scheduler.setEvent(handle);
            }
        }
    }

    recordCount(): number {
        return this.processesByHandle.size + this.threadsByHandle.size;
    }

    createProcess(params: CreateVirtualProcessParams): VirtualProcessInfo {
        this.pruneStaleHandles();
        this.ensureCurrentProcessRecord();

        const system = System.getInstance();
        const scheduler = system.scheduler;
        const processHandle = scheduler.createEvent(true, false);
        const threadHandle = scheduler.createEvent(true, false);
        const pid = allocateProcessId();
        const tid = this.nextTid++;
        const isSuspended = (params.creationFlags & CREATE_SUSPENDED) !== 0;
        const imageName = this.deriveImageName(params.applicationName, params.commandLine, params.imagePath);

        const process: VirtualProcessRecord = {
            handle: processHandle,
            pid,
            parentPid: VIRTUAL_CURRENT_PROCESS_ID,
            imageName,
            imagePath: params.imagePath,
            commandLine: params.commandLine,
            currentDirectory: params.currentDirectory,
            terminated: false,
            exitCode: STILL_ACTIVE,
            primaryThreadHandle: threadHandle,
            primaryThreadId: tid,
            isCurrentProcess: false,
        };

        const thread: VirtualThreadRecord = {
            handle: threadHandle,
            threadId: tid,
            processPid: pid,
            suspendCount: isSuspended ? 1 : 0,
            started: !isSuspended,
            terminated: false,
            exitCode: STILL_ACTIVE,
            autoExitTimerId: null,
            runtimeBacked: !!params.runtimeBacked,
            context: this.createDefaultThreadContext(),
        };

        this.processesByHandle.set(process.handle, process);
        this.processesByPid.set(process.pid, process);
        this.threadsByHandle.set(thread.handle, thread);
        this.threadsByTid.set(thread.threadId, thread);

        if (!isSuspended) {
            this.startThreadExecution(thread);
        }

        Logger.log(
            LogCategory.KERNEL32,
            `[VirtualProcess] Create pid=${pid} tid=${tid} image="${imageName}" ` +
            `suspended=${isSuspended ? 1 : 0} handle=0x${processHandle.toString(16)} thread=0x${threadHandle.toString(16)}`
        );

        return {
            processHandle,
            threadHandle,
            processId: pid,
            threadId: tid,
        };
    }

    openProcessById(pid: number): number {
        this.pruneStaleHandles();

        if ((pid >>> 0) === VIRTUAL_CURRENT_PROCESS_ID) {
            const process = this.ensureCurrentProcessRecord();
            return this.createProcessAliasHandle(process);
        }

        const process = this.processesByPid.get(pid >>> 0);
        if (!process) return 0;
        return this.createProcessAliasHandle(process);
    }

    openThreadById(threadId: number): number {
        this.pruneStaleHandles();
        const thread = this.threadsByTid.get(threadId >>> 0);
        if (!thread) return 0;
        return this.createThreadAliasHandle(thread);
    }

    getProcessIdByHandle(handle: number): number | null {
        this.pruneStaleHandles();
        return this.processesByHandle.get(handle >>> 0)?.pid ?? null;
    }

    /** What a process handle names, for the APIs that report on the process itself. */
    describeProcessHandle(handle: number): {
        pid: number; imageName: string; imagePath?: string; commandLine: string; currentDirectory: string;
    } | null {
        this.pruneStaleHandles();
        const p = this.processesByHandle.get(handle >>> 0);
        return p ? {
            pid: p.pid, imageName: p.imageName, imagePath: p.imagePath,
            commandLine: p.commandLine, currentDirectory: p.currentDirectory,
        } : null;
    }

    hasProcessHandle(handle: number): boolean {
        this.pruneStaleHandles();
        return this.processesByHandle.has(handle >>> 0);
    }

    getThreadIdByHandle(handle: number): number | null {
        this.pruneStaleHandles();
        return this.threadsByHandle.get(handle >>> 0)?.threadId ?? null;
    }

    hasThreadHandle(handle: number): boolean {
        this.pruneStaleHandles();
        return this.threadsByHandle.has(handle >>> 0);
    }

    duplicateHandle(sourceHandle: number): number | null {
        this.pruneStaleHandles();
        const process = this.processesByHandle.get(sourceHandle >>> 0);
        if (process) {
            return this.createProcessAliasHandle(process);
        }

        const thread = this.threadsByHandle.get(sourceHandle >>> 0);
        if (thread) {
            return this.createThreadAliasHandle(thread);
        }

        return null;
    }

    getThreadContext(handle: number): VirtualThreadContext | null {
        this.pruneStaleHandles();
        const thread = this.threadsByHandle.get(handle >>> 0);
        if (!thread) return null;
        return { ...thread.context };
    }

    setThreadContext(handle: number, partial: Partial<VirtualThreadContext>): boolean {
        this.pruneStaleHandles();
        const thread = this.threadsByHandle.get(handle >>> 0);
        if (!thread || thread.terminated) return false;

        if (partial.edi !== undefined) thread.context.edi = partial.edi >>> 0;
        if (partial.esi !== undefined) thread.context.esi = partial.esi >>> 0;
        if (partial.ebx !== undefined) thread.context.ebx = partial.ebx >>> 0;
        if (partial.edx !== undefined) thread.context.edx = partial.edx >>> 0;
        if (partial.ecx !== undefined) thread.context.ecx = partial.ecx >>> 0;
        if (partial.eax !== undefined) thread.context.eax = partial.eax >>> 0;
        if (partial.ebp !== undefined) thread.context.ebp = partial.ebp >>> 0;
        if (partial.eip !== undefined) thread.context.eip = partial.eip >>> 0;
        if (partial.eflags !== undefined) thread.context.eflags = partial.eflags >>> 0;
        if (partial.esp !== undefined) thread.context.esp = partial.esp >>> 0;

        return true;
    }

    /**
     * Owning pid of a thread handle. A launcher that created a child SUSPENDED holds only
     * hThread until it resumes it, so the process behind that handle has to be reachable
     * from the handle alone.
     */
    getProcessIdByThreadHandle(handle: number): number | null {
        this.pruneStaleHandles();
        return this.threadsByHandle.get(handle >>> 0)?.processPid ?? null;
    }

    resumeThread(handle: number, preparation?: ChildProcessPreparation): number | null {
        this.pruneStaleHandles();
        const thread = this.threadsByHandle.get(handle >>> 0);
        if (!thread) return null;
        if (thread.terminated) return 0xFFFFFFFF;

        const prev = thread.suspendCount >>> 0;
        if (thread.suspendCount > 0) {
            thread.suspendCount--;
        }

        if (thread.suspendCount === 0) {
            this.startThreadExecution(thread, preparation);
        }

        return prev;
    }

    suspendThread(handle: number): number | null {
        this.pruneStaleHandles();
        const thread = this.threadsByHandle.get(handle >>> 0);
        if (!thread) return null;
        if (thread.terminated) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_HANDLE);
            return 0xFFFFFFFF;
        }

        const prev = thread.suspendCount >>> 0;
        if (prev >= MAXIMUM_SUSPEND_COUNT) {
            System.getInstance().scheduler.setLastError(ERROR_SIGNAL_REFUSED);
            return 0xFFFFFFFF;
        }
        thread.suspendCount++;
        if (thread.runtimeBacked && prev === 0) {
            thread.started = false;
            this.processesByPid.get(thread.processPid)?.runtime?.holdStartup?.();
        }
        if (thread.autoExitTimerId !== null) {
            clearTimeout(thread.autoExitTimerId);
            thread.autoExitTimerId = null;
        }
        return prev;
    }

    terminateProcess(handle: number, exitCode: number): boolean {
        this.pruneStaleHandles();
        const process = this.processesByHandle.get(handle >>> 0);
        if (!process) return false;
        if (process.runtime && !process.terminated) {
            process.runtime.terminate(exitCode);
            return true;
        }
        this.completeProcess(process, exitCode);
        return true;
    }

    private completeProcess(process: VirtualProcessRecord, exitCode: number): void {
        // By TID, not by handle: pruneStaleHandles() drops closed handles from
        // threadsByHandle but never from threadsByTid, so a guest that closed its
        // primary-thread handle would otherwise leave that thread un-terminated here.
        const thread = this.threadsByTid.get(process.primaryThreadId);
        if (thread) {
            this.setThreadTerminated(thread, exitCode);
        }
        this.setProcessTerminated(process, exitCode);
        process.runtime = undefined;
    }

    /** The closure owns a process record, not a handle that the guest may close or a reused PID. */
    bindRuntime(pid: number, runtime: ChildRuntime): (exitCode: number) => void {
        const process = this.processesByPid.get(pid);
        if (!process || process.terminated) throw new Error(`Cannot bind child runtime to pid ${pid}`);
        process.runtime = runtime;
        const primary = this.threadsByTid.get(process.primaryThreadId);
        if (primary && primary.suspendCount === 0) runtime.resume?.(primary.startupPreparation);
        return exitCode => {
            if (this.processesByPid.get(pid) !== process || process.runtime !== runtime) return;
            this.pruneStaleHandles();
            this.completeProcess(process, exitCode);
        };
    }

    isRuntimeCurrent(pid: number, runtime: object): boolean {
        return this.processesByPid.get(pid)?.runtime === runtime;
    }

    terminateThread(handle: number, exitCode: number): boolean {
        this.pruneStaleHandles();
        const thread = this.threadsByHandle.get(handle >>> 0);
        if (!thread) return false;

        const process = this.processesByPid.get(thread.processPid);
        // Another worker's thread: nothing here can stop it, and pretending would signal
        // its handle while it keeps running.
        if (process?.foreign) return false;
        if (process?.runtime && !process.terminated) {
            process.runtime.terminate(exitCode);
            return true;
        }
        this.setThreadTerminated(thread, exitCode);
        if (process) {
            this.setProcessTerminated(process, exitCode);
        }
        return true;
    }

    getExitCodeProcess(handle: number): number | null {
        this.pruneStaleHandles();
        const process = this.processesByHandle.get(handle >>> 0);
        if (!process) return null;
        return process.terminated ? process.exitCode >>> 0 : STILL_ACTIVE;
    }

    getExitCodeThread(handle: number): number | null {
        this.pruneStaleHandles();
        const thread = this.threadsByHandle.get(handle >>> 0);
        if (!thread) return null;
        return thread.terminated ? thread.exitCode >>> 0 : STILL_ACTIVE;
    }

    listProcessSnapshotEntries(): VirtualProcessSnapshotEntry[] {
        this.pruneStaleHandles();
        const list: VirtualProcessSnapshotEntry[] = [];
        for (const process of this.processesByPid.values()) {
            if (process.terminated) continue;
            list.push({
                pid: process.pid >>> 0,
                parentPid: process.parentPid >>> 0,
                exeName: process.imageName || 'child.exe',
            });
        }
        return list;
    }

    listThreadSnapshotEntries(): VirtualThreadSnapshotEntry[] {
        this.pruneStaleHandles();
        const list: VirtualThreadSnapshotEntry[] = [];
        for (const thread of this.threadsByTid.values()) {
            if (thread.terminated) continue;
            list.push({
                tid: thread.threadId >>> 0,
                ownerPid: thread.processPid >>> 0,
                basePri: 8,
            });
        }
        return list;
    }

    /**
     * Describe a process or thread handle for a child that inherits it, or null when the
     * handle names neither. The child re-creates it with adoptForeign().
     */
    describeForInheritance(handle: number): ForeignHandleDescription | null {
        this.pruneStaleHandles();
        const self = VIRTUAL_CURRENT_PROCESS_ID;
        const describe = (p: VirtualProcessRecord, kind: 'process' | 'thread', terminated: boolean, exitCode: number, tid?: number): ForeignHandleDescription => ({
            kind, pid: p.pid, tid, terminated, exitCode,
            ownerPid: p.foreign ? p.foreign.ownerPid : p.isCurrentProcess ? p.pid : self,
            imageName: p.imageName, imagePath: p.imagePath, commandLine: p.commandLine, currentDirectory: p.currentDirectory,
        });
        const process = this.processesByHandle.get(handle >>> 0);
        if (process) return describe(process, 'process', process.terminated, process.exitCode);
        const thread = this.threadsByHandle.get(handle >>> 0);
        const owner = thread ? this.processesByPid.get(thread.processPid) : undefined;
        if (thread && owner) return describe(owner, 'thread', thread.terminated, thread.exitCode, thread.threadId);
        return null;
    }

    /**
     * Install an inherited process or thread handle at the value the parent used, naming a
     * process that runs in another worker. Returns false when the value is already taken.
     */
    adoptForeign(handle: number, description: ForeignHandleDescription, access: number): boolean {
        this.pruneStaleHandles();
        const system = System.getInstance();
        const event = { kind: 'event' as const, manualReset: true, signaled: description.terminated };
        if (!system.scheduler.syncObjects.adoptAt(handle, event, { grantedAccess: access, flags: 0 })) return false;
        let process = this.processesByPid.get(description.pid);
        if (!process) {
            process = {
                handle: handle >>> 0, pid: description.pid, parentPid: 0,
                imageName: description.imageName, imagePath: description.imagePath,
                commandLine: description.commandLine, currentDirectory: description.currentDirectory,
                terminated: description.terminated, exitCode: description.terminated ? description.exitCode >>> 0 : STILL_ACTIVE,
                primaryThreadHandle: 0, primaryThreadId: description.kind === 'thread' ? description.tid ?? 0 : 0,
                isCurrentProcess: false, foreign: { ownerPid: description.ownerPid },
            };
            this.processesByPid.set(process.pid, process);
        }
        if (description.kind === 'process') {
            this.processesByHandle.set(handle >>> 0, process);
            return true;
        }
        // Thread ids are per process here (another worker's scheduler counts from 1 too), so
        // a foreign thread is never entered in threadsByTid, where OpenThread would find it
        // in place of this process's own thread of the same number.
        const tid = description.tid ?? 0;
        let thread = [...this.threadsByHandle.values()].find(t => t.processPid === description.pid && t.threadId === tid);
        if (!thread) {
            thread = {
                handle: handle >>> 0, threadId: tid, processPid: description.pid, suspendCount: 0,
                started: true, terminated: description.terminated,
                exitCode: description.terminated ? description.exitCode >>> 0 : STILL_ACTIVE,
                autoExitTimerId: null, runtimeBacked: false, context: this.createDefaultThreadContext(),
            };
        }
        this.threadsByHandle.set(handle >>> 0, thread);
        return true;
    }

    /** A foreign process exited: signal every handle to it and to its threads. */
    foreignProcessExited(pid: number, exitCode: number | undefined): void {
        const process = this.processesByPid.get(pid >>> 0);
        if (!process?.foreign || process.terminated) return;
        this.pruneStaleHandles();
        // A death notice without a code (a worker that vanished) reads as a crash, not success.
        const code = (exitCode ?? 1) >>> 0;
        for (const thread of new Set(this.threadsByHandle.values())) if (thread.processPid === process.pid) this.setThreadTerminated(thread, code);
        this.setProcessTerminated(process, code);
    }

    /** The foreign process behind a handle, for the APIs that must ask its owner. */
    foreignProcessOf(handle: number): { pid: number; ownerPid: number; terminated: boolean } | null {
        this.pruneStaleHandles();
        const process = this.processesByHandle.get(handle >>> 0);
        return process?.foreign ? { pid: process.pid, ownerPid: process.foreign.ownerPid, terminated: process.terminated } : null;
    }

    /** TerminateProcess asked for by another process holding an inherited handle to our child. */
    terminateChildByPid(pid: number, exitCode: number): boolean {
        const process = this.processesByPid.get(pid >>> 0);
        if (!process || process.isCurrentProcess || process.foreign || process.terminated) return false;
        if (process.runtime) { process.runtime.terminate(exitCode); return true; }
        this.completeProcess(process, exitCode);
        return true;
    }

    /** Drop every virtual child process/thread on game switch. */
    reset(): void {
        for (const process of this.processesByPid.values()) process.runtime?.cancel();
        for (const thread of this.threadsByHandle.values()) {
            if (thread.autoExitTimerId !== null) {
                clearTimeout(thread.autoExitTimerId);
                thread.autoExitTimerId = null;
            }
        }
        this.processesByHandle.clear();
        this.processesByPid.clear();
        this.threadsByHandle.clear();
        this.threadsByTid.clear();
        this.nextTid = 0x100000;
        this.currentProcessHandle = 0;
    }
}

// @refuse(child process handles are not part of a v1 savestate)
const virtualProcessManager = new VirtualProcessManager();

export const getVirtualProcessManager = (): VirtualProcessManager => virtualProcessManager;
