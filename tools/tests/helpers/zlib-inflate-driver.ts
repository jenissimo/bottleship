/**
 * inflate() around an inflate_fast that works on guest memory: block headers, tables in the format of
 * zlib 1.2, the window, and one symbol at a time where inflate_fast has too little input or room.
 */

const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DISTANCE_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const INVALID = 64 | (1 << 8), END_OF_BLOCK = 96, WINDOW_BYTES = 32768;

type Kind = "codes" | "lengths" | "distances";

/** What a symbol means, as the low byte and the high half of a table entry. */
function meaning(kind: Kind, symbol: number): number {
    if (kind === "codes" || (kind === "lengths" && symbol < 256)) return symbol << 16;
    if (kind === "distances") {
        return symbol > 29 ? INVALID : (DISTANCE_BASE[symbol]! << 16) | 16 | (symbol < 2 ? 0 : (symbol >> 1) - 1);
    }
    if (symbol === 256) return END_OF_BLOCK;
    return symbol > 285 ? INVALID : (LENGTH_BASE[symbol - 257]! << 16) | 16 | LENGTH_EXTRA[symbol - 257]!;
}

const reversed = (code: number, length: number) => {
    let out = 0;
    for (let i = 0; i < length; i++) out |= ((code >> i) & 1) << (length - 1 - i);
    return out;
};

/** The two-level table of a canonical code. */
export function buildTable(kind: Kind, lengths: ArrayLike<number>, root: number): Uint32Array {
    const counts = new Array<number>(16).fill(0), next = new Array<number>(16).fill(0);
    for (let i = 0; i < lengths.length; i++) if (lengths[i]) counts[lengths[i]!]!++;
    for (let n = 1, code = 0; n < 16; n++) next[n] = code = (code + (n > 1 ? counts[n - 1]! : 0)) << 1;
    const longer = new Map<number, Array<{ rest: number; bits: number; entry: number }>>();
    const table = new Array<number>(1 << root).fill(INVALID);
    for (let symbol = 0; symbol < lengths.length; symbol++) {
        const length = lengths[symbol]!;
        if (!length) continue;
        const code = reversed(next[length]!++, length), entry = meaning(kind, symbol);
        const invalid = entry === INVALID;
        if (length <= root) {
            for (let i = code; i < 1 << root; i += 1 << length) table[i] = invalid ? INVALID : entry | (length << 8);
            continue;
        }
        const low = code & ((1 << root) - 1);
        if (!longer.has(low)) longer.set(low, []);
        longer.get(low)!.push({ rest: code >> root, bits: length - root, entry: invalid ? 64 : entry });
    }
    for (const [low, codes] of longer) {
        const bits = Math.max(...codes.map(c => c.bits)), start = table.length;
        table[low] = (start << 16) | (root << 8) | bits;
        for (let i = 0; i < 1 << bits; i++) table.push(INVALID);
        for (const c of codes) for (let i = c.rest; i < 1 << bits; i += 1 << c.bits) table[start + i] = c.entry | (c.bits << 8);
    }
    return Uint32Array.from(table);
}

const FIXED_LENGTHS = Uint8Array.from({ length: 288 }, (_, i) => i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8);
const FIXED_DISTANCES = new Uint8Array(32).fill(5);

export interface Places {
    stream: number; state: number; window: number; lengths: number; distances: number;
    /** 64 KB of input at a time, and the whole output. */
    input: number; output: number;
}

/** `start` is the room that inflate() began with. `done`: inflate_fast returned. `stopped`: the original has to decode the next symbol. */
export type InflateFast = (stream: number, start: number) => "done" | "stopped";

export interface InflateOptions {
    /** The place of wsize in inflate_state. */
    layout: number;
    /** The input and the room of one call of inflate(). */
    inputStep: number; outputStep: number;
}

export interface InflateResult { output: Uint8Array; error: string | null; fastCalls: number; fastBytes: number; slowSymbols: number }

export function inflateWith(mem: Uint8Array, at: Places, deflated: Uint8Array, options: InflateOptions, fast: InflateFast | null): InflateResult {
    const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    const get = (a: number) => view.getUint32(a, true), set = (a: number, v: number) => view.setUint32(a, v, true);
    const field = (n: number) => at.state + options.layout + n;
    const HAVE = field(4), NEXT = field(8), HOLD = field(16), BITS = field(20);
    mem.fill(0, at.stream, at.stream + 32);
    mem.fill(0xee, at.state, at.state + 128);
    set(at.stream + 28, at.state);
    [WINDOW_BYTES, 0, 0, at.window, 0, 0].forEach((v, i) => set(field(4 * i), v));
    set(field(36), at.lengths);
    set(field(40), at.distances);

    let taken = 0, produced = 0, error: string | null = null, start = 0;
    const counts = { fastCalls: 0, fastBytes: 0, slowSymbols: 0 };
    class NeedInput extends Error {}
    const refill = () => {
        const rest = mem.slice(get(at.stream), get(at.stream) + get(at.stream + 4));
        const step = deflated.subarray(taken, taken + options.inputStep);
        if (step.length === 0) return false;
        mem.set(rest, at.input);
        mem.set(step, at.input + rest.length);
        taken += step.length;
        set(at.stream, at.input);
        set(at.stream + 4, rest.length + step.length);
        return true;
    };
    const bits = (n: number): number => {
        while (get(BITS) < n) {
            if (get(at.stream + 4) === 0 && !refill()) throw new NeedInput("input ends");
            set(HOLD, get(HOLD) | (mem[get(at.stream)]! << get(BITS)));
            set(BITS, get(BITS) + 8);
            set(at.stream, get(at.stream) + 1);
            set(at.stream + 4, get(at.stream + 4) - 1);
        }
        return get(HOLD) & ((1 << n) - 1);
    };
    const drop = (n: number) => { set(HOLD, get(HOLD) >>> n); set(BITS, get(BITS) - n); };
    const take = (n: number) => { const v = bits(n); drop(n); return v; };
    /** The next entry of a table, bit by bit as far as the input is short. */
    const symbol = (table: number, root: number): number => {
        const lookup = (base: number, width: number, used: number): number => {
            for (let have = Math.min(get(BITS), width + used); ; have++) {
                const entry = get(table + 4 * (base + ((bits(have) >>> used) & ((1 << width) - 1))));
                if (((entry >>> 8) & 255) + used <= have) return entry;
            }
        };
        const entry = lookup(0, root, 0), operation = entry & 255;
        if (operation === 0 || operation >= 16) { drop((entry >>> 8) & 255); return entry; }
        const second = lookup(entry >>> 16, operation, root);
        drop(root + ((second >>> 8) & 255));
        return second;
    };
    /** updatewindow(), and a new call of inflate(). */
    const nextCall = () => {
        const end = get(at.stream + 12), written = end - start;
        const recent = mem.slice(Math.max(start, end - WINDOW_BYTES), end);
        let position = get(NEXT);
        for (const b of recent) { mem[at.window + position] = b; position = (position + 1) % WINDOW_BYTES; }
        set(NEXT, position);
        set(HAVE, Math.min(WINDOW_BYTES, get(HAVE) + recent.length));
        produced += written;
        // The room is filled with a pattern: what is behind the output must stay as it is.
        mem.fill(0xa5, at.output + produced, at.output + produced + options.outputStep + 64);
        start = at.output + produced;
        set(at.stream + 12, start);
        set(at.stream + 16, options.outputStep);
    };
    const put = (b: number) => {
        if (get(at.stream + 16) === 0) nextCall();
        mem[get(at.stream + 12)] = b;
        set(at.stream + 12, get(at.stream + 12) + 1);
        set(at.stream + 16, get(at.stream + 16) - 1);
    };
    /** The byte `distance` back, from the output of this call or from the window. */
    const back = (distance: number): number => {
        const done = get(at.stream + 12) - start;
        if (distance <= done) return mem[get(at.stream + 12) - distance]!;
        return mem[at.window + ((get(NEXT) - (distance - done) + 2 * WINDOW_BYTES) % WINDOW_BYTES)]!;
    };

    const block = (lengthBits: number, distanceBits: number) => {
        set(field(44), lengthBits);
        set(field(48), distanceBits);
        for (;;) {
            if (get(at.stream + 4) < 6) refill();
            if (fast && get(at.stream + 4) >= 6 && get(at.stream + 16) >= 258) {
                const before = get(at.stream + 12), input = get(at.stream) + get(at.stream + 4), room = before + get(at.stream + 16);
                counts.fastCalls++;
                const answer = fast(at.stream, options.outputStep);
                const end = get(at.stream + 12);
                counts.fastBytes += end - before;
                if (get(at.stream) + get(at.stream + 4) !== input || end + get(at.stream + 16) !== room) throw new Error("the stream does not add up");
                if (get(BITS) > 7 || get(HOLD) >>> get(BITS) !== 0) throw new Error("whole bytes were left in hold");
                if (mem[room] !== 0xa5 || (end < room && mem[end] !== 0xa5)) throw new Error("a byte behind the output was written");
                if (answer === "done") {
                    if (end === before) throw new Error("inflate_fast did nothing");
                    continue;
                }
            }
            counts.slowSymbols++;
            const entry = symbol(at.lengths, lengthBits), operation = entry & 255;
            if (operation === 0) { put(entry >>> 16); continue; }
            if (operation === END_OF_BLOCK) return;
            if (operation >> 4 !== 1) { error = "invalid literal/length code"; return; }
            const length = (entry >>> 16) + take(operation & 15);
            const second = symbol(at.distances, distanceBits), kind = second & 255;
            if (kind >> 4 !== 1) { error = "invalid distance code"; return; }
            const distance = (second >>> 16) + take(kind & 15);
            if (distance > get(HAVE) + get(at.stream + 12) - start) { error = "invalid distance too far back"; return; }
            for (let i = 0; i < length; i++) {
                if (get(at.stream + 16) === 0) nextCall();
                put(back(distance));
            }
        }
    };

    const words = (a: number, table: Uint32Array) => { table.forEach((v, i) => set(a + 4 * i, v)); };
    set(at.stream, at.input);
    start = at.output;
    set(at.stream + 12, start);
    nextCall();
    try {
        for (let last = 0; !last && !error;) {
            last = take(1);
            const type = take(2);
            if (type === 3) { error = "invalid block type"; break; }
            if (type === 0) {
                drop(get(BITS) & 7);
                const size = take(16);
                if ((take(16) ^ 0xffff) !== size) { error = "invalid stored block lengths"; break; }
                for (let i = 0; i < size; i++) put(take(8));
                continue;
            }
            if (type === 1) {
                words(at.lengths, buildTable("lengths", FIXED_LENGTHS, 9));
                words(at.distances, buildTable("distances", FIXED_DISTANCES, 5));
                block(9, 5);
                continue;
            }
            const literals = take(5) + 257, distances = take(5) + 1, count = take(4) + 4;
            const lengths = new Uint8Array(19);
            for (let i = 0; i < count; i++) lengths[ORDER[i]!] = take(3);
            words(at.lengths, buildTable("codes", lengths, 7));
            const all = new Uint8Array(literals + distances);
            for (let i = 0; i < all.length;) {
                const value = symbol(at.lengths, 7) >>> 16;
                if (value < 16) { all[i++] = value; continue; }
                const [width, base] = value === 16 ? [2, 3] : value === 17 ? [3, 3] : [7, 11];
                const repeat = base! + take(width!), what = value === 16 ? all[i - 1] ?? 0 : 0;
                if (i + repeat > all.length) { error = "invalid bit length repeat"; break; }
                for (let k = 0; k < repeat; k++) all[i++] = what;
            }
            if (error) break;
            words(at.lengths, buildTable("lengths", all.subarray(0, literals), 9));
            words(at.distances, buildTable("distances", all.subarray(literals), 6));
            block(9, 6);
        }
    } catch (e) {
        if (!(e instanceof NeedInput)) throw e;
        error = "input ends";
    }
    nextCall();
    return { output: mem.slice(at.output, at.output + produced), error, ...counts };
}
