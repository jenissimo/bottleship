import type { ModuleDescriptor } from "./types";

export const faultrepModule: ModuleDescriptor = {
    name: "faultrep",
    functions: [
        {
            name: "ReportFault",
            params: [
                { name: "exceptionPointers", type: "ptr", direction: "in" },
                { name: "options", type: "u32" },
            ],
            returnType: "u32",
            callingConvention: "stdcall",
        },
        {
            name: "AddERExcludedApplicationA",
            params: [{ name: "application", type: "ptr", direction: "in" }],
            returnType: "u32",
            callingConvention: "stdcall",
        },
        {
            name: "AddERExcludedApplicationW",
            params: [{ name: "application", type: "ptr", direction: "in" }],
            returnType: "u32",
            callingConvention: "stdcall",
        },
    ],
};
