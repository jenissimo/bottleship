import type { FunctionDescriptor, ModuleDescriptor, ParameterDescriptor } from "./types";

const u32 = (name: string): ParameterDescriptor => ({ name, type: "u32" });
const ptr = (name: string, direction: "in" | "out"): ParameterDescriptor => ({ name, type: "ptr", direction });
const makeFunc = (
    name: string,
    params: ParameterDescriptor[],
    overrides: Partial<FunctionDescriptor> = {},
): FunctionDescriptor => ({ name, params, returnType: "u32", callingConvention: "stdcall", ...overrides });

export const powrprofModule: ModuleDescriptor = {
    name: "powrprof",
    functions: [
        makeFunc("CallNtPowerInformation", [
            u32("level"), ptr("input", "in"), u32("inputLength"), ptr("output", "out"), u32("outputLength"),
        ]),
        makeFunc("GetPwrCapabilities", [ptr("capabilities", "out")], { onUnimplemented: "zero" }),
    ],
};
