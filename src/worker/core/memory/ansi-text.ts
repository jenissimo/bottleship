/**
 * Text in the active ANSI code page, read from guest bytes. The one decoder behind the CRT's
 * string readers and the API layer's: most guest strings are a few characters long, and there
 * the call into a TextDecoder costs more than the characters.
 */
import { asBufferSource } from '../../../dom-buffer';
import { EmulatorConfig, getCodePageDecoder, isSingleByteCodePage } from '../emulator-config-manager';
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
    if (!t) return getCodePageDecoder(codePage).decode(asBufferSource(bytes));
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
    const end = Mem.cStringEnd(ptr, limit);
    const bytes = end > ptr ? Mem.readBytes(ptr, end - ptr) : null;
    return bytes ? decodeAnsi(bytes) : '';
}
