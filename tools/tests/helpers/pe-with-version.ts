import { buildVersionBlock } from "../../../src/worker/core/version-block";

/** A PE32 DLL with a version resource and, if asked for, these exports by name and this link date. */
export function peWithVersion(ms: number, ls: number, exports: readonly string[] = [], linked = 0): Uint8Array {
    const block = buildVersionBlock({
        fixed: { fileVersionMS: ms, fileVersionLS: ls, productVersionMS: ms, productVersionLS: ls,
            fileFlagsMask: 0x3f, fileFlags: 0, fileOS: 4, fileType: 2, fileSubtype: 0 },
        strings: [],
        translations: [{ lang: 0x0409, codePage: 0x04b0 }],
    }, true);
    const out = new Uint8Array(0x1200);
    const v = new DataView(out.buffer);
    out[0] = 0x4d; out[1] = 0x5a; v.setUint32(0x3c, 0x40, true);
    v.setUint32(0x40, 0x4550, true);
    v.setUint16(0x44, 0x14c, true); v.setUint16(0x46, 1, true); v.setUint32(0x48, linked, true); v.setUint16(0x54, 224, true); v.setUint16(0x56, 0x2102, true);
    const oh = 0x58;
    v.setUint16(oh, 0x10b, true); v.setUint32(oh + 0x1c, 0x10000000, true);
    v.setUint32(oh + 0x20, 0x1000, true); v.setUint32(oh + 0x24, 0x200, true);
    v.setUint32(oh + 0x38, 0x2000, true); v.setUint32(oh + 0x3c, 0x200, true);
    v.setUint32(oh + 0x5c, 16, true);
    v.setUint32(oh + 0x60 + 2 * 8, 0x1000, true); v.setUint32(oh + 0x60 + 2 * 8 + 4, 0x100, true);
    const section = oh + 224;
    out.set([0x2e, 0x72, 0x73, 0x72, 0x63], section);
    v.setUint32(section + 8, 0x1000, true); v.setUint32(section + 12, 0x1000, true);
    v.setUint32(section + 16, 0x1000, true); v.setUint32(section + 20, 0x200, true);
    v.setUint32(section + 36, 0x40000040, true);
    const r = 0x200;
    v.setUint16(r + 14, 1, true); v.setUint32(r + 16, 16, true); v.setUint32(r + 20, 0x80000018, true);
    v.setUint16(r + 0x18 + 14, 1, true); v.setUint32(r + 0x18 + 16, 1, true); v.setUint32(r + 0x18 + 20, 0x80000030, true);
    v.setUint16(r + 0x30 + 14, 1, true); v.setUint32(r + 0x30 + 16, 0x409, true); v.setUint32(r + 0x30 + 20, 0x48, true);
    v.setUint32(r + 0x48, 0x1060, true); v.setUint32(r + 0x4c, block.length, true);
    out.set(block, r + 0x60);
    if (exports.length) {
        const names = [...exports].sort((a, b) => (a < b ? -1 : 1)), directory = 0x400, tables = directory + 40;
        let text = tables + names.length * 10;
        v.setUint32(oh + 0x60, 0x1000 + directory, true); v.setUint32(oh + 0x64, 0x800, true);
        [1, names.length, names.length, 0x1000 + tables, 0x1000 + tables + names.length * 4, 0x1000 + tables + names.length * 8]
            .forEach((word, i) => v.setUint32(r + directory + 16 + i * 4, word, true));
        names.forEach((name, i) => {
            v.setUint32(r + tables + i * 4, 0x1f00, true);
            v.setUint32(r + tables + (names.length + i) * 4, 0x1000 + text, true);
            v.setUint16(r + tables + names.length * 8 + i * 2, i, true);
            out.set(new TextEncoder().encode(name), r + text);
            text += name.length + 1;
        });
    }
    return out;
}
