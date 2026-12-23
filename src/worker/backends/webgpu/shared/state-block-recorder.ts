/**
 * Generic keyed state-block recorder shared by the D3D8 and D3D9 backends.
 *
 * BeginStateBlock/EndStateBlock semantics are identical in both APIs: Set* calls
 * between Begin and End are journaled (NOT applied — the recorder's caller gates
 * that) and a later Apply replays them. Re-setting the same state while recording
 * overwrites the previous entry in place (keyed dedup), preserving first-write
 * ordering like the real runtime's per-state capture masks.
 *
 * Shader constants are recorded per REGISTER, whatever ranges the calls spelled: a range that
 * overlaps one already recorded is merged with it, the later value winning. Entries therefore
 * never cover the same register twice, and nothing downstream depends on their order.
 *
 * Entry types differ per API (D3D9 uses COM pointers, D3D8 DWORD tokens), so the
 * recorder is generic over the entry type with a caller-supplied key function.
 */

/** The shape every shader-constant entry has in both APIs. */
interface ConstantRange { op: string; start: number; data: Float32Array | Int32Array }

function constantRange(entry: unknown): ConstantRange | null {
    const e = entry as Partial<ConstantRange>;
    return typeof e.start === 'number' && (e.data instanceof Float32Array || e.data instanceof Int32Array)
        ? e as ConstantRange : null;
}

/** Array elements per register: booleans are scalars, everything else is a vector. */
const registerWidth = (range: ConstantRange): number => (range.op.endsWith('ConstantB') ? 1 : 4);

export class KeyedStateBlockRecorder<E> {
    private active = false;
    private entries: E[] = [];
    private keyToIndex = new Map<string, number>();

    constructor(private readonly keyOf: (entry: E) => string) {}

    isRecording(): boolean {
        return this.active;
    }

    begin(): void {
        this.active = true;
        this.entries = [];
        this.keyToIndex.clear();
    }

    end(): E[] {
        this.active = false;
        const result = this.entries;
        this.entries = [];
        this.keyToIndex.clear();
        return result;
    }

    record(entry: E): E | undefined {
        if (!this.active) return;
        const key = this.keyOf(entry);
        const existing = this.keyToIndex.get(key);
        if (existing !== undefined) {
            const previous = this.entries[existing];
            this.entries[existing] = entry;
            return previous;
        } else {
            const range = constantRange(entry);
            const added = range ? this.absorbOverlaps(range) as E : entry;
            this.keyToIndex.set(this.keyOf(added), this.entries.length);
            this.entries.push(added);
        }
    }

    /** `range` joined with every recorded range it overlaps, which leave the block. */
    private absorbOverlaps(range: ConstantRange): ConstantRange {
        const width = registerWidth(range);
        const end = (r: ConstantRange) => r.start * width + r.data.length;
        const overlapped = this.entries.filter(entry => {
            const r = constantRange(entry);
            return r !== null && r.op === range.op && r.start * width < end(range) && range.start * width < end(r);
        }) as unknown as ConstantRange[];
        if (overlapped.length === 0) return range;

        const gone = new Set<unknown>(overlapped);
        this.entries = this.entries.filter(entry => !gone.has(entry));
        this.keyToIndex = new Map(this.entries.map((entry, i) => [this.keyOf(entry), i]));

        const parts = [...overlapped, range];
        const start = Math.min(...parts.map(r => r.start));
        const length = Math.max(...parts.map(end)) - start * width;
        const data = range.data instanceof Float32Array ? new Float32Array(length) : new Int32Array(length);
        for (const r of parts) data.set(r.data, (r.start - start) * width);
        return { ...range, start, data };
    }
}
