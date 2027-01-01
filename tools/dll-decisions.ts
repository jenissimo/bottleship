/**
 * Which copy of a DLL the programs of a library get, of those DLLs that they ship and we have a module for.
 *
 *   bun tools/dll-decisions.ts <bundle.wgb | folder> [...]            a line for each decision, with its reason
 *   bun tools/dll-decisions.ts <bundle.wgb | folder> [...] --write    keeps them in dll-decisions.json
 *
 * tools/tests/dll-decisions.test.ts makes the decisions of that file again without the bundles. A rule, or a
 * function that is new in a module of ours, can move a game to another copy: then the test names the game.
 */
import { closeSync, openSync, readdirSync, readSync, fstatSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { isPeImage, parsePeImports } from "@bottleship/formats/pe";
import { ZipArchive } from "@bottleship/formats/zip";
import { normalizeDllBaseName, resolveThunkedDllAlias } from "../src/worker/core/dll-aliases";
import { crtRuntimeKind } from "../src/worker/core/crt-binding";
import { dllRule, loadsMods, WRAPPED_DLLS, type DllSettings } from "../src/worker/core/dll-policy";
import { readPeVersionString } from "../src/worker/core/pe-version";
import type { ImportFn } from "../src/worker/core/pe-import-binding";
import { LoaderBindings } from "./loader-bindings";
import { moduleExports, type ModuleExports } from "./module-exports";

export const DECISIONS_FILE = join(import.meta.dir, "dll-decisions.json");

export interface ShippedDll {
    copy: "own" | "ours";
    /** The file loads mods. */
    mods?: true;
    /** All that is imported of it, where coverage decides. An ordinal is a number. */
    imports?: (string | number)[];
}

export interface BundleDlls {
    settings?: DllSettings;
    /** The program is in the root of its drive. */
    inRoot?: true;
    dlls: Record<string, ShippedDll>;
}

export function decide(modules: ModuleExports, settings: DllSettings | undefined, dll: string, { mods, imports = [] }: Omit<ShippedDll, "copy">, inRoot = false) {
    const functions = imports.map((f): ImportFn => typeof f === "number" ? { ordinal: f } : { name: f });
    const { isThunked, why } = new LoaderBindings(modules, name => name === dll ? dll : undefined, settings, () => mods === true, inRoot).bind(`${dll}.dll`, functions);
    return { copy: isThunked ? "ours" as const : "own" as const, why };
}

const IMAGE = /\.(exe|dll|asi|ax|ocx|flt|m3d|u|game|dle)$/i, MOST_BYTES = 64 << 20;

async function shippedDlls(file: string, modules: ModuleExports): Promise<BundleDlls> {
    const fd = openSync(file, "r");
    try {
        const archive = new ZipArchive({ size: fstatSync(fd).size, readRange: async (start: number, end: number) => {
            const bytes = new Uint8Array(end - start);
            return bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, start));
        } } as ConstructorParameters<typeof ZipArchive>[0]);
        await archive.init();
        const { entrypoint = "", emulator = {} } = JSON.parse(new TextDecoder().decode(await archive.readEntry(archive.getEntry("manifest.json")!)));
        const settings: DllSettings = { dlls: emulator.dlls, appDirDlls: emulator.appDirDlls, disabledDlls: emulator.disabledDlls };
        const images = new Map<string, Map<string, Set<string | number>>>(), shipped = new Map<string, true | undefined>();
        for (const entry of archive.listEntries()) {
            if (!IMAGE.test(entry.name) || entry.size > MOST_BYTES) continue;
            const image = await archive.readEntry(entry);
            if (!isPeImage(image)) continue;
            const name = normalizeDllBaseName(entry.name).replace(/\.exe$/, "");
            if (/\.dll$/i.test(entry.name) && modules.declared.has(resolveThunkedDllAlias(name))) {
                const mods = WRAPPED_DLLS.includes(name) && loadsMods(readPeVersionString(image, "FileDescription"), readPeVersionString(image, "ProductName"));
                shipped.set(name, mods || shipped.get(name) || undefined);
            }
            try {
                for (const { dll, entries } of parsePeImports(image).dlls) {
                    const of = normalizeDllBaseName(dll), its = images.get(name) ?? new Map<string, Set<string | number>>(), all = its.get(of) ?? new Set();
                    images.set(name, its.set(of, all));
                    for (const { name, ordinal } of entries) all.add(name ?? ordinal!);
                }
            } catch { /* packed */ }
        }
        // The loader takes one C runtime for all that the program links with (crt-binding.ts), and looks at nothing else.
        const linked = new Set([normalizeDllBaseName(String(entrypoint)).replace(/\.exe$/, "")]);
        for (const image of linked) for (const dll of images.get(image)?.keys() ?? []) if (!crtRuntimeKind(dll)) linked.add(dll);
        const importsOf = (dll: string) => [...images].flatMap(([image, its]) =>
            crtRuntimeKind(dll) && !linked.has(image) ? [] : [...its.get(dll) ?? []]);
        const dlls: Record<string, ShippedDll> = {}, inRoot = !/[\\/]/.test(String(entrypoint).replace(/^rom[\\/]/, ""));
        for (const [dll, mods] of [...shipped].sort(([a], [b]) => a < b ? -1 : 1)) {
            const all = [...new Set(importsOf(dll))].sort((a, b) => String(a) < String(b) ? -1 : 1);
            const facts = { ...(mods && { mods }), ...(dllRule(dll, inRoot).use === "covered" && { imports: all }) };
            dlls[dll] = { copy: decide(modules, settings, dll, facts, inRoot).copy, ...facts };
        }
        return { ...(Object.values(settings).some(value => value !== undefined) && { settings }), ...(inRoot && { inRoot }), dlls };
    } finally {
        closeSync(fd);
    }
}

function* bundles(path: string): Generator<string> {
    if (!statSync(path).isDirectory()) return yield path;
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
        const inside = join(path, entry.name);
        if (entry.isDirectory()) yield* bundles(inside);
        else if (/\.wgb$/i.test(entry.name)) yield inside;
    }
}

if (import.meta.main) {
    const args = process.argv.slice(2), write = args.includes("--write"), paths = args.filter(arg => !arg.startsWith("--"));
    if (!paths.length) throw new Error("Usage: bun tools/dll-decisions.ts <bundle.wgb | folder> [...] [--write]");
    const modules = await moduleExports(), kept: Record<string, BundleDlls> = {};
    for (const file of paths.flatMap(path => [...bundles(resolve(path))])) {
        const game = basename(file).replace(/\.wgb$/i, "");
        try {
            const found = await shippedDlls(file, modules);
            if (Object.keys(found.dlls).length) kept[game] = found;
            for (const [dll, facts] of Object.entries(found.dlls)) console.log(`${game}: ${dll} ${facts.copy} (${decide(modules, found.settings, dll, facts, found.inRoot).why})`);
        } catch (error) {
            console.error(`${game}: ${error}`);
        }
    }
    if (write) writeFileSync(DECISIONS_FILE, "{\n" + Object.entries(kept).map(([game, facts]) => `${JSON.stringify(game)}: ${JSON.stringify(facts)}`).join(",\n") + "\n}\n");
    process.exit(0);
}
