export type WwtMode = "fast" | "protected";

export function parseWwtMode(value: unknown): WwtMode | undefined {
    return value === "fast" || value === "protected" ? value : undefined;
}

/** The mode that the page or the bundle asks for. Nobody asking leaves it to the program (program-mode.ts). */
export function requestedWwtMode(explicit: unknown, manifest: unknown, memory?: unknown,
    linkage?: unknown): WwtMode | undefined {
    return parseWwtMode(explicit)
        ?? (memory === "paged" || linkage === "page-local" ? "protected" : undefined)
        ?? parseWwtMode(manifest);
}
