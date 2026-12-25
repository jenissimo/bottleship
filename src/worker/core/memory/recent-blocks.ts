/**
 * Heap blocks of 4 to 64 KB that the guest gave back lately, for its next request of the same size.
 * Games take and return such buffers many times in a frame. The list is in guest memory, so that the
 * native handlers (heap_slab.rs) serve both calls without the host. They find it through a field of the
 * slab's control block, which is 0 until the first block comes back.
 *
 * An entry is the block's address and its size, which has FREE in it until the block is taken again.
 * For MemoryManager every listed block stays allocated.
 */

import { lockGuestStubs, unlockGuestStubs } from "../guest-stub-lock";

/** Where the control block has the address of the list. */
export const RECENT_BLOCKS_POINTER = 0x70;
const WORDS = 64, FREE = 1;
const SMALLEST = 0x1000, LARGEST = 0x10000;

export class RecentBlocks {
    /**
     * `control`: the address of the slab's control block, 0 for none.
     * `allocate`: returns zeroed memory for the list.
     */
    constructor(
        private readonly control: () => number,
        private readonly allocate: (bytes: number) => number,
        private readonly memory: () => Uint8Array,
    ) {}

    accepts(size: number): boolean { return size > SMALLEST && size <= LARGEST && this.control() !== 0; }

    /** A block of this size, 0 if there is none. Its old contents are still in it. */
    take(size: number): number {
        return this.locked(0, list => {
            const at = this.find(list, (_, word) => word === (size | FREE));
            if (at < 0) return 0;
            list[at + 1] = size;
            return list[at]!;
        });
    }

    /** Lists a block as free. Returns the address of a free one that had to leave for it, else 0. */
    give(block: number, size: number): number {
        if (this.pointer()[0] === 0) this.create();
        return this.locked(0, list => {
            const at = this.find(list, address => address === block);
            if (at >= 0) {
                list[at + 1] = size | FREE;
                return 0;
            }
            const last = list[WORDS - 2]!, word = list[WORDS - 1]!;
            list.copyWithin(2, 0, WORDS - 2);
            list[0] = block;
            list[1] = size | FREE;
            return word & FREE ? last : 0;
        });
    }

    /** Takes a block in use off the list. Returns false for one that is free. */
    remove(block: number): boolean {
        return this.locked(true, list => {
            const at = this.find(list, address => address === block);
            if (at < 0) return true;
            if (list[at + 1]! & FREE) return false;
            list[at] = list[at + 1] = 0;
            return true;
        });
    }

    /** Takes all free blocks off the list. */
    clear(): number[] {
        return this.locked([], list => {
            const blocks: number[] = [];
            for (let at = 0; at < WORDS; at += 2) {
                if (!(list[at + 1]! & FREE)) continue;
                blocks.push(list[at]!);
                list[at] = list[at + 1] = 0;
            }
            return blocks;
        });
    }

    isFree(block: number): boolean {
        return this.locked(false, list => this.find(list, (address, word) => address === block && (word & FREE) !== 0) >= 0);
    }

    private find(list: Uint32Array, wanted: (address: number, word: number) => boolean): number {
        for (let at = 0; at < WORDS; at += 2) if (list[at] !== 0 && wanted(list[at]!, list[at + 1]!)) return at;
        return -1;
    }

    private pointer(): Uint32Array { return this.words(this.control() + RECENT_BLOCKS_POINTER, 1); }

    private words(address: number, count: number): Uint32Array {
        const memory = this.memory();
        return new Uint32Array(memory.buffer, memory.byteOffset + address, count);
    }

    private create(): void {
        const list = this.allocate(4 * WORDS), locked = lockGuestStubs();
        this.pointer()[0] = list;
        unlockGuestStubs(locked);
    }

    private locked<T>(absent: T, work: (list: Uint32Array) => T): T {
        if (this.control() === 0) return absent;
        const address = this.pointer()[0]!;
        if (address === 0) return absent;
        const locked = lockGuestStubs();
        try {
            return work(this.words(address, WORDS));
        } finally {
            unlockGuestStubs(locked);
        }
    }
}
