/**
 * Objects by handle. The indices are dense and come back after a release; a handle value names an
 * object only between its create and its release, and whether it comes back is the caller's decision.
 */
export class ResourceTable<T> {
    private items: (T | undefined)[] = [];
    private freeList: number[] = [];
    private handleToIndex: Map<number, number> = new Map();

    create(handle: number, item: T): number {
        const index = this.freeList.pop() ?? this.items.length;
        this.items[index] = item;
        this.handleToIndex.set(handle, index);
        return index;
    }

    get size(): number {
        return this.handleToIndex.size;
    }

    getIndex(handle: number): number | null {
        return this.handleToIndex.get(handle) ?? null;
    }

    getByIndex(index: number): T | null {
        return this.items[index] ?? null;
    }

    getByHandle(handle: number): T | null {
        const index = this.handleToIndex.get(handle);
        return index === undefined ? null : this.items[index] ?? null;
    }

    /** Release a resource. Returns the released item for cleanup, or null if not found. */
    release(handle: number): T | null {
        const index = this.handleToIndex.get(handle);
        if (index === undefined) return null;
        const item = this.items[index];
        this.items[index] = undefined;
        this.freeList.push(index);
        this.handleToIndex.delete(handle);
        return item ?? null;
    }

    /**
     * Check if a handle is valid without retrieving the item.
     */
    isValid(handle: number): boolean {
        return this.handleToIndex.has(handle);
    }

    /**
     * Get all active items in the table.
     */
    getAllItems(): T[] {
        return this.items.filter((item): item is T => item !== undefined);
    }

    entries(): Array<[number, T]> {
        const out: Array<[number, T]> = [];
        for (const handle of this.handleToIndex.keys()) {
            const item = this.getByHandle(handle);
            if (item !== null) out.push([handle, item]);
        }
        return out.sort((a, b) => a[0] - b[0]);
    }

    clear(): void {
        this.items = [];
        this.freeList = [];
        this.handleToIndex.clear();
    }
}
