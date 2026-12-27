/** Finds inflate_fast of zlib 1.2 in the code of a module. See descriptor.ts. */

import { validatePrologueBytes } from '../../lib-patcher';

/** Where wsize is in inflate_state: 1.2.1, 1.2.2, up to 1.2.8, and with `strm` in front. */
const WSIZE_OFFSETS = [0x20, 0x24, 0x28, 0x2c];
/** wsize, whave, write, window, hold, bits, lencode, distcode, lenbits and distbits, counted from wsize. */
const LOADED_FIELDS = [0, 4, 8, 12, 16, 20, 36, 40, 44, 48];
/** The loads are in front of the loop. */
const LOADS_WITHIN = 0x140;
const FUNCTION_BYTES = 0x800;

/** Whether the code at `at` takes its first argument, and only then anything else, from the stack. */
function loadsFirstArgument(code: Uint8Array, at: number): boolean {
    let depth = 0, frame = -1;
    for (let i = at; i < at + 32;) {
        const b = code[i]!, next = code[i + 1]!;
        if (b >= 0x50 && b <= 0x57) { depth += 4; i++; continue; }                                         // push r32
        if (b === 0x8b && next === 0xec) { frame = depth; i += 2; continue; }                              // mov ebp, esp
        if (b === 0x83 && next === 0xec) { depth += code[i + 2]!; i += 3; continue; }                      // sub esp, imm8
        if (b === 0x81 && next === 0xec) { depth += code[i + 2]! | (code[i + 3]! << 8); i += 6; continue; } // sub esp, imm32
        if (b !== 0x8b) return false;
        if ((next & 0xc7) === 0x44 && code[i + 2] === 0x24) return code[i + 3] === depth + 4;             // mov r32, [esp+disp8]
        return (next & 0xc7) === 0x45 && frame >= 0 && code[i + 2] === frame + 4;                          // mov r32, [ebp+disp8]
    }
    return false;
}

/** Where wsize is in the inflate_state that the function at `at` works on, or 0. */
export function stateLayout(code: Uint8Array, at: number): number {
    const loaded = new Set<number>();
    for (let i = at; i < Math.min(at + LOADS_WITHIN, code.length - 2); i++) {
        const modrm = code[i + 1]!;
        if (code[i] === 0x8b && (modrm & 0xc0) === 0x40 && (modrm & 7) !== 4) loaded.add(code[i + 2]!);
    }
    const possible = WSIZE_OFFSETS.filter(wsize => LOADED_FIELDS.every(field => loaded.has(wsize + field)));
    return possible.length === 1 ? possible[0]! : 0;
}

/** The shortest run of whole instructions that a jump fits into and that can run elsewhere, or 0. */
export function prologueLength(code: Uint8Array, at: number): number {
    for (let length = 5; length <= 15; length++) {
        if (validatePrologueBytes(code.subarray(at, at + length)) === null) return length;
    }
    return 0;
}

/** The offset of the function in `code`, from the offsets at which its messages and the other one are named; or -1. */
export function findInflateFast(code: Uint8Array, messages: number[][], other: number[]): number {
    for (const reference of messages[0]!) {
        for (let at = reference; at >= Math.max(0, reference - FUNCTION_BYTES); at--) {
            if (!loadsFirstArgument(code, at) || stateLayout(code, at) === 0 || prologueLength(code, at) === 0) continue;
            const inside = (places: number[]) => places.filter(p => p > at && p < at + FUNCTION_BYTES);
            const ends = messages.map(places => inside(places)[0]);
            if (ends.some(p => p === undefined)) break;
            if (inside(other).some(p => p < Math.max(...ends as number[]))) break;
            return at;
        }
    }
    return -1;
}
