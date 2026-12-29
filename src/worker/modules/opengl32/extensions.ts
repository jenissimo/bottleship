/**
 * Extensions that newer versions of OpenGL contain, with everything that belongs to the name. Programs
 * look them up by name even where the version promises them. A context names one when it has all
 * of it, so a name cannot be there without its functions.
 */

import { OPENGL_FUNCTIONS } from "../../api/openglicd.api";

export const GL_TEXTURE_MAX_ANISOTROPY = 0x84FE;
export const GL_MAX_TEXTURE_MAX_ANISOTROPY = 0x84FF;

interface Extension {
    /** The version that took it over, or the one it asks for. */
    readonly version: number;
    /** By the names that the version gives them. */
    readonly functions?: string;
    /** What the extension itself adds to these names. */
    readonly suffix?: "ARB" | "EXT";
    /** A GL_MAX_* value that tells what it can do. */
    readonly limit?: number;
}

const EXTENSIONS: Readonly<Record<string, Extension>> = {
    GL_EXT_texture_filter_anisotropic: { version: 12, limit: GL_MAX_TEXTURE_MAX_ANISOTROPY },
    GL_EXT_multi_draw_arrays: { version: 14, functions: "glMultiDrawArrays glMultiDrawElements", suffix: "EXT" },
    GL_ARB_vertex_buffer_object: {
        version: 15, suffix: "ARB",
        functions: "glBindBuffer glDeleteBuffers glGenBuffers glIsBuffer glBufferData glBufferSubData glGetBufferSubData"
            + " glMapBuffer glUnmapBuffer glGetBufferParameteriv glGetBufferPointerv",
    },
    GL_ARB_texture_border_clamp: { version: 14 },
    GL_ARB_texture_mirrored_repeat: { version: 14 },
    GL_ARB_texture_non_power_of_two: { version: 20 },
    GL_ARB_texture_swizzle: { version: 21 },
    GL_EXT_texture_swizzle: { version: 21 },
    GL_ARB_half_float_vertex: { version: 30 },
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

/** Version that brought each function of the driver. @transient(constant, derived from the descriptor table) */
const FUNCTION_VERSIONS: ReadonlyMap<string, number> = new Map(Object.entries(OPENGL_FUNCTIONS).flatMap(([version, functions]) =>
    Object.values(functions).flatMap(names => names.split(" ").map(name => [name, Number(version)] as const))));

const functionsOf = ({ functions }: Extension): string[] => functions?.split(" ") ?? [];

/** Generic attributes under the names of GL_ARB_vertex_program and GL_ARB_vertex_shader. Drivers give these out
 *  with OpenGL 2.0, and programs that draw with GLSL call them without looking for either extension. */
const ATTRIBUTE_FUNCTIONS = Object.values(OPENGL_FUNCTIONS[20]).flatMap(names => names.split(" ")).filter(name => name.includes("VertexAttrib"));

/** Names with a suffix, the extension that brings each ("" for none) and the function behind it. @transient(constant, derived from the tables) */
const SUFFIXED: ReadonlyMap<string, readonly [extension: string, name: string]> = new Map([
    ...ATTRIBUTE_FUNCTIONS.map(name => [`${name}ARB`, ["", name]] as const),
    ...Object.entries(EXTENSIONS).flatMap(([extension, content]) =>
        content.suffix ? functionsOf(content).map(name => [name + content.suffix, [extension, name]] as const) : []),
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
    if (extension && !extensions.includes(extension)) return null;
    return (FUNCTION_VERSIONS.get(unsuffixed) ?? Infinity) <= version ? unsuffixed : null;
}
