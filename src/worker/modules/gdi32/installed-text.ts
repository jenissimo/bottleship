import { hasInstalledFonts, installedFontAdvances } from './font-resource';
import { fontBaselineDrop, fontCorrections, measureTextMetricsCached, type TextMeasurer } from './text-extent-cache';

const MAX_CORRECTIONS = 8192;

export function installedAdvanceCorrections(ctx: TextMeasurer, face: () => string, emPx: number, text: string): number[] | null {
    if (!text || !(emPx > 0) || !hasInstalledFonts()) return null;
    const font = installedFontAdvances(face());
    if (!font) return null;
    const cache = fontCorrections(ctx);
    let out: number[] | null = null;
    for (let i = 0; i < text.length; i++) {
        const unit = text.charCodeAt(i);
        const glyph = font.glyphs[unit];
        if (!glyph) continue;
        let delta = cache.get(unit);
        if (delta === undefined) {
            const wanted = font.advances[Math.min(glyph, font.advances.length - 1)]! * emPx / font.upm;
            let actual = wanted;
            try { actual = ctx.measureText(text[i]!).width; } catch { actual = wanted; }
            delta = Math.abs(wanted - actual) > Math.max(0.5, emPx * 0.04) ? wanted - actual : 0;
            if (cache.size >= MAX_CORRECTIONS) cache.clear();
            cache.set(unit, delta);
        }
        if (delta) (out ??= new Array<number>(text.length).fill(0))[i] = delta;
    }
    return out;
}

export function exactTextWidth(ctx: TextMeasurer, text: string): number | undefined {
    try { return ctx.measureText(text).width; } catch { return undefined; }
}

export function correctionTotal(deltas: number[] | null): number {
    if (!deltas) return 0;
    let sum = 0;
    for (const d of deltas) sum += d;
    return sum;
}

export function installedTopShift(ctx: TextMeasurer, face: () => string): number {
    if (!hasInstalledFonts() || !installedFontAdvances(face())) return 0;
    const drop = fontBaselineDrop(ctx);
    if (drop === undefined) return 0;
    const { ascent } = measureTextMetricsCached(ctx, { ascent: Math.ceil(drop), descent: 0, aveWidth: 0, maxWidth: 0 });
    return Math.max(0, ascent - drop);
}
