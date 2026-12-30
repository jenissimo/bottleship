/**
 * What our modules export: the functions they declare, those with a handler, and their variables, which have no
 * descriptor. Many tables are put together while a module loads or starts, where no scan of the source sees
 * them, so this starts the modules on flat memory and asks them.
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { FunctionDescriptor, ModuleDescriptor } from "../src/worker/api/types";
import type { IModule } from "../src/worker/core/module";
import { Logger } from "../src/worker/core/logger";
import { Mem } from "../src/worker/core/memory/mem-accessor";
import type { Process } from "../src/worker/core/process";
import type { ThunkGenerator } from "../src/worker/core/thunking/thunk-generator";
import type { Msvcrt } from "../src/worker/modules/msvcrt";

const WORKER = join(import.meta.dir, "../src/worker"), MEMORY_BYTES = 0x4000000, FIRST_ALLOCATION = 0x10000;

export interface ModuleExports {
    declared: Map<string, FunctionDescriptor[]>;
    variables: Map<string, Set<string>>;
    /** Only of the modules that started. */
    handlers: Map<string, Set<string>>;
    /** Why the other ones did not. */
    failures: Map<string, string>;
}

type StartedGenerator = Pick<ThunkGenerator,
    "generateStubDll" | "allocateRawCodeArea" | "allocateVTableMemory" | "getDataExportAddress" | "registerDataExport">;
type Startable = IModule & { setMsvcrt?(msvcrt: Msvcrt): void };

const isModule = (value: unknown): value is Startable =>
    typeof value === "object" && value !== null && "exports" in value && typeof (value as IModule).initialize === "function";

/** The modules of a source file: its instances, or one of each class when there are none. */
function modulesIn(namespace: Record<string, unknown>): Startable[] {
    const values = Object.values(namespace), instances = values.filter(isModule);
    if (instances.length) return instances;
    return values.filter((value): value is new () => Startable => typeof value === "function" && typeof value.prototype?.initialize === "function")
        .map(Module => new Module()).filter(isModule);
}

const isDescriptor = (value: unknown): value is ModuleDescriptor =>
    typeof value === "object" && value !== null && Array.isArray((value as ModuleDescriptor).functions);

function sourceOf(module: string): string | undefined {
    return [`${module}.ts`, `${module}/index.ts`].map(file => join(WORKER, "modules", file)).find(existsSync);
}

/** Binds the guest memory of the caller's process to its own: for a tool or a test that restores it. */
export async function moduleExports(): Promise<ModuleExports> {
    // Modules write to the log while they load and start, and the standard output of a tool is its report.
    // All they complain of is that the stubs hold no code.
    const enabled = Logger.isGlobalEnabled();
    Logger.setGlobalEnabled(false);
    try {
        return await startModules();
    } finally {
        Logger.setGlobalEnabled(enabled);
    }
}

async function startModules(): Promise<ModuleExports> {
    const { hypercallNames } = await import("../src/worker/core/cpu/hypercall-data");
    const { DATA_EXPORT_DLL_FORWARDS } = await import("../src/worker/core/thunking/thunk-generator");
    const { Msvcrt } = await import("../src/worker/modules/msvcrt");
    const memory = new Uint8Array(MEMORY_BYTES), variables = new Map<string, Set<string>>();
    const handlers = new Map<string, Set<string>>(), failures = new Map<string, string>();
    const declared = new Map<string, FunctionDescriptor[]>();
    let next = FIRST_ALLOCATION;
    const alloc = (bytes: number): number => { const at = next; next += (Math.max(bytes, 1) + 15) & ~15; return at; };
    const add = (to: Map<string, Set<string>>, module: string, names: Iterable<string>): void => {
        const known = to.get(module.toLowerCase()) ?? new Set();
        for (const name of names) known.add(name);
        to.set(module.toLowerCase(), known);
    };
    Mem.bind(() => memory);
    const generator: StartedGenerator = {
        generateStubDll: (_module, functions) => ({
            stubCode: new Uint8Array(1), baseAddress: alloc(1), exportTable: new Map(functions.map(({ name }) => [name.toLowerCase(), alloc(1)])),
        }) as unknown as ReturnType<ThunkGenerator["generateStubDll"]>,
        allocateRawCodeArea: alloc,
        allocateVTableMemory: alloc,
        getDataExportAddress: () => undefined,
        registerDataExport: (module, name) => add(variables, module, [name]),
    };
    const process = {
        environment: new Map(), thunkGenerator: generator, getCurrentMemory: () => memory,
        memory: { alloc, allocHeapBlock: alloc, free: () => undefined, getSize: () => undefined },
        dispatcher: {
            registerModule: (module: string, exports: object) => add(handlers, module, Object.keys(exports)),
            registerFastPath: (module: string, name: string) => add(handlers, module, [name]),
            applyPendingRegistrations: () => undefined,
        },
        v86: { mem8: memory, cpu: { reg32: new Int32Array(8) } },
    } as unknown as Process;
    const msvcrt = new Msvcrt();
    msvcrt.initialize(process);
    add(handlers, msvcrt.name, Object.keys(msvcrt.exports));

    for (const file of readdirSync(join(WORKER, "api"))) {
        const name = file.replace(/\.api\.ts$/, ""), source = sourceOf(name);
        if (name === file) continue;
        try {
            for (const module of Object.values(await import(join(WORKER, "api", file))).filter(isDescriptor)) {
                const key = module.name.toLowerCase();
                declared.set(key, [...(declared.get(key) ?? []), ...module.functions]);
            }
            if (name === msvcrt.name || !source) continue;
            for (const module of modulesIn(await import(source))) {
                module.setMsvcrt?.(msvcrt);
                await module.initialize(process);
                add(handlers, module.name, Object.keys(module.exports));
            }
        } catch (error) {
            handlers.delete(name);
            failures.set(name, error instanceof Error ? error.message : String(error));
        }
    }
    // The Wasm side of a call answers these, for some of them alone.
    for (const id of hypercallNames()) {
        const [module, name] = id.split(".") as [string, string];
        if (handlers.has(module)) add(handlers, module, [name]);
    }
    for (const [module, target] of Object.entries(DATA_EXPORT_DLL_FORWARDS)) {
        variables.set(module, new Set([...(variables.get(module) ?? []), ...(variables.get(target) ?? [])]));
    }
    return { declared, variables, handlers, failures };
}
