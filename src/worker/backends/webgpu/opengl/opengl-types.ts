import type { GLCommandStream } from "../../../modules/opengl32/context";
import type { GLTextureObject } from "../../../modules/opengl32/texture-object";
import type { GLFramePacket } from "../../../modules/opengl32/frame-data";

export interface OpenGLFrameInput {
    commands: GLCommandStream;
    /** Backing store of the frame vertex arena; DRAW records index into it. */
    vertArena: Float32Array;
    /** Live prefix to transfer when the backing arena is reused by the front. */
    usedVertices?: number;
    textures: Map<number, GLTextureObject>;
    /** What the PROGRAM_DRAW records point at. */
    programs?: GLFramePacket | null;
    /** The occlusion queries that have ended (GLQuery.number), undefined for none. */
    queries?: readonly number[];
}
