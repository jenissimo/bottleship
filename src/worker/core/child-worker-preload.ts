import type { VirtualFileSystem } from '../runtime/filesystem/vfs';
import type { ChildProcessRecord } from './child-process';

const SHORT_CHILD_MS = 5000;
const NEXT_LAUNCH_MS = 1000;

function spawn(url: string): Worker {
    return new Worker(url, { type: 'module', name: 'guest-child' });
}

/** Import the emulator ahead of a serial burst. Only the real launch may send child_boot. */
export class ChildWorkerPreload {
    private last?: { owner: VirtualFileSystem; url: string; record: ChildProcessRecord };
    private spare?: { worker: Worker; timer: ReturnType<typeof setTimeout> };

    constructor(private readonly idleMs = SHORT_CHILD_MS + NEXT_LAUNCH_MS) {}

    reset(): void {
        this.last = undefined;
        this.take()?.terminate();
    }

    private take(): Worker | undefined {
        if (!this.spare) return;
        const { worker, timer } = this.spare;
        this.spare = undefined;
        clearTimeout(timer);
        worker.onmessage = worker.onerror = worker.onmessageerror = null;
        return worker;
    }

    acquire(owner: VirtualFileSystem, record: ChildProcessRecord, eligible: boolean): Worker {
        const url = self.location.href;
        const enabled = eligible && !(globalThis as { __noChildWorkerPreload?: boolean }).__noChildWorkerPreload;
        const previous = this.last;
        const prior = previous?.record;
        const serial = enabled && previous?.owner === owner && previous.url === url &&
            prior?.finished !== undefined && prior.imagePath === record.imagePath &&
            prior.exitCode === 0 && !prior.session && !prior.stalled && !prior.needsSession &&
            prior.finished - prior.started <= SHORT_CHILD_MS &&
            record.started >= prior.finished && record.started - prior.finished <= NEXT_LAUNCH_MS;
        const ready = serial ? this.take() : undefined;
        this.reset();
        const child = ready ?? spawn(url);
        if (ready) record.workerPreloaded = true;
        if (enabled) this.last = { owner, url, record };
        if (serial) this.preload(url);
        return child;
    }

    private preload(url: string): void {
        let worker: Worker;
        try { worker = spawn(url); }
        catch { return; } // The foreground worker already exists. Speculation is optional.
        const discard = () => {
            // A queued timeout or error must never terminate an adopted worker or its successor.
            if (this.spare?.worker === worker) this.reset();
        };
        this.spare = { worker, timer: setTimeout(discard, this.idleMs) };
        worker.onerror = event => { event.preventDefault(); discard(); };
        worker.onmessageerror = discard;
        worker.onmessage = event => {
            if (event.data?.type === 'error' || event.data?.type === 'crash') discard();
        };
    }
}
