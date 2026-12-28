import type { Win64Call } from "./abi";
import { EXECUTE, type Win64Memory } from "./memory";

export type Sse3Instruction = (cpu: Win64Call) => bigint;

// WWT's terminal unsupported-instruction fault commits the dirty register set.
// Decode only those legacy SSE3 forms whose full operation we can resume.
export function decodeSse3(memory: Win64Memory, pc: bigint): Sse3Instruction | undefined {
    let length = 0;
    function byte() {
        if (length >= 15) return -1;
        return memory.view(pc + BigInt(length++), 1, EXECUTE).getUint8(0);
    }
    let mandatory = 0, gs = false, address32 = false, op = byte();
    while (op === 0xf2 || op === 0xf3 || op === 0x65 || op === 0x67) {
        if (op === 0x65) gs = true;
        else if (op === 0x67) address32 = true;
        else mandatory = op;
        op = byte();
    }
    const rex = (op & 0xf0) === 0x40 ? op : 0;
    if (rex) op = byte();
    if (op !== 15) return;
    op = byte();
    const dup = mandatory === 0xf2 && op === 0x12;
    const high = mandatory === 0xf3 && op === 0x16;
    const low = mandatory === 0xf3 && op === 0x12;
    const addsub = mandatory === 0xf2 && op === 0xd0;
    if (!dup && !high && !low && !addsub) return;
    const modrm = byte();
    if (modrm < 0) return;
    const mod = modrm >>> 6, dst = ((modrm >>> 3) & 7) | ((rex & 4) << 1);
    const rm = modrm & 7;
    let base = rm | ((rex & 1) << 3), index = -1, shift = 0, displacement = 0n;
    if (mod !== 3) {
        if (rm === 4) {
            const sib = byte();
            if (sib < 0) return;
            index = ((sib >>> 3) & 7) | ((rex & 2) << 2);
            if (index === 4) index = -1;
            shift = sib >>> 6;
            base = (sib & 7) | ((rex & 1) << 3);
        }
        if (!mod && (base & 7) === 5) base = -1;
        if (mod === 1) {
            const disp = byte();
            if (disp < 0) return;
            displacement = BigInt(disp << 24 >> 24);
        } else if (mod === 2 || base === -1) {
            if (length + 4 > 15) return;
            displacement = BigInt(memory.view(pc + BigInt(length), 4, EXECUTE).getInt32(0, true));
            length += 4;
        }
    }
    const next = pc + BigInt(length);
    if (base === -1 && rm === 5) displacement += next;
    return cpu => {
        let src: DataView;
        if (mod === 3) {
            src = cpu.vectorView(base);
        } else {
            let addr = displacement;
            if (base !== -1) addr += cpu.reg(base);
            if (index !== -1) addr += cpu.reg(index) << BigInt(shift);
            addr = BigInt.asUintN(address32 ? 32 : 64, addr) + (gs ? cpu.teb : 0n);
            if (!dup && (addr & 15n)) throw new Error("Unaligned SSE3 memory operand");
            src = memory.view(addr, dup ? 8 : 16);
        }
        const out = cpu.vectorView(dst);
        if (addsub) {
            for (let i = 0; i < 16; i += 4) {
                const a = out.getFloat32(i, true), b = src.getFloat32(i, true);
                out.setFloat32(i, i & 4 ? a + b : a - b, true);
            }
        } else {
            // Read both lanes first so a destructive register alias preserves the source bits.
            const a = src.getUint32(high ? 4 : 0, true);
            const b = src.getUint32(dup ? 4 : high ? 12 : 8, true);
            out.setUint32(0, a, true);
            out.setUint32(4, dup ? b : a, true);
            out.setUint32(8, dup ? a : b, true);
            out.setUint32(12, b, true);
        }
        return next;
    };
}
