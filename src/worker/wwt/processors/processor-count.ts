import { predatesTwoProcessors } from "@bottleship/formats/pe";
import { Logger, LogCategory } from "../../core/logger";
import type { WwtMode } from "../mode";
import { secondProcessorIsSuspect } from "./processor-crashes";

type HostNavigator = { userAgentData?: { getHighEntropyValues?(hints: string[]): Promise<{ architecture?: string }> } };

/**
 * Whether threads in two workers see each other's stores in the order that x86 programs rely on.
 * Translated code makes plain WebAssembly accesses, which promise nothing: an ARM processor reorders
 * them, and Safari's compiler merges and moves loads on any processor. V8 on x86 keeps the order, and
 * only browsers with V8 tell the architecture.
 */
export async function hostKeepsX86Order(navigator = globalThis.navigator as HostNavigator | undefined): Promise<boolean> {
    try {
        return (await navigator?.userAgentData?.getHighEntropyValues?.(["architecture"]))?.architecture === "x86";
    } catch {
        return false;
    }
}

/** The guest's two, the drawing worker, the sound and the browser itself are busy at once: with fewer
 *  processors in the host a second one for the guest takes its time from them. */
const FEWEST_HOST_PROCESSORS = 6;

const flagged = () => (globalThis as { __guestProcessors?: unknown }).__guestProcessors ?? undefined;

/** Whether neither the bundle nor the worker flag says how many processors the guest gets. */
export function processorsAreLeftToHost(manifest: unknown): boolean {
    return flagged() === undefined && manifest !== 1 && manifest !== 2;
}

/** What the number depends on besides the bundle. */
export interface ProcessorConditions {
    keepsX86Order(): Promise<boolean>;
    /** Processors of the host, as the browser reports them: may be missing. */
    hostProcessors: unknown;
    /** The game crashed with two processors, and not with one. */
    isSuspect(gameId: string): Promise<boolean>;
}

const conditionsHere = (): ProcessorConditions => ({
    keepsX86Order: hostKeepsX86Order,
    hostProcessors: globalThis.navigator?.hardwareConcurrency,
    isSuspect: secondProcessorIsSuspect,
});

/** What the default goes by: the image that the process starts with, and whose crashes count. */
export interface ProcessorGame {
    id?: string;
    program?: Uint8Array;
}

/**
 * How many processors the guest gets: two, unless the bundle says one, the host is too small for them,
 * the program is older than PCs with two or the game crashed with them. Nobody could try an older one
 * with two, and races between its threads that hardly ever happened on one processor do there. A bundle
 * that asks for two gets them all the same, on a small host as well: a game with two busy threads gains
 * from them with four processors, also if those are two cores. The worker flag overrides everything but
 * the mode.
 */
export async function resolveWwtProcessors(mode: WwtMode, manifest: unknown, { id, program }: ProcessorGame = {}, conditions = conditionsHere()): Promise<number> {
    const flag = flagged();
    if (mode !== "fast") return 1;
    if (flag !== undefined) return flag === 2 ? 2 : 1;
    if (manifest === 1) return 1;
    if (manifest !== 2) {
        const { hostProcessors } = conditions;
        if (typeof hostProcessors !== "number" || hostProcessors < FEWEST_HOST_PROCESSORS) return 1;
        if (program && predatesTwoProcessors(program)) return 1;
        if (id !== undefined && await conditions.isSuspect(id)) {
            Logger.warn(LogCategory.SYSTEM, "One guest processor: the game crashed with two");
            return 1;
        }
    }
    if (await conditions.keepsX86Order()) return 2;
    if (manifest === 2) Logger.warn(LogCategory.SYSTEM, "One guest processor: this browser or its processor does not keep the order of memory accesses that x86 programs rely on");
    return 1;
}
