/** `fmod` and `_CIfmod`. */
export function crtFmod(x: number, y: number): number {
    return y !== 0 ? x % y : 0;
}

/**
 * The import `crt_math` of the native handlers (tools/build-wwt-hypercall/hypercall.rs), so that they
 * compute what the thunks in crt-math.ts do. `operation` is the handler of the cdecl function
 * (HANDLER_CDECL_* in hypercall-data.ts). Also loaded by the workers of guest processors: no imports here.
 */
export function crtMath(operation: number, x: number, y: number): number {
    switch (operation) {
        case 30: return Math.sin(x);
        case 31: return Math.cos(x);
        case 32: return Math.tan(x);
        case 33: return Math.sqrt(x);
        case 34: return Math.log(x);
        case 35: return Math.exp(x);
        case 36: return Math.acos(x);
        case 37: return Math.asin(x);
        case 38: return Math.log10(x);
        case 39: return Math.atan(x);
        case 41: return Math.atan2(x, y);
        case 42: return crtFmod(x, y);
        case 43: return Math.pow(x, y);
        case 44: return Math.ceil(x);
        case 45: return Math.floor(x);
        default: throw new Error(`Unknown CRT math operation ${operation}`);
    }
}
