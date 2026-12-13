import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import init, {
    extract_7z as webExtract7z,
    inflate_raw as webInflateRaw,
    lzma_decode as webLzmaDecode,
} from "../../tools/build-unpack-buffered/pkg/unpack_buffered";

interface Decoder {
    extract_7z(bytes: Uint8Array): unknown;
    inflate_raw(bytes: Uint8Array, expectedSize?: number | null): Uint8Array;
    lzma_decode(props: Uint8Array, dictSize: number, data: Uint8Array, outSize: bigint): Uint8Array;
}

const nodeDecoder = createRequire(import.meta.url)(
    "../../tools/build-unpack-buffered/pkg-node/unpack_buffered.js",
) as Decoder;

const webWasm = readFileSync(new URL("../../tools/build-unpack-buffered/pkg/unpack_buffered_bg.wasm", import.meta.url));
await init({ module_or_path: webWasm });
const webDecoder: Decoder = { extract_7z: webExtract7z, inflate_raw: webInflateRaw, lzma_decode: webLzmaDecode };

function storedBlock(payload: Uint8Array): Uint8Array {
    const length = payload.length;
    const out = new Uint8Array(5 + length);
    out.set([0x01, length & 0xff, length >> 8, ~length & 0xff, (~length >> 8) & 0xff]);
    out.set(payload, 5);
    return out;
}

const message = (run: () => unknown): string => {
    try { run(); } catch (error) { return String(error); }
    throw new Error("expected the decoder to reject the input");
};

for (const [name, decoder] of [["nodejs", nodeDecoder], ["web", webDecoder]] as const) {
    describe(`unpack-buffered ${name} build enforces declared sizes`, () => {
        const payload = new TextEncoder().encode("hello");

        test("inflate_raw accepts data within the declared size", () => {
            expect(Array.from(decoder.inflate_raw(storedBlock(payload), 5))).toEqual(Array.from(payload));
            expect(Array.from(decoder.inflate_raw(storedBlock(payload)))).toEqual(Array.from(payload));
        });

        test("inflate_raw rejects a declared size above the limit before allocating", () => {
            expect(message(() => decoder.inflate_raw(storedBlock(payload), 0xffffffff))).toContain("exceeds limit");
            expect(message(() => decoder.inflate_raw(storedBlock(payload), 256 * 1024 * 1024 + 1))).toContain("exceeds limit");
        });

        test("inflate_raw rejects a stream longer than its declared size", () => {
            expect(message(() => decoder.inflate_raw(storedBlock(payload), 2))).toContain("inflate_raw failed");
        });

        test("lzma_decode rejects oversized out_size and dictionary sizes", () => {
            const props = new Uint8Array([0x5d]);
            const data = new Uint8Array(5);
            expect(decoder.lzma_decode(props, 4096, data, 0n).length).toBe(0);
            expect(message(() => decoder.lzma_decode(props, 4096, data, 0xffffffffffffffffn))).toContain("out_size");
            expect(message(() => decoder.lzma_decode(props, 4096, data, 256n * 1024n * 1024n + 1n))).toContain("out_size");
            expect(message(() => decoder.lzma_decode(props, 0xffffffff, data, 0n))).toContain("dict_size");
            expect(message(() => decoder.lzma_decode(new Uint8Array([0x5d, 0xff, 0xff, 0xff, 0xff]), 4096, data, 0n)))
                .toContain("dict_size");
        });

        test("extract_7z rejects an invalid archive cleanly", () => {
            expect(message(() => decoder.extract_7z(new TextEncoder().encode("not-a-7z")))).toContain("7z extraction failed");
        });
    });
}

test("the served wasm mirrors both generated packages", () => {
    const root = new URL("../../", import.meta.url);
    const served = readFileSync(new URL("public/unpack-buffered.wasm", root));
    const web = readFileSync(new URL("tools/build-unpack-buffered/pkg/unpack_buffered_bg.wasm", root));
    const node = readFileSync(new URL("tools/build-unpack-buffered/pkg-node/unpack_buffered_bg.wasm", root));
    expect(served.equals(web)).toBe(true);
    expect(web.equals(node)).toBe(true);
});
