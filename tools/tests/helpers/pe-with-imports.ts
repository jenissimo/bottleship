/** A PE32 that does nothing but import these functions, by DLL name. `code` is in it and nothing starts it. */
export function peWithImports(dlls: Record<string, string[]>, linkerMajor = 9, code?: Uint8Array): Uint8Array<ArrayBuffer> {
    const pe = 0x80, optional = pe + 24, section = optional + 224, raw = 0x200, rva = 0x1000;
    const names = Object.entries(dlls);
    const bytes = new Uint8Array(raw + 0x1000);
    const view = new DataView(bytes.buffer);
    const u16 = (offset: number, value: number) => view.setUint16(offset, value, true);
    const u32 = (offset: number, value: number) => view.setUint32(offset, value, true);
    u16(0, 0x5a4d);
    u32(0x3c, pe);
    u32(pe, 0x4550);
    u16(pe + 4, 0x14c);
    u16(pe + 6, 1);
    u16(pe + 20, 224);
    u16(pe + 22, 0x0102);
    u16(optional, 0x10b);
    bytes[optional + 2] = linkerMajor;
    u32(optional + 28, 0x400000);
    u32(optional + 32, 0x1000);
    u32(optional + 36, 0x200);
    u32(optional + 56, 0x2000);
    u32(optional + 60, raw);
    u32(optional + 92, 16);
    u32(optional + 96 + 8, rva);
    u32(optional + 96 + 12, (names.length + 1) * 20);
    bytes.set(new TextEncoder().encode(".rdata"), section);
    u32(section + 8, 0x1000);
    u32(section + 12, rva);
    u32(section + 16, 0x1000);
    u32(section + 20, raw);
    u32(section + 36, code ? 0x60000060 : 0x40000040);
    if (code) bytes.set(code, bytes.length - code.length);
    let free = (names.length + 1) * 20;
    const take = (size: number) => { const at = free; free += (size + 3) & ~3; return at; };
    const text = (value: string, before = 0) => {
        const at = take(before + value.length + 1);
        bytes.set(new TextEncoder().encode(value), raw + at + before);
        return rva + at;
    };
    names.forEach(([dll, functions], index) => {
        const table = take((functions.length + 1) * 4);
        functions.forEach((name, i) => u32(raw + table + i * 4, text(name, 2)));
        const descriptor = raw + index * 20;
        u32(descriptor, rva + table);
        u32(descriptor + 12, text(dll));
        u32(descriptor + 16, rva + table);
    });
    return bytes;
}
