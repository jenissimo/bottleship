import { expect, test } from "bun:test";
import { readManifestBeside } from "../../src/worker/core/side-by-side";

function install(files: Record<string, string>) {
    const opened: string[] = [];
    const vfs = {
        open: async (path: string) => { opened.push(path); return path in files ? { path } : null; },
        getFileSize: (path: string) => files[path]?.length ?? 0,
        read: async (h: { path: string }) => new TextEncoder().encode(files[h.path]),
    } as unknown as Parameters<typeof readManifestBeside>[0];
    return { vfs, opened };
}

test("the manifest beside the executable is read when the image embeds none", async () => {
    const xml = '\uFEFF<assembly><dependency><dependentAssembly><assemblyIdentity name="Microsoft.VC80.CRT"/></dependentAssembly></dependency></assembly>';
    const { vfs, opened } = install({ "C:/Game.exe.manifest": xml });
    expect(await readManifestBeside(vfs, "C:\\Game.exe")).toBe(xml.slice(1));
    expect(opened).toEqual(["C:/Game.exe.manifest"]);
});

test("no file gives no manifest", async () => {
    expect(await readManifestBeside(install({}).vfs, "C:\\Game.exe")).toBeUndefined();
});
