import type { WwtAbi } from "./cpu-provider";

interface ProtectedCpu {
    mem8: Uint8Array;
    reg32: Int32Array;
    cr: Int32Array;
    sreg: Uint16Array;
    segment_offsets: Int32Array;
    segment_limits: Uint32Array;
    segment_is_null: Uint8Array;
    instruction_pointer: Int32Array;
    flags: Int32Array;
    cpl: Uint8Array;
    gdtr_offset: Int32Array;
    gdtr_size: Int32Array;
    idtr_offset: Int32Array;
    idtr_size: Int32Array;
    in_hlt: Uint8Array;
    invalidatePaging?(): void;
    translate_address_system_read?(address: number): number;
    translate_address_system_write?(address: number): number;
}

interface Descriptor {
    base: number;
    limit: number;
    access: number;
}

function readDescriptor(cpu: ProtectedCpu, view: DataView, selector: number): Descriptor | null {
    const offset = selector & ~7;
    const at = (cpu.gdtr_offset[0] >>> 0) + offset;
    if ((selector & 4) || offset === 0 || offset + 7 > cpu.gdtr_size[0] || at + 8 > cpu.mem8.length) return null;
    const low = view.getUint32(at, true);
    const high = view.getUint32(at + 4, true);
    const access = (high >>> 8) & 0xff;
    if (!(access & 0x80)) return null;
    const base = ((low >>> 16) | ((high & 0xff) << 16) | (high & 0xff000000)) >>> 0;
    const rawLimit = (low & 0xffff) | (high & 0x000f0000);
    return { base, limit: (high & 0x00800000) ? ((rawLimit << 12) | 0xfff) >>> 0 : rawLimit, access };
}

export function updateSegment(cpu: ProtectedCpu, view: DataView, index: number, selector: number): boolean {
    if ((selector & ~3) === 0 && index !== 1 && index !== 2) {
        cpu.sreg[index] = selector;
        cpu.segment_offsets[index] = 0;
        cpu.segment_limits[index] = 0;
        cpu.segment_is_null[index] = 1;
        return true;
    }
    const descriptor = readDescriptor(cpu, view, selector);
    if (!descriptor) return false;
    cpu.sreg[index] = selector;
    cpu.segment_offsets[index] = descriptor.base;
    cpu.segment_limits[index] = descriptor.limit;
    cpu.segment_is_null[index] = 0;
    return true;
}

function emulatePagingControl(cpu: ProtectedCpu, mem: Uint8Array, eip: number): boolean {
    if (cpu.cpl[0] !== 0) return false;
    let at = eip;
    let address16 = false;
    for (; at - eip < 12; at++) {
        const prefix = mem[at];
        if (prefix === 0x67) address16 = true;
        else if (prefix !== 0x26 && prefix !== 0x2e && prefix !== 0x36 && prefix !== 0x3e && prefix !== 0x64 && prefix !== 0x65) break;
    }
    if (mem[at] !== 0x0f || at + 3 > mem.length) return false;
    const op = mem[at + 1];
    const modrm = mem[at + 2];
    const mode = modrm >>> 6;
    const reg = (modrm >>> 3) & 7;
    const rm = modrm & 7;
    let next = at + 3;

    if ((op === 0x20 || op === 0x22) && mode === 3 && at === eip && [0, 2, 3, 4].includes(reg)) {
        if (op === 0x20) cpu.reg32[rm] = cpu.cr[reg];
        else {
            const value = cpu.reg32[rm];
            // This backend runs 32-bit protected mode without PSE or PAE.
            if ((reg === 0 && !(value & 1)) || (reg === 4 && (value & 0x30))) return false;
            cpu.cr[reg] = value;
            if (reg !== 2) cpu.invalidatePaging?.();
        }
    } else if (op === 0x01 && reg === 7 && mode !== 3) {
        // A full flush is valid for INVLPG. Decode the address operand's
        // length so execution can continue at the next instruction.
        let base = rm;
        if (!address16 && rm === 4) base = mem[next++] & 7;
        if (mode === 0 && base === (address16 ? 6 : 5)) next += address16 ? 2 : 4;
        if (mode === 1) next += 1;
        if (mode === 2) next += address16 ? 2 : 4;
        if (next > mem.length || next - eip > 15) return false;
        cpu.invalidatePaging?.();
    } else return false;

    cpu.instruction_pointer[0] = next;
    return true;
}

/** The shared BottleShip boot image uses 32-bit ring-0 interrupt gates and flat segments. */
export function emulateProtectedInstruction(cpu: ProtectedCpu, view: DataView, eip: number): boolean {
    const mem = cpu.mem8;
    const opcode = mem[eip];
    if (emulatePagingControl(cpu, mem, eip)) return true;
    const esp = cpu.reg32[4] >>> 0;
    if (opcode === 0xcf) {
        if (esp + 12 > mem.length || esp < 0x1000) return false;
        const next = view.getUint32(esp, true);
        const selector = view.getUint16(esp + 4, true);
        const descriptor = readDescriptor(cpu, view, selector);
        if (!descriptor || (descriptor.access & 0x18) !== 0x18 || (selector & 3) !== cpu.cpl[0] ||
            descriptor.base !== 0 || next > descriptor.limit) return false;
        updateSegment(cpu, view, 1, selector);
        cpu.flags[0] = view.getUint32(esp + 8, true) | 2;
        cpu.reg32[4] = esp + 12;
        cpu.instruction_pointer[0] = next;
        return true;
    }

    if (cpu.cpl[0] === 0 && (opcode === 0xfa || opcode === 0xfb || opcode === 0xf4)) {
        if (opcode === 0xf4) cpu.in_hlt[0] = 1;
        else if (opcode === 0xfa) cpu.flags[0] &= ~0x200;
        else cpu.flags[0] |= 0x200;
        cpu.instruction_pointer[0] = eip + 1;
        return true;
    }

    let segment: number;
    let length = 1;
    switch (opcode) {
        case 0x07: segment = 0; break; // pop es
        case 0x17: segment = 2; break; // pop ss
        case 0x1f: segment = 3; break; // pop ds
        case 0x0f: {
            const second = mem[eip + 1];
            if (second !== 0xa1 && second !== 0xa9) return false;
            segment = second === 0xa1 ? 4 : 5;
            length = 2;
            break;
        }
        default: return false;
    }
    if (esp + 4 > mem.length || esp < 0x1000) return false;
    if (!updateSegment(cpu, view, segment, view.getUint16(esp, true))) return false;
    cpu.reg32[4] = esp + 4;
    cpu.instruction_pointer[0] = eip + length;
    return true;
}

interface ModrmOperand {
    reg: number;
    /** The register of a register operand, or -1 for memory. */
    rm: number;
    address: number;
    next: number;
}

/** A 32-bit ModRM operand at `at`; `base` is the segment override's base. */
function decodeModrm(cpu: ProtectedCpu, mem: Uint8Array, view: DataView, at: number, base: number): ModrmOperand | null {
    if (at + 6 > mem.length) return null;
    const modrm = mem[at++];
    const mode = modrm >>> 6, reg = (modrm >>> 3) & 7;
    let rm = modrm & 7;
    if (mode === 3) return { reg, rm, address: 0, next: at };
    let address = 0;
    if (rm === 4) {
        const sib = mem[at++];
        const index = (sib >>> 3) & 7;
        rm = sib & 7;
        if (index !== 4) address = cpu.reg32[index] << (sib >>> 6);
        if (rm === 5 && mode === 0) {
            address += view.getInt32(at, true);
            at += 4;
        } else address += cpu.reg32[rm];
    } else if (rm === 5 && mode === 0) {
        address = view.getInt32(at, true);
        at += 4;
    } else address = cpu.reg32[rm];
    if (mode === 1) address += view.getInt8(at++);
    if (mode === 2) {
        address += view.getInt32(at, true);
        at += 4;
    }
    return { reg, rm: -1, address: (address + base) >>> 0, next: at };
}

function physical(cpu: ProtectedCpu, mem: Uint8Array, address: number, size: number, write: boolean): number | undefined {
    const translate = write ? cpu.translate_address_system_write : cpu.translate_address_system_read;
    try {
        const first = translate ? translate.call(cpu, address) : address;
        const last = translate ? translate.call(cpu, (address + size - 1) >>> 0) : address + size - 1;
        return last - first === size - 1 && last < mem.length ? first : undefined;
    } catch {
        return undefined;
    }
}

/**
 * The descriptor-table reads user code can execute: SGDT, SIDT, SLDT, STR, LAR, LSL, VERR and
 * VERW, answered from the boot GDT and IDT with their architectural access checks. The boot
 * image loads no LDT and no task register, so SLDT and STR read the null selector.
 */
export function emulateDescriptorInstruction(cpu: ProtectedCpu, view: DataView, eip: number): boolean {
    const mem = cpu.mem8;
    let at = eip;
    let operand16 = false;
    let base = 0;
    for (; at - eip < 12; at++) {
        const prefix = mem[at];
        if (prefix === 0x66) operand16 = true;
        else if (prefix === 0x64) base = cpu.segment_offsets[4];
        else if (prefix === 0x65) base = cpu.segment_offsets[5];
        else if (prefix !== 0x26 && prefix !== 0x2e && prefix !== 0x36 && prefix !== 0x3e) break;
    }
    if (mem[at] !== 0x0f) return false;
    const op = mem[at + 1];
    const operand = decodeModrm(cpu, mem, view, at + 2, base);
    if (!operand || operand.next - eip > 15) return false;
    const { reg, rm, address } = operand;
    const readWord = (): number | undefined => {
        if (rm >= 0) return cpu.reg32[rm] & 0xffff;
        const at = physical(cpu, mem, address, 2, false);
        return at === undefined ? undefined : view.getUint16(at, true);
    };
    const writeResult = (target: number, value: number, wide: boolean): boolean => {
        if (target >= 0) {
            cpu.reg32[target] = wide ? value : (cpu.reg32[target] & ~0xffff) | (value & 0xffff);
            return true;
        }
        const at = physical(cpu, mem, address, 2, true);
        if (at === undefined) return false;
        view.setUint16(at, value, true);
        return true;
    };
    const setZero = (zero: boolean) => { cpu.flags[0] = (cpu.flags[0] & ~0x40) | (zero ? 0x40 : 0); };

    if (op === 0x01 && (reg === 0 || reg === 1) && rm < 0) {
        const at = physical(cpu, mem, address, 6, true);
        if (at === undefined) return false;
        const limit = reg === 0 ? cpu.gdtr_size[0] : cpu.idtr_size[0];
        const tableBase = (reg === 0 ? cpu.gdtr_offset[0] : cpu.idtr_offset[0]) >>> 0;
        view.setUint16(at, limit, true);
        view.setUint32(at + 2, operand16 ? tableBase & 0xffffff : tableBase, true);
    } else if (op === 0x00 && (reg === 0 || reg === 1)) {
        if (!writeResult(rm, 0, !operand16)) return false;
    } else if ((op === 0x00 && (reg === 4 || reg === 5)) || op === 0x02 || op === 0x03) {
        const selector = readWord();
        if (selector === undefined) return false;
        const offset = selector & ~7;
        const at = (cpu.gdtr_offset[0] >>> 0) + offset;
        let ok = (selector & ~3) !== 0 && !(selector & 4) && offset + 7 <= cpu.gdtr_size[0] && at + 8 <= mem.length;
        const low = ok ? view.getUint32(at, true) : 0;
        const high = ok ? view.getUint32(at + 4, true) : 0;
        const access = (high >>> 8) & 0xff;
        const type = access & 0xf;
        const code = (access & 0x18) === 0x18;
        const conforming = code && (type & 4) !== 0;
        const dpl = (access >>> 5) & 3;
        const visible = conforming || (dpl >= cpu.cpl[0] && dpl >= (selector & 3));
        if (op === 0x00) {
            // VERR: readable code or any data segment; VERW: writable data.
            ok &&= (access & 0x10) !== 0 && visible && (reg === 4 ? !code || (type & 2) !== 0 : !code && (type & 2) !== 0);
        } else {
            const system = op === 0x02 ? [1, 2, 3, 4, 5, 9, 0xb, 0xc] : [1, 2, 3, 9, 0xb];
            ok &&= ((access & 0x10) !== 0 || system.includes(type)) && visible;
            if (ok) {
                const limit = (low & 0xffff) | (high & 0xf0000);
                const value = op === 0x02
                    ? high & (operand16 ? 0xff00 : 0x00f0ff00)
                    : (high & 0x800000) ? ((limit << 12) | 0xfff) >>> 0 : limit;
                writeResult(reg, value, !operand16);
            }
        }
        setZero(ok);
    } else return false;
    cpu.instruction_pointer[0] = operand.next;
    return true;
}

interface Interrupt {
    /** -1: no interrupt, continue at `resume`. */
    vector: number;
    resume: number;
    error?: number;
}

function decodeFault(cpu: ProtectedCpu, faults: WwtAbi["fault"], code: number, eip: number, info: number, present: boolean): Interrupt | undefined {
    const mem = cpu.mem8;
    switch (code) {
        case faults.INTEGER_DIVIDE_BY_ZERO: return { vector: 0, resume: eip };
        case faults.SINGLE_STEP: return { vector: 1, resume: eip };
        case faults.BREAKPOINT: return { vector: 3, resume: eip + (mem[eip] === 0xcd ? 2 : 1) };
        // A quotient that does not fit is a divide error like a zero divisor.
        case faults.INTEGER_OVERFLOW: return { vector: 0, resume: eip };
        case faults.ARRAY_BOUNDS_EXCEEDED: return { vector: 5, resume: eip };
        // An instruction the compiler cannot translate is one this CPU does not implement.
        case faults.UNSUPPORTED:
        case faults.ILLEGAL_INSTRUCTION: return { vector: 6, resume: eip };
        case faults.GENERAL_PROTECTION:
        case faults.PRIVILEGED_INSTRUCTION:
            return { vector: 13, resume: eip, error: info & 0xffff };
        case faults.SOFTWARE_INTERRUPT:
            // The compiler leaves INTO's overflow test to its delivery.
            if (mem[eip] === 0xce) return { vector: cpu.flags[0] & 0x800 ? 4 : -1, resume: eip + 1 };
            if (mem[eip] !== 0xcd || eip + 2 > mem.length) return undefined;
            return { vector: mem[eip + 1], resume: eip + 2 };
        case faults.ACCESS_VIOLATION:
        case faults.ACCESS_VIOLATION_WRITE:
        case faults.ACCESS_VIOLATION_EXECUTE:
            cpu.cr[2] = info;
            return { vector: 14, resume: eip, error:
                (present ? 1 : 0) |
                (code === faults.ACCESS_VIOLATION_WRITE ? 2 : 0) |
                (cpu.cpl[0] === 3 ? 4 : 0) |
                (code === faults.ACCESS_VIOLATION_EXECUTE ? 16 : 0) };
        default: return undefined;
    }
}

export function deliverProtectedFault(cpu: ProtectedCpu, view: DataView, faults: WwtAbi["fault"], code: number, eip: number, info: number, present: boolean): boolean {
    const mem = cpu.mem8;
    const interrupt = decodeFault(cpu, faults, code, eip, info, present);
    if (!interrupt) return false;
    if (interrupt.vector < 0) {
        cpu.instruction_pointer[0] = interrupt.resume;
        return true;
    }
    const offset = interrupt.vector * 8;
    const gate = (cpu.idtr_offset[0] >>> 0) + offset;
    if (!cpu.idtr_offset[0] || offset + 7 > cpu.idtr_size[0] || gate + 8 > mem.length) return false;
    const access = view.getUint8(gate + 5);
    if ((access & 0x8f) !== 0x8e && (access & 0x8f) !== 0x8f) return false;
    const selector = view.getUint16(gate + 2, true);
    if ((selector & 3) !== cpu.cpl[0]) return false;
    const target = (view.getUint16(gate, true) | (view.getUint16(gate + 6, true) << 16)) >>> 0;
    const stack = cpu.reg32[4] >>> 0;
    const nextStack = stack - (interrupt.error === undefined ? 12 : 16);
    if (target === 0 || target >= mem.length || nextStack < 0x1000 || stack > mem.length) return false;
    const oldSelector = cpu.sreg[1];
    if (!updateSegment(cpu, view, 1, selector)) return false;
    view.setUint32(stack - 4, cpu.flags[0], true);
    view.setUint32(stack - 8, oldSelector, true);
    view.setUint32(stack - 12, interrupt.resume, true);
    if (interrupt.error !== undefined) view.setUint32(stack - 16, interrupt.error, true);
    cpu.flags[0] &= ~0x10100; // Clear Resume and Trap.
    if ((access & 0xf) === 0xe) cpu.flags[0] &= ~0x200;
    cpu.reg32[4] = nextStack;
    cpu.instruction_pointer[0] = target;
    return true;
}
