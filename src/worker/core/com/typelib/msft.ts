import { readGuidFromMem, type TypeKind, type TypeLibDescriptor, type TypeInfoDescriptor } from "./typelib-types";

export function readMsftLibrary(data: Uint8Array, path: string): TypeLibDescriptor | null {
    if (data.length < 84) return null;
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const word = (offset: number) => view.getUint16(offset, true);
    const int = (offset: number) => view.getInt32(offset, true);
    if (int(0) !== 0x5446534d || int(4) !== 0x10002) return null;
    const count = int(32);
    if (count < 0 || count > 65535) return null;
    const offsets = 84 + ((int(20) & 0x100) ? 4 : 0);
    const directory = offsets + count * 4;
    if (directory + 240 > data.length) return null;
    const segment = (index: number, rel: number, bytes: number) => {
        const pos = directory + index * 16;
        const start = int(pos), size = int(pos + 4);
        if (rel < 0 || start < 0 || rel + bytes > size || start + size > data.length) return -1;
        return start + rel;
    };
    const decoder = new TextDecoder("windows-1252");
    const nameAt = (offset: number) => {
        const entry = segment(7, offset, 12);
        if (entry < 0) return null;
        const length = data[entry + 8];
        if (segment(7, offset + 12, length) < 0) return null;
        // Browser TextDecoder rejects views backed by shared WebAssembly memory.
        return decoder.decode(data.slice(entry + 12, entry + 12 + length));
    };
    const lib = segment(5, int(8), 16);
    const name = nameAt(int(56));
    if (lib < 0 || !name) return null;
    const typeOf = (ref: number, depth = 0): number => {
        if (depth > 8) return 0;
        if (ref < 0) return ref & 0xfff;
        const td = segment(9, ref, 8);
        if (td < 0) return 0;
        const hint = word(td + 2);
        if (hint !== 0x7fff) return hint;
        const target = int(td + 4);
        if (word(td) === 26) {
            const inner = typeOf(target, depth + 1);
            if (inner === 0x10009 || inner === 0x1000d) return inner & 0xfff;
            return inner ? inner | 0x4000 : 0;
        }
        if (word(td) !== 29) return 0;
        if (target & 1) {
            const imp = segment(1, target & ~3, 12);
            if (imp < 0 || !(int(imp) & 0x10000)) return 0;
            const key = segment(5, int(imp + 8), 16);
            if (key < 0) return 0;
            const guid = readGuidFromMem(data, key);
            switch (guid) {
                case "66504301-be0f-101a-8bbb-00aa00300cab": return 19; // OLE_COLOR
                case "bef6e003-a874-101a-8bba-00aa00300cab":
                case "7bf80981-bf32-101a-8bbb-00aa00300cab": return 0x10009;
                default: return 0;
            }
        }
        const other = segment(0, target, 100);
        if (other < 0) return 0;
        const kind = int(other) & 15;
        if (kind === 0) return 3;
        if (kind === 3) return 0x1000d;
        if (kind === 4 || kind === 5) return 0x10009;
        if (kind === 6) return typeOf(int(other + 84), depth + 1);
        return 0;
    };
    const types: TypeInfoDescriptor[] = [];
    for (let i = 0; i < count; i++) {
        const p = segment(0, int(offsets + i * 4), 100);
        if (p < 0) return null;
        const kind = int(p) & 15, key = int(p + 44), type = nameAt(int(p + 52));
        if (kind > 7 || !type) return null;
        const g = segment(5, key, 16);
        if (key !== -1 && g < 0) return null;
        const guid = g < 0 ? "00000000-0000-0000-0000-000000000000" : readGuidFromMem(data, g);
        const methods: NonNullable<TypeInfoDescriptor["methods"]> = [];
        const funcs = word(p + 24), members = funcs + word(p + 26), start = int(p + 4);
        if (funcs && (kind === 3 || kind === 4)) {
            if (start < 0 || start + 4 > data.length) return null;
            const ids = start + 4 + int(start);
            if (ids < start + 4 || ids + members * 12 > data.length) return null;
            for (let j = 0; j < funcs; j++) {
                const f = start + 4 + int(ids + 8 * members + j * 4);
                if (f < start + 4 || f + 24 > ids) return null;
                const end = f + word(f), argc = word(f + 20);
                if (end > ids || end - argc * 12 < f + 24) return null;
                const args = [];
                for (let par = end - argc * 12; par < end; par += 12) {
                    const type = typeOf(int(par));
                    args.push({type, flags: int(par + 8)});
                }
                const flags = int(f + 16);
                if ((flags >> 8 & 15) !== 4 || word(f + 4) !== 25 || (flags & 7) > 1) continue;
                methods.push({id: int(ids + j * 4), offset: word(f + 12) & ~3, flags: flags >> 3 & 15,
                    name: nameAt(int(ids + members * 4 + j * 4)) ?? "", args});
            }
        }
        types.push({name: type, guid, kind: kind as TypeKind, helpContext: int(p + 68), flags: word(p + 48), methods});
    }
    return {path, name, libid: readGuidFromMem(data, lib), versionMajor: word(24), versionMinor: word(26), lcid: int(12), types};
}
