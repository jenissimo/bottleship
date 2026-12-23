/** Instructions without a store to their own page after which a page no longer counts as self-modifying. */
export const SMC_QUIET_INSNS = 1024;

/**
 * Executes a small integer instruction subset on a hot self-modifying page.
 * Instruction bytes are fetched anew on every step. The caller owns paging,
 * code invalidation and slice accounting. Unsupported instructions are left to
 * the ordinary translator, at their original EIP with no partial effects.
 */
const PAGE_MASK = ~4095;
const CF = 1;
const PF = 4;
const AF = 16;
const ZF = 64;
const SF = 128;
const OF = 2048;

function logicFlags(result: number): number {
    let parity = result & 255;
    parity ^= parity >>> 4;
    return (((0x9669 >>> (parity & 15)) & 1) * PF) |
        (result === 0 ? ZF : 0) | (result < 0 ? SF : 0);
}

function arithmeticFlags(left: number, right: number, result: number, subtract: boolean): number {
    const carry = subtract ? (left >>> 0) < (right >>> 0) : (result >>> 0) < (left >>> 0);
    const overflow = (subtract ? (left ^ right) & (left ^ result) : ~(left ^ right) & (left ^ result)) < 0;
    return logicFlags(result) | (carry ? CF : 0) | (overflow ? OF : 0) | ((left ^ right ^ result) & AF);
}

export interface SmcPageResult {
    pc: number;
    flags: number;
    retired: number;
    /** The code has stopped writing to its page. */
    quiet: boolean;
    writtenPages: Set<number>;
}

export function runSmcPage(
    memory: DataView, regs: Int32Array, entry: number, flags: number, budget: number,
    canAccess: (address: number, write: boolean) => boolean,
): SmcPageResult {
    const codePage = entry & PAGE_MASK;
    const end = codePage + 4096;
    let pc = entry;
    let next = pc;
    let retired = 0;
    let lastRewrite = 0;
    const writtenPages = new Set<number>();
    // A loop alternates between its own page and its data, so each has its own answer.
    let ownPageWritable = false;
    let readablePage = -1;
    let writablePage = -1;
    let writtenPage = -1;

    const accessDword = (address: number, write: boolean): boolean => {
        if (address + 4 > memory.byteLength || (address & 4095) > 4092) return false;
        const page = address & PAGE_MASK;
        if (page === codePage) return !write || (ownPageWritable ||= canAccess(address, true));
        if (page === (write ? writablePage : readablePage)) return true;
        if (!canAccess(address, write)) return false;
        if (write) writablePage = page;
        else readablePage = page;
        return true;
    };

    const displacement = (size: 1 | 4): number => {
        const value = size === 1 ? memory.getInt8(next) : memory.getInt32(next, true);
        next += size;
        return value;
    };

    const addressFromModRm = (encoding: number): number => {
        const mode = encoding >>> 6;
        let base = encoding & 7;
        let address = 0;
        if (base === 4) {
            const sib = memory.getUint8(next++);
            const index = (sib >>> 3) & 7;
            if (index !== 4) address = regs[index] << (sib >>> 6);
            base = sib & 7;
        }
        address += mode === 0 && base === 5 ? displacement(4) : regs[base];
        if (mode === 1) address += displacement(1);
        if (mode === 2) address += displacement(4);
        return address >>> 0;
    };

    const store = (address: number, value: number): void => {
        memory.setInt32(address, value, true);
        const page = address & PAGE_MASK;
        if (page === codePage) {
            lastRewrite = retired;
        } else if (page !== writtenPage) {
            writtenPage = page;
            writtenPages.add(page >>> 12);
        }
    };

    if (entry < 0 || end > memory.byteLength || !canAccess(entry, false)) {
        return { pc, flags, retired, quiet: false, writtenPages };
    }

    // Leave the maximum instruction length at the end of the page to the translator.
    execute: while (retired < budget && pc >= codePage && pc + 15 <= end && retired - lastRewrite < SMC_QUIET_INSNS) {
        next = pc + 1;
        const opcode = memory.getUint8(pc);
        if (opcode === 0x8b || opcode === 0x89 || opcode === 0x81 || opcode === 0x83) {
            const modRm = memory.getUint8(next++);
            const register = (modRm >>> 3) & 7;
            const direct = (modRm >>> 6) === 3;
            const location = direct ? modRm & 7 : addressFromModRm(modRm);
            const storeValue = opcode !== 0x8b;
            if (!direct && !accessDword(location, storeValue)) break;

            if (opcode === 0x8b) {
                regs[register] = direct ? regs[location] : memory.getInt32(location, true);
            } else if (opcode === 0x89) {
                if (direct) regs[location] = regs[register];
                else store(location, regs[register]);
            } else {
                if (register !== 0 && register !== 5) break;
                const left = direct ? regs[location] : memory.getInt32(location, true);
                const right = displacement(opcode === 0x81 ? 4 : 1);
                const subtract = register === 5;
                const result = (subtract ? left - right : left + right) | 0;
                if (direct) regs[location] = result;
                else store(location, result);
                flags = arithmeticFlags(left, right, result, subtract);
            }
        } else if (opcode === 0xa1 || opcode === 0xa3) {
            const address = displacement(4) >>> 0;
            if (!accessDword(address, opcode === 0xa3)) break;
            if (opcode === 0xa1) regs[0] = memory.getInt32(address, true);
            else store(address, regs[0]);
        } else if (opcode === 0x05 || opcode === 0x2d || opcode === 0x35) {
            const left = regs[0];
            const right = displacement(4);
            const result = opcode === 0x35 ? left ^ right :
                (opcode === 0x2d ? left - right : left + right) | 0;
            regs[0] = result;
            flags = opcode === 0x35 ? logicFlags(result) : arithmeticFlags(left, right, result, opcode === 0x2d);
        } else if (opcode >= 0x40 && opcode <= 0x4f) {
            const register = opcode & 7;
            const subtract = opcode >= 0x48;
            const left = regs[register];
            const result = (left + (subtract ? -1 : 1)) | 0;
            regs[register] = result;
            flags = (arithmeticFlags(left, 1, result, subtract) & ~CF) | (flags & CF);
        } else if (opcode === 0x74 || opcode === 0x75 || opcode === 0xeb || opcode === 0xe9) {
            const delta = displacement(opcode === 0xe9 ? 4 : 1);
            if (opcode === 0xeb || opcode === 0xe9 || !!(flags & ZF) === (opcode === 0x74)) next += delta;
        } else if (opcode === 0x0f) {
            const second = memory.getUint8(next++);
            if (second === 0x84 || second === 0x85) {
                const delta = displacement(4);
                if (!!(flags & ZF) === (second === 0x84)) next += delta;
            } else if (second >= 0xc8 && second <= 0xcf) {
                const register = second & 7;
                const value = regs[register];
                regs[register] = (value >>> 24) | ((value >>> 8) & 0xff00) |
                    ((value & 0xff00) << 8) | (value << 24);
            } else {
                break execute;
            }
        } else {
            break execute;
        }
        pc = next >>> 0;
        retired++;
    }
    if (ownPageWritable) writtenPages.add(codePage >>> 12);
    return { pc, flags, retired, quiet: retired - lastRewrite >= SMC_QUIET_INSNS, writtenPages };
}
