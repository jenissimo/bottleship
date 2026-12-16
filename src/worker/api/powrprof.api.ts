import type { ModuleDescriptor } from "./types";

export const powrprofModule: ModuleDescriptor = {
    name: "powrprof",
    functions: [{
        name: "GetPwrCapabilities",
        params: [{ name: "capabilities", type: "ptr", direction: "out" }],
        returnType: "u32",
        callingConvention: "stdcall",
        onUnimplemented: "zero",
    }],
};
