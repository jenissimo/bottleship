import type { FunctionDescriptor, ModuleDescriptor, ParameterDescriptor } from "./types";

const u32 = (name: string): ParameterDescriptor => ({ name, type: "u32" });
const ptr = (name: string, direction: "in" | "out"): ParameterDescriptor => ({ name, type: "ptr", direction });
/** Every function is __cdecl and returns nothing. */
const makeFunc = (name: string, ordinal: number, params: ParameterDescriptor[]): FunctionDescriptor =>
    ({ name, ordinal, params, returnType: "void", callingConvention: "cdecl" });

export const x3daudio1_7Module: ModuleDescriptor = {
    name: "x3daudio1_7",
    functions: [
        makeFunc("X3DAudioCalculate", 1, [
            ptr("instance", "in"), ptr("listener", "in"), ptr("emitter", "in"), u32("flags"), ptr("settings", "out"),
        ]),
        makeFunc("X3DAudioInitialize", 2, [u32("speakerChannelMask"), { name: "speedOfSound", type: "f32" }, ptr("instance", "out")]),
    ],
};
