import type { WriteBufHandler } from "./thunk-dispatcher";

export interface WriteBufRunTables {
    /** By function id, like `ops`: who reads runs of this function's entries, and which of its operations it is. */
    readonly owners: ReadonlyArray<WriteBufRunConsumer | null>;
    readonly ops: Uint8Array;
}

/** Reads entries that follow one another off the ring in one loop, instead of a handler call for each. */
export interface WriteBufRunConsumer {
    readonly entries: number;
    readonly next: number;
    /** `offset` is the first entry, one of its own, and `head` the end. Returns the first entry that it left; `offset` declines. */
    run(mem8: Uint8Array, mem32: Uint32Array, base: number, offset: number, head: number, tables: WriteBufRunTables): number;
}

interface WriteBufRunBinding { consumer: WriteBufRunConsumer; op: number; }

/** @transient(a property of the handler functions) */
const bindings = new WeakMap<WriteBufHandler, WriteBufRunBinding>();

/** The handler still takes single entries: those of the deferred queue, and those between coalesced ones. */
export function bindWriteBufRun(handler: WriteBufHandler, consumer: WriteBufRunConsumer, op: number): WriteBufHandler {
    if (op < 1 || op > 255) throw new RangeError(`WBUF run opcode ${op} out of range`);
    bindings.set(handler, { consumer, op });
    return handler;
}

export function writeBufRunOf(handler: WriteBufHandler): WriteBufRunBinding | undefined {
    return bindings.get(handler);
}
