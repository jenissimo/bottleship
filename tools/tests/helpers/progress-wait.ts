/**
 * Waits that are bounded by PROGRESS, not by wall-clock.
 *
 * A fixed `Date.now() + N` deadline measures host speed: on a loaded machine work that is
 * advancing normally overruns it. Here the deadline is an idle window over a named progress
 * signal: every change of the sample restarts it, so the wait fails only when the work stops
 * moving. A generous absolute cap still ends a livelock whose signal never stops changing.
 */
export type ProgressSample = number | string | boolean | bigint | null | undefined | readonly ProgressSample[];

export interface ProgressSignal {
    /** What moves while the awaited condition is being produced, e.g. "relay packets". */
    readonly name: string;
    sample(): ProgressSample | Promise<ProgressSample>;
}

export interface WaitBounds {
    /** Fail when the signal has not changed for this long. */
    idleMs?: number;
    /** Fail after this long even while the signal keeps changing. */
    capMs?: number;
    pollMs?: number;
}

export const DEFAULT_IDLE_MS = 5000;
export const DEFAULT_CAP_MS = 60_000;

export function progress(name: string, sample: () => ProgressSample | Promise<ProgressSample>): ProgressSignal {
    return { name, sample };
}

/** One signal that moves when any of its parts moves. */
export function anyProgress(...signals: ProgressSignal[]): ProgressSignal {
    return progress(signals.map(signal => signal.name).join(" | "), async () => Promise.all(signals.map(signal => signal.sample())));
}

/** A counter a fixture bumps whenever the code under test does observable work. */
export function progressCounter(name: string): ProgressSignal & { bump(by?: number): void; readonly count: number } {
    let count = 0;
    return { name, sample: () => count, bump(by = 1) { count += by; }, get count() { return count; } };
}

const emitCounts = Symbol.for("bottleship.test.emitterProgress");
/** Every event any instance of an EventEmitter class emits: progress for per-test driver instances. */
export function emitterProgress(name: string, type: { prototype: object }): ProgressSignal {
    const proto = type.prototype as { emit(...args: unknown[]): boolean; [emitCounts]?: { events: number } };
    if (!Object.prototype.hasOwnProperty.call(proto, emitCounts)) {
        const counter = { events: 0 }, emit = proto.emit;
        proto[emitCounts] = counter;
        // Observation only: count and forward.
        proto.emit = function (this: unknown, ...args: unknown[]) { counter.events++; return emit.apply(this, args); };
    }
    const counter = proto[emitCounts]!;
    return progress(name, () => counter.events);
}

function render(sample: ProgressSample): string {
    return JSON.stringify(sample, (_key, value) => typeof value === "bigint" ? value.toString() + "n" : value) ?? "undefined";
}

export async function untilProgress(check: () => boolean | Promise<boolean>, label: string, signal: ProgressSignal, bounds: WaitBounds = {}): Promise<void> {
    const idleMs = bounds.idleMs ?? DEFAULT_IDLE_MS, capMs = Math.max(idleMs, bounds.capMs ?? DEFAULT_CAP_MS), pollMs = bounds.pollMs ?? 2;
    const start = Date.now();
    let last = render(await signal.sample()), movedAt = start, moves = 0;
    while (!(await check())) {
        const now = Date.now(), current = render(await signal.sample());
        if (current !== last) { last = current; movedAt = now; moves++; }
        const seen = `${signal.name} last ${last} (${moves} changes, last ${now - movedAt} ms ago, ${now - start} ms total)`;
        if (now - movedAt >= idleMs) throw new Error(`Stalled: ${label}: no progress for ${idleMs} ms; ${seen}`);
        if (now - start >= capMs) throw new Error(`Cap: ${label}: still unmet after ${capMs} ms of progress; ${seen}`);
        await new Promise(resolve => setTimeout(resolve, pollMs));
    }
}

/** Binds a file's progress signal once, so call sites read `await until(check, "label")`. */
export function waitOn(signal: ProgressSignal, defaults: WaitBounds = {}) {
    return (check: () => boolean | Promise<boolean>, label: string = String(check).slice(0, 120), bounds: WaitBounds = {}) =>
        untilProgress(check, label, signal, { ...defaults, ...bounds });
}
