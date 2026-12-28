import { HANDLE_FLAG_INHERIT, SystemResourceProvider } from "../../core/resources/system-resource-provider";
import type { GuestMemory } from "../guest";
import { struct } from "../struct";

export const SECURITY_ATTRIBUTES = struct({ nLength: "u32", lpSecurityDescriptor: "ptr", bInheritHandle: "u32" });

/** For a handle just created with a SECURITY_ATTRIBUTES. Like Wine, one that says it is shorter than it is stays unread. */
export function applyInheritance(memory: GuestMemory, handle: number, attributes: number): void {
    if (!handle || !attributes) return;
    const at = SECURITY_ATTRIBUTES[memory.pointerSize];
    if (memory.u32(attributes + at.nLength) >= at.size && memory.u32(attributes + at.bInheritHandle) !== 0) markInheritable(handle);
}

export function markInheritable(handle: number): void {
    SystemResourceProvider.getInstance().setHandleFlags(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
}
