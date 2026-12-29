/** CLEAR records. The start of a pass clears whole images; a scissor box and masks need a draw. */

import { GL_COLOR_BUFFER_BIT, GL_DEPTH_BUFFER_BIT, GL_STENCIL_BUFFER_BIT } from "../../../modules/opengl32/constants";
import {
    CF_CLEAR_A, CF_CLEAR_B, CF_CLEAR_DEPTH, CF_CLEAR_G, CF_CLEAR_R, CI_CLEAR_COMPONENTS, CI_CLEAR_MASK, CI_CLEAR_STENCIL, CI_CLEAR_STENCIL_MASK, CI_SCISSOR_H,
    CI_SCISSOR_W, CI_SCISSOR_X, CI_SCISSOR_Y, CLEAR_PART, CMD_F32, CMD_I32, type GLCommandStream,
} from "../../../modules/opengl32/context";
import { OUTPUT_BITS } from "../../../modules/opengl32/draw-target";
import { DEPTH_LAYOUT } from "../../../modules/opengl32/texel-layout";
import { unit, type OpenGLPasses, type PassTarget } from "./opengl-passes";
import { scissorRect } from "./opengl-render-space";

const LAST = (1 << OUTPUT_BITS) - 1;
const BLEND: GPUBlendState = { color: { srcFactor: "constant", dstFactor: "zero" }, alpha: { srcFactor: "constant", dstFactor: "zero" } };
const REPLACE: GPUStencilFaceState = { compare: "always", passOp: "replace" };

/** Whether every output loses all of its components or none. */
export function isWhole(cleared: number, components: number): boolean {
    for (; cleared; cleared >>>= OUTPUT_BITS, components >>>= OUTPUT_BITS) if (cleared & LAST && (cleared ^ components) & LAST) return false;
    return true;
}

/** One triangle for all of a target. The values are no uniforms: the colour is the blend constant, and the depth both ends of the viewport's range. */
export const clearShader = (outputs: number): string => /* wgsl */`
@vertex fn vertexMain(@builtin(vertex_index) corner: u32) -> @builtin(position) vec4f {
    return vec4f(f32(corner & 1u) * 4.0 - 1.0, f32(corner >> 1u) * 4.0 - 1.0, 0.0, 1.0);
}
${outputs ? `
struct Colors { ${Array.from({ length: outputs }, (_, output) => `@location(${output}) color${output}: vec4f`).join(", ")} }
@fragment fn fragmentMain() -> Colors { return Colors(${Array(outputs).fill("vec4f(1.0)").join(", ")}); }` : ""}`;

export class OpenGLClearer {
    private readonly pipelines = new Map<string, GPURenderPipeline>();

    constructor(readonly device: GPUDevice) {}

    clear(passes: OpenGLPasses, { i32: I, f32: F }: GLCommandStream, command: number): void {
        const { target } = passes, i = command * CMD_I32, f = command * CMD_F32, mask = I[i + CI_CLEAR_MASK];
        if (!target) return;
        const { guestW, guestH, scale, renderW, renderH, bottomUp } = target, isPart = (mask & CLEAR_PART) !== 0;
        const box = isPart ? scissorRect(I[i + CI_SCISSOR_X], I[i + CI_SCISSOR_Y], I[i + CI_SCISSOR_W], I[i + CI_SCISSOR_H], guestW, guestH, scale, renderW, renderH, bottomUp) : null;
        if (isPart && !box) return;
        const components = !(mask & GL_COLOR_BUFFER_BIT) ? 0 : isPart ? I[i + CI_CLEAR_COMPONENTS] : target.components;
        const stencilMask = !(mask & GL_STENCIL_BUFFER_BIT) ? 0 : isPart ? I[i + CI_CLEAR_STENCIL_MASK] : 0xFF, clearsDepth = (mask & GL_DEPTH_BUFFER_BIT) !== 0;
        const color = { r: unit(F[f + CF_CLEAR_R]), g: unit(F[f + CF_CLEAR_G]), b: unit(F[f + CF_CLEAR_B]), a: unit(F[f + CF_CLEAR_A]) };
        const depth = unit(F[f + CF_CLEAR_DEPTH]), stencil = I[i + CI_CLEAR_STENCIL] & 0xFF;
        if (!box || (box.w === renderW && box.h === renderH && (!stencilMask || stencilMask === 0xFF) && isWhole(components, target.components))) {
            passes.clear({ components, color, depth: clearsDepth ? depth : null, stencil: stencilMask ? stencil : null });
            return;
        }
        const pass = passes.begin(target);
        pass.setPipeline(this.pipelineFor(target, components, clearsDepth, stencilMask));
        pass.setViewport(0, 0, renderW, renderH, depth, depth);
        pass.setScissorRect(box.x, box.y, box.w, box.h);
        pass.setBlendConstant(color);
        pass.setStencilReference(stencil);
        pass.draw(3);
    }

    private pipelineFor({ format, colors, outputSet, depthStencil, samples }: PassTarget, components: number, clearsDepth: boolean, stencilMask: number): GPURenderPipeline {
        const name = [format, outputSet, components, +!!depthStencil, samples, +clearsDepth, stencilMask].join("|");
        let pipeline = this.pipelines.get(name);
        if (!pipeline) {
            const { device } = this, module = device.createShaderModule({ label: "OpenGL clear", code: clearShader(colors.length) });
            this.pipelines.set(name, pipeline = device.createRenderPipeline({
                label: "OpenGL clear", layout: device.createPipelineLayout({ bindGroupLayouts: [] }),
                vertex: { module, entryPoint: "vertexMain" },
                fragment: colors.length ? {
                    module, entryPoint: "fragmentMain",
                    targets: colors.map((view, output) => view && { format, blend: BLEND, writeMask: components >>> output * OUTPUT_BITS & LAST }),
                } : undefined,
                multisample: { count: samples || 1 },
                depthStencil: depthStencil ? {
                    format: DEPTH_LAYOUT, depthWriteEnabled: clearsDepth, depthCompare: "always", stencilFront: REPLACE, stencilBack: REPLACE, stencilWriteMask: stencilMask,
                } : undefined,
            }));
        }
        return pipeline;
    }
}
