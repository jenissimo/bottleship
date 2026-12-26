/**
 * The span in which queued write-buffer entries are being applied.
 *
 * Guest code runs ahead of its queue, so between two entries the state is one the guest has
 * already left behind; only after the last entry do both agree. Work that must see them agree
 * waits for that point here.
 */

// @transient(empty outside a drain, which never spans a savestate)
let depth = 0;
// @transient(empty outside a drain, which never spans a savestate)
const atEnd: Array<() => void> = [];

export const ringDrainActive = (): boolean => depth !== 0;

/** Run `work` once the drain in progress has applied its last entry. */
export function afterRingDrain(work: () => void): void {
    atEnd.push(work);
}

/** The setters a split front has put off (dispatcher.drainSplitRing). */
export interface HeldSetters {
    waiting(): boolean;
    apply(): void;
}

// @transient(wiring: bound again with the split client)
let held: HeldSetters | null = null;

export function bindHeldSetters(source: HeldSetters | null): void {
    held = source;
}

/** Outside a drain: some setter the guest has already called has not run yet. */
export const heldSettersWaiting = (): boolean => held !== null && held.waiting();

export function applyHeldSetters(): void {
    held?.apply();
}

export function ringDrainBegin(): void {
    depth++;
}

export function ringDrainEnd(): void {
    if (--depth !== 0 || atEnd.length === 0) return;
    for (const work of atEnd.splice(0)) work();
}
