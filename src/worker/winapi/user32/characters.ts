/** Case, class and OEM form of characters. The A functions read their text in the ANSI page of the program. */
import { C1_ALPHA, C1_DIGIT, C1_LOWER, C1_UPPER, C3_HIRAGANA, C3_KATAKANA, caseTable, changeCase, typeTable } from "../../core/character-tables";
import { doubleBytePage } from "../../core/double-byte-page";
import { EmulatorConfig, encodeAnsiString, isSingleByteCodePage } from "../../core/emulator-config-manager";
import { convertFromAnsi } from "../../core/memory/ansi-text";
import { ansiAndWide, type Guest, type GuestMemory, type SharedExports } from "../guest";

const ansiPage = (): number => EmulatorConfig.getInstance().ansiCodePage;

/** Up to here an argument is a character and not the address of a text. */
const LAST_CHARACTER = 0xffff;
/** CharToOem writes it for a character that the OEM page does not have. */
const NOT_IN_OEM = 0x5f;

// @transient(derived from the code page, which every call compares)
let bytesPage = -1;
// @transient(derived from the code page, which every call compares)
let bytesOf: [lower: Uint8Array | null, upper: Uint8Array | null] = [null, null];

/** Byte to byte for a page of single bytes. A page with longer characters has it for the bytes that are characters. */
function byteTable(upper: boolean): Uint8Array {
    const page = ansiPage(), index = upper ? 1 : 0;
    if (page !== bytesPage) {
        bytesPage = page;
        bytesOf = [null, null];
    }
    return bytesOf[index] ??= Uint8Array.from({ length: 256 }, (_, byte) => {
        if (byte < 0x80) return caseTable(upper)[byte]!;
        if (doubleBytePage(page)?.isLead(byte)) return 0;
        const changed = encodeAnsiString(changeCase(convertFromAnsi(Uint8Array.of(byte), page), upper), page);
        return changed.length === 1 ? changed[0]! : byte;
    });
}

/** Windows converts the bytes to UTF-16 and back. Half a character at the end becomes a zero. */
function changeBytes(bytes: Uint8Array, upper: boolean): Uint8Array {
    const page = ansiPage(), half = doubleBytePage(page)?.endsInHalf(bytes) === true;
    const text = convertFromAnsi(half ? bytes.subarray(0, -1) : bytes, page) + (half ? "\0" : "");
    return encodeAnsiString(changeCase(text, upper), page);
}

const viewOf = (memory: GuestMemory, address: number, size: number): Uint8Array => {
    const all = memory.data();
    return new Uint8Array(all.buffer, all.byteOffset + address, size);
};

/** Changes `count` characters in place and returns how many there are afterwards. */
function change({ memory }: Guest, address: number, count: number, upper: boolean, wide: boolean): number {
    const size = wide ? 2 * count : count;
    if (size === 0 || !memory.usable(address, size)) return 0;
    if (wide) {
        const data = memory.data(), table = caseTable(upper);
        for (let at = address; at < address + size; at += 2) data.setUint16(at, table[data.getUint16(at, true)]!, true);
        return count;
    }
    const bytes = viewOf(memory, address, size);
    if (isSingleByteCodePage(ansiPage())) {
        const table = byteTable(upper);
        for (let i = 0; i < size; ++i) bytes[i] = table[bytes[i]!]!;
        return count;
    }
    const changed = changeBytes(bytes.slice(), upper).subarray(0, size);
    bytes.set(changed);
    return changed.length;
}

function lengthOf(memory: GuestMemory, address: number, wide: boolean): number {
    let length = 0;
    while ((wide ? memory.u16(address + 2 * length) : memory.u8(address + length)) !== 0) ++length;
    return length;
}

const changeText = (upper: boolean) => (wide: boolean) => (guest: Guest, address: number): number => {
    if (address <= LAST_CHARACTER) return wide ? caseTable(upper)[address]! : (address & 0xff00) | byteTable(upper)[address & 0xff]!;
    const length = lengthOf(guest.memory, address, wide);
    const left = change(guest, address, length, upper, wide);
    if (left < length) viewOf(guest.memory, address + left, 1)[0] = 0;
    return address;
};

const changeBuffer = (upper: boolean) => (wide: boolean) => (guest: Guest, address: number, count: number): number =>
    address === 0 ? 0 : change(guest, address, count, upper, wide);

const typeOf = (character: number, wide: boolean): number =>
    typeTable(1)[wide ? character & 0xffff : doubleBytePage(ansiPage())?.isLead(character & 0xff) ? 0 : convertFromAnsi(Uint8Array.of(character), ansiPage()).charCodeAt(0)]!;

/** IsCharAlphaW and IsCharAlphaNumericW, but not the A functions, leave out what is kana. */
const isKana = (character: number): boolean => (typeTable(4)[character & 0xffff]! & (C3_KATAKANA | C3_HIRAGANA)) !== 0;

const hasClass = (bits: number) => (wide: boolean) => (_guest: Guest, character: number): number => {
    const type = typeOf(character, wide) & bits;
    return type !== 0 && !(wide && type === C1_ALPHA && isKana(character)) ? 1 : 0;
};

/** `count` characters, or a text with its zero when that is undefined. */
function convert({ memory }: Guest, from: number, to: number, count: number | undefined, wide: boolean, toOem: boolean): number {
    if (from === 0 || to === 0) return 0;
    const config = EmulatorConfig.getInstance(), [source, target] = toOem ? [config.ansiCodePage, config.oemCodePage] : [config.oemCodePage, config.ansiCodePage];
    const wideSource = wide && toOem, wideTarget = wide && !toOem;
    count ??= lengthOf(memory, from, wideSource) + 1;
    const bytes = memory.bytes(from, wideSource ? 2 * count : count);
    const text = wideSource ? readUnits(bytes) : convertFromAnsi(bytes, source);
    const result = wideTarget ? encodeUnits(text) : encodeAnsiString(text, target, toOem ? NOT_IN_OEM : undefined);
    if (result.length !== 0 && memory.usable(to, result.length)) viewOf(memory, to, result.length).set(result);
    return 1;
}

function readUnits(bytes: Uint8Array): string {
    let text = "";
    for (let i = 0; i + 1 < bytes.length; i += 2) text += String.fromCharCode(bytes[i]! | bytes[i + 1]! << 8);
    return text;
}

function encodeUnits(text: string): Uint8Array {
    const units = Uint16Array.from({ length: text.length }, (_, i) => text.charCodeAt(i));
    return new Uint8Array(units.buffer);
}

export const CHARACTER_EXPORTS: SharedExports = {
    ...ansiAndWide("CharUpper", "p:p", changeText(true)),
    ...ansiAndWide("CharLower", "p:p", changeText(false)),
    ...ansiAndWide("CharUpperBuff", "pu:u", changeBuffer(true)),
    ...ansiAndWide("CharLowerBuff", "pu:u", changeBuffer(false)),
    ...ansiAndWide("IsCharAlpha", "u:u", hasClass(C1_ALPHA)),
    ...ansiAndWide("IsCharAlphaNumeric", "u:u", hasClass(C1_ALPHA | C1_DIGIT)),
    ...ansiAndWide("IsCharUpper", "u:u", hasClass(C1_UPPER)),
    ...ansiAndWide("IsCharLower", "u:u", hasClass(C1_LOWER)),
    ...ansiAndWide("CharToOem", "pp:u", wide => (guest, from, to) => convert(guest, from, to, undefined, wide, true)),
    ...ansiAndWide("OemToChar", "pp:u", wide => (guest, from, to) => convert(guest, from, to, undefined, wide, false)),
    ...ansiAndWide("CharToOemBuff", "ppu:u", wide => (guest, from, to, count) => convert(guest, from, to, count, wide, true)),
    ...ansiAndWide("OemToCharBuff", "ppu:u", wide => (guest, from, to, count) => convert(guest, from, to, count, wide, false)),
};
