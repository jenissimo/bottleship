/**
 * Keeps one guest present in flight on the render worker. A present returns to the
 * guest once its frame is submitted; the next one first waits for that frame, so the
 * guest overlaps the worker by exactly one frame and never queues more.
 */
export class PresentPipeline {
    private inFlight: Promise<void> | null = null;

    /** The previous frame's completion, or undefined when nothing is outstanding. */
    previous(): Promise<void> | undefined {
        return this.inFlight ?? undefined;
    }

    /** Track a submitted frame. `done` must already include the frame's bookkeeping. */
    track(done: Promise<unknown>): void {
        const clear = () => { if (this.inFlight === settled) this.inFlight = null; };
        const settled: Promise<void> = done.then(clear, clear);
        this.inFlight = settled;
    }
}
