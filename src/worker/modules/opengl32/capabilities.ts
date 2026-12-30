/**
 * What a context offers: version, GLSL version, extensions and limits, in one table.
 *
 * The set is a property of the context. Which one a context gets is decided here, in
 * `plainContextOffer` and `requestedContextOffer`; everything else reads the table. Drawing code
 * asks what is bound, never what kind of context it runs in.
 */

import { opengl32Module } from "../../api/opengl32.api";
import { openglIcdModule } from "../../api/openglicd.api";
import type { ModuleDescriptor } from "../../api/types";
import { ASSEMBLY_EXTENSIONS, driverFunctionOf, extensionsOfVersion, FRAGMENT_PROGRAM_SHADOW, GL_MAX_TEXTURE_MAX_ANISOTROPY } from "./extensions";
import type { OpenGLContext } from "./context";
import { DEFAULT_LIMITS } from "./glsl/builtins";
import {
    GL_MAX_3D_TEXTURE_SIZE, GL_MAX_ATTRIB_STACK_DEPTH, GL_MAX_CLIENT_ATTRIB_STACK_DEPTH, GL_MAX_CLIP_PLANES, GL_MAX_COLOR_ATTACHMENTS, GL_MAX_CUBE_MAP_TEXTURE_SIZE, GL_MAX_DRAW_BUFFERS, GL_MAX_TEXTURE_LOD_BIAS,
    GL_MAX_ELEMENTS_INDICES, GL_MAX_ELEMENTS_VERTICES, GL_MAX_LIGHTS, GL_MAX_MODELVIEW_STACK_DEPTH,
    GL_MAX_PROJECTION_STACK_DEPTH, GL_MAX_RENDERBUFFER_SIZE, GL_MAX_TEXTURE_SIZE, GL_MAX_TEXTURE_STACK_DEPTH, GL_MAX_TEXTURE_UNITS,
    GL_MAX_VIEWPORT_DIMS, MAX_ATTRIBUTE_STACK_DEPTH, MAX_COLOR_ATTACHMENTS, MAX_DRAW_BUFFERS, MAX_PIXEL_MAP_TABLE, MAX_SAMPLES, MAX_UNIFORM_BUFFER_BINDINGS, NAME_STACK_MAX_DEPTH, UNIFORM_OFFSET_ALIGNMENT,
} from "./constants";

const GL_MAX_LIST_NESTING = 0x0B31;
const GL_MAX_NAME_STACK_DEPTH = 0x0D37;

export interface GLCapabilities {
    readonly version: number;
    readonly versionString: string;
    /** GL_SHADING_LANGUAGE_VERSION, null without GLSL. */
    readonly shadingLanguage: string | null;
    /** Every name here must have all of its code behind it: an engine reads this string to choose
     *  a rendering path, and drops the fallback it would otherwise have drawn correctly. */
    readonly extensions: readonly string[];
    readonly limits: Readonly<Record<number, readonly number[]>>;
    /** Programs in the assembly language of GL_ARB_vertex_program and GL_ARB_fragment_program. */
    readonly assemblyPrograms: boolean;
}

/** Every WebGPU device has textures of this size. */
const MAX_TEXTURE_SIZE = 8192;
/** And volumes of this one. Without programs nothing samples them, so such a context does not promise any. */
const MAX_VOLUME_SIZE = 2048;

const LEGACY_LIMITS: GLCapabilities["limits"] = {
    [GL_MAX_TEXTURE_SIZE]: [MAX_TEXTURE_SIZE],
    [GL_MAX_TEXTURE_UNITS]: [2],
    [GL_MAX_NAME_STACK_DEPTH]: [NAME_STACK_MAX_DEPTH],
    [GL_MAX_LIST_NESTING]: [64],
    [GL_MAX_MODELVIEW_STACK_DEPTH]: [32],
    [GL_MAX_PROJECTION_STACK_DEPTH]: [32],
    [GL_MAX_TEXTURE_STACK_DEPTH]: [32],
    [GL_MAX_LIGHTS]: [8],
    [GL_MAX_CLIP_PLANES]: [6],
    [GL_MAX_VIEWPORT_DIMS]: [MAX_TEXTURE_SIZE, MAX_TEXTURE_SIZE],
    [GL_MAX_ATTRIB_STACK_DEPTH]: [MAX_ATTRIBUTE_STACK_DEPTH],
    [GL_MAX_CLIENT_ATTRIB_STACK_DEPTH]: [MAX_ATTRIBUTE_STACK_DEPTH],
    0x0D34: [MAX_PIXEL_MAP_TABLE], // GL_MAX_PIXEL_MAP_TABLE
    [GL_MAX_ELEMENTS_VERTICES]: [65536],
    [GL_MAX_ELEMENTS_INDICES]: [65536],
};

const { MaxVertexAttribs, MaxVertexUniformComponents, MaxFragmentUniformComponents, MaxVaryingFloats, MaxVertexTextureImageUnits,
    MaxCombinedTextureImageUnits, MaxTextureImageUnits, MaxTextureCoords } = DEFAULT_LIMITS;
/** Of one stage. */
const MAX_UNIFORM_BLOCKS = 12;
const MAX_UNIFORM_BLOCK_SIZE = 65536;
const blockComponents = MAX_UNIFORM_BLOCKS * MAX_UNIFORM_BLOCK_SIZE / 4;

/** What the GLSL translator and the buffer bindings are built for, by the GL_MAX_* name in the comment. */
const SHADER_LIMITS: GLCapabilities["limits"] = {
    0x8869: [MaxVertexAttribs],
    0x8B4A: [MaxVertexUniformComponents], 0x8B49: [MaxFragmentUniformComponents], 0x8B4B: [MaxVaryingFloats],
    // GL_MAX_VERTEX_TEXTURE_IMAGE_UNITS, COMBINED_TEXTURE_IMAGE_UNITS, TEXTURE_IMAGE_UNITS, TEXTURE_COORDS
    0x8B4C: [MaxVertexTextureImageUnits], 0x8B4D: [MaxCombinedTextureImageUnits], 0x8872: [MaxTextureImageUnits], 0x8871: [MaxTextureCoords],
    // GL_MAX_VERTEX_UNIFORM_BLOCKS, FRAGMENT_UNIFORM_BLOCKS, COMBINED_UNIFORM_BLOCKS, UNIFORM_BUFFER_BINDINGS
    0x8A2B: [MAX_UNIFORM_BLOCKS], 0x8A2D: [MAX_UNIFORM_BLOCKS], 0x8A2E: [MAX_UNIFORM_BLOCKS * 2], 0x8A2F: [MAX_UNIFORM_BUFFER_BINDINGS],
    // GL_MAX_UNIFORM_BLOCK_SIZE, GL_UNIFORM_BUFFER_OFFSET_ALIGNMENT, COMBINED_VERTEX_UNIFORM_COMPONENTS, COMBINED_FRAGMENT_UNIFORM_COMPONENTS
    0x8A30: [MAX_UNIFORM_BLOCK_SIZE], 0x8A34: [UNIFORM_OFFSET_ALIGNMENT],
    0x8A31: [MaxVertexUniformComponents + blockComponents], 0x8A33: [MaxFragmentUniformComponents + blockComponents],
};

// combine and dot3 are published in both spellings: the EXT and ARB versions share every token,
// and Quake 3 engines look for the EXT name only. env_add is spelled both ways as well.
const LEGACY_EXTENSIONS = [
    "GL_ARB_multitexture",
    "GL_EXT_compiled_vertex_array",
    "GL_EXT_draw_range_elements",
    "GL_ARB_texture_env_add",
    "GL_EXT_texture_env_add",
    "GL_ARB_texture_env_combine",
    "GL_EXT_texture_env_combine",
    "GL_ARB_texture_env_dot3",
    "GL_EXT_texture_env_dot3",
    "GL_ARB_texture_compression",
    "GL_EXT_texture_compression_s3tc",
    "GL_ARB_texture_compression_rgtc",
    "GL_EXT_texture_compression_latc",
] as const;

/** Units of the fixed functions where they run as programs. */
const PROGRAM_TEXTURE_UNITS = 4;

const NEWER_LIMITS: GLCapabilities["limits"] = {
    ...LEGACY_LIMITS, ...SHADER_LIMITS,
    [GL_MAX_TEXTURE_UNITS]: [PROGRAM_TEXTURE_UNITS],
    [GL_MAX_TEXTURE_MAX_ANISOTROPY]: [16],
    [GL_MAX_TEXTURE_LOD_BIAS]: [15],
    [GL_MAX_3D_TEXTURE_SIZE]: [MAX_VOLUME_SIZE],
    [GL_MAX_CUBE_MAP_TEXTURE_SIZE]: [MAX_TEXTURE_SIZE],
    [GL_MAX_COLOR_ATTACHMENTS]: [MAX_COLOR_ATTACHMENTS],
    [GL_MAX_DRAW_BUFFERS]: [MAX_DRAW_BUFFERS],
    [GL_MAX_RENDERBUFFER_SIZE]: [MAX_TEXTURE_SIZE],
    0x8D57: [MAX_SAMPLES], // GL_MAX_SAMPLES
    0x9111: [0x7FFFFFFF], // GL_MAX_SERVER_WAIT_TIMEOUT, in nanoseconds
};

/** Volumes and cube maps are part of 1.3, but the fixed functions have them only as programs. */
const PLAIN_PROGRAM_LIMITS: GLCapabilities["limits"] = {
    ...LEGACY_LIMITS,
    [GL_MAX_TEXTURE_UNITS]: [PROGRAM_TEXTURE_UNITS],
    [GL_MAX_3D_TEXTURE_SIZE]: [MAX_VOLUME_SIZE],
    [GL_MAX_CUBE_MAP_TEXTURE_SIZE]: [MAX_TEXTURE_SIZE],
    // GL_MAX_VERTEX_ATTRIBS, TEXTURE_IMAGE_UNITS, TEXTURE_COORDS
    0x8869: [MaxVertexAttribs], 0x8872: [MaxTextureImageUnits], 0x8871: [MaxTextureCoords],
};

const CAPABILITIES = {
    "1.3": { version: 13, versionString: "1.3.0", shadingLanguage: null, extensions: LEGACY_EXTENSIONS, limits: LEGACY_LIMITS, assemblyPrograms: false },
    "1.3 with programs": {
        version: 13, versionString: "1.3.0", shadingLanguage: null,
        extensions: [...LEGACY_EXTENSIONS, ...extensionsOfVersion(13, PLAIN_PROGRAM_LIMITS)], limits: PLAIN_PROGRAM_LIMITS, assemblyPrograms: true,
    },
    "3.2": {
        version: 32, versionString: "3.2.0", shadingLanguage: "1.50",
        extensions: [...LEGACY_EXTENSIONS, ...extensionsOfVersion(32, NEWER_LIMITS)], limits: NEWER_LIMITS, assemblyPrograms: true,
    },
} as const satisfies Record<string, GLCapabilities>;

export const GL_CONTEXT_CORE_PROFILE_BIT = 1;
export const GL_CONTEXT_COMPATIBILITY_PROFILE_BIT = 2;
const GL_CONTEXT_FLAG_FORWARD_COMPATIBLE_BIT = 1;
const GL_CONTEXT_FLAG_DEBUG_BIT = 2;

/** What one context was created with. */
export interface GLContextOffer {
    readonly set: keyof typeof CAPABILITIES;
    /** GL_CONTEXT_PROFILE_MASK, 0 before profiles existed. */
    readonly profile: number;
    /** GL_CONTEXT_FLAGS. */
    readonly flags: number;
}

export function capabilitiesOf(offer: GLContextOffer): GLCapabilities {
    return CAPABILITIES[offer.set];
}

/** What a query of a limit answers. WebGL2 promises textures of 2048 only, and what we draw into is a texture. */
export function limitOf({ offer, backend }: Pick<OpenGLContext, "offer" | "backend">, name: number): readonly number[] | undefined {
    const values = capabilitiesOf(offer).limits[name];
    const isSize = name === GL_MAX_TEXTURE_SIZE || name === GL_MAX_3D_TEXTURE_SIZE || name === GL_MAX_VIEWPORT_DIMS || name === GL_MAX_CUBE_MAP_TEXTURE_SIZE || name === GL_MAX_RENDERBUFFER_SIZE;
    if (backend && name === GL_MAX_DRAW_BUFFERS) return values?.map(value => Math.min(value, backend.getMaxDrawBuffers()));
    if (!backend || !values || !isSize) return values;
    return values.map(value => Math.min(value, backend.getMaxTextureSize()));
}

export const maxTextureSize = (ctx: OpenGLContext): number => limitOf(ctx, GL_MAX_TEXTURE_SIZE)![0];
/** Of every edge of a volume. */
export const maxVolumeSize = (ctx: OpenGLContext): number => Math.min(MAX_VOLUME_SIZE, maxTextureSize(ctx));

/** Texture units that glActiveTexture reaches. */
export function textureUnitsOf(offer: GLContextOffer): number {
    const { limits, shadingLanguage, assemblyPrograms } = capabilitiesOf(offer);
    return shadingLanguage ? MaxCombinedTextureImageUnits : assemblyPrograms ? MaxTextureImageUnits : limits[GL_MAX_TEXTURE_UNITS][0];
}

/** Sets of texture coordinates that glClientActiveTexture and glMultiTexCoord* reach. */
export function textureCoordinatesOf(offer: GLContextOffer): number {
    const { limits, shadingLanguage, assemblyPrograms } = capabilitiesOf(offer);
    return shadingLanguage || assemblyPrograms ? MaxTextureCoords : limits[GL_MAX_TEXTURE_UNITS][0];
}

/** They work next to the fixed functions, which the core profile does not have. */
export const hasAssemblyPrograms = (offer: GLContextOffer): boolean =>
    capabilitiesOf(offer).assemblyPrograms && offer.profile !== GL_CONTEXT_CORE_PROFILE_BIT;

export function extensionsOf(offer: GLContextOffer): readonly string[] {
    const names: string[] = [...capabilitiesOf(offer).extensions];
    if (hasAssemblyPrograms(offer)) names.push(...ASSEMBLY_EXTENSIONS, ...(names.includes(FRAGMENT_PROGRAM_SHADOW.needs) ? [FRAGMENT_PROGRAM_SHADOW.name] : []));
    if (offer.profile === GL_CONTEXT_COMPATIBILITY_PROFILE_BIT) names.push("GL_ARB_compatibility");
    return names;
}

// ---- Policy

const PLAIN_OFFER: GLContextOffer = { set: "1.3", profile: 0, flags: 0 };
const PLAIN_OFFER_WITH_PROGRAMS: GLContextOffer = { set: "1.3 with programs", profile: 0, flags: 0 };

/** With the worker flag `__gl32Contexts` = false a program finds no way to ask for a newer context: the other
 *  side of a comparison. */
export function newerContextsEnabled(): boolean {
    return (globalThis as { __gl32Contexts?: boolean }).__gl32Contexts !== false;
}

/** The context of wglCreateContext. A driver gives its newest compatible version here; titles that
 *  read GL_VERSION or the extensions to choose a renderer would change it, so raising this needs a run of
 *  the library. The development flag `__glPlainPrograms` is for such a run: assembly programs, and the
 *  fixed functions as programs. */
export function plainContextOffer(): GLContextOffer {
    return (globalThis as { __glPlainPrograms?: boolean }).__glPlainPrograms ? PLAIN_OFFER_WITH_PROGRAMS : PLAIN_OFFER;
}

export interface ContextRequest {
    major: number;
    minor: number;
    /** WGL_CONTEXT_FLAGS_ARB. */
    flags: number;
    /** WGL_CONTEXT_PROFILE_MASK_ARB. */
    profile: number;
}

export const WGL_CONTEXT_DEBUG_BIT = 1;
export const WGL_CONTEXT_FORWARD_COMPATIBLE_BIT = 2;
export const ERROR_INVALID_PARAMETER = 87;
export const ERROR_INVALID_VERSION_ARB = 0x2095;
export const ERROR_INVALID_PROFILE_ARB = 0x2096;

/** Last minor version of each major one. */
const LAST_MINOR = [-1, 5, 1, 3, 6];

/** The context of wglCreateContextAttribsARB, or the error it fails with. */
export function requestedContextOffer(request: ContextRequest): GLContextOffer | number {
    const { major, minor, flags, profile } = request;
    const wanted = major * 10 + minor;
    const forward = (flags & WGL_CONTEXT_FORWARD_COMPATIBLE_BIT) !== 0;
    if (flags & ~(WGL_CONTEXT_DEBUG_BIT | WGL_CONTEXT_FORWARD_COMPATIBLE_BIT)) return ERROR_INVALID_PARAMETER;
    if (minor < 0 || minor > (LAST_MINOR[major] ?? -1) || (forward && wanted < 30)) return ERROR_INVALID_VERSION_ARB;
    // Before 3.2 there are no profiles and the mask is ignored.
    if (wanted >= 32 && profile !== GL_CONTEXT_CORE_PROFILE_BIT && profile !== GL_CONTEXT_COMPATIBILITY_PROFILE_BIT) return ERROR_INVALID_PROFILE_ARB;
    if (wanted <= CAPABILITIES[PLAIN_OFFER.set].version) return plainContextOffer();
    if (!newerContextsEnabled() || wanted > CAPABILITIES["3.2"].version) return ERROR_INVALID_VERSION_ARB;
    const core = wanted >= 32 ? profile === GL_CONTEXT_CORE_PROFILE_BIT : forward;
    return {
        set: "3.2",
        profile: core ? GL_CONTEXT_CORE_PROFILE_BIT : GL_CONTEXT_COMPATIBILITY_PROFILE_BIT,
        flags: (forward ? GL_CONTEXT_FLAG_FORWARD_COMPATIBLE_BIT : 0) | (flags & WGL_CONTEXT_DEBUG_BIT ? GL_CONTEXT_FLAG_DEBUG_BIT : 0),
    };
}

// ---- Entry points

/** The pseudo module of the entry points that opengl32.dll does not export: on Windows they live in
 *  the driver, and only wglGetProcAddress knows them. */
export const DRIVER_MODULE = "openglicd";

const NEWER_CONTEXT_FUNCTIONS: readonly string[] = [
    "wglChoosePixelFormatARB", "wglGetPixelFormatAttribivARB", "wglGetPixelFormatAttribfvARB", "wglCreateContextAttribsARB",
];

/**
 * The function of the driver that a context hands out for a name, null for none. Programs that test
 * the pointer and not the version choose their renderer by it, so a context gives only what its
 * version and its extensions promise.
 */
export function driverFunction(offer: GLContextOffer, name: string): string | null {
    if (NEWER_CONTEXT_FUNCTIONS.includes(name)) return newerContextsEnabled() ? name : null;
    return driverFunctionOf(capabilitiesOf(offer).version, extensionsOf(offer), name);
}

const namesOf = (module: ModuleDescriptor): string[] => module.functions.map(({ name }) => name);
const DRIVER_ONLY_FUNCTIONS: ReadonlySet<string> = (() => {
    const names = new Set(namesOf(openglIcdModule));
    for (const name of namesOf(opengl32Module)) names.delete(name);
    return names;
})();

/** Whether only the driver declares a function. The module registers its handlers under both names, so
 *  a lookup in opengl32 would find a function that the context has just refused. */
export function isDriverOnlyFunction(name: string): boolean {
    return DRIVER_ONLY_FUNCTIONS.has(name);
}

export function wglExtensionsString(): string {
    const names = ["WGL_ARB_extensions_string", "WGL_EXT_extensions_string"];
    if (newerContextsEnabled()) names.push("WGL_ARB_pixel_format", "WGL_ARB_create_context", "WGL_ARB_create_context_profile");
    return names.join(" ");
}
