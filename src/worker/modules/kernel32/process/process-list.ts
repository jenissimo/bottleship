import { System } from "../../../core/system";
import { getVirtualProcessManager, VIRTUAL_CURRENT_PROCESS_ID } from "./virtual-process-manager";

/**
 * The processes and threads of the guest machine, for every API that enumerates them:
 * the toolhelp snapshot and the performance counters must agree.
 */

export interface ProcessEntry { pid: number; parentPid: number; exeName: string }
export interface ThreadEntry { tid: number; ownerPid: number; basePri: number }

export function listProcesses(): ProcessEntry[] {
    const processes = getVirtualProcessManager().listProcessSnapshotEntries()
        .map(({ pid, parentPid, exeName }) => ({ pid, parentPid, exeName }));
    if (!processes.some((p) => p.pid === VIRTUAL_CURRENT_PROCESS_ID)) {
        processes.unshift({ pid: VIRTUAL_CURRENT_PROCESS_ID, parentPid: 0, exeName: System.getInstance().executableName });
    }
    return processes;
}

export function listThreads(): ThreadEntry[] {
    const own = System.getInstance().scheduler.getAllThreadInfo()
        .map((t) => ({ tid: t.id, ownerPid: VIRTUAL_CURRENT_PROCESS_ID, basePri: t.priority }));
    return own.concat(getVirtualProcessManager().listThreadSnapshotEntries()
        .map(({ tid, ownerPid, basePri }) => ({ tid, ownerPid, basePri })));
}