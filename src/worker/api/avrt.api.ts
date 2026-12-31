import type { FunctionDescriptor, ModuleDescriptor } from "./types";

function unavailable(name: string, ...args: string[]): FunctionDescriptor {
    return {
        name,
        params: args.map(param => ({ name: param, type: "u32" })),
        returnType: "u32",
        callingConvention: "stdcall",
        onUnimplemented: "zero",
    };
}

export const avrtModule: ModuleDescriptor = {
    name: "avrt",
    description: "Multimedia Class Scheduler Service (unavailable)",
    functions: [
        unavailable("AvSetMmThreadCharacteristicsA", "TaskName", "TaskIndex"),
        unavailable("AvSetMmThreadCharacteristicsW", "TaskName", "TaskIndex"),
        unavailable("AvSetMmThreadPriority", "AvrtHandle", "Priority"),
        unavailable("AvRevertMmThreadCharacteristics", "AvrtHandle"),
    ],
};
