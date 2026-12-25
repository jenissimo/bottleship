/**
 * Decimal digits of a double, the way the C runtimes produce them: first the digits the
 * runtime works with, then a rounding of that text to the count a conversion asks for.
 */

export interface Fltout {
    /** Significant digits, trailing zeros stripped ("" for zero), or the "1#INF"-style special. */
    mantissa: string;
    /** value = 0.mantissa × 10^decpt. */
    decpt: number;
    negative: boolean;
}

function specialDigits(lo: number, hi: number): Fltout | null {
    if (((hi >>> 20) & 0x7ff) !== 0x7ff) return null;
    const negative = (hi >>> 31) === 1;
    const fractionHi = hi & 0xfffff;
    let mantissa: string;
    if (fractionHi === 0 && lo === 0) mantissa = "1#INF";
    else if (negative && fractionHi === 0x80000 && lo === 0) mantissa = "1#IND";
    else mantissa = (fractionHi & 0x80000) ? "1#QNAN" : "1#SNAN";
    return { mantissa, decpt: 1, negative };
}

/** The CRT's _fltout2: at most 17 significant digits, the precision every msvcrt float conversion starts from. */
export function fltout(lo: number, hi: number): Fltout {
    const special = specialDigits(lo, hi);
    if (special) return special;
    const negative = (hi >>> 31) === 1;
    const bits = new Uint32Array([lo, hi]);
    const abs = Math.abs(new Float64Array(bits.buffer)[0] ?? 0);
    if (abs === 0) return { mantissa: "", decpt: 0, negative };
    const es = abs.toExponential(16);
    const eIdx = es.indexOf("e");
    const mantissa = (es.slice(0, 1) + es.slice(2, eIdx)).replace(/0+$/, "");
    return { mantissa, decpt: parseInt(es.slice(eIdx + 1), 10) + 1, negative };
}

/** Every digit the double has, which is what the Universal CRT rounds. */
export function exactFltout(lo: number, hi: number): Fltout {
    const special = specialDigits(lo, hi);
    if (special) return special;
    const negative = (hi >>> 31) === 1;
    const biased = (hi >>> 20) & 0x7ff;
    const top = (hi & 0xfffff) | (biased ? 0x100000 : 0);
    if (top === 0 && lo === 0) return { mantissa: "", decpt: 1, negative };
    // value = integer × 2^exponent; dropping the zero bits first keeps the power of five small.
    const zeros = lo !== 0 ? 31 - Math.clz32(lo & -lo) : 63 - Math.clz32(top & -top);
    const integer = ((BigInt(top) << 32n) | BigInt(lo >>> 0)) >> BigInt(zeros);
    const exponent = (biased || 1) - 1075 + zeros;
    const text = (exponent >= 0 ? integer << BigInt(exponent) : integer * 5n ** BigInt(-exponent)).toString();
    return { mantissa: text.replace(/0+$/, ""), decpt: text.length + Math.min(exponent, 0), negative };
}

/**
 * The CRT's _fptostr: take `digits` mantissa characters (zero-padded), rounding half-up on
 * the next one. A negative count yields "" with no rounding; a carry out of the first digit
 * keeps a leading '1' and moves the decimal point. It rounds raw characters, specials
 * included, which is where VC's "1.$" for a one-digit infinity comes from.
 *
 * `tiesToEven` needs the digits of {@link exactFltout}: only there is a last '5' a real tie.
 */
export function fptostr(flt: Fltout, digits: number, tiesToEven = false): { text: string; decpt: number } {
    const n = Math.max(0, digits);
    const out: number[] = [48];
    for (let i = 0; i < n; i++) out.push(i < flt.mantissa.length ? flt.mantissa.charCodeAt(i) : 48);
    const next = digits >= 0 ? (flt.mantissa.charCodeAt(n) || 0) : 0;
    const staysEven = tiesToEven && next === 53 && n === flt.mantissa.length - 1 && ((out[n] ?? 48) & 1) === 0;
    if (next >= 53 && !staysEven) {
        let i = out.length - 1;
        while (out[i] === 57) out[i--] = 48;
        out[i] = (out[i] ?? 48) + 1;
    }
    if (out[0] === 49) return { text: String.fromCharCode(...out), decpt: flt.decpt + 1 };
    return { text: String.fromCharCode(...out.slice(1)), decpt: flt.decpt };
}
