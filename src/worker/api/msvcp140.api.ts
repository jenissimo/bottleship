import type { ModuleDescriptor } from "./types";
import { MSVCP140_EXPORTS } from "./msvcp140-exports";

/**
 * The VS2015+ C++ standard library.
 *
 * Deliberately NOT aliased to msvcp90: std::basic_string's layout changed between VC9 and VC14,
 * so serving VC14's mangled string methods from the VC9 implementation would write the right
 * bytes at the wrong offsets.
 */
export const msvcp140Module: ModuleDescriptor = {
    name: "msvcp140",
    functions: MSVCP140_EXPORTS.map(({ name, bytes, cdecl }) => ({
        name,
        params: Array.from({ length: bytes / 4 }, (_, i) => ({ name: `arg${i}`, type: "u32" as const })),
        returnType: "u32" as const,
        // A thiscall member pops its arguments as a stdcall function does.
        callingConvention: cdecl ? "cdecl" as const : "stdcall" as const,
        stackCleanupBytes: bytes,
    })),
};