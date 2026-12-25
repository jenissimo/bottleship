export type WwtMode = "fast" | "protected";

export function parseWwtMode(value: unknown): WwtMode | undefined {
    return value === "fast" || value === "protected" ? value : undefined;
}

export function resolveWwtMode(explicit: unknown, manifest: unknown, memory?: unknown,
    linkage?: unknown): WwtMode {
    return parseWwtMode(explicit)
        ?? (memory === "paged" || linkage === "page-local" ? "protected" : undefined)
        ?? parseWwtMode(manifest)
        ?? "fast";
}

/** How many processors the guest gets. The worker flag overrides the manifest. */
export function resolveWwtProcessors(mode: WwtMode, manifest: unknown): number {
    const wanted = (globalThis as { __guestProcessors?: unknown }).__guestProcessors ?? manifest;
    return mode === "fast" && wanted === 2 ? 2 : 1;
}
