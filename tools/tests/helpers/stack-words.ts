/** Doubles as a handler gets them from the stack: two dwords each, the low one first. */
export const doubleWords = (...values: number[]): number[] => [...new Uint32Array(Float64Array.from(values).buffer)];
