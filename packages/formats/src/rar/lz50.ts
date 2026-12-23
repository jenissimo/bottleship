// RAR 5 LZ block decoding, based on libarchive's BSD-licensed RAR5 reader.
/* Copyright (c) 2018 Grzegorz Antoniak (http://antoniak.org)
* All rights reserved.
*
* Redistribution and use in source and binary forms, with or without
* modification, are permitted provided that the following conditions
* are met:
* 1. Redistributions of source code must retain the above copyright
*    notice, this list of conditions and the following disclaimer.
* 2. Redistributions in binary form must reproduce the above copyright
*    notice, this list of conditions and the following disclaimer in the
*    documentation and/or other materials provided with the distribution.
*
* THIS SOFTWARE IS PROVIDED BY THE AUTHOR(S) ``AS IS'' AND ANY EXPRESS OR
* IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES
* OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED.
* IN NO EVENT SHALL THE AUTHOR(S) BE LIABLE FOR ANY DIRECT, INDIRECT,
* INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT
* NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
* DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
* THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
* (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF
* THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
*/
class BlockBits {
    private position = 0;

    constructor(private readonly data: Uint8Array, private readonly limit: number) {}

    get remaining(): number { return this.limit - this.position; }

    peek(count: number): number {
        let value = 0;
        for (let pos = this.position, left = count; left > 0;) {
            const bit = pos & 7;
            const take = Math.min(left, 8 - bit);
            const byte = this.data[pos >>> 3] ?? 0;
            value = (value << take) | ((byte >>> (8 - bit - take)) & ((1 << take) - 1));
            pos += take;
            left -= take;
        }
        return value;
    }

    read(count: number): number {
        if (count > this.remaining) throw new Error("RAR5: truncated compressed block");
        const value = this.peek(count);
        this.position += count;
        return value;
    }

    filterNumber(): number {
        const count = this.read(2) + 1;
        let value = 0;
        for (let i = 0; i < count; i++) value += this.read(8) * 2 ** (8 * i);
        return value;
    }
}

class Huffman {
    private readonly codes = new Uint16Array(1 << 15);

    constructor(lengths: Uint8Array) {
        const counts = new Uint16Array(16);
        const next = new Uint16Array(16);
        for (const length of lengths) counts[length]++;
        let code = 0;
        for (let length = 1; length <= 15; length++) {
            code = (code + (length === 1 ? 0 : counts[length - 1])) * 2;
            if (code + counts[length] > 2 ** length) throw new Error("RAR5: oversubscribed Huffman table");
            next[length] = code;
        }
        for (let symbol = 0; symbol < lengths.length; symbol++) {
            const length = lengths[symbol];
            if (!length) continue;
            const width = 1 << (15 - length);
            const start = next[length]++ * width;
            this.codes.fill((symbol << 4) | length, start, start + width);
        }
    }

    read(bits: BlockBits): number {
        const code = this.codes[bits.peek(15)];
        if (!code) throw new Error("RAR5: invalid Huffman symbol");
        bits.read(code & 15);
        return code >>> 4;
    }
}

function readTables(bits: BlockBits) {
    const alphabet = new Uint8Array(20);
    for (let at = 0; at < alphabet.length;) {
        const value = bits.read(4);
        if (value === 15) {
            const zeroes = bits.read(4);
            if (zeroes) {
                at += zeroes + 2;
                continue;
            }
        }
        alphabet[at++] = value;
    }
    const alphabetTable = new Huffman(alphabet);
    const lengths = new Uint8Array(306 + 64 + 16 + 44);
    for (let at = 0; at < lengths.length;) {
        const value = alphabetTable.read(bits);
        if (value < 16) {
            lengths[at++] = value;
            continue;
        }
        if (value < 18 && at === 0) throw new Error("RAR5: repeated length has no predecessor");
        const count = (value & 1) ? 11 + bits.read(7) : 3 + bits.read(3);
        const end = Math.min(at + count, lengths.length);
        if (value < 18) lengths.fill(lengths[at - 1], at, end);
        at = end;
    }
    return {
        literal: new Huffman(lengths.subarray(0, 306)),
        distance: new Huffman(lengths.subarray(306, 370)),
        lowDistance: new Huffman(lengths.subarray(370, 386)),
        repeatLength: new Huffman(lengths.subarray(386)),
    };
}

interface Filter { start: number; length: number; type: number; channels: number }

function applyFilter(output: Uint8Array, filter: Filter): void {
    const { start, length, type, channels } = filter;
    const data = output.subarray(start, start + length);
    if (type === 0) {
        const original = data.slice();
        let at = 0;
        for (let channel = 0; channel < channels; channel++) {
            let previous = 0;
            for (let i = channel; i < length; i += channels) {
                previous = (previous - original[at++]) & 255;
                data[i] = previous;
            }
        }
        return;
    }
    const view = new DataView(data.buffer, data.byteOffset, length);
    if (type === 3) {
        for (let i = 0; i + 3 < length; i += 4) {
            if (data[i + 3] !== 0xeb) continue;
            const address = (view.getUint32(i, true) & 0xffffff) - Math.floor((i + start) / 4);
            view.setUint32(i, 0xeb000000 | (address & 0xffffff), true);
        }
        return;
    }
    const range = 0x1000000;
    for (let i = 0; i + 4 < length; i++) {
        if (data[i] !== 0xe8 && (type !== 2 || data[i] !== 0xe9)) continue;
        i++;
        const offset = (start + i) % range;
        const address = view.getInt32(i, true);
        if (address < 0 && address + offset >= 0) view.setInt32(i, address + range, true);
        if (address >= 0 && address < range) view.setInt32(i, address - offset, true);
        i += 3;
    }
}

function matchLength(bits: BlockBits, slot: number): number {
    if (slot < 8) return 2 + slot;
    const extra = (slot >>> 2) - 1;
    return 2 + ((4 | (slot & 3)) << extra) + bits.read(extra);
}

/** Decode one independent RAR5 file. The caller verifies the file CRC before writing it. */
export function decodeRar50(input: Uint8Array, size: number, dictionary: number): Uint8Array {
    if (!Number.isSafeInteger(size) || size < 0 || size > 512 * 1024 * 1024) throw new Error("RAR5: file exceeds the decoder's 512 MiB limit");
    const output = new Uint8Array(size);
    const distances = [0, 0, 0, 0];
    const filters: Filter[] = [];
    let previousLength = 0;
    let tables: ReturnType<typeof readTables> | undefined;
    let written = 0;
    let offset = 0;
    let last = false;
    while (!last) {
        if (offset + 3 > input.length) throw new Error("RAR5: missing compressed block header");
        const flags = input[offset++];
        const checksum = input[offset++];
        const width = 1 + ((flags >>> 3) & 3);
        if (width > 3 || offset + width > input.length) throw new Error("RAR5: invalid compressed block size");
        let packedSize = 0;
        let computed = 0x5a ^ flags;
        for (let i = 0; i < width; i++) {
            const byte = input[offset++];
            packedSize |= byte << (8 * i);
            computed ^= byte;
        }
        if (computed !== checksum || !packedSize || offset + packedSize > input.length) throw new Error("RAR5: invalid compressed block");
        const bits = new BlockBits(input.subarray(offset, offset + packedSize), (packedSize - 1) * 8 + 1 + (flags & 7));
        offset += packedSize;
        last = (flags & 64) !== 0;
        if (flags & 128) tables = readTables(bits);
        if (!tables) throw new Error("RAR5: first block has no Huffman tables");

        while (bits.remaining) {
            const symbol = tables.literal.read(bits);
            if (symbol < 256) {
                if (written >= size) throw new Error("RAR5: output overrun");
                output[written++] = symbol;
                continue;
            }
            if (symbol === 256) {
                const start = written + bits.filterNumber();
                const length = bits.filterNumber();
                const type = bits.read(3);
                const channels = type === 0 ? bits.read(5) + 1 : 0;
                const previous = filters.at(-1);
                if (type > 3 || length < 4 || length > 0x400000 || start + length > size ||
                    (previous && start < previous.start + previous.length)) throw new Error("RAR5: invalid filter");
                filters.push({ start, length, type, channels });
                continue;
            }

            let distance = distances[0];
            let length = previousLength;
            if (symbol >= 262) {
                length = matchLength(bits, symbol - 262);
                const slot = tables.distance.read(bits);
                const extra = slot < 4 ? 0 : (slot >>> 1) - 1;
                distance = 1 + (slot < 4 ? slot : (2 + (slot & 1)) * 2 ** extra);
                distance += extra < 4 ? bits.read(extra) : bits.read(extra - 4) * 16 + tables.lowDistance.read(bits);
                length += Number(distance > 256) + Number(distance > 8192) + Number(distance > 262144);
                distances.unshift(distance);
                distances.pop();
            } else if (symbol > 257) {
                [distance] = distances.splice(symbol - 258, 1);
                distances.unshift(distance);
                length = matchLength(bits, tables.repeatLength.read(bits));
            }
            if (!length) continue;
            if (distance <= 0 || distance > written || distance > dictionary || written + length > size) throw new Error("RAR5: invalid match");
            for (let i = 0; i < length; i++, written++) output[written] = output[written - distance];
            previousLength = length;
        }
    }
    if (offset !== input.length || written !== output.length) throw new Error("RAR5: compressed or decoded size mismatch");
    for (const filter of filters) applyFilter(output, filter);
    return output;
}
