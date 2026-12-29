import { expect, test } from "bun:test";
import { readManifestBeside, SideBySideAssemblies } from "../../src/worker/core/side-by-side";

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

test("a dependency is bound to the newest installed update of its version", () => {
    const root = "C:\\WINDOWS\\WinSxS";
    const folder = (version: string) => `${root}\\x86_microsoft.vc90.crt_1fc8b3b9a1e18e3b_${version}_none_test`;
    const entries = (paths: string[], kind: "dir" | "file") => paths.map(path => ({ name: path.split("\\").at(-1)!, path, kind, size: 1 }));
    const files: Record<string, string[]> = Object.fromEntries(["9.0.21022.8", "9.0.30729.6161", "9.1.0.0"].map(version => [folder(version), [`${folder(version)}\\msvcp90.dll`]]));
    const vfs = {
        listDirectory: (path: string) => path.toLowerCase() === root.toLowerCase() ? entries(Object.keys(files), "dir") : entries(files[path] ?? [], "file"),
        statEntry: () => null,
    } as unknown as Parameters<SideBySideAssemblies["add"]>[2];
    const assemblies = new SideBySideAssemblies();
    const id = 'name="Microsoft.VC90.CRT" publicKeyToken="1fc8b3b9a1e18e3b" processorArchitecture="x86" type="win32"';
    assemblies.add(`<assembly><dependentAssembly><assemblyIdentity ${id} version="9.0.20718.0"/></dependentAssembly></assembly>`, "C:\\", vfs);
    expect(assemblies.find("MSVCP90.dll")).toBe(`${folder("9.0.30729.6161")}\\msvcp90.dll`);
});

test("an installed assembly yields every DLL its manifest lists, in that order", async () => {
    const root = "C:\\WINDOWS\\WinSxS";
    const id = 'name="Microsoft.VC90.CRT" publicKeyToken="1fc8b3b9a1e18e3b" processorArchitecture="x86" type="win32"';
    const base = "x86_microsoft.vc90.crt_1fc8b3b9a1e18e3b_9.0.30729.6161";
    const folder = `${root}\\${base}_none_test`;
    const manifest = `${root}\\Manifests\\${base}_x-ww_test.manifest`;
    const { vfs } = install({ [manifest]: `<assembly><assemblyIdentity ${id} version="9.0.30729.6161"/><file name="msvcr90.dll"/><file name="msvcp90.dll"/><file name="msvcm90.dll"/><file name="gone.dll"/></assembly>` });
    const entries = (paths: string[], kind: "dir" | "file") => paths.map(path => ({ name: path.split("\\").at(-1)!, path, kind, size: 1 }));
    const all = Object.assign(vfs, {
        listDirectory: (path: string) => path === root ? entries([folder], "dir")
            : path === folder ? entries(["msvcm90.dll", "msvcp90.dll", "msvcr90.dll", "unrelated.dll"].map(name => `${folder}\\${name}`), "file")
            : path === `${root}\\Manifests` ? entries([manifest], "file") : [],
        statEntry: () => null,
    }) as unknown as Parameters<SideBySideAssemblies["add"]>[2] & Parameters<SideBySideAssemblies["installedFiles"]>[1];
    const asm = { name: "Microsoft.VC90.CRT", version: "9.0.21022.8", publicKeyToken: "1fc8b3b9a1e18e3b", processorArchitecture: "x86", type: "win32" };
    const assemblies = new SideBySideAssemblies();
    expect(await assemblies.installedFiles(asm, all)).toEqual([]);
    assemblies.add(`<assembly><dependentAssembly><assemblyIdentity ${id} version="9.0.21022.8"/></dependentAssembly></assembly>`, "C:\\", all);
    expect(await assemblies.installedFiles(asm, all)).toEqual(["msvcr90.dll", "msvcp90.dll", "msvcm90.dll"].map(name => ({ name, path: `${folder}\\${name}` })));
});
