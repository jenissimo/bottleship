/**
 * Which library an import descriptor binds to: our HLE module, or the real PE the game ships.
 *
 * Extracted from the import walk so the decision is one pure function with a test — the
 * binding it produces is invisible until the guest CALLS the slot, and a wrong answer there
 * surfaces as an illegal instruction or a silent zero return somewhere else entirely.
 */

import { resolveThunkedDllAlias } from './dll-aliases';
import { dllRule, type DllSetting } from './dll-policy';
import { deriveStackCleanupFromMangledName } from './thunking/msvc-mangling';
import type { CrtChoice } from './crt-binding';

export interface ImportFn { name?: string; ordinal?: number }

/** The decorated name of a C++ variable. A function's name ends in Z, its empty exception specification. */
export function isDecoratedVariable(name: string): boolean {
    return name.startsWith('?') && !name.endsWith('Z');
}

/**
 * An import nothing answers gets a trap: Windows starts the program when the DLL has the export,
 * so the program starts here too and ends under the name of the function it calls. A trap never
 * returns, so the unknown stack cleanup does not matter. A variable is read and not called, and
 * no trap catches that: there the load stops.
 */
export function trapsUnknownImport(f: ImportFn, aliased: boolean): boolean {
    return aliased || f.name === undefined || !isDecoratedVariable(f.name);
}

/** What the API registry knows about one export of the thunked module. */
export interface ExportFacts {
    callingConvention?: string;
    argCount?: number;
    stackCleanupBytes?: number;
    isDataExport?: boolean;
}

export interface ImportBindingDeps {
    /** Is there an HLE module under this (alias-resolved) name? */
    hasThunkedModule(name: string): boolean;
    /** The real file's stored path, or null. Probed under the name the IMAGE asked for. */
    findDllPath(name: string): string | null;
    /** What the bundle asks for under the raw import name. */
    setting(dllNameRaw: string): DllSetting | undefined;
    /** Is the program in the root of a drive? */
    isInRoot?(): boolean;
    /** Has the program loaded a file of its own under this name, from whatever folder? */
    isLoaded?(dllNameRaw: string): boolean;
    /** Is the program's file one that loads mods? */
    loadsMods?(dllNameRaw: string): boolean;
    /** Would that path resolve to our own synthetic system directory rather than the game's? */
    isUnderSystemDirectory(path: string): boolean;
    exportFacts(thunkedName: string, f: ImportFn): ExportFacts;
    /**
     * The process-wide C runtime decision for a CRT import name (crt-binding.ts), or undefined
     * when none applies. When set it replaces the per-module coverage rule for that name.
     */
    processCrtChoice?(dllNameRaw: string): CrtChoice | undefined;
    log(message: string): void;
    warn(message: string): void;
}

export interface ImportBinding {
    /** The name to bind under: the alias target while thunked, else the name the image asked for. */
    dllName: string;
    aliasTarget: string | null;
    isThunked: boolean;
    /** Why it is this one. */
    why: string;
}

/**
 * Can the thunked module answer this import at all?
 *
 * A derivable MSVC-mangled name buys stack discipline, not an implementation. That is enough
 * for a module that IS the DLL — the OUT trap then reports one unimplemented export — but not
 * for an ALIAS standing in for a file the app ships: there the absence of a registry entry is
 * the absence of the library, and binding it anyway hands the guest a trap stub or a zero.
 */
function coversImport(thunkedName: string, f: ImportFn, aliased: boolean, deps: Pick<ImportBindingDeps, 'exportFacts'>): boolean {
    const facts = deps.exportFacts(thunkedName, f);
    if (f.name === undefined) {
        return f.ordinal === undefined || facts.argCount !== undefined;
    }
    if (facts.callingConvention && facts.callingConvention !== 'stdcall') return true;
    if (facts.isDataExport) return true;
    if (facts.argCount !== undefined || facts.stackCleanupBytes !== undefined) return true;
    return !aliased && deriveStackCleanupFromMangledName(f.name) !== undefined;
}

/**
 * The imports the HLE module standing for this DLL cannot answer, whether or not a real file
 * exists — what the per-process CRT decision warns about when there is nothing to fall back on.
 * Empty for names with no HLE module and for the DLLs that are HLE-only by policy.
 */
export function uncoveredHleImports(
    dllNameRaw: string,
    functions: readonly ImportFn[],
    deps: Pick<ImportBindingDeps, 'hasThunkedModule' | 'exportFacts'>,
): ImportFn[] {
    const before = dllNameRaw.toLowerCase().replace(/\.dll$/i, '');
    const name = resolveThunkedDllAlias(before);
    if (!deps.hasThunkedModule(name) || dllRule(name).use === 'ours') return [];
    return functions.filter(f => !coversImport(name, f, name !== before, deps));
}

export function resolveImportBinding(
    dllNameRaw: string,
    functions: readonly ImportFn[],
    deps: ImportBindingDeps,
): ImportBinding {
    const dllNameBeforeAlias = dllNameRaw.toLowerCase().replace(/\.dll$/i, '');
    const dllName = resolveThunkedDllAlias(dllNameBeforeAlias);
    const aliasTarget = dllName !== dllNameBeforeAlias ? dllName : null;
    if (aliasTarget) {
        deps.log(`[PE] DLL alias: ${dllNameRaw} → ${aliasTarget} (using thunked implementation)`);
    }

    const ours = (why: string): ImportBinding => ({ dllName, aliasTarget, isThunked: true, why });
    // Under the name the image asked for: an alias would look for another file.
    const own = (why: string): ImportBinding => {
        deps.log(`[PE] ${dllNameRaw} -> the program's own ${shippedPath} (${why})`);
        return { dllName: dllNameBeforeAlias, aliasTarget: null, isThunked: false, why };
    };
    if (!deps.hasThunkedModule(dllName)) {
        if (aliasTarget && deps.findDllPath(dllNameBeforeAlias) !== null) {
            return { dllName: dllNameBeforeAlias, aliasTarget: null, isThunked: false, why: 'the original library is available' };
        }
        return { dllName, aliasTarget, isThunked: false, why: 'we have no module' };
    }
    const shippedPath = deps.findDllPath(dllNameBeforeAlias);
    // As on Windows. The search order alone does not find what came by a full path.
    if (deps.isLoaded?.(dllNameRaw)) return own('it is loaded already');
    if (shippedPath === null) return ours('the program ships none');

    // A rule or a setting is about the program's file. A copy in the system directory can be our own presence there.
    const beside = !deps.isUnderSystemDirectory(shippedPath), setting = deps.setting(dllNameRaw);
    if (setting === 'own' && beside) return own('asked for by the bundle');
    if (setting === 'ours') return ours('asked for by the bundle');
    if (beside && deps.loadsMods?.(dllNameRaw)) return own('it loads mods');
    const rule = dllRule(dllNameRaw, deps.isInRoot?.());
    if (rule.use === 'ours') return ours(rule.why);

    const uncovered = functions.filter(f => !coversImport(dllName, f, aliasTarget !== null, deps));
    const names = `${uncovered.slice(0, 5).map(f => f.name ?? `ord_${f.ordinal}`).join(', ')}${uncovered.length > 5 ? ', …' : ''}`;
    const lacks = `our module lacks ${uncovered.length} of ${functions.length} imports: ${names}`;
    // One C runtime per process (crt-binding.ts): two importers must not end up on two of them.
    const processChoice = deps.processCrtChoice?.(dllNameRaw);
    if (processChoice === 'native') return own('the C runtime of the process');
    if (processChoice === 'hle') {
        if (uncovered.length > 0) deps.warn(`[PE] ${dllNameRaw}: ${lacks}, but the process binds this CRT to HLE`);
        return ours('the C runtime of the process');
    }
    if (rule.use === 'own' && beside) return own(rule.why);
    if (uncovered.length === 0) return ours(rule.why);
    deps.warn(`[PE] ${dllNameRaw}: ${lacks}`);
    return own(lacks);
}

const CRT_DLL = /^(msvcrt(d|20|40)?|msvcr\d+d?|ucrtbased?|crtdll|api-ms-win-crt-[a-z0-9-]+)$/;

export function bindTimeCallingConvention(dll: string, known: string | undefined, argCount: number | undefined): string | undefined {
    if (known !== undefined || argCount !== undefined) return known;
    return CRT_DLL.test(dll.toLowerCase().replace(/\.dll$/, '')) ? 'cdecl' : undefined;
}
