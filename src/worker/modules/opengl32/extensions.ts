/**
 * Extensions that newer versions of OpenGL contain, with everything that belongs to the name. Programs
 * look them up by name even where the version promises them. A context names one when it has all
 * of it, so a name cannot be there without its functions.
 */

import { ASSEMBLY_FUNCTIONS, FRAMEBUFFER_FUNCTIONS, OPENGL_FUNCTIONS } from "../../api/openglicd.api";
import { GL_MAX_CUBE_MAP_TEXTURE_SIZE, GL_MAX_DRAW_BUFFERS, GL_MAX_TEXTURE_LOD_BIAS } from "./constants";

export const GL_TEXTURE_MAX_ANISOTROPY = 0x84FE;
export const GL_MAX_TEXTURE_MAX_ANISOTROPY = 0x84FF;

interface Extension {
    /** The version that took it over, or the one it asks for. */
    readonly version: number;
    /** By the names that the version gives them. */
    readonly functions?: string;
    /** What the extension itself adds to these names. */
    readonly suffix?: "ARB" | "EXT";
    /** Functions that do something else than those of the version, by the names of the extension. */
    readonly own?: string;
    /** A GL_MAX_* value that tells what it can do. */
    readonly limit?: number;
}

const SECONDARY_COLOR_FUNCTIONS = ["b", "s", "i", "f", "d", "ub", "us", "ui"].map(type => `glSecondaryColor3${type} glSecondaryColor3${type}v`).join(" ") + " glSecondaryColorPointer";

const FRAMEBUFFER_OBJECT_FUNCTIONS = "glIsRenderbuffer glDeleteRenderbuffers glGenRenderbuffers glRenderbufferStorage glGetRenderbufferParameteriv glIsFramebuffer glDeleteFramebuffers"
    + " glGenFramebuffers glCheckFramebufferStatus glFramebufferTexture1D glFramebufferTexture2D glFramebufferTexture3D glFramebufferRenderbuffer glGetFramebufferAttachmentParameteriv glGenerateMipmap";

const EXTENSIONS: Readonly<Record<string, Extension>> = {
    GL_ARB_texture_cube_map: { version: 13, limit: GL_MAX_CUBE_MAP_TEXTURE_SIZE },
    GL_EXT_texture_filter_anisotropic: { version: 12, limit: GL_MAX_TEXTURE_MAX_ANISOTROPY },
    GL_EXT_multi_draw_arrays: { version: 14, functions: "glMultiDrawArrays glMultiDrawElements", suffix: "EXT" },
    GL_ARB_texture_env_crossbar: { version: 14 },
    GL_EXT_blend_color: { version: 14, functions: "glBlendColor", suffix: "EXT" },
    GL_EXT_blend_func_separate: { version: 14, functions: "glBlendFuncSeparate", suffix: "EXT" },
    GL_EXT_blend_minmax: { version: 14, functions: "glBlendEquation", suffix: "EXT" },
    GL_EXT_blend_subtract: { version: 14 },
    GL_EXT_blend_equation_separate: { version: 20, functions: "glBlendEquationSeparate", suffix: "EXT" },
    GL_EXT_fog_coord: { version: 14, functions: "glFogCoordf glFogCoordfv glFogCoordd glFogCoorddv glFogCoordPointer", suffix: "EXT" },
    GL_EXT_secondary_color: { version: 14, functions: SECONDARY_COLOR_FUNCTIONS, suffix: "EXT" },
    GL_EXT_stencil_wrap: { version: 14 },
    GL_EXT_texture_lod_bias: { version: 14, limit: GL_MAX_TEXTURE_LOD_BIAS },
    GL_ARB_vertex_buffer_object: {
        version: 15, suffix: "ARB",
        functions: "glBindBuffer glDeleteBuffers glGenBuffers glIsBuffer glBufferData glBufferSubData glGetBufferSubData"
            + " glMapBuffer glUnmapBuffer glGetBufferParameteriv glGetBufferPointerv",
    },
    GL_ARB_texture_border_clamp: { version: 14 },
    GL_ARB_texture_mirrored_repeat: { version: 14 },
    GL_SGIS_generate_mipmap: { version: 14 },
    GL_ARB_depth_texture: { version: 14 },
    GL_ARB_shadow: { version: 14 },
    GL_EXT_shadow_funcs: { version: 15 },
    GL_ARB_occlusion_query: {
        version: 15, suffix: "ARB",
        functions: "glGenQueries glDeleteQueries glIsQuery glBeginQuery glEndQuery glGetQueryiv glGetQueryObjectiv glGetQueryObjectuiv",
    },
    GL_ARB_draw_buffers: { version: 20, functions: "glDrawBuffers", suffix: "ARB", limit: GL_MAX_DRAW_BUFFERS },
    GL_ARB_texture_non_power_of_two: { version: 20 },
    GL_ARB_pixel_buffer_object: { version: 21 },
    GL_EXT_pixel_buffer_object: { version: 21 },
    GL_ARB_texture_swizzle: { version: 21 },
    GL_EXT_texture_swizzle: { version: 21 },
    GL_ARB_half_float_vertex: { version: 30 },
    GL_ARB_framebuffer_object: {
        version: 30,
        functions: `${FRAMEBUFFER_OBJECT_FUNCTIONS} glBindRenderbuffer glBindFramebuffer glRenderbufferStorageMultisample glFramebufferTextureLayer glBlitFramebuffer`,
    },
    GL_EXT_framebuffer_object: { version: 30, functions: FRAMEBUFFER_OBJECT_FUNCTIONS, suffix: "EXT", own: Object.values(FRAMEBUFFER_FUNCTIONS).join(" ") },
    GL_EXT_framebuffer_blit: { version: 30, functions: "glBlitFramebuffer", suffix: "EXT" },
    GL_EXT_framebuffer_multisample: { version: 30, functions: "glRenderbufferStorageMultisample", suffix: "EXT", limit: 0x8D57 }, // GL_MAX_SAMPLES
    GL_EXT_packed_depth_stencil: { version: 30 },
    GL_ARB_map_buffer_range: { version: 30, functions: "glMapBufferRange glFlushMappedBufferRange" },
    GL_ARB_vertex_array_object: { version: 30, functions: "glBindVertexArray glDeleteVertexArrays glGenVertexArrays glIsVertexArray" },
    GL_ARB_draw_instanced: { version: 31, functions: "glDrawArraysInstanced glDrawElementsInstanced", suffix: "ARB" },
    GL_ARB_copy_buffer: { version: 31, functions: "glCopyBufferSubData" },
    GL_ARB_uniform_buffer_object: {
        version: 31, limit: 0x8A2F, // GL_MAX_UNIFORM_BUFFER_BINDINGS
        functions: "glGetUniformIndices glGetActiveUniformsiv glGetActiveUniformName glGetUniformBlockIndex glGetActiveUniformBlockiv"
            + " glGetActiveUniformBlockName glBindBufferRange glBindBufferBase glGetIntegeri_v glUniformBlockBinding",
    },
    GL_ARB_draw_elements_base_vertex: {
        version: 32,
        functions: "glDrawElementsBaseVertex glDrawRangeElementsBaseVertex glDrawElementsInstancedBaseVertex glMultiDrawElementsBaseVertex",
    },
    GL_ARB_sync: {
        version: 32, limit: 0x9111, // GL_MAX_SERVER_WAIT_TIMEOUT
        functions: "glFenceSync glIsSync glDeleteSync glClientWaitSync glWaitSync glGetInteger64v glGetSynciv",
    },
};

const VERTEX_PROGRAM = "GL_ARB_vertex_program";
/** Assembly programs work next to the fixed functions, so the profile decides about them and not the version. A context has both names or none. */
export const ASSEMBLY_EXTENSIONS = [VERTEX_PROGRAM, "GL_ARB_fragment_program"] as const;
/** What a fragment program can do besides, in a context with this other extension. */
export const FRAGMENT_PROGRAM_SHADOW = { name: "GL_ARB_fragment_program_shadow", needs: "GL_ARB_shadow" } as const;

/** Version that brought each function of the driver. @transient(constant, derived from the descriptor table) */
const FUNCTION_VERSIONS: ReadonlyMap<string, number> = new Map(Object.entries(OPENGL_FUNCTIONS).flatMap(([version, functions]) =>
    Object.values(functions).flatMap(names => names.split(" ").map(name => [name, Number(version)] as const))));

const functionsOf = ({ functions }: Extension): string[] => functions?.split(" ") ?? [];

/** Generic attributes under the names of GL_ARB_vertex_program and GL_ARB_vertex_shader. */
const ATTRIBUTE_FUNCTIONS = Object.values(OPENGL_FUNCTIONS[20]).flatMap(names => names.split(" ")).filter(name => name.includes("VertexAttrib"));

/** Names that extensions gave their functions, with the extension of each and the function behind it. @transient(constant, derived from the tables) */
const SUFFIXED: ReadonlyMap<string, readonly [extension: string, name: string]> = new Map([
    ...ATTRIBUTE_FUNCTIONS.map(name => [`${name}ARB`, [VERTEX_PROGRAM, name]] as const),
    ...Object.values(ASSEMBLY_FUNCTIONS).flatMap(names => names.split(" ")).map(name => [name, [VERTEX_PROGRAM, name]] as const),
    ...Object.entries(EXTENSIONS).flatMap(([extension, content]) =>
        content.suffix ? functionsOf(content).map(name => [name + content.suffix, [extension, name]] as const) : []),
    ...Object.entries(EXTENSIONS).flatMap(([extension, { own }]) => own?.split(" ").map(name => [name, [extension, name]] as const) ?? []),
]);

/** What a context of this version and with these limits names. */
export function extensionsOfVersion(version: number, limits: Readonly<Record<number, readonly number[]>>): string[] {
    return Object.entries(EXTENSIONS).filter(([, content]) =>
        content.version <= version && (content.limit === undefined || content.limit in limits)
        && functionsOf(content).every(name => (FUNCTION_VERSIONS.get(name) ?? Infinity) <= version)).map(([name]) => name);
}

/** The function of the driver that a name stands for in a context of this version, null for none. */
export function driverFunctionOf(version: number, extensions: readonly string[], name: string): string | null {
    const [extension, unsuffixed] = SUFFIXED.get(name) ?? ["", name];
    if (extensions.includes(extension)) return unsuffixed;
    // Drivers give out the generic attributes with OpenGL 2.0, and programs that draw with GLSL call them without looking for an extension.
    if (extension && extension !== VERTEX_PROGRAM) return null;
    return (FUNCTION_VERSIONS.get(unsuffixed) ?? Infinity) <= version ? unsuffixed : null;
}
