import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { crtModuleExports } from "../crt-module-exports";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();
const MODULES = join(import.meta.dir, "../../src/worker/modules");

test("the runtime modules name their variables, those of a loop too, and their handlers", () => {
    const { variables, handlers } = crtModuleExports();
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
