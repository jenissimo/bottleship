import type { FunctionDescriptor, InterfaceDescriptor, ModuleDescriptor } from "./types";
import { IUnknown } from "./types";
import { hleClassFactoryInterface, hleComServerFunctions } from "./com-server";

const method = (name: string, count: number, returnType: "u32" | "void" = "u32"): FunctionDescriptor => ({
    name, params: Array.from({ length: count }, (_, i) => ({ name: i ? "arg" + i : "this", type: "u32" as const })),
    returnType, callingConvention: "stdcall", ...(returnType === "u32" ? { onUnimplemented: "hresult" as const } : {}),
});

/** The interface of XAudio2 2.0 to 2.7. From 2.8 on it has another IID and no device methods. */
export const IXAudio2: InterfaceDescriptor = {
    name: "IXAudio2", iid: "8bcf1f58-9fe7-4583-8ac6-e2adc465c8bb", inherits: "IUnknown",
    methods: [
        ...IUnknown.methods.map(m => ({ ...m })),
        method("GetDeviceCount", 2), method("GetDeviceDetails", 3), method("Initialize", 3),
        method("RegisterForCallbacks", 2), method("UnregisterForCallbacks", 2, "void"),
        method("CreateSourceVoice", 8), method("CreateSubmixVoice", 8), method("CreateMasteringVoice", 7),
        method("StartEngine", 1), method("StopEngine", 1, "void"), method("CommitChanges", 2),
        method("GetPerformanceData", 2, "void"), method("SetDebugConfiguration", 3, "void"),
    ],
};

export const xaudio2_7Module: ModuleDescriptor = {
    name: "xaudio2_7", version: "9.29", description: "XAudio2 2.7",
    interfaces: [IXAudio2, hleClassFactoryInterface],
    functions: ["DllCanUnloadNow", "DllGetClassObject", "DllRegisterServer", "DllUnregisterServer"]
        .map((name, i) => ({ ...hleComServerFunctions.find(f => f.name === name)!, ordinal: i + 1 })),
};
export default xaudio2_7Module;