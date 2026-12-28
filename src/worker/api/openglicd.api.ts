/**
 * Entry points of the OpenGL driver: everything opengl32.dll does not export itself. They have no
 * module image and are reached through wglGetProcAddress only (modules/opengl32/capabilities.ts
 * decides which context gets which).
 */

import type { FunctionDescriptor, ModuleDescriptor, ParameterDescriptor } from "./types";

const u = (name: string): ParameterDescriptor => ({ name, type: "u32" });
const i = (name: string): ParameterDescriptor => ({ name, type: "i32" });
const p = (name: string): ParameterDescriptor => ({ name, type: "ptr" });

const gl = (name: string, params: ParameterDescriptor[], returnType: "u32" | "void" = "void"): FunctionDescriptor => ({
    name, params, returnType, callingConvention: "stdcall",
});

export const openglIcdModule: ModuleDescriptor = {
    name: "openglicd",
    functions: [
        // WGL_ARB_pixel_format, WGL_ARB_create_context
        gl("wglChoosePixelFormatARB", [u("hdc"), p("intAttribs"), p("floatAttribs"), u("maxFormats"), p("formats"), p("numFormats")], "u32"),
        gl("wglGetPixelFormatAttribivARB", [u("hdc"), i("pixelFormat"), i("layerPlane"), u("count"), p("attributes"), p("values")], "u32"),
        gl("wglGetPixelFormatAttribfvARB", [u("hdc"), i("pixelFormat"), i("layerPlane"), u("count"), p("attributes"), p("values")], "u32"),
        gl("wglCreateContextAttribsARB", [u("hdc"), u("shareContext"), p("attribs")], "u32"),

        // OpenGL 3.0
        gl("glGetStringi", [u("name"), u("index")], "u32"),
    ],
};
