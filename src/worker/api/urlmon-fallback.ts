import type { FunctionDescriptor } from "./types";

export const urlmonFallbackExports: FunctionDescriptor[] = [
    {
        name: "HlinkNavigateString",
        params: [
            { name: "caller", type: "ptr", optional: true },
            { name: "target", type: "wstring" },
        ],
        returnType: "i32",
        callingConvention: "stdcall",
        onUnimplemented: "hresult",
    },
    {
        name: "HlinkSimpleNavigateToString",
        params: [
            { name: "target", type: "wstring" },
            { name: "location", type: "wstring", optional: true },
            { name: "targetFrameName", type: "wstring", optional: true },
            { name: "caller", type: "ptr", optional: true },
            { name: "bindContext", type: "ptr", optional: true },
            { name: "bindStatusCallback", type: "ptr", optional: true },
            { name: "flags", type: "u32" },
            { name: "reserved", type: "u32" },
        ],
        returnType: "i32",
        callingConvention: "stdcall",
        onUnimplemented: "hresult",
    },
];
