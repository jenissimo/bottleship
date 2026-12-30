/**
 * OpenGL introspection: the GL twin of textures()/captureFrame().
 *
 * - glFrame(): arm a one-shot capture, wait for the next present, and return the
 *   COMPLETED command stream decoded per draw — drawable size, the viewport and
 *   scissor that were active, the NDC bounding box the vertices actually cover,
 *   and the texcoord range. That triple ("where the guest asked to draw" vs
 *   "where the pixels land" vs "how big the framebuffer is") is what separates a
 *   projection bug from a viewport/render-target bug without guessing. It also
 *   names the two spaces apart: `drawable` is guest pixels (what every vp/scissor
 *   below is in), `render` is what that frame was rasterized at.
 * - glTextures()/glDumpTexture(id): the texture gallery + a PNG of one texture,
 *   so "is the quad wrong or is its texture wrong" is one call, not a theory. A
 *   renderbuffer is listed as well, with its name as an id below zero.
 */

import type { HarnessService } from "../service";
import { HarnessError, HarnessErrorCode } from "../rpc";
import { getModule } from "../serialize";
import { debugDumpPath } from "./screen";
import { encodePngBase64 } from "./textures";
import {
    CMD_I32, CMD_F32, VERT_FLOATS, GLDrawCommandType,
    CI_TYPE, CI_MODE, CI_VERT_OFFSET, CI_VERT_COUNT, CI_FLAGS, CI_TEX_ID0, CI_TEX_ID1,
    CI_SCISSOR_X, CI_SCISSOR_Y, CI_SCISSOR_W, CI_SCISSOR_H,
    CI_VP_X, CI_VP_Y, CI_VP_W, CI_VP_H, CI_CLEAR_MASK, CI_CLEAR_COMPONENTS, CI_CLEAR_STENCIL_MASK, CLEAR_PART, CI_COPY_TEX_ID, CI_COPY_TEX_IMAGE, CI_COPY_TEX_FLAGS, CI_COPY_TEX_SOURCE_ID, CI_COPY_TEX_SOURCE_IMAGE, COPY_FROM_IMAGE,
    CI_TARGET_WIDTH, CI_TARGET_HEIGHT, CI_TARGET_DEPTH_ID, CI_TARGET_DEPTH_IMAGE, CI_TARGET_OUTPUT_COUNT, CI_TARGET_OUTPUTS,
    CI_MIPMAPS_ID, CI_MIPMAPS_SIDES, CI_MIPMAPS_FIRST_SIDE, CI_MIPMAPS_END_SIDE, CI_MIPMAPS_BASE, CI_MIPMAPS_LAST, CI_MIPMAPS_REPEATED,
    CI_BLIT_MASK, CI_BLIT_FLAGS, CI_BLIT_FROM, CI_BLIT_TO, CI_BLIT_COLOR_ID, CI_BLIT_COLOR_IMAGE, CI_BLIT_DEPTH_ID, CI_BLIT_DEPTH_IMAGE, BLIT_FROM_WINDOW, BLIT_LINEAR, BLIT_SCISSOR, BLIT_ZOOM, CF_BLIT_TO, CI_BLIT_DEPTH_FUNC, CI_BLIT_KEPT_STENCIL,
    CI_TEXENV0, CI_TEXENV1, CI_COMBINE0_RGB, CI_COMBINE0_ALPHA, CI_COMBINE1_RGB, CI_COMBINE1_ALPHA,
    CF_ENV_COLOR0, CF_ENV_COLOR1,
    CI_BLEND_SRC, CI_BLEND_DST, CI_ALPHA_FUNC, CI_DEPTH_FUNC,
    CI_STENCIL_FUNC, CI_STENCIL_REF, CI_STENCIL_MASK, CI_STENCIL_FAIL,
    CI_STENCIL_ZFAIL, CI_STENCIL_ZPASS, CI_STENCIL_WRITE_MASK, CF_ALPHA_REF,
    DF_BLEND, DF_ALPHA_TEST, DF_STENCIL_TEST, DF_DEPTH_TEST, DF_DEPTH_MASK, DF_FOG,
    DF_COLOR_MASK_R, DF_COLOR_MASK_G, DF_COLOR_MASK_B, DF_COLOR_MASK_A,
    CI_PROGRAM_PIPELINE, CI_PROGRAM_FIRST, CI_PROGRAM_COUNT, CI_PROGRAM_BASE, CI_PROGRAM_INSTANCES, CI_PROGRAM_INDEX_BUFFER,
    CI_PROGRAM_INDEX_SIZE, CI_PROGRAM_LINKS, CI_PROGRAM_TEXTURE_COUNT, CI_PROGRAM_TEXTURES,
} from "../../modules/opengl32/context";
import { PipelineWord, TOPOLOGIES } from "../../modules/opengl32/pipeline-key";
import { armGLFrameCapture, cancelGLFrameCapture, takeGLFrameCapture, summarizeGLComponents, type GLFrameCapture, type GLFrameCaptureOptions } from "../../modules/opengl32/frame-capture";
import type { OpenGLContext } from "../../modules/opengl32/context";
import { isBlocks, unpackTexels } from "../../modules/opengl32/texel-layout";
import { mipChainOf, sidesOf } from "../../modules/opengl32/texture-object";
import { armGLWorkDigest, readGLWorkDigest, offGLWorkDigest, type GLWorkOptions } from "../../modules/opengl32/work-digest";

function glCtx(): OpenGLContext {
    const mod = getModule("opengl32") as { getContext?: () => OpenGLContext | null } | undefined;
    const ctx = mod?.getContext?.();
    if (!ctx) throw new HarnessError("no OpenGL context (game not using opengl32?)", HarnessErrorCode.UNSUPPORTED);
    return ctx;
}

const round = (v: number): number => Math.round(v * 1000) / 1000;

// ---- Texture environment decoding ----
//
// "Does this title actually take the GL_COMBINE path, and with what?" is not answerable
// from a screenshot — a wrong combiner and a missing one both just look wrong. These
// decoders print the per-draw texture environment the executor is about to run, which
// is the positive control for the combiner: a draw that reads `MODULATE` never entered
// it, and a draw that reads e.g. `MODULATE(TEXTURE.rgb, PREVIOUS.rgb) x2` did.

const TEX_ENV_MODE_NAMES: Record<number, string> = {
    0x2100: "MODULATE", 0x2101: "DECAL", 0x1E01: "REPLACE", 0x0104: "ADD",
    0x0BE2: "BLEND", 0x8570: "COMBINE",
};
const COMBINER_FN_NAMES = [
    "REPLACE", "MODULATE", "ADD", "ADD_SIGNED", "INTERPOLATE", "SUBTRACT", "DOT3_RGB", "DOT3_RGBA",
];
const COMBINER_FN_ARITY = [1, 2, 2, 2, 3, 2, 2, 2];
const COMBINER_SRC_NAMES = ["TEXTURE", "CONSTANT", "PRIMARY", "PREVIOUS"];
const COMBINER_OP_SUFFIX = [".rgb", ".1-rgb", ".a", ".1-a"];

function decodeCombinerWord(word: number): string {
    const fn = word & 15;
    const args: string[] = [];
    for (let a = 0; a < (COMBINER_FN_ARITY[fn] ?? 2); a++) {
        const src = (word >>> (4 + a * 4)) & 3;
        const op = (word >>> (6 + a * 4)) & 3;
        args.push(`${COMBINER_SRC_NAMES[src]}${COMBINER_OP_SUFFIX[op]}`);
    }
    const scale = 1 << ((word >>> 16) & 3);
    return `${COMBINER_FN_NAMES[fn]}(${args.join(", ")})${scale > 1 ? ` x${scale}` : ""}`;
}

function decodeTexEnv(
    mode: number, rgbWord: number, alphaWord: number, F: Float32Array, colorBase: number,
): unknown {
    const name = TEX_ENV_MODE_NAMES[mode] ?? "0x" + (mode >>> 0).toString(16);
    const constant = [F[colorBase], F[colorBase + 1], F[colorBase + 2], F[colorBase + 3]].map(round);
    if (mode === 0x0BE2) return { mode: name, constant };
    return mode === 0x8570 ? { mode: name, rgb: decodeCombinerWord(rgbWord), alpha: decodeCombinerWord(alphaWord), constant } : name;
}

/** Decode completed per-draw packet state; never consult the current UI context. */
export function describeGLDrawPacket(I: Int32Array, F: Float32Array, i: number, f: number) {
    const flags = I[i + CI_FLAGS]!;
    return {
        blend: { enabled: !!(flags & DF_BLEND), src: I[i + CI_BLEND_SRC], dst: I[i + CI_BLEND_DST] },
        alphaTest: { enabled: !!(flags & DF_ALPHA_TEST), func: I[i + CI_ALPHA_FUNC], ref: F[f + CF_ALPHA_REF] },
        depthFunc: I[i + CI_DEPTH_FUNC],
        depthTest: !!(flags & DF_DEPTH_TEST), depthWrite: !!(flags & DF_DEPTH_MASK),
        stencil: {
            enabled: !!(flags & DF_STENCIL_TEST), func: I[i + CI_STENCIL_FUNC], ref: I[i + CI_STENCIL_REF],
            mask: I[i + CI_STENCIL_MASK] >>> 0, fail: I[i + CI_STENCIL_FAIL],
            zfail: I[i + CI_STENCIL_ZFAIL], zpass: I[i + CI_STENCIL_ZPASS],
            writeMask: I[i + CI_STENCIL_WRITE_MASK] >>> 0,
        },
        colorMask: { r: !!(flags & DF_COLOR_MASK_R), g: !!(flags & DF_COLOR_MASK_G),
            b: !!(flags & DF_COLOR_MASK_B), a: !!(flags & DF_COLOR_MASK_A) },
    };
}

/** Render passes of a captured frame, and how many of them exist only because a rectangle of a texture changed. */
export function countGLPasses({ count, i32, textureChanges }: Pick<GLFrameCapture, "count" | "i32" | "textureChanges">): { all: number; afterRectangles: number } {
    const rectangles = new Set(textureChanges.filter(({ rectangle }) => rectangle).map(({ at }) => at));
    let all = 0, afterRectangles = 0, open = false;
    for (let k = 0; k < count; k++) {
        const type = i32[k * CMD_I32 + CI_TYPE], isClear = type === GLDrawCommandType.CLEAR;
        if (type === GLDrawCommandType.COPY_TEX_IMAGE) { all++; open = false; continue; }
        if (type === GLDrawCommandType.MIPMAPS) {
            const i = k * CMD_I32;
            if (!i32[i + CI_MIPMAPS_REPEATED]) all += (i32[i + CI_MIPMAPS_LAST] - i32[i + CI_MIPMAPS_BASE]) * (i32[i + CI_MIPMAPS_END_SIDE] - i32[i + CI_MIPMAPS_FIRST_SIDE]);
            open = false;
            continue;
        }
        if (isClear && !(i32[k * CMD_I32 + CI_CLEAR_MASK] & CLEAR_PART)) { all++; open = true; continue; }
        if (type === GLDrawCommandType.TARGET) open = false;
        if (type !== GLDrawCommandType.DRAW && type !== GLDrawCommandType.PROGRAM_DRAW && type !== GLDrawCommandType.BLIT && !isClear) continue;
        if (open && rectangles.has(k)) { afterRectangles++; open = false; }
        if (!open) all++;
        open = true;
    }
    return { all, afterRectangles };
}

export function registerGlCommands(svc: HarnessService): void {
    /** Absolute GL guest-present window; engine demo frames are an independent oracle. */
    svc.register("glWorkDigest", (args) => {
        const opts = (args[0] ?? {}) as GLWorkOptions & { phase?: "arm" | "read" | "off" };
        if (opts.phase === "off") return offGLWorkDigest();
        const ctx = glCtx();
        if (opts.phase === "arm") return armGLWorkDigest(ctx, opts);
        if (opts.phase !== undefined && opts.phase !== "read") throw new HarnessError("glWorkDigest phase must be arm|read|off", HarnessErrorCode.BAD_ARGS);
        return { ...readGLWorkDigest(ctx), currentFrame: ctx.frameId };
    });
    svc.register("glFrame", async (args) => {
        const opts = (args[0] ?? {}) as GLFrameCaptureOptions & { timeoutMs?: number };
        const ctx = glCtx(); // fail fast when the title is not GL
        armGLFrameCapture(opts, ctx);
        const deadline = Date.now() + (opts.timeoutMs ?? 3000);
        let cap = takeGLFrameCapture();
        while (!cap && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 16));
            cap = takeGLFrameCapture();
        }
        if (!cap) { cancelGLFrameCapture(); throw new HarnessError("no present within timeout (frame loop stalled?)", HarnessErrorCode.TIMEOUT); }

        const { i32: I, f32: F, verts } = cap;
        const commands: unknown[] = [];
        for (let k = 0; k < cap.count; k++) {
            const i = k * CMD_I32;
            const f = k * CMD_F32;
            const type = I[i + CI_TYPE];
            const vp = [I[i + CI_VP_X], I[i + CI_VP_Y], I[i + CI_VP_W], I[i + CI_VP_H]];
            if (type === GLDrawCommandType.VIEWPORT) { commands.push({ k, cmd: "VIEWPORT", vp }); continue; }
            if (type === GLDrawCommandType.SCISSOR) {
                commands.push({ k, cmd: "SCISSOR", scissor: [I[i + CI_SCISSOR_X], I[i + CI_SCISSOR_Y], I[i + CI_SCISSOR_W], I[i + CI_SCISSOR_H]] });
                continue;
            }
            if (type === GLDrawCommandType.PROGRAM_DRAW) {
                const pipeline = cap.pipelines.get(I[i + CI_PROGRAM_PIPELINE]);
                commands.push({
                    k, cmd: "PROGRAM_DRAW", program: pipeline?.[PipelineWord.PROGRAM], topology: TOPOLOGIES[pipeline?.[PipelineWord.TOPOLOGY] ?? -1],
                    first: I[i + CI_PROGRAM_FIRST], count: I[i + CI_PROGRAM_COUNT], baseVertex: I[i + CI_PROGRAM_BASE], instances: I[i + CI_PROGRAM_INSTANCES],
                    indexBuffer: I[i + CI_PROGRAM_INDEX_BUFFER], indexSize: I[i + CI_PROGRAM_INDEX_SIZE], flags: "0x" + (I[i + CI_FLAGS] >>> 0).toString(16),
                    pipeline: pipeline && [...pipeline],
                    // Buffer and offset of every vertex stream and uniform block, then the textures.
                    links: [...cap.links.subarray(I[i + CI_PROGRAM_LINKS], I[i + CI_PROGRAM_TEXTURES] + I[i + CI_PROGRAM_TEXTURE_COUNT])],
                    vp, scissor: [I[i + CI_SCISSOR_X], I[i + CI_SCISSOR_Y], I[i + CI_SCISSOR_W], I[i + CI_SCISSOR_H]],
                });
                continue;
            }
            if (type === GLDrawCommandType.COPY_TEX_IMAGE) {
                const source = I[i + CI_COPY_TEX_FLAGS] & COPY_FROM_IMAGE ? [I[i + CI_COPY_TEX_SOURCE_ID], I[i + CI_COPY_TEX_SOURCE_IMAGE]] : "window";
                commands.push({ k, cmd: "COPY_TEX_IMAGE", texId: I[i + CI_COPY_TEX_ID], image: I[i + CI_COPY_TEX_IMAGE], source });
                continue;
            }
            if (type === GLDrawCommandType.MIPMAPS) {
                commands.push({
                    k, cmd: "MIPMAPS", texId: I[i + CI_MIPMAPS_ID], from: I[i + CI_MIPMAPS_BASE], to: I[i + CI_MIPMAPS_LAST], repeated: I[i + CI_MIPMAPS_REPEATED] !== 0,
                    ...(I[i + CI_MIPMAPS_SIDES] > 1 ? { sides: [I[i + CI_MIPMAPS_FIRST_SIDE], I[i + CI_MIPMAPS_END_SIDE] - 1] } : {}),
                });
                continue;
            }
            if (type === GLDrawCommandType.TARGET) {
                const at = i + CI_TARGET_OUTPUTS;
                commands.push(I[i + CI_TARGET_WIDTH] ? {
                    k, cmd: "TARGET", size: [I[i + CI_TARGET_WIDTH], I[i + CI_TARGET_HEIGHT]],
                    // Pairs of texture and image.
                    outputs: [...I.subarray(at, at + 2 * I[i + CI_TARGET_OUTPUT_COUNT])], depthStencil: [I[i + CI_TARGET_DEPTH_ID], I[i + CI_TARGET_DEPTH_IMAGE]],
                } : { k, cmd: "TARGET", window: true });
                continue;
            }
            if (type === GLDrawCommandType.BLIT) {
                const blit = I[i + CI_BLIT_FLAGS];
                commands.push({
                    k, cmd: "BLIT", mask: "0x" + I[i + CI_BLIT_MASK].toString(16), linear: (blit & BLIT_LINEAR) !== 0,
                    from: [...I.subarray(i + CI_BLIT_FROM, i + CI_BLIT_TO)], to: [...I.subarray(i + CI_BLIT_TO, i + CI_BLIT_COLOR_ID)], scissor: blit & BLIT_SCISSOR ? [...I.subarray(i + CI_SCISSOR_X, i + CI_SCISSOR_X + 4)] : null,
                    source: blit & BLIT_FROM_WINDOW ? "window"
                        : { color: [I[i + CI_BLIT_COLOR_ID], I[i + CI_BLIT_COLOR_IMAGE]], depthStencil: [I[i + CI_BLIT_DEPTH_ID], I[i + CI_BLIT_DEPTH_IMAGE]] },
                    ...(blit & BLIT_ZOOM ? { zoomedTo: [...F.subarray(f + CF_BLIT_TO, f + CF_BLIT_TO + 4)], depthFunc: "0x" + I[i + CI_BLIT_DEPTH_FUNC].toString(16), keptStencil: "0x" + I[i + CI_BLIT_KEPT_STENCIL].toString(16) } : {}),
                });
                continue;
            }
            if (type === GLDrawCommandType.CLEAR) {
                const mask = I[i + CI_CLEAR_MASK];
                commands.push({
                    k, cmd: "CLEAR", mask: "0x" + (mask & ~CLEAR_PART).toString(16), color: [F[f], F[f + 1], F[f + 2], F[f + 3]].map(round),
                    ...(mask & CLEAR_PART ? { part: { components: "0x" + (I[i + CI_CLEAR_COMPONENTS] >>> 0).toString(16), stencilMask: I[i + CI_CLEAR_STENCIL_MASK], box: [...I.subarray(i + CI_SCISSOR_X, i + CI_SCISSOR_X + 4)] } } : {}),
                });
                continue;
            }
            const off = I[i + CI_VERT_OFFSET];
            const n = I[i + CI_VERT_COUNT];
            // Vertices reach the arena in CLIP space; /w gives the NDC the GPU sees.
            let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
            let s0 = Infinity, s1 = -Infinity, t0 = Infinity, t1 = -Infinity;
            for (let v = 0; v < n; v++) {
                const b = off + v * VERT_FLOATS;
                const w = verts[b + 3] || 1;
                const nx = verts[b] / w, ny = verts[b + 1] / w;
                if (nx < x0) x0 = nx; if (nx > x1) x1 = nx;
                if (ny < y0) y0 = ny; if (ny > y1) y1 = ny;
                const s = verts[b + 11], t = verts[b + 12];
                if (s < s0) s0 = s; if (s > s1) s1 = s;
                if (t < t0) t0 = t; if (t > t1) t1 = t;
            }
            // Where the NDC box lands on the drawable, given that viewport — the number
            // to compare against a screenshot.
            const vpW = vp[2] > 0 ? vp[2] : cap.drawableW;
            const vpH = vp[3] > 0 ? vp[3] : cap.drawableH;
            const px = (nx: number) => round(vp[0] + (nx + 1) * 0.5 * vpW);
            const py = (ny: number) => round(cap.drawableH - (vp[1] + (ny + 1) * 0.5 * vpH));
            commands.push({
                k, cmd: "DRAW", mode: I[i + CI_MODE], verts: n,
                tex0: I[i + CI_TEX_ID0], tex1: I[i + CI_TEX_ID1],
                env0: decodeTexEnv(I[i + CI_TEXENV0], I[i + CI_COMBINE0_RGB], I[i + CI_COMBINE0_ALPHA], F, f + CF_ENV_COLOR0),
                env1: decodeTexEnv(I[i + CI_TEXENV1], I[i + CI_COMBINE1_RGB], I[i + CI_COMBINE1_ALPHA], F, f + CF_ENV_COLOR1),
                flags: "0x" + (I[i + CI_FLAGS] >>> 0).toString(16),
                ...describeGLDrawPacket(I, F, i, f),
                vertexColor: summarizeGLComponents(verts, off, n, 4, 4),
                normalRange: (I[i + CI_FLAGS] & DF_FOG) ? null : summarizeGLComponents(verts, off, n, 8, 3),
                normalRangeNote: (I[i + CI_FLAGS] & DF_FOG) ? "Fog reuses nx in the completed arena; use drawEmissions[].normal captured before transform" : "Object-space input normals; no lighting is inferred from this range",
                emissions: cap.drawEmissions.map((emission, index) => emission.commandIndex === k ? index : -1).filter(index => index >= 0),
                vp, scissor: [I[i + CI_SCISSOR_X], I[i + CI_SCISSOR_Y], I[i + CI_SCISSOR_W], I[i + CI_SCISSOR_H]],
                ndc: n ? [round(x0), round(x1), round(y0), round(y1)] : null,
                screen: n ? [px(x0), px(x1), py(y1), py(y0)] : null,
                st: n ? [round(s0), round(s1), round(t0), round(t1)] : null,
            });
        }
        // Both spaces, named: `drawable` is what the guest thinks it draws into (and what
        // every vp/scissor above is in), `render` is what it was rasterized at.
        const space = ctx.executor?.getRenderSpace?.();
        return {
            frameId: cap.frameId,
            drawable: [cap.drawableW, cap.drawableH],
            render: space ? [space.renderW, space.renderH] : null,
            internalScale: space ? Math.round(space.scale * 1000) / 1000 : null,
            count: cap.count, commands,
            passes: countGLPasses(cap), textureChanges: cap.textureChanges,
            drawEmissions: cap.drawEmissions,
            emissionCoverage: cap.emissionCoverage,
        };
    });

    svc.register("glTextures", () => {
        const ctx = glCtx();
        const out: unknown[] = [];
        for (const [id, t] of ctx.textures) {
            const image = t.images[t.baseLevel * sidesOf(t.target)], chain = mipChainOf(t, true);
            out.push({
                id, sides: sidesOf(t.target), layout: image?.layout ?? null, width: image?.width ?? 0, height: image?.height ?? 0, internalFormat: "0x" + ((image?.internalFormat ?? 0) >>> 0).toString(16),
                levels: chain?.count ?? 0, minFilter: "0x" + t.minFilter.toString(16),
            });
        }
        return out;
    });

    svc.register("glDumpTexture", async (args) => {
        const id = (args[0] as number) >>> 0;
        const image = glCtx().textures.get(id)?.images[(args[1] as number | undefined) ?? 0];
        if (!image) throw new HarnessError(`no GL texture ${id}`, HarnessErrorCode.NOT_FOUND);
        if (!image.data) throw new HarnessError(`GL texture ${id} has no CPU copy`, HarnessErrorCode.UNSUPPORTED);
        const { width, height, internalFormat, layout } = image;
        const data = isBlocks(layout) ? unpackTexels(image.data, width, height, internalFormat) : image.data;
        const base64 = await encodePngBase64(data, width, height);
        const name = `gltex-${id}`;
        (self as unknown as Worker).postMessage({ type: "debug_png_dump", name, base64 });
        return { id, width, height, saved: debugDumpPath(name) };
    });
}
