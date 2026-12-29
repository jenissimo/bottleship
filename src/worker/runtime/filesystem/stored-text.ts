/**
 * Text that was stored for a program with a double-byte code page while its bytes were still read
 * as windows-1252: a Japanese file name was kept as a row of Western letters. Bundles that were
 * packed from an old installer carry such names as well.
 */
import { doubleBytePage } from '../../core/double-byte-page';
import { encodeAnsiString, getCodePageDecoder } from '../../core/emulator-config-manager';

export type StoredTextReader = (text: string) => string;

/** `storedTextReader` for paths with slashes as well, as a bundle has them. */
export function storedPathReader(codePage: number): StoredTextReader | null {
    const read = storedTextReader(codePage);
    return read && (path => path.includes('/') ? read(path.replaceAll('/', '\\')).replaceAll('\\', '/') : read(path));
}

/**
 * Reads stored text as the program meant it; text that was right all along stays. Null for a page
 * where nothing changed. Give it whole paths with backslashes, not their components: a backslash
 * can be the second byte of a character.
 */
export function storedTextReader(codePage: number): StoredTextReader | null {
    const page = doubleBytePage(codePage);
    if (!page) return null;
    return text => {
        if (!/[^\0-\x7f]/.test(text)) return text;
        const bytes = encodeAnsiString(text, 1252) as Uint8Array<ArrayBuffer>, western = getCodePageDecoder(1252).decode(bytes);
        for (let i = 0; i < text.length; i++) {
            // ISO 8859-1, which some archive readers use, differs in the C1 controls.
            if (text.charCodeAt(i) < 0x100) bytes[i] = text.charCodeAt(i);
            else if (text[i] !== western[i]) return text;
        }
        if (!page.isValid(bytes)) return text;
        const read = page.decode(bytes);
        // One sign such as a copyright mark is a half-width kana too, and no name is made of user-defined characters.
        const single = read.length === text.length && !/[^\0-\x7f]{2}/.test(text);
        return single || /[\ue000-\uf8ff]/.test(read) ? text : read;
    };
}
