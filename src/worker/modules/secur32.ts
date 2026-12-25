import type { IModule } from "../core/module";
import type { Process } from "../core/process";
import type { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import { resolveHleExportAddress } from "../core/thunking/export-resolver";
import { Mem } from "../core/memory/mem-accessor";

const SECURITY_SUPPORT_PROVIDER_INTERFACE_VERSION = 1;

export const SECURITY_FUNCTION_TABLE: readonly (readonly [name: string, encoded: boolean] | null)[] = [
    ["EnumerateSecurityPackages", true],
    ["QueryCredentialsAttributes", true],
    ["AcquireCredentialsHandle", true],
    ["FreeCredentialsHandle", false],
    null,
    ["InitializeSecurityContext", true],
    ["AcceptSecurityContext", false],
    ["CompleteAuthToken", false],
    ["DeleteSecurityContext", false],
    ["ApplyControlToken", false],
    ["QueryContextAttributes", true],
    ["ImpersonateSecurityContext", false],
    ["RevertSecurityContext", false],
    ["MakeSignature", false],
    ["VerifySignature", false],
    ["FreeContextBuffer", false],
    ["QuerySecurityPackageInfo", true],
    null,
    null,
    ["ExportSecurityContext", false],
    ["ImportSecurityContext", true],
    ["AddCredentials", true],
    null,
    ["QuerySecurityContextToken", false],
    ["EncryptMessage", false],
    ["DecryptMessage", false],
    ["SetContextAttributes", true],
];

export class Secur32 implements IModule {
    name = "secur32";
    exports: Record<string, ThunkImplementation> = {};
    private process!: Process;

    initialize(process: Process): void {
        this.process = process;
        this.exports["InitSecurityInterfaceA"] = () => this.buildFunctionTable("A");
        this.exports["InitSecurityInterfaceW"] = () => this.buildFunctionTable("W");
    }

    reset(): void {}

    private buildFunctionTable(suffix: "A" | "W"): number {
        const table = this.process.memory.alloc((SECURITY_FUNCTION_TABLE.length + 1) * 4) >>> 0;
        if (!table) return 0;
        Mem.writeUint32(table, SECURITY_SUPPORT_PROVIDER_INTERFACE_VERSION);
        SECURITY_FUNCTION_TABLE.forEach((entry, index) => {
            const address = entry
                ? resolveHleExportAddress(this.process.dispatcher, "secur32", entry[1] ? entry[0] + suffix : entry[0])
                : 0;
            Mem.writeUint32(table + 4 + index * 4, address);
        });
        return table;
    }
}
