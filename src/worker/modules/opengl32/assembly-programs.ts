/**
 * Program objects of GL_ARB_vertex_program and GL_ARB_fragment_program. Each target runs its own
 * program; the pair that is in use links to an executable like the shaders of a GLSL program.
 */

import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { Logger, LogCategory } from "../../core/logger";
import { Mem } from "../../core/memory/mem-accessor";
import { assembleProgram, PROGRAM_LIMITS, type AssembledProgram, type ProgramLimits, type ProgramResources } from "./arb";
import { bitsToF64 } from "./by-value";
import { hasAssemblyPrograms } from "./capabilities";
import { guestViews } from "./client-arrays";
import { GL_ALPHA_TEST, GL_FRAGMENT_PROGRAM, GL_INVALID_ENUM, GL_INVALID_OPERATION, GL_INVALID_VALUE, GL_RENDER, GL_VERTEX_PROGRAM, MAX_VERTEX_ATTRIBS } from "./constants";
import type { OpenGLContext } from "./context";
import { parameterRun, stateRun, type ParameterVectors } from "./derived-values";
import { fixedFragmentProgram, fixedVertexProgram } from "./fixed-programs";
import { linkProgram, type ShaderStage, type ShaderUnit } from "./glsl";
import { fail, GLNames, writeInts, type GLObjects } from "./objects";
import { createExecutable, type GLExecutable } from "./uniforms";

export interface GLAssemblyProgram {
    /** 0 for the default program of a target. */
    readonly name: number;
    readonly stage: ShaderStage;
    /** The last string that loaded, one character per byte. */
    source: string;
    /** Null until a string loads. */
    assembled: AssembledProgram | null;
    /** `program.local[]` as far as somebody uses it. */
    readonly locals: ParameterVectors;
}

export interface GLAssemblyTarget {
    readonly standard: GLAssemblyProgram;
    program: GLAssemblyProgram;
    /** `program.env[]`. */
    readonly environment: ParameterVectors;
}

export interface GLAssembly {
    readonly vertex: GLAssemblyTarget;
    readonly fragment: GLAssemblyTarget;
    /** Both targets share their names. */
    readonly programs: GLNames<GLAssemblyProgram>;
    errorPosition: number;
    errorString: string;
    /** What each pair in use linked to: by its vertex program, then by its fragment program or null without one. */
    readonly links: Map<AssembledProgram, Map<AssembledProgram | null, GLExecutable | null>>;
}

function createVectors(count: number): ParameterVectors {
    const words = new Uint32Array(count * 4);
    return { words, floats: new Float32Array(words.buffer) };
}

/** Makes room for `count` vectors. */
export function reserveVectors(vectors: ParameterVectors, count: number): void {
    const { words } = vectors;
    if (words.length >= count * 4) return;
    Object.assign(vectors, createVectors(Math.max(count, words.length >> 1)));
    vectors.words.set(words);
}

export const createAssemblyProgram = (name: number, stage: ShaderStage): GLAssemblyProgram =>
    ({ name, stage, source: "", assembled: null, locals: createVectors(0) });

export function createGLAssembly(): GLAssembly {
    const target = (stage: ShaderStage): GLAssemblyTarget => {
        const standard = createAssemblyProgram(0, stage);
        return { standard, program: standard, environment: createVectors(PROGRAM_LIMITS[stage].environment) };
    };
    return { vertex: target("vertex"), fragment: target("fragment"), programs: new GLNames(), errorPosition: -1, errorString: "", links: new Map() };
}

/** Looks whether a shader that is in use now, or can be, places its vertices like the fixed functions. */
export function noticeTransform(objects: GLObjects, unit: ShaderUnit | undefined): void {
    if (unit?.builtins.has("gl_ModelViewProjectionMatrix")) objects.sharesTransform = true;
}

// ---- Drawing

/** @transient(limits the messages) */
let messages = 0;
function warn(message: string): void {
    if (messages++ < 16) Logger.warn(LogCategory.SYSTEM, `opengl32: ${message}`);
}

/** A stage of a draw and its `program.local[]`, null for one that the fixed functions run. */
interface Stage { readonly assembled: AssembledProgram; readonly locals: ParameterVectors | null }

function link(ctx: OpenGLContext, vertex: Stage, fragment: Stage | null): GLExecutable | null {
    const stages = fragment ? [vertex, fragment] : [vertex];
    const { program, log } = linkProgram(stages.map(({ assembled }) => assembled.unit), { maxAttributes: MAX_VERTEX_ATTRIBS });
    if (!program) {
        warn(`${namesInUse(ctx)} do not fit together: ${log}`);
        return null;
    }
    const executable = createExecutable(program, { sources: [], attributeLocations: [], outputLocations: [] });
    const derived = [...executable.derived];
    for (const { assembled: { unit: { stage }, parameters, parameterArray, textures }, locals } of stages) {
        const array = executable.byName.get(`${parameterArray}[0]`);
        if (array) for (const { at, count, source } of parameters) {
            const place = array.offset + at * array.stride;
            if (source.kind === "constant") executable.floats.set(source.value, place);
            else if (source.kind === "state") derived.push(stateRun(place, count, source));
            else {
                const vectors = source.kind === "env" ? ctx.objects.assembly[stage].environment : locals!;
                reserveVectors(vectors, source.index + count);
                derived.push(parameterRun(place, count, vectors, source.index));
            }
        }
        for (const { name, unit } of textures) {
            const slot = executable.byName.get(name)?.slots?.[0] ?? -1;
            if (slot >= 0) executable.units[slot] = unit;
        }
    }
    const { builtins } = vertex.assembled.unit;
    return { ...executable, derived, twoSided: vertex.locals ? null : builtins.has("gl_BackColor") || builtins.has("gl_BackSecondaryColor") };
}

/** For a message about a draw without a program of glUseProgram. */
export function namesInUse({ enableFlags, objects: { assembly: { vertex, fragment } } }: OpenGLContext): string {
    const name = (target: number, { program }: GLAssemblyTarget): string => enableFlags.has(target) ? `${program.stage} program ${program.name}` : `fixed ${program.stage} functions`;
    return `${name(GL_VERTEX_PROGRAM, vertex)} and ${name(GL_FRAGMENT_PROGRAM, fragment)}`;
}

/**
 * The program that a draw runs: that of glUseProgram, else the assembly programs whose targets are
 * enabled, with the fixed functions in place of a missing one. Null stands for the fixed functions
 * without the GPU, undefined for a draw that cannot be made.
 */
export function programInUse(ctx: OpenGLContext): GLExecutable | null | undefined {
    const { enableFlags, objects: { program, assembly, sharesTransform } } = ctx;
    if (program) return program.executable;
    const wantsVertex = enableFlags.has(GL_VERTEX_PROGRAM), wantsFragment = enableFlags.has(GL_FRAGMENT_PROGRAM);
    if (!(wantsVertex || wantsFragment) && (!sharesTransform || ctx.renderMode !== GL_RENDER)) return null;
    if (!hasAssemblyPrograms(ctx.offer)) return null;
    const { program: vertex } = assembly.vertex, { program: fragment } = assembly.fragment;
    if ((wantsVertex && !vertex.assembled) || (wantsFragment && !fragment.assembled)) {
        fail(ctx, GL_INVALID_OPERATION);
        return undefined;
    }
    // Depth and stencil alone need no fragment stage, as long as it throws nothing away.
    const showsFragments = ctx.colorMaskR || ctx.colorMaskG || ctx.colorMaskB || ctx.colorMaskA || enableFlags.has(GL_ALPHA_TEST);
    const second = wantsFragment ? fragment.assembled : showsFragments ? fixedFragmentProgram(ctx, !wantsVertex) : null;
    const first = wantsVertex ? vertex.assembled! : fixedVertexProgram(ctx, second);
    let pairs = assembly.links.get(first);
    if (!pairs) assembly.links.set(first, pairs = new Map());
    let executable = pairs.get(second);
    if (executable === undefined) {
        executable = link(ctx, { assembled: first, locals: wantsVertex ? vertex.locals : null },
            second && { assembled: second, locals: wantsFragment ? fragment.locals : null });
        pairs.set(second, executable);
    }
    return executable ?? undefined;
}

/** Forgets what a program loaded, and every link with it. */
function unload(ctx: OpenGLContext, { stage, assembled }: GLAssemblyProgram): void {
    if (!assembled) return;
    const { links } = ctx.objects.assembly;
    const drop = (executable: GLExecutable | null | undefined): void => { if (executable) ctx.frame.dropProgram(executable); };
    if (stage === "vertex") {
        links.get(assembled)?.forEach(drop);
        links.delete(assembled);
    } else for (const pairs of links.values()) {
        drop(pairs.get(assembled));
        pairs.delete(assembled);
    }
}

// ---- Queries

const GL_PROGRAM_FORMAT_ASCII = 0x8875;
const GL_PROGRAM_STRING = 0x8628;
export const PROGRAM_MATRICES = PROGRAM_LIMITS.vertex.matrices;

/** Counted in this order from GL_PROGRAM_INSTRUCTIONS on: in use, limit, then both again for native resources. */
const RESOURCES: readonly (keyof ProgramResources & keyof ProgramLimits)[] = ["instructions", "temporaries", "parameters", "attributes", "addressRegisters"];
/** From GL_PROGRAM_ALU_INSTRUCTIONS on: in use, native ones in use, then the limits. */
const FRAGMENT_RESOURCES: readonly (keyof ProgramResources)[] = ["aluInstructions", "textureInstructions", "textureIndirections"];

function programValue({ program }: GLAssemblyTarget, pname: number): number | null {
    const { stage, assembled } = program, limits = PROGRAM_LIMITS[stage];
    switch (pname) {
        case 0x8627: return program.source.length;
        case 0x8876: return GL_PROGRAM_FORMAT_ASCII;
        case 0x8677: return program.name;
        case 0x88B4: return limits.locals;
        case 0x88B5: return limits.environment;
        case 0x88B6: return 1; // Every resource is a native one.
    }
    const used = (resource: keyof ProgramResources): number => assembled?.resources[resource] ?? 0;
    const general = RESOURCES[(pname - 0x88A0) >> 2];
    if (general) return pname & 1 ? limits[general] : used(general);
    const special = FRAGMENT_RESOURCES[(pname - 0x8805) % 3];
    if (stage === "vertex" || !special || pname > 0x8810) return null;
    return pname < 0x880B ? used(special) : special === "textureIndirections" ? limits.textureIndirections : limits.instructions;
}

/** glGetIntegerv for the state of the extensions; null for a name that is not theirs, and in a context without them. */
export function assemblyState(ctx: OpenGLContext, pname: number): number | null {
    if (!hasAssemblyPrograms(ctx.offer)) return null;
    switch (pname) {
        case 0x864B: return ctx.objects.assembly.errorPosition;
        case 0x8640: return ctx.currentStack().top + 1;
        case 0x862E: return ctx.programStacks[0].maxDepth;
        case 0x862F: return PROGRAM_MATRICES;
        default: return null;
    }
}

// ---- Entry points

export function createAssemblyExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    const exports: Record<string, ThunkImplementation> = {};

    const targetOf = (name: number): GLAssemblyTarget | null => {
        const { vertex, fragment } = ctx.objects.assembly;
        if (name === GL_VERTEX_PROGRAM) return vertex;
        if (name === GL_FRAGMENT_PROGRAM) return fragment;
        fail(ctx, GL_INVALID_ENUM);
        return null;
    };
    /** The vectors in which a call reads or writes number `index`, null after an error. */
    const vectorsOf = (name: number, index: number, isLocal: boolean): ParameterVectors | null => {
        const target = targetOf(name >>> 0);
        if (!target) return null;
        const { locals, environment } = PROGRAM_LIMITS[target.program.stage];
        if (index >>> 0 >= (isLocal ? locals : environment)) {
            fail(ctx, GL_INVALID_VALUE);
            return null;
        }
        const vectors = isLocal ? target.program.locals : target.environment;
        reserveVectors(vectors, index + 1);
        return vectors;
    };

    for (const [kind, isLocal] of [["Env", false], ["Local", true]] as const) {
        exports[`glProgram${kind}Parameter4fARB`] = (_c, _m, args) => {
            const vectors = vectorsOf(args[0], args[1], isLocal);
            if (vectors) for (let k = 0; k < 4; k++) vectors.words[args[1] * 4 + k] = args[2 + k];
            return 0;
        };
        exports[`glProgram${kind}Parameter4fvARB`] = (_c, _m, args) => {
            const vectors = vectorsOf(args[0], args[1], isLocal), { dv } = guestViews(ctx);
            if (vectors) for (let k = 0; k < 4; k++) vectors.words[args[1] * 4 + k] = dv.getUint32((args[2] >>> 0) + k * 4, true);
            return 0;
        };
        exports[`glProgram${kind}Parameter4dARB`] = (_c, _m, args) => {
            const vectors = vectorsOf(args[0], args[1], isLocal);
            if (vectors) for (let k = 0; k < 4; k++) vectors.floats[args[1] * 4 + k] = bitsToF64(args[2 + k * 2], args[3 + k * 2]);
            return 0;
        };
        exports[`glProgram${kind}Parameter4dvARB`] = (_c, _m, args) => {
            const vectors = vectorsOf(args[0], args[1], isLocal), { dv } = guestViews(ctx);
            if (vectors) for (let k = 0; k < 4; k++) vectors.floats[args[1] * 4 + k] = dv.getFloat64((args[2] >>> 0) + k * 8, true);
            return 0;
        };
        exports[`glGetProgram${kind}ParameterfvARB`] = (_c, _m, args) => {
            const vectors = vectorsOf(args[0], args[1], isLocal);
            if (vectors) writeInts(args[2] >>> 0, vectors.words.subarray(args[1] * 4, args[1] * 4 + 4));
            return 0;
        };
        exports[`glGetProgram${kind}ParameterdvARB`] = (_c, _m, args) => {
            const vectors = vectorsOf(args[0], args[1], isLocal);
            if (vectors) for (let k = 0; k < 4; k++) Mem.writeFloat64((args[2] >>> 0) + k * 8, vectors.floats[args[1] * 4 + k]);
            return 0;
        };
    }

    exports["glProgramStringARB"] = (_c, _m, args) => {
        const target = targetOf(args[0] >>> 0), length = args[2] | 0, address = args[3] >>> 0;
        if (!target) return 0;
        if (args[1] >>> 0 !== GL_PROGRAM_FORMAT_ASCII) return fail(ctx, GL_INVALID_ENUM);
        if (length < 0) return fail(ctx, GL_INVALID_VALUE);
        const source = Array.from(guestViews(ctx).u8.subarray(address, address + length), byte => String.fromCharCode(byte)).join("");
        const { program } = target, { assembly } = ctx.objects;
        const { program: assembled, errorPosition, log } = assembleProgram(program.stage, source);
        assembly.errorPosition = errorPosition;
        assembly.errorString = log;
        if (!assembled) {
            warn(`${program.stage} program ${program.name} does not load: ${log}`);
            return fail(ctx, GL_INVALID_OPERATION);
        }
        unload(ctx, program);
        program.source = source;
        program.assembled = assembled;
        noticeTransform(ctx.objects, assembled.unit);
        return 0;
    };
    exports["glBindProgramARB"] = (_c, _m, args) => {
        const target = targetOf(args[0] >>> 0), name = args[1] >>> 0;
        if (!target) return 0;
        const { programs } = ctx.objects.assembly, { stage } = target.standard;
        let program = name ? programs.get(name) : target.standard;
        if (!program) programs.set(name, program = createAssemblyProgram(name, stage));
        if (program.stage !== stage) return fail(ctx, GL_INVALID_OPERATION);
        target.program = program;
        return 0;
    };
    exports["glDeleteProgramsARB"] = (_c, _m, args) => {
        const count = args[0] | 0, { programs, vertex, fragment } = ctx.objects.assembly;
        if (count < 0) return fail(ctx, GL_INVALID_VALUE);
        for (let i = 0; i < count; i++) {
            const program = programs.delete(Mem.readUint32((args[1] >>> 0) + i * 4) ?? 0);
            if (!program) continue;
            for (const target of [vertex, fragment]) if (target.program === program) target.program = target.standard;
            unload(ctx, program);
        }
        return 0;
    };
    exports["glGenProgramsARB"] = (_c, _m, args) => {
        const count = args[0] | 0;
        if (count < 0) return fail(ctx, GL_INVALID_VALUE);
        writeInts(args[1] >>> 0, Array.from({ length: count }, () => ctx.objects.assembly.programs.generate()));
        return 0;
    };
    exports["glIsProgramARB"] = (_c, _m, args) => ctx.objects.assembly.programs.get(args[0] >>> 0) ? 1 : 0;

    exports["glGetProgramivARB"] = (_c, _m, args) => {
        const target = targetOf(args[0] >>> 0);
        if (!target) return 0;
        const value = programValue(target, args[1] >>> 0);
        if (value === null) return fail(ctx, GL_INVALID_ENUM);
        writeInts(args[2] >>> 0, [value]);
        return 0;
    };
    exports["glGetProgramStringARB"] = (_c, _m, args) => {
        const target = targetOf(args[0] >>> 0);
        if (!target) return 0;
        if (args[1] >>> 0 !== GL_PROGRAM_STRING) return fail(ctx, GL_INVALID_ENUM);
        Mem.writeBytes(args[2] >>> 0, Uint8Array.from(target.program.source, character => character.charCodeAt(0)));
        return 0;
    };
    return exports;
}
