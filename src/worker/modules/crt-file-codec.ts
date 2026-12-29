/** Character conversion for text-mode wide stdio (fgetwc/fputwc).
 * The C locale maps bytes to wchar_t one-to-one rather than through the ANSI page;
 * other locales use the active page, and malformed or unrepresentable input is EILSEQ.
 */
import { getCodePageDecoder } from './codepage-utils';
import { doubleBytePage } from '../core/double-byte-page';
import { asBufferSource } from '../../dom-buffer';

export function crtFileCharBytes(first: number, codePage: number): number {
    if (codePage === 65001) {
        if (first < 0x80) return 1;
        if (first >= 0xc2 && first <= 0xdf) return 2;
        if (first >= 0xe0 && first <= 0xef) return 3;
        return 0; // wchar_t cannot represent a supplementary Unicode scalar
    }
    if (codePage === 1361) return (first >= 0x84 && first <= 0xd3) || (first >= 0xd8 && first <= 0xde) || (first >= 0xe0 && first <= 0xf9) ? 2 : 1;
    return doubleBytePage(codePage)?.isLead(first) ? 2 : 1;
}
export function decodeCrtFileChar(bytes: Uint8Array, codePage: number): number | null {
    if (codePage === 0) return bytes.length === 1 ? bytes[0] : null;
    if (codePage === 1361) return null; // Johab has no browser decoder; never substitute CP1252.
    const page = doubleBytePage(codePage);
    if (page) return page.isValid(bytes) ? page.decode(bytes).charCodeAt(0) : null;
    let s: string;
    try {
        s = (codePage === 65001 ? strictUtf8 : getCodePageDecoder(codePage)).decode(asBufferSource(bytes));
    } catch { return null; }
    if (s.length !== 1 || (s.charCodeAt(0) === 0xfffd && !(codePage === 65001 && bytes.length === 3 && bytes[0] === 0xef && bytes[1] === 0xbf && bytes[2] === 0xbd))) return null;
    return s.charCodeAt(0);
}
// @transient(a decoder without a stream state)
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const reversePages = new Map<number, Map<number, Uint8Array>>();
export function encodeCrtFileChar(ch: number, codePage: number): Uint8Array | null {
    if (codePage === 0) return ch <= 255 ? new Uint8Array([ch]) : null;
    if (codePage === 65001) return ch >= 0xd800 && ch <= 0xdfff ? null : new TextEncoder().encode(String.fromCharCode(ch));
    const page = doubleBytePage(codePage);
    if (page) {
        const text = String.fromCharCode(ch);
        return page.canEncode(text) ? page.encode(text) : null;
    }
    let table = reversePages.get(codePage);
    if (!table) {
        table = new Map();
        for (let byte = 0; byte < 256; byte++) {
            const bytes = Uint8Array.of(byte), decoded = decodeCrtFileChar(bytes, codePage);
            if (decoded !== null && !table.has(decoded)) table.set(decoded, bytes);
        }
        reversePages.set(codePage, table);
    }
    return table.get(ch) ?? null;
}
