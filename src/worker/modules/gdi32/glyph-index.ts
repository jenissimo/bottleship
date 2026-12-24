import { installedFontCoverage } from './font-resource';
import type { SfntCoverage } from './sfnt-coverage.mjs';

// @transient(inverse cmaps derived from the installed font coverage)
const unitsByCoverage = new WeakMap<SfntCoverage, Uint16Array>();

function unitsOf(coverage: SfntCoverage): Uint16Array {
    let units = unitsByCoverage.get(coverage);
    if (!units) {
        units = new Uint16Array(65536);
        for (let unit = 0xffff; unit > 0; unit--) if (coverage.glyphs[unit]) units[coverage.glyphs[unit]] = unit;
        unitsByCoverage.set(coverage, units);
    }
    return units;
}

export function glyphIndexForUnit(faceName: string, unit: number): number {
    const coverage = installedFontCoverage(faceName);
    return coverage ? coverage.glyphs[unit] : unit;
}

export function unitForGlyphIndex(faceName: string, glyph: number): number {
    const coverage = installedFontCoverage(faceName);
    return coverage ? unitsOf(coverage)[glyph] || 0xfffd : glyph;
}
