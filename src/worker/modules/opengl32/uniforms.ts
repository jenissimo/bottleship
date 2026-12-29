/** What a linked program holds: uniform values, texture units, block bindings, and the calls that set and read them. */

import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { guestViews } from "./client-arrays";
import { GL_FLOAT, GL_INVALID_ENUM, GL_INVALID_OPERATION, GL_INVALID_VALUE, MAX_UNIFORM_BUFFER_BINDINGS } from "./constants";
import type { OpenGLContext } from "./context";
import { matrixUniformRuns, type DerivedRun } from "./derived-values";
import {
    componentOffsets, STAGE_BIT, typeName, type GlslType, type LinkedProgram, type ShaderStage, type UniformEntry,
} from "./glsl";
import { fail, readText, writeInts, writeText } from "./objects";
import { Mem } from "../../core/memory/mem-accessor";

export const MAX_COMBINED_TEXTURE_UNITS = 32;
const GL_INVALID_INDEX = 0xFFFFFFFF;

const enum Kind { FLOAT = 0, INT = 1, UINT = 2 }

/** An active uniform in the order of glGetActiveUniform: default block, samplers, then the members of the blocks. */
export interface GLUniform {
    readonly name: string;
    readonly type: GlslType;
    readonly glType: number;
    readonly arraySize: number;
    /** First location, -1 for a member of a uniform block and for the built-in `gl_` ones. */
    readonly location: number;
    /** Index of its block, -1 for the default block. */
    readonly block: number;
    readonly entry: UniformEntry | null;
    readonly scalar: "float" | "int" | "uint" | "bool" | "sampler";
    readonly columns: number;
    readonly components: number;
    /** In dwords: the first element in the default block, from one element to the next, and the components inside one. */
    readonly offset: number;
    readonly stride: number;
    readonly order: readonly number[];
    /** Texture slot of each element of a sampler. */
    readonly slots: readonly number[] | null;
}

/** One successful link. Never changed but for the values. */
export interface GLExecutable {
    /** Different for every link, so pipelines can be remembered by it. */
    readonly id: number;
    readonly program: LinkedProgram;
    /** What it was linked from, for a saved state. */
    readonly sources: readonly (readonly [stage: ShaderStage, source: string])[];
    readonly attributeLocations: readonly (readonly [string, number])[];
    readonly outputLocations: readonly (readonly [string, number])[];
    readonly uniforms: readonly GLUniform[];
    /** By location; the element is the location minus the uniform's first one. */
    readonly locations: readonly GLUniform[];
    readonly byName: ReadonlyMap<string, GLUniform>;
    /** The default uniform block in std140. */
    readonly words: Uint32Array;
    readonly floats: Float32Array;
    /** Texture unit of each texture slot. */
    readonly units: Int32Array;
    readonly blockBindings: Int32Array;
    /** What the default block takes from the context before every draw. */
    readonly derived: readonly DerivedRun[];
    /** Whether a back face gets colours of its own; null where glEnable decides it. */
    readonly twoSided: boolean | null;
    /** Changes with `words`. */
    version: number;
    /** Changes with `units` and `blockBindings`. */
    bindingVersion: number;
}

const GL_TYPES: Readonly<Record<string, number>> = {
    float: GL_FLOAT, vec2: 0x8B50, vec3: 0x8B51, vec4: 0x8B52, int: 0x1404, ivec2: 0x8B53, ivec3: 0x8B54, ivec4: 0x8B55,
    uint: 0x1405, uvec2: 0x8DC6, uvec3: 0x8DC7, uvec4: 0x8DC8, bool: 0x8B56, bvec2: 0x8B57, bvec3: 0x8B58, bvec4: 0x8B59,
    mat2: 0x8B5A, mat3: 0x8B5B, mat4: 0x8B5C, mat2x3: 0x8B65, mat2x4: 0x8B66, mat3x2: 0x8B67, mat3x4: 0x8B68, mat4x2: 0x8B69, mat4x3: 0x8B6A,
    sampler1D: 0x8B5D, sampler2D: 0x8B5E, sampler3D: 0x8B5F, samplerCube: 0x8B60, sampler2DRect: 0x8B63,
    sampler1DShadow: 0x8B61, sampler2DShadow: 0x8B62, sampler2DRectShadow: 0x8B64, samplerCubeShadow: 0x8DC5,
    sampler1DArray: 0x8DC0, sampler2DArray: 0x8DC1, sampler1DArrayShadow: 0x8DC3, sampler2DArrayShadow: 0x8DC4,
    isampler1D: 0x8DC9, isampler2D: 0x8DCA, isampler3D: 0x8DCB, isamplerCube: 0x8DCC, isampler2DRect: 0x8DCD, isampler1DArray: 0x8DCE, isampler2DArray: 0x8DCF,
    usampler1D: 0x8DD1, usampler2D: 0x8DD2, usampler3D: 0x8DD3, usamplerCube: 0x8DD4, usampler2DRect: 0x8DD5, usampler1DArray: 0x8DD6, usampler2DArray: 0x8DD7,
};
export const glTypeOf = (type: GlslType): number => GL_TYPES[typeName(type).replace(/^mat(\d)x\1$/, "mat$1")] ?? GL_FLOAT;

/** @transient(identity of a link inside this session; a restored program is linked again) */
let nextExecutable = 1;

export function createExecutable(
    program: LinkedProgram, inputs: Pick<GLExecutable, "sources" | "attributeLocations" | "outputLocations">,
): GLExecutable {
    const uniforms: GLUniform[] = [], locations: GLUniform[] = [];
    const add = (uniform: Omit<GLUniform, "location" | "glType">): void => {
        const settable = uniform.block < 0 && !uniform.name.startsWith("gl_");
        const active: GLUniform = { ...uniform, glType: glTypeOf(uniform.type), location: settable ? locations.length : -1 };
        uniforms.push(active);
        if (settable) for (let i = 0; i < active.arraySize; i++) locations.push(active);
    };
    const addEntry = (entry: UniformEntry, block: number): void => {
        const { name, type, arraySize, offset, arrayStride } = entry;
        const order = componentOffsets(entry);
        add({
            name, type, arraySize, block, entry, order, components: order.length, slots: null,
            scalar: type.kind === "scalar" || type.kind === "vector" ? type.scalar : "float", columns: type.kind === "matrix" ? type.cols : 0,
            offset: offset >> 2, stride: arrayStride >> 2,
        });
    };
    for (const entry of program.uniforms) addEntry(entry, -1);
    for (const { name, type, slots } of program.samplers) {
        add({ name, type, arraySize: slots.length, block: -1, entry: null, order: [0], components: 1, slots, scalar: "sampler", columns: 0, offset: 0, stride: 1 });
    }
    program.blocks.forEach(({ entries }, block) => { for (const entry of entries) addEntry(entry, block); });

    const words = new Uint32Array(program.defaultBlockSize >> 2);
    const executable: GLExecutable = {
        id: nextExecutable++, program, ...inputs, uniforms, locations,
        byName: new Map(uniforms.map(uniform => [uniform.name, uniform])),
        words, floats: new Float32Array(words.buffer),
        units: new Int32Array(program.textures.length),
        blockBindings: Int32Array.from(program.blocks, ({ initialBinding }) => initialBinding),
        derived: matrixUniformRuns(uniforms), twoSided: null,
        version: 1, bindingVersion: 1,
    };
    for (const { name, values } of program.initialValues) {
        const uniform = uniforms.find(candidate => candidate.name === name || candidate.name === `${name}[0]`);
        if (!uniform) continue;
        const source = new Uint32Array(uniform.scalar === "float" ? Float32Array.from(values).buffer : Int32Array.from(values).buffer);
        store(executable, uniform, 0, uniform.arraySize, source, 0, uniform.scalar === "float" ? Kind.FLOAT : Kind.INT, false);
    }
    return executable;
}

/** `name`, `name[3]` and, for an array, `name` without an index. -1 when nothing active has it. */
export function uniformLocation({ byName }: GLExecutable, name: string): number {
    const exact = byName.get(name) ?? byName.get(`${name}[0]`);
    if (exact) return exact.location;
    const [, base, index] = /^(.*)\[(\d+)\]$/.exec(name) ?? [];
    const array = base ? byName.get(`${base}[0]`) : undefined;
    return array && array.location >= 0 && Number(index) < array.arraySize ? array.location + Number(index) : -1;
}

/** @transient(reads one source word as a float, written before every read) */
const FLOAT_BITS = new Uint32Array(1);
/** @transient(the same word) */
const AS_FLOAT = new Float32Array(FLOAT_BITS.buffer);

/** Copies elements into the default block; `version` moves only when a value really changed. */
function store(
    executable: GLExecutable, uniform: GLUniform, element: number, count: number, source: Uint32Array, at: number, kind: Kind, transpose: boolean,
): void {
    const { words } = executable;
    const { components, columns, order, stride, scalar } = uniform;
    const rows = columns ? components / columns : 1;
    let target = uniform.offset + element * stride;
    let changed = 0;
    for (let i = 0; i < count; i++, at += components, target += stride) {
        for (let k = 0; k < components; k++) {
            let word = source[at + (transpose ? (k % rows) * columns + (k / rows | 0) : k)];
            if (scalar === "bool") {
                FLOAT_BITS[0] = word;
                word = (kind === Kind.FLOAT ? AS_FLOAT[0] !== 0 : word !== 0) ? 1 : 0;
            }
            changed |= words[target + order[k]] ^ word;
            words[target + order[k]] = word;
        }
    }
    if (changed) executable.version++;
}

/** @transient(arguments of one call, consumed inside it) */
let scratch = new Uint32Array(64);

function guestWords(ctx: OpenGLContext, address: number, count: number): { words: Uint32Array; at: number } {
    const { u8, u32 } = guestViews(ctx);
    if (u32 && (address & 3) === 0) return { words: u32, at: address >>> 2 };
    if (scratch.length < count) scratch = new Uint32Array(count);
    new Uint8Array(scratch.buffer).set(u8.subarray(address, address + count * 4));
    return { words: scratch, at: 0 };
}

export function createUniformExports(ctx: OpenGLContext, linked: (name: number) => GLExecutable | null): Record<string, ThunkImplementation> {
    const exports: Record<string, ThunkImplementation> = {};

    const set = (location: number, count: number, components: number, columns: number, kind: Kind, words: Uint32Array, at: number, transpose = false): number => {
        const executable = ctx.objects.program?.executable;
        if (!executable) return fail(ctx, GL_INVALID_OPERATION);
        if (count < 0) return fail(ctx, GL_INVALID_VALUE);
        if (location === -1) return 0;
        const uniform = executable.locations[location];
        if (!uniform || uniform.components !== components || uniform.columns !== columns || (count > 1 && uniform.arraySize === 1 && !uniform.name.endsWith("]"))) {
            return fail(ctx, GL_INVALID_OPERATION);
        }
        const { scalar, slots } = uniform;
        const matches = scalar === "bool" || (scalar === "sampler" ? kind === Kind.INT : kind === (scalar === "float" ? Kind.FLOAT : scalar === "int" ? Kind.INT : Kind.UINT));
        if (!matches) return fail(ctx, GL_INVALID_OPERATION);
        const element = location - uniform.location;
        const kept = Math.min(count, uniform.arraySize - element);
        if (!slots) {
            store(executable, uniform, element, kept, words, at, kind, transpose);
            return 0;
        }
        for (let i = 0; i < kept; i++) if (words[at + i] >= MAX_COMBINED_TEXTURE_UNITS) return fail(ctx, GL_INVALID_VALUE);
        for (let i = 0; i < kept; i++) {
            const slot = slots[element + i];
            if (slot < 0 || executable.units[slot] === words[at + i]) continue;
            executable.units[slot] = words[at + i];
            executable.bindingVersion++;
        }
        return 0;
    };

    for (const [suffix, kind] of [["f", Kind.FLOAT], ["i", Kind.INT], ["ui", Kind.UINT]] as const) {
        for (let size = 1; size <= 4; size++) {
            exports[`glUniform${size}${suffix}`] = (_c, _m, args) => {
                for (let k = 0; k < size; k++) scratch[k] = args[k + 1];
                return set(args[0] | 0, 1, size, 0, kind, scratch, 0);
            };
            exports[`glUniform${size}${suffix}v`] = (_c, _m, args) => {
                const count = args[1] | 0;
                const { words, at } = guestWords(ctx, args[2] >>> 0, Math.max(0, count) * size);
                return set(args[0] | 0, count, size, 0, kind, words, at);
            };
        }
    }
    for (let columns = 2; columns <= 4; columns++) for (let rows = 2; rows <= 4; rows++) {
        exports[`glUniformMatrix${columns === rows ? columns : `${columns}x${rows}`}fv`] = (_c, _m, args) => {
            const count = args[1] | 0;
            const { words, at } = guestWords(ctx, args[3] >>> 0, Math.max(0, count) * columns * rows);
            return set(args[0] | 0, count, columns * rows, columns, Kind.FLOAT, words, at, (args[2] & 0xFF) !== 0);
        };
    }

    const read = (write: (address: number, value: number) => void): ThunkImplementation => (_c, _m, args) => {
        const executable = linked(args[0] >>> 0);
        if (!executable) return 0;
        const location = args[1] | 0;
        const uniform = executable.locations[location];
        if (!uniform) return fail(ctx, GL_INVALID_OPERATION);
        const element = location - uniform.location;
        const base = uniform.offset + element * uniform.stride;
        for (let k = 0; k < uniform.components; k++) {
            const at = base + uniform.order[k];
            write((args[2] >>> 0) + k * 4, uniform.slots ? executable.units[uniform.slots[element]] ?? 0
                : uniform.scalar === "float" ? executable.floats[at] : uniform.scalar === "int" ? executable.words[at] | 0 : executable.words[at]);
        }
        return 0;
    };
    exports["glGetUniformfv"] = read((address, value) => { Mem.writeFloat32(address, value); });
    exports["glGetUniformiv"] = read((address, value) => { Mem.writeUint32(address, Math.round(value) >>> 0); });
    exports["glGetUniformuiv"] = exports["glGetUniformiv"];

    exports["glGetUniformLocation"] = (_c, _m, args) => {
        const executable = linked(args[0] >>> 0);
        return executable ? uniformLocation(executable, readText(ctx, args[1] >>> 0)) : -1;
    };
    exports["glGetActiveUniform"] = (_c, _m, args) => {
        const uniform = linked(args[0] >>> 0)?.uniforms[args[1] >>> 0];
        if (!uniform) return fail(ctx, GL_INVALID_VALUE);
        writeText(uniform.name, args[2] | 0, args[3], args[6]);
        writeInts(args[4], [uniform.arraySize]);
        writeInts(args[5], [uniform.glType]);
        return 0;
    };
    exports["glGetActiveUniformName"] = (_c, _m, args) => {
        const uniform = linked(args[0] >>> 0)?.uniforms[args[1] >>> 0];
        if (!uniform) return fail(ctx, GL_INVALID_VALUE);
        writeText(uniform.name, args[2] | 0, args[3], args[4]);
        return 0;
    };
    exports["glGetUniformIndices"] = (_c, _m, args) => {
        const executable = linked(args[0] >>> 0);
        if (!executable) return 0;
        for (let i = 0; i < args[1]; i++) {
            const name = readText(ctx, Mem.readUint32(args[2] + i * 4) ?? 0);
            const uniform = executable.byName.get(name) ?? executable.byName.get(`${name}[0]`);
            writeInts(args[3] + i * 4, [uniform ? executable.uniforms.indexOf(uniform) : GL_INVALID_INDEX]);
        }
        return 0;
    };
    exports["glGetActiveUniformsiv"] = (_c, _m, args) => {
        const executable = linked(args[0] >>> 0);
        const parameter = UNIFORM_PARAMETERS[args[3] >>> 0];
        if (!executable) return 0;
        if (!parameter) return fail(ctx, GL_INVALID_ENUM);
        if ((args[1] | 0) < 0) return fail(ctx, GL_INVALID_VALUE);
        const uniforms = Array.from({ length: args[1] }, (_, i) => executable.uniforms[Mem.readUint32(args[2] + i * 4) ?? -1]);
        if (uniforms.includes(undefined!)) return fail(ctx, GL_INVALID_VALUE);
        writeInts(args[4], uniforms.map(parameter));
        return 0;
    };

    exports["glGetUniformBlockIndex"] = (_c, _m, args) => {
        const executable = linked(args[0] >>> 0);
        if (!executable) return GL_INVALID_INDEX;
        const name = readText(ctx, args[1] >>> 0);
        const index = executable.program.blocks.findIndex(block => block.name === name || block.name === `${name}[0]`);
        return index < 0 ? GL_INVALID_INDEX : index;
    };
    exports["glUniformBlockBinding"] = (_c, _m, args) => {
        const executable = linked(args[0] >>> 0);
        const index = args[1] >>> 0, binding = args[2] >>> 0;
        if (!executable) return 0;
        if (index >= executable.blockBindings.length || binding >= MAX_UNIFORM_BUFFER_BINDINGS) return fail(ctx, GL_INVALID_VALUE);
        if (executable.blockBindings[index] !== binding) executable.bindingVersion++;
        executable.blockBindings[index] = binding;
        return 0;
    };
    exports["glGetActiveUniformBlockName"] = (_c, _m, args) => {
        const block = linked(args[0] >>> 0)?.program.blocks[args[1] >>> 0];
        if (!block) return fail(ctx, GL_INVALID_VALUE);
        writeText(block.name, args[2] | 0, args[3], args[4]);
        return 0;
    };
    exports["glGetActiveUniformBlockiv"] = (_c, _m, args) => {
        const executable = linked(args[0] >>> 0);
        const index = args[1] >>> 0;
        const block = executable?.program.blocks[index];
        if (!executable || !block) return fail(ctx, GL_INVALID_VALUE);
        const members = executable.uniforms.flatMap((uniform, i) => uniform.block === index ? [i] : []);
        const values: Readonly<Record<number, readonly number[]>> = {
            // GL_UNIFORM_BLOCK_BINDING, DATA_SIZE, NAME_LENGTH, ACTIVE_UNIFORMS, ACTIVE_UNIFORM_INDICES, then who reads it
            0x8A3F: [executable.blockBindings[index]], 0x8A40: [block.size], 0x8A41: [block.name.length + 1],
            0x8A42: [members.length], 0x8A43: members,
            0x8A44: [block.stages & STAGE_BIT.vertex ? 1 : 0], 0x8A45: [0], 0x8A46: [block.stages & STAGE_BIT.fragment ? 1 : 0],
        };
        const answer = values[args[2] >>> 0];
        if (!answer) return fail(ctx, GL_INVALID_ENUM);
        writeInts(args[3], answer);
        return 0;
    };
    return exports;
}

/** glGetActiveUniformsiv: GL_UNIFORM_TYPE, SIZE, NAME_LENGTH, BLOCK_INDEX, OFFSET, ARRAY_STRIDE, MATRIX_STRIDE, IS_ROW_MAJOR. */
const UNIFORM_PARAMETERS: Readonly<Record<number, (uniform: GLUniform) => number>> = {
    0x8A37: uniform => uniform.glType,
    0x8A38: uniform => uniform.arraySize,
    0x8A39: uniform => uniform.name.length + 1,
    0x8A3A: uniform => uniform.block,
    // Where a uniform of the default block lies is nobody's business.
    0x8A3B: uniform => uniform.block < 0 ? -1 : uniform.entry!.offset,
    0x8A3C: uniform => uniform.block < 0 ? -1 : uniform.entry!.arrayStride,
    0x8A3D: uniform => uniform.block < 0 ? -1 : uniform.entry!.matrixStride,
    0x8A3E: uniform => uniform.block >= 0 && uniform.entry!.rowMajor ? 1 : 0,
};

/** Uniform values by name, so that they survive a link that lays them out differently. */
export function savedUniforms(executable: GLExecutable): [name: string, words: Uint32Array][] {
    const { words, units, uniforms } = executable;
    return uniforms.filter(({ block }) => block < 0).map(({ name, arraySize, components, offset, stride, order, slots }) => [name,
        slots ? Uint32Array.from(slots, slot => units[slot] ?? 0)
            : Uint32Array.from({ length: arraySize * components }, (_, i) => words[offset + Math.floor(i / components) * stride + order[i % components]]),
    ]);
}

export function restoreUniforms(executable: GLExecutable, saved: readonly (readonly [name: string, words: Uint32Array])[]): void {
    for (const [name, source] of saved) {
        const uniform = executable.byName.get(name);
        if (!uniform || uniform.block >= 0) continue;
        if (uniform.slots) uniform.slots.forEach((slot, i) => { if (slot >= 0) executable.units[slot] = source[i]; });
        else store(executable, uniform, 0, Math.min(uniform.arraySize, source.length / uniform.components), source, 0, Kind.INT, false);
    }
}

export const maxNameLength = (names: readonly { readonly name: string }[]): number =>
    names.reduce((longest, { name }) => Math.max(longest, name.length + 1), 0);
