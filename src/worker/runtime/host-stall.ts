/**
 * Waits that stop a guest thread for the host's sake alone, such as a Present held back while the
 * render worker builds pipelines. Windows has no such pause: the app neither asked for it nor can
 * prepare for it. What keeps running on a clock of its own meanwhile, the sound output, is told.
 */

/** Shorter waits are frame pacing. An app that streams sound writes further ahead than this. */
export const HOST_STALL_ANNOUNCE_MS = 40;

type HostStallListener = (stalled: boolean) => void;

export class HostStall {
    private waits = 0;
    private announced = false;
    private timer: ReturnType<typeof setTimeout> | undefined;
    private readonly listeners = new Map<string, HostStallListener>();

    /** An announced stall is still going on. */
    get active(): boolean { return this.announced; }

    /** `name` identifies the listener: a module initialized again replaces its earlier self. */
    listen(name: string, listener: HostStallListener): void {
        this.listeners.set(name, listener);
    }

    /** `wait`, during which a guest thread is stopped. */
    during<T>(wait: Promise<T>): Promise<T> {
        if (this.waits++ === 0) this.timer = setTimeout(() => this.announce(true), HOST_STALL_ANNOUNCE_MS);
        return wait.finally(() => {
            if (--this.waits > 0) return;
            clearTimeout(this.timer);
            if (this.announced) this.announce(false);
        });
    }

    private announce(stalled: boolean): void {
        this.announced = stalled;
        for (const listener of this.listeners.values()) listener(stalled);
    }
}

// @transient(waits in progress in this worker; each ends with the host work it waits for)
export const hostStall = new HostStall();
