/**
 * A D3D8 render twin's own copy of the guest bytes it draws from (D3D8-PROFILE-DRAFT.md 3.3).
 *
 * The twin never reads guest memory: every buffer, texture level and CPU-written render
 * surface it registers gets storage here, at an offset the twin stores where the front stores
 * a guest pointer, and the bytes arrive through the call stream (Unlock payloads, UP draw
 * captures). Because the adapter and the shared executor address vertex and texel data as
 * (view, address), the draw code runs unchanged over this view.
 *
 * Offsets are 16-byte aligned and never 0 (a null address). Storage freed by a destroyed
 * resource is reused for one of the same size class; the view is replaced on growth, so it is
 * re-derived per use like guest memory.
 */

import type { GuestBytes } from "../../../core/memory/guest-bytes";

const ALIGN = 16;

export class D3D8TwinArena implements GuestBytes {
    readonly isGuestMemory = false;
    private bytes: Uint8Array;
    private top = ALIGN;
    /** Freed blocks by rounded size. */
    private readonly free = new Map<number, number[]>();
    private readonly sizes = new Map<number, number>();

    constructor(initialBytes = 1 << 20) {
        this.bytes = new Uint8Array(Math.max(ALIGN * 2, initialBytes));
    }

    view(): Uint8Array {
        return this.bytes;
    }

    get length(): number {
        return this.top;
    }

    /** A zero-filled block of `bytes`; its offset. */
    alloc(bytes: number): number {
        const size = Math.max(ALIGN, (bytes + ALIGN - 1) & ~(ALIGN - 1));
        const reuse = this.free.get(size);
        if (reuse && reuse.length > 0) {
            const off = reuse.pop()!;
            this.bytes.fill(0, off, off + size);
            this.sizes.set(off, size);
            return off;
        }
        const off = this.top;
        if (off + size > this.bytes.length) {
            let capacity = this.bytes.length * 2;
            while (capacity < off + size) capacity *= 2;
            const grown = new Uint8Array(capacity);
            grown.set(this.bytes.subarray(0, this.top));
            this.bytes = grown;
        }
        this.top = off + size;
        this.sizes.set(off, size);
        return off;
    }

    release(off: number): void {
        const size = this.sizes.get(off);
        if (size === undefined) return;
        this.sizes.delete(off);
        let list = this.free.get(size);
        if (!list) this.free.set(size, list = []);
        list.push(off);
    }

    /** Copy `src` to `off`, clipped to the block allocated there. */
    write(off: number, src: Uint8Array): void {
        const size = this.sizes.get(off);
        if (size === undefined || src.length === 0) return;
        this.bytes.set(src.length <= size ? src : src.subarray(0, size), off);
    }

    /** Copy `src` into the block that holds [addr, addr + src.length), clipped to the arena. */
    writeAt(addr: number, src: Uint8Array): void {
        if (addr <= 0 || src.length === 0) return;
        const n = Math.max(0, Math.min(src.length, this.top - addr));
        if (n > 0) this.bytes.set(n === src.length ? src : src.subarray(0, n), addr);
    }
}
