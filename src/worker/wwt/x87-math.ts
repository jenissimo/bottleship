/** The import `math` of translated code. */
export function x87Math(op: number, a: number, b: number): number {
    switch (op) {
        case 0: return Math.sin(a);
        case 1: return Math.cos(a);
        case 2: return Math.tan(a);
        case 3: return Math.atan2(a, b);
        case 4: return Math.log2(a);
        case 5: return Math.expm1(a * Math.LN2);
        case 6: return a % b;
        case 7: {
            const remainder = a % b;
            const distance = Math.abs(remainder);
            const halfway = Math.abs(b) / 2;
            if (distance > halfway || (distance === halfway && Math.abs(Math.trunc(a / b) % 2) === 1)) {
                return remainder - Math.sign(a) * Math.abs(b);
            }
            return remainder;
        }
        case 8: return a * 2 ** Math.trunc(b);
        case 9: return Math.log1p(a) / Math.LN2;
        default: throw new Error(`Unknown x87 math operation ${op}`);
    }
}
