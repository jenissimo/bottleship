/**
 * Buffer objects. Their storage is guest memory: a mapping is the storage itself, and the
 * fixed-function arrays read a buffer exactly like client memory.
 */

import type { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { Mem } from "../../core/memory/mem-accessor";
import type { OpenGLContext } from "./context";
import {
    GL_BACK, GL_INVALID_ENUM, GL_INVALID_OPERATION, GL_INVALID_VALUE, GL_MAP_READ_BIT, GL_MAP_WRITE_BIT, GL_OUT_OF_MEMORY, MAX_UNIFORM_BUFFER_BINDINGS,
    UNIFORM_OFFSET_ALIGNMENT,
} from "./constants";
import {
    BUFFER_TARGETS, createGLObjects, fail, fixedArraysOf, UNIFORM_BUFFER_SLOT, useVertexArray, writeInts, type GLBuffer, type GLObjects, type GLVertexArray,
} from "./objects";

const GL_ELEMENT_ARRAY_BUFFER = 0x8893;
const GL_UNIFORM_BUFFER = 0x8A11;
const GL_READ_ONLY = 0x88B8;
const GL_WRITE_ONLY = 0x88B9;
const GL_READ_WRITE = 0x88BA;

const GL_MAP_INVALIDATE_RANGE_BIT = 4;
const GL_MAP_INVALIDATE_BUFFER_BIT = 8;
const GL_MAP_FLUSH_EXPLICIT_BIT = 0x10;
const GL_MAP_UNSYNCHRONIZED_BIT = 0x20;

/** GL_ARB_map_buffer_alignment, which programs with SSE copies rely on without asking. */
const STORAGE_ALIGNMENT = 64;

const BUFFER_PARAMETERS: Readonly<Record<number, (buffer: GLBuffer) => number>> = {
    0x8764: buffer => buffer.size,
    0x8765: buffer => buffer.usage,
    // GL_BUFFER_ACCESS, GL_BUFFER_MAPPED
    0x88BB: buffer => [GL_READ_WRITE, GL_READ_ONLY, GL_WRITE_ONLY, GL_READ_WRITE][buffer.mapAccess & 3],
    0x88BC: buffer => buffer.mapAccess ? 1 : 0,
    // GL_BUFFER_ACCESS_FLAGS, GL_BUFFER_MAP_LENGTH, GL_BUFFER_MAP_OFFSET
    0x911F: buffer => buffer.mapAccess,
    0x9120: buffer => buffer.mapLength,
    0x9121: buffer => buffer.mapOffset,
};
const GL_BUFFER_MAP_POINTER = 0x88BD;

function isUsage(usage: number): boolean {
    return usage >= 0x88E0 && usage <= 0x88EA && (usage & 3) !== 3;
}

/** The one place that tells a change of contents to whoever copied them before. */
function wrote(buffer: GLBuffer, offset: number, length: number): void {
    if (length <= 0) return;
    buffer.version++;
    buffer.copy?.changed(offset, length);
}

function unmap(buffer: GLBuffer): void {
    buffer.mapAccess = buffer.mapOffset = buffer.mapLength = 0;
}

function freeStorage(ctx: OpenGLContext, buffer: GLBuffer): void {
    if (buffer.address) ctx.process.memory.free(buffer.address);
    ctx.frame.drop(buffer);
    buffer.address = buffer.size = buffer.capacity = 0;
}

function resize(ctx: OpenGLContext, buffer: GLBuffer, size: number): boolean {
    if (size > buffer.capacity || size < buffer.capacity >> 1) {
        freeStorage(ctx, buffer);
        if (size) {
            try {
                buffer.address = ctx.process.memory.alloc(size, "HEAP", "rw", STORAGE_ALIGNMENT);
            } catch { /* more than there can be; the caller reports it like a full heap */ }
            if (!buffer.address) return false;
        }
        buffer.capacity = size;
    }
    buffer.size = size;
    return true;
}

export function heldBuffers({ elementBuffer, buffers, fixed }: GLVertexArray): GLBuffer[] {
    return [elementBuffer, ...buffers, ...fixedArraysOf(fixed).map(({ buffer }) => buffer)].filter(buffer => buffer !== null);
}

function detach(vertexArray: GLVertexArray, buffer: GLBuffer): void {
    if (vertexArray.elementBuffer === buffer) vertexArray.elementBuffer = null;
    for (let i = 0; i < vertexArray.buffers.length; i++) if (vertexArray.buffers[i] === buffer) vertexArray.buffers[i] = null;
    for (const array of fixedArraysOf(vertexArray.fixed)) if (array.buffer === buffer) array.buffer = null;
}

/** Every vertex array, those that glPushClientAttrib saved as well. */
export const everyVertexArray = ({ vertexArrays, defaultVertexArray, clientAttributes }: GLObjects): GLVertexArray[] =>
    [defaultVertexArray, ...vertexArrays, ...clientAttributes.records.slice(0, clientAttributes.depth).map(({ arrays }) => arrays)];

/** Frees a deleted buffer once the last vertex array lets go of it. */
export function freeIfUnused(ctx: OpenGLContext, buffer: GLBuffer | null): void {
    if (buffer?.deleted && !everyVertexArray(ctx.objects).some(vertexArray => heldBuffers(vertexArray).includes(buffer))) freeStorage(ctx, buffer);
}

/** Frees the buffers that only a deleted vertex array held. */
export function letGoOf(ctx: OpenGLContext, vertexArray: GLVertexArray): void {
    for (const buffer of heldBuffers(vertexArray)) freeIfUnused(ctx, buffer);
}

/** What the last context leaves behind: no object survives it, and their guest memory goes back. */
export function releaseObjects(ctx: OpenGLContext): void {
    for (const buffer of new Set([...ctx.objects.buffers, ...everyVertexArray(ctx.objects).flatMap(heldBuffers)])) freeStorage(ctx, buffer);
    if (ctx.listScratch.address) ctx.process.memory.free(ctx.listScratch.address);
    ctx.listScratch = { address: 0, size: 0 };
    // What is left of renderbuffers.
    for (const texture of ctx.textures.values()) if (texture.id < 0) {
        ctx.commands.textureChanges.remove(texture);
        ctx.textures.delete(texture.id);
    }
    ctx.objects = createGLObjects();
    ctx.drawBuffer = ctx.readBuffer = GL_BACK;
    ctx.attributeStack.depth = 0;
    ctx.frame.forget();
    useVertexArray(ctx, ctx.objects.defaultVertexArray);
}

function deleteBuffer(ctx: OpenGLContext, name: number): void {
    const { buffers, boundBuffers, uniformBuffers, vertexArray } = ctx.objects;
    const buffer = buffers.delete(name);
    if (!buffer) return;
    unmap(buffer);
    buffer.deleted = true;
    for (let slot = 0; slot < boundBuffers.length; slot++) if (boundBuffers[slot] === buffer) boundBuffers[slot] = null;
    for (const binding of uniformBuffers) if (binding.buffer === buffer) binding.buffer = null;
    detach(vertexArray, buffer);
    freeIfUnused(ctx, buffer);
}

/** The buffer of a name, made at its first use: names that glGenBuffers never gave are allowed. */
function named({ buffers }: GLObjects, name: number): GLBuffer | null {
    if (!name) return null;
    let buffer = buffers.get(name);
    if (!buffer) {
        buffer = { name, usage: 0x88E4, address: 0, size: 0, capacity: 0, version: 0, mapAccess: 0, mapOffset: 0, mapLength: 0, deleted: false, copy: null };
        buffers.set(name, buffer);
    }
    return buffer;
}

export function createBufferExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    /** The buffer at a target; without one the error is set and the answer null. */
    const atTarget = (target: number): GLBuffer | null => {
        const slot = BUFFER_TARGETS.indexOf(target);
        if (slot < 0 && target !== GL_ELEMENT_ARRAY_BUFFER) {
            fail(ctx, GL_INVALID_ENUM);
            return null;
        }
        const buffer = slot < 0 ? ctx.objects.vertexArray.elementBuffer : ctx.objects.boundBuffers[slot];
        if (!buffer) fail(ctx, GL_INVALID_OPERATION);
        return buffer;
    };
    /** Like atTarget, for a range that has to lie inside a buffer nobody has mapped. */
    const rangeAt = (target: number, offset: number, size: number): GLBuffer | null => {
        const buffer = atTarget(target);
        if (!buffer) return null;
        if (offset < 0 || size < 0 || offset + size > buffer.size) { fail(ctx, GL_INVALID_VALUE); return null; }
        if (buffer.mapAccess) { fail(ctx, GL_INVALID_OPERATION); return null; }
        return buffer;
    };
    const map = (buffer: GLBuffer, offset: number, length: number, access: number): number => {
        buffer.mapAccess = access;
        buffer.mapOffset = offset;
        buffer.mapLength = length;
        return buffer.address + offset;
    };
    const bindUniformBuffer = (target: number, index: number, name: number, offset: number, size: number): number => {
        if (target !== GL_UNIFORM_BUFFER) return fail(ctx, GL_INVALID_ENUM);
        if (index >= MAX_UNIFORM_BUFFER_BINDINGS) return fail(ctx, GL_INVALID_VALUE);
        const binding = ctx.objects.uniformBuffers[index];
        binding.buffer = ctx.objects.boundBuffers[UNIFORM_BUFFER_SLOT] = named(ctx.objects, name);
        binding.offset = offset;
        binding.size = size;
        return 0;
    };

    return {
        glGenBuffers: (_c, _m, args) => {
            if ((args[0] | 0) < 0) return fail(ctx, GL_INVALID_VALUE);
            for (let i = 0; i < args[0]; i++) Mem.writeUint32(args[1] + i * 4, ctx.objects.buffers.generate());
            return 0;
        },
        glDeleteBuffers: (_c, _m, args) => {
            if ((args[0] | 0) < 0) return fail(ctx, GL_INVALID_VALUE);
            for (let i = 0; i < args[0]; i++) deleteBuffer(ctx, Mem.readUint32(args[1] + i * 4) ?? 0);
            return 0;
        },
        glIsBuffer: (_c, _m, args) => ctx.objects.buffers.get(args[0] >>> 0) ? 1 : 0,

        glBindBuffer: (_c, _m, args) => {
            const target = args[0] >>> 0;
            const slot = BUFFER_TARGETS.indexOf(target);
            if (slot < 0 && target !== GL_ELEMENT_ARRAY_BUFFER) return fail(ctx, GL_INVALID_ENUM);
            const buffer = named(ctx.objects, args[1] >>> 0);
            if (slot >= 0) {
                ctx.objects.boundBuffers[slot] = buffer;
                return 0;
            }
            const previous = ctx.objects.vertexArray.elementBuffer;
            ctx.objects.vertexArray.elementBuffer = buffer;
            if (previous !== buffer) freeIfUnused(ctx, previous);
            return 0;
        },
        glBindBufferBase: (_c, _m, args) => bindUniformBuffer(args[0] >>> 0, args[1] >>> 0, args[2] >>> 0, 0, 0),
        glBindBufferRange: (_c, _m, args) => {
            const offset = args[3] | 0, size = args[4] | 0;
            if ((args[2] && size <= 0) || offset < 0 || offset % UNIFORM_OFFSET_ALIGNMENT) return fail(ctx, GL_INVALID_VALUE);
            return bindUniformBuffer(args[0] >>> 0, args[1] >>> 0, args[2] >>> 0, offset, size);
        },

        glBufferData: (_c, _m, args) => {
            const size = args[1] | 0, data = args[2] >>> 0, usage = args[3] >>> 0;
            if (size < 0) return fail(ctx, GL_INVALID_VALUE);
            if (!isUsage(usage)) return fail(ctx, GL_INVALID_ENUM);
            const buffer = atTarget(args[0] >>> 0);
            if (!buffer) return 0;
            unmap(buffer);
            if (!resize(ctx, buffer, size)) return fail(ctx, GL_OUT_OF_MEMORY);
            buffer.usage = usage;
            if (data && size) Mem.memcpy(buffer.address, data, size);
            wrote(buffer, 0, size);
            return 0;
        },
        glBufferSubData: (_c, _m, args) => {
            const offset = args[1] | 0, size = args[2] | 0;
            const buffer = rangeAt(args[0] >>> 0, offset, size);
            if (!buffer || !size) return 0;
            Mem.memcpy(buffer.address + offset, args[3] >>> 0, size);
            wrote(buffer, offset, size);
            return 0;
        },
        glGetBufferSubData: (_c, _m, args) => {
            const offset = args[1] | 0, size = args[2] | 0;
            const buffer = rangeAt(args[0] >>> 0, offset, size);
            if (buffer && size) Mem.memcpy(args[3] >>> 0, buffer.address + offset, size);
            return 0;
        },
        glCopyBufferSubData: (_c, _m, args) => {
            const from = args[2] | 0, to = args[3] | 0, size = args[4] | 0;
            const source = rangeAt(args[0] >>> 0, from, size), target = rangeAt(args[1] >>> 0, to, size);
            if (!source || !target || !size) return 0;
            if (source === target && Math.abs(from - to) < size) return fail(ctx, GL_INVALID_VALUE);
            Mem.memcpy(target.address + to, source.address + from, size);
            wrote(target, to, size);
            return 0;
        },

        glMapBuffer: (_c, _m, args) => {
            const access = [GL_READ_ONLY, GL_WRITE_ONLY, GL_READ_WRITE].indexOf(args[1] >>> 0) + 1;
            if (!access) return fail(ctx, GL_INVALID_ENUM);
            const buffer = atTarget(args[0] >>> 0);
            if (!buffer) return 0;
            if (buffer.mapAccess) return fail(ctx, GL_INVALID_OPERATION);
            if (!buffer.size) return fail(ctx, GL_OUT_OF_MEMORY);
            return map(buffer, 0, buffer.size, access);
        },
        glMapBufferRange: (_c, _m, args) => {
            const offset = args[1] | 0, length = args[2] | 0, access = args[3] >>> 0;
            const buffer = atTarget(args[0] >>> 0);
            if (!buffer) return 0;
            if (offset < 0 || length < 0 || offset + length > buffer.size || access & ~0x3F) return fail(ctx, GL_INVALID_VALUE);
            const discards = GL_MAP_INVALIDATE_RANGE_BIT | GL_MAP_INVALIDATE_BUFFER_BIT | GL_MAP_UNSYNCHRONIZED_BIT;
            if (buffer.mapAccess || !length || !(access & (GL_MAP_READ_BIT | GL_MAP_WRITE_BIT))
                || (access & GL_MAP_READ_BIT && access & discards)
                || (access & GL_MAP_FLUSH_EXPLICIT_BIT && !(access & GL_MAP_WRITE_BIT))) return fail(ctx, GL_INVALID_OPERATION);
            return map(buffer, offset, length, access);
        },
        glFlushMappedBufferRange: (_c, _m, args) => {
            const offset = args[1] | 0, length = args[2] | 0;
            const buffer = atTarget(args[0] >>> 0);
            if (!buffer) return 0;
            if (!(buffer.mapAccess & GL_MAP_FLUSH_EXPLICIT_BIT)) return fail(ctx, GL_INVALID_OPERATION);
            if (offset < 0 || length < 0 || offset + length > buffer.mapLength) return fail(ctx, GL_INVALID_VALUE);
            wrote(buffer, buffer.mapOffset + offset, length);
            return 0;
        },
        glUnmapBuffer: (_c, _m, args) => {
            const buffer = atTarget(args[0] >>> 0);
            if (!buffer) return 0;
            if (!buffer.mapAccess) return fail(ctx, GL_INVALID_OPERATION);
            const changed = buffer.mapAccess & GL_MAP_WRITE_BIT && !(buffer.mapAccess & GL_MAP_FLUSH_EXPLICIT_BIT);
            if (changed) wrote(buffer, buffer.mapOffset, buffer.mapLength);
            unmap(buffer);
            return 1;
        },

        glGetBufferParameteriv: (_c, _m, args) => {
            const buffer = atTarget(args[0] >>> 0);
            const parameter = BUFFER_PARAMETERS[args[1] >>> 0];
            if (!parameter) return fail(ctx, GL_INVALID_ENUM);
            if (buffer) writeInts(args[2], [parameter(buffer)]);
            return 0;
        },
        glGetBufferPointerv: (_c, _m, args) => {
            const buffer = atTarget(args[0] >>> 0);
            if (args[1] >>> 0 !== GL_BUFFER_MAP_POINTER) return fail(ctx, GL_INVALID_ENUM);
            if (buffer) writeInts(args[2], [buffer.mapAccess ? buffer.address + buffer.mapOffset : 0]);
            return 0;
        },
        glGetIntegeri_v: (_c, _m, args) => {
            const binding = ctx.objects.uniformBuffers[args[1] >>> 0];
            // GL_UNIFORM_BUFFER_BINDING, _START, _SIZE
            const field = (args[0] >>> 0) - 0x8A28;
            if (field < 0 || field > 2) return fail(ctx, GL_INVALID_ENUM);
            if (!binding) return fail(ctx, GL_INVALID_VALUE);
            writeInts(args[2], [[binding.buffer?.name ?? 0, binding.offset, binding.size][field]]);
            return 0;
        },
    };
}
