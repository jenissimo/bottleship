/**
 * Windows → bundled-font name mapping for GDI text rendering. Maps common
 * Windows face names games request to the metric-compatible Liberation fonts
 * we ship (WINDOWS_FONT_MAP), unless the face itself is installed.
 */
import { isInstalledFontName } from './font-resource';

const WINDOWS_FONT_MAP: Readonly<Record<string, string>> = {
    'arial':                'Liberation Sans',
    'helvetica':            'Liberation Sans',
    'ms sans serif':        'Liberation Sans',
    'microsoft sans serif': 'Liberation Sans',
    // "Using MS Shell Dlg and MS Shell Dlg 2" (Win32 docs): the dialog aliases are
    // font substitutes, MS Shell Dlg for Microsoft Sans Serif (MS Shell Dlg 2 is
    // documented as Tahoma; we keep both on Sans Serif metrics). Keeping the
    // alias unresolved lets Canvas choose a platform UI font (often Segoe UI),
    // whose heavier stems and wider metrics do not match classic Win32 dialogs.
    'ms shell dlg':         'Microsoft Sans Serif',
    'ms shell dlg 2':       'Microsoft Sans Serif',
    'tahoma':               'Liberation Sans',
    'verdana':              'Liberation Sans',
    'courier new':          'Liberation Mono',
    'courier':              'Liberation Mono',
    'times new roman':      'Liberation Serif',
    'times':                'Liberation Serif',
    'comic sans ms':        'Liberation Sans',
    'impact':               'Liberation Sans',
};

/** Map a requested Windows face name to a bundled font; installed and unknown names pass through. */
export function resolveWindowsFontName(faceName: string): string {
    if (!faceName) return 'Liberation Sans';
    if (isInstalledFontName(faceName)) return faceName;
    const mapped = WINDOWS_FONT_MAP[faceName.toLowerCase()];
    return mapped ?? faceName;
}

/** Preserve pitch and serifs when a mapped or installed face is unavailable to Canvas. */
export function canvasFontFamily(faceName: string): string {
    const name = faceName.toLowerCase();
    if (name === 'courier' || name === 'courier new' || name === 'liberation mono') return `"${faceName}", monospace`;
    if (name === 'times' || name === 'times new roman' || name === 'liberation serif') return `"${faceName}", serif`;
    if (name === 'microsoft sans serif') return `"${faceName}", "Liberation Sans", sans-serif`;
    return `"${faceName}", sans-serif`;
}

/** Realised families; the dialog-manager substitution names are not physical families. */
export function bundledFontFamilies(): string[] {
    return [...new Set([
        ...Object.keys(WINDOWS_FONT_MAP).filter(name => !name.startsWith('ms shell dlg')),
        ...Object.values(WINDOWS_FONT_MAP),
    ])];
}
