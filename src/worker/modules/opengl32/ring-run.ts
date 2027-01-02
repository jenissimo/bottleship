/**
 * Takes the vertices of an immediate-mode program off the ring in one loop.
 *
 * A program that draws with glBegin buffers a call per colour, coordinate and vertex. One handler call each costs
 * more than the few words that it moves, so a run of these calls is read here while the current values stay in
 * locals. The result is what the handlers of immediate.ts leave behind, vertex for vertex.
 */

import type { WriteBufRunConsumer, WriteBufRunTables } from "../../core/thunking/wbuf-run";
import { type OpenGLContext, VERT_FLOATS, applyColorMaterial } from "./context";
import { immediateMaterialIndex } from "./lighting";
import { beginPrimitive, endPrimitive } from "./immediate";

/** Zero is no operation of a run. */
export const enum RunOp { VERTEX3 = 1, VERTEX2, TEXCOORD2, NORMAL3, COLOR4F, COLOR3F, COLOR4UB, COLOR4UBV, COLOR3UB, BEGIN, END }

const BYTE = Float32Array.from({ length: 256 }, (_, i) => i / 255);

export class ImmediateRun implements WriteBufRunConsumer {
    /** @transient(the memory of the last run under another type) */
    private floats = new Float32Array(0);

    entries = 0;
    next = 0;

    constructor(private readonly ctx: OpenGLContext) {}

    run(_mem8: Uint8Array, words: Uint32Array, base: number, offset: number, head: number, tables: WriteBufRunTables): number {
        this.entries = 0;
        this.next = offset;
        const { ctx } = this, { owners, ops } = tables;
        let { floats } = this;
        if (floats.buffer !== words.buffer || floats.byteOffset !== words.byteOffset || floats.length !== words.length) {
            floats = this.floats = new Float32Array(words.buffer as ArrayBuffer, words.byteOffset, words.length);
        }
        // Nothing in a run changes the state of a draw, so primitives in a row share a record.
        let same = -1;
        // A list records its calls one by one, and a program has vertices of its own shape.
        while (offset < head && ctx.compilingList === null && !ctx.immediateProgram) {
            const at = (base + offset) >> 2, id = words[at];
            if (id >= owners.length || owners[id] !== this) break;
            if (ops[id] === RunOp.BEGIN) {
                beginPrimitive(ctx, words[at + 1], same >= 0);
                offset += 8;
                this.entries++;
            } else if (ops[id] === RunOp.END) {
                same = endPrimitive(ctx, same);
                offset += 8;
                this.entries++;
            } else offset = this.attributes(words, floats, base, offset, head, tables);
            this.next = offset;
        }
        return offset;
    }

    private attributes(words: Uint32Array, floats: Float32Array, base: number, offset: number, head: number, { owners, ops }: WriteBufRunTables): number {
        const { ctx } = this;
        // Taking an array apart with a pattern would run its iterator, for every primitive.
        const { currentColor: color, currentNormal: normal, currentTexCoord } = ctx, unit0 = currentTexCoord[0], unit1 = currentTexCoord[1];
        const material = immediateMaterialIndex(ctx), s1 = unit1[0], t1 = unit1[1];
        let r = color[0], g = color[1], b = color[2], a = color[3], nx = normal[0], ny = normal[1], nz = normal[2], s = unit0[0], t = unit0[1];
        let coloured = false, textured = false;
        let target = ctx.immediateFlatBuf, at = ctx.immediateFlatCount * VERT_FLOATS;
        const first = (base + offset) >> 2, end = (base + head) >> 2;
        let p = first, count = 0;
        while (p < end) {
            const id = words[p];
            if (id >= owners.length || owners[id] !== this) break;
            const op = ops[id];
            if (op === RunOp.VERTEX3 || op === RunOp.VERTEX2) {
                if (at + VERT_FLOATS > target.length) {
                    const larger = new Float32Array(target.length * 2);
                    larger.set(target);
                    target = ctx.immediateFlatBuf = larger;
                }
                target[at] = floats[p + 1]; target[at + 1] = floats[p + 2];
                if (op === RunOp.VERTEX3) { target[at + 2] = floats[p + 3]; p += 4; }
                else { target[at + 2] = 0; p += 3; }
                target[at + 3] = 1;
                target[at + 4] = r; target[at + 5] = g; target[at + 6] = b; target[at + 7] = a;
                target[at + 8] = nx; target[at + 9] = ny; target[at + 10] = nz;
                target[at + 11] = s; target[at + 12] = t; target[at + 13] = s1; target[at + 14] = t1;
                target[at + 15] = material; target[at + 16] = target[at + 17] = 0;
                at += VERT_FLOATS;
            } else if (op === RunOp.TEXCOORD2) {
                s = floats[p + 1]; t = floats[p + 2];
                textured = true; p += 3;
            } else if (op === RunOp.NORMAL3) {
                nx = floats[p + 1]; ny = floats[p + 2]; nz = floats[p + 3];
                p += 4;
            } else if (op === RunOp.BEGIN || op === RunOp.END) {
                break;
            } else {
                coloured = true;
                if (op === RunOp.COLOR4UBV) {
                    const packed = words[p + 1];
                    r = BYTE[packed & 0xFF]; g = BYTE[(packed >>> 8) & 0xFF]; b = BYTE[(packed >>> 16) & 0xFF]; a = BYTE[packed >>> 24];
                    p += 2;
                } else if (op === RunOp.COLOR3UB) {
                    r = BYTE[words[p + 1] & 0xFF]; g = BYTE[words[p + 2] & 0xFF]; b = BYTE[words[p + 3] & 0xFF]; a = 1;
                    p += 4;
                } else if (op === RunOp.COLOR4UB) {
                    r = BYTE[words[p + 1] & 0xFF]; g = BYTE[words[p + 2] & 0xFF]; b = BYTE[words[p + 3] & 0xFF]; a = BYTE[words[p + 4] & 0xFF];
                    p += 5;
                } else {
                    r = floats[p + 1]; g = floats[p + 2]; b = floats[p + 3];
                    if (op === RunOp.COLOR4F) { a = floats[p + 4]; p += 5; }
                    else { a = 1; p += 4; }
                }
            }
            count++;
        }
        ctx.immediateFlatCount = at / VERT_FLOATS;
        normal[0] = nx; normal[1] = ny; normal[2] = nz;
        if (textured) { unit0[0] = s; unit0[1] = t; unit0[2] = 0; unit0[3] = 1; }
        if (coloured) {
            color[0] = r; color[1] = g; color[2] = b; color[3] = a;
            applyColorMaterial(ctx);
        }
        this.entries += count;
        return offset + ((p - first) << 2);
    }
}
