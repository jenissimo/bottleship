import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BlobSource, BufferSource, ZipArchive } from "@bottleship/formats/zip";
import { buildZip } from "@bottleship/formats/wgb/zip-build";
import { writeZipStream } from "@bottleship/formats/wgb/zip-stream";
import {
    aotEntryName, aotSigningBytes, attachAotLayer, encodeLayerIndex, readAotLayer, verifyAotLayer, wgbAotCatalogId,
    wgbLayerBaseId, wgbLayerHash, WGB_LAYER_MAX_ENTRIES, WGB_LAYER_MAX_MEMBER, WGB_LAYERS_INDEX, type WgbAotLayer,
} from "@bottleship/formats/wgb/layers";
import { buildRomIndex, WgbLoader } from "../../src/worker/runtime/filesystem/wgb-loader";
import { bundlePeAot } from "../../src/worker/wwt/pe-aot-layer";
import { peAotCacheKey, planPeAot } from "../../src/worker/wwt/pe-aot-cache";

const bytes = (text: string) => new TextEncoder().encode(text);
const keyHex = (buffer: ArrayBuffer) => Array.from(new Uint8Array(buffer), b => b.toString(16).padStart(2, "0")).join("");
const manifest = bytes(JSON.stringify({ entrypoint: "rom/game.exe", rom: "rom" }));
const rom = Uint8Array.of(0x4d, 0x5a, 42);
const wasm = Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0);
const cli = new URL("../wgb.ts", import.meta.url);

async function openZip(entries: Map<string, Uint8Array>) {
    const raw = buildZip(entries);
    const archive = new ZipArchive(new BufferSource(raw));
    await archive.init();
    return { archive, raw };
}

async function fixture() {
    const baseMembers = new Map([["manifest.json", manifest], ["rom/game.exe", rom]]);
    const base = (await openZip(baseMembers)).archive;
    const mode = "provider-hash/67108864/flags/linked-smc-v2-opt1";
    const key = await peAotCacheKey(rom, mode);
    const payload = new Uint8Array(8 + wasm.length);
    const view = new DataView(payload.buffer);
    view.setUint32(0, 1, true);
    view.setUint32(4, 0x401000, true);
    payload.set(wasm, 8);
    const raw = new Uint8Array(32 + payload.length);
    raw.set(new Uint8Array(await crypto.subtle.digest("SHA-256", payload)));
    raw.set(payload, 32);
    const keys = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
    const signer = keyHex(await crypto.subtle.exportKey("raw", keys.publicKey));
    const unsigned: Omit<WgbAotLayer, "signature"> = {
        kind: "wwt-pe-aot", baseId: await wgbLayerBaseId(base, "rom"), catalogId: await wgbAotCatalogId(base, "rom"),
        signer, entries: [{ key, size: raw.length, sha256: await wgbLayerHash(raw) }],
    };
    const signature = keyHex(await crypto.subtle.sign("Ed25519", keys.privateKey, aotSigningBytes(unsigned)));
    const layer: WgbAotLayer = { ...unsigned, signature };
    return { key, mode, base, baseMembers, layer, raw };
}

test("ordinary WGBs load with an empty layer and the layer namespace stays off the guest disk", async () => {
    const { baseMembers, layer, key, raw } = await fixture();
    const plain = await WgbLoader.fromBuffer(buildZip(baseMembers));
    expect(plain.entrypointBytes).toEqual(rom);
    expect(await readAotLayer(plain.archive)).toBeUndefined();
    const archive = (await openZip(new Map([...baseMembers, [WGB_LAYERS_INDEX, encodeLayerIndex(layer)], [aotEntryName(key), raw]]))).archive;
    expect(buildRomIndex(archive, "rom").size).toBe(1);
    expect(buildRomIndex(archive, "__wgb/layers").size).toBe(0);
});

test("only pinned signatures and the exact linked key accept AOT, and cached seeds describe the coverage", async () => {
    const { key, mode, baseMembers, layer, raw } = await fixture();
    const { archive } = await openZip(new Map([...baseMembers, [WGB_LAYERS_INDEX, encodeLayerIndex(layer)], [aotEntryName(key), raw]]));
    const unknown = await bundlePeAot(archive, "rom", []);
    expect(unknown?.hasLayer).toBe(false);
    expect(await unknown?.read(key)).toBeUndefined();
    const trusted = await bundlePeAot(archive, "rom", [layer.signer]);
    expect(trusted?.hasLayer).toBe(true);
    const candidate = await trusted?.read(key);
    expect(candidate?.bytes).toEqual(wasm);
    expect(planPeAot(candidate?.seeds ?? null, [0x401000], false)).toBe("use");
    expect(planPeAot(candidate?.seeds ?? null, [0x401001], false)).toBe("rebuild");
    expect(await trusted?.read(await peAotCacheKey(rom, mode + "-different-provider"))).toBeUndefined();
    expect(await trusted?.read(await peAotCacheKey(Uint8Array.of(7), mode))).toBeUndefined();
    const badMetadata = { ...layer, catalogId: "b".repeat(64) };
    expect(await verifyAotLayer(badMetadata, new Set([layer.signer]))).toBe(false);
    raw[raw.length - 1] = 9;
    const corrupt = (await openZip(new Map([...baseMembers, [WGB_LAYERS_INDEX, encodeLayerIndex(layer)], [aotEntryName(key), raw]]))).archive;
    expect(await (await bundlePeAot(corrupt, "rom", [layer.signer]))?.read(key)).toBeUndefined();
});

test("layer parsing rejects ambiguous and oversized members without making an ordinary WGB unreadable", async () => {
    const { key, baseMembers, layer, raw } = await fixture();
    const members = [...baseMembers, [WGB_LAYERS_INDEX, encodeLayerIndex(layer)], [aotEntryName(key), raw]] as [string, Uint8Array][];
    const invalid = [
        { ...layer, entries: [{ ...layer.entries[0]!, size: WGB_LAYER_MAX_MEMBER + 1 }] },
        { ...layer, entries: Array.from({ length: WGB_LAYER_MAX_ENTRIES + 1 }, () => layer.entries[0]!) },
        { ...layer, entries: [layer.entries[0]!, layer.entries[0]!] },
    ];
    for (const index of invalid) {
        const archive = (await openZip(new Map([...members, [WGB_LAYERS_INDEX, encodeLayerIndex(index)]]))).archive;
        expect(await readAotLayer(archive)).toBeUndefined();
    }
    const aliases = (await openZip(new Map([...members, [aotEntryName(key).toUpperCase(), raw]]))).archive;
    expect(await readAotLayer(aliases)).toBeUndefined();
    const out = new Uint8Array(8192);
    const size = await writeZipStream([...members, [aotEntryName(key), raw]].map(([name, value]) => ({
        name: name as string, source: new BufferSource(value as Uint8Array),
    })), { write: (data, pos) => out.set(data, pos) });
    const withDuplicate = await WgbLoader.fromBuffer(out.subarray(0, size));
    expect(await readAotLayer(withDuplicate.archive)).toBeUndefined();
    expect(withDuplicate.entrypointBytes).toEqual(rom);
});

test("logical ROM identity matches VFS separators and rejects ambiguous aliases", async () => {
    const { base } = await fixture();
    const alias = (await openZip(new Map([[ "manifest.json", manifest], ["./rom\\GAME.EXE", rom]]))).archive;
    expect(await wgbLayerBaseId(alias, "\\.\\rom\\")).toBe(await wgbLayerBaseId(base, "rom"));
    expect(await wgbAotCatalogId(alias, "./rom")).toBe(await wgbAotCatalogId(base, "rom"));
    const duplicate = (await openZip(new Map([["rom/game.exe", rom], ["./rom\\GAME.EXE", rom]]))).archive;
    await expect(wgbLayerBaseId(duplicate, "rom")).rejects.toThrow("Ambiguous guest ROM path");
});

test("CLI exports and embeds the shared format while refusing another ROM and existing outputs", async () => {
    const { key, raw, base, baseMembers, layer } = await fixture();
    const directory = await mkdtemp(join(tmpdir(), "bs-wgb-aot-test-"));
    try {
        const input = join(directory, "game.wgb");
        const original = join(directory, "plain.wgb");
        const sidecar = join(directory, "aot.zip");
        const output = join(directory, "baked.wgb");
        const edited = join(directory, "edited.wgb");
        await Promise.all([
            writeFile(input, buildZip(new Map([...baseMembers, [WGB_LAYERS_INDEX, encodeLayerIndex(layer)], [aotEntryName(key), raw]]))),
            writeFile(original, buildZip(baseMembers)),
            writeFile(edited, buildZip(new Map([...baseMembers, ["rom/game.exe", Uint8Array.of(0x4d, 0x5a, 43)]]))),
        ]);
        async function command(...args: string[]) {
            const proc = Bun.spawn([process.execPath, fileURLToPath(cli), ...args], { stdout: "pipe", stderr: "pipe" });
            const [status, error] = await Promise.all([proc.exited, proc.stderr.text()]);
            return { status, error };
        }
        expect((await command("export-aot", input, sidecar)).status).toBe(0);
        const sidecarZip = new ZipArchive(new BlobSource(Bun.file(sidecar)));
        await sidecarZip.init();
        expect((await attachAotLayer(base, "rom", sidecarZip))).toHaveLength(2);
        expect((await command("bake-aot", original, sidecar, output)).status).toBe(0);
        expect((await command("bake-aot", original, sidecar, output)).status).toBe(1);
        expect((await command("bake-aot", edited, sidecar, join(directory, "mismatch.wgb"))).error).toInclude("different guest ROM");
        const packed = await WgbLoader.fromSource(new BlobSource(Bun.file(output)));
        expect(await wgbLayerBaseId(packed.archive, "rom")).toBe(layer.baseId);
        expect(await readAotLayer(packed.archive)).toEqual(layer);
        expect(packed.entrypointBytes).toEqual(rom);
    } finally { await rm(directory, { recursive: true, force: true }); }
});
