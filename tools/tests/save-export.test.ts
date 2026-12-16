/**
 * Stage-5 test: per-container save export → import round-trip (save-export.ts).
 * Uses an in-memory OPFS fake (no OPFS under bun) + the real store-only zip writer/reader.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
    exportContainer, importContainer, readSaveArchive, setSyncProvider, syncPush, type SaveLimits,
} from "../../src/worker/runtime/filesystem/save-export";
import { exportGameContainer, importGameContainer } from "../../src/storage-manager";
import { gameIdToContainerDir } from "@bottleship/formats/wgb/container-id";
import { getContainerDir, SHADOW_INDEX_FILE } from "../../src/worker/runtime/filesystem/container-store";

import { installFakeOpfs, FakeDirHandle } from "./fixtures/fake-opfs";
import { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import { ZipArchive, BufferSource } from "@bottleship/formats/zip";
import { buildZip } from "@bottleship/formats/wgb/zip-build";

let root: FakeDirHandle;
const orig = (globalThis as any).navigator;
beforeEach(() => { root = installFakeOpfs(); });
afterAll(() => { (globalThis as any).navigator = orig; });

async function seed(gameId: string) {
    const c = await getContainerDir(gameId, true);
    const reg = await c!.getFileHandle("registry.json", { create: true });
    const regWriter = await reg.createWritable();
    await regWriter.write(new TextEncoder().encode('{"v":2}'));
    await regWriter.close();
    const overlay = await c!.getDirectoryHandle("overlay", { create: true });
    const saves = await overlay.getDirectoryHandle("saves", { create: true });
    const slot = await saves.getFileHandle("slot1.sav", { create: true });
    const slotWriter = await slot.createWritable();
    await slotWriter.write(new Uint8Array([1, 2, 3, 4, 5]));
    await slotWriter.close();
}

describe("container save export/import", () => {
    test("exports the persistent layer (registry + overlay tree)", async () => {
        await seed("app:game-a");
        const zip = await exportContainer("app:game-a");
        expect(zip).not.toBeNull();
        expect(zip!.length).toBeGreaterThan(0);
    });

    test("export of an unknown game is null", async () => {
        expect(await exportContainer("app:never")).toBeNull();
    });

    test("round-trips into a different container", async () => {
        await seed("app:src");
        const zip = await exportContainer("app:src");
        const n = await importContainer("app:dst", zip!);
        expect(n).toBe(2); // registry.json + overlay/saves/slot1.sav

        const dst = await getContainerDir("app:dst", false);
        const slot = await (await (await dst!.getDirectoryHandle("overlay")).getDirectoryHandle("saves")).getFileHandle("slot1.sav");
        const bytes = new Uint8Array(await (await slot.getFile()).arrayBuffer());
        expect(Array.from(bytes)).toEqual([1, 2, 3, 4, 5]);
    });
});

const flows = [
    { name: "worker", export: exportContainer, import: importContainer },
    { name: "library", export: (id: string) => exportGameContainer(gameIdToContainerDir(id)),
        import: (id: string, bytes: Uint8Array) => importGameContainer(gameIdToContainerDir(id), bytes) },
];
for (const exporter of flows) for (const importer of flows) {
    test(`${exporter.name} export / ${importer.name} import preserves a replaced ROM file's EOF`, async () => {
        const archive = new ZipArchive(new BufferSource(buildZip(new Map([
            ["rom/state.dat", new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])],
        ]))));
        await archive.init();
        const mount = async (id: string) => {
            const vfs = new VirtualFileSystem();
            vfs.mountRom(archive, "rom", new Map(archive.listEntries().map(e => [e.name.replace(/^rom\//, ""), e])));
            await vfs.initOverlay(id);
            await vfs.ensureOverlayIndex();
            return vfs;
        };
        const source = await mount("test:shadow-export-source");
        const out = source.openSync("C:\\state.dat", 0x40000000, 2)!;
        source.writeSync(out, new Uint8Array([9, 10]));
        await source.flushAll();
        const zip = await exporter.export("test:shadow-export-source");
        expect(zip).not.toBeNull();
        await importer.import("test:shadow-export-target", zip!);
        const restored = await mount("test:shadow-export-target");
        expect(restored.getFileSize("C:\\state.dat")).toBe(2);
        const input = await restored.open("C:\\state.dat", 0x80000000, 3);
        expect(input).not.toBeNull();
        expect(Array.from(await restored.read(input!, 8))).toEqual([9, 10]);
    });
}

for (const flow of flows) {
    test(`${flow.name} import of an older export removes stale tombstones`, async () => {
        const id = "test:legacy-import";
        await seed(id);
        const container = (await getContainerDir(id, false))!;
        const writer = await (await container.getFileHandle(SHADOW_INDEX_FILE, { create: true })).createWritable();
        await writer.write('{"stale":true}'); await writer.close();
        const zip = buildZip(new Map([["registry.json", new TextEncoder().encode('{"v":3}')]]));
        expect(await flow.import(id, zip)).toBe(1);
        await expect(container.getFileHandle(SHADOW_INDEX_FILE)).rejects.toHaveProperty("name", "NotFoundError");
        // Re-importing when no sidecar exists is also valid.
        expect(await flow.import(id, zip)).toBe(1);
    });

    test(`${flow.name} import replaces an existing sidecar with the archive's index`, async () => {
        const id = "test:replace-index";
        const container = (await getContainerDir(id, true))!;
        const writer = await (await container.getFileHandle(SHADOW_INDEX_FILE, { create: true })).createWritable();
        await writer.write('{"stale":true}'); await writer.close();
        const replacement = '{"state.dat":true}';
        expect(await flow.import(id, buildZip(new Map([
            [SHADOW_INDEX_FILE, new TextEncoder().encode(replacement)],
        ])))).toBe(1);
        expect(await (await (await container.getFileHandle(SHADOW_INDEX_FILE)).getFile()).text()).toBe(replacement);
    });

    test(`${flow.name} import failure does not remove the existing sidecar`, async () => {
        const id = "test:failed-import";
        const container = (await getContainerDir(id, true))!;
        const writer = await (await container.getFileHandle(SHADOW_INDEX_FILE, { create: true })).createWritable();
        await writer.write('{"stale":true}'); await writer.close();
        const registry = await container.getFileHandle("registry.json", { create: true });
        registry.createWritable = async () => { throw new Error("write failed"); };
        await expect(flow.import(id, buildZip(new Map([
            ["registry.json", new Uint8Array([1])],
        ])))).rejects.toThrow("write failed");
        expect(await (await (await container.getFileHandle(SHADOW_INDEX_FILE)).getFile()).text()).toBe('{"stale":true}');
    });
}

for (const flow of flows) {
    test(`${flow.name} rejects extra archive paths before overwriting an existing save`, async () => {
        const id = "app:invalid-save-path";
        await seed(id);
        const zip = buildZip(new Map([
            ["registry.json", new TextEncoder().encode('{"v":3}')],
            ["notes.txt", new Uint8Array([0])],
        ]));
        await expect(flow.import(id, zip)).rejects.toThrow("Invalid save archive path");
        const container = (await getContainerDir(id, false))!;
        expect(await (await (await container.getFileHandle("registry.json")).getFile()).text()).toBe('{"v":2}');
    });

    test(`${flow.name} rejects a damaged member before overwriting an existing save`, async () => {
        const id = "app:damaged-save";
        await seed(id);
        const zip = buildZip(new Map([
            ["registry.json", new TextEncoder().encode('{"v":3}')],
            ["overlay/example.sav", new Uint8Array([1, 2, 3])],
        ]));
        const archive = new ZipArchive(new BufferSource(zip));
        await archive.init();
        const entry = archive.getEntry("overlay/example.sav")!;
        const localHeaderBytes = 30 + new TextEncoder().encode(entry.name).byteLength;
        zip[entry.localHeaderOffset + localHeaderBytes] = 4;
        await expect(flow.import(id, zip)).rejects.toThrow("incomplete or damaged");
        const container = (await getContainerDir(id, false))!;
        expect(await (await (await container.getFileHandle("registry.json")).getFile()).text()).toBe('{"v":2}');
    });
}

test("library restores a save ZIP directly from the selected file", async () => {
    const id = "app:local-save-file";
    const zip = buildZip(new Map([["overlay/slots/slot.sav", new Uint8Array([42])]]));
    const file = new File([zip], "local-save.zip");
    expect(await importGameContainer(gameIdToContainerDir(id), file)).toBe(1);
    expect(await exportContainer(id)).toEqual(zip);
});

async function seedSized(gameId: string, overlayBytes: number) {
    const c = await getContainerDir(gameId, true);
    const reg = await c!.getFileHandle("registry.json", { create: true });
    const regWriter = await reg.createWritable();
    await regWriter.write(new TextEncoder().encode('{"v":2}'));
    await regWriter.close();
    const overlay = await c!.getDirectoryHandle("overlay", { create: true });
    const slot = await overlay.getFileHandle("big.sav", { create: true });
    const writer = await slot.createWritable();
    await writer.write(new Uint8Array(overlayBytes).fill(7));
    await writer.close();
}

describe("save limits are shared by export and import", () => {
    const registryBytes = 7;
    const limits: SaveLimits = { contentBytes: 64, indexBytes: 4096 };
    for (const flow of flows) {
        test(`${flow.name} export accepts content exactly at the limit and round-trips under the same limit`, async () => {
            await seedSized("app:at-limit", limits.contentBytes - registryBytes);
            const zip = await (flow.name === "worker"
                ? exportContainer("app:at-limit", limits)
                : exportGameContainer(gameIdToContainerDir("app:at-limit"), limits));
            expect(zip).not.toBeNull();
            const files = await readSaveArchive(zip!, limits);
            expect(files.get("overlay/big.sav")!.byteLength).toBe(limits.contentBytes - registryBytes);
            const imported = flow.name === "worker"
                ? await importContainer("app:at-limit-copy", zip!, limits)
                : await importGameContainer(gameIdToContainerDir("app:at-limit-copy"), zip!, limits);
            expect(imported).toBe(2);
        });

        test(`${flow.name} export refuses content one byte over the limit`, async () => {
            await seedSized("app:over-limit", limits.contentBytes - registryBytes + 1);
            const run = () => flow.name === "worker"
                ? exportContainer("app:over-limit", limits)
                : exportGameContainer(gameIdToContainerDir("app:over-limit"), limits);
            await expect(run()).rejects.toThrow("unpacked size limit");
        });
    }

    test("import refuses an archive whose members exceed the limit by one byte and accepts the exact total", async () => {
        const exact = buildZip(new Map([["overlay/a.sav", new Uint8Array(limits.contentBytes)]]));
        expect((await readSaveArchive(exact, limits)).size).toBe(1);
        const over = buildZip(new Map([["overlay/a.sav", new Uint8Array(limits.contentBytes + 1)]]));
        await expect(readSaveArchive(over, limits)).rejects.toThrow("unpacked size limit");
    });

    test("export and import agree on the index size boundary", async () => {
        await seedSized("app:index-limit", 0);
        const names = ["registry.json", "overlay/big.sav"];
        const index = names.reduce((sum, name) => sum + 46 + name.length, 0);
        const roomy: SaveLimits = { contentBytes: 1024, indexBytes: index };
        const zip = await exportContainer("app:index-limit", roomy);
        expect(zip).not.toBeNull();
        expect((await readSaveArchive(zip!, roomy)).size).toBe(2);
        const tight: SaveLimits = { contentBytes: 1024, indexBytes: index - 1 };
        await expect(exportContainer("app:index-limit", tight)).rejects.toThrow("index size limit");
        await expect(readSaveArchive(zip!, tight)).rejects.toThrow();
    });

    test("syncPush reports an oversized save without calling the provider", async () => {
        await seedSized("app:sync-over", limits.contentBytes - registryBytes + 1);
        const pushed: string[] = [];
        setSyncProvider({ name: "test", pull: async () => null, push: async id => { pushed.push(id); } });
        try {
            await expect(syncPush("app:sync-over", limits)).rejects.toThrow("unpacked size limit");
            expect(pushed).toEqual([]);
            await seedSized("app:sync-fit", limits.contentBytes - registryBytes);
            expect(await syncPush("app:sync-fit", limits)).toBe(true);
            expect(pushed).toEqual(["app:sync-fit"]);
        } finally {
            setSyncProvider(null);
        }
    });
});
