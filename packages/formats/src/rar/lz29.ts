// RAR 2.9 LZ coding and standard-filter framing, adapted from bitjs (MIT).
// Attribution and license: ./LICENSE-bitjs.txt. Arbitrary VM programs are refused.
import { crc32 } from '../installer/binary';
import { BufferSource, type RandomAccessSource } from '../unpack/source';

const CHUNK = 1 << 18;

/** Reads packed bytes by ranges, the most significant bit first. */
class Bits {
    private readonly bytes: Uint8Array;
    /** Source offset of the loaded bytes; `bit` and `end` count from there. */
    private base = 0;
    private bit = 0;
    private end = 0;
    /** Past this bit, a 16-bit read needs the next range. */
    private refill = -1;

    constructor(private readonly source: RandomAccessSource) {
        // Three zero bytes follow the loaded ones, so that a peek needs no bounds check.
        this.bytes = new Uint8Array(Math.min(CHUNK, source.size) + 3);
    }

    /** Offset of the current byte, for a reader that is aligned. */
    get offset(): number { return this.base + this.bit / 8; }

    seek(offset: number): void { this.base = offset; this.bit = this.end = 0; this.refill = -1; }

    private load(): void {
        this.base += this.bit >>> 3;
        this.bit &= 7;
        const loaded = this.source.readRangeSync(this.base, this.base + CHUNK);
        this.bytes.set(loaded);
        this.bytes.fill(0, loaded.length, loaded.length + 3);
        this.end = loaded.length * 8;
        this.refill = loaded.length === CHUNK ? this.end - 16 : 0x7fffffff;
    }

    /** The next `n` bits, up to 16. Zeros stand for what lies past the end. */
    peek(n: number): number {
        if (this.bit > this.refill) this.load();
        const { bytes, bit } = this, at = bit >>> 3;
        return ((bytes[at] << 16 | bytes[at + 1] << 8 | bytes[at + 2]) >>> (24 - (bit & 7) - n)) & ((1 << n) - 1);
    }

    private skip(n: number): void {
        this.bit += n;
        if (this.bit > this.end) throw new Error('RAR29: truncated bitstream');
    }

    read(n: number): number { const value = this.peek(n); this.skip(n); return value; }
    align(): void { this.read(-this.bit & 7); }

    symbol(codes: Uint16Array): number {
        const code = codes[this.peek(15)];
        if (!code) throw new Error('RAR29: invalid Huffman symbol');
        this.skip(code & 31);
        return code >>> 5;
    }

    data(): number {
        switch (this.read(2)) {
            case 0: return this.read(4);
            case 1:
                if (this.peek(4) === 0) { this.read(4); return (0xffffff00 | this.read(8)) >>> 0; }
                return this.read(8);
            case 2: return this.read(16);
            default: return (this.read(16) * 65536 + this.read(16)) >>> 0;
        }
    }
}

function table(lengths: Uint8Array): Uint16Array {
    const counts = new Uint16Array(16), next = new Uint16Array(16), out = new Uint16Array(32768);
    for (const len of lengths) counts[len]++;
    let code = 0;
    for (let len = 1; len < 16; len++) {
        code = (code + (len === 1 ? 0 : counts[len - 1])) * 2;
        if (code + counts[len] > 2 ** len) throw new Error('RAR29: oversubscribed Huffman table');
        next[len] = code;
    }
    for (let symbol = 0; symbol < lengths.length; symbol++) {
        const len = lengths[symbol]; if (!len) continue;
        const start = next[len]++ << (15 - len), span = 1 << (15 - len);
        out.fill((symbol << 5) | len, start, start + span);
    }
    return out;
}

const LENGTH = [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 14, 16, 20, 24, 28, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224];
const LBITS = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5];
const DIST = new Uint32Array(60), DBITS = new Uint8Array(60);
let distanceBase = 0, slot = 0;
for (const [bits, count] of [4, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 14, 0, 12].entries()) {
    for (let j = 0; j < count; j++) { DIST[slot] = distanceBase; DBITS[slot++] = bits; distanceBase += 2 ** bits; }
}
const SHORT_DIST = [0, 4, 8, 16, 32, 64, 128, 192], SHORT_BITS = [2, 2, 3, 4, 5, 6, 6, 6];
interface FilterDef { kind: number; length: number; }
interface Filter { start: number; length: number; kind: number; registers: Uint32Array; }
const FILTERS = [[53, 0xad576887, 1], [57, 0x3cd7e57e, 2], [149, 0x1c2c5dc8, 4], [216, 0xbc85e701, 5], [29, 0x0e06077d, 6]];

/** `position` is the offset of the block in its file. */
function filterBlock(data: Uint8Array, f: Filter, position: number): Uint8Array {
    const out = data.slice();
    if (f.kind === 1 || f.kind === 2) {
        const view = new DataView(out.buffer);
        for (let i = 0; i < out.length - 4; i++) {
            if (out[i] !== 0xe8 && (f.kind !== 2 || out[i] !== 0xe9)) continue;
            const offset = position + ++i, address = view.getInt32(i, true);
            if (address < 0) { if (address + offset >= 0) view.setInt32(i, address + 0x1000000, true); }
            else if (address < 0x1000000) view.setInt32(i, address - offset, true);
            i += 3;
        }
    } else if (f.kind === 4) {
        const width = f.registers[0] - 3, red = f.registers[1];
        if (width < 0 || red > 2) throw new Error('RAR29: invalid RGB parameters');
        let src = 0;
        for (let channel = 0; channel < 3; channel++) {
            let previous = 0;
            for (let i = channel; i < out.length; i += 3) {
                let predicted = previous;
                if (i - width >= 3) {
                    const upper = out[i - width], left = out[i - width - 3], p = previous + upper - left;
                    const a = Math.abs(p - previous), b = Math.abs(p - upper), c = Math.abs(p - left);
                    predicted = a <= b && a <= c ? previous : b <= c ? upper : left;
                }
                out[i] = previous = (predicted - data[src++]) & 255;
            }
        }
        for (let i = red; i < out.length - 2; i += 3) { out[i] += out[i + 1]; out[i + 2] += out[i + 1]; }
    } else if (f.kind === 5) {
        const channels = f.registers[0];
        if (!channels || channels > 1024) throw new Error('RAR29: invalid audio channels');
        let src = 0;
        for (let channel = 0; channel < channels; channel++) {
            let previous = 0, delta = 0, d1 = 0, d2 = 0, k1 = 0, k2 = 0, k3 = 0, count = 0;
            const dif = new Float64Array(7);
            for (let i = channel; i < out.length; i += channels, count++) {
                const d3 = d2; d2 = delta - d1; d1 = delta;
                const current = data[src++];
                const predicted = ((((8 * previous + k1 * d1 + k2 * d2 + k3 * d3) >>> 3) & 255) - current) >>> 0;
                out[i] = predicted;
                delta = ((predicted - previous) << 24) >> 24; previous = predicted;
                const d = (current << 24) >> 21;
                dif[0] += Math.abs(d); dif[1] += Math.abs(d - d1); dif[2] += Math.abs(d + d1);
                dif[3] += Math.abs(d - d2); dif[4] += Math.abs(d + d2); dif[5] += Math.abs(d - d3); dif[6] += Math.abs(d + d3);
                if ((count & 31) === 0) {
                    let best = 0; for (let j = 1; j < 7; j++) if (dif[j] < dif[best]) best = j;
                    dif.fill(0);
                    if (best === 1 && k1 >= -16) k1--; else if (best === 2 && k1 < 16) k1++;
                    else if (best === 3 && k2 >= -16) k2--; else if (best === 4 && k2 < 16) k2++;
                    else if (best === 5 && k3 >= -16) k3--; else if (best === 6 && k3 < 16) k3++;
                }
            }
        }
    } else if (f.kind === 6) {
        const channels = f.registers[0];
        if (!channels || channels > 1024) throw new Error('RAR29: invalid delta channels');
        let src = 0;
        for (let channel = 0; channel < channels; channel++) {
            let previous = 0;
            for (let i = channel; i < out.length; i += channels) out[i] = previous = (previous - data[src++]) & 255;
        }
    } else throw new Error(`RAR29: unsupported standard filter ${f.kind}`);
    return out;
}

/** The PPMd model, which outlives one coding block. Its escape symbol leads into the commands
 * that `Rar29Decoder` carries out. */
export interface RarPpmSession {
    /** Start a coding block at `offset` of the packed bytes. Returns the escape symbol. */
    start(input: RandomAccessSource, offset: number): number;
    next(): number;
    /** Offset of the first packed byte that the block has not used. */
    offset(): number;
    close(): void;
}

/** The farthest a match reaches back, and the most that one filter covers. */
const WINDOW = 1 << 22;
/** The longest match: 260 bytes in an LZ block, 287 in a PPMd block. */
const MAX_MATCH = 287;

/**
 * Decodes the files of one archive in order. The output goes out as it is produced and only the
 * last window of it stays, so memory use does not depend on the size of a file.
 */
export class Rar29Decoder {
    /** Output before any filter, because that is what matches refer to. */
    private readonly out = new Uint8Array(2 * WINDOW + MAX_MATCH);
    // Indexes into `out`. `start` belongs to the first byte of the file and is negative once that has slid away.
    private pos = 0;
    private start = 0;
    private end = 0;
    private written = 0;
    private size = 0;
    private input!: RandomAccessSource;
    private bits!: Bits;
    private write!: (bytes: Uint8Array) => void;

    private newTable = true;
    private readonly lengths = new Uint8Array(404);
    private lit!: Uint16Array;
    private dist!: Uint16Array;
    private low!: Uint16Array;
    private rep!: Uint16Array;
    private lowRepeat = 0;
    private previousLow = 0;
    private readonly distances = new Uint32Array(4);
    private lastLength = 0;
    private lastDistance = 0;
    private definitions: FilterDef[] = [];
    private lastFilter = 0;
    private filters: Filter[] = [];
    private ppm: RarPpmSession | undefined;
    private escape = 0;
    private ppmBlock = false;

    constructor(private readonly createPpm?: () => RarPpmSession) {}

    close(): void { this.ppm?.close(); this.ppm = undefined; }

    /**
     * A solid file continues the history, the coding tables and the PPMd model of the one before it.
     * `write` gets views that are valid only during the call.
     */
    decode(input: RandomAccessSource, size: number, solid: boolean, write: (bytes: Uint8Array) => void): void {
        if (!solid) this.reset();
        this.input = input;
        this.bits = new Bits(input);
        this.write = write;
        this.size = size;
        this.start = this.written = this.pos;
        this.setEnd();
        if (this.newTable) this.readTables();
        while (this.ppmBlock ? this.decodePpm() : this.decodeLz()) this.readTables();
        if (this.pos - this.start !== size) throw new Error(`RAR29: size mismatch ${this.pos - this.start}/${size}`);
        this.flush();
    }

    private reset(): void {
        this.close();
        this.pos = 0;
        this.newTable = true;
        this.lengths.fill(0);
        this.distances.fill(0);
        this.lastLength = this.lastDistance = 0;
        this.definitions = [];
        this.lastFilter = 0;
        this.filters = [];
    }

    private setEnd(): void { this.end = Math.min(this.start + this.size, this.out.length); }

    /** Make room for more output and keep one window of history. */
    private slide(): void {
        this.flush();
        const shift = this.pos - WINDOW;
        this.out.copyWithin(0, shift, this.pos);
        for (const filter of this.filters) filter.start -= shift;
        this.pos -= shift;
        this.written -= shift;
        this.start -= shift;
        this.setEnd();
    }

    /** Hand over the output that is final. Bytes under a filter wait for the end of its block. */
    private flush(): void {
        while (this.filters.length) {
            const { start, length } = this.filters[0];
            if (start < this.written) throw new Error('RAR29: overlapping filters');
            this.writeTo(Math.min(start, this.pos));
            if (start + length > this.pos) return;
            let block: Uint8Array = this.out.subarray(start, start + length);
            // Several filters over one block work on each other's result.
            while (this.filters[0]?.start === start && this.filters[0].length === length) {
                block = filterBlock(block, this.filters.shift()!, start - this.start);
            }
            this.write(block);
            this.written = start + length;
        }
        this.writeTo(this.pos);
    }

    private writeTo(end: number): void {
        if (end > this.written) this.write(this.out.subarray(this.written, end));
        this.written = end;
    }

    private readTables(): void {
        const { bits } = this;
        bits.align();
        this.ppmBlock = !!bits.peek(1);
        if (this.ppmBlock) {
            if (!this.createPpm) throw new Error('RAR29: PPMd codec required');
            this.ppm ??= this.createPpm();
            this.escape = this.ppm.start(this.input, bits.offset);
            return;
        }
        bits.read(1);
        const old = this.lengths;
        if (!bits.read(1)) old.fill(0);
        const bl = new Uint8Array(20);
        for (let i = 0; i < bl.length; i++) {
            const len = bits.read(4);
            if (len === 15) {
                const zeros = bits.read(4);
                if (!zeros) bl[i] = 15;
                else i += zeros + 1;
            } else bl[i] = len;
        }
        const bc = table(bl), lengths = new Uint8Array(old.length);
        for (let i = 0; i < lengths.length;) {
            const n = bits.symbol(bc);
            if (n < 16) { lengths[i] = (n + old[i]) & 15; i++; }
            else {
                const count = (n === 16 || n === 18) ? bits.read(3) + 3 : bits.read(7) + 11;
                if (n < 18 && !i) throw new Error('RAR29: repeat before table start');
                const end = Math.min(lengths.length, i + count);
                lengths.fill(n < 18 ? lengths[i - 1] : 0, i, end); i = end;
            }
        }
        this.lit = table(lengths.subarray(0, 299)); this.dist = table(lengths.subarray(299, 359));
        this.low = table(lengths.subarray(359, 376)); this.rep = table(lengths.subarray(376)); old.set(lengths);
        this.lowRepeat = this.previousLow = 0;
    }

    private put(byte: number): void {
        if (this.pos >= this.end) throw new Error('RAR29: output overflow');
        this.out[this.pos++] = byte;
    }

    private copy(length: number, distance: number): void {
        const { out, pos } = this, to = pos + length;
        if (!distance || distance > pos || distance > WINDOW || to > this.end) {
            throw new Error(`RAR29: invalid match ${pos - this.start}+${length} distance ${distance}`);
        }
        for (let i = pos; i < to; i++) out[i] = out[i - distance];
        this.pos = to;
    }

    private remember(distance: number): void { this.distances.copyWithin(1, 0, 3); this.distances[0] = distance; }

    /** Returns whether another coding block follows in this file. */
    private decodeLz(): boolean {
        const { bits, lit, dist, low, rep, distances } = this;
        for (;;) {
            if (this.pos >= 2 * WINDOW) this.slide();
            const n = bits.symbol(lit);
            if (n < 256) { this.put(n); continue; }
            if (n === 256) {
                if (bits.read(1)) return true;
                this.newTable = !!bits.read(1);
                return false;
            }
            if (n === 257) { this.readFilter(() => bits.read(8)); continue; }
            if (n === 258) { if (this.lastLength) this.copy(this.lastLength, this.lastDistance); continue; }
            let length: number, distance: number;
            if (n >= 271) {
                const l = n - 271;
                length = LENGTH[l] + 3 + bits.read(LBITS[l]);
                const d = bits.symbol(dist), count = DBITS[d];
                distance = DIST[d] + 1;
                if (count) {
                    if (d > 9) {
                        if (count > 4) distance += bits.read(count - 4) * 16;
                        if (this.lowRepeat) { this.lowRepeat--; distance += this.previousLow; }
                        else {
                            const lo = bits.symbol(low);
                            if (lo === 16) { this.lowRepeat = 15; distance += this.previousLow; }
                            else { distance += lo; this.previousLow = lo; }
                        }
                    } else distance += bits.read(count);
                }
                if (distance >= 8192) { length++; if (distance >= 262144) length++; }
                this.remember(distance);
            } else if (n < 263) {
                const d = n - 259; distance = distances[d];
                distances.copyWithin(1, 0, d); distances[0] = distance;
                const l = bits.symbol(rep); length = LENGTH[l] + 2 + bits.read(LBITS[l]);
            } else {
                const d = n - 263; distance = SHORT_DIST[d] + 1 + bits.read(SHORT_BITS[d]); length = 2; this.remember(distance);
            }
            this.lastLength = length; this.lastDistance = distance; this.copy(length, distance);
        }
    }

    /** Returns whether another coding block follows in this file. */
    private decodePpm(): boolean {
        const ppm = this.ppm!, next = () => ppm.next();
        for (;;) {
            if (this.pos >= 2 * WINDOW) this.slide();
            const symbol = next();
            if (symbol !== this.escape) { this.put(symbol); continue; }
            const command = next();
            if (command === 0) { this.bits.seek(ppm.offset()); return true; }
            if (command === 2) { this.newTable = true; return false; }
            if (command === 3) this.readFilter(next);
            else if (command === 4) {
                const distance = next() * 65536 + next() * 256 + next() + 2;
                this.copy(next() + 32, distance);
            } else if (command === 5) this.copy(next() + 4, 1);
            else this.put(symbol); // The escape symbol itself.
        }
    }

    private readFilter(byte: () => number): void {
        const flags = byte();
        let size = (flags & 7) + 1;
        if (size === 7) size = byte() + 7;
        else if (size === 8) size = byte() * 256 + byte();
        const v = new Bits(new BufferSource(Uint8Array.from({ length: size }, byte)));
        const { definitions } = this;
        let index = this.lastFilter;
        if (flags & 128) {
            index = v.data();
            if (index === 0) definitions.length = 0;
            else index--;
        }
        if (index > definitions.length || index > 1024) throw new Error('RAR29: invalid filter index');
        this.lastFilter = index;
        const fresh = index === definitions.length;
        const start = this.pos + v.data() + ((flags & 64) ? 258 : 0);
        const length = (flags & 32) ? v.data() : (definitions[index]?.length ?? 0);
        const registers = new Uint32Array(7); registers[4] = length;
        if (flags & 16) {
            const mask = v.read(7);
            for (let i = 0; i < 7; i++) if (mask & (1 << i)) registers[i] = v.data();
        }
        let kind = definitions[index]?.kind ?? 0;
        if (fresh) {
            const codeSize = v.data();
            if (!codeSize || codeSize >= 65536) throw new Error('RAR29: invalid VM program size');
            const code = new Uint8Array(codeSize);
            for (let i = 0; i < codeSize; i++) code[i] = v.read(8);
            let xor = 0; for (const b of code) xor ^= b;
            if (xor) throw new Error('RAR29: VM checksum mismatch');
            kind = FILTERS.find(f => f[0] === codeSize && f[1] === crc32(code))?.[2] ?? 0;
            if (!kind) throw new Error(`RAR29: unsupported VM program (${codeSize}, CRC ${crc32(code).toString(16)})`);
            definitions.push({ kind, length });
        } else definitions[index].length = length;
        if (flags & 8) throw new Error('RAR29: VM global data is unsupported');
        if (!length || length > WINDOW || start - this.start + length > this.size) throw new Error('RAR29: invalid filter extent');
        this.filters.push({ start, length, kind, registers });
    }
}
