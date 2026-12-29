/**
 * What our C and C++ runtime modules export, by module: their variables, which have no descriptor, and the
 * functions with a handler. Many of these names are put together while a module starts, where no scan of the
 * source sees them, so this starts the modules on flat memory and asks them.
 */
import type { IModule } from "../src/worker/core/module";
import { Mem } from "../src/worker/core/memory/mem-accessor";
import type { Process } from "../src/worker/core/process";
import { DATA_EXPORT_DLL_FORWARDS, type ThunkGenerator } from "../src/worker/core/thunking/thunk-generator";
import { Crtdll } from "../src/worker/modules/crtdll";
import { Msvcp140 } from "../src/worker/modules/msvcp140";
import { Msvcp60 } from "../src/worker/modules/msvcp60";
import { Msvcp90 } from "../src/worker/modules/msvcp90";
import { Msvcrt } from "../src/worker/modules/msvcrt";

const MEMORY_BYTES = 0x400000, FIRST_ALLOCATION = 0x10000;

export interface CrtModuleExports {
    variables: Map<string, Set<string>>;
    handlers: Map<string, Set<string>>;
}

/** Binds the guest memory of the caller's process to its own: for a tool or a test that restores it. */
export function crtModuleExports(): CrtModuleExports {
    const memory = new Uint8Array(MEMORY_BYTES), variables = new Map<string, Set<string>>();
    let next = FIRST_ALLOCATION;
    const alloc = (bytes: number): number => { const at = next; next += (bytes + 15) & ~15; return at; };
    Mem.bind(() => memory);
    const generator: Pick<ThunkGenerator, "generateStubDll" | "allocateRawCodeArea" | "getDataExportAddress" | "registerDataExport"> = {
        generateStubDll: (_module, functions) => ({
            stubCode: new Uint8Array(1), baseAddress: alloc(1), exportTable: new Map(functions.map(({ name }) => [name.toLowerCase(), alloc(1)])),
        }) as unknown as ReturnType<ThunkGenerator["generateStubDll"]>,
        allocateRawCodeArea: alloc,
        getDataExportAddress: () => undefined,
        registerDataExport: (module, name) => {
            let names = variables.get(module.toLowerCase());
            if (!names) variables.set(module.toLowerCase(), (names = new Set()));
            names.add(name);
        },
    };
    const process = {
        environment: new Map(), thunkGenerator: generator, getCurrentMemory: () => memory,
        memory: { alloc, allocHeapBlock: alloc, free: () => undefined, getSize: () => undefined },
        v86: { mem8: memory, cpu: { reg32: new Int32Array(8) } },
    } as unknown as Process;
    const msvcrt = new Msvcrt(), cpp = [new Msvcp60(), new Msvcp90(), new Msvcp140()];
    for (const module of cpp) module.setMsvcrt(msvcrt);
    const modules: IModule[] = [msvcrt, new Crtdll(), ...cpp];
    for (const module of modules) module.initialize(process);
    for (const [module, target] of Object.entries(DATA_EXPORT_DLL_FORWARDS)) {
        variables.set(module, new Set([...(variables.get(module) ?? []), ...(variables.get(target) ?? [])]));
    }
    return { variables, handlers: new Map(modules.map(({ name, exports }) => [name, new Set(Object.keys(exports))])) };
}
