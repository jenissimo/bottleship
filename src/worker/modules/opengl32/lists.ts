import { SelectionGeometry } from "./selection-geometry";
import { ThunkImplementation } from "../../core/thunking/thunk-dispatcher";
import { Mem } from "../../core/memory/mem-accessor";
import { bitsToF32, bitsToF64 } from "./by-value";
import { InheritedAttribute, ensureGatherScratch, fillInherited } from "./client-arrays";
import { OpenGLContext, GLListCommand, GLPrebakedItem, VERT_FLOATS } from "./context";
import { programInUse } from "./assembly-programs";
import { GL_LINE, GL_TRIANGLES, GL_COMPILE, GL_COMPILE_AND_EXECUTE, GL_POLYGON, GL_INVALID_VALUE, GL_INVALID_OPERATION, GL_OUT_OF_MEMORY, GL_TEXTURE0,
         GL_2_BYTES, GL_3_BYTES, GL_4_BYTES, GL_UNSIGNED_BYTE, GL_SHORT, GL_UNSIGNED_SHORT,
         GL_INT, GL_UNSIGNED_INT, GL_BYTE, GL_FLOAT } from "./constants";
import { assembledVertCount, assembleFlatVerts, emitDrawCommandFlat, emitDrawCommandFromPrebaked } from "./immediate";
import { drawFlatVertices } from "./program-draw";
import { drawBitmap } from "./raster-images";

const GL_SELECT = 0x1C02;
const GL_LIGHTING = 0x0B50;

/** GL_MAX_LIST_NESTING; a list that calls itself ends here. */
const MAX_LIST_NESTING = 64;

const ATTRIBUTE = /^gl(Vertex|Color|Normal|TexCoord|MultiTexCoord)([1-4])(ub|us|ui|b|s|i|f|d)(?:ARB)?$/;

/** What a normalized component of a type divides by. */
const COMPONENT_MAX: Readonly<Record<string, number>> = { b: 127, ub: 255, s: 32767, us: 65535, i: 2147483647, ui: 4294967295 };

/** `before` is how many other arguments there are in front of the first component. */
function componentValue(args: readonly number[], before: number, component: number, suffix: string, normalized: boolean): number {
    if (suffix === "d") return bitsToF64(args[before + 2 * component], args[before + 2 * component + 1]);
    const arg = args[before + component];
    if (suffix === "f") return bitsToF32(arg);
    const value = suffix === "b" ? (arg << 24) >> 24 : suffix === "s" ? (arg << 16) >> 16
        : suffix === "ub" ? arg & 0xff : suffix === "us" ? arg & 0xffff : suffix === "ui" ? arg >>> 0 : arg | 0;
    return normalized ? value / COMPONENT_MAX[suffix] : value;
}

/**
 * The primitives of a list as assembled vertices, with the rest of its commands between them.
 * Null when that cannot give what the commands give one by one.
 */
export function prebakeDisplayList(commands: readonly GLListCommand[], selection = false): GLPrebakedItem[] | null {
    const items: GLPrebakedItem[] = [];
    /** One vertex with the attributes that the list has set so far. */
    const vertex = new Float32Array(VERT_FLOATS);
    let known = 0;
    let mode = -1;
    let vertices: number[] = [];
    /** Attributes whose current value the list has changed, but not yet told the context. */
    const pending = new Map<string, GLListCommand>();
    const settle = (): void => {
        for (const command of pending.values()) items.push({ kind: "cmd", ...command });
        pending.clear();
        for (const item of row) item.complete = complete;
        row = [];
        complete = true;
    };

    /** Where the commands of the next primitive begin. */
    let from = 0;
    /** Primitives without another command between them: they hand attributes on, so they are all complete or none. */
    let row: (GLPrebakedItem & { kind: "verts" })[] = [], complete = true;

    for (let i = 0; i < commands.length; i++) {
        const command = commands[i], { fn, args } = command;
        if (mode >= 0 && fn === "glEnd") {
            const count = vertices.length / VERT_FLOATS;
            const flatVerts = selection ? new Float32Array(vertices) : new Float32Array(assembledVertCount(mode, count) * VERT_FLOATS);
            const assembled = selection ? count : assembleFlatVerts(new Float32Array(vertices), count, mode, flatVerts);
            // A primitive without a vertex leaves what it sets to the commands of the next one.
            if (assembled > 0) {
                row.push({ kind: "verts", mode, flatVerts, count: assembled, inherited: InheritedAttribute.ALL & ~known, from, to: i + 1, complete });
                items.push(row[row.length - 1]);
                from = i + 1;
            }
            mode = -1;
            vertices = [];
            continue;
        }
        const attribute = ATTRIBUTE.exec(fn);
        if (mode < 0 && (!attribute || attribute[1] === "Vertex")) {
            if (fn === "glBegin") {
                mode = args[0] >>> 0;
                if (mode > GL_POLYGON) return null;
                continue;
            }
            settle();
            from = i + 1;
            items.push({ kind: "cmd", ...command });
            // Another list can change every attribute.
            if (fn === "glPopAttrib" || fn === "glCallList" || fn === "glCallLists") known = 0;
            continue;
        }
        if (!attribute) return null;

        const [, family, size, suffix] = attribute;
        const multi = family === "MultiTexCoord", unit = multi ? args[0] - GL_TEXTURE0 : 0;
        const normalized = family === "Color" || family === "Normal";
        const value = (k: number, absent: number): number =>
            k < Number(size) ? componentValue(args, multi ? 1 : 0, k, suffix, normalized) : absent;
        if (family === "Vertex") {
            for (let k = 0; k < 4; k++) vertex[k] = value(k, k === 3 ? 1 : 0);
            vertices.push(...vertex);
            continue;
        }
        pending.set(normalized ? family : `TexCoord${unit}`, command);
        const bit = family === "Color" ? InheritedAttribute.COLOR : family === "Normal" ? InheritedAttribute.NORMAL
            : unit === 0 ? InheritedAttribute.TEXTURE0 : unit === 1 ? InheritedAttribute.TEXTURE1 : 0;
        if (!bit || (!normalized && Number(size) > 2)) complete = false;
        if (!bit) continue;
        // The vertices before this one have the value from outside of the list.
        if (vertices.length > 0 && !(known & bit)) return null;
        known |= bit;
        if (family === "Color") for (let k = 0; k < 4; k++) vertex[4 + k] = value(k, 1);
        else if (family === "Normal") for (let k = 0; k < 3; k++) vertex[8 + k] = value(k, 0);
        else for (let k = 0; k < 2; k++) vertex[11 + unit * 2 + k] = value(k, 0);
    }
    if (mode >= 0) return null;
    settle();
    return items;
}

/** The unpack state that the images of a list are kept in. */
const PACKED = {
    unpackSwapBytes: false, unpackLsbFirst: false, unpackAlignment: 1, unpackRowLength: 0, unpackSkipPixels: 0, unpackSkipRows: 0, unpackImageHeight: 0, unpackSkipImages: 0,
};

/** glGenLists must not give away a name that the program chose by itself. */
export function reserveListName(ctx: OpenGLContext, list: number): void {
    if (list < 0x7FFFFFFF) ctx.nextListId = Math.max(ctx.nextListId, list + 1);
}

export function createListExports(ctx: OpenGLContext): Record<string, ThunkImplementation> {
    const exports: Record<string, ThunkImplementation> = {};
    /** @transient(nesting of the call in flight, zero between guest calls) */
    let depth = 0;

    /** Puts the data of a command where its handler, which takes guest addresses, finds it. */
    const lend = (args: number[], data: Uint8Array, pointers: readonly number[]): boolean => {
        const scratch = ctx.listScratch;
        if (data.length > scratch.size) {
            const { memory } = ctx.process;
            if (scratch.address) memory.free(scratch.address);
            scratch.address = 0;
            scratch.size = Math.max(4096, 2 ** Math.ceil(Math.log2(data.length)));
            try {
                scratch.address = memory.alloc(scratch.size, "HEAP", "rw", 16);
            } catch { /* reported below, like a full heap */ }
            if (!scratch.address) {
                scratch.size = 0;
                ctx.error = GL_OUT_OF_MEMORY;
                return false;
            }
        }
        Mem.writeBytes(scratch.address, data);
        for (let i = 0; i < pointers.length; i += 2) args[pointers[i]] = scratch.address + pointers[i + 1];
        return true;
    };

    const drawKept = ([mode, , count, inherited]: number[], vertices: Float32Array): void => {
        const executable = programInUse(ctx);
        if (executable === undefined) return;
        if (executable) { drawFlatVertices(ctx, executable, mode, vertices, count, inherited); return; }
        if (inherited) {
            const scratch = ensureGatherScratch(count);
            scratch.set(vertices);
            fillInherited(ctx, scratch, 0, count, inherited);
            vertices = scratch;
        }
        emitDrawCommandFlat(ctx, mode, vertices, count);
    };

    const run = (sysCtx: any, mem: Uint8Array, table: Record<string, ThunkImplementation>, command: GLListCommand): void => {
        const { args, data, pointers, vertices } = command;
        if (vertices) { drawKept(args, vertices); return; }
        // Text calls a list for every letter, so its bits do not go through the memory of the program.
        if (command.packed && command.fn === "glBitmap") { drawBitmap(ctx, args, data!); return; }
        const fn = table[command.fn];
        if (!fn || (data && pointers && !lend(args, data, pointers))) return;
        if (!command.packed) { fn(sysCtx, mem, args); return; }
        const { unpackSwapBytes, unpackLsbFirst, unpackAlignment, unpackRowLength, unpackSkipPixels, unpackSkipRows, unpackImageHeight, unpackSkipImages } = ctx;
        Object.assign(ctx, PACKED);
        try {
            fn(sysCtx, mem, args);
        } finally {
            Object.assign(ctx, { unpackSwapBytes, unpackLsbFirst, unpackAlignment, unpackRowLength, unpackSkipPixels, unpackSkipRows, unpackImageHeight, unpackSkipImages });
        }
    };

    const drawPrimitive = (
        sysCtx: any, mem: Uint8Array, table: Record<string, ThunkImplementation>, commands: readonly GLListCommand[], item: GLPrebakedItem & { kind: "verts" },
    ): void => {
        const { mode, flatVerts, count, inherited, from, to, complete } = item, executable = programInUse(ctx);
        if (executable === undefined) return;
        // Triangles have lost the outlines of their primitives, and lighting without a program needs the material of each vertex.
        if (executable ? !complete || ctx.polygonModeFront === GL_LINE : ctx.enableFlags.has(GL_LIGHTING)) {
            for (let i = from; i < to; i++) run(sysCtx, mem, table, commands[i]);
        } else if (executable) drawFlatVertices(ctx, executable, Math.min(mode, GL_TRIANGLES), flatVerts, count, inherited);
        else emitDrawCommandFromPrebaked(ctx, mode, flatVerts, count, inherited);
    };

    const replayList = (sysCtx: any, mem: Uint8Array, name: number): void => {
        const list = ctx.displayLists.get(name >>> 0);
        if (!list || depth >= MAX_LIST_NESTING) return;
        const table = (ctx.process.getModule("opengl32") as { exports?: Record<string, ThunkImplementation> } | undefined)?.exports;
        if (!table) return;

        const outer = ctx.replayingList;
        ctx.replayingList = true;
        depth++;
        try {
            let items: GLPrebakedItem[] | null = list.prebaked;
            const selecting = ctx.renderMode === GL_SELECT;
            if (selecting && (globalThis as { __glSelectionCache?: boolean }).__glSelectionCache !== true) items = null;
            if (selecting && items && list.prebaked) {
                if (list.prebaked.selection === undefined) list.prebaked.selection = prebakeDisplayList(list.commands, true);
                items = list.prebaked.selection;
            }
            if (items) {
                for (const item of items) {
                    if (item.kind === "cmd") run(sysCtx, mem, table, item);
                    else if (selecting) {
                        item.geometry ??= new SelectionGeometry(item.flatVerts, item.mode, item.count);
                        item.geometry.draw(ctx);
                    } else drawPrimitive(sysCtx, mem, table, list.commands, item);
                }
            } else {
                for (const command of list.commands) run(sysCtx, mem, table, command);
            }
        } finally {
            depth--;
            ctx.replayingList = outer;
        }
    };

    exports['glGenLists'] = (_c, _m, args): number => {
        const range = args[0] | 0;
        if (range <= 0) return 0;
        const base = ctx.nextListId;
        ctx.nextListId += range;
        return base;
    };

    exports['glDeleteLists'] = (_c, _m, args): number => {
        const list = args[0] >>> 0;
        const range = args[1] | 0;
        for (let i = 0; i < range; i++) {
            ctx.displayLists.delete(list + i);
        }
        return 0;
    };

    exports['glNewList'] = (_c, _m, args): number => {
        const list = args[0] >>> 0;
        const mode = args[1] >>> 0;
        if (list === 0) { ctx.error = GL_INVALID_VALUE; return 0; }
        if (mode !== GL_COMPILE && mode !== GL_COMPILE_AND_EXECUTE) { ctx.error = GL_INVALID_VALUE; return 0; }
        if (ctx.compilingList !== null) { ctx.error = GL_INVALID_OPERATION; return 0; }
        reserveListName(ctx, list);
        ctx.compilingList = list;
        ctx.compilingListMode = mode;
        ctx.compilingCommands = [];
        return 0;
    };

    exports['glEndList'] = (): number => {
        if (ctx.compilingList === null) { ctx.error = GL_INVALID_OPERATION; return 0; }
        ctx.displayLists.set(ctx.compilingList, { commands: ctx.compilingCommands, prebaked: prebakeDisplayList(ctx.compilingCommands) });
        ctx.compilingList = null;
        ctx.compilingCommands = [];
        return 0;
    };

    exports['glCallList'] = (_c, _m, args): number => {
        replayList(_c, _m, args[0]);
        return 0;
    };

    exports['glCallLists'] = (_c, _m, args): number => {
        const n = args[0] | 0;
        const type = args[1] >>> 0;
        const listsPtr = args[2] >>> 0;
        if (n <= 0 || listsPtr === 0) return 0;

        const mem = ctx.process.getCurrentMemory();
        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        let ptr = listsPtr;

        // All names first: a list may take over the scratch that these names were lent in.
        const names = new Int32Array(n);
        for (let i = 0; i < n; i++) {
            let name = 0;
            switch (type) {
                case GL_BYTE:
                    name = view.getInt8(ptr);
                    ptr += 1;
                    break;
                case GL_UNSIGNED_BYTE:
                    name = view.getUint8(ptr);
                    ptr += 1;
                    break;
                case GL_SHORT:
                    name = view.getInt16(ptr, true);
                    ptr += 2;
                    break;
                case GL_UNSIGNED_SHORT:
                    name = view.getUint16(ptr, true);
                    ptr += 2;
                    break;
                case GL_INT:
                    name = view.getInt32(ptr, true);
                    ptr += 4;
                    break;
                case GL_UNSIGNED_INT:
                    name = view.getUint32(ptr, true) | 0;
                    ptr += 4;
                    break;
                case GL_FLOAT:
                    name = view.getFloat32(ptr, true) | 0;
                    ptr += 4;
                    break;
                case GL_2_BYTES:
                    name = ((view.getUint8(ptr) << 8) | view.getUint8(ptr + 1)) >>> 0;
                    ptr += 2;
                    break;
                case GL_3_BYTES:
                    name = ((view.getUint8(ptr) << 16) | (view.getUint8(ptr + 1) << 8) | view.getUint8(ptr + 2)) >>> 0;
                    ptr += 3;
                    break;
                case GL_4_BYTES:
                    name =
                        ((view.getUint8(ptr) << 24) | (view.getUint8(ptr + 1) << 16) | (view.getUint8(ptr + 2) << 8) | view.getUint8(ptr + 3)) >>> 0;
                    ptr += 4;
                    break;
                default:
                    return 0;
            }
            names[i] = name;
        }
        for (let i = 0; i < n; i++) replayList(_c, _m, ctx.listBase + names[i]);
        return 0;
    };

    exports['glListBase'] = (_c, _m, args): number => {
        ctx.listBase = args[0] >>> 0;
        return 0;
    };

    exports['glIsList'] = (_c, _m, args): number => {
        return ctx.displayLists.has(args[0] >>> 0) ? 1 : 0;
    };

    return exports;
}
