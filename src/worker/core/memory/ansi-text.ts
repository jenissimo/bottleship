/**
 * Text in the active ANSI code page, read from guest bytes. The one decoder behind the CRT's
 * string readers and the API layer's: most guest strings are a few characters long, and there
 * the call into a TextDecoder costs more than the characters.
 */
import { asBufferSource } from '../../../dom-buffer';
import { doubleBytePage } from '../double-byte-page';
import { EmulatorConfig, encodeAnsiString, getCodePageDecoder, isSingleByteCodePage } from '../emulator-config-manager';
import { Mem } from './mem-accessor';

/** From this length on the native decoder is faster than the table. */
const TABLE_TEXT_LIMIT = 128;

// @transient(derived from the code page, which every call compares)
let tablePage = -1;
// @transient(derived from the code page, which every call compares)
let table: Uint16Array | null = null;

/** Byte -> UTF-16 unit for a single-byte page, null for a page whose characters take several bytes. */
function unitTable(codePage: number): Uint16Array | null {
    if (codePage !== tablePage) {
        table = null;
        if (isSingleByteCodePage(codePage)) {
            const units = getCodePageDecoder(codePage).decode(Uint8Array.from({ length: 256 }, (_, i) => i));
            table = Uint16Array.from({ length: 256 }, (_, i) => units.charCodeAt(i));
        }
        tablePage = codePage;
    }
    return table;
}

export function decodeAnsi(bytes: Uint8Array): string {
    const length = bytes.length;
    if (length === 0) return '';
    const codePage = EmulatorConfig.getInstance().ansiCodePage;
    const t = length < TABLE_TEXT_LIMIT ? unitTable(codePage) : null;
    return t ? textThrough(bytes, t) : getCodePageDecoder(codePage).decode(asBufferSource(bytes));
}

function textThrough(bytes: Uint8Array, t: Uint16Array): string {
    const length = bytes.length;
    let text = '', i = 0;
    for (; i + 8 <= length; i += 8) {
        text += String.fromCharCode(
            t[bytes[i]!]!, t[bytes[i + 1]!]!, t[bytes[i + 2]!]!, t[bytes[i + 3]!]!,
            t[bytes[i + 4]!]!, t[bytes[i + 5]!]!, t[bytes[i + 6]!]!, t[bytes[i + 7]!]!);
    }
    for (; i < length; i++) text += String.fromCharCode(t[bytes[i]!]!);
    return text;
}

/** The zero-terminated text at `ptr`, at most `limit` bytes of it. Unreadable memory ends it. */
export function readAnsi(ptr: number, limit: number): string {
    const bytes = readAnsiBytes(ptr, limit);
    return bytes ? decodeAnsi(bytes) : '';
}

/** The bytes of that text, null when there are none. */
export function readAnsiBytes(ptr: number, limit: number): Uint8Array | null {
    const end = Mem.cStringEnd(ptr, limit);
    return end > ptr ? Mem.readBytes(ptr, end - ptr) : null;
}

/**
 * As MultiByteToWideChar reads the bytes: what is no character of the page becomes its default one.
 * `decodeAnsi` keeps such bytes, so that the text can go back to the program as it came.
 */
export function convertFromAnsi(bytes: Uint8Array, codePage: number): string {
    return doubleBytePage(codePage)?.decode(bytes) ?? getCodePageDecoder(codePage).decode(asBufferSource(bytes));
}

/** How many of the first `limit` bytes are whole characters: a character that does not fit is left out. */
export function wholeAnsi(bytes: Uint8Array, limit: number, codePage = EmulatorConfig.getInstance().ansiCodePage): number {
    if (limit >= bytes.length) return bytes.length;
    if (limit <= 0) return 0;
    const page = doubleBytePage(codePage);
    if (page) return page.wholeCharacters(bytes, limit);
    if (codePage === 65001) while (limit > 0 && (bytes[limit]! & 0xC0) === 0x80) limit--;
    return limit;
}

/** The first characters of `text` that take at most `limit` bytes. */
export function encodeAnsiWithin(text: string, limit: number, codePage = EmulatorConfig.getInstance().ansiCodePage): Uint8Array {
    const bytes = encodeAnsiString(text, codePage);
    return bytes.subarray(0, wholeAnsi(bytes, limit, codePage));
}

/** `bytes` without the half of a character that a count of bytes can leave at the end. */
export function withoutHalf(bytes: Uint8Array, codePage = EmulatorConfig.getInstance().ansiCodePage): Uint8Array {
    return doubleBytePage(codePage)?.endsInHalf(bytes) ? bytes.subarray(0, -1) : bytes;
}

/** How many bytes each unit of decoded text takes; null when it is always one. */
export function ansiUnitSizes(text: string, codePage = EmulatorConfig.getInstance().ansiCodePage): number[] | null {
    const page = doubleBytePage(codePage);
    return page && Array.from({ length: text.length }, (_, i) => page.codes[text.charCodeAt(i)]! > 0xFF ? 2 : 1);
}

const BYTE_UNITS = Uint16Array.from({ length: 256 }, (_, i) => i);

/**
 * Byte text has one character per byte whatever the code page. The narrow functions of the C runtime
 * work on it: their widths and lengths count bytes, and text that they only copy keeps its bytes.
 */
export const bytesToText = (bytes: Uint8Array): string => textThrough(bytes, BYTE_UNITS);

export function textToBytes(text: string): Uint8Array {
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < bytes.length; i++) bytes[i] = text.charCodeAt(i);
    return bytes;
}

/** `readAnsi` for byte text. */
export function readByteText(ptr: number, limit: number): string {
    const bytes = readAnsiBytes(ptr, limit);
    return bytes ? bytesToText(bytes) : '';
}
