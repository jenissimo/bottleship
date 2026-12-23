import { expect, test } from "bun:test";
import { buildZip } from "@bottleship/formats/wgb/zip-build";
import { readWwtBundle } from "../../src/experimental/wwt-bundle";

const encoder = new TextEncoder();
const pe = new Uint8Array(128);
const view = new DataView(pe.buffer);
view.setUint16(0, 0x5a4d, true);
view.setUint32(0x3c, 0x40, true);
view.setUint32(0x40, 0x4550, true);
view.setUint16(0x44, 0x14c, true);
const manifest = encoder.encode(JSON.stringify({ formatVersion: 2, rom: "rom", entrypoint: "rom/game.exe" }));

test("the buffered player reads a small bundle", async () => {
    const blob = new Blob([buildZip(new Map([
        ["manifest.json", manifest],
        ["rom/game.exe", pe],
        ["rom/data/a.bin", new Uint8Array([1, 2, 3])],
    ]))]);
    const bundle = await readWwtBundle(blob);
    expect(bundle.exePath).toBe("game.exe");
    expect(new Uint8Array(bundle.files["data/a.bin"]!)).toEqual(new Uint8Array([1, 2, 3]));
});

test("the buffered player rejects control characters in ROM paths", async () => {
    const blob = new Blob([buildZip(new Map([
        ["manifest.json", manifest],
        ["rom/game.exe", pe],
        ["rom/bad\u0001name", new Uint8Array([1])],
    ]))]);
    await expect(readWwtBundle(blob)).rejects.toThrow("Invalid bundle path");
});
