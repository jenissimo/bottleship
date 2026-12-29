import { IModule } from "../core/module";
import { Process } from "../core/process";
import { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import { exports as processStatus } from "./kernel32/process/process-status";

/** psapi.dll: the functions of kernel32 without their prefix K32. */
export class Psapi implements IModule {
    name = "psapi";
    exports: Record<string, ThunkImplementation> = {};

    initialize(_process?: Process): void {
        for (const [name, implementation] of Object.entries(processStatus)) this.exports[name.slice("K32".length)] = implementation;
    }
}
