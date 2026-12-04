import { expect, test } from "bun:test";
import { parseRar } from "@bottleship/formats/rar";
import { BufferSource } from "@bottleship/formats/unpack/source";
import { decodeRar50 } from "../../packages/formats/src/rar/lz50";

// libarchive v3.8.5, libarchive/test/test_read_format_rar5_compressed.rar.uu.
// The expected bytes are generated independently by the companion test_read_format_rar5.c.
const archive = Buffer.from("UmFyIRoHAQDz4YLrCwEFBwAGAQGAgIAAicZf2iYCAwvpAgSwCaSDAs1wynyABQEIdGVzdC5iaW4KAxOLV6xb+BitHsr0ZQEnZWBUH1V2Xb+UknHJz2WWWQxw2WWTGMWSE4ZCSSThkJCSSSQk45JJIQhJJCEJJJCSSEISEs21b3t9Mw6AfR0Drj+eup/3Qf732vfdea86X+gAQAEAyCCfn49vX08vHv7uzr6uno5+Xk4+Lh4N/d3NrZ19bV1NPS0M/NzMrJyMfGxcTDwb+9vLu5uLe2tbSzsrGvrq2rqqmnpaSjoqGgn52cm5mXlpSTSyUjIR6FAfjoyKiYc6cNmoaEgoB+fHt6eHZ0c3Jxb21raWdlY2FfXVtZV1VTITf1/I/QJT6JTn+ESXRYowZ5YXajgppimUF+ZC0XadRjLDOMCoR/+glMZpCl9lUKxWVguLAZFoNy4HdeEGwA8xBIyCeZhWNAumoZbYN5uHg4Bgcg+uYROgpnYYDwNt6Hu9h1fQjfxYQI0YMecKHk0Jg2L44OY6HCIEqeGFFjtjQ/nxUIBsIQ0IhNIxnJAvJQAdd1ZRAwUEAA==", "base64");
const [entry] = parseRar(new BufferSource(archive)).entries;
const payload = archive.subarray(entry.dataOffset, entry.dataOffset + entry.packedSize);
const dictionary = 2 ** (17 + ((entry.compressionInfo! >>> 10) & 15));

test("RAR5 LZ reproduces the fixture's uncompressed contents", () => {
    const expected = Buffer.alloc(1200);
    for (let k = 1; k <= 300; k++) expected.writeUInt32LE(Math.max(0, k * k - 3 * k + 1), (k - 1) * 4);
    expect(Buffer.from(decodeRar50(payload, 1200, dictionary))).toEqual(expected);
});

test("RAR5 LZ refuses truncated blocks and output overruns", () => {
    expect(() => decodeRar50(payload.subarray(0, -1), 1200, dictionary)).toThrow("invalid compressed block");
    expect(() => decodeRar50(payload, 1199, dictionary)).toThrow();
});
