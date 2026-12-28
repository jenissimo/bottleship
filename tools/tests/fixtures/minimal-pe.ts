/** A 32-bit PE with one executable section of 0x2000 bytes at 0x1000. */
export function minimalPe(entry: number): Uint8Array {
    const file = new Uint8Array(0x2200);
    const view = new DataView(file.buffer);
    const word = (at: number, value: number) => view.setUint16(at, value, true);
    const dword = (at: number, value: number) => view.setUint32(at, value, true);
    const opt = 0x58, text = 0x138;
    word(0, 0x5a4d);
    dword(0x3c, 0x40);
    dword(0x40, 0x4550);
    word(0x44, 0x14c);
    word(0x46, 1);
    word(0x54, 224);
    word(0x56, 0x010e);
    word(opt, 0x10b);
    dword(opt + 0x10, entry);
    dword(opt + 0x14, 0x1000);
    dword(opt + 0x1c, 0x400000); // deliberately different from the mapped base
    dword(opt + 0x20, 0x1000);
    dword(opt + 0x24, 0x200);
    dword(opt + 0x38, 0x3000);
    dword(opt + 0x3c, 0x200);
    word(opt + 0x44, 3);
    dword(opt + 0x5c, 16);
    file.set(new TextEncoder().encode(".text"), text);
    dword(text + 8, 0x2000);
    dword(text + 12, 0x1000);
    dword(text + 16, 0x2000);
    dword(text + 20, 0x200);
    dword(text + 36, 0x60000020);
    return file;
}
