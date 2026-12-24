/**
 * D3DRS_DEPTHBIAS as a per-draw vertex constant.
 *
 * WebGPU bakes `depthBias` into the pipeline, while D3D9 lets an app write a new float before
 * every draw — engines derive it from the view, so the value never settles and a pipeline keyed
 * on it is rebuilt for the life of the scene. The constant part of the offset needs no
 * rasterizer support: added to the clip position, `z + bias · w` is `depth + bias` after the
 * divide, exact for any depth format. D3DRS_SLOPESCALEDEPTHBIAS depends on the polygon's
 * gradient and stays pipeline state.
 */

import { rsAsFloat } from "./d3d9-blend";

/**
 * D3D clamps the biased depth to the depth range; a vertex moved past the near or far plane
 * would be clipped instead. One that starts inside the range therefore stops at the plane.
 */
export const D3D_DEPTH_BIAS_WGSL = `
fn d3dDepthBias(p: vec4<f32>, bias: f32) -> vec4<f32> {
    if (bias == 0.0) { return p; }
    let z = p.z + bias * p.w;
    let inside = p.z >= 0.0 && p.z <= p.w;
    return vec4<f32>(p.xy, select(z, clamp(z, 0.0, max(p.w, 0.0)), inside), p.w);
}`;

/** The bias is defined in window depth; the pass viewport scales clip depth by its own range. */
export function clipSpaceDepthBias(rawRenderState: number, minZ: number, maxZ: number): number {
    if (rawRenderState === 0) return 0;
    const range = maxZ - minZ;
    return range > 0 ? rsAsFloat(rawRenderState) / range : 0;
}

/** D3D biases polygons only, never lines or points; WebGPU refuses a line pipeline with a bias. */
export function topologyTakesDepthBias(topology: GPUPrimitiveTopology, pointExpansion = false): boolean {
    return !pointExpansion && (topology === "triangle-list" || topology === "triangle-strip");
}
