/**
 * Build a PE32 file view of the linked image for WebWindows' wwt_translate_pe C ABI.
 * The compiler is WebWindows, distributed under MIT OR Apache-2.0.
 * Loading, relocation and imports remain owned by BottleShip's PE loader.
 */
import { parsePeImports } from "@bottleship/formats/pe";
import { holdsCode } from "./idle-translations";

/** Bounds what a damaged header can make us copy; the largest known game image is 39 MB. */
const MAX_FILE_SIZE = 128 << 20;
const IMAGE_FILE_MACHINE_I386 = 0x14c;
const EXECUTE = 0x20000000;
const WRITE = 0x80000000;
const CODE = 0x20;
const IMPORT_DIRECTORY = 1;
const SECURITY_DIRECTORY = 4;
const BOUND_IMPORT_DIRECTORY = 11;

function align(value: number, alignment: number): number {
    return Math.ceil(value / alignment) * alignment;
}

/**
 * Import tables at `rva` that name only the functions that read the flags of their caller: the compiler
 * leaves the flags behind at a call through any other import slot. The check of /GZ is the one it knows.
 */
function flagReaderImports(file: Uint8Array, rva: number): Uint8Array {
    const slots = parsePeImports(file).dlls.flatMap(({ dll, entries }) =>
        entries.flatMap(({ name, iatRva }) => name?.includes("chkesp") ? { dll, name, iatRva } : []));
    if (!slots.length) return new Uint8Array(0);
    const bytes = new Array<number>((slots.length + 1) * 20).fill(0);
    const word = (at: number, value: number) => { for (let i = 0; i < 4; i++) bytes[at + i] = value >>> i * 8 & 0xff; };
    const text = (value: string) => { for (const c of value) bytes.push(c.charCodeAt(0)); bytes.push(0); };
    slots.forEach(({ dll, name, iatRva }, i) => {
        while (bytes.length % 4) bytes.push(0);
        const lookup = bytes.length;
        bytes.push(0, 0, 0, 0, 0, 0, 0, 0);
        word(lookup, rva + bytes.length);
        bytes.push(0, 0); // Hint
        text(name);
        word(i * 20, rva + lookup);
        word(i * 20 + 12, rva + bytes.length);
        word(i * 20 + 16, iatRva);
        text(dll);
    });
    return Uint8Array.from(bytes);
}

export interface PeLinkData {
    headers: Uint8Array;
    imports: Uint8Array;
}

function readHeaders(originalFile: Uint8Array) {
    if (originalFile.length < 64) throw new Error("Unsupported AOT image size or address");
    const original = new DataView(originalFile.buffer, originalFile.byteOffset, originalFile.byteLength);
    const pe = original.getUint32(0x3c, true);
    if (original.getUint16(0, true) !== 0x5a4d || pe + 24 > originalFile.length ||
        original.getUint32(pe, true) !== 0x4550 || original.getUint16(pe + 4, true) !== IMAGE_FILE_MACHINE_I386) {
        throw new Error("Expected an i386 PE image");
    }
    const sectionCount = original.getUint16(pe + 6, true);
    const optionalSize = original.getUint16(pe + 20, true);
    const optional = pe + 24;
    const sectionTable = optional + optionalSize;
    const headerEnd = sectionTable + sectionCount * 40;
    if (!sectionCount || optionalSize < 96 || headerEnd > originalFile.length ||
        original.getUint16(optional, true) !== 0x10b) throw new Error("Incomplete PE32 headers");

    const alignment = original.getUint32(optional + 36, true);
    if (alignment < 0x200 || alignment > 0x10000 || (alignment & (alignment - 1)) !== 0) {
        throw new Error("Unsupported PE file alignment");
    }
    if (headerEnd > MAX_FILE_SIZE) throw new Error("Invalid AOT header range");
    return { original, pe, sectionCount, optionalSize, optional, sectionTable, headerEnd, alignment };
}

export function peLinkData(file: Uint8Array): PeLinkData {
    const { headerEnd } = readHeaders(file);
    return { headers: Uint8Array.from(file.subarray(0, headerEnd)), imports: flagReaderImports(file, align(headerEnd, 4)) };
}

export function packMappedPe(image: Uint8Array, source: Uint8Array | PeLinkData, imageBase: number): Uint8Array<ArrayBuffer> {
    if (image.length > MAX_FILE_SIZE || imageBase % 0x10000 !== 0 ||
        imageBase < 0x10000 || imageBase + image.length > 2 ** 32) {
        throw new Error("Unsupported AOT image size or address");
    }
    const originalFile = source instanceof Uint8Array ? source : source.headers;
    const { original, pe, sectionCount, optionalSize, optional, sectionTable, headerEnd, alignment } = readHeaders(originalFile);
    const imports = source instanceof Uint8Array ? flagReaderImports(source, align(headerEnd, 4)) : source.imports;
    const importsEnd = align(headerEnd, 4) + imports.length;
    const headerLength = align(Math.max(importsEnd, original.getUint32(optional + 60, true)), alignment);
    if (headerLength > image.length || headerLength > MAX_FILE_SIZE) throw new Error("Invalid AOT header range");
    let cursor = headerLength;
    const sections: { header: number; address: number; length: number; fileOffset: number; fileLength: number }[] = [];
    for (let i = 0; i < sectionCount; i++) {
        const at = sectionTable + i * 40;
        const virtualSize = original.getUint32(at + 8, true);
        const address = original.getUint32(at + 12, true);
        const rawSize = original.getUint32(at + 16, true);
        const executable = (original.getUint32(at + 36, true) & EXECUTE) !== 0;
        const originalLength = executable ? Math.max(virtualSize, rawSize) : rawSize;
        if (originalLength && address >= image.length) throw new Error("AOT section is outside mapped RAM");
        const length = Math.min(originalLength, image.length - address);
        if (length <= 0) continue;
        if (imports.length && address < importsEnd) throw new Error("No room for the import names of an AOT image");
        const fileLength = align(length, alignment);
        sections.push({ header: at, address, length, fileOffset: cursor, fileLength });
        cursor += fileLength;
        if (cursor > MAX_FILE_SIZE) throw new Error("AOT packed PE exceeds the size limit");
    }

    const packed = new Uint8Array(cursor);
    packed.set(originalFile.subarray(0, Math.min(headerEnd, originalFile.length)));
    const header = new DataView(packed.buffer);
    header.setUint32(optional + 28, imageBase, true);
    header.setUint32(optional + 56, image.length, true);
    header.setUint32(optional + 60, headerLength, true);
    header.setUint32(optional + 64, 0, true); // CheckSum
    // The linked IAT may also have been the lookup table. Keep its linked bytes
    // for code discovery, without attempting to parse them as import names.
    packed.set(imports, align(headerEnd, 4));
    const directoryCount = Math.min(original.getUint32(optional + 92, true), (optionalSize - 96) >>> 3);
    for (const directory of [IMPORT_DIRECTORY, SECURITY_DIRECTORY, BOUND_IMPORT_DIRECTORY]) {
        if (directory >= directoryCount) continue;
        const names = directory === IMPORT_DIRECTORY && imports.length;
        header.setUint32(optional + 96 + directory * 8, names ? align(headerEnd, 4) : 0, true);
        header.setUint32(optional + 100 + directory * 8, names || 0, true);
    }
    for (let i = 0; i < sectionCount; i++) {
        const at = sectionTable + i * 40;
        header.setUint32(at + 16, 0, true);
        header.setUint32(at + 20, 0, true);
    }
    for (const section of sections) {
        packed.set(image.subarray(section.address, section.address + section.length), section.fileOffset);
        header.setUint32(section.header + 16, section.fileLength, true);
        header.setUint32(section.header + 20, section.fileOffset, true);
    }
    return packed;
}

type CodeRange = { start: number; end: number; writable: boolean };

/** Whether memory still holds the code in `ranges` that `packed` was made from. Its data may have changed. */
export function holdsPackedCode(memory: Uint8Array, packed: Uint8Array, base: number,
    ranges: readonly { start: number; end: number }[]): boolean {
    const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
    const pe = view.getUint32(0x3c, true);
    const table = pe + 24 + view.getUint16(pe + 20, true);
    const count = view.getUint16(pe + 6, true);
    return ranges.every(({ start, end }) => {
        for (let at = table; at < table + count * 40; at += 40) {
            const address = base + view.getUint32(at + 12, true);
            const length = view.getUint32(at + 16, true);
            if (start < address || start >= address + length) continue;
            const from = start - address + view.getUint32(at + 20, true);
            return holdsCode(memory, { address: start, bytes: packed.subarray(from, from + Math.min(end - start, address + length - start)) });
        }
        return false;
    });
}

/** Fast links across sections. Bound the compiler's view at a trailing writable code
 * section so neither instruction decoding nor jump-table reads can reach that suffix. */
export function readOnlyCodePrefix(packed: Uint8Array<ArrayBuffer>, base: number, ranges: readonly CodeRange[]) {
    let end = Infinity;
    for (const r of ranges) if (r.writable) end = Math.min(end, r.start);
    if (!Number.isFinite(end) || end % 4096 !== 0) return;
    const limit = end - base;
    const kept = ranges.filter(r => !r.writable);
    // Keep even a maximum-length x86 instruction starting in retained code clear of the cut.
    if (!kept.length || kept.some(r => r.end + 14 > end)) return;

    // packMappedPe has already validated the PE32 headers and laid out raw sections in order.
    const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
    const u32 = (at: number) => view.getUint32(at, true);
    const pe = u32(0x3c);
    const opt = pe + 24;
    const table = opt + view.getUint16(pe + 20, true);
    const count = view.getUint16(pe + 6, true);
    const entry = base + u32(opt + 16);
    if (limit < u32(opt + 60) || !kept.some(r => r.start <= entry && entry < r.end)) return;
    const dirs = Math.min(u32(opt + 92), (table - opt - 96) >>> 3);
    for (let i = 0; i < dirs; i++) {
        const dir = opt + 96 + 8 * i;
        if (u32(dir) && (u32(dir) >= limit || u32(dir) + u32(dir + 4) > limit)) return;
    }
    let first = count;
    for (let i = 0; i < count; i++) {
        const at = table + i * 40;
        const rva = u32(at + 12);
        const flags = u32(at + 36);
        if (rva >= limit) {
            if (!(flags & WRITE) || !(flags & EXECUTE)) return;
            if (i < first) first = i;
            continue;
        }
        const size = Math.max(u32(at + 8), u32(at + 16));
        if (first !== count || rva + size > limit || (size && rva < u32(opt + 60))) return;
        // Non-executable writable sections are absent from the loader's code ranges.
        // Reject shared pages and instructions that might read across into such data.
        if ((flags & WRITE) && size && kept.some(r =>
            base + rva < align(r.end + 14, 4096) && base + rva + size > Math.floor(r.start / 4096) * 4096)) return;
        // WebWindows also discovers code in sections marked CNT_CODE without MEM_EXECUTE.
        if ((flags & (CODE | EXECUTE)) && !kept.some(r =>
            r.start === base + rva && r.end >= r.start + (u32(at + 8) || u32(at + 16)))) return;
    }
    if (!first || first === count) return;
    const cut = table + first * 40;
    const fileEnd = u32(cut + 20);
    if (u32(cut + 12) !== limit || fileEnd < u32(opt + 60)) return;
    const file = packed.slice(0, fileEnd);
    const header = new DataView(file.buffer);
    header.setUint16(pe + 6, first, true);
    header.setUint32(opt + 56, limit, true);
    file.fill(0, cut, table + count * 40);
    return { file, end, ranges: kept };
}
