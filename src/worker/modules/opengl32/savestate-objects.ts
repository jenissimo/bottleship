/**
 * Saved form of the objects of a context. References become numbers: a buffer its place in the list,
 * everything else its GL name. Shaders are saved as text and translated again.
 */

import type { FieldPolicy } from "../../savestate/participant";
import type { SaveValue } from "../../savestate/value-codec";
import { assembleProgram } from "./arb";
import {
    createAssemblyProgram, createGLAssembly, reserveVectors, type GLAssembly, type GLAssemblyProgram, type GLAssemblyTarget,
} from "./assembly-programs";
import type { GLClientAttributeRecord } from "./attribute-stack";
import { everyVertexArray, heldBuffers } from "./buffers";
import { GL_BACK } from "./constants";
import type { GLArrayPointer, OpenGLContext } from "./context";
import { windowTarget, type GLAttachment } from "./draw-target";
import type { ShaderStage } from "./glsl";
import {
    createFramebuffer, createVertexArray, drawBuffersOf, fixedArraysOf, useVertexArray, type GLBuffer, type GLFramebuffer, type GLNames, type GLObjects, type GLProgram, type GLShader,
    type GLVertexArray,
} from "./objects";
import { compile, compileUnit, createProgram, link } from "./programs";
import { beginQuery, createQuery, type GLQuery } from "./queries";
import { createTexture, TextureTarget, type GLTextureObject } from "./texture-object";
import { restoreUniforms, savedUniforms, type GLExecutable } from "./uniforms";

export const GL_OBJECTS_FIELDS = {
    buffers: "save",
    boundBuffers: "save",
    landing: "transient",
    uniformBuffers: "save",
    vertexArrays: "save",
    defaultVertexArray: "save",
    vertexArray: "save",
    clientAttributes: "save",
    attributeBits: "save",
    attributeFloats: "derive",
    attributeClasses: "save",
    shaders: "save",
    program: "save",
    assembly: "save",
    fences: "save",
    queries: "save",
    activeQuery: "save",
    queryAnswers: "transient",
    framebuffers: "save",
    defaultFramebuffer: "save",
    drawFramebuffer: "save",
    readFramebuffer: "save",
    renderbuffers: "save",
    renderbuffer: "save",
} as const satisfies Record<keyof GLObjects, FieldPolicy>;

export const GL_QUERY_FIELDS = {
    name: "save",
    number: "transient",
    samples: "save",
    isAvailable: "derive",
    askedIn: "transient",
    asked: "transient",
} as const satisfies Record<keyof GLQuery, FieldPolicy>;

export const GL_FRAMEBUFFER_FIELDS = {
    name: "save",
    color: "save",
    depth: "save",
    stencil: "save",
    drawBuffers: "save",
    readBuffer: "save",
    target: "derive",
} as const satisfies Record<keyof GLFramebuffer, FieldPolicy>;

export const GL_ATTACHMENT_FIELDS = {
    texture: "save",
    index: "save",
} as const satisfies Record<keyof GLAttachment, FieldPolicy>;

export const GL_ASSEMBLY_FIELDS = {
    vertex: "save",
    fragment: "save",
    programs: "save",
    errorPosition: "save",
    errorString: "save",
    links: "derive",
} as const satisfies Record<keyof GLAssembly, FieldPolicy>;

export const GL_ASSEMBLY_TARGET_FIELDS = {
    standard: "save",
    program: "save",
    environment: "save",
} as const satisfies Record<keyof GLAssemblyTarget, FieldPolicy>;

export const GL_ASSEMBLY_PROGRAM_FIELDS = {
    name: "save",
    stage: "save",
    source: "save",
    assembled: "derive",
    locals: "save",
} as const satisfies Record<keyof GLAssemblyProgram, FieldPolicy>;

/** The bytes are guest memory, which is saved anyway. */
export const GL_BUFFER_FIELDS = {
    name: "save",
    usage: "save",
    address: "save",
    size: "save",
    capacity: "save",
    version: "derive",
    mapAccess: "save",
    mapOffset: "save",
    mapLength: "save",
    deleted: "save",
    copy: "derive",
} as const satisfies Record<keyof GLBuffer, FieldPolicy>;

export const GL_VERTEX_ARRAY_FIELDS = {
    name: "save",
    elementBuffer: "save",
    enabled: "save",
    normalized: "save",
    integer: "save",
    bgra: "save",
    size: "save",
    type: "save",
    stride: "save",
    pointer: "save",
    buffers: "save",
    fixed: "save",
} as const satisfies Record<keyof GLVertexArray, FieldPolicy>;

export const GL_ARRAY_POINTER_FIELDS = {
    size: "save",
    type: "save",
    stride: "save",
    pointer: "save",
    buffer: "save",
    address: "derive",
    enabled: "save",
} as const satisfies Record<keyof GLArrayPointer, FieldPolicy>;

export const GL_SHADER_FIELDS = {
    kind: "save",
    name: "save",
    type: "save",
    source: "save",
    unit: "derive",
    compiledSource: "save",
    log: "derive",
    deleted: "save",
} as const satisfies Record<keyof GLShader, FieldPolicy>;

export const GL_PROGRAM_FIELDS = {
    kind: "save",
    name: "save",
    shaders: "save",
    attributeLocations: "save",
    outputLocations: "save",
    linked: "save",
    validated: "save",
    log: "save",
    executable: "save",
    deleted: "save",
} as const satisfies Record<keyof GLProgram, FieldPolicy>;

export const GL_EXECUTABLE_FIELDS = {
    id: "derive",
    program: "derive",
    sources: "save",
    attributeLocations: "save",
    outputLocations: "save",
    uniforms: "derive",
    locations: "derive",
    byName: "derive",
    words: "save",
    floats: "derive",
    units: "save",
    blockBindings: "save",
    derived: "derive",
    twoSided: "derive",
    version: "derive",
    bindingVersion: "derive",
} as const satisfies Record<keyof GLExecutable, FieldPolicy>;

type SavedFixedArray = Pick<GLArrayPointer, "size" | "type" | "stride" | "pointer" | "enabled"> & { buffer: number };
type SavedBuffer = Pick<GLBuffer, "name" | "usage" | "address" | "size" | "capacity" | "mapAccess" | "mapOffset" | "mapLength" | "deleted">;
type SavedLocations = [string, number][];

interface SavedVertexArray extends Pick<GLVertexArray, "name" | "enabled" | "normalized" | "integer" | "bgra" | "size" | "type" | "stride" | "pointer"> {
    elementBuffer: number;
    buffers: number[];
    fixed: SavedFixedArray[];
}

type SavedClientAttributes = Omit<GLClientAttributeRecord, "packBuffer" | "unpackBuffer" | "arrays" | "arrayBuffer"> & {
    packBuffer: number;
    unpackBuffer: number;
    arrays: SavedVertexArray;
    arrayBuffer: number;
};

interface SavedProgram extends Pick<GLProgram, "name" | "linked" | "validated" | "log" | "deleted"> {
    shaders: number[];
    attributeLocations: SavedLocations;
    outputLocations: SavedLocations;
    executable: null | {
        sources: [ShaderStage, string][];
        attributeLocations: SavedLocations;
        outputLocations: SavedLocations;
        uniforms: [string, Uint32Array][];
        blockBindings: Int32Array;
    };
}

interface SavedAssemblyProgram extends Pick<GLAssemblyProgram, "name" | "stage" | "source"> { locals: Uint32Array }
interface SavedAssembly extends Pick<GLAssembly, "errorPosition" | "errorString"> {
    /** Of both targets, the default ones first. */
    programs: SavedAssemblyProgram[];
    targets: { stage: ShaderStage; program: number; environment: Uint32Array }[];
}

/** Id 0 for a deleted texture, which leaves its place in the frame buffer object incomplete. */
type SavedAttachment = [texture: number, index: number] | null;
interface SavedFramebuffer extends Pick<GLFramebuffer, "name" | "drawBuffers" | "readBuffer"> {
    color: SavedAttachment[];
    depth: SavedAttachment;
    stencil: SavedAttachment;
}

interface SavedObjects {
    /** Names without an object, in the order of `namesOf`. */
    reserved: number[][];
    buffers: SavedBuffer[];
    boundBuffers: number[];
    uniformBuffers: [buffer: number, offset: number, size: number][];
    /** The default one first. */
    vertexArrays: SavedVertexArray[];
    vertexArray: number;
    /** What is on the stack, the oldest record first. */
    clientAttributes: SavedClientAttributes[];
    attributeBits: Uint32Array;
    attributeClasses: Uint8Array;
    shaders: (Pick<GLShader, "name" | "type" | "source" | "compiledSource" | "deleted">)[];
    programs: SavedProgram[];
    program: number;
    assembly: SavedAssembly;
    /** The default one first. */
    framebuffers: SavedFramebuffer[];
    drawFramebuffer: number;
    readFramebuffer: number;
    /** Their images are saved with the textures. */
    renderbuffers: number[];
    renderbuffer: number;
    queries: [name: number, samples: number][];
    /** 0 for none. */
    activeQuery: number;
}

const namesOf = ({ buffers, vertexArrays, shaders, fences, assembly, framebuffers, renderbuffers, queries }: GLObjects) =>
    [buffers, vertexArrays, shaders, fences, assembly.programs, framebuffers, renderbuffers, queries] as GLNames<unknown>[];

const targetsOf = ({ vertex, fragment }: GLAssembly): GLAssemblyTarget[] => [vertex, fragment];

const saveAssembly = (assembly: GLAssembly): SavedAssembly => ({
    errorPosition: assembly.errorPosition, errorString: assembly.errorString,
    programs: [...targetsOf(assembly).map(({ standard }) => standard), ...assembly.programs]
        .map(({ name, stage, source, locals }) => ({ name, stage, source, locals: locals.words.slice() })),
    targets: targetsOf(assembly).map(({ standard, program, environment }) =>
        ({ stage: standard.stage, program: program.name, environment: environment.words.slice() })),
});

function restoreAssembly(objects: GLObjects, { errorPosition, errorString, programs, targets }: SavedAssembly): void {
    const { assembly } = objects;
    for (const { name, stage, source, locals } of programs) {
        const program = name ? createAssemblyProgram(name, stage) : assembly[stage].standard;
        if (name) assembly.programs.set(name, program);
        program.source = source;
        program.assembled = source ? assembleProgram(stage, source).program : null;
        reserveVectors(program.locals, locals.length / 4);
        program.locals.words.set(locals);
    }
    for (const { stage, program, environment } of targets) {
        assembly[stage].program = assembly.programs.get(program) ?? assembly[stage].standard;
        assembly[stage].environment.words.set(environment);
    }
    assembly.errorPosition = errorPosition;
    assembly.errorString = errorString;
}

type Textures = ReadonlyMap<number, GLTextureObject>;

function saveFramebuffer({ name, color, depth, stencil, drawBuffers, readBuffer }: GLFramebuffer, textures: Textures): SavedFramebuffer {
    const saved = (attachment: GLAttachment | null): SavedAttachment =>
        attachment && [textures.get(attachment.texture.id) === attachment.texture ? attachment.texture.id : 0, attachment.index];
    return { name, color: color.map(saved), depth: saved(depth), stencil: saved(stencil), drawBuffers: drawBuffers.slice(), readBuffer };
}

function restoreFramebuffer(framebuffer: GLFramebuffer, { color, depth, stencil, drawBuffers, readBuffer }: SavedFramebuffer, textures: Textures): void {
    const restored = (saved: SavedAttachment): GLAttachment | null => saved && { texture: textures.get(saved[0]) ?? createTexture(0, TextureTarget.D2), index: saved[1] };
    color.forEach((saved, i) => { framebuffer.color[i] = restored(saved); });
    framebuffer.depth = restored(depth);
    framebuffer.stencil = restored(stencil);
    framebuffer.drawBuffers.set(drawBuffers);
    framebuffer.readBuffer = readBuffer;
    if (!framebuffer.name) framebuffer.target = windowTarget(drawBuffers[0]);
}

export function saveObjects(objects: GLObjects, textures: Textures): SaveValue {
    // A deleted buffer lives on in the vertex arrays that hold it.
    const buffers = [...new Set([...objects.buffers, ...everyVertexArray(objects).flatMap(heldBuffers)])];
    const place = (buffer: GLBuffer | null): number => buffer ? buffers.indexOf(buffer) : -1;
    const savedVertexArray = (array: GLVertexArray): SavedVertexArray => ({
        ...array, elementBuffer: place(array.elementBuffer), buffers: array.buffers.map(place),
        size: array.size.slice(), type: array.type.slice(), stride: array.stride.slice(), pointer: array.pointer.slice(),
        fixed: fixedArraysOf(array.fixed).map(({ address: _, ...pointer }) => ({ ...pointer, buffer: place(pointer.buffer) })),
    });
    const { depth, records } = objects.clientAttributes;
    const saved: SavedObjects = {
        reserved: namesOf(objects).map(names => names.reserved()),
        buffers: buffers.map(({ version: _version, copy: _copy, ...buffer }) => buffer),
        boundBuffers: objects.boundBuffers.map(place),
        uniformBuffers: objects.uniformBuffers.map(({ buffer, offset, size }) => [place(buffer), offset, size]),
        vertexArrays: [objects.defaultVertexArray, ...objects.vertexArrays].map(savedVertexArray),
        vertexArray: objects.vertexArray.name,
        clientAttributes: records.slice(0, depth).map(record => ({
            ...record, packBuffer: place(record.packBuffer), unpackBuffer: place(record.unpackBuffer), arrays: savedVertexArray(record.arrays), arrayBuffer: place(record.arrayBuffer),
        })),
        attributeBits: objects.attributeBits.slice(),
        attributeClasses: objects.attributeClasses.slice(),
        shaders: [...objects.shaders].filter(object => object.kind === "shader")
            .map(({ name, type, source, compiledSource, deleted }) => ({ name, type, source, compiledSource, deleted })),
        programs: [...objects.shaders].filter(object => object.kind === "program").map(program => ({
            name: program.name, linked: program.linked, validated: program.validated, log: program.log, deleted: program.deleted,
            shaders: program.shaders.map(({ name }) => name),
            attributeLocations: [...program.attributeLocations], outputLocations: [...program.outputLocations],
            executable: program.executable && saveExecutable(program.executable),
        })),
        program: objects.program?.name ?? 0,
        assembly: saveAssembly(objects.assembly),
        framebuffers: [objects.defaultFramebuffer, ...objects.framebuffers].map(framebuffer => saveFramebuffer(framebuffer, textures)),
        drawFramebuffer: objects.drawFramebuffer.name,
        readFramebuffer: objects.readFramebuffer.name,
        renderbuffers: [...objects.renderbuffers].map(({ id }) => -id),
        renderbuffer: objects.renderbuffer ? -objects.renderbuffer.id : 0,
        queries: [...objects.queries].map(({ name, samples }) => [name, samples]),
        activeQuery: objects.activeQuery?.name ?? 0,
    };
    return saved as unknown as SaveValue;
}

const saveExecutable = (executable: GLExecutable): SavedProgram["executable"] => ({
    sources: executable.sources.map(([stage, source]) => [stage, source]),
    attributeLocations: executable.attributeLocations.map(([name, location]) => [name, location]),
    outputLocations: executable.outputLocations.map(([name, location]) => [name, location]),
    uniforms: savedUniforms(executable),
    blockBindings: executable.blockBindings.slice(),
});

function restoreExecutable(ctx: OpenGLContext, { name }: GLProgram, saved: NonNullable<SavedProgram["executable"]>): GLExecutable {
    const shaders = saved.sources.map(([stage, source]) => {
        const { unit, log } = compileUnit(ctx, stage, source);
        if (!unit) throw new Error(`opengl32: a shader of saved program ${name} does not compile: ${log}`);
        return { stage, source, unit };
    });
    const { executable, log } = link(shaders, new Map(saved.attributeLocations), new Map(saved.outputLocations));
    if (!executable) throw new Error(`opengl32: saved program ${name} does not link: ${log}`);
    restoreUniforms(executable, saved.uniforms);
    executable.blockBindings.set(saved.blockBindings.subarray(0, executable.blockBindings.length));
    return executable;
}

/** Into the fresh objects of a reset context, whose offer and textures are already the saved ones. */
export function restoreObjects(ctx: OpenGLContext, value: SaveValue): void {
    const saved = value as unknown as SavedObjects;
    const { objects } = ctx;
    const buffers = saved.buffers.map((buffer): GLBuffer => ({ ...buffer, version: 1, copy: null }));
    const bufferAt = (place: number): GLBuffer | null => place < 0 ? null : buffers[place];
    for (const buffer of buffers) if (!buffer.deleted) objects.buffers.set(buffer.name, buffer);
    saved.boundBuffers.forEach((place, slot) => { objects.boundBuffers[slot] = bufferAt(place); });
    saved.uniformBuffers.forEach(([place, offset, size], i) => { Object.assign(objects.uniformBuffers[i], { buffer: bufferAt(place), offset, size }); });

    const fill = (array: GLVertexArray, entry: SavedVertexArray): GLVertexArray => {
        array.elementBuffer = bufferAt(entry.elementBuffer);
        array.enabled = entry.enabled;
        array.normalized = entry.normalized;
        array.integer = entry.integer;
        array.bgra = entry.bgra;
        array.size.set(entry.size);
        array.type.set(entry.type);
        array.stride.set(entry.stride);
        array.pointer.set(entry.pointer);
        entry.buffers.forEach((place, i) => { array.buffers[i] = bufferAt(place); });
        fixedArraysOf(array.fixed).forEach((pointer, i) => { Object.assign(pointer, entry.fixed[i], { buffer: bufferAt(entry.fixed[i].buffer) }); });
        return array;
    };
    for (const entry of saved.vertexArrays) {
        const array = fill(entry.name ? createVertexArray(entry.name) : objects.defaultVertexArray, entry);
        if (entry.name) objects.vertexArrays.set(entry.name, array);
    }
    objects.clientAttributes.depth = saved.clientAttributes.length;
    objects.clientAttributes.records.push(...saved.clientAttributes.map((entry): GLClientAttributeRecord => ({
        ...entry, packBuffer: bufferAt(entry.packBuffer), unpackBuffer: bufferAt(entry.unpackBuffer), arrays: fill(createVertexArray(0), entry.arrays), arrayBuffer: bufferAt(entry.arrayBuffer),
    })));
    useVertexArray(ctx, objects.vertexArrays.get(saved.vertexArray) ?? objects.defaultVertexArray);
    objects.attributeBits.set(saved.attributeBits);
    objects.attributeClasses.set(saved.attributeClasses);

    for (const { name, type, source, compiledSource, deleted } of saved.shaders) {
        const shader: GLShader = { kind: "shader", name, type, source: compiledSource, unit: null, compiledSource: "", log: "", deleted };
        if (compiledSource) compile(ctx, shader);
        shader.source = source;
        objects.shaders.set(name, shader);
    }
    for (const entry of saved.programs) {
        const program = createProgram(entry.name);
        program.shaders = entry.shaders.map(name => objects.shaders.get(name) as GLShader);
        for (const [name, location] of entry.attributeLocations) program.attributeLocations.set(name, location);
        for (const [name, location] of entry.outputLocations) program.outputLocations.set(name, location);
        if (entry.executable) program.executable = restoreExecutable(ctx, program, entry.executable);
        program.linked = entry.linked;
        program.validated = entry.validated;
        program.log = entry.log;
        program.deleted = entry.deleted;
        objects.shaders.set(entry.name, program);
    }
    const current = objects.shaders.get(saved.program);
    objects.program = current?.kind === "program" ? current : null;
    restoreAssembly(objects, saved.assembly);

    const { framebuffers, defaultFramebuffer, renderbuffers } = objects;
    for (const name of saved.renderbuffers) renderbuffers.set(name, ctx.textures.get(-name)!);
    objects.renderbuffer = renderbuffers.get(saved.renderbuffer);
    for (const entry of saved.framebuffers) {
        const framebuffer = entry.name ? createFramebuffer(entry.name) : defaultFramebuffer;
        restoreFramebuffer(framebuffer, entry, ctx.textures);
        if (entry.name) framebuffers.set(entry.name, framebuffer);
    }
    objects.drawFramebuffer = framebuffers.get(saved.drawFramebuffer) ?? defaultFramebuffer;
    objects.readFramebuffer = framebuffers.get(saved.readFramebuffer) ?? defaultFramebuffer;
    for (const [name, samples] of saved.queries) objects.queries.set(name, createQuery(name, samples));
    // What it had counted is gone with the renderer.
    if (saved.activeQuery) beginQuery(ctx, objects.queries.get(saved.activeQuery) ?? createQuery(saved.activeQuery));
    namesOf(objects).forEach((names, i) => { for (const name of saved.reserved[i]) names.reserve(name); });
}

/** Before version 7 there were no objects: the fixed-function arrays were fields of the context. */
export function objectsOfOldState(objects: GLObjects, context: Readonly<Record<string, SaveValue>>): SaveValue {
    const saved = saveObjects(objects, new Map()) as unknown as SavedObjects;
    const arrays = [context.vertexArray, context.normalArray, context.colorArray, ...context.texCoordArrays as SaveValue[]];
    saved.vertexArrays[0].fixed = arrays.map(array => ({ ...array as unknown as SavedFixedArray, buffer: -1 }));
    return saved as unknown as SaveValue;
}

/** Gives a save from before version 14 the state of assembly programs that nobody touched. */
export function withAssembly(value: SaveValue): SaveValue {
    const saved = value as unknown as SavedObjects;
    return { ...saved, reserved: [...saved.reserved, []], assembly: saveAssembly(createGLAssembly()) } as unknown as SaveValue;
}

/** Gives a save from before version 23 the window alone, with the buffers that glDrawBuffer and glReadBuffer had chosen. */
export function withFramebuffers(value: SaveValue, drawBuffer = GL_BACK, readBuffer = GL_BACK): SaveValue {
    const saved = value as unknown as SavedObjects, { drawBuffers: _, ...window } = saveFramebuffer(createFramebuffer(0), new Map());
    return {
        ...saved, reserved: [...saved.reserved, [], []], framebuffers: [{ ...window, drawBuffer, readBuffer }],
        drawFramebuffer: 0, readFramebuffer: 0, renderbuffers: [], renderbuffer: 0,
    } as unknown as SaveValue;
}

/** Gives a save from before version 28 no queries. */
export function withQueries(value: SaveValue): SaveValue {
    const saved = value as unknown as SavedObjects;
    return { ...saved, reserved: [...saved.reserved, []], queries: [], activeQuery: 0 } as unknown as SaveValue;
}

/** Gives a save from before version 25 a buffer for each output of its frame buffer objects. */
export function withDrawBuffers(value: SaveValue): SaveValue {
    const saved = value as Record<string, SaveValue>;
    const framebuffers = (saved.framebuffers as Record<string, SaveValue>[]).map(({ drawBuffer, ...framebuffer }) => ({ ...framebuffer, drawBuffers: drawBuffersOf(drawBuffer as number) }));
    return { ...saved, framebuffers };
}

/** Gives a save from before version 19 a stack without client attributes. */
export const withClientAttributes = (value: SaveValue): SaveValue => ({ ...value as Record<string, SaveValue>, clientAttributes: [] });

/** Gives a save the arrays that came later. Before version 13 there were two sets of coordinates and nothing behind them. */
export function withEveryFixedArray(value: SaveValue): SaveValue {
    const saved = value as unknown as SavedObjects;
    const fresh = fixedArraysOf(createVertexArray(0).fixed).map(({ address: _, ...pointer }): SavedFixedArray => ({ ...pointer, buffer: -1 }));
    const vertexArrays = saved.vertexArrays.map(array => ({ ...array, fixed: [...array.fixed, ...fresh.slice(array.fixed.length)] }));
    return { ...saved, vertexArrays } as unknown as SaveValue;
}
