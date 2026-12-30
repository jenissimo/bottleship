/** Draws every scene on WebGL2 and through opengl32 on WebGPU, in both executors, and compares the pixels. */

import type { WebGPUBackend } from "../../src/worker/backends/webgpu/webgpu-backend";
import { ASSEMBLY_PROGRAMS } from "./assembly-programs";
import { FIXED_FUNCTIONS } from "./fixed-functions";
import { BLITS } from "./blits";
import { CLEARS } from "./clears";
import { DEPTH_TEXTURES } from "./depth-textures";
import { DRAW_BUFFERS } from "./draw-buffers";
import { FRAMEBUFFERS, intoImages } from "./framebuffers";
import { MIPMAPS } from "./mipmaps";
import { OCCLUSION_QUERIES } from "./occlusion-queries";
import { PIXEL_BUFFERS } from "./pixel-buffers";
import { guestGL, referenceGL, SIZE, type ExecutorKind } from "./guest-gl";
import { SCENES, type Scene } from "./scenes";
import { TEXTURE_CHANGES } from "./texture-changes";
import { TEXTURE_FORMATS } from "./texture-formats";
import { TEXTURE_LEVELS } from "./texture-levels";
import { vertexByVertex } from "./vertex-by-vertex";
import { VOLUME_TEXTURES } from "./volume-textures";
import { WINDOW_PIXELS } from "./window-pixels";

const FORMAT: GPUTextureFormat = "bgra8unorm";
const SIMILAR = 12;

/** More than one sample per pixel changes the edges, so there only pixels among similar ones are compared. */
function amongSimilar(want: Uint8Array, pixel: number): boolean {
    const x = pixel % SIZE, y = Math.floor(pixel / SIZE);
    for (let ny = Math.max(0, y - 1); ny <= Math.min(SIZE - 1, y + 1); ny++) {
        for (let nx = Math.max(0, x - 1); nx <= Math.min(SIZE - 1, x + 1); nx++) {
            for (let k = 0; k < 4; k++) if (Math.abs(want[(ny * SIZE + nx) * 4 + k] - want[pixel * 4 + k]) > SIMILAR) return false;
        }
    }
    return true;
}

function difference(got: Uint8Array, want: Uint8Array, tolerance: number, scaled: boolean): string | null {
    let wrong = 0, first = "";
    for (let i = 0; i < want.length; i += 4) {
        if ([0, 1, 2, 3].every(k => Math.abs(got[i + k] - want[i + k]) <= tolerance) || (scaled && !amongSimilar(want, i / 4))) continue;
        if (!wrong++) first = `pixel ${(i / 4) % SIZE},${Math.floor(i / 4 / SIZE)}: got ${[...got.subarray(i, i + 4)]}, want ${[...want.subarray(i, i + 4)]}`;
    }
    return wrong ? `${wrong} pixels differ; ${first}` : null;
}

function reference(scene: Scene): Uint8Array {
    const gl = referenceGL();
    scene.draw(gl);
    const pixels = new Uint8Array(SIZE * SIZE * 4);
    gl.readPixels(0, 0, SIZE, SIZE, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    const error = gl.getError();
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    if (error) throw new Error(`WebGL2 error 0x${error.toString(16)}`);
    if (new Set(new Uint32Array(pixels.buffer)).size === 1) throw new Error("the reference has one colour, so the scene shows nothing");
    return pixels;
}

async function ours(device: GPUDevice, backend: WebGPUBackend, scene: Scene, kind: ExecutorKind, want: Uint8Array): Promise<string | null> {
    device.pushErrorScope("validation");
    let problem: string | null = null;
    try {
        const guest = guestGL(backend, kind, scene.context, scene.intoImage);
        if (scene.guest) await scene.guest(guest);
        else scene.draw(guest.gl);
        const error = guest.call("glGetError");
        const { pixels, lost, lostTextures, draws, encoded } = await guest.finish();
        problem = error ? `GL error 0x${error.toString(16)}` : difference(pixels, want, (scene.tolerance ?? 1) + (kind === "scaled" ? 1 : 0), kind === "scaled");
        const expectedLoss = scene.lost ?? 0;
        if (!problem && lost !== expectedLoss) problem = `${lost} frames asked for their objects, want ${expectedLoss}`;
        if (!problem && lostTextures && !expectedLoss) problem = `${lostTextures} frames asked for their textures`;
        if (!problem && encoded !== draws - expectedLoss) problem = `${encoded} of ${draws} draws were encoded`;
    } catch (error) {
        problem = String((error as Error)?.stack ?? error);
    }
    const invalid = await device.popErrorScope();
    return invalid ? invalid.message : problem;
}

/** Scenes with arrays in client memory or buffers, integers, conversions, every kind of primitive and state of the pipeline. */
const FREE = ["strip, fan and loop", "quads and polygons", "formats that WebGPU does not have", "doubles and colours with red and blue exchanged", "values without an array, integers, and missing components",
    "uniforms that change between draws", "two textures, filters and wrapping", "outlines of polygons", "stencil: references that differ need two draws", "culling, scissor and a viewport off the corner"];
/** What the switch for plain contexts turns on, which keep version 1.3 and have no fog coordinates. */
const IN_PLAIN_CONTEXTS = [...ASSEMBLY_PROGRAMS, ...FIXED_FUNCTIONS.filter(({ name, context }) => !context && !name.includes("fog"))].map((scene): Scene => ({ ...scene, name: `${scene.name}: in a plain context`, context: "plain with programs" }));
const OTHER_WAYS = vertexByVertex(FIXED_FUNCTIONS.filter(({ name }) => !/a texture matrix on one unit|glPushAttrib/.test(name)), [...ASSEMBLY_PROGRAMS, ...SCENES.filter(({ name }) => FREE.includes(name))]);

const INTO_IMAGES = intoImages([...SCENES, ...TEXTURE_CHANGES, ...ASSEMBLY_PROGRAMS, ...FIXED_FUNCTIONS, ...WINDOW_PIXELS]);

async function run(): Promise<unknown> {
    const adapter = await navigator.gpu?.requestAdapter();
    if (!adapter) throw new Error("no WebGPU adapter");
    const compression = "texture-compression-bc", hasBlocks = adapter.features.has(compression);
    // Eight targets of eight bytes for each sample.
    const bytes = Math.min(adapter.limits.maxColorAttachmentBytesPerSample, 64), counters = "float32-blendable" as GPUFeatureName;
    const requiredFeatures = ([compression, counters] as const).filter(name => adapter.features.has(name));
    const device = await adapter.requestDevice({ requiredFeatures, requiredLimits: { maxColorAttachmentBytesPerSample: bytes } });
    const context = new OffscreenCanvas(SIZE, SIZE).getContext("webgpu")!;
    context.configure({ device, format: FORMAT });
    const backendWith = (supportsBC: boolean): WebGPUBackend => ({
        getDevice: () => device, getContext: () => context, getQueue: () => device.queue, getFormat: () => FORMAT, supportsBC: () => supportsBC,
        getMaxTextureSize: () => device.limits.maxTextureDimension2D, getMaxDrawBuffers: () => bytes / 8,
    }) as unknown as WebGPUBackend;
    const results: { name: string; problems: string[] }[] = [];
    for (const scene of [...SCENES, ...TEXTURE_CHANGES, ...TEXTURE_LEVELS, ...TEXTURE_FORMATS, ...VOLUME_TEXTURES, ...ASSEMBLY_PROGRAMS, ...FIXED_FUNCTIONS, ...WINDOW_PIXELS, ...FRAMEBUFFERS, ...BLITS, ...DRAW_BUFFERS, ...CLEARS, ...MIPMAPS, ...DEPTH_TEXTURES, ...PIXEL_BUFFERS, ...(device.features.has(counters) ? OCCLUSION_QUERIES : []), ...INTO_IMAGES, ...IN_PLAIN_CONTEXTS, ...OTHER_WAYS]) {
        const problems: string[] = [];
        void fetch("/progress", { method: "POST", body: scene.name });
        try {
            const want = reference(scene);
            for (const kind of ["direct", "packet", "scaled"] as const) {
                // The resolution of an image is that of the program.
                if (kind === "scaled" && (scene.oneScale || scene.intoImage)) continue;
                for (const blocks of scene.blocks && hasBlocks ? [true, false] : [hasBlocks]) {
                    const problem = await ours(device, backendWith(blocks), scene, kind, want);
                    if (problem) problems.push(`${kind}${blocks === hasBlocks ? "" : " without formats for blocks"}: ${problem}`);
                }
            }
        } catch (error) {
            problems.push(String(error));
        }
        results.push({ name: scene.name, problems });
    }
    return { adapter: `${adapter.info.vendor} ${adapter.info.architecture}`, results };
}

const answer = await run().catch(error => ({ error: String(error?.stack ?? error) }));
await fetch("/result", { method: "POST", body: JSON.stringify(answer) });
