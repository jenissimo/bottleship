import { beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { deflateSync, deflateRawSync, gzipSync } from "node:zlib";
import { deflate } from "pako";
import { writeZipStream } from "@bottleship/formats/wgb/zip-stream";
import { BufferSource, ZipArchive } from "@bottleship/formats/zip";
import { UnpackDecoder, UNPACK_STORE, UNPACK_LZMA1 } from "@bottleship/formats/unpack";
import { extractInno, MultiSliceReader, parseSliceFile, type InnoParseResult } from "@bottleship/formats/inno";
import { CompressionMethod } from "@bottleship/formats/inno/header";
import { decompressChunkStream } from "@bottleship/formats/inno/chunk-reader";
import { ExtractionArena, orderInstallerParts } from "../../src/worker/runtime/filesystem/installer-opfs";
import { writeBytesToFileHandle } from "../../src/save-as";
import { useProcessTestTimeout } from "./helpers/process-test-timeout";
useProcessTestTimeout();

let decoder: UnpackDecoder;
beforeAll(async () => {
    decoder = new UnpackDecoder();
    await decoder.init(readFileSync(new URL("../../public/unpack-streaming.wasm", import.meta.url)));
});

test("streamed ZIP64 preserves UTF-8 names, empty files and CRCs in an independent reader", async () => {
    const payload = new Uint8Array(900_003).map((_, i) => i * 17 & 255);
    const blocks: { at: number; bytes: Uint8Array }[] = [];
    let maxRead = 0;
    const size = await writeZipStream([
        { name: "rom/данные.bin", source: { size: payload.length, readRange: async (a, b) => {
            maxRead = Math.max(maxRead, b - a); return payload.subarray(a, b);
        } } },
        { name: "empty", source: new BufferSource(new Uint8Array(0)) },
    ], { write: (bytes, at) => { blocks.push({ at, bytes: bytes.slice() }); } });
    expect(maxRead).toBeLessThanOrEqual(256 * 1024);
    const zip = new Uint8Array(size);
    for (const { at, bytes } of blocks) zip.set(bytes, at);
    // Other runtime tests install browser globals; isolate the independent Node ZIP reader.
    const independent = Bun.spawnSync([process.execPath, "-e", `
        import JSZip from "jszip";
        import { createHash } from "node:crypto";
        const archive = await JSZip.loadAsync(await Bun.stdin.arrayBuffer(), { checkCRC32: true });
        const data = await archive.file("rom/данные.bin").async("uint8array");
        console.log(JSON.stringify({ size: data.length, hash: createHash("sha256").update(data).digest("hex"),
            empty: (await archive.file("empty").async("uint8array")).length }));
    `], { stdin: zip, stdout: "pipe", stderr: "pipe" });
    expect(independent.exitCode).toBe(0);
    expect(JSON.parse(new TextDecoder().decode(independent.stdout))).toEqual({
        size: payload.length, hash: createHash("sha256").update(payload).digest("hex"), empty: 0,
    });
    const runtime = new ZipArchive(new BufferSource(zip)); await runtime.init();
    expect(await runtime.readEntry(runtime.getEntry("rom/данные.bin")!)).toEqual(payload);
});

test("streamed ZIP rejects a short source instead of publishing truncated data", async () => {
    await expect(writeZipStream([{ name: "bad", source: { size: 10, readRange: async () => new Uint8Array(9) } }],
        { write() {} })).rejects.toThrow("Truncated ZIP input");
});

test("decoder pulls bounded input and delivers bounded output, with short-read detection", () => {
    const bytes = new Uint8Array(2_000_003).fill(42);
    let readMax = 0, writeMax = 0, written = 0;
    decoder.decodeSourceToCallback(UNPACK_STORE, { size: bytes.length, readRangeSync(a, b) {
        readMax = Math.max(readMax, b - a); return bytes.subarray(a, b);
    } }, data => { writeMax = Math.max(writeMax, data.length); written += data.length; return true; });
    expect(written).toBe(bytes.length);
    expect(readMax).toBeLessThanOrEqual(256 * 1024);
    expect(writeMax).toBeLessThanOrEqual(256 * 1024);
    expect(() => decoder.decodeSourceToCallback(UNPACK_STORE, { size: 2, readRangeSync: () => new Uint8Array(1) }, () => true)).toThrow();
});

test("range-backed LZMA remains correct when decoder instances alternate", async () => {
    const another = new UnpackDecoder();
    await another.init(readFileSync(new URL("../../public/unpack-streaming.wasm", import.meta.url)));
    const data = readFileSync(new URL("./fixtures/inno/lzma/hello.lzma1", import.meta.url));
    const props = readFileSync(new URL("./fixtures/inno/lzma/hello.props", import.meta.url));
    const expected = readFileSync(new URL("./fixtures/inno/lzma/hello.txt", import.meta.url));
    for (const current of [decoder, another, decoder]) {
        const out: Uint8Array[] = [];
        current.decodeSourceToCallback(UNPACK_LZMA1, { size: data.length, readRangeSync: (a, b) => data.subarray(a, b) },
            chunk => { out.push(chunk.slice()); return true; }, props);
        expect(Buffer.concat(out)).toEqual(expected);
    }
});

test("OPFS arena handles partial I/O and isolates interleaved file extents", () => {
    const bytes = new Uint8Array(100);
    const arena = new ExtractionArena({ truncate() {}, flush() {}, close() {},
        write(data, { at }) { const n = Math.min(3, data.length); bytes.set(data.subarray(0, n), at); return n; },
        read(data, { at }) { const n = Math.min(2, data.length); data.set(bytes.subarray(at, at + n)); return n; },
    });
    const a = arena.reserve(8), b = arena.reserve(8);
    a.writeAt(new Uint8Array([1, 2, 3, 4]), 4); b.writeAt(new Uint8Array(8).fill(9), 0);
    expect(a.readRangeSync(4, 8)).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(b.readRangeSync(0, 8)).toEqual(new Uint8Array(8).fill(9));
    expect(() => a.writeAt(new Uint8Array(9), 0)).toThrow("out of bounds");
});

test("multipart ordering supports disk letters and rejects missing, foreign and duplicate parts", () => {
    const parts = [{ name: "Setup-2a.bin" }, { name: "Setup-1b.bin" }, { name: "Setup-1a.bin" }];
    expect(orderInstallerParts(parts, "setup.exe", 2, 3).map(p => p.name)).toEqual(["Setup-1a.bin", "Setup-1b.bin", "Setup-2a.bin"]);
    expect(() => orderInstallerParts(parts.slice(1), "setup.exe", 2, 3)).toThrow("Missing installer part");
    expect(() => orderInstallerParts([...parts, { name: "other.bin" }], "setup.exe", 2, 3)).toThrow("do not belong");
    expect(() => orderInstallerParts([parts[2]!, parts[2]!], "setup.exe", 2, 1)).toThrow("do not belong");
});

test("saving a disk-backed Blob never requests its entire ArrayBuffer and aborts on failure", async () => {
    class DiskBlob extends Blob { arrayBuffer(): Promise<ArrayBuffer> { throw new Error("Whole-file read"); } }
    const input = new DiskBlob([new Uint8Array(9 * 1024 * 1024)]);
    let written = 0, closed = false, aborted = false;
    const handle = { createWritable: async () => ({
        write: async (chunk: Blob) => { expect(chunk.size).toBeLessThanOrEqual(4 * 1024 * 1024); written += chunk.size; },
        close: async () => { closed = true; }, abort: async () => { aborted = true; },
    }) } as unknown as FileSystemFileHandle;
    await writeBytesToFileHandle(handle, input);
    expect(written).toBe(input.size); expect(closed).toBe(true); expect(aborted).toBe(false);
    const broken = { createWritable: async () => ({ write: async () => { throw new Error("Disk full"); }, abort: async () => { aborted = true; } }) } as unknown as FileSystemFileHandle;
    await expect(writeBytesToFileHandle(broken, input)).rejects.toThrow("Disk full");
    expect(aborted).toBe(true);
});

test("Galaxy segment assembly streams zlib, hashes in file order, and fans out deduplicated paths", async () => {
    const first = new Uint8Array(400_000).fill(65), second = new Uint8Array(300_000).fill(66);
    const expected = Buffer.concat([first, second]);
    const segments = [deflate(first), second];
    const dataEntries = segments.map((bytes, i) => ({ firstSlice: 0, lastSlice: 0, sortOffset: i * 1_000_000,
        fileOffset: 0n, fileSize: BigInt(bytes.length), chunkSize: BigInt(bytes.length),
        uncompressedSize: BigInt(i ? second.length : first.length), checksumType: "crc32", checksum: new Uint8Array(4),
        timestamp: 0n, fileVersion: 0n, options: 0, sign: 0, chunkCompressed: false, zlibFilter: !i }));
    const file = { source: "", destination: "data/one.bin", check: "", location: 0, additionalLocations: [1],
        assemblySize: BigInt(expected.length), galaxyChecksumType: "md5", galaxyChecksum: new Uint8Array(createHash("md5").update(expected).digest()), options: 0 };
    const parsed = { header: { compression: CompressionMethod.Stored, options: 0 }, offsets: { dataOffset: 0 },
        files: [file, { ...file, destination: "data/two.bin" }], dataEntries } as unknown as InnoParseResult;
    const slice = { readSpan(_slice: number, offset: number, length: number) {
        const i = Math.floor(offset / 1_000_000), at = offset % 1_000_000;
        const chunk = Buffer.concat([new Uint8Array([0x7a, 0x6c, 0x62, 0x1a]), segments[i]!]);
        return chunk.subarray(at, at + length);
    } };
    const results = new Map<string, Uint8Array[]>(); let maxRead = 0, closed = 0;
    await extractInno({ size: 0, readRangeSync: () => new Uint8Array(0) }, {
        wantFile: () => true,
        createAssemblyStore(size) { const bytes = new Uint8Array(size); return {
            size, writeAt: (data, at) => bytes.set(data, at),
            readRangeSync(a, b) { maxRead = Math.max(maxRead, b - a); return bytes.subarray(a, b); },
            close() { closed++; },
        }; },
    }, path => { const out: Uint8Array[] = []; results.set(path, out); return {
        begin() {}, data: bytes => { out.push(bytes.slice()); }, end: ok => { expect(ok).toBe(true); },
    }; }, decoder, parsed, slice);
    expect([...results.keys()]).toEqual(["data/one.bin", "data/two.bin"]);
    for (const out of results.values()) expect(Buffer.concat(out)).toEqual(expected);
    expect(maxRead).toBeLessThanOrEqual(256 * 1024); expect(closed).toBe(1);
});

test("a chunk longer than its first slice is read on through the following slices", () => {
    const payload = new Uint8Array(900_001).map((_, i) => i * 31 & 255);
    const chunk = Buffer.concat([new Uint8Array([0x7a, 0x6c, 0x62, 0x1a]), payload]);
    // Cuts away from the 256 KiB read blocks: reads start before, across and behind each border.
    const cuts = [0, 100_000, 300_007, 700_000, chunk.length];
    const slices = cuts.slice(1).map((end, i) => {
        const header = Buffer.alloc(12); header.write("idska32\x1a", "latin1"); header.writeUInt32LE(12 + end - cuts[i]!, 8);
        return parseSliceFile(Buffer.concat([header, chunk.subarray(cuts[i]!, end)]));
    });
    const reader = new MultiSliceReader(slices), out: Uint8Array[] = [];
    decompressChunkStream(reader, { firstSlice: 0, sortOffset: 12, chunkSize: payload.length,
        compression: CompressionMethod.Stored, encrypted: false }, decoder, bytes => { out.push(bytes.slice()); return true; });
    expect(Buffer.concat(out).equals(Buffer.from(payload))).toBe(true);
    for (const at of [99_999, 100_000, 100_001, 300_006, 300_007, 300_008, 700_000, chunk.length - 5]) {
        expect([...reader.readSpan(0, 12 + at, 5)]).toEqual([...chunk.subarray(at, at + 5)]);
    }
    expect(() => reader.readSpan(0, 12 + chunk.length, 1)).toThrow("missing data slice 4");
});
function innoZlibChunk(payload: Uint8Array, declaredSize = payload.length) {
    const bytes = Buffer.concat([new Uint8Array([0x7a, 0x6c, 0x62, 0x1a]), payload]);
    const reads: number[] = [];
    return {
        chunk: { firstSlice: 0, sortOffset: 0, chunkSize: declaredSize, compression: CompressionMethod.Zlib, encrypted: false },
        slice: { readSpan(_slice: number, offset: number, length: number) {
            if (offset >= 4) reads.push(length);
            return bytes.subarray(offset, offset + length);
        } },
        reads,
    };
}

test("Inno zlib streams multiple bounded reads and writes using independently compressed data", () => {
    const data = new Uint8Array(700_000);
    let seed = 12345;
    for (let i = 0; i < data.length; i++) {
        seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
        data[i] = seed & 255;
    }
    const input = innoZlibChunk(deflateSync(data));
    const out: Uint8Array[] = [];
    decompressChunkStream(input.slice, input.chunk, decoder, bytes => { out.push(bytes.slice()); return true; });
    expect(Buffer.concat(out)).toEqual(Buffer.from(data));
    expect(input.reads.length).toBeGreaterThan(1);
    expect(Math.max(...input.reads)).toBeLessThanOrEqual(256 * 1024);
    expect(Math.max(...out.map(bytes => bytes.length))).toBeLessThanOrEqual(256 * 1024);
});

test("Inno zlib refuses missing headers, truncated data, bad checksums and short reads", () => {
    const packed = deflateSync(new Uint8Array(700_000).fill(42));
    for (const size of [0, 1, 2, packed.length - 16, packed.length - 4, packed.length - 1]) {
        const input = innoZlibChunk(packed.subarray(0, size));
        expect(() => decompressChunkStream(input.slice, input.chunk, decoder, () => true)).toThrow("truncated zlib chunk");
    }
    const corrupt = packed.slice();
    corrupt[corrupt.length - 1]! ^= 1;
    const bad = innoZlibChunk(corrupt);
    expect(() => decompressChunkStream(bad.slice, bad.chunk, decoder, () => true)).toThrow("zlib decode failed");
    const short = innoZlibChunk(packed, packed.length + 1);
    expect(() => decompressChunkStream(short.slice, short.chunk, decoder, () => true)).toThrow("truncated chunk payload");
});

test("Inno zlib requires a zlib wrapper and accepts an empty decoded stream", () => {
    const data = new Uint8Array([1, 2, 3]);
    for (const packed of [gzipSync(data), deflateRawSync(data)]) {
        const input = innoZlibChunk(packed);
        expect(() => decompressChunkStream(input.slice, input.chunk, decoder, () => true)).toThrow("zlib decode failed");
    }
    const empty = innoZlibChunk(deflateSync(new Uint8Array(0)));
    let written = 0;
    decompressChunkStream(empty.slice, empty.chunk, decoder, bytes => { written += bytes.length; return true; });
    expect(written).toBe(0);
});

test("Inno zlib stops on a rejected output block and propagates sink errors", () => {
    const input = innoZlibChunk(deflateSync(new Uint8Array(2_000_000)));
    let calls = 0;
    expect(() => decompressChunkStream(input.slice, input.chunk, decoder, () => { calls++; return false; })).toThrow("aborted");
    expect(calls).toBe(1);
    expect(input.reads.length).toBe(1);
    const failure = new Error("Disk full");
    expect(() => decompressChunkStream(input.slice, input.chunk, decoder, () => { throw failure; })).toThrow(failure);
});
