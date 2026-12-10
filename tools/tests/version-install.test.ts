import { expect, test } from "bun:test";
import { expandInstallFile } from "../../src/worker/modules/version-install";

const header = [0x53, 0x5a, 0x44, 0x44, 0x88, 0xf0, 0x27, 0x33, 0x41, 0, 6, 0, 0, 0];

test("expands SZDD literals and an overlapping dictionary reference", () => {
    const input = Uint8Array.from([...header, 1, 65, 0xf0, 0xf2]);
    expect(expandInstallFile(input)).toEqual(new TextEncoder().encode("AAAAAA"));
});

test("rejects a truncated or oversized SZDD stream", () => {
    expect(expandInstallFile(Uint8Array.from([...header, 1, 65, 0xf0]))).toBeNull();
    expect(expandInstallFile(Uint8Array.from([...header, 1, 65, 0xf0, 0xf3]))).toBeNull();
});

test("keeps ordinary uncompressed files byte-for-byte", () => {
    const input = Uint8Array.of(0x4d, 0x5a, 0x00);
    expect(expandInstallFile(input)).toBe(input);
});
