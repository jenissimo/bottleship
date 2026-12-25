import type { FunctionDescriptor, ModuleDescriptor, ParameterDescriptor } from "./types";

const u32 = (name: string): ParameterDescriptor => ({ name, type: "u32" });
const handle = (name: string): ParameterDescriptor => ({ name, type: "handle" });
const text = (name: string): ParameterDescriptor => ({ name, type: "ptr", direction: "in" });
const out = (name: string): ParameterDescriptor => ({ name, type: "ptr", direction: "out" });

// Every export returns a PDH_STATUS, where zero is ERROR_SUCCESS.
const makeFunc = (name: string, params: ParameterDescriptor[]): FunctionDescriptor =>
    ({ name, params, returnType: "u32", callingConvention: "stdcall", onUnimplemented: "win32Status" });
const ansiAndWide = (name: string, params: ParameterDescriptor[]): FunctionDescriptor[] =>
    [makeFunc(`${name}A`, params), makeFunc(`${name}W`, params)];

export const pdhModule: ModuleDescriptor = {
    name: "pdh",
    functions: [
        ...ansiAndWide("PdhOpenQuery", [text("dataSource"), u32("userData"), out("query")]),
        makeFunc("PdhOpenQuery", [text("dataSource"), u32("userData"), out("query")]),
        makeFunc("PdhCloseQuery", [handle("query")]),
        ...ansiAndWide("PdhAddCounter", [handle("query"), text("path"), u32("userData"), out("counter")]),
        makeFunc("PdhRemoveCounter", [handle("counter")]),
        makeFunc("PdhCollectQueryData", [handle("query")]),
        makeFunc("PdhGetFormattedCounterValue", [handle("counter"), u32("format"), out("type"), out("value")]),
        makeFunc("PdhGetRawCounterValue", [handle("counter"), out("type"), out("value")]),
        makeFunc("PdhSetCounterScaleFactor", [handle("counter"), { name: "factor", type: "i32" }]),
        makeFunc("PdhGetCounterTimeBase", [handle("counter"), out("timeBase")]),
        ...ansiAndWide("PdhValidatePath", [text("path")]),
        ...ansiAndWide("PdhLookupPerfNameByIndex", [text("machine"), u32("index"), out("name"), out("size")]),
        ...ansiAndWide("PdhLookupPerfIndexByName", [text("machine"), text("name"), out("index")]),
        makeFunc("PdhGetDllVersion", [out("version")]),
    ],
};