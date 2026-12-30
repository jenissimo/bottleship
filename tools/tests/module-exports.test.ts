import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ApiCoverageIndex } from "../../src/worker/tools/api-coverage";
import { moduleExports } from "../module-exports";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();
const MODULES = join(import.meta.dir, "../../src/worker/modules");

const loaded = await moduleExports(), { variables, handlers, failures } = loaded;
const index = ApiCoverageIndex.load(join(import.meta.dir, "../.."), loaded);
const status = (names: string[]) => names.map(name => index.lookup(name.split(":")[0]!, name.split(":")[1]!)?.status ?? "none");

test("every module starts, so none of them has to be read from the source", () => {
    expect([...failures]).toEqual([]);
});

test("tables that a module puts together while it starts count as implemented, and look-alikes in the source do not", () => {
    expect(status(["kernel32:CloseHandle", "kernel32:CreateFileA", "user32:MessageBoxA", "ws2_32:socket", "crypt32:CertOpenStore", "psapi:EnumProcesses", "crtdll:sqrt"]))
        .toEqual(Array(7).fill("implemented"));
    expect(status(["user32:wndproc", "oleaut32:captureState"])).toEqual(["none", "none"]);
    expect(index.getModule("kernel32")!.unresolvedMerges).toEqual([]);
});

test("names from groups of a descriptor, with an underscore or with only an ordinal are found too", () => {
    expect(status(["msvcrt:memcpy_s", "msvcr90:mbstowcs_s", "msvcr71:??0bad_cast@@QAE@PBD@Z"])).toEqual(Array(3).fill("implemented"));
    expect(["dsound:1", "oleaut32:6", "oleaut32:148", "ws2_32:23", "wsock32:52"].map(id => index.lookupOrdinal(id.split(":")[0]!, Number(id.split(":")[1]))?.status))
        .toEqual(Array(5).fill("implemented"));
});

test("a function of oleaut32 answers by its name as well as by its ordinal", () => {
    const functions = loaded.declared.get("oleaut32")!, handled = handlers.get("oleaut32")!;
    expect(functions.filter(fn => fn.ordinal === undefined || fn.name.startsWith("ord_"))).toEqual([]);
    expect(["SysAllocString", "SysAllocStringLen", "VariantInit", "SafeArrayLock"].filter(name => !handled.has(name))).toEqual([]);
});

test("the runtime modules name their variables, those of a loop too, and their handlers", () => {
    const lacking = ([["msvcrt", "_fmode"], ["msvcr90", "_fmode"], ["msvcr90", "qsort"], ["msvcp80", "_FInf"], ["msvcrt", "??_7bad_cast@std@@6B@"], ["crtdll", "_adjust_fdiv"], ["msvcp90", "_FInf"],
        ["msvcp60", "??_7out_of_range@std@@6B@"], ["msvcp140", "?_BADOFF@std@@3_JB"], ["msvcp140", "?cout@std@@3V?$basic_ostream@DU?$char_traits@D@std@@@1@A"]] as const)
        .filter(([module, name]) => !variables.get(module)?.has(name));
    expect(lacking).toEqual([]);
    expect(handlers.get("msvcp140")!.has("?_Fiopen@std@@YAPAU_iobuf@@PBDHH@Z")).toBe(true);
    expect(variables.get("msvcrt")!.has("strftime")).toBe(false);
});

test("no other module registers a variable, which the import check would call missing", () => {
    const files = readdirSync(MODULES, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts") && /registerDataExport\W/.test(readFileSync(join(MODULES, file), "utf8")));
    expect(files.sort()).toEqual(["crt-exceptions.ts", "crtdll.ts", "msvcp140.ts", "msvcp60.ts", "msvcp90.ts", "msvcrt.ts"]);
});
