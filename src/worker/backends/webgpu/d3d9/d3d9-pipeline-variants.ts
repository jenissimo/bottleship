/**
 * Programmable pipelines found again by the state that selected them.
 *
 * A frame walks through a few hundred shader/state combinations and visits each of them every
 * frame, so remembering only the previous draw's pipeline misses on most draws, and the canonical
 * string key is then rebuilt for a pipeline that was resolved one frame ago. Here the same
 * identity is a short vector of integers: a value the device already holds, or the id of a
 * canonical key fragment (CanonicalIds). Lookups compare every word, so a hash collision can
 * never answer with another state's pipeline.
 */

import {
    D3DRS_ALPHABLENDENABLE, D3DRS_BLENDOP, D3DRS_BLENDOPALPHA, D3DRS_CCW_STENCILFAIL, D3DRS_CCW_STENCILFUNC,
    D3DRS_CCW_STENCILPASS, D3DRS_CCW_STENCILZFAIL, D3DRS_COLORWRITEENABLE, D3DRS_COLORWRITEENABLE1,
    D3DRS_COLORWRITEENABLE2, D3DRS_COLORWRITEENABLE3, D3DRS_CULLMODE, D3DRS_DESTBLEND, D3DRS_DESTBLENDALPHA,
    D3DRS_SEPARATEALPHABLENDENABLE, D3DRS_SLOPESCALEDEPTHBIAS, D3DRS_SRCBLEND, D3DRS_SRCBLENDALPHA,
    D3DRS_STENCILENABLE, D3DRS_STENCILFAIL, D3DRS_STENCILFUNC, D3DRS_STENCILMASK, D3DRS_STENCILPASS,
    D3DRS_STENCILWRITEMASK, D3DRS_STENCILZFAIL, D3DRS_TWOSIDEDSTENCILMODE, D3DRS_ZENABLE, D3DRS_ZFUNC,
    D3DRS_ZWRITEENABLE,
} from "./d3d9-blend";

/**
 * Every render state a programmable pipeline is built from, or refused because of, except
 * D3DRS_SRGBWRITEENABLE, which acts through the formats of the attachments. A state the
 * pipeline path reads and this list lacks would let two different pipelines share an id;
 * d3d9-pipeline-variants.test.ts moves each of the 256 and compares.
 */
export const PIPELINE_RENDER_STATES: readonly number[] = [
    D3DRS_ZENABLE, D3DRS_ZWRITEENABLE, D3DRS_ZFUNC, D3DRS_CULLMODE, D3DRS_SLOPESCALEDEPTHBIAS,
    D3DRS_ALPHABLENDENABLE, D3DRS_SRCBLEND, D3DRS_DESTBLEND, D3DRS_BLENDOP, D3DRS_SEPARATEALPHABLENDENABLE,
    D3DRS_SRCBLENDALPHA, D3DRS_DESTBLENDALPHA, D3DRS_BLENDOPALPHA,
    D3DRS_COLORWRITEENABLE, D3DRS_COLORWRITEENABLE1, D3DRS_COLORWRITEENABLE2, D3DRS_COLORWRITEENABLE3,
    D3DRS_STENCILENABLE, D3DRS_STENCILFAIL, D3DRS_STENCILZFAIL, D3DRS_STENCILPASS, D3DRS_STENCILFUNC,
    D3DRS_STENCILMASK, D3DRS_STENCILWRITEMASK, D3DRS_TWOSIDEDSTENCILMODE,
    D3DRS_CCW_STENCILFAIL, D3DRS_CCW_STENCILZFAIL, D3DRS_CCW_STENCILPASS, D3DRS_CCW_STENCILFUNC,
    8,   // D3DRS_FILLMODE
    9,   // D3DRS_SHADEMODE
    15,  // D3DRS_ALPHATESTENABLE
    24,  // D3DRS_ALPHAREF
    25,  // D3DRS_ALPHAFUNC
    48,  // D3DRS_RANGEFOGENABLE
    137, // D3DRS_LIGHTING
    152, // D3DRS_CLIPPLANEENABLE
    161, // D3DRS_MULTISAMPLEANTIALIAS
    162, // D3DRS_MULTISAMPLEMASK
    176, // D3DRS_ANTIALIASEDLINEENABLE
];

const FIRST_ENTRIES = 256;

/** An exact map from short integer vectors to integers: hashed, then verified word by word.
 *  The caller writes the vector into `words` and passes its length. */
export class VectorMap {
    readonly words: Int32Array;
    /** Entry index + 1 by hash, linear probing; twice as many slots as entries. */
    private slots = new Int32Array(FIRST_ENTRIES * 2);
    private hashes = new Int32Array(FIRST_ENTRIES);
    private starts = new Int32Array(FIRST_ENTRIES + 1);
    private values = new Int32Array(FIRST_ENTRIES);
    private pool: Int32Array;
    private count = 0;

    constructor(maxWords: number, private readonly maxEntries: number) {
        this.words = new Int32Array(maxWords);
        this.pool = new Int32Array(FIRST_ENTRIES * 16);
    }

    get size(): number { return this.count; }

    clear(): void {
        this.slots.fill(0);
        this.count = 0;
    }

    find(length: number): number | undefined {
        const slot = this.slotOf(this.hash(length), length);
        const entry = this.slots[slot]!;
        return entry === 0 ? undefined : this.values[entry - 1]!;
    }

    /** At `maxEntries` the map starts over: the live vectors come back within a frame. */
    set(length: number, value: number): void {
        const hash = this.hash(length);
        let slot = this.slotOf(hash, length);
        const known = this.slots[slot]!;
        if (known !== 0) { this.values[known - 1] = value; return; }
        if (this.count === this.maxEntries) this.clear();
        if (this.count === this.values.length) this.grow();
        const start = this.count === 0 ? 0 : this.starts[this.count]!;
        if (start + length > this.pool.length) {
            const pool = new Int32Array(Math.max(this.pool.length * 2, start + length));
            pool.set(this.pool);
            this.pool = pool;
        }
        for (let i = 0; i < length; i++) this.pool[start + i] = this.words[i]!;
        slot = this.slotOf(hash, length);
        this.hashes[this.count] = hash;
        this.starts[this.count] = start;
        this.starts[this.count + 1] = start + length;
        this.values[this.count] = value;
        this.slots[slot] = ++this.count;
    }

    private hash(length: number): number {
        const words = this.words;
        let h = length;
        for (let i = 0; i < length; i++) {
            h = Math.imul(h ^ words[i]!, 0x9e3779b1);
            h ^= h >>> 15;
        }
        return h;
    }

    /** The slot holding this vector, or the empty slot where it belongs. */
    private slotOf(hash: number, length: number): number {
        const { slots, hashes, starts, pool, words } = this;
        const mask = slots.length - 1;
        let slot = hash & mask;
        for (;; slot = (slot + 1) & mask) {
            const entry = slots[slot]! - 1;
            if (entry < 0) return slot;
            if (hashes[entry] !== hash) continue;
            const start = starts[entry]!;
            if (starts[entry + 1]! - start !== length) continue;
            let i = 0;
            while (i < length && pool[start + i] === words[i]) i++;
            if (i === length) return slot;
        }
    }

    private grow(): void {
        const capacity = this.values.length * 2;
        const enlarged = (old: Int32Array, length: number) => {
            const next = new Int32Array(length);
            next.set(old);
            return next;
        };
        this.hashes = enlarged(this.hashes, capacity);
        this.starts = enlarged(this.starts, capacity + 1);
        this.values = enlarged(this.values, capacity);
        this.slots = new Int32Array(capacity * 2);
        const mask = this.slots.length - 1;
        for (let entry = 0; entry < this.count; entry++) {
            let slot = this.hashes[entry]! & mask;
            while (this.slots[slot] !== 0) slot = (slot + 1) & mask;
            this.slots[slot] = entry + 1;
        }
    }
}

/** Small integers for strings. An id is never given to a second string, not even after the table
 *  started over at `maxEntries`: whatever was stored under a dropped id is just not found again. */
export class NameIds {
    private readonly names = new Map<string, number>();
    private nextId = 1;

    constructor(private readonly maxEntries: number) {}

    id(name: string): number {
        let id = this.names.get(name);
        if (id === undefined) {
            if (this.names.size === this.maxEntries) this.names.clear();
            id = this.nextId++;
            this.names.set(name, id);
        }
        return id;
    }
}

/**
 * Ids of canonical key fragments, reachable from the raw values a fragment is made of. Many raw
 * vectors name one fragment (a blend factor means nothing while blending is off), so the id
 * belongs to the fragment and the vectors only save building it again.
 */
export class CanonicalIds {
    private readonly vectors: VectorMap;
    private readonly names: NameIds;

    constructor(maxWords: number, maxEntries: number) {
        this.vectors = new VectorMap(maxWords, maxEntries);
        this.names = new NameIds(maxEntries);
    }

    /** The raw vector, written by the caller before `find`. */
    get words(): Int32Array { return this.vectors.words; }

    find(length: number): number | undefined {
        return this.vectors.find(length);
    }

    /** Name the vector `find` did not know. */
    add(length: number, name: string): number {
        const id = this.names.id(name);
        this.vectors.set(length, id);
        return id;
    }
}
