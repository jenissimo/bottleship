import { afterEach, describe, expect, test } from "bun:test";
import { DLL_RULES, dllRule, dllSetting, loadsMods, parseDllSettings } from "../../src/worker/core/dll-policy";
import { EmulatorConfig } from "../../src/worker/core/emulator-config-manager";
import { resolveImportBinding, type ImportBindingDeps } from "../../src/worker/core/pe-import-binding";

const beside = (setting?: "own" | "ours", more: Partial<ImportBindingDeps> = {}): ImportBindingDeps => ({
    hasThunkedModule: () => true, findDllPath: name => `C:\\Game\\${name}.dll`, isUnderSystemDirectory: () => false,
    setting: () => setting, exportFacts: () => ({ argCount: 1 }), log: () => undefined, warn: () => undefined, ...more,
});

describe("the rules", () => {
    test("each says why, and an unknown DLL goes by coverage", () => {
        for (const { why } of DLL_RULES) expect(why).not.toBe("");
        expect(dllRule("engine.dll").use).toBe("covered");
    });

    test("one covers every name of a DLL, by path or alias", () => {
        for (const name of ["ddraw", "DDRAW.DLL", "C:\\Game\\ddraw.dll", "dinput8", "kernel32", "d3dx9_30", "BinkW32.dll"]) expect(dllRule(name).use).toBe("ours");
        for (const name of ["MSVCR71.dll", "msvcp70"]) expect(dllRule(name).use).toBe("own");
    });
});

test("a program in the root of a drive gets no later C runtime of its own", () => {
    expect([dllRule("msvcr90").use, dllRule("msvcr90", true).use, dllRule("msvcr71", true).use]).toEqual(["own", "covered", "own"]);
    expect(dllRule("vcruntime140").use).toBe("covered");
});

describe("the settings of a bundle", () => {
    test("dlls comes before the lists of older bundles, and takes paths and wildcards", () => {
        const settings = { dlls: { "mss32": "ours", "drivers/*": "absent" } as const, appDirDlls: ["mss32", "ddraw"], disabledDlls: ["opengl3z"] };
        expect(dllSetting(settings, "MSS32.dll")).toBe("ours");
        expect(dllSetting(settings, "drivers\\opengl3z.dll")).toBe("absent");
        expect(dllSetting(settings, "ddraw.dll")).toBe("own");
        expect(dllSetting(settings, "opengl3z")).toBe("absent");
        expect(dllSetting(settings, "dsound")).toBeUndefined();
    });

    test("what is no setting is left out", () => {
        expect(parseDllSettings({ a: "own", b: "native", "": "own", c: 1 })).toEqual({ a: "own" });
        expect(parseDllSettings(["a"])).toEqual({});
        expect(parseDllSettings(null)).toEqual({});
    });

    const flags = globalThis as { __dlls?: unknown };
    afterEach(() => { delete flags.__dlls; });
    test("a worker flag comes before the bundle", () => {
        const config = EmulatorConfig.getInstance(), before = config.dlls;
        config.dlls = { mss32: "ours", ddraw: "own" };
        flags.__dlls = { mss32: "own" };
        expect([config.dllSetting("mss32"), config.dllSetting("ddraw")]).toEqual(["own", "own"]);
        config.dlls = before;
    });
});

describe("a binding", () => {
    const source = (dll: string, deps: ImportBindingDeps) => resolveImportBinding(dll, [{ name: "f" }], deps).isThunked ? "ours" : "own";

    test("follows the setting, then the file, then the rule", () => {
        expect(source("ddraw.dll", beside())).toBe("ours");
        expect(source("ddraw.dll", beside("own"))).toBe("own");
        expect(source("msvcr71.dll", beside())).toBe("own");
        expect(source("msvcr71.dll", beside("ours"))).toBe("ours");
        expect(source("dinput8.dll", beside(undefined, { loadsMods: () => true }))).toBe("own");
        expect(source("dinput8.dll", beside("ours", { loadsMods: () => true }))).toBe("ours");
    });

    test("never takes a file from the system directory because of a rule or a setting", () => {
        for (const dll of ["ddraw.dll", "msvcr71.dll"]) expect(source(dll, beside("own", { isUnderSystemDirectory: () => true }))).toBe("ours");
    });

    test("is the file that is loaded already, also where the search order finds none", () => {
        expect(source("mss32.dll", beside(undefined, { findDllPath: () => null, isLoaded: () => true }))).toBe("own");
    });

    test("does not go by coverage where there is a rule", () => {
        expect(source("binkw32.dll", beside(undefined, { exportFacts: () => ({}) }))).toBe("ours");
        expect(source("engine.dll", beside(undefined, { hasThunkedModule: () => false }))).toBe("own");
    });
});

test("only the loader of mods is recognized, not a wrapper for today's graphics cards", () => {
    expect(loadsMods("Ultimate ASI Loader", null)).toBe(true);
    for (const text of ["GOG.com DirectX 1-7 wrapper", "https://github.com/narzoul/DDrawCompat", "3Dfx Interactive, Inc. Glide DLL", null]) expect(loadsMods(text)).toBe(false);
});
