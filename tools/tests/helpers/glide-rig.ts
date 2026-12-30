/**
 * glide2x over a guest memory of its own and a renderer that only keeps what it is given.
 * Like the real one it runs the draws of a frame after all of the frame's uploads and deletions.
 */
import { Mem } from "../../../src/worker/core/memory/mem-accessor";
import { createGlideContext, type GlideContext } from "../../../src/worker/modules/glide2x/context";
import { createDrawExports } from "../../../src/worker/modules/glide2x/draw";
import { createHardwareExports } from "../../../src/worker/modules/glide2x/hardware";
import { createStateExports } from "../../../src/worker/modules/glide2x/state";
import { createTextureExports } from "../../../src/worker/modules/glide2x/texture";

export interface GlideUpload { handle: number; width: number; height: number; levels: Uint8Array[] }

const VERTICES = 0x100, TEX_INFO = 0x200;

export function glideRig(process: unknown = {}) {
    const guest = new Uint8Array(0x200000);
    Mem.bind(() => guest);
    const view = new DataView(guest.buffer);
    const context: GlideContext = createGlideContext(process as never);
    const gpu = new Map<number, GlideUpload>();
    const uploads: GlideUpload[] = [];
    const draws: Array<{ handle: number; textured: boolean }> = [];

    context.winOpen = true;
    context.executor = {
        uploadTexture: (handle: number, width: number, height: number, _format: number, levels: Uint8Array[]) => {
            const upload = { handle, width, height, levels };
            uploads.push(upload);
            gpu.set(handle, upload);
        },
        deleteTexture: (handle: number) => { gpu.delete(handle); },
    } as never;
    const pushDraw = context.stream.pushDraw.bind(context.stream);
    context.stream.pushDraw = command => {
        draws.push({ handle: command.textureHandle, textured: command.useTexture });
        pushDraw(command);
    };

    const exports = {
        ...createHardwareExports(context), ...createStateExports(context),
        ...createTextureExports(context), ...createDrawExports(context),
    };
    /** Calls an export by its name without the decoration. */
    const call = (name: string, ...args: number[]): number => {
        const key = Object.keys(exports).find(key => key.startsWith(`_${name}@`));
        if (!key) throw new Error(`glide2x has no ${name}`);
        if (Number(key.split("@")[1]) !== args.length * 4) throw new Error(`${key} called with ${args.length} arguments`);
        return exports[key]!(null as never, null as never, args as never) as number;
    };
    const texInfo = (smallLod: number, largeLod: number, aspect: number, format: number, data = 0): number => {
        [smallLod, largeLod, aspect, format, data].forEach((value, i) => view.setUint32(TEX_INFO + i * 4, value >>> 0, true));
        return TEX_INFO;
    };
    // Colour and alpha are the texture's: GR_COMBINE_FUNCTION_SCALE_OTHER, factor ONE, other TEXTURE.
    call("grColorCombine", 3, 8, 1, 1, 0);
    call("grAlphaCombine", 3, 8, 1, 1, 0);

    return {
        guest, view, context, gpu, uploads, draws, exports, call, texInfo,
        draw: () => call("grDrawTriangle", VERTICES, VERTICES, VERTICES),
        /** Ends the frame: the texture each of its draws read, or null for a draw without one. */
        endFrame(): Array<GlideUpload | null> {
            const seen = draws.map(draw => {
                if (!draw.textured) return null;
                const texture = gpu.get(draw.handle);
                if (!texture) throw new Error(`a draw reads texture ${draw.handle}, which is not there`);
                return texture;
            });
            draws.length = 0;
            context.stream.reset();
            context.frameSnapshot.frameId++;
            return seen;
        },
    };
}

/** The first texel of a level as "r,g,b,a". */
export function texel(texture: GlideUpload | null, level = 0, index = 0): string {
    return texture ? [...texture.levels[level]!.subarray(index * 4, index * 4 + 4)].join() : "none";
}
