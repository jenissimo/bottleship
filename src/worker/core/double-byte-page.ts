/**
 * The double-byte ANSI pages of Windows (932, 936, 949, 950) as tables: character code to UTF-16
 * unit and back. The pairs come from the browser's decoder of the matching web encoding, in one
 * call per page; what Windows maps otherwise is listed here, so the tables depend neither on the
 * browser nor on its version of an encoding.
 */
/** An inclusive range of character codes. */
type Codes = readonly [first: number, last: number];

interface PageRules {
    encoding: string;
    /** Lead byte ranges, as GetCPInfo reports them. */
    leads: readonly Codes[];
    /** The unit an undefined pair and a lead byte without a trail byte decode to. */
    defaultUnit: number;
    /** Bytes above 0x7F that are characters by themselves: first and last byte, first unit. */
    singles: readonly (readonly [first: number, last: number, unit: number])[];
    /** Codes of the user-defined characters: they take the units from U+E000 (or `privateUnit`) in this order. */
    privateUse?: readonly Codes[];
    privateUnit?: number;
    /** Trail bytes of the rows in `privateUse`. */
    trails?: readonly Codes[];
    /** Pairs that Windows maps to another unit than the web encoding; 0 for a pair it does not know. */
    changed?: readonly (readonly [first: number, last: number, unit: number])[];
    /** Second codes of a character: they decode, but the character is never encoded to them. */
    decodeOnly?: readonly Codes[];
}

const RULES: Readonly<Record<number, PageRules>> = {
    932: {
        encoding: 'shift_jis', defaultUnit: 0x30FB, leads: [[0x81, 0x9F], [0xE0, 0xFC]],
        singles: [[0x80, 0x80, 0x80], [0xA0, 0xA0, 0xF8F0], [0xA1, 0xDF, 0xFF61], [0xFD, 0xFF, 0xF8F1]],
        // NEC's selection of the IBM extensions.
        decodeOnly: [[0xED40, 0xEEFC]],
    },
    936: {
        encoding: 'gbk', defaultUnit: 0x3F, leads: [[0x81, 0xFE]],
        singles: [[0x80, 0x80, 0x20AC], [0xFF, 0xFF, 0xF8F5]],
        // Positions that later editions of GB 18030 gave to characters of Unicode.
        privateUnit: 0xE766, trails: [[0x40, 0x7E], [0x80, 0xFE]],
        privateUse: [
            [0xA2AB, 0xA2B0], [0xA2E3, 0xA2E4], [0xA2EF, 0xA2F0], [0xA2FD, 0xA2FE], [0xA4F4, 0xA4FE], [0xA5F7, 0xA5FE],
            [0xA6B9, 0xA6C0], [0xA6D9, 0xA6DF], [0xA6EC, 0xA6ED], [0xA6F3, 0xA6F3], [0xA6F6, 0xA6FE], [0xA7C2, 0xA7D0],
            [0xA7F2, 0xA7FE], [0xA896, 0xA8A0], [0xA8BC, 0xA8BC], [0xA8BF, 0xA8BF], [0xA8C1, 0xA8C4], [0xA8EA, 0xA8FE],
            [0xA958, 0xA958], [0xA95B, 0xA95B], [0xA95D, 0xA95F], [0xA989, 0xA995], [0xA997, 0xA9A3], [0xA9F0, 0xA9FE],
            [0xD7FA, 0xD7FE], [0xFE50, 0xFEA0],
        ],
        changed: [[0xA3A0, 0xA3A0, 0xE5E5]],
    },
    949: {
        encoding: 'euc-kr', defaultUnit: 0x3F, leads: [[0x81, 0xFE]],
        singles: [[0x80, 0x80, 0x80], [0xFF, 0xFF, 0xF8F7]],
        trails: [[0xA1, 0xFE]], privateUse: [[0xC9A1, 0xC9FE], [0xFEA1, 0xFEFE]],
    },
    950: {
        encoding: 'big5', defaultUnit: 0x3F, leads: [[0x81, 0xFE]],
        singles: [[0x80, 0x80, 0x80], [0xFF, 0xFF, 0xF8F8]],
        // The web encoding has the characters of Hong Kong here.
        trails: [[0x40, 0x7E], [0xA1, 0xFE]],
        privateUse: [[0xFA40, 0xFEFE], [0x8E40, 0xA0FE], [0x8140, 0x8DFE], [0xC6A1, 0xC8FE]],
        changed: [[0xA3C0, 0xA3E0, 0], [0xF9FE, 0xF9FE, 0x2593]],
        decodeOnly: [[0xA2A4, 0xA2A7], [0xA2CC, 0xA2CC], [0xA2CE, 0xA2CE]],
    },
};

const FIRST_TRAIL = 0x40, LAST_TRAIL = 0xFE, SEPARATOR = 0x0A, REPLACEMENT = 0xFFFD;
/** Where Windows puts the single bytes that are no character; MB_ERR_INVALID_CHARS refuses them. */
const FIRST_UNDEFINED = 0xF8F0, LAST_UNDEFINED = 0xF8FF;
const inRanges = (value: number, ranges: readonly Codes[]) => ranges.some(([first, last]) => value >= first && value <= last);

/**
 * In text that goes back to the guest, a byte that is no character stands as this unit plus the
 * byte: programs copy and join strings by bytes, half a character at a time as well. No text has
 * such a unit on its own.
 */
const RAW_BYTE = 0xDC00;
const isRawByte = (text: string, at: number, unit: number): boolean =>
    unit >= RAW_BYTE + 0x80 && unit <= RAW_BYTE + 0xFF && (text.charCodeAt(at - 1) & 0xFC00) !== 0xD800;

export class DoubleBytePage {
    /** Character code (a byte, or lead byte << 8 | trail byte) to its unit; 0 for a code that is no character. */
    readonly units = new Uint16Array(0x10000);
    /** Unit to its character code; 0 for a unit the page does not have. */
    readonly codes = new Uint16Array(0x10000);
    readonly leadRanges: readonly Codes[];
    readonly defaultUnit: number;
    private readonly leads = new Uint8Array(256);

    constructor(rules: PageRules) {
        const { units, codes, leads } = this;
        this.leadRanges = rules.leads;
        this.defaultUnit = rules.defaultUnit;
        for (let byte = 0; byte < 256; byte++) {
            if (byte < 0x80) units[byte] = byte;
            leads[byte] = inRanges(byte, rules.leads) ? 1 : 0;
        }
        for (const [first, last, unit] of rules.singles) for (let byte = first; byte <= last; byte++) units[byte] = unit + byte - first;

        // Every pair in one text. The separator is no trail byte of any of the encodings, so it
        // also ends what an undefined pair leaves behind.
        const pairs: number[] = [];
        for (let lead = 0; lead < 256; lead++) {
            if (leads[lead]) for (let trail = FIRST_TRAIL; trail <= LAST_TRAIL; trail++) pairs.push(lead, trail, SEPARATOR);
        }
        const text = new TextDecoder(rules.encoding).decode(Uint8Array.from(pairs));
        for (let pair = 0, at = 0; pair < pairs.length; pair += 3) {
            const end = text.indexOf('\n', at);
            const unit = text.charCodeAt(at);
            if (end === at + 1 && unit !== REPLACEMENT) units[pairs[pair]! << 8 | pairs[pair + 1]!] = unit;
            at = end + 1;
        }

        let unit = rules.privateUnit ?? 0xE000;
        for (const [first, last] of rules.privateUse ?? []) {
            for (let code = first; code <= last; code++) if (inRanges(code & 0xFF, rules.trails!)) units[code] = unit++;
        }
        for (const [first, last, changed] of rules.changed ?? []) for (let code = first; code <= last; code++) units[code] = changed && changed + code - first;

        // Downwards, so that the lowest code of a character with several of them stays.
        for (let code = 0xFFFF; code > 0; code--) {
            if (units[code] && !inRanges(code, rules.decodeOnly ?? [])) codes[units[code]!] = code;
        }
    }

    isLead(byte: number): boolean {
        return this.leads[byte] === 1;
    }

    /** As MultiByteToWideChar does it, or with `raw` so that `encode` can give all bytes back. */
    decode(bytes: Uint8Array, raw = false): string {
        const { units, leads, defaultUnit } = this, out = new Uint16Array(bytes.length);
        let length = 0;
        for (let i = 0; i < bytes.length; i++) {
            const byte = bytes[i]!;
            if (!leads[byte]) { out[length++] = units[byte]!; continue; }
            // A lead byte takes the byte after it along, character or not, but never a NUL.
            const trail = bytes[i + 1] ?? 0, unit = trail && units[byte << 8 | trail]!;
            if (unit || (trail && !raw)) i++;
            out[length++] = unit || (raw ? RAW_BYTE + byte : defaultUnit);
        }
        let text = '';
        for (let at = 0; at < length; at += 4096) {
            text += String.fromCharCode.apply(null, out.subarray(at, Math.min(at + 4096, length)) as unknown as number[]);
        }
        return text;
    }

    /** Are all of `bytes` characters of the page (MB_ERR_INVALID_CHARS)? */
    isValid(bytes: Uint8Array): boolean {
        const { units, leads } = this;
        for (let i = 0; i < bytes.length; i++) {
            const byte = bytes[i]!;
            if (leads[byte]) {
                if (!units[byte << 8 | (bytes[++i] ?? 0)]) return false;
            } else if (units[byte]! >= FIRST_UNDEFINED && units[byte]! <= LAST_UNDEFINED) return false;
        }
        return true;
    }

    /** The bytes of `text`; a unit that the page does not have becomes the character code `fallback`. */
    encode(text: string, fallback = 0x3F, raw = false): Uint8Array {
        const codes = this.codes, length = text.length, bytes = new Uint8Array(length * 2);
        let size = 0;
        for (let i = 0; i < length; i++) {
            const unit = text.charCodeAt(i);
            const code = codes[unit] || (unit && (raw && isRawByte(text, i, unit) ? unit - RAW_BYTE : fallback));
            if (code > 0xFF) bytes[size++] = code >> 8;
            bytes[size++] = code;
        }
        return bytes.slice(0, size);
    }

    canEncode(text: string): boolean {
        for (let i = 0; i < text.length; i++) {
            const unit = text.charCodeAt(i);
            if (unit && !this.codes[unit]) return false;
        }
        return true;
    }

    /** Is the last byte a lead byte whose trail byte is missing? */
    endsInHalf(bytes: Uint8Array): boolean {
        let at = 0;
        while (at < bytes.length) at += this.leads[bytes[at]!] ? 2 : 1;
        return at > bytes.length;
    }

    /** How many of the first `limit` bytes are whole characters. */
    wholeCharacters(bytes: Uint8Array, limit: number): number {
        if (limit >= bytes.length) return bytes.length;
        let at = 0;
        for (let next = 0; next <= limit; next += this.leads[bytes[at]!] ? 2 : 1) at = next;
        return at;
    }
}

// @transient(constant tables, built when a program first uses the page)
const pages = new Map<number, DoubleBytePage>();

/** The tables of `codePage`, or null when it is not one of the four double-byte pages. */
export function doubleBytePage(codePage: number): DoubleBytePage | null {
    const rules = RULES[codePage];
    if (!rules) return null;
    let page = pages.get(codePage);
    if (!page) pages.set(codePage, page = new DoubleBytePage(rules));
    return page;
}
