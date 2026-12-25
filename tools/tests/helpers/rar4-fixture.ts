/** Builds RAR4 archives for the tests: stored files, and LZ streams over codes of fixed length. */
import { BufferSource } from '@bottleship/formats/unpack';
import { crc32 } from '../../../packages/formats/src/installer/binary';
import { Rar29Decoder } from '../../../packages/formats/src/rar/lz29';

export const text = (s: string) => new TextEncoder().encode(s);
const u16 = (n: number) => [n & 255, (n >>> 8) & 255];
const u32 = (n: number) => [...u16(n), ...u16(n >>> 16)];

/** Literal and length codes have 9 bits, distance codes 6, low-distance and repeat codes 5. A code is its symbol. */
export class LzBits {
    private readonly bits: number[] = [];
    put(value: number, count: number) {
        for (let i = count - 1; i >= 0; i--) this.bits.push((value >>> i) & 1);
        return this;
    }
    tables() {
        this.put(0, 2);
        for (let i = 0; i < 20; i++) this.put(5, 4);
        for (let i = 0; i < 404; i++) this.put(i < 299 ? 9 : i < 359 ? 6 : 5, 5);
        return this;
    }
    bytes() {
        const out = new Uint8Array(Math.ceil(this.bits.length / 8));
        this.bits.forEach((bit, i) => out[i >>> 3] |= bit << (7 - (i & 7)));
        return out;
    }
    end(newTable = false) { return this.put(256, 9).put(newTable ? 1 : 0, 2).bytes(); }
}

export function literals(data: Uint8Array): Uint8Array {
    const bits = new LzBits().tables();
    for (const byte of data) bits.put(byte, 9);
    return bits.end();
}

/** Decodes packed files that form one solid group. */
export function decodeRar29(...files: Array<{ input: Uint8Array; size: number }>): Uint8Array[] {
    const decoder = new Rar29Decoder();
    return files.map(({ input, size }, i) => {
        const chunks: Uint8Array[] = [];
        decoder.decode(new BufferSource(input), size, i > 0, bytes => { chunks.push(bytes.slice()); });
        return new Uint8Array(Buffer.concat(chunks));
    });
}

export interface Member { name: string; data?: Uint8Array; packed?: Uint8Array; flags?: number; method?: number; version?: number; size?: number; crc?: number; dir?: boolean; }

export const compressed = (name: string, value: string): Member => ({ name, data: text(value), packed: literals(text(value)), method: 0x35 });

const block = (type: number, flags: number, body: number[]) => {
    const bytes = Uint8Array.from([type, ...u16(flags), ...u16(body.length + 7), ...body]);
    return Uint8Array.from([...u16(crc32(bytes) & 65535), ...bytes]);
};

export function rar4(members: Member[], volume?: { number: number; more: boolean }): Uint8Array {
    const files = members.flatMap(e => {
        const data = e.data ?? new Uint8Array(0), packed = e.packed ?? data, name = text(e.name);
        return [block(0x74, 0x8000 | (e.flags ?? 0) | (e.dir ? 0xe0 : 0), [...u32(packed.length), ...u32(e.size ?? data.length), 2,
            ...u32(e.crc ?? crc32(data)), ...u32(0), e.version ?? 29, e.method ?? 0x30, ...u16(name.length), ...u32(e.dir ? 16 : 0), ...name]), packed];
    });
    return new Uint8Array(Buffer.concat([
        Uint8Array.from([0x52, 0x61, 0x72, 0x21, 0x1a, 7, 0]),
        block(0x73, volume ? 0x11 : 0, [0, 0, 0, 0, 0, 0]),
        ...files,
        volume ? block(0x7b, volume.more ? 9 : 8, u16(volume.number)) : block(0x7b, 0, []),
    ]));
}

/** A volume set around one file that is cut after each of `cuts` packed bytes. */
export function rar4Volumes(member: Member, cuts: number[], before: Member[] = [], after: Member[] = []): Uint8Array[] {
    const data = member.data!, packed = member.packed ?? data, last = cuts.length;
    return [...cuts, packed.length].map((end, i) => {
        const part = packed.subarray(i ? cuts[i - 1] : 0, end);
        // Only the last part has the checksum of the file, the others have that of their packed bytes.
        const split = { ...member, packed: part, crc: i === last ? member.crc : crc32(part), flags: (i ? 1 : 0) | (i < last ? 2 : 0) };
        return rar4([...(i ? [] : before), split, ...(i === last ? after : [])], { number: i, more: i < last });
    });
}
