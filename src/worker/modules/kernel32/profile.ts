/**
 * Kernel32 Profile (INI file) functions
 *
 * Reading and writing .ini configuration files
 * Parses INI files from VFS with caching
 */

import { ThunkImplementation, ThunkResult } from '../../core/thunking/thunk-dispatcher';
import type { VfsFileHandle } from '../../runtime/filesystem/vfs';
import { Logger, LogCategory } from '../../core/logger';
import { Marshaler } from '../../core/memory/marshaler';
import { Mem } from '../../core/memory/mem-accessor';
import { System } from '../../core/system';
import { encodeAnsi } from '../codepage-utils';

const ERROR_FILE_NOT_FOUND = 2;
const ERROR_ACCESS_DENIED = 5;

/**
 * Parsed INI file. Lookups ignore case, so the maps are keyed by lower-cased names; every call
 * that RETURNS a name hands out the file's own spelling, which callers match case-sensitively.
 */
interface IniData {
    /** section -> key -> value */
    values: Map<string, Map<string, string>>;
    /** One name per header, in file order. */
    sectionNames: string[];
    /** section -> its entries ("Key=Value", or a bare line without '=') */
    lines: Map<string, string[]>;
}

const emptyIni = (): IniData => ({ values: new Map(), sectionNames: [], lines: new Map() });

// Cache: normalized file path -> parsed data
// @transient(parsed INI files; the files live on the disk outside the snapshot and are read again)
const iniCache = new Map<string, IniData>();
// Raw file text per normalized path. Windows edits the FILE, not a model of it: comments,
// key order and unknown sections all survive a WritePrivateProfileString, and an app that
// hand-edits its own ini alongside the API must not have the rest of it rewritten away.
// @transient(INI file text; the files live on the disk outside the snapshot and are read again)
const iniText = new Map<string, string>();

export function resetIniCache(): void {
    iniCache.clear();
    iniText.clear();
}

/**
 * Invalidate cached INI data for a specific file path.
 * Invalidate a cached profile after a host-side configuration write.
 */
export function invalidateIniCache(filePath: string): void {
    const system = System.getInstance();
    const vfs = system.fileSystem;
    const resolved = vfs.resolvePath(filePath).toLowerCase();
    if (iniCache.has(resolved)) {
        iniCache.delete(resolved);
        Logger.log(LogCategory.KERNEL32, `INI cache invalidated for "${filePath}" (resolved: "${resolved}")`);
    }
    // Also try exact path lowercase
    const lower = filePath.toLowerCase();
    if (iniCache.has(lower)) {
        iniCache.delete(lower);
    }
}

/**
 * Parse INI file content into sections/keys/values
 * Handles standard Windows INI format:
 *   [Section]
 *   Key=Value
 *   ; comments
 */
/**
 * The file's text as the profile API sees it. `raw` holds one char per byte; a file that
 * starts with a byte-order mark is read in that encoding (UTF-16LE/BE, UTF-8) — the way
 * Windows reads a Unicode profile — everything else stays in the ANSI view.
 */
function decodeProfileText(raw: string): string {
    const b0 = raw.charCodeAt(0), b1 = raw.charCodeAt(1), b2 = raw.charCodeAt(2);
    const bytes = () => latin1ViewToBytes(raw);
    if (b0 === 0xFF && b1 === 0xFE) return new TextDecoder('utf-16le').decode(bytes().subarray(2));
    if (b0 === 0xFE && b1 === 0xFF) return new TextDecoder('utf-16be').decode(bytes().subarray(2));
    if (b0 === 0xEF && b1 === 0xBB && b2 === 0xBF) return new TextDecoder('utf-8').decode(bytes().subarray(3));
    return raw;
}

/** The "latin1" TextDecoder is windows-1252, so 0x80-0x9F come back as other code points. */
// @transient(constant lookup table)
const LATIN1_VIEW = new TextDecoder('latin1').decode(Uint8Array.from({ length: 256 }, (_, i) => i));
// @transient(constant lookup table)
const CP1252_TO_BYTE: Map<number, number> = new Map([...LATIN1_VIEW].map((ch, i) => [ch.charCodeAt(0), i]));

function latin1ViewToBytes(text: string): Uint8Array {
    return Uint8Array.from(text, (ch) => CP1252_TO_BYTE.get(ch.charCodeAt(0)) ?? (ch.charCodeAt(0) & 0xff));
}

/** The name in a "[name]" header line, or null for any other line. */
function headerName(line: string): string | null {
    const header = line.trim().match(/^\[([^\]]*)\]$/);
    return header ? header[1].trim() : null;
}

function parseIniContent(content: string): IniData {
    const ini = emptyIni();
    const { values: data, lines } = ini;
    let currentSection = ""; // keys before any section header go in empty-string section

    const stripOuterQuotes = (value: string): string => {
        if (value.length < 2) return value;
        const first = value[0];
        const last = value[value.length - 1];
        if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
            return value.slice(1, -1);
        }
        return value;
    };

    for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith(';') || line.startsWith('#')) continue;

        // Section header
        const name = headerName(line);
        if (name !== null) {
            if (name) ini.sectionNames.push(name);
            currentSection = name.toLowerCase();
            if (!data.has(currentSection)) {
                data.set(currentSection, new Map());
            }
            if (!lines.has(currentSection)) lines.set(currentSection, []);
            continue;
        }
        if (!lines.has(currentSection)) lines.set(currentSection, []);
        const eq = line.indexOf('=');
        lines.get(currentSection)!.push(eq === -1 ? line : `${line.substring(0, eq).trim()}=${line.substring(eq + 1).trim()}`);

        // Key=Value
        const eqIdx = line.indexOf('=');
        if (eqIdx !== -1) {
            const key = line.substring(0, eqIdx).trim().toLowerCase();
            // WinAPI profile reads return values without surrounding quotes.
            const value = stripOuterQuotes(line.substring(eqIdx + 1).trim());
            if (!data.has(currentSection)) {
                data.set(currentSection, new Map());
            }
            data.get(currentSection)!.set(key, value);
        }
    }

    return ini;
}

interface IniLookup {
    ini: IniData | null;
    /** Set when the file is present but its bytes need an async read to finish. */
    pending?: { handle: VfsFileHandle; fileSize: number; cacheKey: string };
}

/**
 * Read and parse an INI file from VFS, with caching
 */
function lookupIniData(fileName: string): IniLookup {
    const system = System.getInstance();
    const vfs = system.fileSystem;

    const resolved = vfs.resolvePath(fileName);
    const cacheKey = resolved.toLowerCase();

    const cached = iniCache.get(cacheKey);
    if (cached) return { ini: cached };

    // Try to open and read the file synchronously
    const handle = vfs.openSync(fileName, 0x80000000 /* GENERIC_READ */, 3 /* OPEN_EXISTING */);
    if (!handle) {
        // Genuinely absent — negative-cache to avoid repeated index lookups.
        Logger.verbose(LogCategory.KERNEL32, `INI: file not found: "${fileName}"`);
        iniCache.set(cacheKey, emptyIni());
        return { ini: null };
    }

    const fileSize = vfs.getFileSize(handle.path);
    if (fileSize <= 0) {
        // Genuinely empty file — negative-cache is correct.
        iniCache.set(cacheKey, emptyIni());
        return { ini: null };
    }

    const data = vfs.readSync(handle, fileSize);
    if (!data || data.length < fileSize) {
        // File exists with size>0 but the sync read came up short: the blocks are not
        // resident yet. NOT an empty file, so don't negative-cache — and don't answer
        // either. The caller finishes the read asynchronously (see withIniData).
        Logger.verbose(LogCategory.KERNEL32, `INI: sync-read miss, deferring to async: "${fileName}" (got ${data?.length ?? 0}/${fileSize})`);
        return { ini: null, pending: { handle, fileSize, cacheKey } };
    }

    return { ini: cacheParsedIni(cacheKey, fileName, data) };
}

function cacheParsedIni(cacheKey: string, fileName: string, data: Uint8Array): IniData {
    const text = new TextDecoder('latin1').decode(data);
    const parsed = parseIniContent(decodeProfileText(text));
    Logger.log(LogCategory.KERNEL32, `INI: parsed "${fileName}" -> ${parsed.sectionNames.length} sections`);
    iniCache.set(cacheKey, parsed);
    iniText.set(cacheKey, text);
    return parsed;
}

/**
 * Apply one WritePrivateProfileString edit to raw INI text, Win32-style.
 *
 * `key === null` deletes the whole section; `value === null` deletes the key. A key set in
 * a section that exists is rewritten IN PLACE (order and comments preserved); a new key is
 * appended to the end of its section, and a new section to the end of the file.
 */
function applyIniEdit(text: string, section: string, key: string | null, value: string | null): string {
    const eol = text.includes('\r\n') || text === '' ? '\r\n' : '\n';
    const lines = text.length ? text.split(/\r?\n/) : [];
    const want = section.toLowerCase();

    let start = -1;   // index of the section header
    let end = lines.length; // first line past the section body
    for (let i = 0; i < lines.length; i++) {
        const name = headerName(lines[i]);
        if (name === null) continue;
        if (start === -1 && name.toLowerCase() === want) start = i;
        else if (start !== -1) { end = i; break; }
    }

    if (key === null) {
        if (start === -1) return text;
        lines.splice(start, end - start);
        return lines.join(eol);
    }

    const wantKey = key.toLowerCase();
    if (start !== -1) {
        for (let i = start + 1; i < end; i++) {
            const eq = lines[i].indexOf('=');
            if (eq === -1 || lines[i].trim().startsWith(';') || lines[i].trim().startsWith('#')) continue;
            if (lines[i].slice(0, eq).trim().toLowerCase() !== wantKey) continue;
            if (value === null) lines.splice(i, 1);
            else lines[i] = `${key}=${value}`;
            return lines.join(eol);
        }
        if (value === null) return text;
        // Append inside the section, before the blank lines that separate it from the next.
        let at = end;
        while (at > start + 1 && lines[at - 1].trim() === '') at--;
        lines.splice(at, 0, `${key}=${value}`);
        return lines.join(eol);
    }

    if (value === null) return text;
    while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
    if (lines.length) lines.push('');
    lines.push(`[${section}]`, `${key}=${value}`, '');
    return lines.join(eol);
}

/**
 * Apply one WritePrivateProfileSection edit to raw INI text: `entries` become the body of the
 * section, null removes the section. Lines outside the replaced range keep their bytes.
 *
 * The range ends at the section's last entry: Windows leaves the comments and blank lines
 * after it, except in a last section whose file ends in a blank line, which it replaces up to
 * the end. A removed section also takes trailing lines that are neither blank nor comments.
 */
function applyIniSection(text: string, section: string, entries: readonly string[] | null): string {
    const lines: string[] = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    const body = (entries ?? []).map((entry) => `${entry}\r\n`);
    const name = section.trim();
    const want = name.toLowerCase();
    const start = lines.findIndex((l) => headerName(l)?.toLowerCase() === want);
    if (start === -1) {
        if (!entries) return text;
        const eol = text === '' || text.endsWith('\n') ? '' : '\r\n';
        return [text, eol, `[${name}]\r\n`, ...body].join('');
    }

    const next = lines.findIndex((l, i) => i > start && headerName(l) !== null);
    let end = next === -1 ? lines.length : next;
    const belongs = (line: string): boolean =>
        line !== '' && !/^[;[]/.test(line) && (entries === null || line.includes('='));
    if (next !== -1 || lines[end - 1].trim() !== '') {
        while (end > start + 1 && !belongs(lines[end - 1].trim())) end--;
    }
    const header = lines[start].endsWith('\n') ? lines[start] : `${lines[start]}\r\n`;
    return [...lines.slice(0, start), ...(entries ? [header, ...body] : []), ...lines.slice(end)].join('');
}

/** Guest ANSI string -> the one-char-per-byte form the ini text is held in. */
function toLatin1(value: string): string {
    return new TextDecoder('latin1').decode(encodeAnsi(value));
}

/**
 * Apply one edit to the file on disk.
 *
 * Returning TRUE while only touching an in-memory model is a wrong answer the caller cannot
 * detect: the write "succeeds", nothing lands, and every setting is lost the moment the
 * process (or the page) goes away. Games hand their whole detected-hardware/graphics config
 * over this API and read it back in a LATER process, so the file is the contract.
 *
 * `edit` works on latin1 text, i.e. one char per byte, so bytes it does not touch survive
 * verbatim; what it splices in must be in that form too (toLatin1).
 */
function editIniFile(fileName: string, who: string, edit: (text: string) => string): number {
    const system = System.getInstance();
    const vfs = system.fileSystem;
    const resolved = vfs.resolvePath(fileName);
    const cacheKey = resolved.toLowerCase();

    let text = iniText.get(cacheKey);
    if (text === undefined) {
        // Not read yet this session. Pull the current bytes so unrelated content survives.
        // A sync read can MISS on a file that exists — an active writer's buffer that cannot
        // serve the range, a pending flush, no handle in the LRU cache — and the write below
        // is CREATE_ALWAYS. Treating a miss as "empty file" would truncate a 200-line ini to
        // the one key being written, which is exactly the wrong answer a caller cannot detect.
        // Absent is the only case an edit may legitimately create from nothing.
        const handle = vfs.openSync(fileName, 0x80000000 /* GENERIC_READ */, 3 /* OPEN_EXISTING */);
        if (!handle) {
            text = '';
        } else {
            const size = vfs.getFileSize(handle.path);
            if (size <= 0) {
                text = '';
            } else {
                const data = vfs.readSync(handle, size);
                if (!data || data.length < size) {
                    Logger.warn(LogCategory.KERNEL32,
                        `${who}: refusing to rewrite "${resolved}" — its ${size} bytes are not readable synchronously right now (would truncate)`);
                    return 0;
                }
                text = new TextDecoder('latin1').decode(data);
            }
        }
    }

    const updated = edit(text);
    const out = vfs.directoryExists(resolved) ? null
        : vfs.openSync(fileName, 0x40000000 /* GENERIC_WRITE */, 2 /* CREATE_ALWAYS */);
    if (!out) {
        Logger.warn(LogCategory.KERNEL32, `${who}: cannot open "${resolved}" for write`);
        system.scheduler.setLastError(vfs.classifyOpenFailure(fileName, 2 /* CREATE_ALWAYS */));
        return 0;
    }
    if (vfs.writeSync(out, latin1ViewToBytes(updated)) < 0) {
        Logger.warn(LogCategory.KERNEL32, `${who}: write to "${resolved}" failed`);
        return 0;
    }
    iniText.set(cacheKey, updated);
    iniCache.set(cacheKey, parseIniContent(decodeProfileText(updated)));
    return 1;
}

function writeIniValue(
    fileName: string | null, section: string | null, key: string | null, value: string | null,
    who: string,
): number {
    // lpAppName === NULL is "flush my cached writes" — we never defer, so it is already true.
    if (!fileName || section === null) return 1;
    return editIniFile(fileName, who, (text) => applyIniEdit(text, toLatin1(section),
        key === null ? null : toLatin1(key), value === null ? null : toLatin1(value)));
}

function writeIniSection(
    fileName: string | null, section: string | null, entries: readonly string[] | null, who: string,
): number {
    // A NULL file name means WIN.INI, which does not exist here and which Windows itself lets
    // only a privileged process write.
    if (section === null || !fileName) {
        System.getInstance().scheduler.setLastError(section === null ? ERROR_FILE_NOT_FOUND : ERROR_ACCESS_DENIED);
        return 0;
    }
    return editIniFile(fileName, who, (text) => applyIniSection(text, toLatin1(section), entries));
}

/** A double-NUL-terminated guest list as ini text (see editIniFile); null for a NULL pointer. */
function readEntriesA(ptr: number): string[] | null {
    if (!ptr) return null;
    const entries: string[] = [];
    for (let at = ptr; Mem.readUint8(at);) {
        let entry = '';
        for (let byte = Mem.readUint8(at); byte; byte = Mem.readUint8(++at)) entry += LATIN1_VIEW[byte];
        entries.push(entry);
        at++;
    }
    return entries;
}

function readEntriesW(ptr: number): string[] | null {
    if (!ptr) return null;
    const entries: string[] = [];
    for (let at = ptr; Mem.readUint16(at);) {
        let entry = '';
        for (let unit = Mem.readUint16(at); unit; unit = Mem.readUint16(at += 2)) entry += String.fromCharCode(unit);
        entries.push(toLatin1(entry));
        at += 2;
    }
    return entries;
}

/**
 * Answer an INI query, finishing the file read asynchronously when its bytes are not yet
 * resident. Windows always reads the file, so handing back the caller's default on a
 * transient miss is a wrong answer that is indistinguishable from "key absent" at the
 * call site — a launcher reads its config once at startup and renders empty forever.
 * The resident case stays fully synchronous.
 */
function withIniData(
    fileName: string,
    stackCleanup: number,
    produce: (ini: IniData | null) => number,
): number | Promise<ThunkResult> {
    const lookup = lookupIniData(fileName);
    if (!lookup.pending) return produce(lookup.ini);

    const { handle, fileSize, cacheKey } = lookup.pending;
    return (async (): Promise<ThunkResult> => {
        let ini: IniData | null = null;
        try {
            // The sync attempt already advanced `handle`'s cursor by whatever it got, and that
            // cursor is the file OBJECT's state (CLAUDE.md §3.2). Re-read from a PRIVATE cursor
            // at offset 0 instead — reusing the handle reads from the wrong offset, comes up
            // short, and hands the caller the default we exist to avoid.
            const vfs = System.getInstance().fileSystem;
            const data = await vfs.read(vfs.duplicateHandle(handle, 0), fileSize);
            ini = data && data.length >= fileSize
                ? cacheParsedIni(cacheKey, fileName, data)
                : null;
            if (!ini) {
                Logger.warn(LogCategory.KERNEL32,
                    `INI: async read still short for "${fileName}" (${data?.length ?? 0}/${fileSize})`);
            }
        } catch (e) {
            Logger.warn(LogCategory.KERNEL32, `INI: async read failed for "${fileName}": ${e}`);
        }
        return { value: produce(ini), stackCleanup };
    })();
}

/**
 * The Get/WritePrivateProfileStruct pair stores a binary blob as hex digit PAIRS with one
 * extra pair holding the low byte of the sum. The checksum is the whole point: a caller
 * uses these to tell "no value yet" from "a value I can trust", so answering TRUE with a
 * blob of the wrong length or a bad sum is worse than answering FALSE.
 */
function hexByte(text: string, at: number): number {
    const hi = parseInt(text[at] ?? '', 16);
    const lo = parseInt(text[at + 1] ?? '', 16);
    return Number.isNaN(hi) || Number.isNaN(lo) ? -1 : (hi << 4) | lo;
}

function getProfileStruct(section: string, key: string, bufPtr: number, len: number, fileName: string): number | Promise<ThunkResult> {
    const STACK_CLEANUP = 20;
    if (!bufPtr) return 0;
    return withIniData(fileName, STACK_CLEANUP, (ini) => {
        const value = ini ? getIniValue(ini, section, key) : undefined;
        if (value === undefined || value.length !== 2 * len + 2) return 0;

        const bytes = new Uint8Array(len);
        let checksum = 0;
        for (let i = 0; i < len; i++) {
            const b = hexByte(value, i * 2);
            if (b < 0) return 0;
            bytes[i] = b;
            checksum = (checksum + b) & 0xff;
        }
        const stored = hexByte(value, len * 2);
        if (stored !== checksum) return 0;

        Mem.writeBytes(bufPtr, bytes);
        Logger.verboseLazy(LogCategory.KERNEL32, () => `GetPrivateProfileStruct: [${section}]${key} = ${len} byte(s)`);
        return 1;
    });
}

function putProfileStruct(
    section: string | null,
    key: string | null,
    bufPtr: number,
    len: number,
    fileName: string | null,
    caller: string,
): number | Promise<ThunkResult> {
    // A NULL buffer is the documented "delete this value" (and all three NULL, "flush").
    if (!bufPtr) return writeIniValue(fileName, section, key, null, caller);

    let text = '';
    let sum = 0;
    for (let i = 0; i < len; i++) {
        const b = Mem.readUint8(bufPtr + i) ?? 0;
        text += b.toString(16).padStart(2, '0').toUpperCase();
        sum += b;
    }
    text += (sum & 0xff).toString(16).padStart(2, '0').toUpperCase();

    Logger.log(LogCategory.KERNEL32, `${caller}: [${section}] ${key} = ${len} byte(s) in "${fileName}"`);
    return writeIniValue(fileName, section, key, text, caller);
}

/**
 * Look up a value from INI data
 */
function getIniValue(ini: IniData, section: string, key: string): string | undefined {
    return ini.values.get(section.toLowerCase())?.get(key.toLowerCase());
}

/**
 * Write a string result to guest memory buffer
 */
function writeStringToBuffer(mem: Uint8Array, addr: number, value: string, bufSize: number): number {
    const encoded = encodeAnsi(value);
    const bytesToWrite = Math.min(encoded.length, bufSize - 1);
    mem.set(encoded.subarray(0, bytesToWrite), addr);
    mem[addr + bytesToWrite] = 0;
    return bytesToWrite;
}

/** A section's key names; null when the file has no such section. */
function keyNames(ini: IniData | null, section: string): string[] | null {
    return ini?.lines.get(section.toLowerCase())?.filter((l) => l.includes('='))
        .map((l) => l.slice(0, l.indexOf('='))) ?? null;
}

function writeWideStringToBuffer(addr: number, value: string, bufSizeChars: number): number {
    const size = bufSizeChars | 0;
    if (addr === 0 || size <= 0) return 0;

    const charsToWrite = Math.min(value.length, size - 1);
    for (let i = 0; i < charsToWrite; i++) {
        if (!Mem.writeUint16(addr + i * 2, value.charCodeAt(i))) {
            return i;
        }
    }
    Mem.writeUint16(addr + charsToWrite * 2, 0);
    return charsToWrite;
}

/**
 * Write entries as a double-NUL-terminated list of at most `size` units. On overflow the
 * last entry is cut at `size - 2` and the list is closed there (Wine PROFILE_GetSection;
 * documented return value `size - 2`), so no stale unit survives between the last whole
 * entry and the terminator.
 */
function writeMultiString(entries: readonly string[], size: number, put: (index: number, unit: number) => unknown,
    encode: (s: string) => ArrayLike<number>): number {
    if (size === 1) { put(0, 0); return 0; }
    let pos = 0;
    for (const entry of entries) {
        const units = encode(entry);
        if (pos + units.length + 2 > size) {
            const room = size - 2 - pos;
            for (let i = 0; i < room; i++) put(pos + i, units[i]!);
            put(size - 2, 0);
            put(size - 1, 0);
            return size - 2;
        }
        for (let i = 0; i < units.length; i++) put(pos + i, units[i]!);
        pos += units.length;
        put(pos++, 0);
    }
    put(pos, 0);
    if (pos === 0) put(1, 0);
    return pos;
}

const writeListA = (buf: number, size: number, entries: readonly string[]): number =>
    writeMultiString(entries, size >>> 0, (i, ch) => Mem.writeUint8(buf + i, ch), encodeAnsi);

const writeListW = (buf: number, size: number, entries: readonly string[]): number =>
    writeMultiString(entries, size >>> 0, (i, ch) => Mem.writeUint16(buf + i * 2, ch),
        (s) => Uint16Array.from(s, (c) => c.charCodeAt(0)));

export const exports: Record<string, ThunkImplementation> = {
    'GetPrivateProfileStringA': (ctx, mem, args) => {
        const lpAppName = args[0];
        const lpKeyName = args[1];
        const lpDefault = args[2];
        const lpReturnedString = args[3];
        const nSize = args[4];
        const lpFileName = args[5];

        const appName = lpAppName ? Marshaler.readString(mem, lpAppName) : '';
        const keyName = lpKeyName ? Marshaler.readString(mem, lpKeyName) : '';
        const defaultValue = lpDefault ? Marshaler.readString(mem, lpDefault) : '';
        const fileName = lpFileName ? Marshaler.readString(mem, lpFileName) : '';

        Logger.verboseLazy(
            LogCategory.KERNEL32,
            () => `GetPrivateProfileStringA(section="${appName}", key="${keyName}", default="${defaultValue}", bufSize=${nSize}, file="${fileName}")`
        );

        if (!lpReturnedString || nSize === 0) {
            return 0;
        }

        return withIniData(fileName, 24, (ini) => {
            // NULL section: list the sections. NULL key: list the section's keys. Only when
            // there is nothing to list from does the caller get its default string.
            if (!lpAppName || !lpKeyName) {
                const names = lpAppName ? keyNames(ini, appName) : ini?.sectionNames;
                return names && (lpAppName || names.length)
                    ? writeListA(lpReturnedString, nSize, names)
                    : writeStringToBuffer(mem, lpReturnedString, defaultValue, nSize);
            }

            const value = ini ? getIniValue(ini, appName, keyName) : undefined;
            if (value !== undefined) {
                Logger.verboseLazy(
                    LogCategory.KERNEL32,
                    () => `GetPrivateProfileStringA: [${appName}]${keyName} = "${value}" (from file)`
                );
            }
            return writeStringToBuffer(mem, lpReturnedString, value !== undefined ? value : defaultValue, nSize);
        });
    },

    'GetPrivateProfileIntA': (ctx, mem, args) => {
        const lpAppName = args[0];
        const lpKeyName = args[1];
        const nDefault = args[2];
        const lpFileName = args[3];

        const appName = lpAppName ? Marshaler.readString(mem, lpAppName) : '';
        const keyName = lpKeyName ? Marshaler.readString(mem, lpKeyName) : '';
        const fileName = lpFileName ? Marshaler.readString(mem, lpFileName) : '';

        Logger.verboseLazy(
            LogCategory.KERNEL32,
            () => `GetPrivateProfileIntA(section="${appName}", key="${keyName}", default=${nDefault}, file="${fileName}")`
        );

        return withIniData(fileName, 16, (ini) => {
            const value = ini ? getIniValue(ini, appName, keyName) : undefined;
            if (value !== undefined) {
                const parsed = parseInt(value, 10);
                if (!isNaN(parsed)) {
                    Logger.verboseLazy(
                        LogCategory.KERNEL32,
                        () => `GetPrivateProfileIntA: [${appName}]${keyName} = ${parsed} (from file)`
                    );
                    return parsed;
                }
            }
            return nDefault;
        });
    },

    'GetPrivateProfileIntW': (ctx, mem, args) => {
        const lpAppName = args[0];
        const lpKeyName = args[1];
        const nDefault = args[2];
        const lpFileName = args[3];

        const appName = lpAppName ? Marshaler.readWideString(mem, lpAppName) : '';
        const keyName = lpKeyName ? Marshaler.readWideString(mem, lpKeyName) : '';
        const fileName = lpFileName ? Marshaler.readWideString(mem, lpFileName) : '';

        Logger.verboseLazy(
            LogCategory.KERNEL32,
            () => `GetPrivateProfileIntW(section="${appName}", key="${keyName}", default=${nDefault}, file="${fileName}")`
        );

        return withIniData(fileName, 16, (ini) => {
            const value = ini ? getIniValue(ini, appName, keyName) : undefined;
            if (value !== undefined) {
                const parsed = parseInt(value, 10);
                if (!isNaN(parsed)) {
                    Logger.verboseLazy(
                        LogCategory.KERNEL32,
                        () => `GetPrivateProfileIntW: [${appName}]${keyName} = ${parsed} (from file)`
                    );
                    return parsed;
                }
            }
            return nDefault;
        });
    },

    'WritePrivateProfileStringA': (ctx, mem, args) => {
        const lpAppName = args[0];
        const lpKeyName = args[1];
        const lpString = args[2];
        const lpFileName = args[3];

        const section = lpAppName ? Marshaler.readString(mem, lpAppName) : null;
        const key = lpKeyName ? Marshaler.readString(mem, lpKeyName) : null;
        const value = lpString ? Marshaler.readString(mem, lpString) : null;
        const fileName = lpFileName ? Marshaler.readString(mem, lpFileName) : null;

        Logger.log(LogCategory.KERNEL32, `WritePrivateProfileStringA: [${section}] ${key}=${value} in "${fileName}"`);

        return writeIniValue(fileName, section, key, value, 'WritePrivateProfileStringA');
    },

    'WritePrivateProfileStringW': (ctx, mem, args) => {
        const lpAppName = args[0];
        const lpKeyName = args[1];
        const lpString = args[2];
        const lpFileName = args[3];

        const section = lpAppName ? Marshaler.readWideString(mem, lpAppName) : null;
        const key = lpKeyName ? Marshaler.readWideString(mem, lpKeyName) : null;
        const value = lpString ? Marshaler.readWideString(mem, lpString) : null;
        const fileName = lpFileName ? Marshaler.readWideString(mem, lpFileName) : null;

        Logger.log(LogCategory.KERNEL32, `WritePrivateProfileStringW: [${section}] ${key}=${value} in "${fileName}"`);

        return writeIniValue(fileName, section, key, value, 'WritePrivateProfileStringW');
    },

    /** WritePrivateProfileSection[A|W](lpAppName, lpString, lpFileName): lpString is a list of whole entries. */
    'WritePrivateProfileSectionA': (ctx, mem, args) => {
        const section = args[0] ? Marshaler.readString(mem, args[0]) : null;
        const entries = readEntriesA(args[1] >>> 0);
        const fileName = args[2] ? Marshaler.readString(mem, args[2]) : null;
        Logger.log(LogCategory.KERNEL32, `WritePrivateProfileSectionA: [${section}] ${entries?.length ?? 'delete'} in "${fileName}"`);
        return writeIniSection(fileName, section, entries, 'WritePrivateProfileSectionA');
    },

    'WritePrivateProfileSectionW': (ctx, mem, args) => {
        const section = args[0] ? Marshaler.readWideString(mem, args[0]) : null;
        const entries = readEntriesW(args[1] >>> 0);
        const fileName = args[2] ? Marshaler.readWideString(mem, args[2]) : null;
        Logger.log(LogCategory.KERNEL32, `WritePrivateProfileSectionW: [${section}] ${entries?.length ?? 'delete'} in "${fileName}"`);
        return writeIniSection(fileName, section, entries, 'WritePrivateProfileSectionW');
    },

    'GetPrivateProfileStructA': (ctx, mem, args) =>
        getProfileStruct(
            args[0] ? Marshaler.readString(mem, args[0]) : '',
            args[1] ? Marshaler.readString(mem, args[1]) : '',
            args[2] >>> 0,
            args[3] >>> 0,
            args[4] ? Marshaler.readString(mem, args[4]) : '',
        ),

    'GetPrivateProfileStructW': (ctx, mem, args) =>
        getProfileStruct(
            args[0] ? Marshaler.readWideString(mem, args[0]) : '',
            args[1] ? Marshaler.readWideString(mem, args[1]) : '',
            args[2] >>> 0,
            args[3] >>> 0,
            args[4] ? Marshaler.readWideString(mem, args[4]) : '',
        ),

    'WritePrivateProfileStructA': (ctx, mem, args) =>
        putProfileStruct(
            args[0] ? Marshaler.readString(mem, args[0]) : null,
            args[1] ? Marshaler.readString(mem, args[1]) : null,
            args[2] >>> 0,
            args[3] >>> 0,
            args[4] ? Marshaler.readString(mem, args[4]) : null,
            'WritePrivateProfileStructA',
        ),

    'WritePrivateProfileStructW': (ctx, mem, args) =>
        putProfileStruct(
            args[0] ? Marshaler.readWideString(mem, args[0]) : null,
            args[1] ? Marshaler.readWideString(mem, args[1]) : null,
            args[2] >>> 0,
            args[3] >>> 0,
            args[4] ? Marshaler.readWideString(mem, args[4]) : null,
            'WritePrivateProfileStructW',
        ),

    'GetPrivateProfileStringW': (ctx, mem, args) => {
        const lpAppName = args[0];
        const lpKeyName = args[1];
        const lpDefault = args[2];
        const lpReturnedString = args[3];
        const nSize = args[4];
        const lpFileName = args[5];

        const appName = lpAppName ? Marshaler.readWideString(mem, lpAppName) : '';
        const keyName = lpKeyName ? Marshaler.readWideString(mem, lpKeyName) : '';
        const defaultValue = lpDefault ? Marshaler.readWideString(mem, lpDefault) : '';
        const fileName = lpFileName ? Marshaler.readWideString(mem, lpFileName) : '';

        Logger.verboseLazy(
            LogCategory.KERNEL32,
            () => `GetPrivateProfileStringW(section="${appName}", key="${keyName}", default="${defaultValue}", bufSize=${nSize}, file="${fileName}")`
        );

        if (!lpReturnedString || nSize === 0) {
            return 0;
        }

        return withIniData(fileName, 24, (ini) => {
            if (!lpAppName || !lpKeyName) {
                const names = lpAppName ? keyNames(ini, appName) : ini?.sectionNames;
                return names && (lpAppName || names.length)
                    ? writeListW(lpReturnedString, nSize, names)
                    : writeWideStringToBuffer(lpReturnedString, defaultValue, nSize);
            }

            const value = ini ? getIniValue(ini, appName, keyName) : undefined;
            if (value !== undefined) {
                Logger.verboseLazy(
                    LogCategory.KERNEL32,
                    () => `GetPrivateProfileStringW: [${appName}]${keyName} = "${value}" (from file)`
                );
            }
            return writeWideStringToBuffer(lpReturnedString, value !== undefined ? value : defaultValue, nSize);
        });
    },

    /**
     * GetPrivateProfileSectionNamesA(lpszReturnBuffer, nSize, lpFileName)
     *
     * The same section list GetPrivateProfileStringA(NULL, …) produces, as its own export —
     * and the one a config-driven engine uses to discover what IS in its INI. Answering 0
     * says the file has no sections, which reads as a valid empty config rather than as a
     * failure, and whatever the game builds from it stays empty.
     *
     * Returns the characters written, NOT counting the final terminator; 0 for a missing
     * file, and nSize-2 when the buffer was too small (Windows fills it and truncates).
     */
    'GetPrivateProfileSectionNamesA': (ctx, mem, args) => {
        const lpszReturnBuffer = args[0];
        const nSize = args[1];
        const fileName = args[2] ? Marshaler.readString(mem, args[2]) : '';

        Logger.verboseLazy(LogCategory.KERNEL32,
            () => `GetPrivateProfileSectionNamesA(bufSize=${nSize}, file="${fileName}")`);

        if (!lpszReturnBuffer || nSize === 0) return 0;
        // Three arguments, so the async completion RETs 12 — not the 24 the six-argument
        // GetPrivateProfileString path above uses.
        return withIniData(fileName, 12, (ini) => writeListA(lpszReturnBuffer, nSize, ini?.sectionNames ?? []));
    },

    /**
     * GetPrivateProfileSection[A|W](lpAppName, lpReturnedString, nSize, lpFileName)
     *
     * Every entry of one section as "key=value", NUL-separated, closed by a second NUL.
     * Returns the characters written without the final terminator, nSize-2 when the
     * buffer was too small (Windows truncates at a whole entry and still double-terminates).
     */
    'GetPrivateProfileSectionA': (ctx, mem, args) => {
        const section = args[0] ? Marshaler.readString(mem, args[0]) : '';
        const buf = args[1];
        const nSize = args[2] >>> 0;
        const fileName = args[3] ? Marshaler.readString(mem, args[3]) : '';
        if (!buf || nSize === 0) return 0;
        return withIniData(fileName, 16, (ini) =>
            writeListA(buf, nSize, ini?.lines.get(section.trim().toLowerCase()) ?? []));
    },

    'GetPrivateProfileSectionW': (ctx, mem, args) => {
        const section = args[0] ? Marshaler.readWideString(mem, args[0]) : '';
        const buf = args[1];
        const nSize = args[2] >>> 0;
        const fileName = args[3] ? Marshaler.readWideString(mem, args[3]) : '';
        if (!buf || nSize === 0) return 0;
        return withIniData(fileName, 16, (ini) =>
            writeListW(buf, nSize, ini?.lines.get(section.trim().toLowerCase()) ?? []));
    },

    'GetPrivateProfileSectionNamesW': (ctx, mem, args) => {
        const lpszReturnBuffer = args[0];
        const nSize = args[1];
        const fileName = args[2] ? Marshaler.readWideString(mem, args[2]) : '';

        Logger.verboseLazy(LogCategory.KERNEL32,
            () => `GetPrivateProfileSectionNamesW(bufSize=${nSize}, file="${fileName}")`);

        if (!lpszReturnBuffer || nSize === 0) return 0;
        return withIniData(fileName, 12, (ini) => writeListW(lpszReturnBuffer, nSize, ini?.sectionNames ?? []));
    },

    'GetProfileStringA': (ctx, mem, args) => {
        // Same as GetPrivateProfileStringA but reads WIN.INI
        const lpAppName = args[0];
        const lpKeyName = args[1];
        const lpDefault = args[2];
        const lpReturnedString = args[3];
        const nSize = args[4];

        const defaultValue = lpDefault ? Marshaler.readString(mem, lpDefault) : '';

        if (!lpReturnedString || nSize === 0) return 0;

        // WIN.INI doesn't exist in our emulation, return default
        return writeStringToBuffer(mem, lpReturnedString, defaultValue, nSize);
    },

    'GetProfileIntA': (ctx, mem, args) => {
        // Same as GetPrivateProfileIntA but reads WIN.INI
        const nDefault = args[2];
        return nDefault;
    },
};
