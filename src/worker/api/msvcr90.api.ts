import { msvcrtModule } from "./msvcrt.api";
import { ModuleDescriptor } from "./types";

export const msvcr90Module: ModuleDescriptor = {
    name: "msvcr90",
    functions: msvcrtModule.functions,
};