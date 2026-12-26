/**
 * The float constants a vertex shader reads, packed into the block a draw uploads.
 *
 * Engines give a constant the same register in every shader, so a shader that reads c0-c3 and
 * c70 spans 71 registers and uses five. Capturing and uploading the span costs the most per
 * draw of anything the constants do. A shader with relative addressing (c[a0.x + n]) can read
 * any register and is never packed.
 */

import { MATRIX_ROWS, type SmProgram } from "../sm-parser";
import { RegType } from "../sm-enums";

/** Words that one entry of `ConstantPacking.blocks` covers in the register bank. */
export const CONSTANT_BLOCK_WORDS = 16;

export interface ConstantPacking {
    /** Registers read. */
    readonly count: number;
    /** Place in the packed block, by register. */
    readonly slots: ReadonlyMap<number, number>;
    /** The registers as (first, length) pairs, ascending. */
    readonly runs: Uint16Array;
    /** The bank's blocks that hold any of them, ascending. */
    readonly blocks: Uint16Array;
    /** Equal for equal layouts only: two shaders may share a block of equal content if so. */
    readonly id: number;
}

/** Ids by layout. @transient(content-addressed: the id only has to differ between layouts) */
const layoutIds = new Map<string, number>();

/** Null when packing saves nothing or the shader can read any register. */
export function packConstants(prog: SmProgram, defined: ReadonlyMap<number, unknown>): ConstantPacking | null {
    if (prog.usesRelativeConst) return null;
    const read = new Set<number>();
    for (const ins of prog.instructions) {
        for (let i = 0; i < ins.src.length; i++) {
            const { reg } = ins.src[i]!;
            if (reg.type !== RegType.CONST) continue;
            // A matrix macro reads one register per row from the base in its second source.
            const rows = i === 1 ? MATRIX_ROWS[ins.opcode] ?? 1 : 1;
            for (let row = 0; row < rows; row++) if (!defined.has(reg.num + row)) read.add(reg.num + row);
        }
    }
    const registers = [...read].sort((a, b) => a - b);
    if (registers.length > prog.maxConst) return null;

    const slots = new Map<number, number>(), runs: number[] = [], blocks: number[] = [];
    registers.forEach((register, slot) => {
        slots.set(register, slot);
        if (slot > 0 && registers[slot - 1] === register - 1) runs[runs.length - 1]!++;
        else runs.push(register, 1);
        const block = Math.floor(register * 4 / CONSTANT_BLOCK_WORDS);
        if (blocks[blocks.length - 1] !== block) blocks.push(block);
    });
    const layout = runs.join();
    let id = layoutIds.get(layout);
    if (id === undefined) layoutIds.set(layout, id = layoutIds.size + 1);
    return { count: registers.length, slots, runs: Uint16Array.from(runs), blocks: Uint16Array.from(blocks), id };
}

/** Copies the packed registers of `bank` to the start of `out`. */
export function copyPackedConstants(out: Uint32Array, bank: Uint32Array, packing: ConstantPacking): void {
    const { runs } = packing;
    let at = 0;
    for (let i = 0; i < runs.length; i += 2) {
        const from = runs[i]! * 4, end = from + runs[i + 1]! * 4;
        for (let word = from; word < end; word++) out[at++] = bank[word]!;
    }
}