export interface CallSampleCursor {
    generation: number;
    calls: number;
}

/** Take two snapshots less than 2^32 indirect calls apart. The counter wraps,
 *  but the ring length divides the number of samples in a full counter cycle. */
export function readCallSamples(
    layout: Record<string, number>, words: Int32Array, cpu: number,
    generation: number, after?: CallSampleCursor,
) {
    const { CALL_SAMPLES: base, CALL_SAMPLE_PERIOD: period, CALL_SAMPLE_CAPACITY: capacity,
        EVENT_COUNTERS: events, EVENT_COUNT: count, SIZE: size } = layout;
    if (base === undefined) return null;
    if (![base, period, capacity, events, count, size].every(Number.isSafeInteger)
        || base % 4 || events % 4 || events < 0 || count < 4 || events + count * 4 > base
        || capacity < 1 || capacity > 65536 || period < 1 || 2 ** 32 % (period * capacity) !== 0
        || base + capacity * 16 > size || cpu + size > words.byteLength) {
        throw new Error("Invalid WWT call sample layout");
    }
    const calls = words[(cpu + events) / 4 + 3] >>> 0;
    const cursor = { generation, calls };
    if (after === undefined) return { cursor, period, dropped: 0, samples: new Uint32Array(0) };
    if (after?.generation !== generation || !Number.isInteger(after.calls) || after.calls !== (after.calls >>> 0)) {
        throw new Error("Invalid or stale WWT call sample cursor");
    }
    const delta = (calls - after.calls) >>> 0;
    const produced = Math.floor((after.calls % period + delta) / period);
    const kept = Math.min(capacity, produced);
    const end = Math.floor(calls / period);
    const first = (end + capacity + 1 - kept) % capacity;
    const start = (cpu + base) / 4;
    const head = Math.min(kept, capacity - first);
    const samples = new Uint32Array(kept * 4);
    samples.set(words.subarray(start + first * 4, start + (first + head) * 4));
    if (head < kept) samples.set(words.subarray(start, start + (kept - head) * 4), head * 4);
    return { cursor, period, dropped: produced - kept, samples };
}
