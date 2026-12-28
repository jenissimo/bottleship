/**
 * num_put and num_get of the VS2015+ library: numbers to and from the characters of a stream, by
 * its flags and by the punctuation of its locale.
 */
import type { PrintfDialect } from "./crt-format-number";
import { formatFloat, formatInteger } from "./crt-format-number";
import type { Locales } from "./msvcp140-locale";
import { callVirtuals } from "./msvcp140-locale";
import {
    CHAR, CHAR_KINDS, IOS_BASE, NUM_GET_SLOT, NUM_PUT_SLOT, NUMPUNCT_SLOT, STRING, i32, set32, set64, set8, u32, u8, wide, type CharKind,
} from "./msvcp140-layout";
import { Mem } from "../core/memory/mem-accessor";
import type { Frame, Handlers, Routine, Runtime } from "./msvcp140-runtime";
import { buffers } from "./msvcp140-streambuf";

export const FLAG = {
    skipws: 0x01, unitbuf: 0x02, uppercase: 0x04, showbase: 0x08, showpoint: 0x10, showpos: 0x20, left: 0x40, internal: 0x100, adjust: 0x1c0,
    dec: 0x200, oct: 0x400, hex: 0x800, base: 0xe00, scientific: 0x1000, fixed: 0x2000, float: 0x3000, boolalpha: 0x4000,
} as const;
export const STATE = { eof: 1, fail: 2, bad: 4, all: 0x17 } as const;

const DIALECT: PrintfDialect = { universal: true, legacyNames: false, exponentDigits: 2, tiesToEven: true, wideStrings: false };
const DEFAULT_PRECISION = 6;
/** A group of this size goes on without an end. */
const ENDLESS_GROUP = 0x7f;
const DIGITS = "0123456789ABCDEFabcdef";
const DIGIT_ENDS: Record<number, number> = { 0: 10, 8: 8, 10: 10, 16: DIGITS.length };
/** Digits beyond these cannot change the nearest double. One more digit stands for the rest. */
const MAX_DIGITS = 768;

export type NumberType = "Bool" | "UnsignedShort" | "UnsignedInt" | "Long" | "UnsignedLong" | "Int64" | "Unsigned64" | "Float" | "Double" | "LongDouble" | "Pointer";

interface Punctuation { point: number; separator: number; grouping: number[] }
const PLAIN: Punctuation = { point: 0x2e, separator: 0x2c, grouping: [] };

/** The bits of an integer type; negative for a signed one. */
const INTEGER_BITS: Partial<Record<NumberType, number>> = { UnsignedShort: 16, UnsignedInt: 32, Long: -32, UnsignedLong: 32, Int64: -64, Unsigned64: 64, Pointer: 32 };

/** The binary number of `bits` bits nearest to `num / den`, which lies between two of them or on one. */
function nearestBinary(num: bigint, den: bigint, bits: number, lowestExponent: number): number {
    if (num === 0n) return 0;
    const length = (n: bigint): number => n.toString(2).length;
    for (let exponent = Math.max(length(num) - length(den) - bits, lowestExponent); ; exponent++) {
        const over = exponent < 0 ? num << BigInt(-exponent) : num, under = exponent > 0 ? den << BigInt(exponent) : den;
        let quotient = over / under;
        const twice = (over - quotient * under) * 2n;
        if (twice > under || (twice === under && quotient & 1n)) quotient++;
        if (length(quotient) > bits && quotient !== 1n << BigInt(bits)) continue;
        return Number(quotient) * 2 ** exponent;
    }
}

interface RealText { negative: boolean; digits: string; exponent: number; hex: boolean; badGroups: boolean }

/** The value of the digits, which stand before the point; the exponent counts tens, or twos for a hexadecimal number. */
function realValue({ negative, digits, exponent, hex }: RealText, single: boolean): number {
    const significant = digits.replace(/^0+/, "");
    let value: number;
    if (!significant) value = 0;
    else if (hex) {
        const top = significant.length * 4 + exponent;
        value = top > 1100 ? Infinity : top < -1200 ? 0
            : nearestBinary(BigInt(`0x${significant}`) << BigInt(Math.max(0, exponent)), 1n << BigInt(Math.max(0, -exponent)), single ? 24 : 53, single ? -149 : -1074);
    } else if (single) {
        const top = significant.length + exponent;
        value = top > 60 ? Infinity : top < -60 ? 0
            : nearestBinary(BigInt(significant) * 10n ** BigInt(Math.max(0, exponent)), 10n ** BigInt(Math.max(0, -exponent)), 24, -149);
    } else value = Number(`${significant}e${exponent}`);
    if (single && value >= 2 ** 128) value = Infinity;
    return negative ? -value : value;
}

/** The characters in front of an input iterator, which is a buffer and perhaps the character it has read already. */
class Input {
    constructor(private readonly f: Frame, private readonly kind: CharKind, private sb: number, private got = false, private value = 0) {}

    /** The next character, -1 at the end. */
    *peek(): Routine<number> {
        if (!this.got) {
            const c = this.sb ? yield* buffers.sgetc(this.f, this.kind, this.sb) : this.kind.eof;
            if (c === this.kind.eof) this.sb = 0;
            else this.value = c;
            this.got = true;
        }
        return this.sb ? this.value : -1;
    }
    *next(): Routine<number> {
        this.got = false;
        if (!this.sb || (yield* buffers.sbumpc(this.f, this.kind, this.sb)) === this.kind.eof) this.sb = 0;
        return yield* this.peek();
    }
    *atEnd(): Routine<boolean> { return (yield* this.peek()) < 0; }

    store(at: number): number {
        set32(at, this.sb);
        set32(at + 4, 0);
        set8(at + 4, this.got ? 1 : 0);
        this.kind.write(at + 4 + this.kind.size, this.value);
        return at;
    }
}

export class Numbers {
    constructor(private readonly rt: Runtime, private readonly locales: Locales) {}

    private *punctuation(f: Frame, implementation: number, kind: CharKind): Routine<Punctuation> {
        const facet = this.locales.find(implementation, `${kind.prefix}numpunct`);
        if (!facet) return PLAIN;
        const point = (yield* f.virtual(facet, NUMPUNCT_SLOT.decimal_point)) & kind.mask;
        const grouping = yield* this.punctuationText(f, facet, NUMPUNCT_SLOT.grouping, CHAR);
        const separator = grouping.length ? (yield* f.virtual(facet, NUMPUNCT_SLOT.thousands_sep)) & kind.mask : 0;
        return { point, grouping, separator };
    }

    private *punctuationText(f: Frame, facet: number, slot: number, kind: CharKind): Routine<number[]> {
        const text = f.local(STRING.size);
        yield* f.virtual(facet, slot, [text]);
        return this.rt.takeString(text, kind);
    }

    /** The words for false and true. */
    private *boolText(f: Frame, implementation: number, kind: CharKind, value: boolean): Routine<number[]> {
        const facet = this.locales.find(implementation, `${kind.prefix}numpunct`);
        if (!facet) return Array.from(value ? "true" : "false", c => c.charCodeAt(0));
        return yield* this.punctuationText(f, facet, value ? NUMPUNCT_SLOT.truename : NUMPUNCT_SLOT.falsename, kind);
    }

    // ---- output ----

    /** Puts a number into the buffer. False if the buffer refused a character. */
    *put(f: Frame, kind: CharKind, type: NumberType, sb: number, ios: number, fill: number, words: number[]): Routine<boolean> {
        const flags = u32(ios + IOS_BASE.flags), implementation = this.locales.ofStream(ios);
        if (type === "Bool" && flags & FLAG.boolalpha) {
            const text = yield* this.boolText(f, implementation, kind, (words[0]! & 0xff) !== 0);
            // A word has no inside to fill.
            return yield* this.putPadded(f, kind, sb, ios, fill, text, 0, flags & FLAG.adjust & ~FLAG.internal);
        }
        let text: string;
        const real = type === "Double" || type === "LongDouble";
        if (real) text = this.realText(ios, flags, words);
        else if (type === "Pointer") text = words[0]!.toString(16).toUpperCase().padStart(8, "0");
        else text = this.integerText(type, flags, type === "Bool" ? [words[0]! & 0xff] : words);

        let prefix = text[0] === "-" || text[0] === "+" ? 1 : 0;
        const hex = real ? (flags & FLAG.float) === FLAG.float : (flags & FLAG.base) === FLAG.hex;
        if (hex && /^0x/i.test(text.slice(prefix, prefix + 2))) prefix += 2;
        const units = yield* this.locales.widenText(f, implementation, kind, text);
        const punctuation = yield* this.punctuation(f, implementation, kind);
        const point = real ? text.indexOf(".") : -1;
        if (point >= 0) units[point] = punctuation.point;
        if (!real || /^[-+]?[\d]/.test(text)) {
            const exponent = real ? text.slice(prefix).search(hex ? /p/i : /e/i) : -1;
            const end = point >= 0 ? point : exponent >= 0 ? prefix + exponent : text.length;
            group(units, prefix, end, punctuation);
        }
        return yield* this.putPadded(f, kind, sb, ios, fill, units, prefix, flags & FLAG.adjust);
    }

    private *putPadded(f: Frame, kind: CharKind, sb: number, ios: number, fill: number, units: number[], prefix: number, adjust: number): Routine<boolean> {
        const width = Number(wide(u32(ios + IOS_BASE.width), u32(ios + IOS_BASE.width + 4)));
        const padding = new Array<number>(Math.max(0, width - units.length)).fill(fill & kind.mask);
        set64(ios + IOS_BASE.width, 0);
        const parts = adjust === FLAG.left ? [units, padding] : adjust === FLAG.internal ? [units.slice(0, prefix), padding, units.slice(prefix)] : [padding, units];
        for (const part of parts) if (!(yield* buffers.putAll(f, kind, sb, part))) return false;
        return true;
    }

    private integerText(type: NumberType, flags: number, words: number[]): string {
        const signed = type === "Long" || type === "Int64" || type === "Bool", base = flags & FLAG.base;
        const conversion = base === FLAG.oct ? "o" : base === FLAG.hex ? (flags & FLAG.uppercase ? "X" : "x") : signed ? "d" : "u";
        const bits = BigInt(words[0]!) | (words.length > 1 ? BigInt(words[1]!) << 32n : 0n);
        const value = conversion === "d" ? BigInt.asIntN(words.length * 32, bits) : bits;
        return formatInteger(value, conversion, {
            left: false, zero: false, space: false, width: 0, precision: null, plus: (flags & FLAG.showpos) !== 0, alt: (flags & FLAG.showbase) !== 0,
        });
    }

    private realText(ios: number, flags: number, words: number[]): string {
        const form = flags & FLAG.float, conversion = form === FLAG.float ? "a" : form === FLAG.fixed ? "f" : form === FLAG.scientific ? "e" : "g";
        const asked = Number(wide(u32(ios + IOS_BASE.precision), u32(ios + IOS_BASE.precision + 4)));
        const infinite = (words[1]! & 0x7ff00000) === 0x7ff00000;
        return formatFloat(words[0]! | 0, words[1]! | 0, flags & FLAG.uppercase ? conversion.toUpperCase() : conversion, {
            left: false, zero: false, space: false, width: 0, precision: form === FLAG.float ? null : asked < 0 ? DEFAULT_PRECISION : asked,
            plus: (flags & FLAG.showpos) !== 0, alt: (flags & FLAG.showpoint) !== 0 && !infinite,
        }, DIALECT);
    }

    // ---- input ----

    /** Reads a number and stores it. Returns the state to add. */
    *get(f: Frame, kind: CharKind, type: NumberType, input: Input, ios: number, to: number): Routine<number> {
        const flags = u32(ios + IOS_BASE.flags), implementation = this.locales.ofStream(ios);
        let good: boolean;
        if (type === "Bool" && flags & FLAG.boolalpha) {
            const answer = yield* this.matchWord(input, [yield* this.boolText(f, implementation, kind, false), yield* this.boolText(f, implementation, kind, true)]);
            set8(to, answer === 1 ? 1 : 0);
            good = answer >= 0;
        } else if (type === "Float" || type === "Double" || type === "LongDouble") {
            const text = yield* this.readReal(f, kind, input, implementation), single = type === "Float";
            const value = text ? realValue(text, single) : 0;
            if (single) Mem.writeFloat32(to, value);
            else Mem.writeFloat64(to, value);
            good = text !== null && !text.badGroups && Number.isFinite(value) && !(value === 0 && /[^0]/.test(text.digits));
        } else good = yield* this.getInteger(f, kind, type, input, type === "Pointer" ? FLAG.hex : flags & FLAG.base, implementation, to);
        return (good ? 0 : STATE.fail) | ((yield* input.atEnd()) ? STATE.eof : 0);
    }

    private *getInteger(f: Frame, kind: CharKind, type: NumberType, input: Input, base: number, implementation: number, to: number): Routine<boolean> {
        const text = yield* this.readInteger(f, kind, input, implementation, base);
        const store = (value: bigint, bits: number): void => {
            if (type === "Bool") set8(to, Number(value & 1n));
            else if (bits === 16) Mem.writeUint16(to, Number(BigInt.asUintN(16, value)));
            else if (bits === 64) set64(to, value);
            else set32(to, Number(BigInt.asUintN(32, value)));
        };
        const signed = type === "Bool" ? -32 : INTEGER_BITS[type]!, bits = Math.abs(signed);
        if (!text) { store(0n, bits); return false; }
        const radix = BigInt(text.base === 0 ? 10 : text.base);
        let value = 0n;
        for (const digit of text.digits) value = value * radix + BigInt(parseInt(digit, 16));
        const limit = signed > 0 ? (1n << BigInt(bits)) - 1n : (1n << BigInt(bits - 1)) - (text.negative ? 0n : 1n);
        const fits = value <= limit;
        if (type === "Bool") {
            const known = fits && !text.badGroups;
            store(known && value === 0n ? 0n : 1n, 32);
            return known && (text.negative ? value === 0n : value <= 1n);
        }
        // The limit keeps its sign, except in an unsigned type, which has none.
        if (!fits) value = type === "Pointer" ? 0n : signed > 0 ? limit : text.negative ? -limit : limit;
        else if (text.negative) value = -value;
        store(value, bits);
        return fits && !text.badGroups;
    }

    /** Takes characters as long as they begin one of the words. The answer is the word that was complete last, or -1. */
    private *matchWord(input: Input, words: number[][]): Routine<number> {
        let candidates = words.map((word, index) => ({ word, index })), answer = -1;
        for (let column = 0; ; column++) {
            const c = yield* input.peek();
            candidates = candidates.filter(({ word, index }) => {
                if (word.length === column) answer = index;
                return column < word.length && word[column] === c;
            });
            if (!candidates.length) return answer;
            yield* input.next();
        }
    }

    /** Skips separators where no digit group ends. */
    private *skipSeparators(input: Input, { grouping, separator }: Punctuation): Routine<boolean> {
        let any = false;
        while (grouping.length && (yield* input.peek()) === separator) { yield* input.next(); any = true; }
        return any;
    }

    private *readInteger(f: Frame, kind: CharKind, input: Input, implementation: number, baseField: number):
        Routine<{ negative: boolean; digits: string; base: number; badGroups: boolean } | null> {
        const punctuation = yield* this.punctuation(f, implementation, kind);
        const atoms = yield* this.locales.widenText(f, implementation, kind, `${DIGITS}-+Xx`);
        const [minus, plus, upperX, lowerX] = atoms.slice(DIGITS.length);
        let badGroups = yield* this.skipSeparators(input, punctuation);
        let c = yield* input.peek();
        const negative = c === minus;
        if (negative || c === plus) yield* input.next();
        if (yield* this.skipSeparators(input, punctuation)) badGroups = true;
        c = yield* input.peek();

        let base = baseField === FLAG.oct ? 8 : baseField === FLAG.hex ? 16 : baseField === 0 ? 0 : 10, seen = false;
        if (c === atoms[0]) {
            seen = true;
            c = yield* input.next();
            if ((c === upperX || c === lowerX) && (base === 0 || base === 16)) { base = 16; seen = false; yield* input.next(); }
            else if (base === 0) base = 8;
        }
        const run = yield* this.readDigits(input, atoms.slice(0, DIGIT_ENDS[base]!), punctuation, seen);
        if (yield* this.skipSeparators(input, punctuation)) badGroups = true;
        if (!run.seen) return null;
        return { negative, digits: run.digits, base, badGroups: badGroups || run.badGroups };
    }

    /** Digits, with separators between them where the locale groups digits. `seen`: a zero stands before them. */
    private *readDigits(input: Input, atoms: number[], { grouping, separator }: Punctuation, seen: boolean):
        Routine<{ digits: string; seen: boolean; badGroups: boolean }> {
        const groups = [seen ? 1 : 0];
        let digits = "", badGroups = false;
        for (let c = yield* input.peek(); c >= 0; c = yield* input.next()) {
            const digit = atoms.indexOf(c);
            if (digit >= 0) {
                digits += DIGITS[digit];
                seen = true;
                groups[groups.length - 1] = Math.min(groups[groups.length - 1]! + 1, ENDLESS_GROUP);
            } else if (!grouping.length || c !== separator) break;
            else if (groups[groups.length - 1] === 0) badGroups = true;
            else groups.push(0);
        }
        if (groups.length > 1 && !badGroups) badGroups = !groupsMatch(groups, grouping);
        return { digits, seen, badGroups };
    }

    private *readReal(f: Frame, kind: CharKind, input: Input, implementation: number): Routine<RealText | null> {
        const punctuation = yield* this.punctuation(f, implementation, kind);
        const atoms = yield* this.locales.widenText(f, implementation, kind, `${DIGITS}-+XxPp`);
        const [minus, plus, upperX, lowerX, upperP, lowerP] = atoms.slice(DIGITS.length);
        let badGroups = yield* this.skipSeparators(input, punctuation);
        let c = yield* input.peek();
        const negative = c === minus;
        if (negative || c === plus) c = yield* input.next();
        let hex = false, seen = false;
        if (c === atoms[0]) {
            c = yield* input.next();
            if (c === lowerX || c === upperX) { hex = true; yield* input.next(); }
            else seen = true;
        }
        const known = atoms.slice(0, hex ? DIGITS.length : 10);
        if (yield* this.skipSeparators(input, punctuation)) badGroups = true;
        const whole = yield* this.readDigits(input, known, punctuation, seen);
        if (yield* this.skipSeparators(input, punctuation)) badGroups = true;
        let digits = whole.digits, scale = 0;
        seen = whole.seen;
        if ((yield* input.peek()) === punctuation.point) {
            for (c = yield* input.next(); known.includes(c); c = yield* input.next()) {
                digits += DIGITS[known.indexOf(c)];
                scale--;
                seen = true;
            }
        }
        c = yield* input.peek();
        if (!seen) return null;
        let exponent = 0;
        if (c >= 0 && (hex ? c === lowerP || c === upperP : c === atoms[DIGITS.indexOf("e")] || c === atoms[DIGITS.indexOf("E")])) {
            c = yield* input.next();
            const below = c === minus;
            if (below || c === plus) c = yield* input.next();
            let any = false;
            for (let digit = atoms.indexOf(c); c >= 0 && digit >= 0 && digit < 10; digit = atoms.indexOf(c)) {
                exponent = Math.min(exponent * 10 + digit, 1e9);
                any = true;
                c = yield* input.next();
            }
            if (!any) return null;
            if (below) exponent = -exponent;
        }
        const leading = digits.length - digits.replace(/^0+/, "").length, kept = leading + MAX_DIGITS;
        if (digits.length > kept) {
            scale += digits.length - kept - 1;
            digits = digits.slice(0, kept) + (/[^0]/.test(digits.slice(kept)) ? "1" : "0");
        }
        return { negative, digits, exponent: exponent + scale * (hex ? 4 : 1), hex, badGroups: badGroups || whole.badGroups };
    }

    // ---- exports ----

    /** Reads for operator>>, where the iterator starts at the buffer of the stream. */
    *extract(f: Frame, kind: CharKind, type: NumberType, sb: number, ios: number, to: number): Routine<number> {
        const facet = this.locales.find(this.locales.ofStream(ios), `${kind.prefix}num_get`);
        if (!facet || u32(facet) === this.rt.statics.vtables[`${kind.prefix}num_get`]) return yield* this.get(f, kind, type, new Input(f, kind, sb), ios, to);
        const result = f.local(8), state = f.local(8);
        set32(state, 0);
        yield* f.virtual(facet, NUM_GET_SLOT[`do_get${type}`]!, [result, sb, 0, 0, 0, ios, state, to]);
        return u32(state);
    }

    /** Writes for operator<<. */
    *insert(f: Frame, kind: CharKind, type: NumberType, sb: number, ios: number, fill: number, words: number[]): Routine<boolean> {
        const facet = this.locales.find(this.locales.ofStream(ios), `${kind.prefix}num_put`);
        if (!facet || u32(facet) === this.rt.statics.vtables[`${kind.prefix}num_put`]) return yield* this.put(f, kind, type, sb, ios, fill, words);
        const result = f.local(8);
        yield* f.virtual(facet, NUM_PUT_SLOT[`do_put${type}`]!, [result, 0, sb, ios, fill, ...words]);
        return u8(result) === 0;
    }

    handlers(): Handlers {
        const self = this, handlers: Handlers = {};
        for (const kind of CHAR_KINDS) {
            const get = `${kind.prefix}num_get`, put = `${kind.prefix}num_put`;
            Object.assign(handlers, callVirtuals(get, NUM_GET_SLOT), callVirtuals(put, NUM_PUT_SLOT));
            for (const key of Object.keys(NUM_GET_SLOT).filter(name => name.startsWith("do_get"))) {
                handlers[`${get}.${key}`] = function* (f, _self, [result, sb, seen, , , ios, state, to]) {
                    // The iterator keeps a flag and the character behind it in its second word.
                    const got = (seen! & 0xff) !== 0, value = (seen! >>> (kind.size * 8)) & kind.mask;
                    const input = new Input(f, kind, sb!, got, value);
                    const added = yield* self.get(f, kind, key.slice("do_get".length) as NumberType, input, ios!, to!);
                    if (added) set32(state!, (added & STATE.fail ? 0 : i32(state!)) | added);
                    return input.store(result!);
                };
            }
            for (const key of Object.keys(NUM_PUT_SLOT).filter(name => name.startsWith("do_put"))) {
                handlers[`${put}.${key}`] = function* (f, _self, [result, failed, sb, ios, fill, ...words]) {
                    const good = !(failed! & 0xff) && (yield* self.put(f, kind, key.slice("do_put".length) as NumberType, sb!, ios!, fill!, words));
                    set32(result!, good ? 0 : 1);
                    set32(result! + 4, sb!);
                    return result!;
                };
            }
        }
        return handlers;
    }
}

/** Whether the digit groups read, the first one leftmost, have the sizes the locale asks for. The first may be shorter. */
function groupsMatch(groups: number[], grouping: number[]): boolean {
    let size = 0;
    for (let i = groups.length - 1, rule = 0; i >= 0; i--) {
        if (rule < grouping.length) size = grouping[rule++]!;
        if (size > 0 && size < ENDLESS_GROUP && (i > 0 ? groups[i] !== size : groups[i]! > size)) return false;
    }
    return true;
}

/** Puts the separators of the locale into the digits between `start` and `end`. */
function group(units: number[], start: number, end: number, { grouping, separator }: Punctuation): void {
    for (let at = end, rule = 0; ;) {
        const size = grouping[rule];
        if (!size || size >= ENDLESS_GROUP || size >= at - start) return;
        at -= size;
        units.splice(at, 0, separator);
        if (grouping[rule + 1]) rule++;
    }
}
