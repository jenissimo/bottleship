import { GLCommandStream, GLTextureObject } from "../../../modules/opengl32/context";

export interface OpenGLFrameInput {
    commands: GLCommandStream;
    /** Backing store of the frame vertex arena; DRAW records index into it. */
    vertArena: Float32Array;
    /** Live prefix to transfer when the backing arena is reused by the front. */
    usedVertices?: number;
    textures: Map<number, GLTextureObject>;
}
