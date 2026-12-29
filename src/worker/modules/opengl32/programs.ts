/** Shader and program objects over the GLSL translator. */

import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { Logger, LogCategory } from "../../core/logger";
import { Mem } from "../../core/memory/mem-accessor";
import { noticeTransform } from "./assembly-programs";
import { extensionsOf } from "./capabilities";
import { GL_INVALID_ENUM, GL_INVALID_OPERATION, GL_INVALID_VALUE, MAX_VERTEX_ATTRIBS } from "./constants";
import type { OpenGLContext } from "./context";
import { compileShader, linkProgram, type CompileResult, type ShaderStage, type ShaderUnit } from "./glsl";
import { fail, readText, writeInts, writeText, type GLProgram, type GLShader } from "./objects";
import { createExecutable, createUniformExports, glTypeOf, maxNameLength, type GLExecutable } from "./uniforms";

const SHADER_STAGES: Readonly<Record<number, ShaderStage>> = { 0x8B31: "vertex", 0x8B30: "fragment" };
const GL_DELETE_STATUS = 0x8B80;
const GL_INFO_LOG_LENGTH = 0x8B84;
const MAX_FRAGMENT_OUTPUTS = 8;

const textLength = (text: string): number => text ? text.length + 1 : 0;

const SHADER_PARAMETERS: Readonly<Record<number, (shader: GLShader) => number>> = {
    0x8B4F: shader => shader.type,
    [GL_DELETE_STATUS]: shader => shader.deleted ? 1 : 0,
    0x8B81: shader => shader.unit ? 1 : 0,
    [GL_INFO_LOG_LENGTH]: shader => textLength(shader.log),
    0x8B88: shader => textLength(shader.source),
};

/** glGetProgramiv: delete, link and validate status, log length, then the counts and longest names of what is active. */
const PROGRAM_PARAMETERS: Readonly<Record<number, (program: GLProgram) => number>> = {
    [GL_DELETE_STATUS]: program => program.deleted ? 1 : 0,
    0x8B82: program => program.linked ? 1 : 0,
    0x8B83: program => program.validated ? 1 : 0,
    [GL_INFO_LOG_LENGTH]: program => textLength(program.log),
    0x8B85: program => program.shaders.length,
    0x8B86: program => program.executable?.uniforms.length ?? 0,
    0x8B87: program => maxNameLength(program.executable?.uniforms ?? []),
    0x8B89: program => program.executable?.program.attributes.length ?? 0,
    0x8B8A: program => maxNameLength(program.executable?.program.attributes ?? []),
    0x8A36: program => program.executable?.program.blocks.length ?? 0,
    0x8A35: program => maxNameLength(program.executable?.program.blocks ?? []),
};

const createShader = (name: number, type: number): GLShader =>
    ({ kind: "shader", name, type, source: "", unit: null, compiledSource: "", log: "", deleted: false });

export const createProgram = (name: number): GLProgram => ({
    kind: "program", name, shaders: [], attributeLocations: new Map(), outputLocations: new Map(),
    linked: false, validated: false, log: "", executable: null, deleted: false,
});

export const compileUnit = (ctx: OpenGLContext, stage: ShaderStage, source: string): CompileResult =>
    compileShader(stage, source, { extensions: extensionsOf(ctx.offer) });

export function compile(ctx: OpenGLContext, shader: GLShader): void {
    const { unit, log } = compileUnit(ctx, SHADER_STAGES[shader.type], shader.source);
    shader.unit = unit;
    shader.log = log;
    shader.compiledSource = shader.source;
}

/** Links what the arguments name, without touching any object. */
export function link(
    shaders: readonly { readonly stage: ShaderStage; readonly source: string; readonly unit: ShaderUnit }[],
    attributeLocations: ReadonlyMap<string, number>, outputLocations: ReadonlyMap<string, number>,
): { executable: GLExecutable | null; log: string } {
    const { program, log } = linkProgram(shaders.map(({ unit }) => unit), { attributeLocations, outputLocations, maxAttributes: MAX_VERTEX_ATTRIBS });
    const executable = program && createExecutable(program, {
        sources: shaders.map(({ stage, source }) => [stage, source]),
        attributeLocations: [...attributeLocations], outputLocations: [...outputLocations],
    });
    return { executable, log };
}

function relink(ctx: OpenGLContext, program: GLProgram): void {
    const shaders = program.shaders.flatMap(({ unit, type, compiledSource }) =>
        unit ? [{ unit, stage: SHADER_STAGES[type], source: compiledSource }] : []);
    program.validated = false;
    if (shaders.length < program.shaders.length) {
        program.linked = false;
        program.log = "error: an attached shader is not compiled\n";
        return;
    }
    const { executable, log } = link(shaders, program.attributeLocations, program.outputLocations);
    program.log = log;
    program.linked = executable !== null;
    if (!executable) return;
    if (program.executable) ctx.frame.dropProgram(program.executable);
    program.executable = executable;
    for (const { unit } of shaders) noticeTransform(ctx.objects, unit);
}

export function createProgramExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    /** @transient(log once, not guest state) */
    let missingStageNamed = false;
    /** The compatibility profile runs the fixed-function texturing here, the core profile leaves the colour open. */
    const nameMissingStage = (program: GLProgram): void => {
        if (missingStageNamed || !program.linked || program.shaders.some(({ type }) => SHADER_STAGES[type] === "fragment")) return;
        missingStageNamed = true;
        Logger.warn(LogCategory.SYSTEM, `opengl32: program ${program.name} has no fragment shader and draws only depth and stencil, like any later one without`);
    };
    type Kinds = { shader: GLShader; program: GLProgram };
    /** The shader or program of a name; otherwise the error is set and the answer null. */
    const find = <K extends keyof Kinds>(name: number, kind: K): Kinds[K] | null => {
        const object = ctx.objects.shaders.get(name >>> 0);
        if (object?.kind === kind) return object as Kinds[K];
        fail(ctx, object ? GL_INVALID_OPERATION : GL_INVALID_VALUE);
        return null;
    };
    const linked = (name: number): GLExecutable | null => {
        const program = find(name, "program");
        if (program && !program.linked) fail(ctx, GL_INVALID_OPERATION);
        return program?.linked ? program.executable : null;
    };
    const dropShader = (shader: GLShader): void => {
        for (const object of ctx.objects.shaders) if (object.kind === "program" && object.shaders.includes(shader)) return;
        ctx.objects.shaders.delete(shader.name);
    };
    const dropProgram = (program: GLProgram): void => {
        ctx.objects.shaders.delete(program.name);
        if (program.executable) ctx.frame.dropProgram(program.executable);
        for (const shader of program.shaders.splice(0)) if (shader.deleted) dropShader(shader);
    };
    const parameterQuery = <K extends keyof Kinds>(kind: K, parameters: Readonly<Record<number, (object: Kinds[K]) => number>>): ThunkImplementation =>
        (_c, _m, args) => {
            const object = find(args[0], kind);
            const parameter = parameters[args[1] >>> 0];
            if (!object) return 0;
            if (!parameter) return fail(ctx, GL_INVALID_ENUM);
            writeInts(args[2], [parameter(object)]);
            return 0;
        };
    const textQuery = <K extends keyof Kinds>(kind: K, text: (object: Kinds[K]) => string): ThunkImplementation => (_c, _m, args) => {
        const object = find(args[0], kind);
        if (!object) return 0;
        if ((args[1] | 0) < 0) return fail(ctx, GL_INVALID_VALUE);
        writeText(text(object), args[1] | 0, args[2], args[3]);
        return 0;
    };
    const bindLocation = (locations: (program: GLProgram) => Map<string, number>, limit: number): ThunkImplementation => (_c, _m, args) => {
        const program = find(args[0], "program");
        const name = readText(ctx, args[2] >>> 0);
        if (!program) return 0;
        if (args[1] >>> 0 >= limit) return fail(ctx, GL_INVALID_VALUE);
        if (name.startsWith("gl_")) return fail(ctx, GL_INVALID_OPERATION);
        locations(program).set(name, args[1] >>> 0);
        return 0;
    };

    return {
        glCreateShader: (_c, _m, args) => {
            const type = args[0] >>> 0;
            if (!SHADER_STAGES[type]) return fail(ctx, GL_INVALID_ENUM);
            const name = ctx.objects.shaders.generate();
            ctx.objects.shaders.set(name, createShader(name, type));
            return name;
        },
        glDeleteShader: (_c, _m, args) => {
            const shader = args[0] ? find(args[0], "shader") : null;
            if (!shader) return 0;
            shader.deleted = true;
            dropShader(shader);
            return 0;
        },
        glIsShader: (_c, _m, args) => ctx.objects.shaders.get(args[0] >>> 0)?.kind === "shader" ? 1 : 0,
        glShaderSource: (_c, _m, args) => {
            const shader = find(args[0], "shader");
            const count = args[1] | 0, lengths = args[3] >>> 0;
            if (!shader) return 0;
            if (count < 0) return fail(ctx, GL_INVALID_VALUE);
            let source = "";
            for (let i = 0; i < count; i++) {
                source += readText(ctx, Mem.readUint32(args[2] + i * 4) ?? 0, lengths ? Mem.readInt32(lengths + i * 4) ?? -1 : -1);
            }
            shader.source = source;
            return 0;
        },
        glCompileShader: (_c, _m, args) => {
            const shader = find(args[0], "shader");
            if (shader) compile(ctx, shader);
            return 0;
        },
        glGetShaderiv: parameterQuery("shader", SHADER_PARAMETERS),
        glGetShaderInfoLog: textQuery("shader", ({ log }) => log),
        glGetShaderSource: textQuery("shader", ({ source }) => source),

        glCreateProgram: () => {
            const name = ctx.objects.shaders.generate();
            ctx.objects.shaders.set(name, createProgram(name));
            return name;
        },
        glDeleteProgram: (_c, _m, args) => {
            const program = args[0] ? find(args[0], "program") : null;
            if (!program) return 0;
            program.deleted = true;
            if (ctx.objects.program !== program) dropProgram(program);
            return 0;
        },
        glIsProgram: (_c, _m, args) => ctx.objects.shaders.get(args[0] >>> 0)?.kind === "program" ? 1 : 0,
        glAttachShader: (_c, _m, args) => {
            const program = find(args[0], "program"), shader = find(args[1], "shader");
            if (!program || !shader) return 0;
            if (program.shaders.includes(shader)) return fail(ctx, GL_INVALID_OPERATION);
            program.shaders.push(shader);
            return 0;
        },
        glDetachShader: (_c, _m, args) => {
            const program = find(args[0], "program"), shader = find(args[1], "shader");
            if (!program || !shader) return 0;
            const at = program.shaders.indexOf(shader);
            if (at < 0) return fail(ctx, GL_INVALID_OPERATION);
            program.shaders.splice(at, 1);
            if (shader.deleted) dropShader(shader);
            return 0;
        },
        glLinkProgram: (_c, _m, args) => {
            const program = find(args[0], "program");
            if (!program) return 0;
            relink(ctx, program);
            nameMissingStage(program);
            return 0;
        },
        glUseProgram: (_c, _m, args) => {
            const program = args[0] ? find(args[0], "program") : null;
            if (args[0] && !program) return 0;
            if (program && !program.linked) return fail(ctx, GL_INVALID_OPERATION);
            const previous = ctx.objects.program;
            ctx.objects.program = program;
            if (previous?.deleted && previous !== program) dropProgram(previous);
            return 0;
        },
        glValidateProgram: (_c, _m, args) => {
            const program = find(args[0], "program");
            if (program) program.validated = program.linked;
            return 0;
        },
        glGetProgramiv: parameterQuery("program", PROGRAM_PARAMETERS),
        glGetProgramInfoLog: textQuery("program", ({ log }) => log),
        glGetAttachedShaders: (_c, _m, args) => {
            const program = find(args[0], "program");
            if (!program) return 0;
            const names = program.shaders.slice(0, Math.max(0, args[1] | 0)).map(({ name }) => name);
            if (args[2]) writeInts(args[2], [names.length]);
            writeInts(args[3], names);
            return 0;
        },

        glBindAttribLocation: bindLocation(({ attributeLocations }) => attributeLocations, MAX_VERTEX_ATTRIBS),
        glBindFragDataLocation: bindLocation(({ outputLocations }) => outputLocations, MAX_FRAGMENT_OUTPUTS),
        glGetAttribLocation: (_c, _m, args) => {
            const name = readText(ctx, args[1] >>> 0);
            const attribute = linked(args[0])?.program.attributes.find(candidate => candidate.name === name || candidate.name === `${name}[0]`);
            return attribute && !name.startsWith("gl_") ? attribute.location : -1;
        },
        glGetFragDataLocation: (_c, _m, args) => {
            const name = readText(ctx, args[1] >>> 0);
            return linked(args[0])?.program.outputs.find(output => output.name === name)?.location ?? -1;
        },
        glGetActiveAttrib: (_c, _m, args) => {
            const attribute = linked(args[0])?.program.attributes[args[1] >>> 0];
            if (!attribute) return fail(ctx, GL_INVALID_VALUE);
            writeText(attribute.name, args[2] | 0, args[3], args[6]);
            writeInts(args[4], [attribute.arraySize]);
            writeInts(args[5], [glTypeOf(attribute.type)]);
            return 0;
        },
        ...createUniformExports(ctx, linked),
    };
}
