import { expect, test } from "bun:test";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { readManifestBeside, SideBySideAssemblies } from "../../src/worker/core/side-by-side";
import { System } from "../../src/worker/core/system";
import {
    captureActCtxState, createActCtxExports, ensureProcessDefaultActivationContext, resetActCtxState, restoreActCtxState,
} from "../../src/worker/modules/kernel32/process/actctx";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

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

test("a context redirects the names an assembly's manifest adds without loading them", async () => {
    const system = System.getInstance();
    const { process, scheduler, fileSystem } = system;
    const contexts = captureActCtxState();
    const mem = new Uint8Array(0x20000);
    const folder = "C:\\WINDOWS\\WinSxS\\x86_microsoft.vc90.crt_1fc8b3b9a1e18e3b_9.0.30729.6161_none_test";
    const xml = '<assembly><dependentAssembly><assemblyIdentity name="Microsoft.VC90.CRT" version="9.0.21022.8" publicKeyToken="1fc8b3b9a1e18e3b" processorArchitecture="x86" type="win32"/></dependentAssembly></assembly>';
    const loaded: string[] = [];
    let next = 0x4000;
    try {
        Mem.bind(() => mem);
        resetActCtxState();
        system.fileSystem = install({ "C:/Game.exe.manifest": xml }).vfs as unknown as typeof system.fileSystem;
        system.scheduler = { getCurrentThreadId: () => 1, setLastError() {} } as unknown as typeof system.scheduler;
        system.process = {
            memory: { alloc: (size: number) => { const at = next; next += (size + 15) & ~15; return at; } },
            moduleRegistry: { getByBase: () => ({ path: "C:\\Game.exe" }), getByName: () => undefined, resolvePeModuleBase: (base: number) => base },
            loader: {
                loadDll: async (name: string) => { loaded.push(name.toLowerCase()); return { baseAddress: 0x10000000 }; },
                sideBySidePath: (name: string) => `${folder}\\${name}`,
                sideBySideFiles: async () => ["msvcr90.dll", "msvcp90.dll", "msvcm90.dll"].map(name => ({ name, path: `${folder}\\${name}` })),
            },
        } as unknown as typeof system.process;
        await ensureProcessDefaultActivationContext(mem, 0x1000);
        expect(loaded).toEqual(["msvcr90.dll"]);

        const find = createActCtxExports()["FindActCtxSectionStringW"]!;
        for (const name of ["msvcp90.dll", "msvcm90.dll"]) {
            [...`${name}\0`].forEach((c, i) => Mem.writeUint16(0x2000 + i * 2, c.charCodeAt(0)));
            Mem.writeUint32(0x3000, 64);
            expect(find(null as never, mem, [0, 0, 2, 0x2000, 0x3000])).toMatchObject({ value: 1 });
            const data = Mem.readUint32(0x3000 + 8)!;
            const text = Array.from({ length: Mem.readUint32(0x3000 + 12)! >> 1 }, (_, i) => String.fromCharCode(Mem.readUint16(data + i * 2)!)).join("");
            expect(text).toContain(`${folder}\\${name}`);
        }
        expect(loaded).toEqual(["msvcr90.dll"]);
    } finally {
        restoreActCtxState(contexts);
        Object.assign(system, { process, scheduler, fileSystem });
    }
});

/** Files by lower-case path; a folder exists while something is in it. */
function disk(paths: Record<string, string>) {
    const files = new Map(Object.entries(paths).map(([path, text]) => [path.toLowerCase(), { path, bytes: new TextEncoder().encode(text) }]));
    const made: string[] = [];
    const vfs = {
        statEntry: (path: string) => files.has(path.toLowerCase()) ? { kind: "file", path } : null,
        listDirectory: (dir: string) => {
            const inside = new Map<string, { name: string; path: string; kind: string; size: number }>();
            for (const { path } of files.values()) {
                if (!path.toLowerCase().startsWith(`${dir.toLowerCase()}\\`)) continue;
                const [name, ...rest] = path.slice(dir.length + 1).split("\\");
                inside.set(name!, { name: name!, path: `${dir}\\${name}`, kind: rest.length ? "dir" : "file", size: 1 });
            }
            return [...inside.values()];
        },
        ensureDirTreeSync: (dir: string) => { made.push(dir); },
        open: async (path: string, _access: number, disposition: number) => {
            if (disposition === 2) files.set(path.toLowerCase(), { path, bytes: new Uint8Array() });
            return files.has(path.toLowerCase()) ? { path } : null;
        },
        getFileSize: (path: string) => files.get(path.toLowerCase())?.bytes.length ?? 0,
        read: async (h: { path: string }) => files.get(h.path.toLowerCase())!.bytes,
        write: async (h: { path: string }, data: Uint8Array) => { files.get(h.path.toLowerCase())!.bytes = data; return data.length; },
    } as unknown as Parameters<SideBySideAssemblies["installLooseRuntimes"]>[2];
    return { vfs, made, text: (path: string) => new TextDecoder().decode(files.get(path.toLowerCase())?.bytes) };
}

test("a runtime that lies loose beside the program is installed where its manifest is served from", async () => {
    const xml = '<assembly><dependentAssembly><assemblyIdentity name="Microsoft.VC90.CRT" version="9.0.21022.8" publicKeyToken="1fc8b3b9a1e18e3b" processorArchitecture="x86" type="win32"/></dependentAssembly></assembly>';
    const loose = { "C:\\Games\\T\\MSVCR90.dll": "runtime", "C:\\Games\\T\\msvcp90.dll": "library" };
    const bind = async (files: Record<string, string>) => {
        const made = disk(files), assemblies = new SideBySideAssemblies();
        await assemblies.installLooseRuntimes(xml, "C:\\Games\\T\\", made.vfs);
        assemblies.add(xml, "C:\\Games\\T\\", made.vfs);
        return { ...made, found: assemblies.find("msvcr90.dll") };
    };
    const done = await bind(loose);
    const folder = "C:\\WINDOWS\\WinSxS\\x86_Microsoft.VC90.CRT_1fc8b3b9a1e18e3b_9.0.21022.8_x-ww_0";
    expect(done.found).toBe(`${folder}\\msvcr90.dll`);
    expect(done.text(`${folder}\\msvcr90.dll`)).toBe("runtime");
    expect(done.text(`${folder}\\msvcp90.dll`)).toBe("library");

    // Its own manifest makes the loose copy a private assembly, an installed one comes first, and nothing comes from nothing.
    expect((await bind({ ...loose, "C:\\Games\\T\\Microsoft.VC90.CRT.manifest": "<assembly/>" })).made).toEqual([]);
    const other = "C:\\WINDOWS\\WinSxS\\x86_microsoft.vc90.crt_1fc8b3b9a1e18e3b_9.0.30729.17_none_a\\msvcr90.dll";
    expect(await bind({ ...loose, [other]: "newer" })).toMatchObject({ made: [], found: other });
    expect(await bind({ "C:\\Games\\T\\msvcp90.dll": "library" })).toMatchObject({ made: [], found: null });
});
