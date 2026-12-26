import { Logger, LogCategory } from "../../core/logger";
import type { WwtMode } from "../mode";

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

/** How many processors the guest gets. The worker flag overrides the manifest and the look at the host. */
export async function resolveWwtProcessors(mode: WwtMode, manifest: unknown, keepsOrder = hostKeepsX86Order): Promise<number> {
    const flag = (globalThis as { __guestProcessors?: unknown }).__guestProcessors;
    if (mode !== "fast" || (flag ?? manifest) !== 2) return 1;
    if (flag === 2 || await keepsOrder()) return 2;
    Logger.warn(LogCategory.SYSTEM, "One guest processor: this browser or its processor does not keep the order of memory accesses that x86 programs rely on");
    return 1;
}
