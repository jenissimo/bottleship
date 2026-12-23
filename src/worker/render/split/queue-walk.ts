/**
 * Walk a shipped split queue in order: ring entries go to their handlers by function id,
 * the split record id goes to the replayer. Every handler sees `ptr` at the entry's first word
 * after the id — the same contract as the dispatcher's drain.
 */

import { wbufEntryStride } from "../../core/thunking/wbuf-format";

export type QueueHandler = (mem8: Uint8Array, mem32: Uint32Array, ptr: number) => void;

/** What must settle before the entry at `ptr` may run; null when it may run now. */
export type EntryGate = (mem32: Uint32Array, ptr: number) => Promise<void> | null;

/**
 * Does this dispatcher method bind a ring handler? The render worker keeps the handlers such
 * calls carry. A rule and not a list: a handler it misses is a call the twin silently never sees.
 */
export function isRingRegistration(method: string): boolean {
    return method === "registerDeferredWriteBufHandler" || /^register\w*WriteBufferFunction$/.test(method);
}

export interface QueueWalkResult {
    entries: number;
    records: number;
    unknown: number;
    /** Offset of an entry with no usable stride; the rest of the batch cannot be parsed. */
    malformedAt: number;
    handlerThrows: number;
    firstThrow: string | null;
    /** The walk stopped before the entry at `offset`: walk on from there once `settled` resolves. */
    paused: { offset: number; settled: Promise<void> } | null;
}

export function walkSplitQueue(
    u8: Uint8Array,
    u32: Uint32Array,
    end: number,
    handlers: ReadonlyArray<QueueHandler | null>,
    argCounts: Int32Array,
    splitRecordId: number,
    onRecord: QueueHandler,
    gates: ReadonlyArray<EntryGate | null> = [],
    from = 0,
): QueueWalkResult {
    const out: QueueWalkResult = {
        entries: 0, records: 0, unknown: 0, malformedAt: -1, handlerThrows: 0, firstThrow: null, paused: null,
    };
    let off = from;
    while (off < end) {
        const id = u32[off >> 2]! >>> 0;
        const argCount = id < argCounts.length ? argCounts[id]! : 0;
        const stride = argCount > 0 ? wbufEntryStride(u32, 0, off, argCount) : -1;
        if (stride <= 0 || off + stride > end) {
            out.malformedAt = off;
            break;
        }
        const settled = gates[id]?.(u32, off + 4);
        if (settled) {
            out.paused = { offset: off, settled };
            break;
        }
        out.entries++;
        try {
            if (id === splitRecordId) {
                out.records++;
                onRecord(u8, u32, off + 4);
            } else {
                const handler = handlers[id];
                if (handler) handler(u8, u32, off + 4);
                else out.unknown++;
            }
        } catch (e) {
            if (out.handlerThrows++ === 0) out.firstThrow = `entry ${id} at +${off}: ${String(e)}`;
        }
        off += stride;
    }
    return out;
}
