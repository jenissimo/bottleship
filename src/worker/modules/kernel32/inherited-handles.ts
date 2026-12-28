/**
 * Handle inheritance across CreateProcess (bInheritHandles = TRUE).
 *
 * Win32 contract (CreateProcess, "Inheritance" / SECURITY_ATTRIBUTES.bInheritHandle /
 * SetHandleInformation(HANDLE_FLAG_INHERIT)): every handle the parent marked inheritable
 * is duplicated into the child's handle table AT THE SAME VALUE, naming the same object
 * with the same access. The parent passes the value itself — on the command line, in the
 * environment, through IPC — so the child must find it there, and a wait on it must see the
 * object's real state, including changes made later by another process.
 *
 * Here each process is its own worker with its own handle table and sync objects, so an
 * inherited handle is re-created in the child at the parent's value:
 *   - process / thread handles become foreign records in the child's VirtualProcessManager,
 *     signalled when the process-IPC layer reports that pid dead (with its exit code);
 *     TerminateProcess on one asks the process that holds the target's runtime.
 *   - events, mutexes and semaphores are one object for all their holders (shared-objects.ts).
 *   - anything else (file, pipe, section, ...) is NOT carried yet; the
 *     parent logs each such handle once, and the child sees ERROR_INVALID_HANDLE as before.
 */
import { Logger, LogCategory } from '../../core/logger';
import { System } from '../../core/system';
import { getProcessIpc, type ProcessIpc } from '../../core/process-ipc';
import { currentProcessId } from '../../core/process-identity';
import type { InheritedHandleSpec } from '../../core/child-process';
import type { KernelThreadObject } from '../../core/scheduler/types';
import { connectObjects, disconnectObjects, holdForChild, objectSignalled, openObject, processEnded, shareObject } from './shared-objects';
import { getVirtualProcessManager } from './process/virtual-process-manager';
import { Mem } from '../../core/memory/mem-accessor';

const STILL_ACTIVE = 259;
const TOPIC = 'kernel32.inherited-handles';

type Message =
    | { op: 'signalled'; slot: number }
    | { op: 'terminate'; pid: number; exitCode: number };

// @transient(cross-worker relay state)
let service: { ipc: ProcessIpc; generation: number } | null = null;
// @transient(diagnostics)
const reportedUncarried = new Set<string>();

const tell = (pid: number, slot: number): void => { getProcessIpc().post(pid, TOPIC, { op: 'signalled', slot } satisfies Message); };

function serve(payload: unknown): unknown {
    const message = payload as Message;
    switch (message?.op) {
        case 'signalled':
            objectSignalled(message.slot);
            return true;
        case 'terminate':
            return getVirtualProcessManager().terminateChildByPid(message.pid, message.exitCode >>> 0);
    }
    return false;
}

/** The objects and names of this process, for a child that is about to start or from the parent of this one. */
export function shareObjects(buffer?: SharedArrayBuffer): SharedArrayBuffer | undefined {
    return ensureService() ? connectObjects(tell, buffer) : undefined;
}

/** The relay topic and the process-exit hook, once per guest lifetime of this process. */
function ensureService(): ProcessIpc | null {
    const ipc = getProcessIpc();
    if (service?.ipc === ipc && service.generation === ipc.guestGeneration) return ipc;
    try {
        ipc.register(TOPIC, serve);
    } catch (error) {
        Logger.warn(LogCategory.KERNEL32, `Inherited handles: IPC service unavailable (${error})`);
        return null;
    }
    if (service?.ipc !== ipc) {
        ipc.onProcessExit((pid, exitCode) => {
            getVirtualProcessManager().foreignProcessExited(pid, exitCode);
            processEnded(pid);
        });
    }
    service = { ipc, generation: ipc.guestGeneration };
    return ipc;
}

/**
 * The parent's half: describe every inheritable handle for the child `childPid`.
 * `exclude` holds handles CreateProcess made for this very child — Windows creates those
 * after the child's handle table is populated, so the child never inherits its own handles.
 */
export function collectInheritedHandles(childPid: number, exclude: readonly number[] = []): InheritedHandleSpec[] {
    const system = System.getInstance();
    const provider = system.resourceProvider;
    const manager = getVirtualProcessManager();
    const specs: InheritedHandleSpec[] = [];
    for (const handle of provider.inheritableKernelHandles()) {
        if (exclude.includes(handle)) continue;
        const access = provider.getHandleAttributes(handle)?.grantedAccess ?? 0x001fffff;
        const foreign = manager.describeForInheritance(handle);
        if (foreign) {
            specs.push({ handle, access, ...foreign });
            continue;
        }
        const object = provider.getKernelObject(handle) as { kind?: string } | null;
        if (object?.kind === 'thread') {
            // A handle to one of THIS process's own threads (DuplicateHandle of
            // GetCurrentThread() is how a launcher says "wait for me"). The child learns of
            // its end when this process exits; an earlier exit of a secondary thread is not
            // relayed yet, so such a wait completes late rather than early.
            const thread = object as KernelThreadObject;
            specs.push({
                handle, access, kind: 'thread', pid: currentProcessId, tid: thread.threadId, ownerPid: currentProcessId,
                imageName: system.executableName || 'app.exe', imagePath: system.executablePath || undefined,
                commandLine: system.executableArgs || '', currentDirectory: system.fileSystem.currentDir,
                terminated: thread.terminated === true, exitCode: thread.exitCode ?? STILL_ACTIVE,
            });
            continue;
        }
        if (object?.kind === 'event' || object?.kind === 'mutex' || object?.kind === 'semaphore') {
            if (!shareObjects()) continue;
            const slot = shareObject(handle);
            // Held for the child from now on: the parent may close its handle before the child starts.
            if (slot >= 0 && holdForChild(slot, childPid)) specs.push({ handle, access, kind: object.kind, slot });
            continue;
        }
        const kind = object?.kind ?? 'unknown';
        if (!reportedUncarried.has(kind)) {
            reportedUncarried.add(kind);
            Logger.warn(LogCategory.KERNEL32,
                `CreateProcess(bInheritHandles): inheritable ${kind} handle 0x${handle.toString(16)} is not carried to the child ` +
                `(only process, thread, event, mutex and semaphore handles cross workers); the child will see ERROR_INVALID_HANDLE for it`);
        }
    }
    if (specs.length) ensureService();
    return specs;
}

/** The child's half: install every inherited handle at its parent's value. Returns how many. */
export function adoptInheritedHandles(specs: readonly InheritedHandleSpec[]): number {
    if (!specs.length) return 0;
    const system = System.getInstance();
    const manager = getVirtualProcessManager();
    const ipc = ensureService();
    let adopted = 0;
    for (const spec of specs) {
        // The child's entry is a copy of the parent's, inherit attribute included (Wine's
        // copy_handle_table copies only inheritable entries and keeps their attributes), so
        // a grandchild started with bInheritHandles inherits it again.
        const attributes = { grantedAccess: spec.access >>> 0, flags: 1 };
        let ok = false;
        if ('slot' in spec) {
            const object = openObject(spec.slot);
            ok = !!object && system.scheduler.syncObjects.adoptAt(spec.handle, object, attributes);
        } else {
            ok = manager.adoptForeign(spec.handle, spec, spec.access);
            if (ok) system.resourceProvider.setHandleAttributes(spec.handle, attributes);
            // A death the parent had already been told about is in the spec; one that
            // happened since reaches us on the IPC link the parent opened before booting us.
            if (ok && !spec.terminated && ipc?.hasExited(spec.pid)) manager.foreignProcessExited(spec.pid, undefined);
        }
        if (ok) adopted++;
        else Logger.warn(LogCategory.KERNEL32, `Inherited ${spec.kind} handle 0x${spec.handle.toString(16)} could not be installed (value in use)`);
    }
    Logger.log(LogCategory.KERNEL32, `Adopted ${adopted}/${specs.length} inherited handles: ` +
        specs.map(s => `0x${s.handle.toString(16)}=${s.kind}${'pid' in s ? `(pid ${s.pid})` : ''}`).join(', '));
    return adopted;
}

/**
 * TerminateProcess on an inherited handle to a process another worker runs: ask the
 * process that holds its runtime. Resolves to whether the target was terminated.
 */
export async function terminateForeignProcess(pid: number, ownerPid: number, exitCode: number): Promise<boolean> {
    const ipc = ensureService();
    if (!ipc || ownerPid === pid) return false;
    try {
        return (await ipc.request(ownerPid, TOPIC, { op: 'terminate', pid, exitCode } satisfies Message)) === true;
    } catch {
        return false;
    }
}

/**
 * Session reset: the shared objects belonged to handle tables that no longer exist. The IPC
 * registration is left alone — it is per guest lifetime and ensureService renews it.
 */
export function resetInheritedHandleState(): void {
    disconnectObjects();
    reportedUncarried.clear();
}
