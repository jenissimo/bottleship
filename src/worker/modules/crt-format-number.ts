/**
 * The number conversions of printf: what is printed for one argument once the flags, the
 * width, the precision and the length modifier are known.
 */
import { exactFltout, fltout, fptostr } from "./crt-float-digits";

/** The flags, width and precision of one conversion. */
export interface ConversionSpec {
    left: boolean;
    zero: boolean;
    plus: boolean;
    space: boolean;
    alt: boolean;
    width: number;
    precision: number | null;
}

/** What the C runtimes print or read differently for the same format. */
export interface PrintfDialect {
    /** The Universal CRT: all digits of a double instead of 17, `hh` is a char, `%a` has 13 digits. */
    universal: boolean;
    /** Infinity and NaN are "1.#INF" and "1.#QNAN", and F and N are the old far/near modifiers. */
    legacyNames: boolean;
    exponentDigits: 2 | 3;
    /** A value exactly between two results goes to the even one instead of up. */
    tiesToEven: boolean;
    /** `%s` of a wide function is a wide string; ISO C makes it a narrow one. */
    wideStrings: boolean;
}

/** msvcrt.dll and every msvcrNN.dll before the Universal CRT. */
export const MSVCRT_PRINTF: PrintfDialect = {
    universal: false, legacyNames: true, exponentDigits: 3, tiesToEven: false, wideStrings: true,
};

const UCRT_SPECIAL_NAMES: Record<string, string> = {
    "1#INF": "inf", "1#IND": "nan(ind)", "1#QNAN": "nan", "1#SNAN": "nan(snan)",
};

/** Bring `body` to the width. Zeros go behind the prefix, and the CRT puts them before any body. */
export function padConversion(prefix: string, body: string, spec: ConversionSpec): string {
    const room = spec.width - prefix.length - body.length;
    if (room <= 0) return prefix + body;
    if (spec.left) return prefix + body + " ".repeat(room);
    return spec.zero ? prefix + "0".repeat(room) + body : " ".repeat(room) + prefix + body;
}

const signOf = (negative: boolean, spec: ConversionSpec): string =>
    negative ? "-" : spec.plus ? "+" : spec.space ? " " : "";

/** d, i, u, o, x and X. */
export function formatInteger(value: number | bigint, conv: string, spec: ConversionSpec): string {
    const negative = value < 0;
    const magnitude = negative ? -value : value;
    const isZero = !magnitude;
    let digits = isZero && spec.precision === 0
        ? "" : magnitude.toString(conv === "o" ? 8 : conv === "x" || conv === "X" ? 16 : 10);
    if (conv === "X") digits = digits.toUpperCase();
    if (spec.precision !== null) digits = digits.padStart(spec.precision, "0");
    let prefix = conv === "d" || conv === "i" ? signOf(negative, spec) : "";
    if (spec.alt) {
        if (conv === "o" && digits[0] !== "0") digits = "0" + digits;
        else if (!isZero && conv === "x") prefix = "0x";
        else if (!isZero && conv === "X") prefix = "0X";
    }
    return padConversion(prefix, digits, spec.zero && spec.precision !== null ? { ...spec, zero: false } : spec);
}

/** e, f, g, a and their capitals, for the double whose words are `lo` and `hi`. */
export function formatFloat(lo: number, hi: number, conv: string, spec: ConversionSpec, dialect: PrintfDialect): string {
    const kind = conv.toLowerCase();
    const upper = conv !== kind;
    const flt = dialect.universal ? exactFltout(lo, hi) : fltout(lo, hi);
    const special = flt.mantissa.startsWith("1#");
    const sign = signOf(flt.negative, spec);
    if (special && !dialect.legacyNames) {
        const name = UCRT_SPECIAL_NAMES[flt.mantissa] ?? "nan";
        return padConversion(sign, upper ? name.toUpperCase() : name, { ...spec, zero: false });
    }

    const withPoint = (whole: string, fraction: string): string =>
        fraction || spec.alt ? whole + "." + fraction : whole;
    const withExponent = (body: string, letter: string, exponent: number, minDigits: number): string =>
        body + (upper ? letter.toUpperCase() : letter) + (exponent < 0 ? "-" : "+")
            + String(Math.abs(exponent)).padStart(minDigits, "0");

    if (kind === "a") {
        const count = spec.precision ?? (dialect.universal ? 13 : 6);
        const hex = special
            ? { digits: fptostr(flt, count + 1).text.slice(0, count + 1), exponent: 0 }
            : hexDigits(lo, hi, count, dialect.tiesToEven);
        const digits = upper ? hex.digits.toUpperCase() : hex.digits;
        return padConversion(sign + (upper ? "0X" : "0x"),
            withExponent(withPoint(digits.slice(0, 1), digits.slice(1)), "p", hex.exponent, 1), spec);
    }

    const round = (count: number) => fptostr(flt, count, dialect.tiesToEven);
    const exponentOf = (decpt: number): number => flt.mantissa === "" ? 0 : decpt - 1;
    /** The digits after the point of a number written without an exponent. */
    const fractionOf = (text: string, decpt: number): string =>
        decpt > 0 ? text.slice(decpt) : "0".repeat(-decpt) + text;
    const wholeOf = (text: string, decpt: number): string => decpt > 0 ? text.slice(0, decpt) : "0";

    if (kind === "f") {
        const count = spec.precision ?? 6;
        const { text, decpt } = round(flt.decpt + count);
        return padConversion(sign, withPoint(wholeOf(text, decpt), fractionOf(text, decpt).slice(0, count)), spec);
    }
    if (kind === "e") {
        const count = (spec.precision ?? 6) + 1;
        const { text, decpt } = round(count);
        return padConversion(sign, withExponent(withPoint(text.slice(0, 1), text.slice(1, count)),
            "e", exponentOf(decpt), dialect.exponentDigits), spec);
    }
    // g: `count` significant digits, with an exponent when the number is too small or too large for them.
    const count = spec.precision === null ? 6 : spec.precision || 1;
    const { text: rounded, decpt } = round(count);
    const text = rounded.slice(0, count);
    const trim = (fraction: string): string => spec.alt ? fraction : fraction.replace(/0+$/, "");
    if (decpt - 1 < -4 || decpt > count) {
        return padConversion(sign, withExponent(withPoint(text.slice(0, 1), trim(text.slice(1))),
            "e", exponentOf(decpt), dialect.exponentDigits), spec);
    }
    return padConversion(sign, withPoint(wholeOf(text, decpt), trim(fractionOf(text, decpt))), spec);
}

/** The leading digit and `count` more of a finite double in base 16, and its binary exponent. */
function hexDigits(lo: number, hi: number, count: number, tiesToEven: boolean): { digits: string; exponent: number } {
    const biased = (hi >>> 20) & 0x7ff;
    let mantissa = (BigInt((hi & 0xfffff) | (biased ? 0x100000 : 0)) << 32n) | BigInt(lo >>> 0);
    const exponent = biased ? biased - 1023 : mantissa ? -1022 : 0;
    if (count < 13) {
        const dropped = BigInt(4 * (13 - count));
        const half = 1n << (dropped - 1n);
        const rest = mantissa & ((1n << dropped) - 1n);
        mantissa >>= dropped;
        // Without a fraction the Universal CRT rounds a tie up in every mode.
        const tieUp = !tiesToEven || count === 0 || (mantissa & 1n) === 1n;
        if (rest > half || (rest === half && tieUp)) mantissa += 1n;
    }
    return { digits: mantissa.toString(16).padStart(Math.min(count, 13) + 1, "0").padEnd(count + 1, "0"), exponent };
}
