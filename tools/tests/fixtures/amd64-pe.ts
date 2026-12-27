const BASE = 0x140000000n;
const PE = 0x80;
const OPT = PE + 24;
const DIR = OPT + 112;
const TABLE = OPT + 240;
const TEXT = 0x200;
const DATA = 0x400;
const RELOC = 0x600;

export function fixture() {
    // Exercise nonzero, unaligned byteOffset as well as unaligned DIR64 fixups in instruction operands.
    const file = new Uint8Array(0x810).subarray(7, 0x807);
    const v = new DataView(file.buffer, file.byteOffset, file.byteLength);
    const u16 = (i: number, n: number) => v.setUint16(i, n, true);
    const u32 = (i: number, n: number) => v.setUint32(i, n, true);
    const u64 = (i: number, n: bigint) => v.setBigUint64(i, n, true);
    const text = (i: number, s: string) => file.set(new TextEncoder().encode(s), i);
    u16(0, 0x5a4d);
    u32(0x3c, PE);
    u32(PE, 0x4550);
    u16(PE + 4, 0x8664);
    u16(PE + 6, 3);
    u16(PE + 20, 240);
    u16(PE + 22, 0x22);
    u16(OPT, 0x20b);
    u32(OPT + 16, 0x1010);
    u64(OPT + 24, BASE);
    u32(OPT + 32, 0x1000);
    u32(OPT + 36, 0x200);
    u32(OPT + 56, 0x5000);
    u32(OPT + 60, 0x200);
    u16(OPT + 68, 3);
    u64(OPT + 72, 0x100010000n);
    u64(OPT + 80, 0x1000n);
    u32(OPT + 108, 16);
    u32(DIR + 8, 0x3000);
    u32(DIR + 12, 40);
    u32(DIR + 40, 0x4000);
    u32(DIR + 44, 12);
    function section(index: number, name: string, rva: number, size: number, raw: number, flags: number) {
        const s = TABLE + index * 40;
        text(s, name);
        u32(s + 8, size);
        u32(s + 12, rva);
        u32(s + 16, 0x200);
        u32(s + 20, raw);
        u32(s + 36, flags);
    }
    section(0, ".text", 0x1000, 0x20, TEXT, 0x60000020);
    section(1, ".data", 0x3000, 0x400, DATA, 0xc0000040);
    section(2, ".reloc", 0x4000, 12, RELOC, 0x42000040);
    file.set([0x48, 0xb8], TEXT + 0x10);
    u64(TEXT + 0x12, BASE + 0x3060n);
    file[TEXT + 0x1a] = 0xc3;
    u32(DATA, 0x3040);
    u32(DATA + 12, 0x3080);
    u32(DATA + 16, 0x3060);
    u64(DATA + 0x40, 0x30a0n);
    u64(DATA + 0x48, 0x800000000000f00dn);
    file.copyWithin(DATA + 0x60, DATA + 0x40, DATA + 0x50);
    text(DATA + 0x80, "D3D11.dll");
    u16(DATA + 0xa0, 0x1234);
    text(DATA + 0xa2, "D3D11CreateDevice");
    u32(RELOC, 0x1000);
    u32(RELOC + 4, 12);
    u16(RELOC + 8, 0xa012);
    return { file, u16, u32, u64 };
}

export { BASE, PE, OPT, DIR, TABLE, TEXT, DATA, RELOC };
