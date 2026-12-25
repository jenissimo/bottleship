/**
 * The free ranges of one allocation bucket, in two orders: by address, where neighbours merge,
 * and by size, where the best fit is found without a walk over the whole list. A game that has
 * run for a while holds thousands of ranges, and every allocation asks for the best one.
 */
export interface FreeBlock { addr: number; size: number }

const bySizeThenAddress = (a: FreeBlock, size: number, addr: number) => a.size - size || a.addr - addr;

export class FreeBlocks {
    private blocks: FreeBlock[] = [];
    private sized: FreeBlock[] = [];

    static from(entries: Iterable<FreeBlock>): FreeBlocks {
        const list = new FreeBlocks();
        list.blocks = [...entries].sort((a, b) => a.addr - b.addr);
        list.sized = [...list.blocks].sort((a, b) => bySizeThenAddress(a, b.size, b.addr));
        return list;
    }

    get length(): number { return this.blocks.length; }

    /** By address. */
    get entries(): readonly Readonly<FreeBlock>[] { return this.blocks; }

    /** The highest range. */
    get last(): Readonly<FreeBlock> | undefined { return this.blocks[this.blocks.length - 1]; }

    pop(): FreeBlock | undefined {
        const block = this.blocks.pop();
        if (block) this.sized.splice(this.sizedIndex(block.size, block.addr), 1);
        return block;
    }

    /** The free range that [addr, ...) would run into, or undefined. */
    conflict(addr: number): Readonly<FreeBlock> | undefined {
        const at = this.addressIndex(addr), next = this.blocks[at], before = this.blocks[at - 1];
        if (next?.addr === addr) return next;
        return before && before.addr + before.size > addr ? before : undefined;
    }

    /** Add a range that overlaps no other. Returns it merged with the ones it touches. */
    add(addr: number, size: number): Readonly<FreeBlock> {
        const at = this.addressIndex(addr), next = this.blocks[at], before = this.blocks[at - 1];
        const joinsNext = next !== undefined && addr + size === next.addr;
        if (before && before.addr + before.size === addr) {
            const total = before.size + size + (joinsNext ? next.size : 0);
            if (joinsNext) this.removeAt(at);
            this.resize(before, before.addr, total);
            return before;
        }
        if (joinsNext) {
            this.resize(next, addr, size + next.size);
            return next;
        }
        const block = { addr, size };
        this.blocks.splice(at, 0, block);
        this.sized.splice(this.sizedIndex(size, addr), 0, block);
        return block;
    }

    /**
     * Take `size` bytes at `alignment` out of the range that leaves the least over, the lowest of
     * equals, and at most `maxWaste`. They come from the END of the range. Leftovers under
     * `minLeftover` bytes are dropped. Returns the address, or 0.
     */
    takeBestFit(size: number, alignment: number, maxWaste: number, minLeftover: number): number {
        let best: FreeBlock | null = null, bestWaste = Infinity;
        for (let i = this.sizedIndex(size, 0); i < this.sized.length; i++) {
            const block = this.sized[i]!;
            // Aligning the start costs less than one alignment, so nothing from here on can win.
            const least = block.size - size - (alignment - 1);
            if (least > bestWaste || least > maxWaste) break;
            const waste = block.addr + block.size - size - alignUp(block.addr, alignment);
            if (waste < 0 || waste > maxWaste) continue;
            if (waste < bestWaste || (waste === bestWaste && block.addr < best!.addr)) { best = block; bestWaste = waste; }
        }
        if (!best) return 0;
        const { addr, size: whole } = best, end = addr + whole;
        const taken = Math.max(alignDown(end - size, alignment), alignUp(addr, alignment));
        const head = taken - addr, tail = end - (taken + size);
        const at = this.addressIndex(addr);
        if (head >= minLeftover) this.resize(best, addr, head); else this.removeAt(at);
        if (tail >= minLeftover) this.add(taken + size, tail);
        return taken;
    }

    /** Take [addr, addr + size) out of whatever ranges it covers. */
    claim(addr: number, size: number): void {
        const end = addr + size;
        let at = this.addressIndex(addr);
        const before = this.blocks[at - 1];
        if (before && before.addr + before.size > addr) at--;
        while (at < this.blocks.length && this.blocks[at]!.addr < end) {
            const block = this.blocks[at]!, from = block.addr, to = from + block.size;
            this.removeAt(at);
            if (from < addr) { this.add(from, addr - from); at++; }
            if (to > end) this.add(end, to - end);
        }
    }

    private removeAt(at: number): void {
        const [block] = this.blocks.splice(at, 1);
        this.sized.splice(this.sizedIndex(block!.size, block!.addr), 1);
    }

    /** New bounds for a range whose place among the addresses stays the same. */
    private resize(block: FreeBlock, addr: number, size: number): void {
        this.sized.splice(this.sizedIndex(block.size, block.addr), 1);
        block.addr = addr;
        block.size = size;
        this.sized.splice(this.sizedIndex(size, addr), 0, block);
    }

    /** Index of the first range at `addr` or above. */
    private addressIndex(addr: number): number {
        let lo = 0, hi = this.blocks.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (this.blocks[mid]!.addr < addr) lo = mid + 1; else hi = mid;
        }
        return lo;
    }

    private sizedIndex(size: number, addr: number): number {
        let lo = 0, hi = this.sized.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (bySizeThenAddress(this.sized[mid]!, size, addr) < 0) lo = mid + 1; else hi = mid;
        }
        return lo;
    }
}

// Addresses reach past 2^31, where the bitwise operators turn negative.
const alignDown = (value: number, alignment: number) => value - (value % alignment);
const alignUp = (value: number, alignment: number) => alignDown(value + alignment - 1, alignment);
