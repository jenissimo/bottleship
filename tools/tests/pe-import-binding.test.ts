// The import-binding decision (src/worker/core/pe-import-binding.ts): our HLE module, or the
// real PE the game ships? The binding is invisible until the guest CALLS the slot, so a wrong
// answer surfaces as an illegal instruction (the shared UD2 trap an unbound alias import gets)
// somewhere else entirely — which is exactly how Far Cry died: MSVCP71.dll sits next to the
// exe, our msvcp90 alias claimed it, and 47 of its C++ imports bound to the trap.

import { describe, it, expect } from "bun:test";
import { APIRegistry } from "../../src/worker/core/api-registry";
import {
    resolveImportBinding, type ImportBindingDeps, type ImportFn,
} from "../../src/worker/core/pe-import-binding";

function deps(over: Partial<ImportBindingDeps> & { modules?: string[]; files?: string[]; known?: Record<string, number> } = {}): ImportBindingDeps {
    const modules = new Set(over.modules ?? []);
    const files = new Set((over.files ?? []).map(f => f.toLowerCase()));
    const known = over.known ?? {};
    return {
        hasThunkedModule: (n) => modules.has(n),
        findDllPath: (n) => (files.has(n.toLowerCase()) ? `C:\\GAME\\${n}.dll` : null),
        setting: () => undefined,
        isUnderSystemDirectory: () => false,
        exportFacts: (thunked, f) => {
            const n = known[`${thunked}:${f.name}`];
            return n === undefined ? {} : { argCount: n };
        },
        log: () => {},
        warn: () => {},
        ...over,
    };
}

/** A C++ export whose MSVC mangling yields a stack cleanup but which no descriptor implements. */
const MANGLED: ImportFn = { name: "?_Lock@_Mutex@std@@QAEXXZ" };
const PLAIN: ImportFn = { name: "_spawnl" };

describe("resolveImportBinding", () => {
    it("an alias does not shadow the real DLL the app ships when it cannot cover the imports", () => {
        const b = resolveImportBinding("MSVCP71.dll", [MANGLED], deps({
            modules: ["msvcp90"], files: ["msvcp71"],
        }));
        expect(b.isThunked).toBe(false);
        // The native load must happen under the name the IMAGE asked for — msvcp90.dll is not
        // a file anyone ships, so keeping the alias here binds nothing at all.
        expect(b.dllName).toBe("msvcp71");
        expect(b.aliasTarget).toBeNull();
    });

    it("a derivable mangled name is not coverage for an ALIAS — only for the module that is the DLL", () => {
        // Same import, no alias involved: the HLE module IS quartz, so an unimplemented export
        // stays thunked and reports itself through the OUT trap.
        const b = resolveImportBinding("quartz.dll", [MANGLED], deps({
            modules: ["quartz"], files: ["quartz"],
        }));
        expect(b.isThunked).toBe(true);
        expect(b.dllName).toBe("quartz");
    });

    it("the alias stands when the app ships no copy of the DLL", () => {
        const b = resolveImportBinding("msvcp71.dll", [MANGLED], deps({ modules: ["msvcp90"] }));
        expect(b.isThunked).toBe(true);
        expect(b.dllName).toBe("msvcp90");
        expect(b.aliasTarget).toBe("msvcp90");
    });

    it("full coverage keeps the HLE module even with the real file present", () => {
        const b = resolveImportBinding("VCRUNTIME140.dll", [PLAIN], deps({
            modules: ["msvcrt"], files: ["vcruntime140"], known: { "msvcrt:_spawnl": 3 },
        }));
        expect(b.isThunked).toBe(true);
        expect(b.dllName).toBe("msvcrt");
        expect(b.aliasTarget).toBe("msvcrt");
    });

    it("an HLE-only DLL stays thunked however uncovered, even with a shipped copy", () => {
        const b = resolveImportBinding("kernel32.dll", [{ name: "SomeUndocumentedThing" }], deps({
            modules: ["kernel32"], files: ["kernel32"],
        }));
        expect(b.isThunked).toBe(true);
        expect(b.dllName).toBe("kernel32");
    });

    it("a d3dx9 redist stays thunked — the canonical module is the only implementation", () => {
        const b = resolveImportBinding("d3dx9_43.dll", [{ name: "D3DXSomethingNew" }], deps({
            modules: ["d3dx9"], files: ["d3dx9_43"],
        }));
        expect(b.isThunked).toBe(true);
        expect(b.dllName).toBe("d3dx9");
    });

    it("manifest.appDirDlls hands a wrapper its slot before coverage is considered", () => {
        const b = resolveImportBinding("ddraw.dll", [{ name: "DirectDrawCreate" }], deps({
            modules: ["ddraw"], files: ["ddraw"],
            setting: () => "own",
        }));
        expect(b.isThunked).toBe(false);
    });

    it("an explicit app-directory rule resolves a versioned CRT before its HLE alias", () => {
        const b = resolveImportBinding("MSVCR70.dll", [{ name: "swscanf" }], deps({
            modules: ["msvcrt"], files: ["msvcr70"],
            known: { "msvcrt:swscanf": 2 },
            setting: () => "own",
        }));
        expect(b.isThunked).toBe(false);
        expect(b.dllName).toBe("msvcr70");
        expect(b.aliasTarget).toBeNull();
    });

    it("an application rule drops the alias even when both CRT filenames exist", () => {
        const b = resolveImportBinding("MSVCR70.dll", [PLAIN], deps({
            modules: ["msvcrt"], files: ["msvcr70", "msvcrt"], known: { "msvcrt:_spawnl": 3 },
            setting: () => "own",
        }));
        expect(b).toMatchObject({ dllName: "msvcr70", aliasTarget: null, isThunked: false });
    });

    it("a rule without the requested CRT file keeps the HLE alias, even if the alias file exists", () => {
        const b = resolveImportBinding("MSVCR70.dll", [PLAIN], deps({
            modules: ["msvcrt"], files: ["msvcrt"], known: { "msvcrt:_spawnl": 3 },
            setting: () => "own",
        }));
        expect(b).toMatchObject({ dllName: "msvcrt", aliasTarget: "msvcrt", isThunked: true });
    });

    it("a rule does not treat the requested CRT in System32 as an application copy", () => {
        const b = resolveImportBinding("MSVCR70.dll", [PLAIN], deps({
            modules: ["msvcrt"], known: { "msvcrt:_spawnl": 3 },
            findDllPath: () => "C:\\Windows\\System32\\msvcr70.dll",
            isUnderSystemDirectory: () => true,
            setting: () => "own",
        }));
        expect(b).toMatchObject({ dllName: "msvcrt", aliasTarget: "msvcrt", isThunked: true });
    });
});

describe("libraries that every program brings along", () => {
    it("a library in a subdirectory is loaded from there when no module of ours stands for it", () => {
        const imports = [{ name: "BASS_Free" }, { name: "BASS_ChannelPlay" }];
        expect(resolveImportBinding("res\\bass.dll", imports, deps({ files: ["res\\bass"] })))
            .toMatchObject({ dllName: "res\\bass", aliasTarget: null, isThunked: false });
        expect(resolveImportBinding("res\\bass.dll", imports, deps({ files: ["bass"] })).dllName).toBe("bass");
    });

    it("BASS is the program's own: no module of ours answers for bass.dll", () => {
        const registry = APIRegistry.getInstance();
        const binding = resolveImportBinding("BASS.dll", [{ name: "BASS_Init" }], deps({ hasThunkedModule: name => registry.hasModule(name), files: ["bass"] }));
        expect(registry.hasModule("winmm")).toBe(true);
        expect(binding).toMatchObject({ dllName: "bass", aliasTarget: null, isThunked: false });
    });
});
