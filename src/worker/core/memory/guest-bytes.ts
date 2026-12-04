import { System } from "../system";

/**
 * Where render code finds the bytes a guest address names (a surface's `surfacePtr`, a
 * vertex pointer) and lands GPU-authored pixels. The default is guest RAM. A render twin
 * that has no guest memory supplies its own arena indexed by the addresses it stores, so
 * the same upload/readback code serves both without knowing which one it runs over.
 */
export interface GuestBytes {
    /** The view is guest RAM, so the region map, the thunk-code guard and Lock leases
     *  describe it. An arena has none of those; its owner validates what it hands out. */
    readonly isGuestMemory: boolean;
    /** A plain view for this turn, or null when there are no bytes. Re-derive after every
     *  await: guest RAM detaches on WASM growth, an arena is replaced when it grows. */
    view(): Uint8Array | null;
}

export const guestMemoryBytes: GuestBytes = {
    isGuestMemory: true,
    view: () => System.getInstance()?.process?.getCurrentMemory() ?? null,
};
