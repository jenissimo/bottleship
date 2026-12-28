import { parsePeExports } from "@bottleship/formats/pe";
import { decodeAnsiString, EmulatorConfig, encodeAnsiString } from "../../core/emulator-config-manager";
import type { Win64Call, Win64Handler, Win64Result } from "./abi";
import type { Win64Machine } from "./machine";
import { EXECUTE, Win64AccessViolation, WRITE } from "./memory";
import { readString, type Win64LoadedModule } from "./modules";
import { parsePe64, type Pe64Headers } from "./pe64";
import { Unwinder } from "./unwind";

const INVALID_HANDLE = 6, NO_MEMORY = 8, BAD_FORMAT = 11, INVALID_PARAMETER = 87;
const INVALID_ADDRESS = 487, NOACCESS = 998, NOT_FOUND = 1168;
const AMD64 = 0x8664;
const MAX_NAME = 4096;
const libs = ["imagehlp.dll", "dbghelp.dll"];
const COFF_SYMBOL = 18;
const CURRENT_PROCESS = 0xffff_ffff_ffff_ffffn;

interface SymbolEntry {
    rva: number;
    name: string;
    size: number;
    flags: number;
}

interface Line {
    rva: number;
    file: string;
    line: number;
    end: number;
}

interface Image {
    base: bigint;
    path: string;
    size: number;
    metadataSize: number;
    entries: SymbolEntry[];
    thunks?: Set<bigint>;
    lines: Line[];
    kind: number;
    timestamp: number;
    checksum: number;
}

function nearest<T extends { rva: number }>(list: T[], rva: number): T | undefined {
    let lo = 0, hi = list.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (list[mid].rva <= rva) lo = mid + 1;
        else hi = mid;
    }
    return list[lo - 1];
}

function mainImage(file: Uint8Array, headers: Pe64Headers, path: string): Image {
    const { peOff, sizeOfImage } = headers;
    const data = new DataView(file.buffer, file.byteOffset, file.byteLength);
    const result: Image = {
        base: 0n, path: path.replaceAll("/", "\\"), size: sizeOfImage, metadataSize: sizeOfImage,
        entries: [], lines: [], kind: 0, timestamp: data.getUint32(peOff + 8, true),
        checksum: data.getUint32(peOff + 24 + 64, true),
    };
    const dir = headers.dataDirectories[0];
    for (const [name, rva] of parsePeExports(file).addresses) {
        if (rva && rva < sizeOfImage && !(dir && rva >= dir.rva && rva < dir.rva + dir.size)) {
            result.entries.push({ name, rva, size: 0, flags: 0x200 });
            result.kind = 4; // SymExport
        }
    }
    readCoff(file, headers, result);
    result.entries.sort((a, b) => a.rva - b.rva);
    result.lines.sort((a, b) => a.rva - b.rva);
    return result;
}

function readCoff(file: Uint8Array, headers: Pe64Headers, result: Image): void {
    const data = new DataView(file.buffer, file.byteOffset, file.byteLength);
    const { peOff, sections } = headers;
    const start = data.getUint32(peOff + 12, true), count = data.getUint32(peOff + 16, true);
    const strings = start + count * COFF_SYMBOL;
    if (!start || !count || count > 1_000_000 || strings + 4 > file.length) return;
    const length = data.getUint32(strings, true);
    if (strings + length > file.length) return;
    const nameAt = (at: number, size: number) => {
        let n = 0;
        while (n < size && n < MAX_NAME && file[at + n]) ++n;
        return decodeAnsiString(file, at, n, EmulatorConfig.getInstance().ansiCodePage);
    };
    let source = "";
    const functions = new Map<number, { file: string; first: number; end: number }>();
    for (let n = 0; n < count;) {
        const at = start + n * COFF_SYMBOL, aux = file[at + 17], index = n;
        n += 1 + aux;
        if (n > count) return;
        const storage = file[at + 16];
        if (storage === 103 && aux) { // IMAGE_SYM_CLASS_FILE
            source = nameAt(at + COFF_SYMBOL, aux * COFF_SYMBOL);
            continue;
        }
        const section = sections[data.getInt16(at + 12, true) - 1];
        if (!section || storage !== 2 && storage !== 3) continue;
        const offset = data.getUint32(at, true) ? 0 : data.getUint32(at + 4, true);
        const name = !offset ? nameAt(at, 8) : offset >= 4 && offset < length ? nameAt(strings + offset, length - offset) : "";
        if (!name || name.startsWith(".")) continue;
        const rva = section.virtualAddress + data.getUint32(at + 8, true);
        const end = section.virtualAddress + Math.max(section.virtualSize, section.rawSize);
        if (rva >= end) continue;
        const fn = (data.getUint16(at + 14, true) & 0x30) === 0x20;
        const size = fn && aux ? data.getUint32(at + COFF_SYMBOL + 4, true) : 0;
        if (rva + size > end) continue;
        result.entries.push({ name, rva, size, flags: fn ? 0x800 : 0 });
        result.kind = 1; // SymCoff
        if (fn && source) {
            const bf = aux && data.getUint32(at + COFF_SYMBOL, true);
            const first = bf && bf + 1 < count ? data.getUint16(start + (bf + 1) * COFF_SYMBOL + 4, true) : 0;
            functions.set(index, { file: source, first, end: size ? rva + size : end });
        }
    }
    if (!functions.size) return;
    const table = peOff + 24 + data.getUint16(peOff + 20, true);
    for (let i = 0; i < sections.length; ++i) {
        const section = table + i * 40;
        const lines = data.getUint32(section + 28, true), count = data.getUint16(section + 34, true);
        if (!lines || lines + count * 6 > file.length) continue;
        let fn: ReturnType<typeof functions.get>;
        for (let at = lines; at < lines + count * 6; at += 6) {
            const value = data.getUint32(at, true), line = data.getUint16(at + 4, true);
            if (!line) fn = functions.get(value);
            else if (fn && value >= sections[i].virtualAddress && value < fn.end) {
                result.lines.push({ file: fn.file, rva: value, line: fn.first + line, end: fn.end });
            }
        }
    }
}

function dllImage(module: Win64LoadedModule): Image {
    const { handle: base, path, size, metadataSize, symbols } = module;
    const entries: SymbolEntry[] = [];
    for (const [name, addr] of symbols) if (typeof name === "string") {
        entries.push({ name, rva: Number(addr - base), size: 16, flags: 0x200 });
    }
    entries.sort((a, b) => a.rva - b.rva);
    return { base, path, size, metadataSize, entries, thunks: new Set(symbols.values()), lines: [],
        kind: entries.length ? 4 : 0, timestamp: 0, checksum: 0 };
}

function findImage(images: Image[], addr: bigint): Image | undefined {
    for (const image of images) {
        const rva = Number(addr - image.base);
        if (rva < 0 || rva >= image.size) continue;
        if (rva < image.metadataSize) return image;
        // The synthetic PE images share a thunk range. Only the owner of this export contains the address.
        if (image.thunks?.has(addr & ~15n)) return image;
    }
}

class StackRead {
    constructor(readonly at: bigint, readonly size: number) {}
}

export function installWin64Imagehlp(machine: Win64Machine, file: Uint8Array, path: string,
    loaded: () => Win64LoadedModule[] = () => []) {
    const { memory: m, imports } = machine;
    const headers = parsePe64(file);
    const exe = mainImage(file, headers, path);
    const sessions = new Map<bigint, Image[]>();
    const sources = new Map<string, bigint>();

    function images(c: Win64Call): Image[] {
        exe.base = m.u64(m.u64(c.teb + 0x60n) + 0x10n);
        return [exe, ...loaded().map(dllImage)];
    }
    function fail(c: Win64Call, code: number): number {
        m.set32(c.teb + 0x68n, code);
        return 0;
    }
    function protect(c: Win64Call, body: () => Win64Result): Win64Result {
        try {
            return body();
        } catch (e) {
            if (e instanceof Win64AccessViolation) return fail(c, NOACCESS);
            if (e instanceof RangeError) return fail(c, NO_MEMORY);
            throw e;
        }
    }
    function api(name: string, f: Win64Handler): void {
        for (const dll of libs) imports.define(dll, name, c => protect(c, () => f(c)));
    }
    function text(ptr: bigint, size: number, value: string): void {
        const data = encodeAnsiString(value, EmulatorConfig.getInstance().ansiCodePage);
        const n = Math.min(size - 1, data.length);
        const bytes = m.bytes(ptr, n + 1, WRITE);
        bytes.set(data.subarray(0, n));
        bytes[n] = 0;
    }
    function lookup(c: Win64Call) {
        const images = sessions.get(c.arg(0));
        const image = images && findImage(images, c.arg(1));
        if (!image) fail(c, images ? INVALID_ADDRESS : INVALID_HANDLE);
        return image;
    }
    function validProcess(c: Win64Call, handle: bigint) {
        return handle === CURRENT_PROCESS || handle === BigInt(m.u32(c.teb + 0x40n));
    }

    api("SymInitialize", c => {
        const handle = c.arg(0);
        if (!handle || c.u32(2) && !validProcess(c, handle)) return fail(c, INVALID_HANDLE);
        if (c.arg(1) && readString(m, c.arg(1), false) === undefined) return fail(c, INVALID_PARAMETER);
        if (sessions.has(handle)) return fail(c, INVALID_PARAMETER);
        sessions.set(handle, c.u32(2) ? images(c) : []);
        return 1;
    });
    api("SymCleanup", c => {
        if (!sessions.delete(c.arg(0))) return fail(c, INVALID_HANDLE);
        if (!sessions.size) {
            for (const ptr of sources.values()) m.free(ptr);
            sources.clear();
        }
        return 1;
    });
    api("EnumerateLoadedModules64", c => {
        const proc = c.arg(0), callback = c.arg(1), context = c.arg(2);
        if (!validProcess(c, proc)) return fail(c, INVALID_HANDLE);
        if (!m.valid(callback, 1, EXECUTE)) return fail(c, INVALID_PARAMETER);
        const list = images(c);
        const name = m.allocate(MAX_NAME);
        let i = 0;
        function next(result: bigint): Win64Result {
            if (!Number(BigInt.asUintN(32, result)) || i >= list.length) {
                m.free(name);
                return 1;
            }
            const image = list[i++];
            text(name, MAX_NAME, image.path);
            return { address: callback, args: [name, image.base, BigInt(image.size), context], complete: next };
        }
        return next(1n);
    });
    api("SymGetModuleBase64", c => lookup(c)?.base ?? 0n);
    api("SymFunctionTableAccess64", c => {
        const image = lookup(c);
        if (!image || image !== exe) return 0n;
        try {
            return new Unwinder(m, c, headers, image.base).lookupEntry(Number(c.arg(1) - image.base)) ?? 0n;
        } catch {
            return fail(c, BAD_FORMAT);
        }
    });
    api("SymGetModuleInfo64", c => {
        const image = lookup(c);
        if (!image) return 0;
        const ptr = c.arg(2), size = m.u32(ptr);
        if (![584, 1664, 1672, 1680].includes(size)) return fail(c, INVALID_PARAMETER);
        m.bytes(ptr, size, WRITE).fill(0);
        m.set32(ptr, size);
        m.set64(ptr + 8n, image.base);
        m.set32(ptr + 16n, image.size);
        m.set32(ptr + 20n, image.timestamp);
        m.set32(ptr + 24n, image.checksum);
        m.set32(ptr + 28n, image.entries.length);
        m.set32(ptr + 32n, image.kind);
        text(ptr + 36n, 32, image.path.split("\\").pop()!.replace(/\.[^.]*$/, ""));
        text(ptr + 68n, 256, image.path);
        text(ptr + 324n, 256, image.path);
        if (size >= 1664) {
            m.set32(ptr + 1652n, Number(!!image.lines.length));
            m.set32(ptr + 1656n, Number(image.kind === 1));
        }
        if (size >= 1672) m.set32(ptr + 1668n, Number(!!image.entries.length));
        if (size >= 1680) m.set32(ptr + 1672n, AMD64);
        return 1;
    });
    api("SymGetSymFromAddr64", c => {
        const image = lookup(c);
        if (!image) return 0;
        const ptr = c.arg(3), displacement = c.arg(2);
        const rva = Number(c.arg(1) - image.base), entry = nearest(image.entries, rva);
        if (!entry || entry.size && rva >= entry.rva + entry.size) return fail(c, NOT_FOUND);
        const capacity = m.u32(ptr + 24n);
        if (m.u32(ptr) !== 32 || !capacity) return fail(c, INVALID_PARAMETER);
        if (!m.valid(ptr, Math.max(32, 28 + capacity), WRITE) || displacement && !m.valid(displacement, 8, WRITE)) {
            return fail(c, NOACCESS);
        }
        m.set64(ptr + 8n, image.base + BigInt(entry.rva));
        m.set32(ptr + 16n, entry.size);
        m.set32(ptr + 20n, entry.flags);
        text(ptr + 28n, capacity, entry.name);
        if (displacement) m.set64(displacement, BigInt(rva - entry.rva));
        return 1;
    });
    api("SymGetLineFromAddr64", c => {
        const image = lookup(c);
        if (!image) return 0;
        const ptr = c.arg(3), displacement = c.arg(2);
        if (m.u32(ptr) !== 40) return fail(c, INVALID_PARAMETER);
        const rva = Number(c.arg(1) - image.base), line = nearest(image.lines, rva);
        if (!line || rva >= line.end) return fail(c, NOT_FOUND);
        if (!m.valid(ptr, 40, WRITE) || !m.valid(displacement, 4, WRITE)) return fail(c, NOACCESS);
        let name = sources.get(line.file);
        if (!name) {
            name = m.allocate(MAX_NAME);
            text(name, MAX_NAME, line.file);
            sources.set(line.file, name);
        }
        const addr = image.base + BigInt(line.rva);
        m.set64(ptr + 8n, addr);
        m.set32(ptr + 16n, line.line);
        m.set64(ptr + 24n, name);
        m.set64(ptr + 32n, addr);
        m.set32(displacement, rva - line.rva);
        return 1;
    });
    api("StackWalk64", c => {
        const proc = c.arg(1), frame = c.arg(3), ctx = c.arg(4);
        const read = c.arg(5), table = c.arg(6), module = c.arg(7);
        if (c.u32(0) !== AMD64 || !proc || !c.arg(2) || !ctx || !frame) return fail(c, INVALID_PARAMETER);
        if (!read && !validProcess(c, proc)) return fail(c, INVALID_HANDLE);
        if (!m.valid(frame, 152, WRITE) || !m.valid(ctx, 256, WRITE)) return fail(c, NOACCESS);
        if ([12n, 44n, 60n].some(off => m.u32(frame + off) !== 3)) return fail(c, INVALID_PARAMETER);
        const virtual = m.u32(frame + 124n);
        const pc = m.u64(frame + (virtual ? 16n : 0n));
        if (!pc || pc === machine.stop) return 0;
        const base = m.u64(m.u64(c.teb + 0x60n) + 0x10n);
        const regs = Array.from({ length: 16 }, (_, i) => m.u64(ctx + 120n + BigInt(i * 8)));
        if (!virtual) {
            regs[4] = m.u64(frame + 48n);
            regs[5] = m.u64(frame + 32n);
        }
        const input = { reg: (index: number) => regs[index], rsp: regs[4], teb: c.teb };
        const callback = (address: bigint, args: bigint[], complete: (ret: bigint) => Win64Result): Win64Result => {
            if (!m.valid(address, 1, EXECUTE)) return fail(c, INVALID_PARAMETER);
            return { address, args, complete: value => protect(c, () => complete(value)) };
        };
        const reads = new Map<string, DataView>();
        function readStack(at: bigint, size: number): DataView {
            const bytes = reads.get(at + "/" + size);
            if (!bytes) throw new StackRead(at, size);
            return bytes;
        }
        // A guest callback can redirect the read or decline it. Resume from the original
        // CONTEXT with just the returned bytes cached, never by running guest code recursively.
        function walk(entry?: bigint): Win64Result {
            try {
                const state = new Unwinder(m, input, headers, base, read ? readStack : undefined);
                if (!state.executable(pc)) return 0;
                entry ??= state.lookupEntry(Number(pc - base)) ?? 0n;
                const ret = state.caller(pc, entry);
                if (state.rsp <= input.rsp) return 0;
                m.set64(frame, pc);
                m.set64(frame + 16n, ret === machine.stop ? 0n : ret);
                m.set32(frame + 28n, 3);
                m.set64(frame + 32n, regs[5] || input.rsp);
                m.set64(frame + 48n, input.rsp);
                m.set64(frame + 80n, entry);
                m.set32(frame + 120n, 0);
                m.set32(frame + 124n, 1);
                for (let i = 0; i < 16; ++i) m.set64(ctx + 120n + BigInt(i * 8), state.reg(i));
                m.set64(ctx + 248n, ret);
                return 1;
            } catch (e) {
                if (!(e instanceof StackRead)) return fail(c, e instanceof Win64AccessViolation ? NOACCESS : BAD_FORMAT);
                if (reads.size >= 256 || !m.valid(read, 1, EXECUTE)) return fail(c, INVALID_PARAMETER);
                const buffer = m.allocate(e.size + 8), bytesRead = buffer + BigInt(e.size);
                return callback(read, [proc, e.at, buffer, BigInt(e.size), bytesRead], ok => {
                    try {
                        if (!BigInt.asUintN(32, ok) || m.u32(bytesRead) !== e.size) return fail(c, NOACCESS);
                        const copy = m.bytes(buffer, e.size).slice();
                        reads.set(e.at + "/" + e.size, new DataView(copy.buffer));
                    } finally {
                        m.free(buffer);
                    }
                    return walk(entry);
                });
            }
        }
        function fromBase(value: bigint): Win64Result {
            if (value !== base) return fail(c, INVALID_ADDRESS);
            if (!table) return walk();
            if (libs.some(dll => imports.resolve(dll, "SymFunctionTableAccess64") === table)) {
                if (findImage(sessions.get(proc) ?? [], pc) !== exe) return fail(c, INVALID_ADDRESS);
                return walk();
            }
            return callback(table, [proc, pc], walk);
        }
        if (!module) return fromBase(base);
        if (libs.some(dll => imports.resolve(dll, "SymGetModuleBase64") === module)) {
            return fromBase(findImage(sessions.get(proc) ?? [], pc)?.base ?? 0n);
        }
        return callback(module, [proc, pc], fromBase);
    });
}
