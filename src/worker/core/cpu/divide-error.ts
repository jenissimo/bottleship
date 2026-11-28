/**
 * The NT status a divide error (#DE) is raised as. Windows' trap handler decodes the faulting
 * DIV, IDIV or AAM: a zero divisor is STATUS_INTEGER_DIVIDE_BY_ZERO, and any other #DE is a
 * quotient that does not fit, STATUS_INTEGER_OVERFLOW. An instruction it cannot decode, or a
 * divisor it cannot read, counts as a zero divisor.
 */

export const STATUS_INTEGER_DIVIDE_BY_ZERO = 0xC0000094;
export const STATUS_INTEGER_OVERFLOW = 0xC0000095;

export interface DivideFaultState {
    /** EAX ECX EDX EBX ESP EBP ESI EDI as the faulting instruction saw them. */
    readonly regs: ArrayLike<number>;
    /** ES CS SS DS FS GS bases. */
    readonly segmentBases: ArrayLike<number>;
    /** `size` bytes (1, 2 or 4) little-endian at a linear address, or null where unreadable. */
    read(address: number, size: number): number | null;
}

/** Segment override prefixes, by the segment index they select. */
const SEGMENT_PREFIX: Record<number, number> = { 0x26: 0, 0x2e: 1, 0x36: 2, 0x3e: 3, 0x64: 4, 0x65: 5 };
const SS = 2, DS = 3;

export function divideErrorStatus(state: DivideFaultState, eip: number): number {
    const { regs, read } = state;
    let at = eip >>> 0, operand16 = false, address16 = false, segment = -1;
    let opcode: number | null = null;
    for (let i = 0; i < 15; i++, at++) {
        const b = read(at, 1);
        if (b === null) return STATUS_INTEGER_DIVIDE_BY_ZERO;
        if (b === 0x66) operand16 = true;
        else if (b === 0x67) address16 = true;
        else if (SEGMENT_PREFIX[b] !== undefined) segment = SEGMENT_PREFIX[b];
        else if (b !== 0xf0 && b !== 0xf2 && b !== 0xf3) { opcode = b; at++; break; }
    }
    if (opcode === 0xd4) return read(at, 1) === 0 ? STATUS_INTEGER_DIVIDE_BY_ZERO : STATUS_INTEGER_OVERFLOW;
    if (opcode !== 0xf6 && opcode !== 0xf7) return STATUS_INTEGER_DIVIDE_BY_ZERO;
    const modrm = read(at++, 1);
    if (modrm === null || ((modrm >> 3) & 7) < 6) return STATUS_INTEGER_DIVIDE_BY_ZERO;
    const size = opcode === 0xf6 ? 1 : operand16 ? 2 : 4;
    const mod = modrm >> 6, rm = modrm & 7;
    let divisor: number | null;
    if (mod === 3) {
        divisor = size === 1 ? (rm < 4 ? regs[rm] : regs[rm - 4] >>> 8) & 0xff
            : size === 2 ? regs[rm] & 0xffff : regs[rm] >>> 0;
    } else {
        const ea = address16 ? effectiveAddress16(state, at, mod, rm) : effectiveAddress32(state, at, mod, rm);
        if (ea === null) return STATUS_INTEGER_DIVIDE_BY_ZERO;
        const base = state.segmentBases[segment >= 0 ? segment : ea.stack ? SS : DS] ?? 0;
        divisor = read((base + ea.offset) >>> 0, size);
    }
    return divisor ? STATUS_INTEGER_OVERFLOW : STATUS_INTEGER_DIVIDE_BY_ZERO;
}

interface Effective { offset: number; stack: boolean }

function displacement(read: DivideFaultState["read"], at: number, size: 1 | 2 | 4): number | null {
    const v = read(at, size);
    if (v === null) return null;
    return size === 1 ? (v << 24) >> 24 : size === 2 ? (v << 16) >> 16 : v | 0;
}

function effectiveAddress32({ regs, read }: DivideFaultState, at: number, mod: number, rm: number): Effective | null {
    let offset = 0, stack = false, noBase = false;
    if (rm === 4) {
        const sib = read(at++, 1);
        if (sib === null) return null;
        const index = (sib >> 3) & 7, base = sib & 7;
        if (index !== 4) offset += regs[index] << (sib >> 6);
        if (base === 5 && mod === 0) noBase = true;
        else { offset += regs[base]; stack = base === 4 || base === 5; }
    } else if (rm === 5 && mod === 0) {
        noBase = true;
    } else {
        offset += regs[rm];
        stack = rm === 5;
    }
    const size = mod === 1 ? 1 : mod === 2 || noBase ? 4 : 0;
    if (size) {
        const disp = displacement(read, at, size);
        if (disp === null) return null;
        offset += disp;
    }
    return { offset: offset >>> 0, stack };
}

/** BX+SI, BX+DI, BP+SI, BP+DI, SI, DI, BP, BX, with [disp16] in place of BP when mod is 0. */
const ADDRESS16: Array<[number, number]> = [[3, 6], [3, 7], [5, 6], [5, 7], [6, -1], [7, -1], [5, -1], [3, -1]];

function effectiveAddress16({ regs, read }: DivideFaultState, at: number, mod: number, rm: number): Effective | null {
    let offset = 0, stack = false;
    if (mod === 0 && rm === 6) {
        const disp = read(at, 2);
        if (disp === null) return null;
        return { offset: disp, stack: false };
    }
    const [base, index] = ADDRESS16[rm];
    offset = regs[base] + (index >= 0 ? regs[index] : 0);
    stack = base === 5;
    if (mod === 1 || mod === 2) {
        const disp = displacement(read, at, mod === 1 ? 1 : 2);
        if (disp === null) return null;
        offset += disp;
    }
    return { offset: offset & 0xffff, stack };
}
