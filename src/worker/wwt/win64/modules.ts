import { parsePeExports, parsePeImports, type PeHeaders, readPeHeaders, rvaToFileOffset } from "@bottleship/formats/pe";
import { decodeAnsiString, EmulatorConfig, encodeAnsiString } from "../../core/emulator-config-manager";
import type { Win64Call, Win64Handler } from "./abi";
import type { Win64Machine } from "./machine";
import { PAGE, Win64AccessViolation, type Win64Memory, WRITE } from "./memory";

const INVALID_HANDLE = 6, NOT_ENOUGH_MEMORY = 8, INVALID_PARAMETER = 87, INSUFFICIENT_BUFFER = 122;
const MOD_NOT_FOUND = 126, PROC_NOT_FOUND = 127, NOACCESS = 998;
const SYSTEM = "C:\\Windows\\System32\\";
const EDATA = PAGE;
const GRANULARITY = 0x10000n;
const align = (n: number, unit: number) => Math.ceil(n / unit) * unit;
type Exports = Map<string | number, bigint>;

interface Module {
    name: string;
    path: string;
    refs: number;
    handle: bigint;
    metadata: Uint8Array;
    symbols: Exports;
}

export interface Win64LoadedModule {
    name: string;
    path: string;
    handle: bigint;
    size: number;
    metadataSize: number;
    symbols: ReadonlyMap<string | number, bigint>;
}

function basename(path: string): string {
    return path.slice(Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/")) + 1).toLowerCase();
}

function libraryName(path: string): string {
    const name = basename(path);
    if (!name) return "";
    if (name.endsWith(".")) return name.slice(0, -1);
    return name.includes(".") ? name : name + ".dll";
}

/** A precision-limited string may end at a page boundary without a terminator. */
export function readString(memory: Win64Memory, ptr: bigint, wide: boolean, precision: number | null = null): string | undefined {
    if (!ptr) return;
    if (precision === 0) return "";
    let result = "";
    for (let i = 0; i < (precision ?? 32768); ++i) {
        if (wide) {
            const ch = memory.view(ptr + BigInt(i * 2), 2).getUint16(0, true);
            if (!ch) return result;
            result += String.fromCharCode(ch);
        } else if (!memory.view(ptr + BigInt(i), 1).getUint8(0)) {
            return decodeAnsiString(memory.bytes(ptr, i), 0, i, EmulatorConfig.getInstance().ansiCodePage);
        }
    }
    if (precision !== null) {
        return wide ? result : decodeAnsiString(memory.bytes(ptr, precision), 0, precision, EmulatorConfig.getInstance().ansiCodePage);
    }
}

function imageSymbols(file: Uint8Array, headers: PeHeaders): Exports {
    const symbols: Exports = new Map();
    const dir = headers.dataDirectories[0];
    if (!dir?.rva || dir.size < 40) return symbols;
    const table = rvaToFileOffset(headers, dir.rva);
    if (table === null || table + 40 > file.length) return symbols;
    const v = new DataView(file.buffer, file.byteOffset, file.byteLength);
    const functions = rvaToFileOffset(headers, v.getUint32(table + 28, true));
    if (functions === null) return symbols;
    const first = v.getUint32(table + 16, true), count = v.getUint32(table + 20, true);
    const local = (rva: number) => rva > 0 && rva < headers.sizeOfImage &&
        (rva < dir.rva || rva >= dir.rva + dir.size);
    const exports = parsePeExports(file, headers);
    for (const [name, rva] of exports.addresses) if (local(rva)) symbols.set(name, BigInt(rva));
    for (const ordinal of exports.ordinals.keys()) {
        const slot = ordinal - first;
        if (slot < 0 || slot >= count || functions + slot * 4 + 4 > file.length) continue;
        const rva = v.getUint32(functions + slot * 4, true);
        if (local(rva)) symbols.set(ordinal, BigInt(rva));
    }
    return symbols;
}

// EAT entries are 32-bit RVAs even in PE32+. Keep metadata within reach of the shared WWT thunk range.
function reserveMetadata(memory: Win64Memory, size: number): bigint | undefined {
    const end = BigInt(memory.limit);
    let base = (BigInt(memory.thunkBase) - BigInt(size)) & -GRANULARITY;
    while (base >= GRANULARITY && end - base <= 0xffff_ffffn) {
        if (memory.canMap(base, size)) return memory.allocateAt(base, size);
        base -= GRANULARITY;
    }
}

/** Real export tables on the guest side and GetProcAddress share the same dispatch addresses. */
function createModule(memory: Win64Memory, name: string, available: ReadonlyMap<string | number, bigint>): Module | undefined {
    const symbols = new Map(available);
    const names: string[] = [];
    let last = 0;
    for (const symbol of symbols.keys()) {
        if (typeof symbol === "string") names.push(symbol);
        else if (!Number.isInteger(symbol) || symbol < 0 || symbol > 0xffff) throw new Error("Invalid Win64 export ordinal");
        else last = Math.max(last, symbol);
    }
    // Binary search in the PE name pointer table uses byte order, not locale order.
    names.sort();
    const first = symbols.has(0) ? 0 : 1;
    let ordinal = 1;
    const indices: number[] = [];
    for (const symbol of names) {
        while (symbols.has(ordinal)) ++ordinal;
        if (ordinal > 0xffff) throw new Error("Win64 export ordinal space exhausted");
        symbols.set(ordinal, symbols.get(symbol)!);
        indices.push(ordinal - first);
        last = Math.max(last, ordinal++);
    }
    const count = last + 1 - first;
    const eat = EDATA + 40, namesAt = eat + 4 * count, ordsAt = namesAt + 4 * names.length;
    const strings = ordsAt + 2 * names.length;
    const end = strings + name.length + 1 + names.reduce((n, s) => n + s.length + 1, 0);
    const size = align(end, PAGE);
    const handle = reserveMetadata(memory, size);
    if (handle === undefined) return;
    const metadata = new Uint8Array(size);
    const data = new DataView(metadata.buffer);
    const w16 = (at: number, n: number) => data.setUint16(at, n, true);
    const w32 = (at: number, n: number) => data.setUint32(at, n, true);
    function ascii(at: number, text: string): number {
        for (let i = 0; i < text.length; ++i) metadata[at + i] = text.charCodeAt(i);
        return at + text.length + 1;
    }
    const pe = 0x80, opt = pe + 24, section = opt + 240;
    const textRva = memory.thunkBase - Number(handle);
    const textSize = memory.limit - memory.thunkBase;
    w16(0, 0x5a4d);
    w32(0x3c, pe);
    w32(pe, 0x4550);
    w16(pe + 4, 0x8664);
    w16(pe + 6, 2);
    w16(pe + 20, 240);
    w16(pe + 22, 0x2022);
    w16(opt, 0x20b);
    w32(opt + 8, size - EDATA);
    w32(opt + 20, textRva);
    data.setBigUint64(opt + 24, handle, true);
    w32(opt + 32, PAGE);
    w32(opt + 36, 0x200);
    w16(opt + 40, 6);
    w16(opt + 48, 6);
    w32(opt + 56, textRva + textSize);
    w32(opt + 60, 0x200);
    w16(opt + 68, 3);
    w16(opt + 70, 0x100);
    w32(opt + 108, 16);
    w32(opt + 112, EDATA);
    w32(opt + 116, end - EDATA);
    ascii(section, ".edata");
    w32(section + 8, end - EDATA);
    w32(section + 12, EDATA);
    w32(section + 16, size - EDATA);
    w32(section + 20, EDATA);
    w32(section + 36, 0x40000040);
    // The kernel intercepts the shared virtual .text section. It needs no machine-code bytes.
    ascii(section + 40, ".text");
    w32(section + 48, textSize);
    w32(section + 52, textRva);
    w32(section + 76, 0x60000020);
    w32(EDATA + 12, strings);
    w32(EDATA + 16, first);
    w32(EDATA + 20, count);
    w32(EDATA + 24, names.length);
    w32(EDATA + 28, eat);
    w32(EDATA + 32, namesAt);
    w32(EDATA + 36, ordsAt);
    for (const [key, address] of symbols) {
        if (typeof key === "number") w32(eat + 4 * (key - first), Number(address - handle));
    }
    let offset = ascii(strings, name);
    for (let i = 0; i < names.length; ++i) {
        w32(namesAt + 4 * i, offset);
        w16(ordsAt + 2 * i, indices[i]);
        offset = ascii(offset, names[i]);
    }
    return { handle, name, path: SYSTEM + name, symbols, metadata, refs: 0 };
}

/** Install after registering HLE exports and before binding the executable's IAT and running TLS callbacks. */
export function installWin64Modules(machine: Win64Machine, image: Uint8Array, path: string) {
    const missing = new Set<string>();
    const resolved = new Set<string>();
    const { memory, imports } = machine;
    const exePath = path.replaceAll("/", "\\");
    const exeName = basename(exePath);
    const headers = readPeHeaders(image);
    if (!headers?.is64 || headers.machine !== 0x8664) throw new Error("Expected AMD64 PE32+ executable");
    const mainExports = imageSymbols(image, headers);
    const startup = new Set(["kernel32.dll"]);
    for (const desc of parsePeImports(image, headers).dlls) if (!desc.delayLoad) startup.add(libraryName(desc.dll));
    const byName = new Map<string, Module>();
    const active = new Map<bigint, Module>();

    function fail(c: Win64Call, error: number): number {
        memory.set32(c.teb + 0x68n, error);
        return 0;
    }
    function main(c: Win64Call): bigint {
        return memory.u64(memory.u64(c.teb + 0x60n) + 0x10n);
    }
    function kernel(name: string, handler: Win64Handler): void {
        imports.define("kernel32.dll", name, c => {
            try {
                return handler(c);
            } catch (error) {
                if (!(error instanceof Win64AccessViolation)) throw error;
                return fail(c, NOACCESS);
            }
        });
    }
    function publish(module: Module): void {
        memory.bytes(module.handle, module.metadata.length, WRITE).set(module.metadata);
        active.set(module.handle, module);
    }
    function materialize(name: string): Module | undefined {
        let module = byName.get(name);
        if (!module) {
            const exports = imports.exportsOf(name);
            if (!exports) return;
            module = createModule(memory, name, exports);
            if (!module) return;
            byName.set(name, module);
            if (startup.has(name)) {
                module.refs = 1;
                publish(module);
            }
        }
        return module;
    }
    function find(c: Win64Call, wide: boolean, load: boolean): bigint | number {
        if (!c.arg(0)) return load ? fail(c, INVALID_PARAMETER) : main(c);
        const requested = readString(memory, c.arg(0), wide);
        if (!requested) return fail(c, MOD_NOT_FOUND);
        const name = libraryName(requested);
        if (name === exeName) return main(c);
        // Lazy publication avoids occupying the image's preferred VA before the loader chooses a base.
        if (!load && !startup.has(name) && !byName.has(name)) return fail(c, MOD_NOT_FOUND);
        const module = materialize(name);
        if (!module) {
            if (imports.hasModule(name)) return fail(c, NOT_ENOUGH_MEMORY);
            if (missing.size < 128) missing.add(name);
            return fail(c, MOD_NOT_FOUND);
        }
        if (load) {
            if (!module.refs) publish(module);
            ++module.refs;
        }
        return module.refs ? module.handle : fail(c, MOD_NOT_FOUND);
    }
    function filename(c: Win64Call, wide: boolean): number {
        const handle = c.arg(0), buffer = c.arg(1), capacity = c.u32(2);
        const value = !handle || handle === main(c) ? exePath : active.get(handle)?.path;
        if (value === undefined) return fail(c, INVALID_HANDLE);
        if (!capacity) return fail(c, INSUFFICIENT_BUFFER);
        const ansi = wide ? undefined : encodeAnsiString(value, EmulatorConfig.getInstance().ansiCodePage);
        const length = ansi?.length ?? value.length;
        const count = Math.min(capacity - 1, length);
        if (ansi) {
            const dest = memory.bytes(buffer, count + 1, WRITE);
            dest.set(ansi.subarray(0, count));
            dest[count] = 0;
        } else {
            const dest = memory.view(buffer, (count + 1) * 2, WRITE);
            for (let i = 0; i < count; ++i) dest.setUint16(i * 2, value.charCodeAt(i), true);
            dest.setUint16(count * 2, 0, true);
        }
        if (length < capacity) return length;
        memory.set32(c.teb + 0x68n, INSUFFICIENT_BUFFER);
        return capacity;
    }
    for (const wide of [false, true]) {
        const suffix = wide ? "W" : "A";
        kernel("LoadLibrary" + suffix, c => find(c, wide, true));
        kernel("GetModuleHandle" + suffix, c => find(c, wide, false));
        kernel("GetModuleFileName" + suffix, c => filename(c, wide));
    }
    kernel("GetProcAddress", c => {
        const handle = c.arg(0), ptr = c.arg(1);
        const module = active.get(handle);
        if (!module && handle !== main(c)) return fail(c, MOD_NOT_FOUND);
        const symbol = ptr <= 0xffffn ? Number(ptr) : readString(memory, ptr, false);
        if (symbol === undefined) return fail(c, PROC_NOT_FOUND);
        if (module) {
            const entry = module.symbols.get(symbol);
            if (entry && resolved.size < 512) resolved.add(module.name + "!" + symbol);
            if (!entry && missing.size < 128) missing.add(module.name + "!" + symbol);
            return entry ?? fail(c, PROC_NOT_FOUND);
        }
        const rva = mainExports.get(symbol);
        return rva === undefined ? fail(c, PROC_NOT_FOUND) : handle + rva;
    });
    kernel("FreeLibrary", c => {
        const handle = c.arg(0);
        if (handle === main(c)) return 1;
        const module = active.get(handle);
        if (!module) return fail(c, INVALID_HANDLE);
        if (module.name === "kernel32.dll" && module.refs === 1) return 1;
        if (--module.refs === 0) {
            active.delete(handle);
            // Keep one reusable reservation per known HLE DLL, even across repeated unload/load cycles.
            memory.bytes(handle, module.metadata.length, WRITE).fill(0);
        }
        return 1;
    });
    return {
        loaded(): Win64LoadedModule[] {
            for (const name of startup) {
                if (imports.hasModule(name) && !materialize(name)) throw new RangeError("Win64 module address space exhausted");
            }
            return Array.from(active.values(), ({ name, path, handle, symbols, metadata }) => ({
                name, path, handle, symbols, metadataSize: metadata.length, size: memory.limit - Number(handle),
            }));
        },
        unresolved: () => Array.from(missing),
        resolved: () => Array.from(resolved),
        snapshot: () => [
            ...[...active.values()].map(({ name, path, handle, refs, metadata }) =>
                ({ name, path, handle: "0x" + handle.toString(16), refs, metadataSize: metadata.length })),
            ...[...startup].filter(name => !byName.has(name) && imports.hasModule(name))
                .map(name => ({ name, path: SYSTEM + name, handle: null, refs: 1, metadataSize: 0 })),
        ],
    };
}
