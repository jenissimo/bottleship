import { afterEach, describe, expect, test } from "bun:test";
import { openglIcdModule } from "../../src/worker/api/openglicd.api";
import { GLCommandStream } from "../../src/worker/modules/opengl32/context";
import { driverFunctionOf, extensionsOfVersion } from "../../src/worker/modules/opengl32/extensions";
import { GLTextureChanges } from "../../src/worker/modules/opengl32/texture-changes";
import { createTexture, nextTextureVersion, RGBA_ORDER, samplingFlags, TextureTarget } from "../../src/worker/modules/opengl32/texture-object";
import { openGLRig } from "./helpers/opengl-rig";
import { PacketReader } from "./helpers/program-draws";
import { preserveMemBinding } from "./helpers/scoped-process-state";
import { newStore, textureGpu } from "./helpers/texture-gpu";
import { useWebGpuFlags } from "./helpers/scoped-globals";

preserveMemBinding();
useWebGpuFlags("GPUBufferUsage", "GPUTextureUsage");

const flags = globalThis as { __gl32Contexts?: boolean; __glPlainPrograms?: boolean };
afterEach(() => { delete flags.__gl32Contexts; delete flags.__glPlainPrograms; });

const COMPATIBILITY = 2, CORE = 1;
const DATA = 0x4000, INDICES = 0x5000, LISTS = 0x6000, OUT = 0x300;
const ARRAY = 0x8892, ELEMENT = 0x8893, STATIC_DRAW = 0x88E4;
const VERTEX_ARRAY = 0x8074, FLOAT = 0x1406, HALF_FLOAT = 0x140B, USHORT = 0x1403, UINT = 0x1405;
const TRIANGLES = 4, TRIANGLE_FAN = 6, QUADS = 7;
const INVALID_ENUM = 0x500, INVALID_VALUE = 0x501, INVALID_OPERATION = 0x502;
const TEXTURE_2D = 0xDE1, ANISOTROPY = 0x84FE, MAX_ANISOTROPY = 0x84FF, MAX_CUBE_SIZE = 0x851C, MIN_FILTER = 0x2801, WRAP_S = 0x2802;

const bits = (value: number): number => new Uint32Array(Float32Array.of(value).buffer)[0];

function newRig() {
    const r = openGLRig(openglIcdModule.functions.map(({ name }) => name));
    const floats = (values: readonly number[], at = DATA): number => { values.forEach((v, i) => r.view.setFloat32(at + i * 4, v, true)); return at; };
    const shorts = (values: readonly number[], at = INDICES): number => { values.forEach((v, i) => r.view.setUint16(at + i * 2, v, true)); return at; };
    const ints = (values: readonly number[], at = LISTS): number => { values.forEach((v, i) => r.view.setInt32(at + i * 4, v, true)); return at; };
    const extensions = (): string[] => {
        r.call("glGetIntegerv", 0x821D, OUT);
        return Array.from({ length: r.view.getUint32(OUT, true) }, (_, i) => r.readText(r.call("glGetStringi", 0x1F03, i))!);
    };
    return { ...r, reader: new PacketReader(), vertices: [] as number[], floats, shorts, ints, extensions, error: () => r.call("glGetError"), functionOf: (name: string) => r.nameOf(r.procAddress(name)) };
}
function newer(profile = COMPATIBILITY) {
    flags.__gl32Contexts = true;
    const r = newRig();
    r.makeCurrent(r.call("wglCreateContextAttribsARB", 0xdc, 0, r.ints([0x2091, 3, 0x2092, 2, 0x9126, profile, 0])));
    return r;
}
function plain() {
    const r = newRig();
    r.makeCurrent(r.call("wglCreateContext", 0xdc));
    return r;
}
type Rig = ReturnType<typeof newRig>;

/** From the texts of the OpenGL registry: the functions of each extension, as it spells them. */
const NAMED: Readonly<Record<string, string>> = {
    GL_ARB_vertex_buffer_object: "glBindBufferARB glDeleteBuffersARB glGenBuffersARB glIsBufferARB glBufferDataARB glBufferSubDataARB glGetBufferSubDataARB"
        + " glMapBufferARB glUnmapBufferARB glGetBufferParameterivARB glGetBufferPointervARB",
    GL_ARB_map_buffer_range: "glMapBufferRange glFlushMappedBufferRange",
    GL_ARB_vertex_array_object: "glBindVertexArray glDeleteVertexArrays glGenVertexArrays glIsVertexArray",
    GL_ARB_draw_elements_base_vertex: "glDrawElementsBaseVertex glDrawRangeElementsBaseVertex glDrawElementsInstancedBaseVertex glMultiDrawElementsBaseVertex",
    GL_ARB_uniform_buffer_object: "glGetUniformIndices glGetActiveUniformsiv glGetActiveUniformName glGetUniformBlockIndex glGetActiveUniformBlockiv"
        + " glGetActiveUniformBlockName glBindBufferRange glBindBufferBase glGetIntegeri_v glUniformBlockBinding",
    GL_ARB_copy_buffer: "glCopyBufferSubData",
    GL_ARB_draw_buffers: "glDrawBuffersARB",
    GL_ARB_draw_instanced: "glDrawArraysInstancedARB glDrawElementsInstancedARB",
    GL_ARB_sync: "glFenceSync glIsSync glDeleteSync glClientWaitSync glWaitSync glGetInteger64v glGetSynciv",
    GL_EXT_multi_draw_arrays: "glMultiDrawArraysEXT glMultiDrawElementsEXT",
    GL_EXT_blend_color: "glBlendColorEXT",
    GL_EXT_blend_func_separate: "glBlendFuncSeparateEXT",
    GL_EXT_blend_equation_separate: "glBlendEquationSeparateEXT",
    GL_EXT_blend_minmax: "glBlendEquationEXT",
    GL_EXT_blend_subtract: "",
    GL_EXT_fog_coord: "glFogCoordfEXT glFogCoordfvEXT glFogCoorddEXT glFogCoorddvEXT glFogCoordPointerEXT",
    GL_EXT_secondary_color: "glSecondaryColor3bEXT glSecondaryColor3sEXT glSecondaryColor3iEXT glSecondaryColor3fEXT glSecondaryColor3dEXT glSecondaryColor3ubEXT"
        + " glSecondaryColor3usEXT glSecondaryColor3uiEXT glSecondaryColor3bvEXT glSecondaryColor3svEXT glSecondaryColor3ivEXT glSecondaryColor3fvEXT"
        + " glSecondaryColor3dvEXT glSecondaryColor3ubvEXT glSecondaryColor3usvEXT glSecondaryColor3uivEXT glSecondaryColorPointerEXT",
    GL_EXT_stencil_wrap: "",
    GL_EXT_texture_lod_bias: "",
    GL_ARB_half_float_vertex: "",
    GL_ARB_texture_border_clamp: "",
    GL_ARB_texture_cube_map: "",
    GL_ARB_texture_env_crossbar: "",
    GL_ARB_texture_mirrored_repeat: "",
    GL_ARB_texture_non_power_of_two: "",
    GL_ARB_texture_swizzle: "",
    GL_EXT_texture_swizzle: "",
    GL_EXT_texture_filter_anisotropic: "",
    GL_SGIS_generate_mipmap: "",
    GL_ARB_depth_texture: "",
    GL_ARB_shadow: "",
    GL_EXT_shadow_funcs: "",
    GL_ARB_occlusion_query: "glGenQueriesARB glDeleteQueriesARB glIsQueryARB glBeginQueryARB glEndQueryARB glGetQueryivARB glGetQueryObjectivARB glGetQueryObjectuivARB",
    GL_EXT_packed_depth_stencil: "",
    GL_ARB_framebuffer_object: "glIsRenderbuffer glBindRenderbuffer glDeleteRenderbuffers glGenRenderbuffers glRenderbufferStorage glRenderbufferStorageMultisample"
        + " glGetRenderbufferParameteriv glIsFramebuffer glBindFramebuffer glDeleteFramebuffers glGenFramebuffers glCheckFramebufferStatus glFramebufferTexture1D"
        + " glFramebufferTexture2D glFramebufferTexture3D glFramebufferTextureLayer glFramebufferRenderbuffer glGetFramebufferAttachmentParameteriv glBlitFramebuffer glGenerateMipmap",
    GL_EXT_framebuffer_object: "glIsRenderbufferEXT glDeleteRenderbuffersEXT glGenRenderbuffersEXT glRenderbufferStorageEXT glGetRenderbufferParameterivEXT glIsFramebufferEXT"
        + " glDeleteFramebuffersEXT glGenFramebuffersEXT glCheckFramebufferStatusEXT glFramebufferTexture1DEXT glFramebufferTexture2DEXT glFramebufferTexture3DEXT"
        + " glFramebufferRenderbufferEXT glGetFramebufferAttachmentParameterivEXT glGenerateMipmapEXT",
    GL_EXT_framebuffer_blit: "glBlitFramebufferEXT",
    GL_EXT_framebuffer_multisample: "glRenderbufferStorageMultisampleEXT",
};
/** These two of GL_EXT_framebuffer_object take names that nobody generated, so they are not the functions of version 3.0. */
const OWN_FUNCTIONS = ["glBindFramebufferEXT", "glBindRenderbufferEXT"];

/** Assembly programs work next to the fixed functions, so the core profile has none. */
const PROGRAMS = ["GL_ARB_vertex_program", "GL_ARB_fragment_program", "GL_ARB_fragment_program_shadow"];
const PROGRAM_FUNCTIONS = ["String", "EnvParameter4d", "EnvParameter4dv", "EnvParameter4f", "EnvParameter4fv", "LocalParameter4d", "LocalParameter4dv", "LocalParameter4f", "LocalParameter4fv"]
    .map(name => `glProgram${name}ARB`).concat("glBindProgramARB", "glDeleteProgramsARB", "glGenProgramsARB", "glIsProgramARB", "glVertexAttrib4fvARB", "glEnableVertexAttribArrayARB",
        ...["EnvParameterdv", "EnvParameterfv", "LocalParameterdv", "LocalParameterfv", "iv", "String"].map(name => `glGetProgram${name}ARB`));

/** Parts of OpenGL 1.4 to 3.2 that are not named, one function of each that has any, and what is missing. */
const LEFT_OUT: readonly [name: string, probe: string, missing: string][] = [
    ["GL_NV_conditional_render", "glBeginConditionalRenderNV", "draws that depend on a query"],
    ["GL_ARB_seamless_cube_map", "", "WebGPU always filters across the edges of a cube"],
    ["GL_ARB_framebuffer_sRGB", "", "a frame buffer that converts to sRGB"],
    ["GL_ARB_depth_buffer_float", "", "depth values with more than 24 bits"],
    ["GL_ARB_pixel_buffer_object", "", "uploads and readbacks through a buffer"],
    ["GL_ARB_shader_objects", "glCreateShaderObjectARB", "the older names and handles of shaders and programs"],
    ["GL_ARB_vertex_shader", "glBindAttribLocationARB", "comes with GL_ARB_shader_objects"],
    ["GL_ARB_fragment_shader", "", "comes with GL_ARB_shader_objects"],
    ["GL_ARB_shading_language_100", "", "comes with GL_ARB_shader_objects"],
    ["GL_EXT_draw_buffers2", "glColorMaskIndexedEXT", "the older names of glColorMaski and its like"],
    ["GL_EXT_stencil_two_side", "glActiveStencilFaceEXT", "a test that chooses its side"],
    ["GL_ARB_point_parameters", "glPointParameterfARB", "points with a size"],
    ["GL_ARB_window_pos", "glWindowPos2fARB", "a raster position in the window"],
    ["GL_ARB_texture_float", "", "textures with more than eight bits"],
    ["GL_ARB_vertex_array_bgra", "", "colours of the fixed functions in this order"],
    ["GL_EXT_depth_bounds_test", "glDepthBoundsEXT", "WebGPU has no such test"],
];

describe("the extensions of a 3.2 context", () => {
    test("are those of a plain one and those it has everything of", () => {
        const old = plain();
        const before = old.readText(old.call("glGetString", 0x1F03))!.split(" ");
        expect(newer().extensions().filter(name => !before.includes(name)).sort()).toEqual([...Object.keys(NAMED), ...PROGRAMS, "GL_ARB_compatibility"].sort());
        expect(newer(CORE).extensions().filter(name => !before.includes(name)).sort()).toEqual(Object.keys(NAMED).sort());
        for (const [name] of LEFT_OUT) expect([name, newer().extensions().includes(name)]).toEqual([name, false]);
    });

    test("bring every function they describe, and a plain context none of them", () => {
        const r = newer(), old = plain();
        for (const name of Object.values(NAMED).flatMap(list => list.split(" ").filter(Boolean))) {
            const core = name.replace(/(ARB|EXT)$/, "");
            expect([name, r.functionOf(name)]).toEqual([name, core]);
            expect([name, old.functionOf(name)]).toEqual([name, undefined]);
        }
        for (const name of OWN_FUNCTIONS) expect([r.functionOf(name), old.functionOf(name)]).toEqual([name, undefined]);
    });

    test("bring assembly programs, except in the core profile", () => {
        const r = newer(), old = plain(), core = newer(CORE);
        for (const name of PROGRAM_FUNCTIONS) expect([name, r.functionOf(name)]).toEqual([name, name.includes("VertexAttrib") ? name.slice(0, -3) : name]);
        const others = PROGRAM_FUNCTIONS.filter(name => !name.includes("VertexAttrib"));
        for (const { procAddress } of [old, core]) expect(others.filter(name => procAddress(name))).toEqual([]);
    });

    test("leave out the functions of what is not named", () => {
        const r = newer();
        for (const [, probe] of LEFT_OUT) if (probe) expect([probe, r.procAddress(probe)]).toEqual([probe, 0]);
    });

    test("have generic attributes under their ARB names, too", () => {
        const names = [...["1s", "2s", "3s", "4s", "1f", "2f", "3f", "4f", "1d", "2d", "3d", "4d"].flatMap(form => [form, `${form}v`]),
            "4bv", "4ubv", "4usv", "4iv", "4uiv", "4Nbv", "4Nubv", "4Nsv", "4Nusv", "4Niv", "4Nuiv", "4Nub", "Pointer"].map(form => `glVertexAttrib${form}`)
            .concat("glEnableVertexAttribArray", "glDisableVertexAttribArray", ...["dv", "fv", "iv", "Pointerv"].map(form => `glGetVertexAttrib${form}`));
        const r = newer(), old = plain();
        expect(names.map(name => r.functionOf(`${name}ARB`))).toEqual(names);
        expect(names.map(name => old.procAddress(`${name}ARB`))).toEqual(names.map(() => 0));
        expect(["glVertexAttribI4iARB", "glVertexAttribIPointerARB", "glVertexAttribDivisorARB"].map(name => r.procAddress(name))).toEqual([0, 0, 0]);
    });

    test("depend on the version and on the limits of a context", () => {
        expect([extensionsOfVersion(13, {}), extensionsOfVersion(13, { [MAX_CUBE_SIZE]: [2] })]).toEqual([[], ["GL_ARB_texture_cube_map"]]);
        const names = extensionsOfVersion(15, {});
        expect(names).toEqual([
            "GL_EXT_multi_draw_arrays", "GL_ARB_texture_env_crossbar", "GL_EXT_blend_color", "GL_EXT_blend_func_separate", "GL_EXT_blend_minmax", "GL_EXT_blend_subtract",
            "GL_EXT_fog_coord", "GL_EXT_secondary_color", "GL_EXT_stencil_wrap", "GL_ARB_vertex_buffer_object", "GL_ARB_texture_border_clamp", "GL_ARB_texture_mirrored_repeat",
            "GL_SGIS_generate_mipmap", "GL_ARB_depth_texture", "GL_ARB_shadow", "GL_EXT_shadow_funcs", "GL_ARB_occlusion_query",
        ]);
        expect(extensionsOfVersion(15, { [MAX_ANISOTROPY]: [2] })).toEqual(["GL_EXT_texture_filter_anisotropic", ...names]);
        expect(driverFunctionOf(15, names, "glBindBufferARB")).toBe("glBindBuffer");
        expect(driverFunctionOf(15, names.slice(0, 1), "glBindBufferARB")).toBeNull();
        expect(driverFunctionOf(15, [], "glBindBuffer")).toBe("glBindBuffer");
        expect(driverFunctionOf(14, [], "glBindBuffer")).toBeNull();
        expect(["glVertexAttrib4fvARB", "glBindProgramARB"].map(name => driverFunctionOf(20, [], name))).toEqual(["glVertexAttrib4fv", null]);
        expect(["glVertexAttrib4fvARB", "glBindProgramARB"].map(name => driverFunctionOf(13, PROGRAMS, name))).toEqual(["glVertexAttrib4fv", "glBindProgramARB"]);
    });

    test("are known to a shader, too", () => {
        const r = newer();
        const compile = (extension: string, position = "vec4(0.0)", version = 140) => {
            const shader = r.call("glCreateShader", 0x8B31);
            r.writeText(`#version ${version}\n#extension ${extension} : require\nvoid main() { gl_Position = ${position}; }`, 0x7000);
            r.call("glShaderSource", shader, 1, r.ints([0x7000]), 0);
            r.call("glCompileShader", shader);
            r.call("glGetShaderiv", shader, 0x8B81, OUT);
            return r.view.getUint32(OUT, true);
        };
        expect([compile("GL_ARB_uniform_buffer_object"), compile("GL_ARB_shader_objects")]).toEqual([1, 0]);
        expect(compile("GL_ARB_draw_instanced", "vec4(float(gl_InstanceIDARB))", 120)).toBe(1);
    });
});

describe("a context of wglCreateContext with programs, behind its flag", () => {
    const LIMITS = { textureUnits: 0x84E2, cubeSize: MAX_CUBE_SIZE, attributes: 0x8869, coordinates: 0x8871, imageUnits: 0x8872 };
    const answers = (r: Rig) => ({
        version: r.readText(r.call("glGetString", 0x1F02)), names: r.readText(r.call("glGetString", 0x1F03))!.split(" "),
        limits: Object.values(LIMITS).map(name => { r.view.setInt32(OUT, 0, true); r.call("glGetIntegerv", name, OUT); return r.view.getInt32(OUT, true); }),
        functions: PROGRAM_FUNCTIONS.filter(name => r.procAddress(name)), error: r.error(),
    });

    test("is still one of 1.3, and has four units, cube maps and both program names", () => {
        const before = answers(plain());
        flags.__glPlainPrograms = true;
        const after = answers(plain());
        expect(before).toMatchObject({ limits: [2, 0, 0, 0, 0], functions: [] });
        expect(after).toEqual({
            version: before.version, names: [...before.names, "GL_ARB_texture_cube_map", ...PROGRAMS.slice(0, 2)], limits: [4, 8192, 16, 8, 16], functions: PROGRAM_FUNCTIONS, error: before.error,
        });
        const r = plain();
        expect(["glBindBufferARB", "glCreateShader", "glBlendColorEXT", "wglCreateContextAttribsARB"].map(name => r.procAddress(name))).toEqual([0, 0, 0, 0]);
    });
});

test("the separate stencil functions of 2.0 have an address", () => {
    const r = newer();
    expect(["glStencilOpSeparate", "glStencilFuncSeparate", "glStencilMaskSeparate"].map(r.functionOf))
        .toEqual(["glStencilOpSeparate", "glStencilFuncSeparate", "glStencilMaskSeparate"]);
});

// ---- Draws

/** Every input of every vertex so far, in the order of the draws. */
function drawn(r: Rig): number[] {
    for (const { vertices, instances } of r.reader.take(r.context())) for (let i = 0; i < instances; i++) r.vertices.push(...vertices.flat(2));
    return r.vertices;
}
/** Twelve vertices whose position tells their number. */
const VERTICES = Array.from({ length: 12 }, (_, i) => [i, i * 0.5, -i]).flat();

function withVertices(): Rig {
    const r = newer();
    r.call("glVertexPointer", 3, FLOAT, 0, r.floats(VERTICES));
    r.call("glEnableClientState", VERTEX_ARRAY);
    return r;
}
/** The vertices that `calls` leave, which are the same through a display list. */
function result(calls: (r: Rig) => void): number[] {
    const r = withVertices(), listed = withVertices();
    calls(r);
    expect(r.error()).toBe(0);
    listed.call("glNewList", 1, 0x1300);
    calls(listed);
    listed.call("glEndList");
    expect(drawn(listed)).toEqual([]);
    listed.call("glCallList", 1);
    expect(drawn(listed)).toEqual(drawn(r));
    return drawn(r);
}
const direct = (mode: number, indices: readonly number[]) => (r: Rig) => { r.call("glDrawElements", mode, indices.length, USHORT, r.shorts(indices)); };

describe("draws with a base vertex", () => {
    test("add it to every index, also a negative one", () => {
        const expected = result(direct(TRIANGLES, [4, 5, 6, 6, 5, 9]));
        expect(expected.length).toBeGreaterThan(0);
        expect(result(r => { r.call("glDrawElementsBaseVertex", TRIANGLES, 6, USHORT, r.shorts([0, 1, 2, 2, 1, 5]), 4); })).toEqual(expected);
        expect(result(r => { r.call("glDrawElementsBaseVertex", TRIANGLES, 6, UINT, r.ints([7, 8, 9, 9, 8, 12]), -3); })).toEqual(expected);
        expect(result(r => { r.call("glDrawRangeElementsBaseVertex", TRIANGLES, 0, 5, 6, USHORT, r.shorts([0, 1, 2, 2, 1, 5]), 4); })).toEqual(expected);
        expect(result(r => { r.call("glDrawElementsBaseVertex", QUADS, 4, USHORT, r.shorts([0, 1, 2, 3]), 8); })).toEqual(result(direct(QUADS, [8, 9, 10, 11])));
    });

    test("take indices and vertices from buffers", () => {
        const r = withVertices();
        const buffer = (target: number, size: number, at: number) => {
            r.call("glGenBuffers", 1, OUT);
            r.call("glBindBuffer", target, r.view.getUint32(OUT, true));
            r.call("glBufferData", target, size, at, STATIC_DRAW);
        };
        buffer(ARRAY, VERTICES.length * 4, r.floats(VERTICES));
        r.call("glVertexPointer", 3, FLOAT, 0, 0);
        buffer(ELEMENT, 12, r.shorts([99, 99, 99, 0, 1, 2]));
        r.call("glDrawElementsBaseVertex", TRIANGLES, 3, USHORT, 6, 4);
        expect(drawn(r)).toEqual(result(direct(TRIANGLES, [4, 5, 6])));
    });

    test("fail for a range that ends before it starts", () => {
        const r = withVertices();
        r.call("glDrawRangeElementsBaseVertex", TRIANGLES, 5, 4, 3, USHORT, r.shorts([0, 1, 2]), 0);
        expect([r.error(), drawn(r)]).toEqual([INVALID_VALUE, []]);
    });

    test("draw nothing when a vertex would come before the first one", () => {
        const r = withVertices();
        r.call("glDrawElementsBaseVertex", TRIANGLES, 3, USHORT, r.shorts([0, 1, 2]), -1);
        expect(drawn(r)).toEqual([]);
    });
});

describe("several draws in one call", () => {
    const FANS = [[0, 1, 2, 3], [4, 5, 6], [8, 9, 10, 11]];
    const separate = result(r => { for (const fan of FANS) direct(TRIANGLE_FAN, fan)(r); });

    test("are the same as one after the other", () => {
        expect(result(r => { r.call("glMultiDrawArrays", TRIANGLE_FAN, r.ints([0, 4, 8]), r.ints([4, 3, 4], LISTS + 32), 3); })).toEqual(separate);
        const pointers = (r: Rig, lists: readonly (readonly number[])[]) => r.ints(lists.map((list, i) => r.shorts(list, INDICES + i * 32)), LISTS + 32);
        expect(result(r => { r.call("glMultiDrawElements", TRIANGLE_FAN, r.ints([4, 3, 4]), USHORT, pointers(r, FANS), 3); })).toEqual(separate);
        expect(result(r => {
            r.call("glMultiDrawElementsBaseVertex", TRIANGLE_FAN, r.ints([4, 3, 4]), USHORT, pointers(r, [[0, 1, 2, 3], [0, 1, 2], [9, 10, 11, 12]]), 3,
                r.ints([0, 4, -1], LISTS + 64));
        })).toEqual(separate);
    });

    test("fail for a negative number of them", () => {
        const r = withVertices();
        r.call("glMultiDrawArrays", TRIANGLES, r.ints([0]), r.ints([3], LISTS + 32), -1);
        expect(r.error()).toBe(INVALID_VALUE);
    });
});

test("instances are the same draw again, and not part of a display list", () => {
    const three = (draw: (r: Rig) => void) => { const r = withVertices(); for (let i = 0; i < 3; i++) draw(r); return drawn(r); };
    const once = (draw: (r: Rig) => void) => { const r = withVertices(); draw(r); expect(r.error()).toBe(0); return drawn(r); };
    expect(once(r => { r.call("glDrawArraysInstanced", TRIANGLES, 3, 6, 3); })).toEqual(three(r => { r.call("glDrawArrays", TRIANGLES, 3, 6); }));
    expect(once(r => { r.call("glDrawElementsInstanced", QUADS, 4, USHORT, r.shorts([3, 2, 1, 0]), 3); })).toEqual(three(direct(QUADS, [3, 2, 1, 0])));
    expect(once(r => { r.call("glDrawElementsInstancedBaseVertex", QUADS, 4, USHORT, r.shorts([3, 2, 1, 0]), 3, 5); })).toEqual(three(direct(QUADS, [8, 7, 6, 5])));
    const r = withVertices();
    r.call("glNewList", 1, 0x1301);
    r.call("glDrawArraysInstanced", TRIANGLES, 0, 3, 2);
    expect(r.error()).toBe(INVALID_OPERATION);
    r.call("glEndList");
    r.call("glCallList", 1);
    expect(drawn(r)).toEqual([]);
});

test("half floats in an array are the floats they stand for", () => {
    const halves = [[0x3C00, 1], [0xC000, -2], [0x3555, 0.333251953125], [0x0001, 2 ** -24], [0x7BFF, 65504], [0x0000, 0]];
    const draw = (type: number, write: (r: Rig) => number) => {
        const r = newer();
        r.call("glVertexPointer", 2, type, 0, write(r));
        r.call("glEnableClientState", VERTEX_ARRAY);
        r.call("glDrawArrays", TRIANGLES, 0, 3);
        return drawn(r);
    };
    const expected = draw(FLOAT, r => r.floats(halves.map(([, value]) => value)));
    expect(expected.length).toBeGreaterThan(0);
    expect(draw(HALF_FLOAT, r => r.shorts(halves.map(([half]) => half), DATA))).toEqual(expected);
});

// ---- Fences

describe("fences", () => {
    const COMPLETE = 0x9117, ALREADY_SIGNALED = 0x911A, WAIT_FAILED = 0x911D;

    test("are signalled from the start, and exist until they are deleted", () => {
        const r = newer();
        const fence = r.call("glFenceSync", COMPLETE, 0), other = r.call("glFenceSync", COMPLETE, 0);
        expect(fence).not.toBe(0);
        expect(other).not.toBe(fence);
        expect(r.call("glClientWaitSync", fence, 1, 0, 0)).toBe(ALREADY_SIGNALED);
        r.call("glWaitSync", fence, 0, 0xFFFFFFFF, 0xFFFFFFFF);
        const property = (name: number) => { r.call("glGetSynciv", fence, name, 1, OUT + 8, OUT); return [r.view.getUint32(OUT, true), r.view.getUint32(OUT + 8, true)]; };
        expect([0x9112, 0x9113, 0x9114, 0x9115].map(property)).toEqual([[0x9116, 1], [COMPLETE, 1], [0x9119, 1], [0, 1]]);
        expect([r.call("glIsSync", fence), r.call("glIsSync", other)]).toEqual([1, 1]);
        r.call("glDeleteSync", fence);
        r.call("glDeleteSync", 0);
        expect(r.error()).toBe(0);
        expect([r.call("glIsSync", fence), r.call("glIsSync", other)]).toEqual([0, 1]);
    });

    test("refuse what the specification refuses", () => {
        const r = newer();
        const fence = r.call("glFenceSync", COMPLETE, 0);
        const errorOf = (name: string, ...args: number[]) => [r.call(name, ...args), r.error()];
        expect(errorOf("glFenceSync", 1, 0)).toEqual([0, INVALID_ENUM]);
        expect(errorOf("glFenceSync", COMPLETE, 1)).toEqual([0, INVALID_VALUE]);
        expect(errorOf("glClientWaitSync", fence + 1, 0, 0, 0)).toEqual([WAIT_FAILED, INVALID_VALUE]);
        expect(errorOf("glClientWaitSync", fence, 2, 0, 0)).toEqual([WAIT_FAILED, INVALID_VALUE]);
        expect(errorOf("glWaitSync", fence, 0, 0xFFFFFFFF, 0)).toEqual([0, INVALID_VALUE]);
        expect(errorOf("glDeleteSync", fence + 1)).toEqual([0, INVALID_VALUE]);
        expect(errorOf("glGetSynciv", fence, 1, 1, 0, OUT)).toEqual([0, INVALID_ENUM]);
        expect(errorOf("glGetSynciv", fence, 0x9112, -1, 0, OUT)).toEqual([0, INVALID_VALUE]);
    });

    test("can be asked for in the middle of a display list", () => {
        const r = newer();
        r.call("glNewList", 1, 0x1300);
        const fence = r.call("glFenceSync", COMPLETE, 0);
        r.call("glEndList");
        expect(r.call("glIsSync", fence)).toBe(1);
    });
});

// ---- Queries and texture parameters

test("a value has the same meaning in every type it can be asked in", () => {
    const r = newer();
    const as = (name: string, read: (at: number) => number, pname: number) => { r.call(name, pname, OUT); return read(OUT); };
    const all = (pname: number) => [
        as("glGetIntegerv", at => r.view.getInt32(at, true), pname), as("glGetFloatv", at => r.view.getFloat32(at, true), pname),
        as("glGetDoublev", at => r.view.getFloat64(at, true), pname), as("glGetInteger64v", at => Number(r.view.getBigInt64(at, true)), pname),
    ];
    expect(all(MAX_ANISOTROPY)).toEqual([16, 16, 16, 16]);
    expect(all(0x0D33)).toEqual([8192, 8192, 8192, 8192]);
    r.call("glViewport", -5, 0, 640, 480);
    expect(all(0x0BA2)).toEqual([-5, -5, -5, -5]);
    r.call("glLineWidth", bits(2.5));
    expect([as("glGetFloatv", at => r.view.getFloat32(at, true), 0x0B21), as("glGetDoublev", at => r.view.getFloat64(at, true), 0x0B21)]).toEqual([2.5, 2.5]);
});

test.each([[null, 8192], [16384, 8192], [2048, 2048]])("textures of a device with %p texels can have %p", (device, largest) => {
    const r = plain();
    if (device) r.context().backend = { getMaxTextureSize: () => device } as never;
    const PROXY = 0x8064, WIDTH = 0x1000, RGBA = 0x1908, BYTE = 0x1401;
    const image = (target: number, level: number, width: number, height: number) => {
        r.call("glTexImage2D", target, level, RGBA, width, height, 0, RGBA, BYTE, 0);
        return r.error();
    };
    const proxyWidth = (width: number) => {
        image(PROXY, 0, width, 1);
        r.call("glGetTexLevelParameteriv", PROXY, 0, WIDTH, OUT);
        return r.view.getInt32(OUT, true);
    };
    r.call("glGetIntegerv", 0x0D33, OUT);
    r.call("glGetIntegerv", 0x0D3A, OUT + 4);
    expect([0, 4, 8].map(at => r.view.getInt32(OUT + at, true))).toEqual([largest, largest, largest]);
    expect([proxyWidth(largest), proxyWidth(largest * 2)]).toEqual([largest, 0]);
    expect([image(TEXTURE_2D, 0, largest, 1), image(TEXTURE_2D, 0, 1, largest + 1)]).toEqual([0, INVALID_VALUE]);
    const last = Math.log2(largest);
    expect([image(TEXTURE_2D, last, 1, 1), image(TEXTURE_2D, last + 1, 1, 1)]).toEqual([0, INVALID_VALUE]);
    r.call("glCompressedTexImage2D", TEXTURE_2D, 0, 0x83F1, largest * 2, 4, 0, largest * 4, 0);
    expect(r.error()).toBe(INVALID_VALUE);
});

describe("texture parameters", () => {
    const texture = (r: Rig) => { r.call("glBindTexture", TEXTURE_2D, 7); return () => r.context().textures.get(7)!; };
    const read = (r: Rig, pname: number) => {
        r.view.setUint32(OUT, 0xAAAAAAAA, true);
        r.call("glGetTexParameterfv", TEXTURE_2D, pname, OUT);
        return r.view.getFloat32(OUT, true);
    };

    test("mean the same as one value and behind a pointer", () => {
        const calls: readonly [string, (r: Rig, value: number) => number][] = [
            ["glTexParameteri", (_, value) => value], ["glTexParameterf", (_, value) => bits(value)],
            ["glTexParameteriv", (r, value) => r.ints([value])], ["glTexParameterfv", (r, value) => r.floats([value])],
        ];
        for (const [name, argument] of calls) {
            const r = newer(), current = texture(r);
            r.call(name, TEXTURE_2D, MIN_FILTER, argument(r, 0x2703));
            r.call(name, TEXTURE_2D, WRAP_S, argument(r, 0x812F));
            r.call(name, TEXTURE_2D, ANISOTROPY, argument(r, 4));
            expect([name, current().minFilter, current().wrapS, current().maxAnisotropy]).toEqual([name, 0x2703, 0x812F, 4]);
        }
    });

    test("anisotropy starts at 1, keeps fractions and refuses less than 1", () => {
        const r = newer();
        texture(r);
        r.call("glTexParameteri", TEXTURE_2D, WRAP_S, 0x812F);
        expect(read(r, ANISOTROPY)).toBe(1);
        r.call("glTexParameterf", TEXTURE_2D, ANISOTROPY, bits(2.5));
        expect(read(r, ANISOTROPY)).toBe(2.5);
        for (const value of [0.5, NaN]) {
            r.call("glTexParameterf", TEXTURE_2D, ANISOTROPY, bits(value));
            expect([r.error(), read(r, ANISOTROPY)]).toEqual([INVALID_VALUE, 2.5]);
        }
    });

    describe("of what a component shows", () => {
        const [RED, GREEN, BLUE, ALPHA] = [0x1903, 0x1904, 0x1905, 0x1906], SWIZZLE = 0x8E42, ALL = 0x8E46, INVALID_OPERATION = 0x0502;
        const shown = (r: Rig, name = "glGetTexParameteriv") => {
            const get = (pname: number, count: number) => {
                r.call(name, TEXTURE_2D, pname, OUT);
                return Array.from({ length: count }, (_, i) => name.endsWith("fv") ? r.view.getFloat32(OUT + i * 4, true) : r.view.getInt32(OUT + i * 4, true));
            };
            const all = get(ALL, 4);
            expect([0, 1, 2, 3].flatMap(i => get(SWIZZLE + i, 1))).toEqual(all);
            return all;
        };

        test("change one by one and together, and can be asked for", () => {
            const r = newer(), current = texture(r);
            expect(shown(r)).toEqual([RED, GREEN, BLUE, ALPHA]);
            r.call("glTexParameteri", TEXTURE_2D, SWIZZLE + 3, GREEN);
            r.call("glTexParameterf", TEXTURE_2D, SWIZZLE, bits(1));
            r.call("glTexParameteriv", TEXTURE_2D, SWIZZLE + 1, r.ints([0]));
            r.call("glTexParameterfv", TEXTURE_2D, SWIZZLE + 2, r.floats([RED]));
            expect([shown(r), shown(r, "glGetTexParameterfv")]).toEqual([[1, 0, RED, GREEN], [1, 0, RED, GREEN]]);
            const { version } = current();
            r.call("glTexParameteriv", TEXTURE_2D, ALL, r.ints([1, 1, 1, ALPHA]));
            expect([shown(r), current().version > version]).toEqual([[1, 1, 1, ALPHA], true]);
            r.call("glTexParameterfv", TEXTURE_2D, ALL, r.floats([ALPHA, BLUE, GREEN, RED]));
            expect([shown(r), r.error()]).toEqual([[ALPHA, BLUE, GREEN, RED], 0]);
        });

        test("stay as they are after a value that is no component", () => {
            const r = newer();
            texture(r);
            r.call("glTexParameteri", TEXTURE_2D, SWIZZLE, 2);
            expect(r.error()).toBe(INVALID_OPERATION);
            r.call("glTexParameteriv", TEXTURE_2D, ALL, r.ints([1, 1, 1, 0x1907]));
            expect(r.error()).toBe(INVALID_OPERATION);
            r.call("glTexParameteri", TEXTURE_2D, ALL, RED);
            expect([r.error(), shown(r)]).toEqual([0x0500, [RED, GREEN, BLUE, ALPHA]]);
        });

        test("are nothing that a plain context knows", () => {
            const r = plain(), current = texture(r), { version } = current();
            r.call("glTexParameteri", TEXTURE_2D, SWIZZLE + 3, GREEN);
            r.call("glTexParameteriv", TEXTURE_2D, ALL, r.ints([1, 1, 1, GREEN]));
            expect([current().swizzle, current().version, r.error(), read(r, SWIZZLE)]).toEqual([RGBA_ORDER, version, 0, new Float32Array(Uint32Array.of(0xAAAAAAAA).buffer)[0]]);
        });

        test("come after what the format has", () => {
            const texture = createTexture(7, TextureTarget.D2);
            const flags = (internalFormat: number, swizzle: number) => {
                texture.images = [{ width: 4, height: 4, internalFormat, layout: "rgba8unorm", samples: 0, data: null, dirty: false, version: 1 }];
                texture.swizzle = swizzle;
                return samplingFlags(texture);
            };
            const order = (...selectors: number[]) => selectors.reduce((sum, selector, i) => sum | selector << i * 3, 0), DXT1_RGB = 0x83F0, SWIZZLED = 32;
            expect(samplingFlags(texture)).toBe(0);
            expect(flags(4, RGBA_ORDER)).toBe(0);
            expect(flags(4, order(5, 5, 5, 1))).toBe(SWIZZLED | order(5, 5, 5, 1) << 8);
            expect(flags(DXT1_RGB, RGBA_ORDER)).toBe(SWIZZLED | order(0, 1, 2, 5) << 8);
            expect(flags(DXT1_RGB, order(3, 2, 4, 1))).toBe(SWIZZLED | order(5, 2, 4, 1) << 8);
        });
    });

    describe("of the edges and the level", () => {
        const [BORDER_COLOR, WRAP_S, WRAP_R, LOD_BIAS, CLAMP_TO_BORDER, MIRRORED_REPEAT, INVALID_ENUM] = [0x1004, 0x2802, 0x8072, 0x8501, 0x812D, 0x8370, 0x0500];
        const border = (r: Rig) => {
            r.call("glGetTexParameterfv", TEXTURE_2D, BORDER_COLOR, OUT);
            const floats = [0, 4, 8, 12].map(at => r.view.getFloat32(OUT + at, true));
            r.call("glGetTexParameteriv", TEXTURE_2D, BORDER_COLOR, OUT);
            expect([0, 4, 8, 12].map(at => r.view.getInt32(OUT + at, true) / 0x7FFFFFFF).every((value, i) => Math.abs(value - floats[i]) < 1e-6)).toBe(true);
            return floats;
        };

        test("a border has a colour, limited before version 3.0", () => {
            for (const [make, expected] of [[plain, [0.25, 1, 0, 0.5]], [newer, [0.25, 1, -1, 0.5]]] as const) {
                const r = make(), current = texture(r), { version } = current();
                r.call("glTexParameterfv", TEXTURE_2D, BORDER_COLOR, r.floats([0.25, 1, -1, 0.5]));
                expect([border(r), current().version > version]).toEqual([[...expected], true]);
                r.call("glTexParameteriv", TEXTURE_2D, BORDER_COLOR, r.ints([0, 0x7FFFFFFF, 0, 0x7FFFFFFF]));
                expect([border(r), r.error()]).toEqual([[0, 1, 0, 1], 0]);
                r.call("glTexParameterf", TEXTURE_2D, BORDER_COLOR, bits(1));
                expect(r.error()).toBe(INVALID_ENUM);
            }
        });

        test("ways to go on and filters are names, and another value changes nothing", () => {
            const r = plain();
            texture(r);
            r.call("glTexParameterf", TEXTURE_2D, WRAP_S, bits(CLAMP_TO_BORDER));
            r.call("glTexParameteri", TEXTURE_2D, WRAP_R, MIRRORED_REPEAT);
            expect([read(r, WRAP_S), read(r, WRAP_R), r.error()]).toEqual([CLAMP_TO_BORDER, MIRRORED_REPEAT, 0]);
            for (const [name, value] of [[WRAP_S, 0], [WRAP_R, 0x2600], [0x2800, 0x2703], [0x2801, 0x2901]]) {
                const before = read(r, name);
                r.call("glTexParameteri", TEXTURE_2D, name, value);
                expect([r.error(), read(r, name)]).toEqual([INVALID_ENUM, before]);
            }
        });

        test("a bias of the level came with version 1.4", () => {
            const old = plain(), current = texture(old);
            old.call("glTexParameterf", TEXTURE_2D, LOD_BIAS, bits(-0.5));
            expect([current().lodBias, old.error()]).toEqual([0, 0]);
            const r = newer();
            texture(r);
            r.call("glTexParameterf", TEXTURE_2D, LOD_BIAS, bits(-0.5));
            expect([read(r, LOD_BIAS), r.error()]).toEqual([-0.5, 0]);
            r.call("glGetIntegerv", 0x84FD, OUT);
            expect(r.view.getInt32(OUT, true)).toBe(15);
        });

        test("are bits below those of the base format", () => {
            const object = createTexture(7, TextureTarget.D2);
            object.images = [{ width: 4, height: 4, internalFormat: 4, layout: "rgba8unorm", samples: 0, data: null, dirty: false, version: 1 }];
            object.wrapT = CLAMP_TO_BORDER;
            expect(samplingFlags(object)).toBe(2);
            Object.assign(object, { wrapS: CLAMP_TO_BORDER, wrapR: CLAMP_TO_BORDER, magFilter: 0x2600, lodBias: 1, swizzle: 5 | 5 << 3 | 5 << 6 | 5 << 9 });
            expect(samplingFlags(object)).toBe(1 | 2 | 8 | 16 | 32 | 0xB6D << 8);
            expect(samplingFlags(object)).toBeLessThan(1 << 24);
            object.target = TextureTarget.CUBE;
            expect(samplingFlags(object)).toBe(8 | 32 | 0xB6D << 8);
        });
    });

    test("a plain context does not know anisotropy", () => {
        const r = plain(), current = texture(r);
        r.call("glTexParameteri", TEXTURE_2D, WRAP_S, 0x812F);
        r.call("glTexParameterf", TEXTURE_2D, ANISOTROPY, bits(8));
        expect([current().maxAnisotropy, r.error()]).toEqual([1, 0]);
    });

    test("anisotropy reaches the sampler as far as WebGPU allows it", () => {
        const gpu = textureGpu(), store = newStore(gpu), texture = createTexture(7, TextureTarget.D2);
        texture.images = [4, 2, 1].map(size => ({ width: size, height: size, internalFormat: 4, layout: "rgba8unorm", samples: 0, data: new Uint8Array(size * size * 4), dirty: true, version: nextTextureVersion() }));
        const sampler = (minFilter: number, maxAnisotropy: number) => {
            Object.assign(texture, { minFilter, maxAnisotropy, version: nextTextureVersion() });
            store.begin(new Map([[7, texture]]), new GLTextureChanges(new GLCommandStream()));
            const { sampler } = store.texture(7) as unknown as { sampler: GPUSamplerDescriptor };
            return [sampler.maxAnisotropy, sampler.minFilter, sampler.mipmapFilter];
        };
        const LINEAR = 0x2601, NEAREST = 0x2600, LINEAR_MIPMAP_NEAREST = 0x2701;
        expect(sampler(LINEAR_MIPMAP_NEAREST, 1)).toEqual([1, "linear", "nearest"]);
        expect(sampler(LINEAR_MIPMAP_NEAREST, 7.9)).toEqual([7, "linear", "linear"]);
        expect(sampler(LINEAR, 99)).toEqual([16, "linear", "linear"]);
        expect(sampler(NEAREST, 8)[0]).toBe(1);
        expect(gpu.counts.textures).toBe(1);
    });
});
