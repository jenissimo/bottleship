export interface DeviceDataFormatBinding { sourceOffset: number; offset: number; width: 1 | 4; }
export interface FormatObjectSpec { dwOfs: number; dwType: number; guid: readonly number[]; }
export interface ParsedDeviceDataFormat { dataSize: number; bindings: DeviceDataFormatBinding[]; standard: boolean; }
export function parseDeviceDataFormat(mem: Uint8Array, address: number, specs: readonly FormatObjectSpec[], canonicalSizes: readonly number[],
    readable: (address: number, size: number) => boolean = (a, n) => a + n <= mem.length): ParsedDeviceDataFormat | null {
    if (!address || !readable(address, 24)) return null;
    const v = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    const size = v.getUint32(address, true), stride = v.getUint32(address + 4, true);
    const flags = v.getUint32(address + 8, true), dataSize = v.getUint32(address + 12, true);
    const count = v.getUint32(address + 16, true), array = v.getUint32(address + 20, true);
    if (size < 24 || stride < 16 || stride > 256 || count > 4096 || (flags & 3) === 3 || (dataSize & 3) || dataSize > 1024 * 1024 || (count && (!array || !readable(array, count * stride)))) return null;
    const bindings: DeviceDataFormatBinding[] = [], used = new Set<number>();
    const occupied = new Set<number>();
    for (let i = 0; i < count; i++) {
        const at = array + i * stride, guid = v.getUint32(at, true), offset = v.getUint32(at + 4, true), type = v.getUint32(at + 8, true);
        if (guid && !readable(guid, 16)) return null;
        const instance = (type >>> 8) & 0xffff, optional = (type & 0x80000000) !== 0;
        const found = specs.find(s => !used.has(s.dwOfs)
            && ((s.dwType & type & 0xff) !== 0)
            && (instance === 0xffff || ((s.dwType >>> 8) & 0xffff) === instance)
            && (!guid || s.guid.every((x, k) => x === mem[guid + k])));
        if (!found) { if (optional) continue; return null; }
        const width = (found.dwType & 0x0c) ? 1 : 4;
        if ((width === 4 && (offset & 3)) || offset + width > dataSize) return null;
        for (let k = offset; k < offset + width; k++) { if (occupied.has(k)) return null; occupied.add(k); }
        used.add(found.dwOfs);
        bindings.push({ sourceOffset: found.dwOfs, offset, width });
    }
    const physical = specs.filter(s => s.dwOfs + ((s.dwType & 0x0c) ? 1 : 4) <= dataSize);
    const standard = canonicalSizes.includes(dataSize) && bindings.length === physical.length && bindings.every(b => b.sourceOffset === b.offset);
    return { dataSize, bindings, standard };
}
