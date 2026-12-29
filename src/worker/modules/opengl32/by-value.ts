/**
 * Arguments passed by value. A handler gets the dwords of the stack: a float is one, as its bits, and
 * a double is two, the low one first.
 */

/** @transient(bit-conversion scratch, written before every read) */
const view = new DataView(new ArrayBuffer(8));

export function bitsToF32(bits: number): number {
    view.setUint32(0, bits >>> 0, true);
    return view.getFloat32(0, true);
}

export function bitsToF64(low: number, high: number): number {
    view.setUint32(0, low >>> 0, true);
    view.setUint32(4, high >>> 0, true);
    return view.getFloat64(0, true);
}

/** A float as the dword of an argument. */
export function f32ToBits(value: number): number {
    view.setFloat32(0, value, true);
    return view.getUint32(0, true);
}

export function pushF64(args: number[], value: number): void {
    view.setFloat64(0, value, true);
    args.push(view.getUint32(0, true), view.getUint32(4, true));
}
