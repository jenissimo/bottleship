import { XBinaryFormatError, type XBinaryToken } from './x-binary';

const PUNCT: Record<string, number> = { '{':10, '}':11, '[':14, ']':15, '.':18, ',':19, ';':20 };
const WORDS: Record<string, number> = {
    TEMPLATE:31, WORD:40, DWORD:41, FLOAT:42, DOUBLE:43, CHAR:44, UCHAR:45,
    SWORD:46, SDWORD:47, VOID:48, STRING:49, LPSTR:49, UNICODE:50, CSTRING:51, ARRAY:52,
};
const TOKEN = /(?:\s|\/\/[^\r\n]*|#[^\r\n]*)+|<\s*([\da-f]{8})-([\da-f]{4})-([\da-f]{4})-([\da-f]{4})-([\da-f]{12})\s*>|[{}[\].,;]|\d+|[a-z_][\w-]*/iy;

export function isXText(bytes: Uint8Array): boolean {
    return /^xof \d{4}txt (0032|0064)$/.test(String.fromCharCode(...bytes.subarray(0, 16)));
}

export function readXTemplateText(bytes: Uint8Array): XBinaryToken[] {
    if (!isXText(bytes)) throw new XBinaryFormatError('not an uncompressed text x file');
    const source = new TextDecoder('windows-1252').decode(Uint8Array.from(bytes)).replace(/\0[\s\S]*$/, '');
    return tokenizeTemplates(source, 16, false).tokens;
}

export function tokenizeTemplates(source: string, start: number, single: boolean) {
    const tokens: XBinaryToken[] = [];
    let restriction = false;
    TOKEN.lastIndex = start;
    while (TOKEN.lastIndex < source.length) {
        const at = TOKEN.lastIndex, match = TOKEN.exec(source);
        if (!match) throw new XBinaryFormatError(`invalid template character at ${at}`);
        const text = match[0];
        if (match[1]) {
            if (!restriction) tokens.push({ kind: 'guid', value: guidBytes(match.slice(1, 6)) });
        } else if (Object.hasOwn(PUNCT, text)) {
            restriction = text === '[' || (restriction && text !== ']');
            tokens.push({ kind: 'punct', code: PUNCT[text] });
            if (single && text === '}') break;
        } else if (/^\d/.test(text)) {
            tokens.push({ kind: 'integer', value: Number(text) });
        } else if (/^[a-z_]/i.test(text)) {
            const code = Object.hasOwn(WORDS, text.toUpperCase()) ? WORDS[text.toUpperCase()] : 0;
            tokens.push(code ? { kind: 'punct', code } : { kind: 'name', value: text });
        }
    }
    return { tokens, end: TOKEN.lastIndex };
}

function guidBytes(parts: string[]): Uint8Array {
    const guid = new Uint8Array(16), view = new DataView(guid.buffer);
    view.setUint32(0, parseInt(parts[0], 16), true);
    view.setUint16(4, parseInt(parts[1], 16), true);
    view.setUint16(6, parseInt(parts[2], 16), true);
    const tail = parts[3] + parts[4];
    for (let i = 0; i < 8; i++) guid[8 + i] = parseInt(tail.slice(i * 2, i * 2 + 2), 16);
    return guid;
}
