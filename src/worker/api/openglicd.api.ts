/**
 * Entry points of the OpenGL driver: everything opengl32.dll does not export itself. They have no
 * module image and are reached through wglGetProcAddress only (modules/opengl32/capabilities.ts
 * decides which context gets which).
 */

import type { FunctionDescriptor, ModuleDescriptor, ParameterDescriptor } from "./types";

/**
 * OpenGL functions by the version that brought them, then by their parameters: u and i are 32-bit
 * integers, w a 64-bit one, f a float, d a double, p a pointer; "=" stands for a result.
 */
export const OPENGL_FUNCTIONS: Readonly<Record<number, Readonly<Record<string, string>>>> = {
    14: {
        "u": "glBlendEquation",
        "uuuu": "glBlendFuncSeparate",
        "ffff": "glBlendColor",
        "uppi": "glMultiDrawArrays",
        "upupi": "glMultiDrawElements",
        "iii": "glSecondaryColor3b glSecondaryColor3s glSecondaryColor3i", "uuu": "glSecondaryColor3ub glSecondaryColor3us glSecondaryColor3ui",
        "fff": "glSecondaryColor3f", "ddd": "glSecondaryColor3d", "f": "glFogCoordf", "d": "glFogCoordd",
        "p": "glSecondaryColor3bv glSecondaryColor3sv glSecondaryColor3iv glSecondaryColor3ubv glSecondaryColor3usv glSecondaryColor3uiv"
            + " glSecondaryColor3fv glSecondaryColor3dv glFogCoordfv glFogCoorddv",
        "iuip": "glSecondaryColorPointer",
        "uip": "glFogCoordPointer",
    },
    15: {
        "u": "glEndQuery",
        "uu": "glBindBuffer glBeginQuery",
        "ip": "glDeleteBuffers glGenBuffers glDeleteQueries glGenQueries",
        "u=": "glIsBuffer glUnmapBuffer glIsQuery",
        "uipu": "glBufferData",
        "uiip": "glBufferSubData glGetBufferSubData",
        "uu=": "glMapBuffer",
        "uup": "glGetBufferParameteriv glGetBufferPointerv glGetQueryiv glGetQueryObjectiv glGetQueryObjectuiv",
    },
    20: {
        "=": "glCreateProgram",
        "ip": "glDrawBuffers",
        "u=": "glCreateShader glIsProgram glIsShader",
        "u": "glCompileShader glDeleteProgram glDeleteShader glDisableVertexAttribArray glEnableVertexAttribArray glLinkProgram glUseProgram glValidateProgram",
        "uu": "glAttachShader glBlendEquationSeparate glDetachShader glStencilMaskSeparate",
        "uuiu": "glStencilFuncSeparate",
        "uuuu": "glStencilOpSeparate",
        "up=": "glGetAttribLocation glGetUniformLocation",
        "uup": "glBindAttribLocation glGetProgramiv glGetShaderiv glGetVertexAttribdv glGetVertexAttribfv glGetVertexAttribiv glGetVertexAttribPointerv",
        "uip": "glGetUniformfv glGetUniformiv",
        "uipp": "glGetAttachedShaders glGetProgramInfoLog glGetShaderInfoLog glGetShaderSource glShaderSource",
        "uuipppp": "glGetActiveAttrib glGetActiveUniform",
        "uiuuip": "glVertexAttribPointer",
        "if": "glUniform1f", "iff": "glUniform2f", "ifff": "glUniform3f", "iffff": "glUniform4f",
        "ii": "glUniform1i", "iii": "glUniform2i", "iiii": "glUniform3i", "iiiii": "glUniform4i",
        "iip": "glUniform1fv glUniform2fv glUniform3fv glUniform4fv glUniform1iv glUniform2iv glUniform3iv glUniform4iv",
        "iiup": "glUniformMatrix2fv glUniformMatrix3fv glUniformMatrix4fv",
        "uf": "glVertexAttrib1f", "uff": "glVertexAttrib2f", "ufff": "glVertexAttrib3f", "uffff": "glVertexAttrib4f",
        "ud": "glVertexAttrib1d", "udd": "glVertexAttrib2d", "uddd": "glVertexAttrib3d", "udddd": "glVertexAttrib4d",
        "ui": "glVertexAttrib1s", "uii": "glVertexAttrib2s", "uiii": "glVertexAttrib3s", "uiiii": "glVertexAttrib4s", "uuuuu": "glVertexAttrib4Nub",
        "up": "glVertexAttrib1fv glVertexAttrib2fv glVertexAttrib3fv glVertexAttrib4fv glVertexAttrib1dv glVertexAttrib2dv glVertexAttrib3dv glVertexAttrib4dv"
            + " glVertexAttrib1sv glVertexAttrib2sv glVertexAttrib3sv glVertexAttrib4sv glVertexAttrib4bv glVertexAttrib4iv glVertexAttrib4ubv glVertexAttrib4uiv"
            + " glVertexAttrib4usv glVertexAttrib4Nbv glVertexAttrib4Niv glVertexAttrib4Nsv glVertexAttrib4Nubv glVertexAttrib4Nuiv glVertexAttrib4Nusv",
    },
    21: {
        "iiup": "glUniformMatrix2x3fv glUniformMatrix2x4fv glUniformMatrix3x2fv glUniformMatrix3x4fv glUniformMatrix4x2fv glUniformMatrix4x3fv",
    },
    30: {
        "u": "glBindVertexArray glGenerateMipmap",
        "u=": "glIsVertexArray glIsFramebuffer glIsRenderbuffer glCheckFramebufferStatus",
        "ip": "glDeleteVertexArrays glGenVertexArrays glDeleteFramebuffers glGenFramebuffers glDeleteRenderbuffers glGenRenderbuffers",
        "uu=": "glGetStringi glIsEnabledi",
        "up=": "glGetFragDataLocation",
        "uuu": "glBindBufferBase glVertexAttribI2ui",
        "uuuuu": "glColorMaski glVertexAttribI4ui",
        "uuii": "glRenderbufferStorage",
        "uiuii": "glRenderbufferStorageMultisample",
        "iiiiiiiiuu": "glBlitFramebuffer",
        "uuuui": "glFramebufferTexture1D glFramebufferTexture2D",
        "uuuuii": "glFramebufferTexture3D",
        "uuup": "glGetFramebufferAttachmentParameteriv",
        "uuuii": "glBindBufferRange glFramebufferTextureLayer",
        "uup": "glBindFragDataLocation glGetIntegeri_v glGetBooleani_v glGetVertexAttribIiv glGetVertexAttribIuiv glGetRenderbufferParameteriv",
        "uip": "glGetUniformuiv glClearBufferfv glClearBufferiv glClearBufferuiv",
        "uifi": "glClearBufferfi",
        "uii": "glFlushMappedBufferRange glVertexAttribI2i",
        "uiiu=": "glMapBufferRange",
        "uiuip": "glVertexAttribIPointer",
        "iu": "glUniform1ui", "iuu": "glUniform2ui", "iuuu": "glUniform3ui", "iuuuu": "glUniform4ui",
        "iip": "glUniform1uiv glUniform2uiv glUniform3uiv glUniform4uiv",
        "ui": "glVertexAttribI1i", "uiii": "glVertexAttribI3i", "uiiii": "glVertexAttribI4i",
        "uu": "glEnablei glDisablei glVertexAttribI1ui glBindFramebuffer glBindRenderbuffer", "uuuu": "glVertexAttribI3ui glFramebufferRenderbuffer",
        "up": "glVertexAttribI1iv glVertexAttribI2iv glVertexAttribI3iv glVertexAttribI4iv glVertexAttribI1uiv glVertexAttribI2uiv glVertexAttribI3uiv"
            + " glVertexAttribI4uiv glVertexAttribI4bv glVertexAttribI4sv glVertexAttribI4ubv glVertexAttribI4usv",
    },
    31: {
        "up=": "glGetUniformBlockIndex",
        "uuu": "glUniformBlockBinding",
        "uuup": "glGetActiveUniformBlockiv",
        "uuipp": "glGetActiveUniformBlockName glGetActiveUniformName",
        "uipp": "glGetUniformIndices",
        "uipup": "glGetActiveUniformsiv",
        "uuiii": "glCopyBufferSubData",
        "uiii": "glDrawArraysInstanced",
        "uiupi": "glDrawElementsInstanced",
    },
    32: {
        "uiupi": "glDrawElementsBaseVertex",
        "uuuiupi": "glDrawRangeElementsBaseVertex",
        "uiupii": "glDrawElementsInstancedBaseVertex",
        "upupip": "glMultiDrawElementsBaseVertex",
        "uu=": "glFenceSync",
        "u=": "glIsSync",
        "u": "glDeleteSync",
        "uuw=": "glClientWaitSync",
        "uuw": "glWaitSync",
        "uuipp": "glGetSynciv",
        "up": "glGetInteger64v",
    },
};

/** GL_ARB_vertex_program and GL_ARB_fragment_program, by the names of the extensions: no version took them over. */
export const ASSEMBLY_FUNCTIONS: Readonly<Record<string, string>> = {
    "uuip": "glProgramStringARB",
    "uu": "glBindProgramARB",
    "ip": "glDeleteProgramsARB glGenProgramsARB",
    "u=": "glIsProgramARB",
    "uudddd": "glProgramEnvParameter4dARB glProgramLocalParameter4dARB",
    "uuffff": "glProgramEnvParameter4fARB glProgramLocalParameter4fARB",
    "uup": "glProgramEnvParameter4dvARB glProgramEnvParameter4fvARB glProgramLocalParameter4dvARB glProgramLocalParameter4fvARB"
        + " glGetProgramEnvParameterdvARB glGetProgramEnvParameterfvARB glGetProgramLocalParameterdvARB glGetProgramLocalParameterfvARB"
        + " glGetProgramivARB glGetProgramStringARB",
};

/** GL_EXT_framebuffer_object: they take names that nobody generated, which those of version 3.0 refuse. */
export const FRAMEBUFFER_FUNCTIONS: Readonly<Record<string, string>> = { "uu": "glBindFramebufferEXT glBindRenderbufferEXT" };

const WGL_FUNCTIONS: Readonly<Record<string, string>> = {
    // WGL_ARB_pixel_format, WGL_ARB_create_context
    "uppupp=": "wglChoosePixelFormatARB",
    "uiiupp=": "wglGetPixelFormatAttribivARB wglGetPixelFormatAttribfvARB",
    "uup=": "wglCreateContextAttribsARB",
};

const TYPES: Readonly<Record<string, ParameterDescriptor["type"]>> = { u: "u32", i: "i32", w: "u64", f: "f32", d: "f64", p: "ptr" };

const describe = (functions: Readonly<Record<string, string>>): FunctionDescriptor[] =>
    Object.entries(functions).flatMap(([signature, names]) => names.split(" ").map(name => ({
        name,
        params: [...signature.replace("=", "")].map((letter, index) => ({ name: `arg${index}`, type: TYPES[letter] })),
        returnType: signature.endsWith("=") ? "u32" : "void",
        callingConvention: "stdcall",
    })));

export const openglIcdModule: ModuleDescriptor = {
    name: "openglicd",
    functions: [...describe(WGL_FUNCTIONS), ...Object.values(OPENGL_FUNCTIONS).flatMap(describe), ...describe(ASSEMBLY_FUNCTIONS), ...describe(FRAMEBUFFER_FUNCTIONS)],
};
