/**
 * FAULTREP.dll: Windows Error Reporting for a crashed program. There is no reporting client
 * to start, so the report ends in our log and the caller goes on with its own crash handling.
 */

import type { IModule } from "../core/module";
import type { Process } from "../core/process";
import type { ThunkImplementation } from "../core/thunking/thunk-dispatcher";
import { Mem } from "../core/memory/mem-accessor";
import { Logger, LogCategory } from "../core/logger";

/** EFaultRepRetVal frrvErrNoDW: the reporting client could not be launched. */
const FRRV_ERR_NO_DW = 4;

export class Faultrep implements IModule {
    name = "faultrep";
    exports: Record<string, ThunkImplementation> = {};

    initialize(_process: Process): void {
        // EFaultRepRetVal ReportFault(LPEXCEPTION_POINTERS pep, DWORD dwOpt)
        this.exports["ReportFault"] = (_ctx, _mem, args) => {
            const pointers = args[0]! >>> 0;
            const record = pointers ? Mem.readUint32(pointers) ?? 0 : 0;
            const hex = (value: number | null) => value === null ? "?" : `0x${(value >>> 0).toString(16)}`;
            Logger.error(LogCategory.SYSTEM, record
                ? `ReportFault: the program reports its own crash, exception ${hex(Mem.readUint32(record))} at ${hex(Mem.readUint32(record + 12))}`
                : "ReportFault: the program reports its own crash, without an exception record");
            return FRRV_ERR_NO_DW;
        };
    }

    reset(): void {}
}
