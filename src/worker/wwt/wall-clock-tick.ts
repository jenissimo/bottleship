/** Publish an elapsed wall-clock sample shared by the CPU and ticker workers. */
export function publishWwtWallTick(cell: Uint32Array, elapsedMs: number): void {
    const next = Math.min(0xffffffff, Math.max(0, Math.floor(elapsedMs)));
    let previous = Atomics.load(cell, 0);
    while (next > previous) {
        const observed = Atomics.compareExchange(cell, 0, previous, next);
        if (observed === previous) return;
        previous = observed;
    }
}
