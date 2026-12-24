// Unit tests for the UDF disc reader (packages/formats/src/iso/udf.ts). Pure: a small UDF 1.02
// volume is laid out in memory from the ECMA-167 descriptor layouts.

import { describe, expect, test } from "bun:test";
import { BufferSource } from "@bottleship/formats/unpack/source";
import { IsoImage, extractIsoToMap, parseUdf, readDisc } from "@bottleship/formats/iso";

const SECTOR = 2048;
const PARTITION = 300;
const SECTORS = 400;

type Extent = { block: number; length: number; type?: number };

class Disc {
    readonly bytes = new Uint8Array(SECTORS * SECTOR);
    readonly view = new DataView(this.bytes.buffer);

    /** Write a descriptor and seal its tag: identifier, then the checksum over the tag. */
    tag(at: number, id: number): void {
        this.view.setUint16(at, id, true);
        this.view.setUint16(at + 2, 2, true);
        this.bytes[at + 4] = 0;
        let sum = 0;
        for (let i = 0; i < 16; i++) if (i !== 4) sum += this.bytes[at + i]!;
        this.bytes[at + 4] = sum & 0xff;
    }

    longAd(at: number, length: number, block: number): void {
        this.view.setUint32(at, length, true);
        this.view.setUint32(at + 4, block, true);
    }

    cs0(at: number, text: string, wide = false): number {
        this.bytes[at] = wide ? 16 : 8;
        for (let i = 0; i < text.length; i++) {
            const c = text.charCodeAt(i);
            if (wide) this.view.setUint16(at + 1 + i * 2, c, false);
            else this.bytes[at + 1 + i] = c;
        }
        return 1 + text.length * (wide ? 2 : 1);
    }

    /** A file entry at partition block `block`, with short extents or its data embedded. */
    fileEntry(block: number, type: number, size: number, content: Extent[] | Uint8Array): void {
        const at = (PARTITION + block) * SECTOR;
        this.bytes[at + 27] = type;
        this.view.setUint32(at + 56, size, true);
        if (content instanceof Uint8Array) {
            this.view.setUint16(at + 34, 3, true);
            this.view.setUint32(at + 172, content.length, true);
            this.bytes.set(content, at + 176);
        } else {
            this.view.setUint32(at + 172, content.length * 8, true);
            content.forEach((e, i) => {
                this.view.setUint32(at + 176 + i * 8, (((e.type ?? 0) << 30) | e.length) >>> 0, true);
                this.view.setUint32(at + 180 + i * 8, e.block, true);
            });
        }
        this.tag(at, 261);
    }

    directory(block: number, dataBlock: number, entries: { name: string; icb: number; flags?: number; wide?: boolean }[]): void {
        const base = (PARTITION + dataBlock) * SECTOR;
        let at = base;
        for (const e of [{ name: "", icb: 1, flags: 0x0a, wide: false }, ...entries]) {
            this.bytes[at + 18] = e.flags ?? 0;
            this.longAd(at + 20, SECTOR, e.icb);
            const used = e.name ? this.cs0(at + 38, e.name, e.wide) : 0;
            this.bytes[at + 19] = used;
            this.tag(at, 257);
            at += (38 + used + 3) & ~3;
        }
        this.fileEntry(block, 4, at - base, [{ block: dataBlock, length: at - base }]);
    }

    fill(block: number, length: number, value: number): void {
        const at = (PARTITION + block) * SECTOR;
        this.bytes.fill(value, at, at + length);
    }
}

function volume(partitionMapType = 1): Disc {
    const d = new Disc();
    ["BEA01", "NSR02", "TEA01"].forEach((id, i) => d.bytes.set(new TextEncoder().encode(id), (16 + i) * SECTOR + 1));

    const anchor = 256 * SECTOR;
    d.view.setUint32(anchor + 16, 16 * SECTOR, true);
    d.view.setUint32(anchor + 20, 32, true);
    d.tag(anchor, 2);

    const primary = 32 * SECTOR;
    d.bytes[primary + 24 + 31] = d.cs0(primary + 24, "GAME_DVD", true);
    d.tag(primary, 1);

    const logical = 33 * SECTOR;
    d.bytes[logical + 84 + 127] = d.cs0(logical + 84, "Game volume");
    d.view.setUint32(logical + 212, SECTOR, true);
    d.longAd(logical + 248, SECTOR, 0);
    d.view.setUint32(logical + 268, 1, true);
    d.bytes[logical + 440] = partitionMapType;
    d.bytes[logical + 441] = partitionMapType === 1 ? 6 : 64;
    d.bytes.set(new TextEncoder().encode("*UDF Metadata Partition"), logical + 445 + (partitionMapType === 1 ? 100 : 0));
    d.tag(logical, 6);

    const partition = 34 * SECTOR;
    d.view.setUint32(partition + 188, PARTITION, true);
    d.tag(partition, 5);
    d.tag(35 * SECTOR, 8);

    d.longAd(PARTITION * SECTOR + 400, SECTOR, 1);
    d.tag(PARTITION * SECTOR, 256);

    d.directory(1, 2, [
        { name: "readme.txt", icb: 10 },
        { name: "Données é.dat", icb: 11, wide: true },
        { name: "gone.tmp", icb: 90, flags: 0x04 },
        { name: "sub", icb: 3, flags: 0x02 },
        { name: "empty.cfg", icb: 14 },
    ]);
    d.directory(3, 4, [{ name: "split.bin", icb: 12 }, { name: "sparse.bin", icb: 13 }]);

    d.fileEntry(10, 5, 15, new TextEncoder().encode("hello udf world"));
    // Two extents that touch are one run of blocks.
    d.fileEntry(11, 5, SECTOR + 100, [{ block: 20, length: SECTOR }, { block: 21, length: 100 }]);
    d.fill(20, SECTOR + 100, 0xab);
    d.fileEntry(12, 5, SECTOR + 7, [{ block: 31, length: SECTOR }, { block: 30, length: 7 }]);
    d.fill(31, SECTOR, 0x11);
    d.fill(30, 7, 0x22);
    // The middle was never recorded, so it reads as zeros whatever lies at its block.
    d.fileEntry(13, 5, 2 * SECTOR + 3, [{ block: 31, length: SECTOR }, { block: 20, length: SECTOR, type: 1 }, { block: 30, length: 3 }]);
    d.fileEntry(14, 5, 0, []);
    return d;
}

const mount = (d: Disc) => IsoImage.mount(new BufferSource(d.bytes));

describe("UDF disc", () => {
    test("walks the tree and reads embedded, contiguous, split and sparse files", () => {
        const files = extractIsoToMap(mount(volume()));
        expect([...files.keys()].sort()).toEqual(["Données é.dat", "empty.cfg", "readme.txt", "sub/sparse.bin", "sub/split.bin"]);
        expect(new TextDecoder().decode(files.get("readme.txt"))).toBe("hello udf world");
        expect(files.get("Données é.dat")).toEqual(new Uint8Array(SECTOR + 100).fill(0xab));
        expect(files.get("empty.cfg")!.length).toBe(0);

        const split = files.get("sub/split.bin")!;
        expect([split.length, split[0], split[SECTOR - 1], split[SECTOR], split[SECTOR + 6]]).toEqual([SECTOR + 7, 0x11, 0x11, 0x22, 0x22]);
        const sparse = files.get("sub/sparse.bin")!;
        expect([sparse.length, sparse[0], sparse[SECTOR], sparse[2 * SECTOR - 1], sparse[2 * SECTOR]]).toEqual([2 * SECTOR + 3, 0x11, 0, 0, 0x22]);
    });

    test("streaming yields the same bytes as reading at once", () => {
        const image = mount(volume());
        for (const file of readDisc(image).files) {
            const chunks: Uint8Array[] = [];
            image.readFileChunked(file, c => chunks.push(c.slice()), 1);
            expect(Buffer.concat(chunks).equals(Buffer.from(image.readFile(file)))).toBe(true);
            expect(image.readFile(file, 4)).toEqual(image.readFile(file).slice(0, 4));
        }
    });

    test("only a file that is not one run of blocks carries extents", () => {
        const byPath = new Map(parseUdf(mount(volume())).files.map(f => [f.path, f]));
        expect(byPath.get("Données é.dat")).toEqual({ path: "Données é.dat", lba: PARTITION + 20, size: SECTOR + 100 });
        expect(byPath.get("sub/split.bin")!.extents).toHaveLength(2);
        expect(byPath.get("readme.txt")!.extents).toHaveLength(1);
    });

    test("the label is the primary descriptor's, the name the logical volume's", () => {
        const { volumeLabel, volumeName } = readDisc(mount(volume()));
        expect([volumeLabel, volumeName]).toEqual(["GAME_DVD", "Game volume"]);
    });

    test("falls back to the reserve descriptors and to the anchor at the end", () => {
        const d = volume();
        d.bytes.copyWithin(48 * SECTOR, 32 * SECTOR, 36 * SECTOR);
        d.bytes.fill(0, 32 * SECTOR, 36 * SECTOR);
        const last = (SECTORS - 1) * SECTOR;
        d.bytes.fill(0, 256 * SECTOR, 257 * SECTOR);
        for (const [length, sector] of [[16, 20], [24, 28]] as const) {
            d.view.setUint32(last + length, 16 * SECTOR, true);
            d.view.setUint32(last + sector, length === 16 ? 32 : 48, true);
        }
        d.tag(last, 2);
        expect(readDisc(mount(d)).files).toHaveLength(5);
    });

    test("damage and layouts it cannot read fail by name", () => {
        const damaged = volume();
        damaged.bytes[(PARTITION + 12) * SECTOR + 8]! ^= 1;
        expect(() => readDisc(mount(damaged))).toThrow("no file entry for sub/split.bin");
        const short = volume();
        short.fileEntry(12, 5, SECTOR + 7, [{ block: 31, length: SECTOR }]);
        expect(() => readDisc(mount(short))).toThrow("7 of 2055 bytes have no extent: sub/split.bin");
        expect(() => readDisc(mount(volume(2)))).toThrow('partition map "*UDF Metadata Partition"');
    });
});
