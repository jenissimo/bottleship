import { expect, test } from "bun:test";
import { LoaderBindings } from "../loader-bindings";
import { moduleExports } from "../module-exports";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();
const modules = await moduleExports();
const bindings = (shipped: string[] = [], appDirDlls: string[] = []) => new LoaderBindings(modules, name => shipped.find(file => file === name), { appDirDlls });
const COVERED = { name: "malloc" }, UNKNOWN = { name: "zz_no_such_export" };

test("a DLL of the game answers where ours does not cover it, and only when the game brings one", () => {
    const alone = bindings(), shipped = bindings(["vcruntime140", "kernel32"]);
    expect(shipped.bind("VCRUNTIME140.dll", [COVERED, UNKNOWN])).toMatchObject({ dllName: "vcruntime140", aliasTarget: null, isThunked: false });
    expect(shipped.bind("VCRUNTIME140.dll", [COVERED]).isThunked).toBe(true);
    expect(alone.bind("VCRUNTIME140.dll", [COVERED, UNKNOWN])).toMatchObject({ dllName: "msvcrt", aliasTarget: "msvcrt", isThunked: true });
    expect(shipped.bind("KERNEL32.dll", [UNKNOWN]).isThunked).toBe(true);
    expect(alone.bind("engine.dll", [UNKNOWN]).isThunked).toBe(false);
});

test("the manifest gives a DLL to the game's own file", () => {
    expect(bindings(["ddraw"]).bind("ddraw.dll", [{ name: "DirectDrawCreate" }]).isThunked).toBe(true);
    expect(bindings(["ddraw"], ["ddraw.dll"]).bind("ddraw.dll", [{ name: "DirectDrawCreate" }]).isThunked).toBe(false);
});

test("a stub needs the size of the arguments, from a descriptor, the name or the C convention", () => {
    const loader = bindings();
    const stub = (dll: string, f: { name: string } | { ordinal: number }) => loader.hasStub(loader.bind(dll, [f]), f);
    expect([stub("kernel32.dll", { name: "CreateFileA" }), stub("kernel32.dll", UNKNOWN)]).toEqual([true, false]);
    expect([stub("oleaut32.dll", { ordinal: 6 }), stub("oleaut32.dll", { ordinal: 60000 })]).toEqual([true, false]);
    expect([stub("mss32.dll", { name: "_AIL_zz_no_such@8" }), stub("msvcrt.dll", UNKNOWN), stub("msvcr100.dll", UNKNOWN)]).toEqual([true, true, false]);
    // Not in our own descriptors, but in the table of arguments that the registry adds to them.
    expect(stub("rpcrt4.dll", { name: "UuidCreate" })).toBe(true);
});
