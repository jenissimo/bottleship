import { expect, test } from "bun:test";
import { decide, DECISIONS_FILE, type BundleDlls } from "../dll-decisions";
import { moduleExports } from "../module-exports";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();
const modules = await moduleExports();

// If this fails, the games it names get another library than before. Is that what the change is for? Then run
// them, and write the file again: bun tools/dll-decisions.ts <library> --write
test("every game of the library gets the same copies of its DLLs as before", async () => {
    const library: Record<string, BundleDlls> = await Bun.file(DECISIONS_FILE).json(), moved: string[] = [];
    for (const [game, { settings, inRoot, dlls }] of Object.entries(library)) for (const [dll, facts] of Object.entries(dlls)) {
        const { copy, why } = decide(modules, settings, dll, facts, inRoot);
        if (copy !== facts.copy) moved.push(`${game}: ${dll} was ${facts.copy}, is ${copy} (${why})`);
    }
    expect(moved).toEqual([]);
    expect(Object.keys(library).length).toBeGreaterThan(50);
});
