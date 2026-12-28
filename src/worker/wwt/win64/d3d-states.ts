import type { D3D1xBlendState, D3D1xDepthState, D3D1xRasterState } from "../../backends/d3d1x/commands";
import { E_INVALIDARG } from "./com";
import { UNSUPPORTED } from "./d3d-resources";

const comparison: GPUCompareFunction[] = [
    "never", "less", "equal", "less-equal", "greater", "not-equal", "greater-equal", "always",
];
const cullMode: GPUCullMode[] = ["none", "front", "back"];
const factors: Partial<Record<number, GPUBlendFactor>> = {
    1: "zero", 2: "one", 3: "src", 4: "one-minus-src", 5: "src-alpha", 6: "one-minus-src-alpha",
    7: "dst-alpha", 8: "one-minus-dst-alpha", 9: "dst", 10: "one-minus-dst",
    11: "src-alpha-saturated", 14: "constant", 15: "one-minus-constant",
};
const ops: GPUBlendOperation[] = ["add", "subtract", "reverse-subtract", "min", "max"];

function blendComponent(desc: DataView, offset: number): GPUBlendComponent | undefined {
    const operation = ops[desc.getUint32(offset + 8, true) - 1];
    if (!operation) return;
    // D3D ignores factors for MIN/MAX. WebGPU requires both factors to be one.
    if (operation === "min" || operation === "max") return { operation, srcFactor: "one", dstFactor: "one" };
    const srcFactor = factors[desc.getUint32(offset, true)], dstFactor = factors[desc.getUint32(offset + 4, true)];
    if (srcFactor && dstFactor) return { operation, srcFactor, dstFactor };
}

export function readBlend(desc: DataView): D3D1xBlendState | number {
    if (desc.getUint32(0, true)) return UNSUPPORTED; // alpha-to-coverage requires MSAA
    const writeMask = desc.getUint8(36);
    if (writeMask & ~15) return E_INVALIDARG;
    if (!desc.getUint32(8, true)) return { writeMask };
    const color = blendComponent(desc, 12), alpha = blendComponent(desc, 24);
    if (!color || !alpha) return UNSUPPORTED;
    const usesFactor = [color.srcFactor, color.dstFactor, alpha.srcFactor, alpha.dstFactor]
        .some(f => f === "constant" || f === "one-minus-constant");
    return { writeMask, blend: { color, alpha }, usesFactor };
}

export function readDepthState(desc: DataView): D3D1xDepthState | number {
    if (desc.getUint32(12, true)) return UNSUPPORTED; // stencil test
    if (!desc.getUint32(0, true)) return { depthWriteEnabled: false, depthCompare: "always" };
    const depthCompare = comparison[desc.getUint32(8, true) - 1], mask = desc.getUint32(4, true);
    if (!depthCompare || mask > 1) return E_INVALIDARG;
    return { depthWriteEnabled: !!mask, depthCompare };
}

export function readRaster(desc: DataView): D3D1xRasterState | number {
    const cull = cullMode[desc.getUint32(4, true) - 1];
    if (!cull) return E_INVALIDARG;
    if (desc.getUint32(0, true) !== 3 || !desc.getUint32(24, true) || desc.getUint32(36, true)) return UNSUPPORTED;
    const depthBiasClamp = desc.getFloat32(16, true), depthBiasSlopeScale = desc.getFloat32(20, true);
    if (!Number.isFinite(depthBiasClamp) || !Number.isFinite(depthBiasSlopeScale)) return E_INVALIDARG;
    return {
        frontFace: desc.getUint32(8, true) ? "ccw" : "cw", cullMode: cull, scissor: !!desc.getUint32(28, true),
        depthBias: desc.getInt32(12, true), depthBiasClamp, depthBiasSlopeScale,
    };
}
