/** Values by the words of a key. A key that comes twice in a row costs one comparison. */

interface Entry<T> { readonly key: Int32Array; readonly value: T }

export class WordMap<T> {
    private readonly entries = new Map<number, Entry<T>[]>();
    private last: Entry<T> | null = null;

    /** The value of the first `length` words of `key`; `make` gives the first one. */
    get(key: Int32Array, length: number, make: (key: Int32Array) => T): T {
        if (this.last && sameWords(this.last.key, key, length)) return this.last.value;
        let hash = 0;
        for (let i = 0; i < length; i++) hash = Math.imul(hash ^ key[i], 0x01000193) + (hash >>> 15) | 0;
        let entries = this.entries.get(hash);
        if (!entries) this.entries.set(hash, entries = []);
        for (const entry of entries) if (sameWords(entry.key, key, length)) return (this.last = entry).value;
        const own = key.slice(0, length);
        entries.push(this.last = { key: own, value: make(own) });
        return this.last.value;
    }

    remove(unwanted: (key: Int32Array) => boolean): void {
        this.last = null;
        for (const [hash, entries] of this.entries) {
            const kept = entries.filter(({ key }) => !unwanted(key));
            if (kept.length) this.entries.set(hash, kept);
            else this.entries.delete(hash);
        }
    }

    clear(): void {
        this.entries.clear();
        this.last = null;
    }

    *values(): IterableIterator<T> {
        for (const entries of this.entries.values()) for (const { value } of entries) yield value;
    }
}

function sameWords(known: Int32Array, key: Int32Array, length: number): boolean {
    if (known.length !== length) return false;
    for (let i = 0; i < length; i++) if (known[i] !== key[i]) return false;
    return true;
}
