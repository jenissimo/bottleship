/** Which of our modules or files of a bundle answer an import: the loader's own decision, without a program that runs. */
import { APIRegistry } from "../src/worker/core/api-registry";
import { dllSetting, type DllSettings } from "../src/worker/core/dll-policy";
import { Logger } from "../src/worker/core/logger";
import { bindTimeCallingConvention, resolveImportBinding, type ImportBinding, type ImportBindingDeps, type ImportFn } from "../src/worker/core/pe-import-binding";
import { ThunkGenerator } from "../src/worker/core/thunking/thunk-generator";
import type { ModuleExports } from "./module-exports";

export class LoaderBindings {
    private readonly registry: APIRegistry;
    private readonly generator = new ThunkGenerator();
    private readonly deps: ImportBindingDeps;

    /** `shipped` finds a file of the bundle by the name of a DLL without `.dll`, `settings` are those of its manifest. */
    constructor(private readonly modules: Pick<ModuleExports, "declared" | "variables">, shipped: (name: string) => string | undefined, settings: DllSettings = {}, loadsMods: (name: string) => boolean = () => false,
        inRoot = false) {
        const enabled = Logger.isGlobalEnabled();
        Logger.setGlobalEnabled(false);
        try {
            // Without Vite it finds only some of the descriptors itself.
            this.registry = APIRegistry.getInstance();
            for (const [name, functions] of modules.declared) this.registry.mergeModuleFunctions({ name, functions: [...functions] });
        } finally {
            Logger.setGlobalEnabled(enabled);
        }
        const { registry } = this;
        this.deps = {
            hasThunkedModule: name => registry.hasModule(name),
            findDllPath: name => shipped(name) ?? null,
            setting: name => dllSetting(settings, name),
            loadsMods,
            isInRoot: () => inRoot,
            isUnderSystemDirectory: () => false,
            exportFacts: (dll, f) => f.name === undefined ? { argCount: registry.getArgCountByOrdinal(dll, f.ordinal!) } : {
                callingConvention: registry.getCallingConvention(dll, f.name),
                argCount: registry.getArgCount(dll, f.name),
                stackCleanupBytes: registry.getStackCleanupBytes(dll, f.name),
                isDataExport: this.isVariable(dll, f.name),
            },
            log: () => undefined,
            warn: () => undefined,
        };
    }

    /**
     * What `functions` of a DLL bind to in one image. The loader then takes one C runtime for all images of a
     * process (crt-binding.ts); here each stands alone.
     */
    bind(dll: string, functions: readonly ImportFn[]): ImportBinding {
        return resolveImportBinding(dll, functions, this.deps);
    }

    isVariable(dll: string, name: string): boolean {
        return this.modules.variables.get(dll)?.has(name) ?? false;
    }

    /** Whether the loader makes a stub, or else puts a trap there. */
    hasStub({ dllName, aliasTarget }: ImportBinding, f: ImportFn): boolean {
        const { callingConvention, argCount, stackCleanupBytes } = this.deps.exportFacts(dllName, f);
        if (argCount !== undefined) return true;
        return !aliasTarget && f.name !== undefined && this.generator.canGenerateStub(f.name,
            { argCount, stackCleanupBytes, callingConvention: bindTimeCallingConvention(dllName, callingConvention, argCount) });
    }
}
