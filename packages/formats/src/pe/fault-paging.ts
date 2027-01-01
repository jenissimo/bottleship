/**
 * Finds programs that work with access violations: they reserve memory, let it fault, and an
 * exception filter fills or unprotects the page that was touched and has the access repeated.
 * Without page protection such a program reads zeros where its data should be.
 *
 * The filter gives them away. It asks for EXCEPTION_ACCESS_VIOLATION, takes the address from
 * ExceptionInformation[1] and returns EXCEPTION_CONTINUE_EXECUTION. Crash handlers read the same
 * address but never go on, and the filters of the C runtime do not look at it.
 */

import { readPeHeaders } from "./index";

const IMAGE_FILE_MACHINE_I386 = 0x14c;
const IMAGE_SCN_MEM_EXECUTE = 0x20000000;
/** Offset of ExceptionInformation[1] in the 32-bit EXCEPTION_RECORD. */
const FAULT_ADDRESS = 0x18;
const MAX_STEPS = 600;

/** One-byte opcodes with a ModRM byte, as ranges. */
const hasModrm = (op: number): boolean =>
    (op < 0x40 && (op & 7) < 4) || op === 0x62 || op === 0x63 || op === 0x69 || op === 0x6b ||
    (op >= 0x80 && op <= 0x8f) || op === 0xc0 || op === 0xc1 || (op >= 0xc4 && op <= 0xc7) ||
    (op >= 0xd0 && op <= 0xd3) || (op >= 0xd8 && op <= 0xdf) || op === 0xf6 || op === 0xf7 || op === 0xfe || op === 0xff;

/** Two-byte opcodes (0F xx) without a ModRM byte. */
const lacksModrm2 = (op: number): boolean =>
    (op >= 0x05 && op <= 0x0b) || op === 0x0e || (op >= 0x30 && op <= 0x37) || op === 0x77 || (op >= 0x80 && op <= 0x8f) ||
    op === 0xa0 || op === 0xa1 || op === 0xa2 || op === 0xa8 || op === 0xa9 || op === 0xaa || (op >= 0xc8 && op <= 0xcf);

interface Instruction {
    /** The opcode; 0F xx as 0x0f00 | xx. */
    op: number;
    /** Offset of the ModRM byte, or of what follows the opcode when there is none. */
    at: number;
    next: number;
}

/** Splits off one 32-bit instruction; undefined at the end of the code. */
function decode(code: Uint8Array, start: number): Instruction | undefined {
    let i = start, operand16 = false, address16 = false;
    for (; i < start + 14; i++) {
        const prefix = code[i];
        if (prefix === 0x66) operand16 = true;
        else if (prefix === 0x67) address16 = true;
        else if (prefix !== 0xf0 && prefix !== 0xf2 && prefix !== 0xf3 && prefix !== 0x26 && prefix !== 0x2e &&
            prefix !== 0x36 && prefix !== 0x3e && prefix !== 0x64 && prefix !== 0x65) break;
    }
    const wide = operand16 ? 2 : 4;
    let op = code[i++]!, modrm: boolean, immediate = 0;
    if (op === 0x0f) {
        const second = code[i++]!;
        op = 0x0f00 | second;
        modrm = !lacksModrm2(second);
        if (second === 0x38) i++;
        else if (second === 0x3a) { i++; immediate = 1; }
        else if (second >= 0x80 && second <= 0x8f) immediate = wide;
        else if ((second >= 0x70 && second <= 0x73) || [0xa4, 0xac, 0xba, 0xc2, 0xc4, 0xc5, 0xc6].includes(second)) immediate = 1;
    } else {
        modrm = hasModrm(op);
        if (op < 0x40 ? (op & 7) === 5 : [0x68, 0x69, 0x81, 0xa9, 0xc7, 0xe8, 0xe9].includes(op) || (op >= 0xb8 && op <= 0xbf)) immediate = wide;
        else if (op < 0x40 ? (op & 7) === 4 : [0x6a, 0x6b, 0x80, 0x82, 0x83, 0xa8, 0xc0, 0xc1, 0xc6, 0xcd, 0xd4, 0xd5, 0xeb].includes(op) ||
            (op >= 0x70 && op <= 0x7f) || (op >= 0xb0 && op <= 0xb7) || (op >= 0xe0 && op <= 0xe7)) immediate = 1;
        else if (op >= 0xa0 && op <= 0xa3) immediate = address16 ? 2 : 4;
        else if (op === 0xc2 || op === 0xca) immediate = 2;
        else if (op === 0xc8) immediate = 3;
        else if (op === 0x9a || op === 0xea) immediate = wide + 2;
    }
    const at = i;
    if (modrm) {
        const byte = code[i++]!, mode = byte >>> 6, rm = byte & 7;
        if ((op === 0xf6 || op === 0xf7) && (byte & 0x38) < 0x10) immediate = op === 0xf6 ? 1 : wide;
        if (mode !== 3) {
            if (address16) i += mode === 1 ? 1 : mode === 2 || rm === 6 ? 2 : 0;
            else {
                const base = rm === 4 ? code[i++]! & 7 : rm;
                i += mode === 1 ? 1 : mode === 2 || base === 5 ? 4 : 0;
            }
        }
    }
    const next = i + immediate;
    return next <= code.length ? { op, at, next } : undefined;
}

const int32 = (code: Uint8Array, at: number): number =>
    code[at]! | (code[at + 1]! << 8) | (code[at + 2]! << 16) | (code[at + 3]! << 24);
const int8 = (code: Uint8Array, at: number): number => (code[at]! << 24) >> 24;

/** Where a jump goes: rel8, or rel32 at the end of the instruction. */
const target = (code: Uint8Array, { op, next }: Instruction): number =>
    next + (op === 0xeb || op < 0x80 ? int8(code, next - 1) : int32(code, next - 4));

/** `op r32, [reg+18h]` or `push [reg+18h]`, with a base other than the frame registers. */
function readsFaultAddress(code: Uint8Array, { op, at }: Instruction): boolean {
    const modrm = code[at]!, base = modrm & 7;
    return (op === 0x8b || op === 0x03 || op === 0x2b || op === 0x39 || op === 0x3b || (op === 0xff && (modrm & 0x38) === 0x30)) &&
        modrm >>> 6 === 1 && base !== 4 && base !== 5 && code[at + 1] === FAULT_ADDRESS;
}

/** What the instruction leaves in EAX: true for -1, false for anything else, undefined when it does not write it. */
function leavesMinusOne(code: Uint8Array, { op, at }: Instruction, previous: Instruction | undefined): boolean | undefined {
    if (op === 0x83 && code[at] === 0xc8) return code[at + 1] === 0xff; // or eax,imm8
    if (op === 0xb8) return int32(code, at) === -1;
    if (op === 0x58) return previous?.op === 0x6a && code[previous.at] === 0xff; // push -1 ; pop eax
    if (op === 0x48) return previous !== undefined && (previous.op === 0x33 || previous.op === 0x31) && code[previous.at] === 0xc0;
    if (op === 0xe8 || op === 0xa1 || op === 0x40 || (op === 0xff && (code[at]! & 0x38) === 0x10)) return false;
    if ((op === 0x8b || op === 0x8d || op === 0x33 || op === 0x2b || op === 0x03 || op === 0x23) && (code[at]! & 0x38) === 0) return false;
    if ((op === 0x31 || op === 0x89) && code[at]! >>> 6 === 3 && (code[at]! & 7) === 0) return false;
    return undefined;
}

/** Follows the code from `start` and tells whether some way to a return has the fault address read and -1 in EAX. */
function resumes(code: Uint8Array, start: number, addressRead: boolean): boolean {
    const seen = new Set<number>(), open: { at: number; read: boolean; minusOne: boolean; previous?: Instruction }[] =
        [{ at: start, read: addressRead, minusOne: false }];
    for (let steps = 0; open.length && steps < MAX_STEPS;) {
        let { at, read, minusOne, previous } = open.pop()!;
        for (; steps < MAX_STEPS; steps++) {
            const key = at * 4 + (read ? 2 : 0) + (minusOne ? 1 : 0);
            if (at < 0 || at >= code.length || seen.has(key)) break;
            seen.add(key);
            const instruction = decode(code, at);
            if (!instruction) break;
            const { op, next } = instruction;
            if (op === 0xc3 || op === 0xc2) {
                if (read && minusOne) return true;
                break;
            }
            if (op === 0xcc || op === 0xea || (op === 0xff && (code[instruction.at]! & 0x38) === 0x20)) break;
            if (readsFaultAddress(code, instruction)) read = true;
            minusOne = leavesMinusOne(code, instruction, previous) ?? minusOne;
            previous = instruction;
            if (op === 0xe9 || op === 0xeb) at = target(code, instruction);
            else {
                if ((op >= 0x70 && op <= 0x7f) || (op >= 0x0f80 && op <= 0x0f8f)) open.push({ at: target(code, instruction), read, minusOne });
                at = next;
            }
        }
    }
    return false;
}

/** Offset of the `cmp x, 0C0000005h` whose immediate lies at `immediate`, or -1. */
function compareAt(code: Uint8Array, immediate: number): number {
    if (code[immediate - 1] === 0x3d) return immediate - 1;
    for (const length of [2, 3, 4, 6, 7]) {
        const at = immediate - length;
        if (at < 0 || code[at] !== 0x81 || (code[at + 1]! & 0x38) !== 0x38) continue;
        const instruction = decode(code, at);
        if (instruction?.next === immediate + 4) return at;
    }
    return -1;
}

/** Whether the filter took the address before it compared the code: looks at the bytes since the last padding. */
function addressReadBefore(code: Uint8Array, compare: number): boolean {
    for (let i = compare - 3; i >= 0 && i > compare - 64; i--) {
        if ((code[i] === 0xcc && code[i + 1] === 0xcc) || (code[i] === 0x90 && code[i + 1] === 0x90)) return false;
        if (code[i] === 0x8b && readsFaultAddress(code, { op: 0x8b, at: i + 1, next: i + 3 })) return true;
    }
    return false;
}

/** File offsets of the filters in a 32-bit x86 image that go on after an access violation. */
export function findFaultPagingFilters(image: Uint8Array): number[] {
    const headers = readPeHeaders(image), found: number[] = [];
    if (!headers || headers.machine !== IMAGE_FILE_MACHINE_I386) return found;
    for (const { characteristics, rawPointer, rawSize } of headers.sections) {
        if (!(characteristics & IMAGE_SCN_MEM_EXECUTE)) continue;
        const code = image.subarray(rawPointer, rawPointer + rawSize);
        for (let at = code.indexOf(0xc0, 4); at >= 0; at = code.indexOf(0xc0, at + 1)) {
            if (code[at - 1] !== 0 || code[at - 2] !== 0 || code[at - 3] !== 5) continue;
            const compare = compareAt(code, at - 3);
            if (compare < 0) continue;
            // The compiler may put a few instructions between the comparison and its jump.
            let instruction = decode(code, compare);
            for (let i = 0; i < 4 && instruction; i++) {
                instruction = decode(code, instruction.next);
                const op = instruction?.op;
                if (op === 0x74 || op === 0x0f84 || op === 0x75 || op === 0x0f85) {
                    const equal = op === 0x74 || op === 0x0f84 ? target(code, instruction!) : instruction!.next;
                    if (resumes(code, equal, addressReadBefore(code, compare))) found.push(rawPointer + compare);
                    break;
                }
                if (op === 0xc3 || op === 0xc2 || op === 0xe8) break;
            }
        }
    }
    return found;
}