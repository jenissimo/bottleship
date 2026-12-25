import type { FunctionDescriptor, ModuleDescriptor, UnimplementedReturn } from "./types";

function sspi(
    name: string, argCount: number, onUnimplemented: UnimplementedReturn = "sspiInvalidHandle",
): FunctionDescriptor {
    return {
        name,
        params: Array.from({ length: argCount }, (_, index) => ({ name: `arg${index}`, type: "u32" })),
        returnType: "i32",
        callingConvention: "stdcall",
        onUnimplemented,
    };
}

// No SSPI package is installed in the guest. Keep the offline failure path stack-correct.
export const secur32Module: ModuleDescriptor = {
    name: "secur32",
    functions: [
        sspi("AcquireCredentialsHandleA", 9, "sspiPackageNotFound"),
        sspi("InitializeSecurityContextA", 12),
        sspi("QueryContextAttributesA", 3),
        sspi("ApplyControlToken", 2),
        sspi("EncryptMessage", 4),
        sspi("DecryptMessage", 4),
        sspi("DeleteSecurityContext", 1),
        sspi("FreeCredentialsHandle", 1),
        sspi("FreeContextBuffer", 1),
        sspi("AcquireCredentialsHandleW", 9, "sspiPackageNotFound"),
        sspi("InitializeSecurityContextW", 12),
        sspi("QueryContextAttributesW", 3),
        sspi("EnumerateSecurityPackagesA", 2, "sspiPackageNotFound"),
        sspi("EnumerateSecurityPackagesW", 2, "sspiPackageNotFound"),
        sspi("QuerySecurityPackageInfoA", 2, "sspiPackageNotFound"),
        sspi("QuerySecurityPackageInfoW", 2, "sspiPackageNotFound"),
        sspi("QueryCredentialsAttributesA", 3),
        sspi("QueryCredentialsAttributesW", 3),
        sspi("AcceptSecurityContext", 9),
        sspi("CompleteAuthToken", 2),
        sspi("ImpersonateSecurityContext", 1),
        sspi("RevertSecurityContext", 1),
        sspi("MakeSignature", 4),
        sspi("VerifySignature", 4),
        sspi("ExportSecurityContext", 4),
        sspi("ImportSecurityContextA", 4, "sspiPackageNotFound"),
        sspi("ImportSecurityContextW", 4, "sspiPackageNotFound"),
        sspi("AddCredentialsA", 8),
        sspi("AddCredentialsW", 8),
        sspi("QuerySecurityContextToken", 2),
        sspi("SetContextAttributesA", 4),
        sspi("SetContextAttributesW", 4),
        { ...sspi("InitSecurityInterfaceA", 0, "zero"), returnType: "ptr" },
        { ...sspi("InitSecurityInterfaceW", 0, "zero"), returnType: "ptr" },
    ],
};
