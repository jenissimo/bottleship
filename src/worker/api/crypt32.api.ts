import { ModuleDescriptor, FunctionDescriptor, ParameterDescriptor } from "./types";

const buildParams = (count: number): ParameterDescriptor[] => {
    const params: ParameterDescriptor[] = [];
    for (let i = 0; i < count; i++) {
        params.push({ name: `arg${i}`, type: "u32" });
    }
    return params;
};

const makeFunc = (name: string, argCount: number, overrides: Partial<FunctionDescriptor> = {}): FunctionDescriptor => ({
    ...overrides,
    name,
    params: overrides.params ?? buildParams(argCount),
    returnType: overrides.returnType ?? "u32",
    callingConvention: overrides.callingConvention ?? "stdcall",
});

export const crypt32Module: ModuleDescriptor = {
    name: "crypt32",
    functions: [
        makeFunc("CertOpenStore", 5),
        makeFunc("CertAddEncodedCertificateToStore", 6),
        makeFunc("CertEnumCertificatesInStore", 2),
        makeFunc("CertFindCertificateInStore", 6),
        makeFunc("CertDuplicateCertificateContext", 1),
        makeFunc("CertFreeCertificateContext", 1),
        makeFunc("CertGetCertificateChain", 8),
        makeFunc("CertFreeCertificateChain", 1),
        makeFunc("CryptProtectData", 7),
        makeFunc("CryptUnprotectData", 7),
        makeFunc("CryptMsgGetParam", 5),
        makeFunc("CryptQueryObject", 11),
        makeFunc("CertCloseStore", 2),
        makeFunc("CryptMsgClose", 1),
        makeFunc("CertGetNameStringA", 6),
        makeFunc("CertGetNameStringW", 6),
    ],
};
