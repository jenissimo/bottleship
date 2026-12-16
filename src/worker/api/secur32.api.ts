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
    ],
};
