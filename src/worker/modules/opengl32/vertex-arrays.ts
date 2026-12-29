/** Vertex array objects, generic vertex attributes and their current values. */

import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { Mem } from "../../core/memory/mem-accessor";
import { freeIfUnused, letGoOf } from "./buffers";
import { bitsToF32, bitsToF64 } from "./by-value";
import { GL_CONTEXT_CORE_PROFILE_BIT } from "./capabilities";
import { elemSize, guestViews, normScale } from "./client-arrays";
import {
    GL_BYTE, GL_DOUBLE, GL_FLOAT, GL_HALF_FLOAT, GL_INT, GL_INVALID_ENUM, GL_INVALID_OPERATION, GL_INVALID_VALUE, GL_SHORT, GL_UNSIGNED_BYTE,
    GL_UNSIGNED_INT, GL_UNSIGNED_SHORT, MAX_VERTEX_ATTRIBS,
} from "./constants";
import type { OpenGLContext } from "./context";
import { pushGenericVertex } from "./immediate";
import {
    ARRAY_BUFFER_SLOT, AttributeClass, createVertexArray, fail, useVertexArray, writeInts, type GLVertexArray,
} from "./objects";

export const GL_BGRA = 0x80E1;
const GL_CURRENT_VERTEX_ATTRIB = 0x8626;
const GL_VERTEX_ATTRIB_ARRAY_POINTER = 0x8645;

const INTEGER_TYPES: readonly number[] = [GL_BYTE, GL_UNSIGNED_BYTE, GL_SHORT, GL_UNSIGNED_SHORT, GL_INT, GL_UNSIGNED_INT];
const ATTRIBUTE_TYPES: readonly number[] = [...INTEGER_TYPES, GL_FLOAT, GL_DOUBLE, GL_HALF_FLOAT];

const bit = (flags: number, index: number): number => (flags >>> index) & 1;

const ATTRIBUTE_PARAMETERS: Readonly<Record<number, (array: GLVertexArray, index: number) => number>> = {
    0x8622: (array, index) => bit(array.enabled, index),
    0x8623: (array, index) => bit(array.bgra, index) ? GL_BGRA : array.size[index],
    0x8624: (array, index) => array.stride[index],
    0x8625: (array, index) => array.type[index],
    0x886A: (array, index) => bit(array.normalized, index),
    0x889F: (array, index) => array.buffers[index]?.name ?? 0,
    0x88FD: (array, index) => bit(array.integer, index),
};

/** The letters that name a component type in glVertexAttrib* and its like, and that type. */
export const SUFFIX_TYPES = {
    b: GL_BYTE, ub: GL_UNSIGNED_BYTE, s: GL_SHORT, us: GL_UNSIGNED_SHORT, i: GL_INT, ui: GL_UNSIGNED_INT, f: GL_FLOAT, d: GL_DOUBLE,
} as const;
export type Suffix = keyof typeof SUFFIX_TYPES;

/** A component in memory. */
export function component(view: DataView, address: number, type: number): number {
    switch (type) {
        case GL_BYTE: return view.getInt8(address);
        case GL_UNSIGNED_BYTE: return view.getUint8(address);
        case GL_SHORT: return view.getInt16(address, true);
        case GL_UNSIGNED_SHORT: return view.getUint16(address, true);
        case GL_INT: return view.getInt32(address, true);
        case GL_UNSIGNED_INT: return view.getUint32(address, true);
        case GL_DOUBLE: return view.getFloat64(address, true);
        default: return view.getFloat32(address, true);
    }
}

/** A component passed by value, the first one at `from`. */
export function argument(args: readonly number[], from: number, component: number, type: number): number {
    const value = args[from + component];
    switch (type) {
        case GL_FLOAT: return bitsToF32(value);
        case GL_DOUBLE: return bitsToF64(args[from + 2 * component], args[from + 2 * component + 1]);
        case GL_BYTE: return value << 24 >> 24;
        case GL_UNSIGNED_BYTE: return value & 0xFF;
        case GL_SHORT: return value << 16 >> 16;
        case GL_UNSIGNED_SHORT: return value & 0xFFFF;
        case GL_INT: return value | 0;
        default: return value >>> 0;
    }
}

/** glVertexAttrib{1234}{sfd}[v], 4{bsi ub us ui}v, 4N…, I{1234}{i ui}[v] and I4{bs ub us}v. */
function valueExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    const exports: Record<string, ThunkImplementation> = {};
    const define = (name: string, count: number, type: number, vector: boolean, normalized: boolean, integer: boolean): void => {
        const scale = normalized ? normScale(type) : 1;
        const size = elemSize(type);
        const attributeClass = !integer ? AttributeClass.FLOAT
            : type === GL_UNSIGNED_BYTE || type === GL_UNSIGNED_SHORT || type === GL_UNSIGNED_INT ? AttributeClass.UINT : AttributeClass.INT;
        exports[name] = (_c, _m, args) => {
            const index = args[0] >>> 0;
            if (index >= MAX_VERTEX_ATTRIBS) return fail(ctx, GL_INVALID_VALUE);
            const at = index * 4;
            const view = vector ? guestViews(ctx).dv : null;
            for (let k = 0; k < 4; k++) {
                const value = k >= count ? (k === 3 ? 1 : 0)
                    : (view ? component(view, (args[1] >>> 0) + k * size, type) : argument(args, 1, k, type)) * scale;
                if (integer) ctx.objects.attributeBits[at + k] = value;
                else ctx.objects.attributeFloats[at + k] = value;
            }
            ctx.objects.attributeClasses[index] = attributeClass;
            if (index === 0 && ctx.immediateMode) pushGenericVertex(ctx);
            return 0;
        };
    };
    const family = (prefix: string, counts: readonly number[], suffixes: readonly Suffix[], forms: readonly ("" | "v")[], normalized = false, integer = false): void => {
        for (const count of counts) for (const suffix of suffixes) for (const form of forms) {
            define(`glVertexAttrib${prefix}${count}${normalized ? "N" : ""}${suffix}${form}`, count, SUFFIX_TYPES[suffix], form === "v", normalized, integer);
        }
    };
    family("", [1, 2, 3, 4], ["s", "f", "d"], ["", "v"]);
    family("", [4], ["b", "ub", "us", "i", "ui"], ["v"]);
    family("", [4], ["b", "ub", "s", "us", "i", "ui"], ["v"], true);
    family("", [4], ["ub"], [""], true);
    family("I", [1, 2, 3, 4], ["i", "ui"], ["", "v"], false, true);
    family("I", [4], ["b", "ub", "s", "us"], ["v"], false, true);
    return exports;
}

export function createVertexArrayExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    const setPointer = (
        index: number, size: number, type: number, normalized: boolean, integer: boolean, stride: number, pointer: number,
    ): number => {
        const bgra = size === GL_BGRA && !integer;
        if (index >= MAX_VERTEX_ATTRIBS || stride < 0 || (!bgra && (size < 1 || size > 4))) return fail(ctx, GL_INVALID_VALUE);
        if (!(integer ? INTEGER_TYPES : ATTRIBUTE_TYPES).includes(type)) return fail(ctx, GL_INVALID_ENUM);
        const buffer = ctx.objects.boundBuffers[ARRAY_BUFFER_SLOT];
        const needsBuffer = ctx.offer.profile === GL_CONTEXT_CORE_PROFILE_BIT || ctx.objects.vertexArray !== ctx.objects.defaultVertexArray;
        if ((bgra && (type !== GL_UNSIGNED_BYTE || !normalized)) || (needsBuffer && !buffer && pointer)) return fail(ctx, GL_INVALID_OPERATION);
        const array = ctx.objects.vertexArray, mask = 1 << index;
        const previous = array.buffers[index];
        array.buffers[index] = buffer;
        array.size[index] = bgra ? 4 : size;
        array.type[index] = type;
        array.stride[index] = stride;
        array.pointer[index] = pointer;
        array.bgra = bgra ? array.bgra | mask : array.bgra & ~mask;
        array.normalized = normalized ? array.normalized | mask : array.normalized & ~mask;
        array.integer = integer ? array.integer | mask : array.integer & ~mask;
        if (previous !== buffer) freeIfUnused(ctx, previous);
        return 0;
    };

    /** glGetVertexAttrib*: `write` stores one value of the type that the function returns. */
    const query = (bytes: number, write: (address: number, value: number) => void, current: (index: number) => number): ThunkImplementation =>
        (_c, _m, args) => {
            const index = args[0] >>> 0, pname = args[1] >>> 0, address = args[2] >>> 0;
            if (index >= MAX_VERTEX_ATTRIBS) return fail(ctx, GL_INVALID_VALUE);
            if (pname === GL_CURRENT_VERTEX_ATTRIB) {
                for (let k = 0; k < 4; k++) write(address + k * bytes, current(index * 4 + k));
                return 0;
            }
            const parameter = ATTRIBUTE_PARAMETERS[pname];
            if (!parameter) return fail(ctx, GL_INVALID_ENUM);
            write(address, parameter(ctx.objects.vertexArray, index));
            return 0;
        };
    const writeInt = (address: number, value: number): void => { Mem.writeUint32(address, value >>> 0); };
    const writeFloat = (address: number, value: number): void => { Mem.writeFloat32(address, value); };
    const writeDouble = (address: number, value: number): void => { Mem.writeFloat64(address, value); };
    const float = (at: number): number => ctx.objects.attributeFloats[at];
    const bits = (at: number): number => ctx.objects.attributeBits[at];

    return {
        ...valueExports(ctx),

        glGenVertexArrays: (_c, _m, args) => {
            if ((args[0] | 0) < 0) return fail(ctx, GL_INVALID_VALUE);
            for (let i = 0; i < args[0]; i++) Mem.writeUint32(args[1] + i * 4, ctx.objects.vertexArrays.generate());
            return 0;
        },
        glBindVertexArray: (_c, _m, args) => {
            const name = args[0] >>> 0;
            if (name && !ctx.objects.vertexArrays.isTaken(name)) return fail(ctx, GL_INVALID_OPERATION);
            let array = name ? ctx.objects.vertexArrays.get(name) : ctx.objects.defaultVertexArray;
            if (!array) ctx.objects.vertexArrays.set(name, array = createVertexArray(name));
            useVertexArray(ctx, array);
            return 0;
        },
        glDeleteVertexArrays: (_c, _m, args) => {
            if ((args[0] | 0) < 0) return fail(ctx, GL_INVALID_VALUE);
            for (let i = 0; i < args[0]; i++) {
                const array = ctx.objects.vertexArrays.delete(Mem.readUint32(args[1] + i * 4) ?? 0);
                if (!array) continue;
                if (ctx.objects.vertexArray === array) useVertexArray(ctx, ctx.objects.defaultVertexArray);
                letGoOf(ctx, array);
            }
            return 0;
        },
        glIsVertexArray: (_c, _m, args) => ctx.objects.vertexArrays.get(args[0] >>> 0) ? 1 : 0,

        glVertexAttribPointer: (_c, _m, args) =>
            setPointer(args[0] >>> 0, args[1] | 0, args[2] >>> 0, (args[3] & 0xFF) !== 0, false, args[4] | 0, args[5] >>> 0),
        glVertexAttribIPointer: (_c, _m, args) =>
            setPointer(args[0] >>> 0, args[1] | 0, args[2] >>> 0, false, true, args[3] | 0, args[4] >>> 0),
        glEnableVertexAttribArray: (_c, _m, args) => {
            const index = args[0] >>> 0;
            if (index >= MAX_VERTEX_ATTRIBS) return fail(ctx, GL_INVALID_VALUE);
            ctx.objects.vertexArray.enabled |= 1 << index;
            return 0;
        },
        glDisableVertexAttribArray: (_c, _m, args) => {
            const index = args[0] >>> 0;
            if (index >= MAX_VERTEX_ATTRIBS) return fail(ctx, GL_INVALID_VALUE);
            ctx.objects.vertexArray.enabled &= ~(1 << index);
            return 0;
        },

        glGetVertexAttribiv: query(4, writeInt, at => Math.round(float(at))),
        glGetVertexAttribfv: query(4, writeFloat, float),
        glGetVertexAttribdv: query(8, writeDouble, float),
        glGetVertexAttribIiv: query(4, writeInt, bits),
        glGetVertexAttribIuiv: query(4, writeInt, bits),
        glGetVertexAttribPointerv: (_c, _m, args) => {
            const index = args[0] >>> 0;
            if (index >= MAX_VERTEX_ATTRIBS) return fail(ctx, GL_INVALID_VALUE);
            if (args[1] >>> 0 !== GL_VERTEX_ATTRIB_ARRAY_POINTER) return fail(ctx, GL_INVALID_ENUM);
            writeInts(args[2], [ctx.objects.vertexArray.pointer[index]]);
            return 0;
        },
    };
}
