/**
 * Connects the events, mutexes and semaphores of this process, and their names, to those of the
 * other processes of the session. A process that never starts another one has no table.
 *
 * PulseEvent on an auto-reset event reaches only the threads of its own process: the pulse is over
 * before another process looks.
 */
import { Logger, LogCategory } from '../../core/logger';
import { currentProcessId } from '../../core/process-identity';
import { SessionObjects } from '../../core/scheduler/session-objects';
import type { KernelSyncObject } from '../../core/scheduler/types';
import { System } from '../../core/system';
import { namedObjects } from './named-objects';

// @transient(a savestate does not cover several processes)
let session: SessionObjects | null = null;
// @transient(a savestate does not cover several processes)
const slots = new WeakMap<KernelSyncObject, number>();
// @transient(a savestate does not cover several processes)
const objects = new Map<number, KernelSyncObject>();

function link(object: KernelSyncObject, slot: number): KernelSyncObject {
    slots.set(object, slot);
    objects.set(slot, object);
    return object;
}

/** The table for a child process. `buffer` is the one that the parent gave to this process. */
export function connectObjects(tell: (pid: number, slot: number) => void, buffer?: SharedArrayBuffer): SharedArrayBuffer {
    const { scheduler, resourceProvider } = System.getInstance();
    if (session) return session.buffer;
    const table = session = new SessionObjects(currentProcessId, buffer);
    const whole = <T>(step: () => T): T => table.whole(step);
    scheduler.syncObjects.shared = {
        whole,
        signalled(object) {
            const slot = slots.get(object);
            if (slot !== undefined) for (const pid of table.holders(slot)) if (pid !== currentProcessId) tell(pid, slot);
        },
    };
    resourceProvider.onLastHandleClosed = object => {
        const slot = slots.get(object as KernelSyncObject);
        if (slot === undefined) return;
        slots.delete(object as KernelSyncObject);
        objects.delete(slot);
        table.release(slot);
    };
    namedObjects.join({
        whole,
        kindOf(name) {
            const slot = table.find(name);
            return slot < 0 ? undefined : table.kindOf(slot);
        },
        open(name) {
            const object = openObject(table.find(name)), handle = object ? scheduler.syncObjects.adopt(object) : 0;
            if (!object || !handle) return undefined;
            switch (object.kind) {
                case 'event': return { handle, manualReset: object.manualReset, initialState: object.signaled };
                case 'semaphore': return { handle, initialCount: object.count, maximumCount: object.max };
                default: return { handle };
            }
        },
        publish: shareObject,
    });
    return table.buffer;
}

/** The slot of the object that `handle` names, after it has moved there. -1 when it cannot be shared. */
export function shareObject(handle: number, name = ''): number {
    const object = session && System.getInstance().scheduler.syncObjects.keepInJs(handle);
    if (!session || !object) return -1;
    const known = slots.get(object);
    if (known !== undefined) return known;
    const slot = session.add(object, name);
    if (slot >= 0) link(object, slot);
    else Logger.warn(LogCategory.KERNEL32, `${object.kind} 0x${handle.toString(16)} ${JSON.stringify(name)} stays private to this process: no room in the table, or its name is too long`);
    return slot;
}

/** Keeps the object for a child that is about to start. */
export function holdForChild(slot: number, childPid: number): boolean {
    return session?.hold(slot, childPid) ?? false;
}

/** This process's object for a slot. */
export function openObject(slot: number): KernelSyncObject | null {
    if (!session || slot < 0) return null;
    const known = objects.get(slot);
    if (known) return known;
    if (session.hold(slot)) return link(session.open(slot), slot);
    Logger.warn(LogCategory.KERNEL32, `Shared object ${slot}: too many processes hold it`);
    return null;
}

/** Another process signalled the object. */
export function objectSignalled(slot: number): void {
    const object = objects.get(slot);
    if (object) System.getInstance().scheduler.signalShared(object);
}

export function processEnded(pid: number): void {
    if (!session) return;
    session.processEnded(pid);
    if (pid === currentProcessId) return;
    // The threads that wait for a mutex of the process get it now.
    for (const object of [...objects.values()]) if (object.kind === 'mutex') System.getInstance().scheduler.signalShared(object);
}

export function disconnectObjects(): void {
    if (!session) return;
    const { scheduler, resourceProvider } = System.getInstance();
    session.processEnded(currentProcessId);
    session = null;
    objects.clear();
    scheduler.syncObjects.shared = null;
    resourceProvider.onLastHandleClosed = null;
    namedObjects.join(null);
}
