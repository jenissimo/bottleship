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

/**
 * No COM interface: it has no IUnknown and no IID, and ends with DestroyVoice. A mastering or submix voice has the methods
 * up to DestroyVoice, and ours have the whole table.
 */
export const IXAudio2SourceVoice: InterfaceDescriptor = {
    name: "IXAudio2SourceVoice",
    methods: [
        method("GetVoiceDetails", 2, "void"), method("SetOutputVoices", 2), method("SetEffectChain", 2), method("EnableEffect", 3), method("DisableEffect", 3),
        method("GetEffectState", 3, "void"), method("SetEffectParameters", 5), method("GetEffectParameters", 4),
        method("SetFilterParameters", 3), method("GetFilterParameters", 2, "void"), method("SetOutputFilterParameters", 4), method("GetOutputFilterParameters", 3, "void"),
        method("SetVolume", 3), method("GetVolume", 2, "void"), method("SetChannelVolumes", 4), method("GetChannelVolumes", 3, "void"),
        method("SetOutputMatrix", 6), method("GetOutputMatrix", 5, "void"), method("DestroyVoice", 1, "void"),
        method("Start", 3), method("Stop", 3), method("SubmitSourceBuffer", 3), method("FlushSourceBuffers", 1), method("Discontinuity", 1), method("ExitLoop", 2),
        method("GetState", 2, "void"), method("SetFrequencyRatio", 3), method("GetFrequencyRatio", 2, "void"), method("SetSourceSampleRate", 2),
    ],
};

/** An effect of a voice. XAudio2 calls these methods and programs do not; ours answer an error. */
export const IXAPO: InterfaceDescriptor = {
    name: "IXAPO", iid: "a90bc001-e897-e897-55e4-9e4700000000", inherits: "IUnknown",
    methods: [
        ...IUnknown.methods.map(m => ({ ...m })),
        method("GetRegistrationProperties", 2), method("IsInputFormatSupported", 4), method("IsOutputFormatSupported", 4), method("Initialize", 3),
        method("Reset", 1, "void"), method("LockForProcess", 5), method("UnlockForProcess", 1, "void"), method("Process", 6, "void"),
        method("CalcInputFrames", 2), method("CalcOutputFrames", 2),
    ],
};

export const xaudio2_7Module: ModuleDescriptor = {
    name: "xaudio2_7", version: "9.29", description: "XAudio2 2.7",
    interfaces: [IXAudio2, IXAudio2SourceVoice, IXAPO, hleClassFactoryInterface],
    functions: ["DllCanUnloadNow", "DllGetClassObject", "DllRegisterServer", "DllUnregisterServer"]
        .map((name, i) => ({ ...hleComServerFunctions.find(f => f.name === name)!, ordinal: i + 1 })),
};
export default xaudio2_7Module;