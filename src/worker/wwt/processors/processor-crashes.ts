import { Logger, LogCategory } from "../../core/logger";
import { getContainerDir } from "../../runtime/filesystem/container-store";

declare const __BUILD_SHA__: string;

/** Container-root file. A cache: no part of a save. */
export const PROCESSOR_CRASHES_FILE = "processor-crashes.json";

/** With how many processors a game crashed in one build. Another build may have mended it. */
interface ProcessorCrashes {
    build: string;
    withTwo?: boolean;
    withOne?: boolean;
}

const thisBuild = () => typeof __BUILD_SHA__ === "string" ? __BUILD_SHA__ : "dev";

async function readCrashes(gameId: string): Promise<ProcessorCrashes> {
    const nothing = { build: thisBuild() };
    try {
        const file = await (await getContainerDir(gameId, false))?.getFileHandle(PROCESSOR_CRASHES_FILE);
        if (!file) return nothing;
        const crashes = JSON.parse(await (await file.getFile()).text()) as ProcessorCrashes;
        return crashes.build === nothing.build ? crashes : nothing;
    } catch {
        return nothing;
    }
}

/** Whether the game crashed with two processors and has not crashed with one since. */
export async function secondProcessorIsSuspect(gameId: string): Promise<boolean> {
    const { withTwo, withOne } = await readCrashes(gameId);
    return withTwo === true && withOne !== true;
}

/** Remembers a crash. True: the next start tries one processor. It tries two again once one did not help. */
export async function noteProcessorCrash(gameId: string, processors: number): Promise<boolean> {
    try {
        const crashes = await readCrashes(gameId);
        if (processors === 2) crashes.withTwo = true;
        else if (crashes.withTwo) crashes.withOne = true;
        else return false;
        const file = await (await getContainerDir(gameId, true))?.getFileHandle(PROCESSOR_CRASHES_FILE, { create: true });
        const writable = await file?.createWritable();
        await writable?.write(JSON.stringify(crashes));
        await writable?.close();
        return !!writable && !crashes.withOne;
    } catch (error) {
        Logger.warn(LogCategory.SYSTEM, `The crash with ${processors} guest processors was not remembered: ${error}`);
        return false;
    }
}
