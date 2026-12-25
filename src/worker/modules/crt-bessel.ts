/** Bessel functions of the first kind, orders 0 and 1, to about the precision of a double. */

/** Power series; the terms stay small enough here for every digit to count. */
function series(order: 0 | 1, x: number): number {
    const q = -(x * x) / 4;
    let term = order === 0 ? 1 : x / 2, sum = term;
    for (let k = 1; Math.abs(term) > Math.abs(sum) * 1e-18; k++) {
        term *= q / (k * (k + order));
        sum += term;
    }
    return sum;
}

/**
 * Trapezoid rule for the integral of cos(order * t - x * sin t) over [0, pi]. The integrand is
 * periodic, so the rule is exact up to rounding once there are more steps than x needs.
 */
function integral(order: 0 | 1, x: number): number {
    const steps = 32 + Math.ceil(x);
    let sum = (1 + Math.cos(order * Math.PI)) / 2;
    for (let i = 1; i < steps; i++) {
        const t = (i * Math.PI) / steps;
        sum += Math.cos(order * t - x * Math.sin(t));
    }
    return sum / steps;
}

/** Hankel's asymptotic expansion for large x. */
function asymptotic(order: 0 | 1, x: number): number {
    const mu = 4 * order * order;
    let term = 1, p = 1, q = 0;
    for (let k = 1; k < 40; k++) {
        const next = (term * (mu - (2 * k - 1) ** 2)) / (k * 8 * x);
        if (Math.abs(next) >= Math.abs(term) || Math.abs(next) < 1e-18) break;
        term = next;
        const sign = (k >> 1) & 1 ? -1 : 1;
        if (k & 1) q += sign * term;
        else p += sign * term;
    }
    // cos and sin of x - pi/4 - order * pi/2, without losing digits of x to the subtraction.
    const s = Math.sin(x), c = Math.cos(x);
    const [cosine, sine] = order === 0 ? [c + s, s - c] : [s - c, -(s + c)];
    return (p * cosine - q * sine) / Math.sqrt(Math.PI * x);
}

export function besselJ(order: 0 | 1, x: number): number {
    if (Number.isNaN(x)) return x;
    const r = Math.abs(x);
    if (r === Infinity) return 0;
    const value = r < 4 ? series(order, r) : r < 25 ? integral(order, r) : asymptotic(order, r);
    return order === 1 && x < 0 ? -value : value;
}