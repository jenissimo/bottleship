import { expect, test } from 'bun:test';
import { BufferSource } from '@bottleship/formats/unpack';
import { crc32 } from '../../packages/formats/src/installer/binary';
import { Rar29Decoder } from '../../packages/formats/src/rar/lz29';
import { LzBits } from './helpers/rar4-fixture';

const WINDOW = 4 * 1024 * 1024;

/** Writes LZ operations and works out their result over the whole output, without a window. */
class Stream {
    readonly bits = new LzBits();
    private readonly out: Uint8Array;
    size = 0;
    constructor(capacity: number, history = new Uint8Array(0)) {
        this.out = new Uint8Array(capacity);
        this.out.set(history);
        this.size = history.length;
    }
    literal(byte: number) { this.bits.put(byte, 9); this.out[this.size++] = byte; return this; }
    private copied(length: number, distance: number) {
        for (let i = 0; i < length; i++, this.size++) this.out[this.size] = this.out[this.size - distance]!;
        return this;
    }
    /** 258 bytes from a distance up to 4. */
    near(distance: number) { this.bits.put(298, 9).put(31, 5).put(distance - 1, 6); return this.copied(258, distance); }
    /** The same match again, until there are `size` bytes. */
    until(size: number, distance: number) {
        while (this.size < size) { this.bits.put(258, 9); this.copied(258, distance); }
        return this;
    }
    /** Five bytes from the far end of the dictionary. */
    far() { this.bits.put(271, 9).put(59, 6).put(16383, 14).put(15, 5); return this.copied(5, WINDOW); }
    get result() { return this.out.slice(0, this.size); }
}

function decode(decoder: Rar29Decoder, packed: Uint8Array, size: number, solid = false) {
    const out = new Uint8Array(size);
    let at = 0, longest = 0;
    decoder.decode(new BufferSource(packed), size, solid, bytes => { out.set(bytes, at); at += bytes.length; longest = Math.max(longest, bytes.length); });
    expect(at).toBe(size);
    return { out, longest };
}

test('matches reach a full dictionary back while the output slides through the window', () => {
    const stream = new Stream(5 * WINDOW);
    stream.bits.tables();
    stream.literal(65).literal(66).literal(67).near(3).until(WINDOW, 3).literal(1).far();
    // The decoder has just moved its output when it gets to the second match.
    stream.near(4).until(2 * WINDOW, 4).far().literal(2).near(4).until(4.5 * WINDOW, 4).far();
    const expected = stream.result, decoder = new Rar29Decoder();
    const { out, longest } = decode(decoder, stream.bits.end(), expected.length);
    expect(Buffer.compare(out, expected)).toBe(0);
    expect(longest).toBeLessThan(2 * WINDOW + 300);

    // The next solid file starts with the coding tables and the dictionary of this one.
    const next = new Stream(5 * WINDOW, expected);
    next.far().literal(1);
    expect(Buffer.compare(decode(decoder, next.bits.end(), 6, true).out, next.result.subarray(expected.length))).toBe(0);
    expect(() => decode(new Rar29Decoder(), new LzBits().tables().put(271, 9).put(59, 6).put(16383, 14).put(15, 5).end(), 5)).toThrow('invalid match');
});

/** Bytes with the size and CRC32 by which the decoder knows a standard VM program. */
function program(size: number, crc: number): Uint8Array {
    const table = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
    const bytes = new Uint8Array(size);
    for (let seed = 0; ; seed++) {
        new DataView(bytes.buffer).setUint32(0, seed, true);
        // Run the CRC backwards over the last four bytes, which then lead to the wanted value.
        let state = ~crc >>> 0;
        for (let i = 0; i < 4; i++) {
            const index = table.findIndex(value => value >>> 24 === state >>> 24);
            state = (((state ^ table[index]!) << 8) | index) >>> 0;
        }
        const before = ~crc32(bytes.subarray(0, size - 4)) >>> 0;
        new DataView(bytes.buffer).setUint32(size - 4, (state ^ before) >>> 0, true);
        if (bytes.reduce((sum, byte) => sum ^ byte, 0) === 0) return bytes;
    }
}

test('a filter block that lies across the window edge is filtered once and leaves the history alone', () => {
    const start = 2 * WINDOW - 100_000, length = 200_000;
    const record = new LzBits();
    const number = (value: number) => record.put(3, 2).put(value, 32);
    number(0); number(start); number(length);
    record.put(1, 7); number(1); // One channel.
    const delta = program(29, 0x0e06077d);
    number(delta.length);
    for (const byte of delta) record.put(byte, 8);
    const filter = record.bytes();

    const stream = new Stream(3 * WINDOW);
    stream.bits.tables().put(257, 9).put(0x80 | 0x20 | 0x10 | 7, 8).put(filter.length, 16);
    for (const byte of filter) stream.bits.put(byte, 8);
    stream.literal(255).near(1).until(2.5 * WINDOW, 1);
    const expected = stream.result;
    // The delta filter subtracts, so a run of -1 counts up.
    for (let i = 0; i < length; i++) expected[start + i] = i + 1;
    expect(Buffer.compare(decode(new Rar29Decoder(), stream.bits.end(), expected.length).out, expected)).toBe(0);
});
