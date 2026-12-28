import { readPeHeaders, readPeSymbolName, type PeHeaders } from "@bottleship/formats/pe";

const PAGE = 4096;
const MAX_ADDRESS = (1n << 64n) - 1n;
const ORDINAL = 1n << 63n;
const DEFAULT_MAX_IMAGE_BYTES = 256 * 1024 * 1024;
const RELOCS_STRIPPED = 0x0001;
const EXECUTABLE_IMAGE = 0x0002;
const BASERELOC = 5;
const IMPORT = 1;
const READ = 0x40000000;
const WRITE = 0x80000000;
const EXECUTE = 0x20000000;

/** Only RVAs and byte counts travel as numbers. Windows VAs and SIZE_T are unsigned 64-bit values. */
export interface Pe64Headers extends Omit<PeHeaders, "imageBase"> {
    preferredBase: bigint;
    sizeOfHeaders: number;
    sizeOfStackReserve: bigint;
    sizeOfStackCommit: bigint;
    sectionAlignment: number;
    fileAlignment: number;
}

export interface Pe64Import {
    dll: string;
    symbol: string | number;
    iatRva: number;
}

export interface Pe64Region {
    rva: number;
    size: number;
    read: boolean;
    write: boolean;
    execute: boolean;
}

/** A private staging buffer. Publishing code and invalidating translations belong to the guest memory owner. */
export interface MappedPe64 {
    image: Uint8Array<ArrayBuffer>;
    baseAddress: bigint;
    entryPoint: bigint;
    headers: Pe64Headers;
    regions: Pe64Region[];
    imports: Pe64Import[];
}

export type Pe64ImportResolver = (dll: string, symbol: string | number) => bigint | undefined;

export interface Pe64MapOptions {
    baseAddress?: bigint;
    maxImageBytes?: number;
    resolveImport?: Pe64ImportResolver;
}

function invalid(message: string): never {
    throw new Error(`Invalid AMD64 PE32+ image: ${message}`);
}

function align(n: number, unit: number): number {
    return Math.ceil(n / unit) * unit;
}

function checkBase(base: bigint, size: number): void {
    if (base < 0n || base % 0x10000n || base + BigInt(size) - 1n > MAX_ADDRESS) invalid("image base or address range");
}

export function parsePe64(file: Uint8Array): Pe64Headers {
    const pe = readPeHeaders(file);
    if (!pe?.is64 || pe.machine !== 0x8664 || !(pe.characteristics & EXECUTABLE_IMAGE)) invalid("expected an AMD64 executable or DLL");
    const v = new DataView(file.buffer, file.byteOffset, file.byteLength);
    const count = v.getUint16(pe.peOff + 6, true);
    const optional = pe.peOff + 24;
    const optionalSize = v.getUint16(pe.peOff + 20, true);
    const directories = v.getUint32(optional + 108, true);
    if (pe.peOff < 64 || !count || count > 96 || count !== pe.sections.length ||
        optionalSize < 112 + directories * 8) invalid("incomplete section table or optional header");

    const preferredBase = v.getBigUint64(optional + 24, true);
    const sectionAlignment = v.getUint32(optional + 32, true);
    const fileAlignment = v.getUint32(optional + 36, true);
    const sizeOfHeaders = v.getUint32(optional + 60, true);
    if (!fileAlignment || fileAlignment > 0x10000 || (fileAlignment & (fileAlignment - 1)) ||
        sectionAlignment < fileAlignment || (sectionAlignment & (sectionAlignment - 1)) ||
        (sectionAlignment < PAGE ? sectionAlignment !== fileAlignment : fileAlignment < 512)) invalid("alignment");
    if (sizeOfHeaders < optional + optionalSize + count * 40 || sizeOfHeaders > file.byteLength ||
        sizeOfHeaders > pe.sizeOfImage || sizeOfHeaders % fileAlignment ||
        pe.sizeOfImage % sectionAlignment || pe.entryPointRva >= pe.sizeOfImage) invalid("header size, image size or entry point");
    checkBase(preferredBase, pe.sizeOfImage);

    let end = sizeOfHeaders;
    for (const { name, virtualAddress, virtualSize, rawSize, rawPointer } of pe.sections) {
        const span = Math.max(virtualSize, rawSize);
        if (!span) continue;
        if (virtualAddress % sectionAlignment || virtualAddress < end || virtualAddress + span > pe.sizeOfImage) {
            invalid(`section ${name} overlaps or extends outside the image`);
        }
        if (rawSize && (rawPointer < sizeOfHeaders || rawPointer % fileAlignment ||
            rawPointer + rawSize > file.byteLength || (sectionAlignment < PAGE && rawPointer !== virtualAddress))) {
            invalid(`section ${name} has an invalid raw range`);
        }
        end = virtualAddress + span;
    }
    // The shared file reader also caters to inventory tools, whose numeric ImageBase can lose high bits.
    const { imageBase: _numericBase, ...common } = pe;
    return {
        ...common, preferredBase, sizeOfHeaders, sectionAlignment, fileAlignment,
        sizeOfStackReserve: v.getBigUint64(optional + 72, true),
        sizeOfStackCommit: v.getBigUint64(optional + 80, true),
    };
}

/** Sub-page sections share a page's permissions. Preserve holes as explicit no-access spans. */
function imageRegions(h: Pe64Headers): Pe64Region[] {
    const pages = new Uint8Array(Math.ceil(h.sizeOfImage / PAGE));
    pages.fill(READ >>> 29, 0, Math.ceil(h.sizeOfHeaders / PAGE));
    for (const s of h.sections) {
        const end = s.virtualAddress + Math.max(s.virtualSize, s.rawSize);
        for (let i = Math.floor(s.virtualAddress / PAGE); i * PAGE < end; i++) {
            pages[i] |= s.characteristics >>> 29;
        }
    }
    const regions: Pe64Region[] = [];
    for (let start = 0; start < pages.length;) {
        let end = start + 1;
        while (end < pages.length && pages[end] === pages[start]) end++;
        const flags = pages[start] << 29;
        regions.push({
            rva: start * PAGE, size: Math.min(end * PAGE, h.sizeOfImage) - start * PAGE,
            read: !!(flags & READ), write: !!(flags & WRITE), execute: !!(flags & EXECUTE),
        });
        start = end;
    }
    return regions;
}

function directory(h: Pe64Headers, index: number) {
    const d = h.dataDirectories[index];
    if (!d || (!d.rva && !d.size)) return undefined;
    if (!d.rva || !d.size || d.rva + d.size > h.sizeOfImage) invalid(`directory ${index} range`);
    return d;
}

function relocate(v: DataView, h: Pe64Headers, delta: bigint): void {
    if (!delta) return;
    if (h.characteristics & RELOCS_STRIPPED) invalid("relocations stripped for nonpreferred base");
    const d = directory(h, BASERELOC);
    // An entirely RIP-relative image can have no fixups even when the linker allows rebasing.
    if (!d) return;
    const end = d.rva + d.size;
    const fixed = new Set<number>();
    for (let at = d.rva; at < end;) {
        if (at % 4 || at + 8 > end) invalid("truncated or unaligned relocation block");
        const page = v.getUint32(at, true);
        const size = v.getUint32(at + 4, true);
        if (page % PAGE || page >= h.sizeOfImage || size < 8 || size % 2 || at + size > end) invalid("relocation block range");
        for (let i = at + 8; i < at + size; i += 2) {
            const entry = v.getUint16(i, true);
            const kind = entry >>> 12;
            if (!kind) continue; // IMAGE_REL_BASED_ABSOLUTE padding
            if (kind !== 10) invalid(`unsupported relocation type ${kind}`);
            const rva = page + (entry & 0xfff);
            if (rva + 8 > h.sizeOfImage || (rva < end && rva + 8 > d.rva)) invalid("DIR64 target range");
            if (fixed.has(rva)) continue;
            fixed.add(rva);
            v.setBigUint64(rva, v.getBigUint64(rva, true) + delta, true);
        }
        at += size;
    }
}

function readImports(image: Uint8Array, h: Pe64Headers): Pe64Import[] {
    const imports: Pe64Import[] = [];
    const d = directory(h, IMPORT);
    if (!d) return imports;
    const v = new DataView(image.buffer, image.byteOffset, image.byteLength);
    const slots = new Set<number>();
    for (let at = d.rva; at + 20 <= d.rva + d.size; at += 20) {
        const original = v.getUint32(at, true);
        const name = v.getUint32(at + 12, true);
        const first = v.getUint32(at + 16, true);
        if (!original && !name && !first && !v.getUint32(at + 4, true) && !v.getUint32(at + 8, true)) return imports;
        const dll = name && readPeSymbolName(image, name);
        if (!dll || !first) invalid("import descriptor");
        // Some linkers use FirstThunk for both tables. Gather every symbol before writing the IAT.
        for (let lookup = original || first, iatRva = first; ; lookup += 8, iatRva += 8) {
            if (lookup + 8 > image.length || iatRva + 8 > image.length) invalid("import thunk range");
            const thunk = v.getBigUint64(lookup, true);
            if (!thunk) break;
            if (slots.has(iatRva)) invalid("overlapping import tables");
            slots.add(iatRva);
            if (thunk & ORDINAL) {
                if (thunk > ORDINAL + 0xffffn) invalid("reserved import ordinal bits");
                imports.push({ dll, symbol: Number(thunk & 0xffffn), iatRva });
            } else {
                if (thunk > 0x7fffffffn) invalid("reserved import name RVA bits");
                const symbol = readPeSymbolName(image, Number(thunk) + 2);
                if (!symbol) invalid("import name");
                imports.push({ dll, symbol, iatRva });
            }
        }
    }
    return invalid("unterminated import directory");
}

export function bindPe64Imports(mapped: MappedPe64, resolve: Pe64ImportResolver): void {
    // A failed lookup must leave even an in-place ILT available for retry.
    const targets = mapped.imports.map(({ dll, symbol }) => {
        const address = resolve(dll, symbol);
        if (typeof address !== "bigint" || address <= 0n || address > MAX_ADDRESS) {
            throw new Error(`Unresolved PE32+ import ${dll}!${symbol}`);
        }
        return address;
    });
    const v = new DataView(mapped.image.buffer, mapped.image.byteOffset, mapped.image.byteLength);
    mapped.imports.forEach(({ iatRva }, i) => v.setBigUint64(iatRva, targets[i], true));
}

export function mapPe64(file: Uint8Array, options: Pe64MapOptions = {}): MappedPe64 {
    const headers = parsePe64(file);
    const baseAddress = options.baseAddress ?? headers.preferredBase;
    checkBase(baseAddress, headers.sizeOfImage);
    const max = options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
    if (!Number.isSafeInteger(max) || headers.sizeOfImage > max) invalid("image exceeds staging limit");
    const image = new Uint8Array(headers.sizeOfImage);
    image.set(file.subarray(0, headers.sizeOfHeaders));
    for (const s of headers.sections) {
        if (s.rawSize) image.set(file.subarray(s.rawPointer, s.rawPointer + s.rawSize), s.virtualAddress);
    }
    relocate(new DataView(image.buffer), headers, baseAddress - headers.preferredBase);
    const mapped = {
        image, baseAddress, headers,
        entryPoint: headers.entryPointRva ? baseAddress + BigInt(headers.entryPointRva) : 0n,
        regions: imageRegions(headers),
        imports: readImports(image, headers),
    };
    if (options.resolveImport) bindPe64Imports(mapped, options.resolveImport);
    return mapped;
}

/** File layout for WWT only. The guest keeps its original ImageBase, directories and section headers. */
export function packMappedPe64({ image, baseAddress, headers: h }: MappedPe64): Uint8Array<ArrayBuffer> {
    const file = image.slice();
    const v = new DataView(file.buffer);
    const opt = h.peOff + 24;
    v.setBigUint64(opt + 24, baseAddress, true);
    v.setUint32(opt + 64, 0, true);
    // A linked FirstThunk may no longer be a name table. The on-disk certificate is not mapped.
    for (const index of [IMPORT, 4, 11]) {
        if (index < h.dataDirectories.length) v.setBigUint64(opt + 112 + index * 8, 0n, true);
    }
    const table = opt + v.getUint16(h.peOff + 20, true);
    h.sections.forEach((s, i) => {
        const span = align(Math.max(s.virtualSize, s.rawSize), h.fileAlignment);
        v.setUint32(table + i * 40 + 16, span, true);
        v.setUint32(table + i * 40 + 20, span ? s.virtualAddress : 0, true);
    });
    return file;
}
