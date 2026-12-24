/**
 * Where make-wgb puts a game. A game in the root of C: takes the whole disk for its own folder
 * when it recognizes that folder by a path prefix, so the root needs an explicit request.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { BufferSource, ZipArchive } from "@bottleship/formats/zip";
import { useProcessTestTimeout } from "./helpers/process-test-timeout";
useProcessTestTimeout();

interface Packed { code: number; stderr: string; names: string[]; manifest: any; registry: any }

/** Packs a small game (and a drive tree beside it) and reads the bundle back. */
async function pack(extra: (root: string) => string[], prepare?: (root: string) => void): Promise<Packed> {
    const logs = resolve("logs"); mkdirSync(logs, { recursive: true });
    const root = mkdtempSync(join(logs, "make-wgb-install-dir-"));
    try {
        const game = join(root, "game"), output = join(root, "out.wgb");
        mkdirSync(join(game, "Bin"), { recursive: true });
        mkdirSync(join(game, "Saves"));
        writeFileSync(join(game, "Bin", "Game.exe"), "MZ");
        writeFileSync(join(game, "data.pak"), "data");
        mkdirSync(join(root, "drive", "Windows", "System32"), { recursive: true });
        mkdirSync(join(root, "drive", "My Documents", "Empty"), { recursive: true });
        writeFileSync(join(root, "drive", "Windows", "System32", "runtime.dll"), "MZ");
        prepare?.(root);
        const child = Bun.spawn(["bun", "tools/make-wgb.ts", game, output, "--game-id", "gog:1234", "--exe", "Bin\\Game.exe", ...extra(root)],
            { stdout: "pipe", stderr: "pipe" });
        const [code, , stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
        if (code !== 0) return { code, stderr, names: [], manifest: undefined, registry: undefined };
        const zip = new ZipArchive(new BufferSource(new Uint8Array(await Bun.file(output).arrayBuffer())));
        await zip.init();
        const json = async (name: string) => JSON.parse(new TextDecoder().decode(await zip.readEntry(zip.getEntry(name)!)));
        return { code, stderr, names: zip.listEntries().map((e) => e.name), manifest: await json("manifest.json"), registry: await json("registry.json") };
    } finally {
        if (!resolve(root).startsWith(resolve("logs") + sep)) throw new Error("Fixture outside logs");
        rmSync(root, { recursive: true, force: true });
    }
}

describe("make-wgb install directory", () => {
    test("a game goes to its own folder by default, with its registry path and empty directories", async () => {
        const { code, stderr, names, manifest, registry } = await pack(() => ["--reg-path", "Software\\Vendor\\Game",
            "--reg-value", "Program={app}\\Bin\\Game.exe", "--cd-path", "{app}", "--args", "-home {app}"]);
        expect(code, stderr).toBe(0);
        expect(names).toContain("rom/Games/gog-1234/data.pak");
        expect(names.filter((n) => n.startsWith("rom/") && !n.startsWith("rom/Games/gog-1234/"))).toEqual([]);
        expect(manifest.entrypoint).toBe("rom/Games/gog-1234/Bin/Game.exe");
        expect(manifest.args).toBe("-home C:\\Games\\gog-1234");
        expect(manifest.emulator.cdPath).toBe("C:\\Games\\gog-1234");
        expect(manifest.emulator.createDirs).toEqual(["C:\\Games\\gog-1234\\Saves"]);
        expect(registry.values).toEqual([
            { name: "InstallPath", type: "REG_SZ", data: "C:\\Games\\gog-1234" },
            { name: "Program", type: "REG_SZ", data: "C:\\Games\\gog-1234\\Bin\\Game.exe" },
        ]);
    });

    test("--drive files stay at the top of C:, beside the folder --install-dir names", async () => {
        const { code, stderr, names, manifest } = await pack((root) => ["--install-dir", "C:\\GOG Games\\Title", "--drive", join(root, "drive")]);
        expect(code, stderr).toBe(0);
        expect(names).toContain("rom/Windows/System32/runtime.dll");
        expect(names).toContain("rom/GOG Games/Title/Bin/Game.exe");
        expect(manifest.emulator.createDirs).toEqual(["C:\\GOG Games\\Title\\Saves", "C:\\My Documents\\Empty"]);
    });

    test("the root is there for a bundle that already lives in it", async () => {
        const root = await pack(() => ["--install-dir", "C:\\"]);
        expect(root.code, root.stderr).toBe(0);
        expect(root.manifest.entrypoint).toBe("rom/Bin/Game.exe");
        expect(root.manifest.emulator.createDirs).toEqual(["Saves"]);
        const oldRecipe = await pack(() => ["--reg-path", "Software\\Vendor", "--reg-install", "C:\\"]);
        expect(oldRecipe.manifest.entrypoint).toBe("rom/Bin/Game.exe");
    });

    test("a layout that cannot work is refused", async () => {
        const windowsInGame = await pack(() => [], (root) => mkdirSync(join(root, "game", "Windows", "System32"), { recursive: true }));
        expect(windowsInGame.code).toBe(1);
        expect(windowsInGame.stderr).toContain("--drive");
        const emptyRootAsDisc = await pack(() => ["--cd-path", "C:\\"]);
        expect(emptyRootAsDisc.code).toBe(1);
        expect(emptyRootAsDisc.stderr).toContain("{app}");
        expect((await pack(() => ["--install-dir", "C:\\Games\\..\\Windows"])).code).toBe(1);
        const noExe = await pack(() => ["--exe", "Other.exe"], (root) => rmSync(join(root, "game", "Bin", "Game.exe")));
        expect(noExe.code).toBe(1);
        expect(noExe.stderr).toContain("--exe");
    });
});
