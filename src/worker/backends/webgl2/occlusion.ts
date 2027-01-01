import type { ResolvedField } from "../webgpu/shared/occlusion-counters";

export function accumulateSamples(
    totals: Uint32Array, fields: ResolvedField[], pixels: Float32Array, channels: number,
): void {
    const sums = new Uint32Array(fields.length);
    const masks = fields.map(f => 2 ** f.bits - 1);
    for (let p = 0; p < pixels.length; p += channels) {
        const value = pixels[p]!;
        if (!value) continue;
        for (let i = 0; i < fields.length; i++) sums[i] += (value >>> fields[i]!.shift) & masks[i]!;
    }
    for (let i = 0; i < fields.length; i++) {
        for (const slot of fields[i]!.slots) totals[2 * slot] += sums[i]!;
    }
}
