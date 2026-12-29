/**
 * The character mappings of LCMapString: case, hiragana and katakana, half and full width.
 * Sort keys are not here; they are no text.
 */
import { caseTable } from '../../core/character-tables';

export const LCMAP_LOWERCASE = 0x100, LCMAP_UPPERCASE = 0x200, LCMAP_SORTKEY = 0x400, LCMAP_BYTEREV = 0x800;
export const LCMAP_HIRAGANA = 0x100000, LCMAP_KATAKANA = 0x200000, LCMAP_HALFWIDTH = 0x400000, LCMAP_FULLWIDTH = 0x800000;
export const LCMAP_LINGUISTIC_CASING = 0x1000000;

/** LCMAP_SIMPLIFIED_CHINESE and LCMAP_TRADITIONAL_CHINESE, which leave the text as it is here. */
const LCMAP_CHINESE = 0x6000000;
/** NORM_IGNORENONSPACE and NORM_IGNORESYMBOLS go alone. */
const NORM_ALONE = 0x6, LOCALE_USE_CP_ACP = 0x40000000;
const MAPPINGS = LCMAP_LOWERCASE | LCMAP_UPPERCASE | LCMAP_BYTEREV | LCMAP_HIRAGANA | LCMAP_KATAKANA | LCMAP_HALFWIDTH | LCMAP_FULLWIDTH | LCMAP_CHINESE;

/** A call without a mapping, or with two that exclude each other, fails. Both cases are allowed. */
export function areMapFlagsValid(flags: number): boolean {
    const has = (mask: number) => (flags & mask) === mask;
    flags &= ~LOCALE_USE_CP_ACP;
    if (flags && !(flags & ~NORM_ALONE)) return true;
    return (flags & MAPPINGS) !== 0 && !(flags & ~(MAPPINGS | LCMAP_LINGUISTIC_CASING))
        && !has(LCMAP_HIRAGANA | LCMAP_KATAKANA) && !has(LCMAP_HALFWIDTH | LCMAP_FULLWIDTH) && !has(LCMAP_CHINESE);
}

/** Letters that only LCMAP_LINGUISTIC_CASING changes, each followed by its other form. */
const LINGUISTIC_LOWER = '\u0130i\u01C5\u01C6\u01C8\u01C9\u01CB\u01CC\u01F2\u01F3\u03D2\u03C5\u03D3\u03CD\u03D4\u03CB\u03F4\u03B8\u1E9E\u00DF\u2126\u03C9\u212Ak\u212B\u00E5';
const LINGUISTIC_UPPER = '\u00B5\u039C\u0131I\u017FS\u01C5\u01C4\u01C8\u01C7\u01CB\u01CA\u01F2\u01F1\u0345\u0399\u03C2\u03A3\u03D0\u0392\u03D1\u0398\u03D5\u03A6\u03D6\u03A0\u03F0\u039A\u03F1\u03A1\u03F5\u0395\u1E9B\u1E60\u1FBE\u0399';

/** U+FF61 to U+FF9F in full width. */
const FULL_KANA = '。「」、・ヲァィゥェォャュョッーアイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワン\u3099\u309A';
/** Half-width Korean letters: first and last one, first full-width letter. */
const HALF_HANGUL = [[0xFFA0, 0xFFA0, 0x3164], [0xFFA1, 0xFFBE, 0x3131], [0xFFC2, 0xFFC7, 0x314F], [0xFFCA, 0xFFCF, 0x3155], [0xFFD2, 0xFFD7, 0x315B], [0xFFDA, 0xFFDC, 0x3161]] as const;
/** Signs with a half-width form in Latin 1 or elsewhere: half, full. */
const SIGNS = [[0x20, 0x3000], [0xA2, 0xFFE0], [0xA3, 0xFFE1], [0xA5, 0xFFE5], [0xA6, 0xFFE4], [0xAC, 0xFFE2], [0xAF, 0xFFE3], [0x20A9, 0xFFE6]] as const;
/** What has a half form, but is not the full form of it. */
const TO_HALF_ONLY = [[0x2018, 0x27], [0x2019, 0x27], [0x201C, 0x22], [0x201D, 0x22], [0x309B, 0xFF9E], [0x309C, 0xFF9F]] as const;
const TO_FULL_ONLY = [[0x309B, 0x3099], [0x309C, 0x309A]] as const;

// @transient(constant tables, built at the first use)
let toFull: Uint16Array | null = null;
// @transient(constant tables, built at the first use)
let toHalf: Uint16Array | null = null;

function buildWidths(): void {
    toFull = new Uint16Array(0x10000);
    toHalf = new Uint16Array(0x10000);
    const pair = (half: number, full: number) => { toFull![half] = full; toHalf![full] = half; };
    for (let unit = 0x21; unit <= 0x7E; unit++) if (unit !== 0x5C) pair(unit, unit + 0xFEE0);
    for (const [half, full] of SIGNS) pair(half, full);
    for (let i = 0; i < FULL_KANA.length; i++) pair(0xFF61 + i, FULL_KANA.charCodeAt(i));
    for (const [first, last, full] of HALF_HANGUL) for (let unit = first; unit <= last; unit++) pair(unit, full + unit - first);
    for (const [full, half] of TO_HALF_ONLY) toHalf[full] = half;
    for (const [half, full] of TO_FULL_ONLY) toFull[half] = full;
}

const isVoiceMark = (unit: number): boolean => unit === 0x3099 || unit === 0x309A;

/** To full width; a kana and the voice mark after it become one character. */
function widen(text: string): string {
    if (!toFull) buildWidths();
    let result = '';
    for (let i = 0; i < text.length; i++) {
        const unit = text.charCodeAt(i), full = String.fromCharCode(toFull![unit] || unit);
        const next = text.charCodeAt(i + 1), mark = i + 1 < text.length ? toFull![next] || next : 0;
        const joined = isVoiceMark(mark) ? (full + String.fromCharCode(mark)).normalize('NFC') : '';
        if (joined.length === 1) i++;
        result += joined.length === 1 ? joined : full;
    }
    return result;
}

/** To half width, where a voiced katakana is two characters unless hiragana is asked for. */
function narrow(text: string, split: boolean): string {
    if (!toHalf) buildWidths();
    let result = '';
    for (let i = 0; i < text.length; i++) {
        const unit = text.charCodeAt(i);
        const parts = split && unit > 0x30A0 && unit < 0x30FF ? text[i]!.normalize('NFD') : text[i]!;
        for (let j = 0; j < parts.length; j++) {
            const part = parts.charCodeAt(j);
            result += String.fromCharCode(toHalf![part] || part);
        }
    }
    return result;
}

/** U+3041 to U+3096 and the two iteration marks lie 0x60 before their katakana. */
function changeKana(text: string, katakana: boolean): string {
    const base = katakana ? 0x3041 : 0x30A1, distance = katakana ? 0x60 : -0x60;
    let result = '';
    for (let i = 0; i < text.length; i++) {
        const unit = text.charCodeAt(i), at = unit - base;
        result += String.fromCharCode((at >= 0 && at <= 0x55) || at === 0x5C || at === 0x5D ? unit + distance : unit);
    }
    return result;
}

/** `lcid` decides only about the dotless i of Turkish and Azerbaijani. */
export function mapCharacters(text: string, flags: number, lcid = 0): string {
    if (flags & LCMAP_FULLWIDTH) text = widen(text);
    if (flags & (LCMAP_HIRAGANA | LCMAP_KATAKANA)) text = changeKana(text, (flags & LCMAP_KATAKANA) !== 0);
    if (flags & LCMAP_HALFWIDTH) text = narrow(text, !(flags & LCMAP_HIRAGANA));
    if (flags & (LCMAP_LOWERCASE | LCMAP_UPPERCASE)) text = mapCase(text, flags, lcid);
    if (flags & LCMAP_BYTEREV) text = text.replace(/[^]/g, unit => String.fromCharCode(unit.charCodeAt(0) >> 8 | (unit.charCodeAt(0) & 0xFF) << 8));
    return text;
}

function mapCase(text: string, flags: number, lcid: number): string {
    const upper = (flags & LCMAP_UPPERCASE) !== 0, table = caseTable(upper);
    const linguistic = !(flags & LCMAP_LINGUISTIC_CASING) ? '' : upper ? LINGUISTIC_UPPER : LINGUISTIC_LOWER;
    const language = lcid & 0x3FF, dotless = linguistic !== '' && (language === 0x1F || language === 0x2C);
    let result = '';
    for (let i = 0; i < text.length; i++) {
        const unit = text.charCodeAt(i);
        if (dotless && unit === (upper ? 0x69 : 0x49)) { result += upper ? '\u0130' : '\u0131'; continue; }
        const at = linguistic && (unit > 0x7F) ? linguistic.indexOf(text[i]!) : -1;
        result += at >= 0 && at % 2 === 0 ? linguistic[at + 1]! : String.fromCharCode(table[unit]!);
    }
    return result;
}
