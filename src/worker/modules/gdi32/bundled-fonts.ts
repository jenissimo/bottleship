import { Logger, LogCategory } from "../../core/logger";
import { invalidateTextExtentCache } from "./text-extent-cache";

interface BundledFace {
    readonly family: string;
    readonly file: string;
    readonly local: string;
    readonly weight: string;
    readonly style: string;
}

const FAMILIES = [
    ["Liberation Sans", "LiberationSans", "Arial"],
    ["Liberation Serif", "LiberationSerif", "Times New Roman"],
    ["Liberation Mono", "LiberationMono", "Courier New"],
] as const;

const STYLES = [
    ["Regular", "", "400", "normal"],
    ["Bold", " Bold", "700", "normal"],
    ["Italic", " Italic", "400", "italic"],
    ["BoldItalic", " Bold Italic", "700", "italic"],
] as const;

export const BUNDLED_FACES: readonly BundledFace[] = FAMILIES.flatMap(([family, file, windows]) =>
    STYLES.map(([suffix, localSuffix, weight, style]) => ({
        family, file: `${file}-${suffix}.ttf`, local: windows + localSuffix, weight, style,
    })));

const LOAD_LIMIT_MS = 5000;

// @transient(the bundled faces belong to the worker's FontFaceSet and are the same for every session)
let loading: Promise<number> | null = null;

function fontSet(): FontFaceSet | undefined {
    return typeof self === "undefined" ? undefined : (self as unknown as { fonts?: FontFaceSet }).fonts;
}

async function loadFace(face: BundledFace, base: string): Promise<boolean> {
    const url = new URL(`fonts/${face.file}`, base).href;
    try {
        const loaded = await new FontFace(face.family, `local("${face.local}"), url("${url}")`,
            { weight: face.weight, style: face.style }).load();
        fontSet()?.add(loaded);
        invalidateTextExtentCache();
        return true;
    } catch (error) {
        Logger.warn(LogCategory.GDI32, `Bundled font "${face.file}" is not available: ${String(error)}`);
        return false;
    }
}

export function loadBundledFonts(): Promise<number> {
    if (typeof FontFace === "undefined" || !fontSet() || !self.location) return Promise.resolve(0);
    const base = new URL(import.meta.env?.BASE_URL ?? "/", self.location.href).href;
    return loading ??= Promise.all(BUNDLED_FACES.map(face => loadFace(face, base)))
        .then(results => results.filter(Boolean).length);
}

export async function bundledFontsReady(limitMs = LOAD_LIMIT_MS): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<"late">(resolve => { timer = setTimeout(() => resolve("late"), limitMs); });
    const result = await Promise.race([loadBundledFonts(), limit]);
    clearTimeout(timer);
    if (result === "late") Logger.warn(LogCategory.GDI32, `Bundled fonts are still loading after ${limitMs} ms`);
}

export function resetBundledFontsForTests(): void {
    loading = null;
}
