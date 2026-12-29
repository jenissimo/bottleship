/**
 * MSVCRT minimal thunk module.
 * Provides basic memory/string/stdlib helpers needed by legacy apps.
 */

import { IModule } from "../core/module";
import { cpuViews, readEip, readEsp } from '../core/cpu/cpu-views';
import type { HleDispatcher, FastPathImplementation } from '../core/thunking/thunk-dispatcher';
import { Process } from "../core/process";
import { ThunkImplementation, ThunkResult } from "../core/thunking/thunk-dispatcher";
import { Logger, LogCategory } from "../core/logger";
import { Mem } from "../core/memory/mem-accessor";
import { lockGuestStubs, unlockGuestStubs } from "../core/guest-stub-lock";
import { scanCString, scanWString, findString } from './crt-string-scan';
import type { Vc6LocaleSnapshot } from "./crt-cpp-locale-vc6";
import { System } from "../core/system";
import { shutdownProcess } from "./kernel32/process/process";
import { VIRTUAL_CURRENT_PROCESS_ID } from "./kernel32/process/virtual-process-manager";
import { exports as fileIo } from "./kernel32/file-io";
import { VfsFileHandle, type VirtualFileSystem } from "../runtime/filesystem/vfs";
import {
    fpuGetST, fpuPop, fpuPush,
    getFpuControlWord, setFpuControlWord, getFpuStatusWord, setFpuStatusWord,
    msvcControlWordFromX87, msvcStatusWordFromX87, x87ControlWordFromMsvc, MSVC_EM_DENORMAL, MSVC_MCW_DN,
} from "../core/fpu-helper";
import { getCPU, getMemory } from "../core/thunking/thunk-utils";
import { int64Argument, returnInt64 } from "./crt-int64";
import { Marshaler } from "../core/memory/marshaler";
import { VaListReader, ArrayVaListReader, encodeAnsi, formatCLazy, variadicArgs, variadicSlots } from "./crt-format";
import { withCrtAccessFault } from "./crt-checked-strings";
import type { PrintfDialect } from "./crt-format-number";
import { countScanfSlots, scanfCore, scanfText } from "./crt-scanf";
import { getCodePageDecoder } from "./codepage-utils";
import { characterType } from "../core/character-tables";
import { invalidateLocaleCache, retireLocaleStubTable } from "./kernel32/locale-data";
import { retireMbwcStubTable } from "./kernel32/codepage-lut";
import { EmulatorConfig, isSingleByteCodePage } from "../core/emulator-config-manager";
import { hypercallDataManager } from "../core/cpu/hypercall-data";
import { asBufferSource } from "../../dom-buffer";
import { getSlabSizeForPtr, maybeGrowHeapSlab, HEAP_SMALL_ALLOC_MAX } from "./kernel32/memory";
import { ensureNativeQsort } from "./crt-qsort";
import { ensureNativeCBsearch } from "./crt-cbsearch";
import { LARGE_IO_TRACE_ENABLED, traceLargeRead } from "../core/diagnostics/large-io-trace";
import { CRT_LOCK_COUNT, registerVc9AbiExports, type Vc9AbiState } from "./crt-vc9-abi";
import { captureVc9IoStatics, openFindHandleCount, registerVc9IoExports, restoreVc9IoStatics, fillStatStruct, STAT32_OFFSETS, type Vc9IoStatics } from "./crt-vc9-io";
import { unixTimesOf } from "../runtime/filesystem/file-time";
import { registerVc9SetjmpExports } from "./crt-vc9-setjmp";
import { CI_X87_LEAVES, registerCrtMathExports } from "./crt-math";
import { captureCrtTimeStatics, registerCrtTimeExports, resetCrtTimeStatics, restoreCrtTimeStatics, type CrtTimeStatics } from "./crt-time";
import { registerCrtStringExports } from "./crt-string";
import { registerCrtTextSearchExports, type CrtTextSearchState } from "./crt-text-search";
import { registerCrtMbExports } from "./crt-mb";
import { registerCrtSignalExports, NO_SIGNALS, type CrtSignalState, type CrtSignalStatics } from "./crt-signal";
import { readUnits, WIDE } from "./crt-text";
import { registerLegacyCrtStringExports } from "./crt-legacy-strings";
import { registerMsvcrtTimeLocaleExports } from "./msvcrt-time-locale";
import { MsvcrtTimezoneState } from "./msvcrt-timezone";
import { readWindowsTimezoneSnapshot } from "../runtime/windows-timezone";
import { crtFileCharBytes, decodeCrtFileChar, encodeCrtFileChar } from "./crt-file-codec";
import { registerCrtBoundedFormatExports } from "./crt-bounded-format";
import { registerCrtIntegerTextExports } from "./crt-integer-text";
import { captureCrtConvStatics, registerCrtConvExports, resetCrtConvStatics, restoreCrtConvStatics } from "./crt-conv";
import { registerCrtCheckedPathExports } from "./crt-checked-path";
import { commitClosedFile, registerCrtPathExports } from "./crt-path";
import { registerCrtSeh3Exports } from "./crt-seh3";
import { registerCrtCheckedCopyExports } from "./crt-checked-copy";
import { crtErrorText, CRT_ERROR_BUFFER_UNITS, registerCrtErrorTextExports } from "./crt-error-text";
import { changeCrtLocale, crtLocaleName, LC_COLLATE, LC_CTYPE, LC_TIME } from "./crt-locale";
import { allocateCrtGuestData, crtGuestDataAddress, type CrtGuestDataField, CRT_LOCALE_UNITS } from "./crt-guest-data";
import { registerCrtNumberTextExports } from "./crt-number-text";
import { registerCrtVc8Exports } from "./crt-vc8";
import { CTYPE_MASK } from "./crt-char-stubs";
import { decodeAnsi, readAnsi, readAnsiBytes, readByteText, textToBytes } from "../core/memory/ansi-text";
import { writeChkesp } from "./crt-chkesp";
import { ensureNativeEHProlog } from "./crt-eh-prolog";
import { TYPE_INFO_EXPORTS } from "../api/crt-cpp-exports";
import { registerRttiExports } from "./crt-rtti";
import { CrtExceptions } from "./crt-exceptions";
import { registerUcrtExports } from "./crt-ucrt";
import { GUEST_LOCK_SIZE, initGuestLock } from "./crt-guest-lock";
import { registerVcruntimeExports } from "./crt-vcruntime";
import { resolveHleExportAddress } from "../core/thunking/export-resolver";
import { invokeGuestVoidChain, readFunctionPointerTable } from "./crt-callback-chain";
import { CrtEnvironment, readWideEnvironmentString, type CrtEnvironmentState } from "./crt-environment";
import { savestateParticipants, savestatesEnabled, stateKeys, type FieldPolicy } from "../savestate/participant";
import { CaptureRefusal } from "../savestate/object-codecs";
import type { SaveValue } from "../savestate/value-codec";

/** Priming value for fgetsLoop — a generator's first next() discards its argument. */
// @transient(empty constant)
const EMPTY_BYTES = new Uint8Array(0);

/** Where the table of the runtime has another CT_CTYPE1 than GetStringTypeW of today. */
const WIDE_TYPES: Readonly<Record<number, number>> = { 0x85: 0x20, 0xaa: 0x10, 0xad: 0x10, 0xb5: 0x10, 0xba: 0x10 };

/** State behind one FILE* token (see fileStreams). */
interface MsvcrtFileStream {
    fd: number;
    handle: VfsFileHandle;
    ungetChar: number;
    /** A wide character pushed back by ungetwc, returned before any byte is read. */
    ungetWide?: number;
    /** ungetwc only accepts a push-back after a successful fgetwc. */
    wideRead?: boolean;
    text: boolean;
    eof: boolean;
    err: boolean;
    structPtr?: number;
    bufPtr?: number;
}

/** What a text file holds for these bytes. */
function lineFeedsToCrLf(data: Uint8Array): Uint8Array {
    let lines = 0;
    for (const b of data) if (b === 0x0a) lines++;
    if (!lines) return data;
    const out = new Uint8Array(data.length + lines);
    let at = 0;
    for (const b of data) { if (b === 0x0a) out[at++] = 0x0d; out[at++] = b; }
    return out;
}

export const MSVCRT_BOOT_ADDRESSES = [
    'errnoAddr', 'pctypeVarAddr', 'pctypeTableAddr', 'caseLowerTableAddr', 'caseUpperTableAddr', 'mbCurMaxAddr', 'fmodeAddr',
    'commodeAddr', 'acmdlnAddr', 'arg0Addr', 'argvVectorAddr', 'argcAddr', 'argvPtrVarAddr', 'dosErrnoAddr', 'mbctypeAddr',
    'ehPrologAddr', 'environVarAddr', 'iobAddr', 'pioinfoAddr', 'badioinfoAddr', 'lcCodepageAddr', 'osVerVarsAddr',
    'acmdlnVarAddr', 'adjustFdivAddr', 'hugeValAddr', 'qsortCodeAddr', 'bsearchCodeAddr', 'exceptionClassesAddr',
    'guestDataAddr',
] as const;

export const MSVCRT_FIELDS = {
    name: 'transient', exports: 'host', process: 'host', randSeed: 'save',
    errnoAddr: 'derive', pctypeVarAddr: 'derive', pctypeTableAddr: 'derive', caseLowerTableAddr: 'derive', caseUpperTableAddr: 'derive',
    mbCurMaxAddr: 'derive', fmodeAddr: 'derive', commodeAddr: 'derive', acmdlnAddr: 'derive', arg0Addr: 'derive', argvVectorAddr: 'derive',
    argcAddr: 'derive', argvPtrVarAddr: 'derive', dosErrnoAddr: 'derive', mbctypeAddr: 'derive', ehPrologAddr: 'derive',
    envpVectorAddr: 'save', environVarAddr: 'derive', crtEnvironment: 'save', iobAddr: 'derive', tmpnamBuf: 'save', pioinfoAddr: 'derive',
    badioinfoAddr: 'derive', lcCodepageAddr: 'derive', osVerVarsAddr: 'derive', appType: 'save', userMathErrHandler: 'save',
    newHandlerPtr: 'save', newMode: 'save', strerrorBuf: 'save', lockTable: 'save', timezoneState: 'derive', temporaryFiles: 'transient', crtDbgFlag: 'save',
    controlFpDnBits: 'save', tempnamCounter: 'save', exitHandlers: 'save', exitChainRunning: 'transient', fdNext: 'save', fds: 'save',
    fdHandles: 'transient', handleFds: 'transient', dbgStrCap: 'transient', acmdlnVarAddr: 'derive', adjustFdivAddr: 'derive',
    hugeValAddr: 'derive', qsortCodeAddr: 'derive', bsearchCodeAddr: 'derive', exceptionClassesAddr: 'derive', exceptionClasses: 'host', crtAllocations: 'save',
    guestDataAddr: 'derive',
    localeAddr: 'save', currentLocale: 'save', lconvAddr: 'save', fileStreams: 'save', nextFilePtr: 'save', useRealFileStructs: 'save',
    sbhThreshold: 'save', stringState: 'host', vc9AbiState: 'host', signalState: 'host',
} as const satisfies Record<string, FieldPolicy>;

export interface MsvcrtState {
    randSeed: number;
    envpVectorAddr: number;
    tmpnamBuf: number;
    appType: number;
    userMathErrHandler: number;
    newHandlerPtr: number;
    newMode: number;
    strerrorBuf: number;
    lockTable: number;
    sbhThreshold: number;
    signals: CrtSignalStatics;
    crtDbgFlag: number;
    controlFpDnBits: number;
    tempnamCounter: number;
    exitHandlers: number[];
    fdNext: number;
    crtAllocations: Uint32Array;
    localeAddr: number;
    currentLocale: string;
    lconvAddr: number;
    nextFilePtr: number;
    useRealFileStructs: boolean;
    environment: CrtEnvironmentState | null;
    strtok: number;
    umask: number;
    time: CrtTimeStatics;
    cvtBuffers: Array<[number, number]>;
    vc9Io: Vc9IoStatics;
    bootAddresses: Array<[string, number]>;
    files: Array<[number, SavedCrtFile]>;
    streams: Array<[number, SavedCrtStream]>;
}

export interface SavedCrtFile { path: string; position: number; access: number; source: 'rom' | 'overlay'; sequential: boolean }

export interface SavedCrtStream {
    fd: number; ungetChar: number; ungetWide: number | null; wideRead: boolean; text: boolean; eof: boolean; err: boolean;
    structPtr: number | null; bufPtr: number | null;
    own: SavedCrtFile | null;
}

export const MSVCRT_SCHEMA = {
    module: MSVCRT_FIELDS,
    bootAddresses: MSVCRT_BOOT_ADDRESSES,
    allocationRow: ['address', 'bytes'],
    cvtBufferRow: ['threadId', 'address'],
    environment: stateKeys<CrtEnvironmentState>({ entries: true, narrow: true, wide: true }),
    environmentBlock: ['ptr', 'values'],
    signals: stateKeys<CrtSignalStatics>({ handlers: true, purecallHandler: true }),
    signalRow: ['signal', 'handler'],
    time: stateKeys<CrtTimeStatics>({ gmtimeBuf: true, localtimeBuf: true, textBuf: true, wideTextBuf: true }),
    vc9Io: stateKeys<Vc9IoStatics>({ nextFindHandle: true }),
    state: stateKeys<MsvcrtState>({
        randSeed: true, envpVectorAddr: true, tmpnamBuf: true, appType: true, userMathErrHandler: true, newHandlerPtr: true,
        newMode: true, strerrorBuf: true, lockTable: true, sbhThreshold: true, signals: true, crtDbgFlag: true, controlFpDnBits: true, tempnamCounter: true, exitHandlers: true,
        fdNext: true, crtAllocations: true, localeAddr: true, currentLocale: true, lconvAddr: true, nextFilePtr: true,
        useRealFileStructs: true, environment: true, strtok: true, umask: true, time: true, cvtBuffers: true, vc9Io: true,
        bootAddresses: true, files: true, streams: true,
    }),
    file: stateKeys<SavedCrtFile>({ path: true, position: true, access: true, source: true, sequential: true }),
    stream: stateKeys<SavedCrtStream>({ fd: true, ungetChar: true, ungetWide: true, wideRead: true, text: true, eof: true, err: true, structPtr: true, bufPtr: true, own: true }),
};

/** What a snapshot of version 3 or older does not have. */
// @transient(constant)
const ADDED_IN_4 = { sbhThreshold: 0, signals: NO_SIGNALS as unknown as SaveValue };

/** A snapshot of version 5 or older as one of version 6, where the time functions share fewer buffers. */
function migrateTimeBuffers(saved: SaveValue, added: Record<string, SaveValue> = {}): SaveValue {
    const old = saved as Record<string, Record<string, SaveValue>>;
    const { gmtimeBuf, localtimeBuf, ctimeBuf } = old.time!;
    return {
        ...old, ...added, vc9Io: { nextFindHandle: old.vc9Io!.nextFindHandle! },
        time: { gmtimeBuf: gmtimeBuf!, localtimeBuf: localtimeBuf!, textBuf: ctimeBuf!, wideTextBuf: 0 },
    };
}

export class Msvcrt implements IModule {
    name = "msvcrt";
    exports: Record<string, ThunkImplementation> = {};

    private process!: Process;
    private randSeed = 1;
    private errnoAddr = 0;
    private pctypeVarAddr = 0;   // pointer-to-pointer: *pctypeVarAddr → pctypeTableAddr
    private pctypeTableAddr = 0; // actual ctype table (512 bytes, 256 x uint16)
    // 256-byte single-byte case-fold LUTs in guest RAM (THUNK_DATA). Single source of
    // truth for tolower/toupper — the JS impls below index them AND pe-loader points the
    // guest IAT at trap-free inline x86 stubs that index the same tables (writeCaseFoldStubs).
    // ASCII-only by default (matches the CRT "C" locale); repopulated over 0x80-0xFF from the
    // active ANSI codepage when the game setlocale()s / _setmbcp()s (so a CP1251 game that
    // switches locale gets faithful Cyrillic case-folding — the default JS path never did).
    private caseLowerTableAddr = 0;
    private caseUpperTableAddr = 0;
    private mbCurMaxAddr = 0;
    private fmodeAddr = 0;
    private commodeAddr = 0;
    private acmdlnAddr = 0;
    private arg0Addr = 0;
    private argvVectorAddr = 0;
    private argcAddr = 0;
    private argvPtrVarAddr = 0;
    private dosErrnoAddr = 0;
    private mbctypeAddr = 0;
    private ehPrologAddr = 0;
    private envpVectorAddr = 0;
    private environVarAddr = 0;  // char** _environ / __environ / _environ_dll
    private crtEnvironment: CrtEnvironment | null = null;
    private iobAddr = 0;
    private tmpnamBuf = 0;
    private pioinfoAddr = 0;
    private badioinfoAddr = 0;
    private lcCodepageAddr = 0;  // int __lc_codepage — the CRT's active ANSI codepage
    // int _osver/_winmajor/_winminor/_winver — the CRT's cached GetVersion() fields.
    private osVerVarsAddr = 0;   // 4 consecutive ints in the order above
    private appType = 0;
    private userMathErrHandler = 0;
    private newHandlerPtr = 0;
    private newMode = 0;
    private strerrorBuf = 0;
    private lockTable = 0;
    /** The small-block heap is a choice of allocator the program cannot see, so only its setting is kept. */
    private sbhThreshold = 0;
    private static readonly MAX_SBH_THRESHOLD = 1016;
    private timezoneState: MsvcrtTimezoneState | null = null;
    /** tmpfile() streams: the file is deleted when that stream closes or the process exits. */
    private temporaryFiles = new Map<string, { vfs: VirtualFileSystem; owner: MsvcrtFileStream; deleting?: Promise<void> }>();
    private crtDbgFlag = 0;
    /** Last x87 control-word write the CRT made, plus a call/mismatch tally. Preallocated and
     *  mutated in place: `controlfp` is on the UI render path. */
    static readonly controlFpTrace = { calls: 0, mismatches: 0, live: -1, want: -1, readBack: -1 };

    /** _MCW_DN only. Every other field of the CRT control word is DERIVED from the live x87
     *  control word, which is per-thread and rides the context-switch snapshot (§3.6); a
     *  process-wide shadow would answer for whichever thread wrote last. Denormal control is an
     *  SSE (MXCSR) field the x87 word cannot carry, so it alone lives here. */
    private controlFpDnBits = 0x00000000;
    private tempnamCounter = 0;
    /** atexit/_onexit table, registration order (exit runs it reversed). */
    private exitHandlers: number[] = [];
    private exitChainRunning = false;
    private static readonly MAX_EXIT_HANDLERS = 4096;
    private fdNext = 3;
    private fds: Map<number, VfsFileHandle> = new Map();
    /** CRT fd → Win32 HANDLE (for _get_osfhandle / _open_osfhandle). */
    private fdHandles: Map<number, number> = new Map();
    /** Win32 HANDLE → CRT fd */
    private handleFds: Map<number, number> = new Map();
    /** When non-null, tally wide-string pairs passed to wcscmp/_wcsicmp/wcsstr (dbg.strcap()). */
    public dbgStrCap: Map<string, number> | null = null;
    private _dbgCapPair(fn: string, aPtr: number, bPtr: number): void {
        const cap = this.dbgStrCap;
        if (!cap) return;
        try {
            const a = this.readWString(aPtr >>> 0, 64);
            const b = this.readWString(bPtr >>> 0, 64);
            const key = `${fn}(${a} , ${b})`;
            cap.set(key, (cap.get(key) ?? 0) + 1);
            if (cap.size > 4000) cap.set('__overflow__', (cap.get('__overflow__') ?? 0) + 1);
        } catch { /* ignore */ }
    }
    /** Narrow (ANSI) sibling of _dbgCapPair — for strcmp/_stricmp/_strnicmp/strstr (dbg.strcap()).
     *  Lets strcap catch ANSI-build (e.g. XIII/msvcr70) class-name comparisons the wide path misses. */
    private _dbgCapPairN(fn: string, aPtr: number, bPtr: number): void {
        const cap = this.dbgStrCap;
        if (!cap) return;
        try {
            const a = this.readCString(aPtr >>> 0, 64);
            const b = this.readCString(bPtr >>> 0, 64);
            const key = `${fn}(${a} , ${b})`;
            cap.set(key, (cap.get(key) ?? 0) + 1);
            if (cap.size > 4000) cap.set('__overflow__', (cap.get('__overflow__') ?? 0) + 1);
        } catch { /* ignore */ }
    }
    private _dbgCapCaller(fn: string, ctx: any, mem: Uint8Array, keyPtr: number): void {
        const cap = this.dbgStrCap;
        if (!cap) return;
        try {
            const esp = (ctx?.esp ?? 0) >>> 0;
            if (!esp || esp + 4 > mem.length) return;
            const rd = (a: number) => (mem[a] | (mem[a + 1] << 8) | (mem[a + 2] << 16) | (mem[a + 3] << 24)) >>> 0;
            const caller = rd(esp);
            cap.set(`CALLER:${fn}=0x${caller.toString(16)}`, (cap.get(`CALLER:${fn}=0x${caller.toString(16)}`) ?? 0) + 1);
            // Walk up the stack for the first return addr in a non-core game module
            // (engine..galaxy 0x131f0000-0x136c0000, or hp 0x10900000-0x10972000, or
            // window 0x13000000-0x13086000) — the native code that drives this per frame.
            const key = this.readWString(keyPtr >>> 0, 40);
            let gc = 0;
            for (let off = esp + 4; off <= esp + 0x80 && off + 4 <= mem.length; off += 4) {
                const v = rd(off);
                const inGame = (v >= 0x131f0000 && v < 0x136c0000) || (v >= 0x10900000 && v < 0x10972000) || (v >= 0x13000000 && v < 0x13086000);
                if (inGame) { gc = v; break; }
            }
            if (gc) {
                const gk = `GC:${fn}[${key}]=0x${gc.toString(16)}`;
                cap.set(gk, (cap.get(gk) ?? 0) + 1);
            }
        } catch { /* ignore */ }
    }
    dbgStrCapStart(): void { this.dbgStrCap = new Map(); }
    dbgStrCapDump(top = 40): any {
        const cap = this.dbgStrCap;
        if (!cap) return null;
        const rows = Array.from(cap.entries()).sort((a, b) => b[1] - a[1]).slice(0, top)
            .map(([k, n]) => ({ cmp: k, count: n }));
        return { unique: cap.size, top: rows };
    }
    dbgStrCapStop(): void { this.dbgStrCap = null; }
    private static readonly MAX_WIDE_SCAN_CHARS = 0x10000;
    /** _NHANDLE_, the descriptors that a runtime can have. */
    private static readonly MAX_DESCRIPTORS = 2048;
    private static readonly MAX_WIDE_COPY_CHARS = 0x4000;
    private static readonly STACK_GUARD_BYTES = 32;
    private static readonly STACK_WCSCPY_HARD_CAP_CHARS = 260;
    private acmdlnVarAddr = 0;   // 4-byte pointer-to-string: *acmdlnVarAddr → acmdlnAddr (string data)
    private adjustFdivAddr = 0;  // 4-byte int variable (value 0 = no FDIV bug)
    private hugeValAddr = 0;     // _HUGE DATA export (8-byte double, DBL_MAX)
    private qsortCodeAddr = 0;
    private bsearchCodeAddr = 0;
    private exceptionClassesAddr = 0;
    private guestDataAddr = 0;
    private readonly exceptionClasses = new CrtExceptions({ alloc: bytes => this.malloc(bytes), free: at => this.free(at) });
    private readonly crtAllocations = new Map<number, number>();
    private stringState: CrtTextSearchState | null = null;
    private signalState: CrtSignalState | null = null;
    private vc9AbiState: Vc9AbiState | null = null;

    captureSavestate(): MsvcrtState {
        const saveFile = (h: VfsFileHandle, what: string): SavedCrtFile => {
            if (h.kind !== 'file') throw new Error(`msvcrt: ${what} is not a file`);
            return { path: h.path, position: h.position, access: h.access, source: h.source, sequential: h.sequentialFlag ?? false };
        };
        const files: Array<[number, SavedCrtFile]> = [...this.fds].map(([fd, h]) => [fd, saveFile(h, `descriptor ${fd}`)]);
        const streams: Array<[number, SavedCrtStream]> = [...this.fileStreams].map(([token, st]) => [token, {
            fd: st.fd, ungetChar: st.ungetChar, ungetWide: st.ungetWide ?? null, wideRead: st.wideRead ?? false, text: st.text,
            eof: st.eof, err: st.err, structPtr: st.structPtr ?? null, bufPtr: st.bufPtr ?? null,
            own: this.fds.get(st.fd) === st.handle ? null : saveFile(st.handle, `FILE 0x${token.toString(16)}`),
        }]);
        if (this.temporaryFiles.size > 0) throw new Error('msvcrt: a tmpfile() stream is open');
        if (new Set(this.fds.values()).size !== this.fds.size) throw new Error('msvcrt: two descriptors share a file');
        if (this.fdHandles.size > 0 || this.handleFds.size > 0) throw new Error('msvcrt: a file descriptor is bound to a Win32 handle');
        if (openFindHandleCount() > 0) throw new Error('msvcrt: a _findfirst search is open');
        if (this.exitChainRunning) throw new Error('msvcrt: the exit handlers are running');
        const allocations = new Uint32Array(this.crtAllocations.size * 2);
        let i = 0;
        for (const [address, bytes] of this.crtAllocations) { allocations[i++] = address; allocations[i++] = bytes; }
        return {
            randSeed: this.randSeed,
            envpVectorAddr: this.envpVectorAddr,
            tmpnamBuf: this.tmpnamBuf,
            appType: this.appType,
            userMathErrHandler: this.userMathErrHandler,
            newHandlerPtr: this.newHandlerPtr,
            newMode: this.newMode,
            strerrorBuf: this.strerrorBuf,
            lockTable: this.lockTable,
            sbhThreshold: this.sbhThreshold,
            signals: this.signalState?.capture() ?? NO_SIGNALS,
            crtDbgFlag: this.crtDbgFlag,
            controlFpDnBits: this.controlFpDnBits,
            tempnamCounter: this.tempnamCounter,
            exitHandlers: [...this.exitHandlers],
            fdNext: this.fdNext,
            crtAllocations: allocations,
            localeAddr: this.localeAddr,
            currentLocale: this.currentLocale,
            lconvAddr: this.lconvAddr,
            nextFilePtr: this.nextFilePtr,
            useRealFileStructs: this.useRealFileStructs,
            environment: this.crtEnvironment?.captureState() ?? null,
            strtok: this.stringState?.strtok() ?? 0,
            umask: this.vc9AbiState?.umask() ?? 0,
            time: captureCrtTimeStatics(),
            cvtBuffers: captureCrtConvStatics(),
            vc9Io: captureVc9IoStatics(),
            bootAddresses: this.bootAddresses(),
            files,
            streams,
        };
    }

    private restoreFileHandle(f: SavedCrtFile): VfsFileHandle {
        const handle: VfsFileHandle = { kind: 'file', path: f.path, position: f.position, access: f.access, source: f.source };
        if (f.sequential) handle.sequentialFlag = true;
        return handle;
    }

    restoreSavestate(s: MsvcrtState): void {
        const booted = new Map(this.bootAddresses());
        for (const [name, address] of s.bootAddresses) {
            if (booted.get(name) !== address) {
                throw new Error(`msvcrt: ${name} booted at 0x${(booted.get(name) ?? 0).toString(16)}, the snapshot has it at 0x${address.toString(16)}`);
            }
        }
        if (s.environment && !this.crtEnvironment) throw new Error('msvcrt: no CRT environment to restore into');
        this.randSeed = s.randSeed;
        this.envpVectorAddr = s.envpVectorAddr;
        this.tmpnamBuf = s.tmpnamBuf;
        this.appType = s.appType;
        this.userMathErrHandler = s.userMathErrHandler;
        this.newHandlerPtr = s.newHandlerPtr;
        this.newMode = s.newMode;
        this.strerrorBuf = s.strerrorBuf;
        this.lockTable = s.lockTable;
        this.sbhThreshold = s.sbhThreshold;
        this.signalState?.restore(s.signals);
        this.crtDbgFlag = s.crtDbgFlag;
        this.controlFpDnBits = s.controlFpDnBits;
        this.tempnamCounter = s.tempnamCounter;
        this.exitHandlers = [...s.exitHandlers];
        this.exitChainRunning = false;
        this.fdNext = s.fdNext;
        this.fds.clear();
        this.fdHandles.clear();
        this.handleFds.clear();
        this.fileStreams.clear();
        this.temporaryFiles.clear();
        this.crtAllocations.clear();
        for (let i = 0; i + 1 < s.crtAllocations.length; i += 2) this.crtAllocations.set(s.crtAllocations[i]!, s.crtAllocations[i + 1]!);
        this.localeAddr = s.localeAddr;
        this.currentLocale = s.currentLocale;
        this.lconvAddr = s.lconvAddr;
        this.nextFilePtr = s.nextFilePtr;
        this.useRealFileStructs = s.useRealFileStructs;
        if (s.environment) this.crtEnvironment!.restoreState(s.environment);
        this.stringState?.restoreStrtok(s.strtok);
        this.vc9AbiState?.restoreUmask(s.umask);
        restoreCrtTimeStatics(s.time);
        restoreCrtConvStatics(s.cvtBuffers);
        restoreVc9IoStatics(s.vc9Io);
        for (const [fd, f] of s.files) this.fds.set(fd, this.restoreFileHandle(f));
        for (const [token, st] of s.streams) {
            const handle = st.own ? this.restoreFileHandle(st.own) : this.fds.get(st.fd);
            if (!handle) throw new Error(`msvcrt: FILE 0x${token.toString(16)} names descriptor ${st.fd}, which the snapshot does not hold`);
            const stream = this.makeFileStream(st.fd, handle, st.text, st.structPtr ?? undefined, st.eof, st.err);
            stream.ungetChar = st.ungetChar;
            if (st.ungetWide !== null) stream.ungetWide = st.ungetWide;
            if (st.wideRead) stream.wideRead = true;
            if (st.bufPtr !== null) stream.bufPtr = st.bufPtr;
            this.fileStreams.set(token, stream);
        }
    }

    private bootAddresses(): Array<[string, number]> {
        const self = this as unknown as Record<string, number>;
        const rows: Array<[string, number]> = MSVCRT_BOOT_ADDRESSES.map(name => [name, self[name] ?? 0]);
        rows.push(['timezone', this.timezoneState?.timezone ?? 0]);
        return rows;
    }

    registerSavestate(): () => void {
        return savestateParticipants.add({
            id: 'msvcrt', version: 7, order: 7, covers: ['msvcrt'], schema: MSVCRT_SCHEMA as unknown as SaveValue,
            migrations: {
                1: { schemaHash: '1f2216ea6607ed22', migrate: saved => migrateTimeBuffers(saved, { files: [], streams: [], lockTable: 0, ...ADDED_IN_4 }) },
                2: { schemaHash: '50c26570761fd01a', migrate: saved => migrateTimeBuffers(saved, { lockTable: 0, ...ADDED_IN_4 }) },
                3: { schemaHash: '38e054dda3e267b5', migrate: saved => migrateTimeBuffers(saved, ADDED_IN_4) },
                4: { schemaHash: 'b1242f7b447a004f', migrate: saved => migrateTimeBuffers(saved) },
                5: { schemaHash: 'badf0eddc3dac6e5', migrate: saved => migrateTimeBuffers(saved) },
                6: { schemaHash: 'dd68b34ff8a9738f', migrate: saved => saved },
            },
            capture: () => {
                try {
                    return this.captureSavestate() as unknown as SaveValue;
                } catch (e) {
                    throw e instanceof CaptureRefusal ? e : new CaptureRefusal(e instanceof Error ? e.message : String(e));
                }
            },
            restore: (saved) => this.restoreSavestate(saved as unknown as MsvcrtState),
        });
    }

    initialize(process: Process): void {
        if (savestatesEnabled()) this.registerSavestate();
        this.process = process;
        this.ensureRuntimeStorage();
        this.registerDataExports();

        const exports = this.exports;

        exports["malloc"] = (ctx, mem, args) => this.malloc(args[0] ?? 0);
        exports["_malloc_dbg"] = (ctx, mem, args) => this.malloc(args[0] ?? 0);
        exports["_malloc"] = (ctx, mem, args) => this.malloc(args[0] ?? 0);
        exports["??2@YAPAXI@Z"] = exports["??_U@YAPAXI@Z"] = (ctx, mem, args) => this.malloc(args[0] ?? 0);
        exports["@$bnew$qui"] = (ctx, mem, args) => this.malloc(args[0] ?? 0);
        exports["free"] = (ctx, mem, args) => this.free(args[0] ?? 0);
        exports["_free_dbg"] = (ctx, mem, args) => this.free(args[0] ?? 0);
        exports["_free"] = (ctx, mem, args) => this.free(args[0] ?? 0);
        exports["calloc"] = (ctx, mem, args) => this.calloc(args[0] ?? 0, args[1] ?? 0);
        exports["_calloc_dbg"] = (ctx, mem, args) => this.calloc(args[0] ?? 0, args[1] ?? 0);
        exports["_calloc"] = (ctx, mem, args) => this.calloc(args[0] ?? 0, args[1] ?? 0);
        exports["_calloc_crt"] = exports["calloc"];
        exports["realloc"] = (ctx, mem, args) => this.realloc(args[0] ?? 0, args[1] ?? 0);
        exports["_realloc_dbg"] = (ctx, mem, args) => this.realloc(args[0] ?? 0, args[1] ?? 0);
        exports["_realloc"] = (ctx, mem, args) => this.realloc(args[0] ?? 0, args[1] ?? 0);
        exports["_realloc_crt"] = exports["realloc"];

        exports["memset"] = (ctx, mem, args) => this.memset(args[0] ?? 0, args[1] ?? 0, args[2] ?? 0);
        exports["memcpy"] = (ctx, mem, args) => this.memcpy(args[0] ?? 0, args[1] ?? 0, args[2] ?? 0);
        exports["memmove"] = (ctx, mem, args) => this.memmove(args[0] ?? 0, args[1] ?? 0, args[2] ?? 0);

        exports["strlen"] = (ctx, mem, args) => this.strlen(args[0] ?? 0);
        exports["strcpy"] = (ctx, mem, args) => this.strcpy(args[0] ?? 0, args[1] ?? 0);
        exports["strncpy"] = (ctx, mem, args) => this.strncpy(args[0] ?? 0, args[1] ?? 0, args[2] ?? 0);
        exports["strcat"] = (ctx, mem, args) => this.strcat(args[0] ?? 0, args[1] ?? 0);
        exports["strncat"] = (ctx, mem, args) => this.strncat(args[0] ?? 0, args[1] ?? 0, args[2] ?? 0);
        exports["strcmp"] = (ctx, mem, args) => { if (this.dbgStrCap) this._dbgCapPairN('strcmp', args[0] ?? 0, args[1] ?? 0); return this.strcmp(args[0] ?? 0, args[1] ?? 0); };
        exports["_strcmpi"] = (ctx, mem, args) => { if (this.dbgStrCap) this._dbgCapPairN('_strcmpi', args[0] ?? 0, args[1] ?? 0); return this.stricmp(args[0] ?? 0, args[1] ?? 0); };
        exports["_stricmp"] = (ctx, mem, args) => { if (this.dbgStrCap) this._dbgCapPairN('_stricmp', args[0] ?? 0, args[1] ?? 0); return this.stricmp(args[0] ?? 0, args[1] ?? 0); };
        exports["_strnicmp"] = (ctx, mem, args) => { if (this.dbgStrCap) this._dbgCapPairN('_strnicmp', args[0] ?? 0, args[1] ?? 0); return this.strnicmp(args[0] ?? 0, args[1] ?? 0, args[2] ?? 0); };
        exports["strchr"] = (ctx, mem, args) => this.strchr(args[0] ?? 0, args[1] ?? 0);
        exports["strrchr"] = (ctx, mem, args) => this.strrchr(args[0] ?? 0, args[1] ?? 0);
        exports["wcslen"] = (ctx, mem, args) => this.wcslen(args[0] ?? 0);
        exports["wcscpy"] = (ctx, mem, args) => this.wcscpy(args[0] ?? 0, args[1] ?? 0);
        exports["wcschr"] = (ctx, mem, args) => this.wcschr(args[0] ?? 0, args[1] ?? 0);
        exports["wcscat"] = (ctx, mem, args) => this.wcscat(args[0] ?? 0, args[1] ?? 0);
        exports["wcscmp"] = (ctx, mem, args) => this.wcscmp(args[0] ?? 0, args[1] ?? 0);
        exports["wcsncmp"] = (ctx, mem, args) => this.wcsncmp(args[0] ?? 0, args[1] ?? 0, args[2] ?? 0);
        exports["wcsncpy"] = (ctx, mem, args) => this.wcsncpy(args[0] ?? 0, args[1] ?? 0, args[2] ?? 0);
        exports["wcsstr"] = (ctx, mem, args) => { if (this.dbgStrCap) this._dbgCapCaller('wcsstr', ctx, mem, args[1] ?? 0); return this.wcsstr(args[0] ?? 0, args[1] ?? 0); };
        exports["_wcsicmp"] = (ctx, mem, args) => { if (this.dbgStrCap) this._dbgCapCaller('_wcsicmp', ctx, mem, args[0] ?? 0); return this.wcsicmp(args[0] ?? 0, args[1] ?? 0); };
        exports["_wcsnicmp"] = (ctx, mem, args) => this.wcsnicmp(args[0] ?? 0, args[1] ?? 0, args[2] ?? 0);
        exports["_wcsupr"] = (ctx, mem, args) => this.wideCase(args[0] ?? 0, 0x61, -0x20);
        exports["_wcslwr"] = (ctx, mem, args) => this.wideCase(args[0] ?? 0, 0x41, 0x20);
        exports["_strlwr"] = (ctx, mem, args) => this.strlwr(args[0] ?? 0);
        exports["_strdup"] = (ctx, mem, args) => this.strdup(args[0] ?? 0);
        exports["_strdup_dbg"] = (ctx, mem, args) => this.strdup(args[0] ?? 0);
        exports["_wcsdup"] = (ctx, mem, args) => this.wcsdup(args[0] ?? 0);

        exports["sprintf"] = (ctx, mem, args) => this.vsprintf(args[0] ?? 0, args[1] ?? 0, variadicArgs(ctx, args, 2));
        exports["printf"] = (ctx, mem, args) => this.printf(args[0] ?? 0, variadicArgs(ctx, args, 1));
        exports["wprintf"] = (ctx, mem, args) => this.printf(args[0] ?? 0, variadicArgs(ctx, args, 1), true);
        exports["sscanf"] = (ctx, mem, args) => this.sscanf(ctx, args);
        exports["sscanf_s"] = (ctx, mem, args) => this.sscanf(ctx, args, true);
        exports["_snscanf"] = (ctx, mem, args) => this.sscanf(ctx, args, false, true);
        exports["_snscanf_s"] = (ctx, mem, args) => this.sscanf(ctx, args, true, true);
        exports["swscanf"] = (ctx, mem, args) => this.sscanf(ctx, args, false, false, true);
        exports["swscanf_s"] = (ctx, mem, args) => this.sscanf(ctx, args, true, false, true);
        exports["fscanf"] = (ctx, mem, args) => this.fscanf(ctx, args);
        exports["scanf"] = (ctx, mem, args) => this.fscanf(ctx, args, this.stdioFile(0), 0);
        // setbuf/setvbuf — buffering is internal to our VFS; accept and no-op.
        exports["setbuf"] = () => 0;
        exports["setvbuf"] = () => 0;

        exports["srand"] = (ctx, mem, args) => this.srand(args[0] ?? 0);
        exports["rand"] = () => this.rand();

        // --- Time/date — see crt-time.ts ---
        registerCrtTimeExports(exports, {
            process: this.process,
            writeUint16: (addr, value) => this.writeUint16(addr, value),
            setErrno: (e) => { this.setErrno(e); },
            timezone: () => this.timezoneState!,
        });

        // Programs are bound to the native code of crt-chkesp.ts.
        exports["_chkesp"] = () => 0;
        // The function that reports what the checks of /RTC find; a release runtime has none.
        exports["_CRT_RTC_INITW"] = () => 0;
        // The stack cookie of a module compiled by Visual C++ 7 did not match.
        exports["__security_error_handler"] = () => this.terminateProcess(3, "msvcrt: a buffer overrun was detected");
        exports["_set_invalid_parameter_handler"] = (ctx, mem, args) => {
            const variable = this.guestData("invalidParameterHandler"), previous = Mem.readUint32(variable) ?? 0;
            Mem.writeUint32(variable, args[0] ?? 0);
            return previous;
        };

        exports["_rotr"] = (_ctx, _mem, args) => {
            const value = args[0] >>> 0;
            const shift = (args[1] ?? 0) & 31;
            if (shift === 0) return value;
            return ((value >>> shift) | (value << (32 - shift))) >>> 0;
        };
        exports["_lrotr"] = exports["_rotr"];
        exports["_lrotl"] = (_ctx, _mem, args) => {
            const value = args[0]!, shift = (args[1] ?? 0) & 31;
            return ((value << shift) | (value >>> 1 >>> (31 - shift))) >>> 0;
        };

        exports["_errno"] = () => this.errnoAddr;
        exports["__doserrno"] = () => this.dosErrnoAddr;
        exports["__p__pctype"] = () => this.pctypeVarAddr;
        exports["__p___mb_cur_max"] = () => this.mbCurMaxAddr;
        exports["__p___argc"] = () => this.argcAddr;
        exports["__p___argv"] = () => this.argvPtrVarAddr;
        exports["__p__environ"] = () => this.environVarAddr;
        exports["_mbctype"] = () => this.mbctypeAddr;
        exports["__p__fmode"] = () => this.fmodeAddr;
        exports["__p__commode"] = () => this.commodeAddr;
        exports["_acmdln"] = () => this.acmdlnAddr;
        exports["_environ"] = () => this.environVarAddr;
        exports["__environ"] = () => this.environVarAddr;
        exports["_environ_dll"] = () => this.environVarAddr;
        exports["?_query_new_handler@@YAP6AHI@ZXZ"] = () => this.newHandlerPtr >>> 0;
        exports["?_query_new_mode@@YAHXZ"] = () => this.newMode;
        exports["?_set_new_mode@@YAHH@Z"] = (ctx, mem, args) => {
            const prev = this.newMode;
            this.newMode = args[0] ?? 0;
            return prev;
        };
        exports["?_set_new_handler@@YAP6AHI@ZP6AHI@Z@Z"] = (ctx, mem, args) => {
            const prev = this.newHandlerPtr >>> 0;
            this.newHandlerPtr = args[0] ?? 0;
            return prev;
        };
        exports["?set_new_handler@@YAP6AXXZP6AXXZ@Z"] = (ctx, mem, args) => {
            const prev = this.newHandlerPtr >>> 0;
            this.newHandlerPtr = args[0] ?? 0;
            return prev;
        };
        exports["@set_new_handler$qpqv$v"] = exports["?set_new_handler@@YAP6AXXZP6AXXZ@Z"];
        exports["__set_app_type"] = (ctx, mem, args) => this.setAppType(args[0] ?? 0);
        exports["__setusermatherr"] = (ctx, mem, args) => this.setUserMathErr(args[0] ?? 0);
        exports["__getmainargs"] = (ctx, mem, args) =>
            this.getMainArgs(args[0] ?? 0, args[1] ?? 0, args[2] ?? 0, args[3] ?? 0, args[4] ?? 0);
        exports["_XcptFilter"] = (ctx, mem, args) => this.xcptFilter(args[0] ?? 0, args[1] ?? 0);
        exports["_CrtDbgReport"] = (ctx, mem, args) => this.crtDbgReport(mem, args, false);
        exports["_CrtDbgReportW"] = (ctx, mem, args) => this.crtDbgReport(mem, args, true);
        exports["_CrtSetDbgFlag"] = (ctx, mem, args) => this.crtSetDbgFlag(args[0] ?? 0);
        exports["_CrtCheckMemory"] = () => 1;
        exports["_CrtIsValidHeapPointer"] = (ctx, mem, args) => {
            const ptr = args[0] >>> 0;
            return ptr === 0 ? 0 : (this.process.memory.getSize(ptr) !== undefined ? 1 : 0);
        };
        exports["_CrtDumpMemoryLeaks"] = () => 0;
        exports["_assert"] = (ctx, mem, args) => this.crtAssert(mem, args, false);
        exports["_wassert"] = (ctx, mem, args) => this.crtAssert(mem, args, true);
        exports["_isctype"] = (ctx, mem, args) => this.ischartype(args[0] ?? 0, args[1] ?? 0);
        exports["exit"] = (ctx, mem, args) => this.exitWithHandlers(args[0] ?? 0);
        // _exit() is the "skip the atexit table" flavour by contract, not an alias.
        exports["_exit"] = (ctx, mem, args) => this.exitProcess(args[0] ?? 0);
        exports["_execl"] = (ctx, mem, args) => this.execl(args);
        exports["_spawnl"] = exports["_spawnlp"] = (ctx, mem, args) => this.execl(args.slice(1));
        exports["_execv"] = (ctx, mem, args) => this.execv(args[0] ?? 0, args[1] ?? 0);

        exports["_adjust_fdiv"] = () => 0;
        exports["_initterm"] = (ctx, mem, args) => this.initterm(args[0] ?? 0, args[1] ?? 0);
        exports["_ftol"] = () => this.ftol();
        exports["ceil"] = (ctx, mem, args) => this.ceil(args[0] ?? 0, args[1] ?? 0);
        exports["floor"] = (ctx, mem, args) => this.floor(args[0] ?? 0, args[1] ?? 0);
        exports["_isnan"] = (ctx, mem, args) => this.isnan(args[0] ?? 0, args[1] ?? 0);
        exports["_finite"] = (ctx, mem, args) => this.finite(args[0] ?? 0, args[1] ?? 0);
        // Unlike _control87, it leaves the mask of the denormal exception alone.
        exports["_controlfp"] = (ctx, mem, args) => this.controlfp(args[0] ?? 0, (args[1] ?? 0) & ~MSVC_EM_DENORMAL);
        exports["_control87"] = (ctx, mem, args) => this.controlfp(args[0] ?? 0, args[1] ?? 0);
        // _clearfp returns the status it is about to clear, in the CRT's layout — a caller that
        // reads the flags THEN clears them in one call gets nothing from a constant 0.
        exports["_clearfp"] = () => {
            const v86 = this.process?.v86;
            const prior = msvcStatusWordFromX87(getFpuStatusWord(v86) ?? 0);
            setFpuStatusWord(v86, 0);
            return prior;
        };
        exports["_vsnwprintf"] = (ctx, mem, args) => this.countedPrintf(args, new VaListReader((args[3] ?? 0) >>> 0), true);

        exports["_dup"] = (ctx, mem, args) => this.dup((args[0] ?? 0) | 0);
        exports["_dup2"] = (ctx, mem, args) => this.dup2((args[0] ?? 0) | 0, (args[1] ?? 0) | 0);
        exports["_open"] = (ctx, mem, args) => this.open(args[0] ?? 0, args[1] ?? 0);
        exports["_wopen"] = exports["?_wopen@@YAHPB_WHH@Z"] = (ctx, mem, args) => this.open(args[0] ?? 0, args[1] ?? 0, true);
        exports["_sopen"] = (ctx, mem, args) => this.sopen(args[0] ?? 0, args[1] ?? 0, args[2] ?? 0, args[3] ?? 0);
        exports["_close"] = (ctx, mem, args) => this.close(args[0] ?? 0);
        exports["_chsize"] = (ctx, mem, args) => this.chsize(args[0] ?? 0, args[1] ?? 0);
        exports["_chsize_s"] = (ctx, mem, args) => this.chsizeS(args[0] ?? 0, args[1] ?? 0, args[2] ?? 0);
        exports["_read"] = (ctx, mem, args) => this.read(ctx, mem, args[0] ?? 0, args[1] ?? 0, args[2] ?? 0);
        exports["_write"] = (ctx, mem, args) => this.write(args[0] ?? 0, args[1] ?? 0, args[2] ?? 0);
        exports["_lseek"] = (ctx, mem, args) => this.lseek(args[0] ?? 0, args[1] ?? 0, args[2] ?? 0);
        exports["_lseeki64"] = (ctx, mem, args) => this.lseeki64(args[0] ?? 0, args[1] ?? 0, args[2] ?? 0, args[3] ?? 0);
        exports["_tell"] = (ctx, mem, args) => this.tell(args[0] ?? 0);
        exports["_filelength"] = (ctx, mem, args) => this.filelength(args[0] ?? 0);
        exports["_eof"] = (ctx, mem, args) => this.eof(args[0] ?? 0);
        exports["_commit"] = () => 0;
        exports["_stat"] = (ctx: any, mem: any, args: number[]) => this.statImpl(args[0] ?? 0, args[1] ?? 0, false);
        exports["_wstat"] = (ctx: any, mem: any, args: number[]) => this.statImpl(args[0] ?? 0, args[1] ?? 0, true);
        exports["qsort"] = () => 0;
        exports["bsearch"] = () => 0;   // overridden by the native data export (see ensureNativeCBsearch)
        exports["getenv"] = (ctx, mem, args) => {
            if (!args[0]) { this.setErrno(22); return 0; }
            return this.crtEnvironment!.get(this.readCString(args[0], 32768));
        };
        exports["_putenv"] = (ctx, mem, args) => {
            if (!args[0]) { this.setErrno(22); return -1; }
            return this.crtEnvironment!.put(this.readCString(args[0], 32768));
        };
        exports["_wputenv"] = (ctx, mem, args) => {
            if (!args[0]) { this.setErrno(22); return -1; }
            return this.crtEnvironment!.put(readWideEnvironmentString(args[0]), true);
        };
        exports["_wgetenv"] = (ctx, mem, args) => {
            if (!args[0]) { this.setErrno(22); return 0; }
            return this.crtEnvironment!.get(readWideEnvironmentString(args[0]), true);
        };

        // --- VC8 (msvcr80) additions: *_s, 64-bit conversions, aligned alloc, FPU state ---
        registerCrtVc8Exports(exports, {
            process: this.process,
            readCString: (p, max) => this.readCString(p, max),
            writeCString: (p, v) => this.writeCString(p, v),
            readWString: (p, max) => this.readWString(p, max),
            malloc: (n) => this.malloc(n),
            free: (p) => this.free(p),
            setErrno: (e) => { this.setErrno(e); },
        });

        registerCrtCheckedCopyExports(exports, {
            setErrno: (e) => { this.setErrno(e); },
            memcpy: (d, s, n) => this.memcpy(d, s, n),
            memmove: (d, s, n) => this.memmove(d, s, n),
            memset: (d, v, n) => this.memset(d, v, n),
        });

        // --- String functions (see crt-string.ts) ---
        registerCrtStringExports(exports, {
            compareCString: (a, b, ci, n) => this.compareCString(a, b, ci, n),
            setErrno: (e) => { this.setErrno(e); },
        });
        this.stringState = registerCrtTextSearchExports(exports, {
            setErrno: (e) => { this.setErrno(e); },
            wideTokenCursor: () => this.guestData("wideTokenCursor"),
        });

        registerCrtMbExports(exports, {
            readCString: (p, max) => this.readCString(p, max),
            compareCString: (a, b, ci, n) => this.compareCString(a, b, ci, n),
            ischartype: (ch, mask) => this.ischartype(ch, mask),
            setMbcp: (cp) => this.setMbcp(cp),
            getMbcp: () => this.getMbcp(),
        });

        // --- Conversion functions — see crt-conv.ts ---
        registerCrtIntegerTextExports(exports, { setErrno: e => { this.setErrno(e); } });
        registerCrtNumberTextExports(exports, { process: this.process, setErrno: e => this.setErrno(e) });
        registerCrtConvExports(exports, {
            process: this.process,
            writeCString: (p, v) => this.writeCString(p, v),
            setErrno: (e) => { this.setErrno(e); },
            hasCLocale: () => this.localeOf(LC_CTYPE) === "C",
            caseLowerTableAddr: () => this.caseLowerTableAddr,
            caseUpperTableAddr: () => this.caseUpperTableAddr,
        });
        exports["setlocale"] = (ctx, mem, args) => {
            const name = this.setlocale(args[0] ?? 0, args[1] ? this.readCString(args[1], CRT_LOCALE_UNITS) : "");
            if (name === null) return 0;
            if (!this.localeAddr || this.readCString(this.localeAddr, CRT_LOCALE_UNITS) !== name) {
                this.localeAddr = this.process.memory.alloc(name.length + 1, "THUNK_DATA", "rw");
                this.writeCString(this.localeAddr, name);
            }
            return this.localeAddr >>> 0;
        };
        exports["_wsetlocale"] = (ctx, mem, args) => {
            const name = this.setlocale(args[0] ?? 0, args[1] ? this.readWString(args[1], CRT_LOCALE_UNITS - 1) : "");
            if (name === null) return 0;
            this.writeWString(this.guestData("wideLocale"), name, CRT_LOCALE_UNITS);
            return this.guestData("wideLocale");
        };
        exports["localeconv"] = () => this.localeconv();

        registerCrtBoundedFormatExports(exports, {
            setErrno: (e) => { this.setErrno(e); },
        });

        // --- Formatted output ---
        exports["_vsnprintf"] = (ctx, mem, args) => this.countedPrintf(args, new VaListReader((args[3] ?? 0) >>> 0), false);
        exports["vsprintf"] = (ctx, mem, args) => this.vsprintf(args[0] ?? 0, args[1] ?? 0, new VaListReader(args[2] ?? 0));
        exports["_snprintf"] = (ctx, mem, args) => this.countedPrintf(args, variadicArgs(ctx, args, 3), false);

        // --- Path/directory — see crt-path.ts ---
        // (also registers _access/_mkdir/_splitpath/_tempnam and the EACCES stubs)
        const pathFns = registerCrtPathExports(exports, {
            readCString: (p, max) => this.readCString(p, max),
            writeCString: (p, v) => this.writeCString(p, v),
            malloc: (n) => this.malloc(n),
            setErrno: (e) => this.setErrno(e),
            nextTempnamSeq: () => (this.tempnamCounter++ & 0xffff),
        });
        registerCrtCheckedPathExports(exports, {
            malloc: (n) => this.malloc(n),
            setErrno: (e) => { this.setErrno(e); },
        });
        exports["_setmode"] = () => 0;
        exports["_fileno"] = (ctx, mem, args) => this.fileno(args[0] ?? 0);
        exports["_open_osfhandle"] = (ctx, mem, args) => this.openOsfhandle(args[0] ?? 0, args[1] ?? 0);
        exports["_get_osfhandle"] = (ctx, mem, args) => this.getOsfhandle(args[0] ?? 0);
        exports["_fdopen"] = (ctx, mem, args) => this.fdopen(args[0] ?? 0, args[1] ?? 0);
        exports["_isatty"] = (ctx, mem, args) => (args[0] ?? 0) >= 0 && (args[0] ?? 0) <= 2 ? 1 : 0;

        // --- Math (FPU intrinsics) — see crt-math.ts ---
        registerCrtMathExports(exports, {
            process: this.process,
            u32PairToDouble: (lo, hi) => this.u32PairToDouble(lo, hi),
            setErrno: (value) => { this.setErrno(value); },
        });

        // --- Threading ---
        exports["_beginthread"] = (ctx, mem, args) => {
            const startAddress = args[0];
            const stackSize = args[1];
            const arglist = args[2];

            Logger.log(LogCategory.KERNEL32,
                `_beginthread(start=0x${(startAddress >>> 0).toString(16)}, ` +
                `arg=0x${(arglist >>> 0).toString(16)}, stack=${stackSize})`);

            const sched = System.getInstance().scheduler;
            const handle = sched.createThread(
                startAddress,
                arglist,
                stackSize,
                0,
                0,
                mem, true,
            );
            if (handle === 0) {
                sched.setLastError(8);
                return 0xffffffff;
            }
            return handle >>> 0;
        };
        exports["_beginthreadex"] = (ctx, mem, args) => {
            const stackSize = args[1];
            const startAddress = args[2];
            const arglist = args[3];
            const initFlag = args[4];
            const thrdAddr = args[5];
            const creationFlags = (initFlag & 0x4) ? 0x00000004 : 0; // CREATE_SUSPENDED

            Logger.log(LogCategory.KERNEL32,
                `_beginthreadex(start=0x${(startAddress >>> 0).toString(16)}, ` +
                `arg=0x${(arglist >>> 0).toString(16)}, stack=${stackSize}, init=0x${(initFlag >>> 0).toString(16)})`);

            const sched = System.getInstance().scheduler;
            const handle = sched.createThread(
                startAddress,
                arglist,
                stackSize,
                creationFlags,
                thrdAddr,
                mem, true,
            );
            if (handle === 0) {
                sched.setLastError(8);
                return 0;
            }
            return handle >>> 0;
        };
        exports["_endthread"] = (ctx, mem, args) => {
            Logger.log(LogCategory.KERNEL32, "_endthread()");
            const detach = System.getInstance().scheduler.exitThreadThroughStub(ctx.esp >>> 0, 0, 0, mem);
            if (detach) return detach;
            System.getInstance().scheduler.exitThread(0);
            return { value: 0, terminated: true, stackCleanup: 0 };
        };
        exports["_endthreadex"] = (ctx, mem, args) => {
            const retCode = args[0] >>> 0;
            Logger.log(LogCategory.KERNEL32, `_endthreadex(code=0x${retCode.toString(16)})`);
            const detach = System.getInstance().scheduler.exitThreadThroughStub(ctx.esp >>> 0, retCode, 4, mem);
            if (detach) return detach;
            System.getInstance().scheduler.exitThread(retCode);
            return { value: 0, terminated: true, stackCleanup: 4 };
        };
        this.signalState = registerCrtSignalExports(exports, {
            process: this.process,
            setErrno: (e) => { this.setErrno(e); },
            terminateProcess: (c, r) => this.terminateProcess(c, r),
            endProcessAfterChain: (c) => this.endProcessAfterChain(c),
        });
        exports["perror"] = (ctx, mem, args) => {
            this.perror(args[0] ?? 0);
            return 0;
        };
        exports["_kbhit"] = () => 0; // no keyboard input pending
        exports["_getch"] = () => 0;

        // --- High-level file I/O (FILE* based) ---
        exports["fopen"] = (ctx, mem, args) => this.fopen(args[0] ?? 0, args[1] ?? 0);
        // FILE* _fsopen(path, mode, shflag) — fopen plus a share mode. Our VFS has no
        // mandatory locking, so every share mode resolves to the same open.
        exports["_fsopen"] = (ctx, mem, args) => this.fopen(args[0] ?? 0, args[1] ?? 0);
        exports["_wfsopen"] = (ctx, mem, args) => this.wfopen(args[0] ?? 0, args[1] ?? 0);
        exports["_wfopen"] = (ctx, mem, args) => this.wfopen(args[0] ?? 0, args[1] ?? 0);
        exports["fopen_s"] = (ctx, mem, args) => this.openChecked(args[0] ?? 0, () => this.fopen(args[1] ?? 0, args[2] ?? 0));
        exports["_wfopen_s"] = (ctx, mem, args) => this.openChecked(args[0] ?? 0, () => this.wfopen(args[1] ?? 0, args[2] ?? 0));
        exports["wfopen"] = exports["_wfopen"];
        exports["fclose"] = (ctx, mem, args) => this.fclose(args[0] ?? 0);
        exports["fread"] = (ctx, mem, args) => this.fread(ctx, mem, args[0] ?? 0, args[1] ?? 0, args[2] ?? 0, args[3] ?? 0);
        exports["fwrite"] = (ctx, mem, args) => this.fwrite(args[0] ?? 0, args[1] ?? 0, args[2] ?? 0, args[3] ?? 0);
        exports["fgets"] = (ctx, mem, args) => this.fgets(args[0] ?? 0, args[1] ?? 0, args[2] ?? 0);
        exports["fputs"] = (ctx, mem, args) => this.fputs(args[0] ?? 0, args[1] ?? 0);
        exports["puts"] = (ctx, mem, args) => this.puts(args[0] ?? 0);
        exports["putchar"] = (ctx, mem, args) => (args[0] ?? 0) & 0xff;
        exports["_getdrives"] = () => 0x0C;
        exports["fseek"] = (ctx, mem, args) => this.fseek(args[0] ?? 0, (args[1] ?? 0) | 0, args[2] ?? 0);
        exports["ftell"] = (ctx, mem, args) => this.ftell(args[0] ?? 0);
        exports["fflush"] = () => 0;
        // Writes are not buffered, so all that is left is the answer: the number of open streams.
        exports["_flushall"] = () => 3 + [...this.fileStreams.keys()].filter((file) => this.stdStreamIndex(file) < 0).length;
        exports["fprintf"] = (ctx, mem, args) => this.fprintfCore(args[0] ?? 0, args[1] ?? 0, variadicArgs(ctx, args, 2));
        exports["vfprintf"] = (ctx, mem, args) => this.fprintfCore(args[0] ?? 0, args[1] ?? 0, new VaListReader(args[2] ?? 0));
        exports["fwprintf"] = (ctx, mem, args) => this.fwprintf(args[0] ?? 0, args[1] ?? 0, variadicArgs(ctx, args, 2));
        exports["fputws"] = withCrtAccessFault((ctx, mem, args) => this.fputws(args[0] ?? 0, args[1] ?? 0));
        exports["feof"] = (ctx, mem, args) => this.feof_fn(args[0] ?? 0);
        exports["ferror"] = (ctx, mem, args) => this.ferror_fn(args[0] ?? 0);
        exports["clearerr"] = (ctx, mem, args) => this.clearerr_fn(args[0] ?? 0);
        exports["rewind"] = (ctx, mem, args) => this.rewind_fn(args[0] ?? 0);
        exports["fgetpos"] = (ctx, mem, args) => this.fgetpos(args[0] ?? 0, args[1] ?? 0);
        exports["fsetpos"] = (ctx, mem, args) => this.fsetpos(args[0] ?? 0, args[1] ?? 0);
        exports["fgetc"] = (ctx, mem, args) => this.fgetc(args[0] ?? 0);
        exports["getc"] = exports["fgetc"];
        // MSVC's getc/putc macros decrement FILE->_cnt themselves and land here when it
        // goes negative — which ours always does, so these ARE the getc/putc path for
        // every MSVC-compiled caller. Re-zero _cnt so the next macro call comes back.
        exports["_filbuf"] = (ctx, mem, args) => this.filbuf(args[0] ?? 0);
        exports["_flsbuf"] = (ctx, mem, args) => this.flsbuf(args[0] ?? 0, args[1] ?? 0);
        exports["fputc"] = (ctx, mem, args) => this.fputc(args[0] ?? 0, args[1] ?? 0);
        exports["putc"] = exports["fputc"];
        exports["ungetc"] = (ctx, mem, args) => this.ungetc(args[0] ?? 0, args[1] ?? 0);
        exports["_getw"] = (ctx, mem, args) => this.readFileValue(args[0] ?? 0, false);
        exports["_putw"] = (ctx, mem, args) => this.writeFileValue(args[0] ?? 0, args[1] ?? 0, false);
        exports["fgetwc"] = (ctx, mem, args) => this.readFileValue(args[0] ?? 0, true);
        exports["fgetws"] = (ctx, mem, args) => this.fgetws(args[0] ?? 0, args[1] ?? 0, args[2] ?? 0);
        exports["fputwc"] = (ctx, mem, args) => this.writeFileValue(args[0] ?? 0, args[1] ?? 0, true);
        exports["ungetwc"] = (ctx, mem, args) => this.ungetwc(args[0] ?? 0, args[1] ?? 0);
        exports["tmpfile"] = () => this.tmpfile();
        exports["_rmtmp"] = () => this.rmtmp();
        registerCrtErrorTextExports(exports, {
            errno: () => this.errno(),
            setErrno: (e) => { this.setErrno(e); },
            readCString: (p, max) => this.readCString(p, max),
            narrowBuffer: () => this.strerrorBuf ||= this.process.memory.alloc(CRT_ERROR_BUFFER_UNITS, "THUNK_DATA", "rw"),
            guestData: (field) => this.guestData(field),
        });
        exports["_getpid"] = () => VIRTUAL_CURRENT_PROCESS_ID;

        // --- Character classification ---
        exports["isalpha"] = (ctx, mem, args) => this.ischartype(args[0] ?? 0, CTYPE_MASK.isalpha);
        exports["isdigit"] = (ctx, mem, args) => this.ischartype(args[0] ?? 0, CTYPE_MASK.isdigit);
        exports["isspace"] = (ctx, mem, args) => this.ischartype(args[0] ?? 0, CTYPE_MASK.isspace);
        exports["isupper"] = (ctx, mem, args) => this.ischartype(args[0] ?? 0, CTYPE_MASK.isupper);
        exports["islower"] = (ctx, mem, args) => this.ischartype(args[0] ?? 0, CTYPE_MASK.islower);
        exports["isalnum"] = (ctx, mem, args) => this.ischartype(args[0] ?? 0, CTYPE_MASK.isalnum);
        exports["isprint"] = (ctx, mem, args) => this.ischartype(args[0] ?? 0, CTYPE_MASK.isprint);
        exports["ispunct"] = (ctx, mem, args) => this.ischartype(args[0] ?? 0, CTYPE_MASK.ispunct);
        exports["isgraph"] = (ctx, mem, args) => this.ischartype(args[0] ?? 0, CTYPE_MASK.isgraph);
        exports["iscntrl"] = (ctx, mem, args) => this.ischartype(args[0] ?? 0, CTYPE_MASK.iscntrl);
        exports["isxdigit"] = (ctx, mem, args) => this.ischartype(args[0] ?? 0, CTYPE_MASK.isxdigit);
        exports["isleadbyte"] = () => 0;
        const wideType = (unit: number, mask: number): number => ((unit & 0xffff) === 0xffff ? 0 : (WIDE_TYPES[unit & 0xffff] ?? characterType(unit)) & mask);
        for (const [name, mask] of Object.entries(CTYPE_MASK)) exports[`isw${name.slice(2)}`] = (ctx, mem, args) => wideType(args[0] ?? 0, mask);
        exports["iswctype"] = (ctx, mem, args) => wideType(args[0] ?? 0, args[1] ?? 0);
        exports["__isascii"] = (ctx, mem, args) => ((args[0] ?? 0) >>> 0 < 0x80 ? 1 : 0);
        exports["iswascii"] = (ctx, mem, args) => ((args[0] ?? 0) & 0xffff) < 0x80 ? 1 : 0;

        // --- Memory ---
        exports["_msize"] = (ctx, mem, args) => this.msize(args[0] ?? 0);
        exports["_msize_dbg"] = (ctx, mem, args) => this.msize(args[0] ?? 0);
        exports["__msize"] = (ctx, mem, args) => this.msize(args[0] ?? 0);
        exports["_expand"] = (ctx, mem, args) => this.realloc(args[0] ?? 0, args[1] ?? 0);
        exports["__expand"] = (ctx, mem, args) => this.realloc(args[0] ?? 0, args[1] ?? 0);
        exports["_set_sbh_threshold"] = (ctx, mem, args) => {
            const threshold = (args[0] ?? 0) >>> 0;
            if (threshold > Msvcrt.MAX_SBH_THRESHOLD) return 0;
            this.sbhThreshold = (threshold + 15) & ~15;
            return 1;
        };
        exports["_get_sbh_threshold"] = () => this.sbhThreshold;
        exports["_heapmin"] = () => 0;
        exports["__heapmin"] = () => 0;
        exports["_heapadd"] = () => -1;
        exports["__heapadd"] = () => -1;
        exports["_heapchk"] = () => -2;   // _HEAPOK
        exports["__heapchk"] = () => -2;  // _HEAPOK
        exports["_heapset"] = () => -2;   // _HEAPOK
        exports["__heapset"] = () => -2;  // _HEAPOK
        exports["_heapwalk"] = () => -1;  // _HEAPEND
        exports["__heapwalk"] = () => -1; // _HEAPEND
        exports["__rtl_heapwalk"] = () => -1; // _HEAPEND (legacy alias)
        exports["_heapused"] = () => 0;
        exports["__heapused"] = () => 0;
        exports["_iob"] = () => this.iobAddr >>> 0;
        // VC8 stopped exporting `_iob` as DATA and made stdin/stdout/stderr call this
        // instead; it returns the same array base, so `stdout` is __iob_func() + 1*sizeof(FILE).
        exports["__iob_func"] = exports["__p__iob"] = () => this.iobAddr >>> 0;
        exports["freopen"] = (ctx, mem, args) => this.freopen(args[0] ?? 0, args[1] ?? 0, args[2] ?? 0, false);
        exports["_wfreopen"] = (ctx, mem, args) => this.freopen(args[0] ?? 0, args[1] ?? 0, args[2] ?? 0, true);
        exports["freopen_s"] = (ctx, mem, args) =>
            this.openChecked(args[0] ?? 0, () => this.freopen(args[1] ?? 0, args[2] ?? 0, args[3] ?? 0, false));
        exports["_wfreopen_s"] = (ctx, mem, args) =>
            this.openChecked(args[0] ?? 0, () => this.freopen(args[1] ?? 0, args[2] ?? 0, args[3] ?? 0, true));
        exports["tmpnam"] = (ctx, mem, args) => this.tmpnam(args[0] ?? 0);
        // No command processor exists here. system(NULL) asks whether one does — "no" is 0;
        // any actual command fails, which is -1, NOT a silent success the caller acts on.
        exports["system"] = exports["_wsystem"] = (ctx, mem, args) => ((args[0] ?? 0) === 0 ? 0 : -1);
        exports["__pioinfo"] = () => this.pioinfoAddr >>> 0;
        exports["__badioinfo"] = () => this.badioinfoAddr >>> 0;
        exports["??3@YAXPAX@Z"] = (ctx, mem, args) => this.free(args[0] ?? 0);
        exports["??2CObject@@SAPAXI@Z"] = (ctx, mem, args) => this.malloc(args[0] ?? 0);
        exports["??3CObject@@SAXPAX@Z"] = (ctx, mem, args) => this.free(args[0] ?? 0);
        exports["??2CObject@@SGPAXI@Z"] = (ctx, mem, args) => this.malloc(args[0] ?? 0);
        exports["??3CObject@@SGXPAX@Z"] = (ctx, mem, args) => this.free(args[0] ?? 0);
        exports["@$bnwa$qui"] = (ctx, mem, args) => this.malloc(args[0] ?? 0);
        exports["@$bdele$qpv"] = (ctx, mem, args) => this.free(args[0] ?? 0);
        exports["@$bdla$qpv"] = (ctx, mem, args) => this.free(args[0] ?? 0);

        exports["_tzset"] = () => { this.timezoneState!.tzset(); return 0; };

        // --- String formatting ---
        registerMsvcrtTimeLocaleExports(exports, {
            alloc: size => this.malloc(size),
            timeLocale: () => this.localeOf(LC_TIME),
            timezoneName: isDst => { this.timezoneState!.tzset(); return this.timezoneState!.name(isDst); },
            setErrno: value => { this.setErrno(value); },
        });
        exports["_snwprintf"] = (ctx, mem, args) => this.countedPrintf(args, variadicArgs(ctx, args, 3), true);
        // Without a size, as every runtime before the UCRT exports them under both names.
        exports["swprintf"] = exports["_swprintf"] = (ctx, mem, args) => this.swprintf(args[0] ?? 0, args[1] ?? 0, variadicArgs(ctx, args, 2));
        exports["vswprintf"] = exports["_vswprintf"] = (ctx, mem, args) => this.swprintf(args[0] ?? 0, args[1] ?? 0, new VaListReader(args[2] ?? 0));

        exports["_onexit"]             = (ctx, mem, args) => this.registerExitHandler(args[0] ?? 0);
        // atexit is _onexit with the C return convention (0 = registered).
        exports["atexit"]              = (ctx, mem, args) => (this.registerExitHandler(args[0] ?? 0) ? 0 : -1);
        // __dllonexit owns a DLL-scoped table (*pbegin..*pend) drained at DLL detach —
        // folding it into the process table would run those handlers at the wrong time.
        exports["__dllonexit"]         = (ctx, mem, args) => args[0] ?? 0;
        // VC5/6 SEH surface (_except_handler3/__CxxFrameHandler/_CxxThrowException) — see crt-seh3.ts
        registerCrtSeh3Exports(exports, {
            process: this.process,
            terminateProcess: (c, r) => this.terminateProcess(c, r),
        });
        registerRttiExports(exports, {
            raise: (ctx, mem, name, text) => this.exceptionClasses.raise(this.process, ctx, mem, name, text, () =>
                this.terminateProcess(3, `msvcrt: ${name} could not be thrown`)),
            allocateName: (bytes) => this.process.memory.alloc(bytes, "THUNK_DATA", "rw"),
        });
        this.exceptionClasses.registerExports(exports);
        exports["?terminate@@YAXXZ"]   = () => this.terminateProcess(3, "msvcrt: terminate() called");

        this.vc9AbiState = registerVc9AbiExports(exports, {
            process: this.process,
            initterm: (a, b) => this.initterm(a, b),
            malloc: (n) => this.malloc(n),
            free: (p) => this.free(p),
            controlfp: (n, m) => this.controlfp(n, m),
            readCString: (p, max) => this.readCString(p, max ?? 512),
            writeCString: (p, v) => this.writeCString(p, v),
            readWString: (p, max) => this.readWString(p, max),
            setErrno: (e) => this.setErrno(e),
            exitProcess: (c) => this.exitProcess(c),
            terminateProcess: (c, r) => this.terminateProcess(c, r),
            getcwd: (b, m) => pathFns.getcwd(b, m),
            lockTable: () => this.lockTable ||= this.allocateLockTable(),
        });

        const ioHost = {
            process: this.process,
            readCString: (p: number, max?: number) => this.readCString(p, max ?? 512),
            setErrno: (e: number) => this.setErrno(e),
            statImpl: (a: number, b: number, w: boolean) => this.statImpl(a, b, w),
            fseek: (a: number, b: number, c: number) => this.fseek(a, b, c),
            ftell: (a: number) => this.ftell(a),
            tell: (a: number) => this.tell(a),
            filelength: (a: number) => this.filelength(a),
            pathOf: (fd: number) => this.fds.get(fd)?.path,
            malloc: (n: number) => this.malloc(n),
            writeCString: (p: number, v: string) => this.writeCString(p, v),
            memset: (p: number, v: number, n: number) => this.memset(p, v, n),
        };
        registerVc9IoExports(exports, ioHost);
        // Last, so the UCRT-shaped entry points are declared over a table that already
        // holds every shared CRT name they delegate to.
        registerUcrtExports(exports, {
            process: this.process,
            free: (p) => this.free(p),
            realloc: (p, n) => this.realloc(p, n),
            calloc: (n, s) => this.calloc(n, s),
            msize: (p) => this.msize(p),
            memset: (d, v, n) => this.memset(d, v, n),
            strdup: (p) => this.strdup(p),
            readCString: (p, max) => this.readCString(p, max),
            readWString: (p, max) => this.readWString(p, max),
            setErrno: (e) => this.setErrno(e),
            terminateProcess: (c, r) => this.terminateProcess(c, r),
            endProcessAfterChain: (c) => this.endProcessAfterChain(c),
            setAppType: (t) => this.setAppType(t),
            registerExitHandler: (fn) => this.registerExitHandler(fn) !== 0,
            stdioFile: (i) => this.stdioFile(i),
            stdStreamIndex: (p) => this.stdStreamIndex(p),
            fileLock: (p) => this.fileLock(p),
            bufferFields: { base: Msvcrt.MSVC_FILE_BASE_OFF, next: 0, count: Msvcrt.MSVC_FILE_CNT_OFF },
            vfprintf: (f, fmt, va, dialect) => this.fprintfCore(f, fmt, new VaListReader(va), dialect),
            fmodeAddr: () => this.fmodeAddr,
            commandLineAddr: () => this.acmdlnAddr,
            newHandler: () => this.newHandlerPtr >>> 0,
            setNewMode: (mode) => { const prev = this.newMode; this.newMode = mode; return prev; },
        });
        registerVcruntimeExports(exports, {
            malloc: (n) => this.malloc(n),
            readCString: (p, max) => this.readCString(p, max),
            writeCString: (p, v) => this.writeCString(p, v),
            terminateProcess: (c, r) => this.terminateProcess(c, r),
            kernel32Export: (name) => resolveHleExportAddress(this.process.dispatcher, "kernel32", name),
        });
        registerVc9SetjmpExports(exports, { process: this.process });
        registerLegacyCrtStringExports(exports);
    }

    reset(): void {
        this.randSeed = 1;
        this.newHandlerPtr = 0;
        this.newMode = 0;
        this.strerrorBuf = 0;
        this.lockTable = 0;
        this.sbhThreshold = 0;
        this.signalState?.restore(NO_SIGNALS);
        this.crtDbgFlag = 0;
        this.tempnamCounter = 0;
        this.exitHandlers.length = 0;
        this.exitChainRunning = false;
        this.fds.clear();
        this.temporaryFiles.clear();
        this.fdHandles.clear();
        this.handleFds.clear();
        this.fdNext = 3;
        this.crtAllocations.clear();
        this.appType = 0;
        this.userMathErrHandler = 0;
        this.controlFpDnBits = 0x00000000;
        this.currentLocale = "C";
        this.localeAddr = 0;
        this.lconvAddr = 0;
        if (this.errnoAddr) {
            Mem.writeUint32(this.errnoAddr, 0);
        }
        if (this.fmodeAddr) {
            Mem.writeUint32(this.fmodeAddr, 0);
        }
        if (this.commodeAddr) {
            Mem.writeUint32(this.commodeAddr, 0);
        }
    }

    reregisterExports(_process: Process): void {
        // Zero addresses so ensureRuntimeStorage re-allocates after reset freed the memory
        // — including the CRT's static time scratch, which lives in other modules.
        resetCrtTimeStatics();
        resetCrtConvStatics();
        this.timezoneState = null;
        this.errnoAddr = 0;
        this.pctypeVarAddr = 0;
        this.pctypeTableAddr = 0;
        this.caseLowerTableAddr = 0;
        this.caseUpperTableAddr = 0;
        this.mbCurMaxAddr = 0;
        this.fmodeAddr = 0;
        this.commodeAddr = 0;
        this.acmdlnAddr = 0;
        this.arg0Addr = 0;
        this.argvVectorAddr = 0;
        this.argcAddr = 0;
        this.argvPtrVarAddr = 0;
        this.dosErrnoAddr = 0;
        this.mbctypeAddr = 0;
        this.ehPrologAddr = 0;
        this.envpVectorAddr = 0;
        this.environVarAddr = 0;
        this.crtEnvironment = null;
        this.iobAddr = 0;
        this.pioinfoAddr = 0;
        this.badioinfoAddr = 0;
        this.lcCodepageAddr = 0;
        this.osVerVarsAddr = 0;
        this.acmdlnVarAddr = 0;
        this.adjustFdivAddr = 0;
        this.hugeValAddr = 0;
        this.qsortCodeAddr = 0;
        this.bsearchCodeAddr = 0;
        this.exceptionClassesAddr = 0;
        this.guestDataAddr = 0;
        this.localeAddr = 0;
        this.lconvAddr = 0;

        this.ensureRuntimeStorage();
        this.registerDataExports();
    }

    private ensureRuntimeStorage(): void {
        if (!this.timezoneState) {
            this.timezoneState = new MsvcrtTimezoneState({
                alloc: bytes => this.process.memory.alloc(bytes, "THUNK_DATA", "rw"),
                environmentTZ: () => [...(this.process.environment ?? new Map())].find(([key]) => key.toUpperCase() === "TZ")?.[1],
                windowsTimezone: readWindowsTimezoneSnapshot,
            });
        }
        if (this.errnoAddr === 0) {
            this.errnoAddr = this.process.memory.alloc(4, "THUNK_DATA", "rw");
            Mem.writeUint32(this.errnoAddr, 0);
        }
        if (this.mbCurMaxAddr === 0) {
            this.mbCurMaxAddr = this.process.memory.alloc(4, "THUNK_DATA", "rw");
            Mem.writeUint32(this.mbCurMaxAddr, 1);
        }
        if (this.lcCodepageAddr === 0) {
            this.lcCodepageAddr = this.process.memory.alloc(4, "THUNK_DATA", "rw");
            Mem.writeUint32(this.lcCodepageAddr, EmulatorConfig.getInstance().ansiCodePage);
        }
        if (this.osVerVarsAddr === 0) {
            this.osVerVarsAddr = this.process.memory.alloc(16, "THUNK_DATA", "rw");
            const { major, minor, build } = EmulatorConfig.getInstance().osVersion;
            Mem.writeUint32(this.osVerVarsAddr, build & 0xffff);          // _osver
            Mem.writeUint32(this.osVerVarsAddr + 4, major);               // _winmajor
            Mem.writeUint32(this.osVerVarsAddr + 8, minor);               // _winminor
            Mem.writeUint32(this.osVerVarsAddr + 12, (major << 8) | minor); // _winver
        }
        if (this.fmodeAddr === 0) {
            this.fmodeAddr = this.process.memory.alloc(4, "THUNK_DATA", "rw");
            Mem.writeUint32(this.fmodeAddr, 0);
        }
        if (this.commodeAddr === 0) {
            this.commodeAddr = this.process.memory.alloc(4, "THUNK_DATA", "rw");
            Mem.writeUint32(this.commodeAddr, 0);
        }
        if (this.acmdlnAddr === 0) {
            this.acmdlnAddr = this.process.memory.alloc(2048, "THUNK_DATA", "rw");
            // Populate with actual command line if available (e.g. after system.reset())
            const system = System.getInstance();
            const exeName = system.executableName || "";
            const args = system.executableArgs || "";
            const cmdLine = exeName ? (args ? `${exeName} ${args}` : exeName) : "";
            this.writeCString(this.acmdlnAddr, cmdLine);
        }
        if (this.arg0Addr === 0) {
            this.arg0Addr = this.process.memory.alloc(512, "THUNK_DATA", "rw");
            this.writeCString(this.arg0Addr, "");
        }
        if (this.argvVectorAddr === 0) {
            this.argvVectorAddr = this.process.memory.alloc(8, "THUNK_DATA", "rw");
            Mem.writeUint32(this.argvVectorAddr, 0);
            Mem.writeUint32(this.argvVectorAddr + 4, 0);
        }
        if (this.argcAddr === 0) {
            this.argcAddr = this.process.memory.alloc(4, "THUNK_DATA", "rw");
            Mem.writeUint32(this.argcAddr, 1);
        }
        if (this.argvPtrVarAddr === 0) {
            this.argvPtrVarAddr = this.process.memory.alloc(4, "THUNK_DATA", "rw");
            Mem.writeUint32(this.argvPtrVarAddr, this.argvVectorAddr);
        }
        if (this.dosErrnoAddr === 0) {
            this.dosErrnoAddr = this.process.memory.alloc(4, "THUNK_DATA", "rw");
            Mem.writeUint32(this.dosErrnoAddr, 0);
        }
        if (this.mbctypeAddr === 0) {
            // _mbctype[257]: lead-byte table for DBCS; SBCS → all zeros.
            this.mbctypeAddr = this.process.memory.alloc(257, "THUNK_DATA", "rw");
            Mem.writeBytes(this.mbctypeAddr, new Uint8Array(257));
        }
        if (this.envpVectorAddr === 0) {
            this.envpVectorAddr = this.process.memory.alloc(4, "THUNK_DATA", "rw");
            Mem.writeUint32(this.envpVectorAddr, 0);
        }
        if (this.environVarAddr === 0) {
            this.environVarAddr = this.process.memory.alloc(4, "THUNK_DATA", "rw");
            Mem.writeUint32(this.environVarAddr, this.envpVectorAddr);
        }
        if (!this.crtEnvironment) {
            this.crtEnvironment = new CrtEnvironment(this.process.environment ?? new Map(), {
                alloc: size => this.process.memory.alloc(size),
                free: ptr => this.process.memory.free(ptr),
                setErrno: value => this.setErrno(value),
                publish: vector => {
                    this.envpVectorAddr = vector;
                    Mem.writeUint32(this.environVarAddr, vector);
                },
            });
            this.crtEnvironment.vector();
        }
        if (this.iobAddr === 0) {
            const files = 3 * Msvcrt.MSVC_FILE_SIZE, size = files + 3 * GUEST_LOCK_SIZE;
            this.iobAddr = this.process.memory.alloc(size, "THUNK_DATA", "rw");
            Mem.writeBytes(this.iobAddr, new Uint8Array(size));
            for (let i = 0; i < 3; i++) initGuestLock(this.iobAddr + files + i * GUEST_LOCK_SIZE);
        }
        if (this.pioinfoAddr === 0) {
            this.pioinfoAddr = this.process.memory.alloc(4, "THUNK_DATA", "rw");
            Mem.writeUint32(this.pioinfoAddr, 0);
        }
        if (this.badioinfoAddr === 0) {
            this.badioinfoAddr = this.process.memory.alloc(0x20, "THUNK_DATA", "rw");
            Mem.writeBytes(this.badioinfoAddr, new Uint8Array(0x20));
        }
        if (this.pctypeTableAddr === 0) {
            // Allocate the actual ctype table (256 entries × 2 bytes = 512 bytes)
            this.pctypeTableAddr = this.process.memory.alloc(512, "THUNK_DATA", "rw");
            const table = new Uint8Array(512);
            for (let i = 0; i < 256; i++) {
                const flags = this.computeCtypeFlags(i);
                table[i * 2] = flags & 0xff;
                table[i * 2 + 1] = (flags >>> 8) & 0xff;
            }
            Mem.writeBytes(this.pctypeTableAddr, table);

            // Allocate the pointer variable that points to the table
            // __p__pctype() returns unsigned short** — a pointer TO _pctype,
            // which is itself a pointer to the table
            this.pctypeVarAddr = this.process.memory.alloc(4, "THUNK_DATA", "rw");
            Mem.writeUint32(this.pctypeVarAddr, this.pctypeTableAddr);
        }
        if (this.caseLowerTableAddr === 0) {
            this.caseLowerTableAddr = this.process.memory.alloc(256, "THUNK_DATA", "rw");
            this.caseUpperTableAddr = this.process.memory.alloc(256, "THUNK_DATA", "rw");
            this.buildCaseTables();
        }
    }

    /**
     * (Re)populate the tolower/toupper LUTs for the currently active locale. 0-0x7F is always
     * ASCII; 0x80-0xFF is identity in the "C" locale and the ANSI codepage's single-byte
     * case-folding once a non-"C" locale is active (e.g. CP1251 Cyrillic А-Я↔а-я, Ё↔ё).
     * Trap-free: the inline stubs and the JS fallbacks both read the result of this build.
     */
    private buildCaseTables(): void {
        if (!this.caseLowerTableAddr || !this.caseUpperTableAddr) return;
        const lower = new Uint8Array(256);
        const upper = new Uint8Array(256);
        for (let i = 0; i < 256; i++) { lower[i] = i; upper[i] = i; }
        for (let i = 0x41; i <= 0x5a; i++) lower[i] = i + 0x20; // 'A'..'Z' -> 'a'..'z'
        for (let i = 0x61; i <= 0x7a; i++) upper[i] = i - 0x20; // 'a'..'z' -> 'A'..'Z'

        const localeActive = this.localeOf(LC_CTYPE).toUpperCase() !== "C";
        if (localeActive) {
            try {
                const dec = getCodePageDecoder(EmulatorConfig.getInstance().ansiCodePage);
                // Decode every byte once; build a reverse (unicode char -> lowest codepage byte) map.
                const uni: string[] = new Array(256);
                const rev = new Map<string, number>();
                for (let b = 0; b < 256; b++) {
                    const s = dec.decode(new Uint8Array([b]));
                    uni[b] = s;
                    // Skip U+FFFD: undefined/lead bytes (all of CP932 0x81-0xFE, CP1252
                    // 0x81/0x8D/0x8F/0x90/0x9D) decode to the replacement char. Mapping
                    // it into `rev` would fold every such byte to the first one instead
                    // of leaving it as identity → mangled high/DBCS bytes.
                    if (s.length === 1 && s !== "�" && !rev.has(s)) rev.set(s, b);
                }
                for (let i = 0x80; i < 256; i++) {
                    const ch = uni[i];
                    if (!ch || ch.length !== 1 || ch === "�") continue;
                    const lc = ch.toLowerCase();
                    const uc = ch.toUpperCase();
                    if (lc.length === 1 && rev.has(lc)) lower[i] = rev.get(lc)!;
                    if (uc.length === 1 && rev.has(uc)) upper[i] = rev.get(uc)!;
                }
            } catch { /* keep ASCII-only high range */ }
        }
        Mem.writeBytes(this.caseLowerTableAddr, lower);
        Mem.writeBytes(this.caseUpperTableAddr, upper);
    }

    /**
     * Guest addresses of the 256-byte lower/upper case LUTs (ensures they're allocated+built).
     * pe-loader reads these to emit the trap-free inline tolower/toupper stubs.
     */
    /** Read a guest ANSI string with this CRT's active code page. For sibling HLE
     *  modules (msvcp*) that must not carry a second decoder. */
    readGuestCString(ptr: number, maxLen: number): string {
        return this.readCString(ptr, maxLen);
    }

    /** End the guest process the way the CRT's own fatal paths do. */
    terminateGuestProcess(code: number, reason: string): ThunkResult {
        return this.terminateProcess(code, reason);
    }

    /** What the guest stubs of crt-char-stubs.ts refer to: the 256 words of character classes, errno and _doserrno. */
    getCharStubAddresses(): { ctypeTable: number; errno: number; dosErrno: number } {
        this.ensureRuntimeStorage();
        return { ctypeTable: this.pctypeTableAddr, errno: this.errnoAddr, dosErrno: this.dosErrnoAddr };
    }

    getCaseTableAddrs(): { lower: number; upper: number } {
        if (this.caseLowerTableAddr === 0) this.ensureRuntimeStorage();
        return { lower: this.caseLowerTableAddr, upper: this.caseUpperTableAddr };
    }

    /**
     * Register data exports (global variables) with the ThunkGenerator.
     * These are PE imports accessed as data (mov eax, [__imp_X]; mov eax, [eax])
     * rather than called as functions. The IAT must point to the variable address.
     */
    private registerDataExports(): void {
        const tg = this.process.thunkGenerator;
        if (!tg?.registerDataExport) return;

        // _acmdln: char* variable pointing to command line string
        if (this.acmdlnVarAddr === 0) {
            this.acmdlnVarAddr = this.process.memory.alloc(4, "THUNK_DATA", "rw");
            Mem.writeUint32(this.acmdlnVarAddr, this.acmdlnAddr);
        }
        tg.registerDataExport("msvcrt", "_acmdln", this.acmdlnVarAddr);

        // _adjust_fdiv: int variable (0 = no Pentium FDIV bug)
        if (this.adjustFdivAddr === 0) {
            this.adjustFdivAddr = this.process.memory.alloc(4, "THUNK_DATA", "rw");
            Mem.writeUint32(this.adjustFdivAddr, 0);
        }
        tg.registerDataExport("msvcrt", "_adjust_fdiv", this.adjustFdivAddr);

        // _HUGE: the double the CRT exports as data (math.h: #define HUGE_VAL _HUGE) —
        // math code compares results against it (overflow test) and reads it, never calls
        // it. MSVC's value is +infinity, NOT DBL_MAX: our own math handlers return JS
        // Infinity on overflow, so DBL_MAX here makes `result == HUGE_VAL` — the standard
        // overflow test — silently false forever.
        if (this.hugeValAddr === 0) {
            this.hugeValAddr = this.process.memory.alloc(8, "THUNK_DATA", "rw");
            Mem.writeUint32(this.hugeValAddr, 0x00000000);      // +INF = 0x7FF00000_00000000
            Mem.writeUint32(this.hugeValAddr + 4, 0x7ff00000);
        }
        tg.registerDataExport("msvcrt", "_HUGE", this.hugeValAddr);
        tg.registerDataExport("msvcrt", "_timezone", this.timezoneState!.timezone);
        tg.registerDataExport("msvcrt", "_daylight", this.timezoneState!.daylight);
        tg.registerDataExport("msvcrt", "_dstbias", this.timezoneState!.dstbias);
        tg.registerDataExport("msvcrt", "_tzname", this.timezoneState!.tzname);

        // _environ aliases: exported CRT environment pointer.
        tg.registerDataExport("msvcrt", "_environ", this.environVarAddr);
        tg.registerDataExport("msvcrt", "__environ", this.environVarAddr);
        tg.registerDataExport("msvcrt", "_environ_dll", this.environVarAddr);
        tg.registerDataExport("msvcrt", "_iob", this.iobAddr);
        tg.registerDataExport("msvcrt", "__pioinfo", this.pioinfoAddr);
        tg.registerDataExport("msvcrt", "__badioinfo", this.badioinfoAddr);
        tg.registerDataExport("msvcrt", "_mbctype", this.mbctypeAddr);

        // Locale/ctype/OS variables the CRT exports as data. A DLL linked against
        // msvcrt reads them directly (MB_CUR_MAX, isX() via _pctype[c]); resolving one
        // to a call stub hands back executable bytes as the value, and the import of a
        // name with no argCount aborts the whole LoadLibrary.
        tg.registerDataExport("msvcrt", "__mb_cur_max", this.mbCurMaxAddr);
        tg.registerDataExport("msvcrt", "_pctype", this.pctypeVarAddr);
        tg.registerDataExport("msvcrt", "__lc_codepage", this.lcCodepageAddr);
        tg.registerDataExport("msvcrt", "_osver", this.osVerVarsAddr);
        tg.registerDataExport("msvcrt", "_winmajor", this.osVerVarsAddr + 4);
        tg.registerDataExport("msvcrt", "_winminor", this.osVerVarsAddr + 8);
        tg.registerDataExport("msvcrt", "_winver", this.osVerVarsAddr + 12);
        tg.registerDataExport("msvcrt", "_fmode", this.fmodeAddr);
        tg.registerDataExport("msvcrt", "_commode", this.commodeAddr);

        if (this.ehPrologAddr === 0) {
            this.ehPrologAddr = ensureNativeEHProlog(this.process);
        }
        if (this.ehPrologAddr) {
            tg.registerDataExport("msvcrt", "_EH_prolog", this.ehPrologAddr);
        }

        // Native x86 qsort (insertion sort) — shared with crtdll
        if (this.qsortCodeAddr === 0) {
            this.qsortCodeAddr = ensureNativeQsort(this.process);
        }
        if (this.qsortCodeAddr) {
            tg.registerDataExport("msvcrt", "qsort", this.qsortCodeAddr);
            // SS2 imports qsort/bsearch via msvcr90.dll — IAT must point at native code, not the JS ()=>0 stub.
            tg.registerDataExport("msvcr90", "qsort", this.qsortCodeAddr);
        }

        // Native x86 bsearch (binary search calling the guest comparator in guest space)
        if (this.bsearchCodeAddr === 0) {
            this.bsearchCodeAddr = ensureNativeCBsearch(this.process);
        }
        if (this.bsearchCodeAddr) {
            tg.registerDataExport("msvcrt", "bsearch", this.bsearchCodeAddr);
            tg.registerDataExport("msvcr90", "bsearch", this.bsearchCodeAddr);
        }

        if (this.exceptionClassesAddr === 0) this.exceptionClassesAddr = this.exceptionClasses.publish(this.process);
        this.exceptionClasses.registerDataExports(this.process);

        if (tg.getDataExportAddress("msvcrt", "_chkesp") === undefined) {
            tg.registerDataExport("msvcrt", "_chkesp", writeChkesp(tg, this.process.getCurrentMemory()));
        }

        tg.registerDataExport("msvcrt", "_sys_nerr", this.guestData("sysNerr"));
        tg.registerDataExport("msvcrt", "_sys_errlist", this.guestData("sysErrlist"));

        Logger.log(LogCategory.SYSTEM,
            `MSVCRT data exports: _acmdln var=0x${this.acmdlnVarAddr.toString(16)} -> str=0x${this.acmdlnAddr.toString(16)}, ` +
            `_adjust_fdiv=0x${this.adjustFdivAddr.toString(16)}, _environ=0x${this.environVarAddr.toString(16)}`);
    }

    private guestData(field: CrtGuestDataField): number {
        this.guestDataAddr ||= allocateCrtGuestData(bytes => this.process.memory.alloc(bytes, "THUNK_DATA", "rw"));
        return crtGuestDataAddress(this.guestDataAddr, field);
    }

    private errno(): number {
        return this.errnoAddr ? (Mem.readInt32(this.errnoAddr) ?? 0) : 0;
    }

    private setErrno(value: number): boolean {
        if (!this.errnoAddr) return false;
        Mem.writeUint32(this.errnoAddr, value >>> 0);
        return true;
    }

    private static readonly MB_CP_LOCALE = -1;
    private static readonly MB_CP_OEM = -2;
    private static readonly MB_CP_ANSI = -3;
    // @transient(constant code page table)
    private static readonly DBCS_CODE_PAGES = new Set([
        932, 936, 949, 950, 1361, 50225, 50227, 50229, 51932, 51936, 51949, 52936, 54936,
    ]);
    // @transient(constant code page table)
    private static readonly VALID_MB_CODE_PAGES = new Set([
        437, 850, 874, 932, 936, 949, 950, 1250, 1251, 1252, 1253, 1254, 1255, 1256, 1257, 1258,
        28591, 65001, 1361,
    ]);

    /** int _setmbcp(int codepage) — set CRT multibyte code page; updates __mb_cur_max. */
    private setMbcp(codepage: number): number {
        this.ensureRuntimeStorage();
        const config = EmulatorConfig.getInstance();
        let resolved = codepage | 0;

        if (resolved === Msvcrt.MB_CP_ANSI) {
            resolved = config.ansiCodePage;
        } else if (resolved === Msvcrt.MB_CP_OEM) {
            resolved = config.oemCodePage;
        } else if (resolved === Msvcrt.MB_CP_LOCALE) {
            resolved = config.ansiCodePage;
        }

        if (resolved <= 0 || !Msvcrt.VALID_MB_CODE_PAGES.has(resolved)) {
            this.setErrno(22); // EINVAL
            return -1;
        }

        // A double-byte page is the CRT's own matter, as on Windows: the A functions of the system,
        // and with them the names of files, stay with the page they had.
        const separate = resolved !== config.ansiCodePage
            && !(isSingleByteCodePage(resolved) && isSingleByteCodePage(config.ansiCodePage));
        config.crtCodePage = separate ? resolved : 0;

        // The trap-free locale/MBWC stubs and the JS answer cache were built from the page
        // that was current when kernel32 was loaded. Retire both before the config moves, or
        // the guest-side tier keeps translating with the old LUT while JS uses the new one.
        if (!separate && resolved !== config.ansiCodePage) {
            const mem = getMemory(this.process.v86);
            if (mem) {
                retireLocaleStubTable(mem);
                retireMbwcStubTable(mem);
            }
            invalidateLocaleCache();
        }

        if (!separate) config.ansiCodePage = resolved;
        hypercallDataManager.refreshMultibyteHandlers();
        const mbCurMax = Msvcrt.DBCS_CODE_PAGES.has(resolved) ? 2 : 1;
        Mem.writeUint32(this.mbCurMaxAddr, mbCurMax);
        Mem.writeUint32(this.lcCodepageAddr, resolved);

        if (this.mbctypeAddr) {
            Mem.writeBytes(this.mbctypeAddr, new Uint8Array(257));
        }
        // Keep the case LUTs consistent with the now-active codepage (effective only while a
        // non-"C" locale is set — buildCaseTables gates the 0x80-0xFF range on that).
        this.buildCaseTables();

        Logger.verbose(LogCategory.SYSTEM, `_setmbcp(${codepage}) -> cp=${resolved}, mb_cur_max=${mbCurMax}`);
        return 0;
    }

    /** int _getmbcp(void) — the active multibyte code page, or 0 when the locale is SBCS. */
    private getMbcp(): number {
        const cp = EmulatorConfig.getInstance().multibyteCodePage;
        return Msvcrt.DBCS_CODE_PAGES.has(cp) ? cp : 0;
    }

    private allocateLockTable(): number {
        const bytes = 4 * CRT_LOCK_COUNT, table = this.process.memory.alloc(bytes, "THUNK_DATA", "rw");
        Mem.writeBytes(table, new Uint8Array(bytes));
        return table;
    }

    private perror(prefixPtr: number): void {
        const prefix = prefixPtr ? this.readCString(prefixPtr, 512) : "";
        const msg = crtErrorText(this.errno());
        const line = prefix ? `${prefix}: ${msg}` : msg;
        Logger.warn(LogCategory.SYSTEM, `perror: ${line}`);
    }

    private setAppType(appType: number): number {
        this.appType = appType | 0;
        return 0;
    }

    private setUserMathErr(handlerPtr: number): number {
        this.userMathErrHandler = handlerPtr >>> 0;
        return 0;
    }

    private getMainArgs(argcPtr: number, argvPtr: number, envPtr: number, _doWildCard: number, _startupInfo: number): number {
        const system = System.getInstance();
        const exeName = system.executableName || "app.exe";
        const args = system.executableArgs || "";
        const cmdLine = args ? `${exeName} ${args}` : exeName;

        this.writeCString(this.acmdlnAddr, cmdLine);
        // Update the pointer variable so data import reads see the correct address
        if (this.acmdlnVarAddr) {
            Mem.writeUint32(this.acmdlnVarAddr, this.acmdlnAddr);
        }
        this.writeCString(this.arg0Addr, exeName);

        Mem.writeUint32(this.argvVectorAddr, this.arg0Addr >>> 0);
        Mem.writeUint32(this.argvVectorAddr + 4, 0);
        if (this.argcAddr) Mem.writeUint32(this.argcAddr, 1);
        if (this.argvPtrVarAddr) Mem.writeUint32(this.argvPtrVarAddr, this.argvVectorAddr >>> 0);
        if (this.environVarAddr) {
            Mem.writeUint32(this.environVarAddr, this.envpVectorAddr >>> 0);
        }

        if (argcPtr) Mem.writeUint32(argcPtr, 1);
        if (argvPtr) Mem.writeUint32(argvPtr, this.argvVectorAddr >>> 0);
        if (envPtr) Mem.writeUint32(envPtr, this.envpVectorAddr >>> 0);
        if (_startupInfo) Mem.writeUint32(_startupInfo, 0); // newmode = 0
        return 0;
    }

    private xcptFilter(xcptNum: number, xcptInfo: number): number {
        const inputCode = xcptNum >>> 0;
        let effectiveCode = inputCode;
        let exceptionFlags = 0;

        if (xcptInfo) {
            const recPtr = Mem.readUint32(xcptInfo >>> 0) ?? 0;
            if (recPtr) {
                const recCode = Mem.readUint32(recPtr) ?? 0;
                exceptionFlags = Mem.readUint32((recPtr + 4) >>> 0) ?? 0;
                if (recCode !== 0) {
                    effectiveCode = recCode >>> 0;
                }
            }
        }

        const EXCEPTION_NONCONTINUABLE = 0x1;
        const nonContinuable = (exceptionFlags & EXCEPTION_NONCONTINUABLE) !== 0;
        const isNtError = (effectiveCode & 0xC0000000) === 0xC0000000;

        // VC6-compatible behavior for hardware faults used by CRT startup wrappers:
        // fatal hardware exceptions => EXECUTE_HANDLER.
        switch (effectiveCode) {
            case 0x80000003: // STATUS_BREAKPOINT
            case 0x80000004: // STATUS_SINGLE_STEP
                return nonContinuable ? 0 : -1; // ContinueExecution if allowed

            case 0xC0000005: // STATUS_ACCESS_VIOLATION
            case 0xC0000006: // STATUS_IN_PAGE_ERROR
            case 0xC000001D: // STATUS_ILLEGAL_INSTRUCTION
            case 0xC0000025: // STATUS_NONCONTINUABLE_EXCEPTION
            case 0xC000008C: // STATUS_ARRAY_BOUNDS_EXCEEDED
            case 0xC000008D: // STATUS_FLOAT_DENORMAL_OPERAND
            case 0xC000008E: // STATUS_FLOAT_DIVIDE_BY_ZERO
            case 0xC000008F: // STATUS_FLOAT_INEXACT_RESULT
            case 0xC0000090: // STATUS_FLOAT_INVALID_OPERATION
            case 0xC0000091: // STATUS_FLOAT_OVERFLOW
            case 0xC0000092: // STATUS_FLOAT_STACK_CHECK
            case 0xC0000093: // STATUS_FLOAT_UNDERFLOW
            case 0xC0000094: // STATUS_INTEGER_DIVIDE_BY_ZERO
            case 0xC0000095: // STATUS_INTEGER_OVERFLOW
            case 0xC0000096: // STATUS_PRIVILEGED_INSTRUCTION
            case 0xC00000FD: // STATUS_STACK_OVERFLOW
            case 0xC000013A: // STATUS_CONTROL_C_EXIT
                return 1; // EXCEPTION_EXECUTE_HANDLER
        }

        if (isNtError) {
            return 1;
        }
        return 0; // EXCEPTION_CONTINUE_SEARCH
    }

    private crtSetDbgFlag(newFlag: number): number {
        const prev = this.crtDbgFlag | 0;
        this.crtDbgFlag = newFlag | 0;
        return prev;
    }

    private crtDbgReport(mem: Uint8Array, args: number[], wide: boolean): number {
        const reportType = args[0] >>> 0;
        const filePtr = args[1] >>> 0;
        const line = args[2] | 0;
        const modulePtr = args[3] >>> 0;
        const formatPtr = args[4] >>> 0;
        const file = filePtr ? (wide ? Marshaler.readWideString(mem, filePtr) : Marshaler.readString(mem, filePtr)) : "";
        const moduleName = modulePtr ? (wide ? Marshaler.readWideString(mem, modulePtr) : Marshaler.readString(mem, modulePtr)) : "";
        const format = formatPtr ? (wide ? Marshaler.readWideString(mem, formatPtr) : Marshaler.readString(mem, formatPtr)) : "";
        Logger.warn(
            LogCategory.SYSTEM,
            `_CrtDbgReport${wide ? "W" : ""}(type=${reportType}, file="${file}", line=${line}, module="${moduleName}", fmt="${format}")`
        );
        // 0 = do not break into debugger, continue execution.
        return 0;
    }

    private crtAssert(mem: Uint8Array, args: number[], wide: boolean): number {
        const exprPtr = args[0] >>> 0;
        const filePtr = args[1] >>> 0;
        const line = args[2] | 0;
        const expr = exprPtr ? (wide ? Marshaler.readWideString(mem, exprPtr) : Marshaler.readString(mem, exprPtr)) : "";
        const file = filePtr ? (wide ? Marshaler.readWideString(mem, filePtr) : Marshaler.readString(mem, filePtr)) : "";
        Logger.error(LogCategory.SYSTEM, `_assert${wide ? "W" : ""}: "${expr}" at ${file}:${line}`);
        // Compatibility mode: do not abort process.
        return 0;
    }

    /**
     * atexit/_onexit registration. The CRT keeps ONE process-wide table and runs it
     * LIFO from exit(); returning the pointer without recording it is the shape that
     * loses every "flush my state on the way out" handler — games persist settings
     * from here far more often than from their own quit path.
     */
    private registerExitHandler(fn: number): number {
        const target = fn >>> 0;
        if (!target) return 0;
        if (this.exitHandlers.length >= Msvcrt.MAX_EXIT_HANDLERS) {
            Logger.warn(LogCategory.SYSTEM, `_onexit: table full (${Msvcrt.MAX_EXIT_HANDLERS}), dropping 0x${target.toString(16)}`);
            return 0;
        }
        this.exitHandlers.push(target);
        return target;
    }

    /** The last step of a callback chain that ends the process: there is no caller to return to. */
    private endProcessAfterChain(exitCode: number): null {
        Logger.log(LogCategory.SYSTEM, `msvcrt: callback chain done, exit code 0x${(exitCode >>> 0).toString(16)}`);
        this.beginProcessExit(exitCode >>> 0);
        this.process.dispatcher.parkTerminatedThreadAtSpinLoop();
        return null;
    }

    /** Terminating half of exit(), shared with the atexit chain's terminal step. */
    private beginProcessExit(exitCode: number): void {
        // CRT termination ends every thread in this process, while children survive.
        // Reuse ExitProcess's hand-off and durability barrier after the CRT's own
        // callback chain; ending only the calling thread loses a launcher's live child.
        shutdownProcess(exitCode);
    }

    private exitProcess(code: number): ThunkResult {
        const exitCode = code >>> 0;
        Logger.log(LogCategory.SYSTEM, `msvcrt.exit(code=0x${exitCode.toString(16)})`);
        this.beginProcessExit(exitCode);
        return { value: 0, terminated: true };
    }

    /**
     * exit(): run the atexit/_onexit table (LIFO, cdecl, no args) as a guest-callback
     * chain, then terminate — the CRT's own order. _exit()/ExitProcess deliberately
     * skip the table, so they still go straight to exitProcess.
     *
     * The chain is the same mechanism as _initterm's static-ctor chain, but its
     * terminal step cannot return a value: `exit` is noreturn, so completing the
     * suspended frame would resume the guest on the byte after `call exit`. It
     * terminates and parks at the spin loop instead, returning null so the callback
     * manager leaves the CPU exactly as we left it.
     */
    private exitWithHandlers(code: number): ThunkResult {
        const exitCode = code >>> 0;
        const skip = (globalThis as { __noExitChain?: unknown }).__noExitChain === true;
        if (skip || this.exitChainRunning || this.exitHandlers.length === 0) {
            return this.exitProcess(exitCode);
        }
        const cpu = getCPU(this.process.v86);
        const callbackManager = this.process.dispatcher.callbackManager;
        if (!cpu || !callbackManager) return this.exitProcess(exitCode);

        const pending = this.exitHandlers.length;
        this.exitChainRunning = true;
        Logger.log(LogCategory.SYSTEM, `msvcrt.exit(0x${exitCode.toString(16)}): running ${pending} atexit handler(s)`);

        // cdecl, no args: the thunk stub RETs with 0 cleanup, the caller pops `code`.
        if (!callbackManager.saveSuspendedThunkContext({ esp: readEsp(cpu) }, 0, "CrtExitChain")) {
            this.exitChainRunning = false;
            return this.exitProcess(exitCode);
        }

        let ran = 0;
        const finish = (): null => {
            Logger.log(LogCategory.SYSTEM, `msvcrt.exit: atexit chain done (${ran} handler(s) ran)`);
            return this.endProcessAfterChain(exitCode);
        };
        // Pop rather than iterate a snapshot: a handler may register another one, and
        // the CRT runs those too. The cap bounds a handler that re-registers itself.
        const runNext = (): null => {
            const fn = ran < Msvcrt.MAX_EXIT_HANDLERS ? this.exitHandlers.pop() : undefined;
            if (!fn) return finish();
            ran++;
            try {
                callbackManager.invokeCallback(fn, [], 0, completeThunk, true, "CrtExitChain");
                return null;
            } catch (e) {
                Logger.warn(LogCategory.SYSTEM, `msvcrt.exit: atexit handler 0x${fn.toString(16)} could not be invoked: ${e}`);
                return finish();
            }
        };
        const completeThunk = (_ret: number): number | null => runNext();

        // Either a callback now owns EIP/ESP, or finish() already parked the dead
        // thread; both cases mean "do not RET from this thunk".
        runNext();
        return { value: 0, skipStackCheck: true };
    }

    private terminateProcess(code: number, reason: string): ThunkResult {
        const exitCode = code >>> 0;
        Logger.error(LogCategory.SYSTEM, `${reason} -> terminating process with exitCode=0x${exitCode.toString(16)}`);
        return this.exitProcess(exitCode);
    }

    /** _exec* family: replace current process. We cannot spawn — fail like ENOENT. */
    private execFail(cmdname: string, argv: string[]): number {
        Logger.verbose(LogCategory.SYSTEM,
            `msvcrt: exec(${cmdname}${argv.length ? ` [${argv.join(", ")}]` : ""}) — not supported`);
        this.setErrno(2); // ENOENT — CRT sets this when the target image is unavailable
        return -1;
    }

    private execv(cmdnamePtr: number, argvPtr: number): number {
        const cmdname = cmdnamePtr ? this.readCString(cmdnamePtr, 512) : "";
        const argv: string[] = [];
        if (argvPtr) {
            for (let i = 0; i < 64; i++) {
                const ptr = Mem.readUint32(argvPtr + i * 4) ?? 0;
                if (!ptr) break;
                argv.push(this.readCString(ptr, 512));
            }
        }
        return this.execFail(cmdname, argv);
    }

    private execl(args: number[]): number {
        const cmdnamePtr = args[0] ?? 0;
        const cmdname = cmdnamePtr ? this.readCString(cmdnamePtr, 512) : "";
        const argv: string[] = [];
        for (let i = 1; i < args.length; i++) {
            const ptr = args[i] ?? 0;
            if (!ptr) break;
            argv.push(this.readCString(ptr, 512));
        }
        return this.execFail(cmdname, argv);
    }

    private malloc(size: number): number {
        const bytes = size >>> 0;
        // MSVCRT malloc(0) returns a VALID, unique, freeable non-NULL pointer to a
        // minimum-size block — it does NOT return NULL. Callers routinely do
        // `p = malloc(n); if (!p) <fail>;` (MFC operator new → AfxThrowMemoryException),
        // so handing back NULL for n==0 is misread as OOM. Max Payne's startup script
        // hit exactly this: malloc(0) → NULL → CMemoryException → the engine's top-level
        // catch(...) aborts startup (saves video settings, hides window, exits) even
        // though the heap has ~500 MB free. Allocate a 1-byte block so the pointer is
        // unique and free() still recognizes it; the tracked user size stays 0 (so
        // _msize(malloc(0)) == 0, matching the CRT).
        const allocBytes = bytes === 0 ? 1 : bytes;
        // Reaching JS for a slab-class size means the inline CRT stub's bump pointer
        // overran SLAB_END — same exhaustion signal kernel32 HeapAlloc reacts to.
        // Without this, a CRT-heavy game (Max Payne: ~39k live CRT blocks) pins the
        // slab at its initial size forever and EVERY small malloc/free pays a full
        // JS thunk round-trip.
        if (allocBytes <= HEAP_SMALL_ALLOC_MAX) {
            maybeGrowHeapSlab();
        }
        try {
            const ptr = this.process.memory.allocHeapBlock(allocBytes);
            this.crtAllocations.set(ptr >>> 0, bytes >>> 0);
            return ptr;
        } catch (e) {
            Logger.warn(LogCategory.SYSTEM, `msvcrt.malloc failed: ${e}`);
            this.setErrno(12);
            return 0;
        }
    }

    private free(ptr: number): number {
        if (!ptr) return 0;
        const addr = ptr >>> 0;
        // Slab-resident block (malloc/operator new served by the WASM slab inline
        // stub, or its JS fallback into the shared arena). The active generation is
        // freed in guest code by the inline free stub; blocks reaching JS here belong
        // to a retired generation — treat as a no-op (the bytes stay reserved inside
        // the retired slab until process reset). MUST run before process.memory.free:
        // an interior slab pointer is not a root allocation and would mistarget the
        // enclosing arena. Mirrors kernel32 HeapFree's isInAnySlab guard.
        if (getSlabSizeForPtr(addr) !== undefined) {
            this.crtAllocations.delete(addr);
            return 0;
        }
        if (this.crtAllocations.has(addr)) {
            try {
                this.process.memory.recycle(addr);
                this.crtAllocations.delete(addr);
            } catch (e) {
                Logger.warn(LogCategory.SYSTEM, `msvcrt.free failed: ${e}`);
                this.setErrno(22);
            }
            return 0;
        }
        // Not tracked: a block of HeapAlloc, or one that heap_slab.rs handed out a second time.
        const guestSize = this.process.memory.getSize(addr);
        if (guestSize !== undefined) {
            try {
                this.process.memory.recycle(addr);
            } catch (e) {
                Logger.warn(LogCategory.SYSTEM, `msvcrt.free failed: ${e}`);
                this.setErrno(22);
            }
            return 0;
        }
        if (addr >= 0x10000) {
            Logger.warn(LogCategory.SYSTEM, `msvcrt.free ignored non-CRT pointer 0x${addr.toString(16)}`);
        }
        this.setErrno(22);
        return 0;
    }

    private calloc(count: number, size: number): number {
        const total = (count >>> 0) * (size >>> 0);
        // Overflow: count*size that doesn't fit in 32 bits can't be satisfied. Real
        // MSVCRT calloc returns NULL here; without this guard malloc() below wraps the
        // request via `total >>> 0` (e.g. 0x1_0000_0000 → 0 → a 1-byte block since
        // malloc(0) now returns non-NULL) while memset() zeroes the full untruncated
        // `total` bytes → heap corruption. (See malloc(0) semantics below.)
        if (total > 0xffffffff) { this.setErrno(12 /* ENOMEM */); return 0; }
        // calloc(0,x)/calloc(x,0): like malloc(0), the CRT returns a valid non-NULL
        // (freeable) block, not NULL. Route through malloc(0) so callers that check
        // the result don't misread it as failure (see malloc()).
        if (!total) return this.malloc(0);
        const ptr = this.malloc(total);
        if (ptr) this.memset(ptr, 0, total);
        return ptr;
    }

    private realloc(ptr: number, size: number): number {
        const bytes = size >>> 0;
        if (!ptr) return this.malloc(bytes);
        if (bytes === 0) {
            this.free(ptr);
            return 0;
        }
        const addr = ptr >>> 0;
        // Size resolution mirrors kernel32 HeapReAlloc/HeapSize: slab block first
        // (sub-allocations inside the WASM arena are NOT tracked in crtAllocations),
        // then the JS-tracked process.memory allocation.
        const slabSize = getSlabSizeForPtr(addr);
        const oldSize = slabSize !== undefined ? slabSize : this.process.memory.getSize(ptr);
        if (oldSize === undefined) {
            if (!this.crtAllocations.has(addr)) {
                Logger.error(LogCategory.SYSTEM,
                    `msvcrt.realloc: invalid non-CRT pointer 0x${addr.toString(16)}`);
                this.setErrno(22);
                return 0;
            }
            Logger.error(LogCategory.SYSTEM,
                `msvcrt.realloc: invalid pointer 0x${ptr.toString(16)}, getSize returned undefined`);
            this.crtAllocations.delete(addr);
            return 0;
        }
        // In-place when the existing capacity already holds the new size (the slab
        // rounds up to its bin size, process.memory rounds up to >=8).
        if (oldSize >= bytes) return ptr;
        const newPtr = this.malloc(bytes);
        if (!newPtr) return 0;
        this.memcpy(newPtr, ptr, oldSize);
        // NOTE: freeing an active-gen slab block from JS is a no-op (see free()), so
        // the old block stays reserved inside the slab until process reset — the same
        // bounded leak kernel32 HeapReAlloc-move accepts. Non-slab blocks free fully.
        this.free(ptr);
        return newPtr;
    }

    private memset(dest: number, value: number, length: number): number {
        const size = length >>> 0;
        if (!dest || size === 0) return dest >>> 0;
        const byteVal = value & 0xff;
        const chunk = new Uint8Array(Math.min(4096, size));
        chunk.fill(byteVal);
        let offset = 0;
        while (offset < size) {
            const slice = chunk.subarray(0, Math.min(chunk.length, size - offset));
            Mem.writeBytes(dest + offset, slice);
            offset += slice.length;
        }
        return dest >>> 0;
    }

    private memcpy(dest: number, src: number, length: number): number {
        const size = length >>> 0;
        if (!dest || !src || size === 0) return dest >>> 0;
        Mem.memcpy(dest, src, size);
        return dest >>> 0;
    }

    private memmove(dest: number, src: number, length: number): number {
        const size = length >>> 0;
        if (!dest || !src || size === 0) return dest >>> 0;
        // One native memmove — Mem.memmove is overlap-correct, so no staging copy.
        Mem.memmove(dest, src, size);
        return dest >>> 0;
    }

    private strlen(ptr: number): number {
        if (!ptr) return 0;
        return scanCString(ptr).length;
    }

    private strcpy(dest: number, src: number): number {
        const scan = src ? scanCString(src) : null;
        if (dest && scan?.terminated) {
            Mem.memmove(dest, src, scan.length + 1);
            return dest >>> 0;
        }
        this.appendBytes(dest, src, scan ? scan.length : 0);
        return dest >>> 0;
    }

    private strncpy(dest: number, src: number, count: number): number {
        const max = count >>> 0;
        if (!dest || max === 0) return dest >>> 0;
        const padded = new Uint8Array(max);
        if (src) padded.set(readAnsiBytes(src, max) ?? []);
        Mem.writeBytes(dest, padded);
        return dest >>> 0;
    }

    private strcat(dest: number, src: number): number {
        this.appendBytes(dest + this.strlen(dest), src, 0x100000);
        return dest >>> 0;
    }

    private strncat(dest: number, src: number, count: number): number {
        this.appendBytes(dest + this.strlen(dest), src, count >>> 0);
        return dest >>> 0;
    }

    /** At most `max` bytes of the string at `src`, and a terminator. */
    private appendBytes(at: number, src: number, max: number): void {
        if (!at) return;
        const bytes = src && max ? readAnsiBytes(src, max) : null, terminated = new Uint8Array((bytes?.length ?? 0) + 1);
        if (bytes) terminated.set(bytes);
        Mem.writeBytes(at, terminated);
    }

    private strcmp(aPtr: number, bPtr: number): number {
        return this.compareCString(aPtr, bPtr, false, 0);
    }

    private stricmp(aPtr: number, bPtr: number): number {
        return this.compareCString(aPtr, bPtr, true, 0);
    }

    private strnicmp(aPtr: number, bPtr: number, count: number): number {
        if ((count >>> 0) === 0) return 0; // compare zero chars → equal (compareCString treats 0 as unbounded)
        return this.compareCString(aPtr, bPtr, true, count >>> 0);
    }

    private strchr(ptr: number, ch: number): number {
        return this.findChar(ptr, ch, false);
    }

    private strrchr(ptr: number, ch: number): number {
        return this.findChar(ptr, ch, true);
    }

    private strlwr(ptr: number): number {
        if (!ptr) return 0;
        let offset = 0;
        for (;;) {
            const c = Mem.readUint8(ptr + offset);
            if (c === null || c === 0) break;
            let out = c;
            if (c >= 0x41 && c <= 0x5a) out = c + 0x20;
            Mem.writeBytes(ptr + offset, new Uint8Array([out]));
            offset++;
        }
        return ptr >>> 0;
    }

    private strdup(ptr: number): number {
        const outPtr = this.malloc(this.strlen(ptr) + 1);
        if (outPtr) this.appendBytes(outPtr, ptr, 0x100000);
        return outPtr >>> 0;
    }

    private wcsdup(ptr: number): number {
        if (!ptr) return 0;
        const bytes = (this.wcslen(ptr) + 1) * 2;
        const outPtr = this.malloc(bytes);
        if (!outPtr) {
            this.setErrno(12);
            return 0;
        }
        for (let i = 0; i < bytes - 2; i += 2) Mem.writeUint16(outPtr + i, Mem.readUint16(ptr + i) ?? 0);
        Mem.writeUint16(outPtr + bytes - 2, 0);
        return outPtr >>> 0;
    }

    private printf(fmtPtr: number, reader: VaListReader | ArrayVaListReader, wide = false): number {
        if (!fmtPtr) return -1;
        const text = wide ? this.formatWide(this.readWString(fmtPtr, Msvcrt.MAX_WIDE_SCAN_CHARS), reader)
            : this.formatNarrow(readByteText(fmtPtr, 0x100000), reader);
        Logger.info(LogCategory.SYSTEM, `[CRT] ${wide ? text : decodeAnsi(textToBytes(text))}`);
        return text.length;
    }

    /** (input, [length,] format, ...): the counted forms look at no more than `length` characters. */
    private sscanf(ctx: Parameters<ThunkImplementation>[0], args: number[], secure = false, counted = false, wide = false): number {
        const formatIndex = counted ? 2 : 1;
        const inputPtr = args[0] ?? 0;
        const fmtPtr = args[formatIndex] ?? 0;
        if (!inputPtr || !fmtPtr) { this.setErrno(22); return -1; } // EINVAL, EOF
        const length = counted ? (args[1] ?? 0) >>> 0 : 0x100000;
        const input: { text: string; more?: () => string } = wide
            ? { text: this.readWString(inputPtr, Msvcrt.MAX_WIDE_SCAN_CHARS) } : scanfText(inputPtr, length);
        const format = wide ? this.readWString(fmtPtr, Msvcrt.MAX_WIDE_SCAN_CHARS) : readByteText(fmtPtr, 0x100000);
        const targets = variadicSlots(ctx, args, formatIndex + 1, countScanfSlots(format, secure));
        const { assigned, eof } = scanfCore(input.text, format, targets, formatIndex + 1, secure, input.more, wide);
        // C: EOF (-1) when input runs out before the first conversion; otherwise the assigned count.
        return eof && assigned === 0 ? -1 : assigned;
    }

    private fscanf(ctx: Parameters<ThunkImplementation>[0], args: number[], filePtr = args[0] ?? 0, formatIndex = 1): number | Promise<ThunkResult> {
        const fmtPtr = args[formatIndex] ?? 0;
        const stream = this.fileStreams.get(filePtr);
        if (!stream || !fmtPtr) return -1; // EOF
        const format = readByteText(fmtPtr, 0x10000);
        const targets = variadicSlots(ctx, args, formatIndex + 1, countScanfSlots(format));
        this.flushGetcBuffer(filePtr, stream);
        const vfs = System.getInstance().fileSystem;
        const startPos = stream.handle.position;
        // Peek a chunk from the current position, parse, then rewind to exactly what was consumed.
        const CHUNK = 8192;
        const pushed = stream.ungetChar;
        const apply = (bytes: Uint8Array): number => {
            let input = pushed >= 0 ? String.fromCharCode(pushed) : "";
            // Text mode drops the CR of a CRLF and ends at Ctrl-Z.
            const dropped = (i: number): boolean => stream.text && bytes[i] === 0x0d && bytes[i + 1] === 0x0a;
            const end = stream.text ? bytes.indexOf(0x1a) : -1, length = end < 0 ? bytes.length : end;
            for (let i = 0; i < length; i++) if (!dropped(i)) input += String.fromCharCode(bytes[i]!);
            const { assigned, consumed, eof, ended } = scanfCore(input, format, targets, formatIndex + 1);
            if (consumed > 0) stream.ungetChar = -1;
            let read = 0;
            for (let left = consumed - (pushed >= 0 ? 1 : 0); left > 0; read++) if (!dropped(read)) left--;
            stream.handle.position = startPos + read; // leave unconsumed bytes for next read
            if (ended && (end >= 0 || bytes.length < CHUNK)) stream.eof = true;
            if (LARGE_IO_TRACE_ENABLED) Logger.verbose(LogCategory.KERNEL32, `fscanf("${stream.handle.path}") fmt=${JSON.stringify(format)} assigned=${assigned} consumed=${consumed}`);
            return eof && assigned === 0 ? -1 : assigned;
        };
        const sync = vfs.readSync(stream.handle, CHUNK, "park-preferred");
        if (sync !== null) return apply(sync);
        return (async (): Promise<ThunkResult> => {
            try { const b = await vfs.read(stream.handle, CHUNK); return { value: apply(b) >>> 0 }; }
            catch { return { value: 0xffffffff }; }
        })();
    }

    private srand(seed: number): number {
        this.randSeed = seed >>> 0;
        // Sync seed to WASM hypercall page so WASM rand() stays in sync
        hypercallDataManager.updateRandSeed(this.randSeed);
        return 0;
    }

    private rand(): number {
        this.randSeed = (this.randSeed * 214013 + 2531011) >>> 0;
        return (this.randSeed >>> 16) & 0x7fff;
    }

    /** The CRT's _dosmaperr for a failed open: the Win32 error decides errno, not "ENOENT" for all. */
    private static errnoForOpenFailure(win32Error: number): number {
        if (win32Error === 5 || win32Error === 32) return 13;      // ACCESS_DENIED / SHARING_VIOLATION -> EACCES
        if (win32Error === 80 || win32Error === 183) return 17;    // FILE_EXISTS / ALREADY_EXISTS -> EEXIST
        return 2;                                                  // FILE/PATH_NOT_FOUND -> ENOENT
    }

    private open(pathPtr: number, oflag: number, wide = false): number {
        // _wopen differs only in the filename encoding; flags and fd ownership
        // follow the same path as _open (MSVC CRT open-wopen contract).
        const path = wide ? this.readWString(pathPtr, 512) : this.readCString(pathPtr, 512);
        if (!path) {
            this.setErrno(2);
            return -1;
        }

        const O_WRONLY = 0x0001;
        const O_RDWR = 0x0002;
        const O_APPEND = 0x0008;
        const O_CREAT = 0x0100;
        const O_TRUNC = 0x0200;
        const O_EXCL = 0x0400;

        const GENERIC_READ = 0x80000000;
        const GENERIC_WRITE = 0x40000000;
        const OPEN_EXISTING = 3;
        const CREATE_NEW = 1;
        const CREATE_ALWAYS = 2;
        const OPEN_ALWAYS = 4;
        const TRUNCATE_EXISTING = 5;

        let access = GENERIC_READ;
        if (oflag & O_RDWR) access = GENERIC_READ | GENERIC_WRITE;
        else if (oflag & O_WRONLY) access = GENERIC_WRITE;

        let disposition = OPEN_EXISTING;
        if (oflag & O_CREAT) {
            if (oflag & O_EXCL) disposition = CREATE_NEW;
            else if (oflag & O_TRUNC) disposition = CREATE_ALWAYS;
            else disposition = OPEN_ALWAYS;
        } else if (oflag & O_TRUNC) {
            disposition = TRUNCATE_EXISTING;
        }

        const vfs = System.getInstance().fileSystem;
        const handle = vfs.openSync(path, access, disposition);
        if (!handle) {
            this.setErrno(Msvcrt.errnoForOpenFailure(vfs.classifyOpenFailure(path, disposition)));
            return -1;
        }
        if ((oflag & O_APPEND) !== 0) {
            handle.position = vfs.getFileSize(handle.path);
        }

        const fd = this.nextFd();
        this.fds.set(fd, handle);
        return fd;
    }

    /** int _sopen(path, oflag, shflag [, pmode]) — shared open; shflag/pmode ignored in HLE. */
    private sopen(pathPtr: number, oflag: number, _shflag: number, _pmode: number): number {
        return this.open(pathPtr, oflag);
    }

    /** Both descriptors have the file and its position in common. */
    private dup(fd: number): number {
        const file = this.descriptorFile(fd);
        if (!file) { this.setErrno(9); return -1; } // EBADF
        const copy = this.nextFd();
        this.fds.set(copy, file);
        return copy;
    }

    private dup2(fd: number, copy: number): number {
        const file = this.descriptorFile(fd);
        if (!file || copy < 0 || copy >= Msvcrt.MAX_DESCRIPTORS) { this.setErrno(9); return -1; } // EBADF
        if (copy === fd) return 0;
        if (this.fds.has(copy)) this.dropFd(copy);
        this.fds.set(copy, file);
        return 0;
    }

    private close(fd: number): number {
        if (fd <= 2 && !this.fds.has(fd)) return 0;
        if (!this.fds.has(fd) && !this.fdHandles.has(fd)) {
            this.setErrno(9);
            return -1;
        }
        if (this.dropFd(fd)) return 0;
        this.setErrno(9);
        return -1;
    }

    /**
     * Forget a descriptor and close the Win32 handle behind an `_open_osfhandle` one.
     * Returns false only when that CloseHandle failed: the CRT then still releases the
     * descriptor but `_close` reports -1/EBADF and `fclose` EOF. Our std pseudo-handles
     * (GetStdHandle's 0/1/2) have no resource behind them, so they count as closed.
     */
    private dropFd(fd: number): boolean {
        const file = this.fds.get(fd);
        this.fds.delete(fd);
        const h = this.fdHandles.get(fd);
        if (h === undefined) {
            const shared = file !== undefined && Array.from(this.fds.values()).includes(file);
            if (file && !shared && !this.temporaryFiles.has(file.path)) commitClosedFile(file);
            return true;
        }
        this.fdHandles.delete(fd);
        if (this.handleFds.get(h) === fd) this.handleFds.delete(h);
        const closed = fileIo.CloseHandle!(null as never, null as never, [h]) !== 0;
        return closed || (h >>> 0) <= 2;
    }

    private read(ctx: any, mem: Uint8Array, fd: number, buffer: number, count: number): number | Promise<ThunkResult> {
        if (fd === 0 && !this.fds.has(fd)) return 0;
        const handle = this.descriptorFile(fd);
        if (!handle) {
            this.setErrno(9);
            return -1;
        }
        const vfs = System.getInstance().fileSystem;
        const want = count >>> 0;
        const synced = vfs.readIntoSync(handle, mem, buffer, want, "park-preferred");
        if (synced !== null) {
            return synced;
        }

        return (async (): Promise<ThunkResult> => {
            const freshMem = Mem.getView();
            if (!freshMem) {
                this.setErrno(5);
                return { value: -1 };
            }
            try {
                const bytesRead = await vfs.readInto(handle, () => Mem.getView()!, buffer, want);
                if (bytesRead < 0) {
                    this.setErrno(5);
                    return { value: -1 };
                }
                return { value: bytesRead };
            } catch {
                this.setErrno(5);
                return { value: -1 };
            }
        })();
    }

    private write(fd: number, buffer: number, count: number): number {
        const size = count >>> 0;
        if ((fd === 1 || fd === 2) && !this.fds.has(fd)) {
            const bytes = Mem.readBytes(buffer, size) ?? new Uint8Array();
            const text = getCodePageDecoder(EmulatorConfig.getInstance().ansiCodePage).decode(asBufferSource(bytes));
            Logger.info(LogCategory.SYSTEM, `[CRT] ${text.trimEnd()}`);
            return size;
        }
        const handle = this.descriptorFile(fd);
        if (!handle) {
            this.setErrno(9);
            return -1;
        }
        const data = Mem.readBytes(buffer, size);
        if (!data) {
            this.setErrno(14);
            return -1;
        }
        const vfs = System.getInstance().fileSystem;
        const written = vfs.writeSync(handle, data);
        if (written < 0) {
            this.setErrno(5);
            return -1;
        }
        return written;
    }

    /** int _chsize(int fd, long size) — set the file's length, growing with zeros. */
    private chsize(fd: number, size: number): number | Promise<ThunkResult> {
        return this.chsizeImpl(fd, size | 0, false);
    }

    /**
     * errno_t _chsize_s(int fd, __int64 size) — the secure variant differs twice: the size is
     * 64-bit (two stack dwords) and the errno IS the return value, 0 on success.
     */
    private chsizeS(fd: number, lo: number, hi: number): number | Promise<ThunkResult> {
        return this.chsizeImpl(fd, (hi | 0) * 0x1_0000_0000 + (lo >>> 0), true);
    }

    private chsizeImpl(fd: number, length: number, errnoIsResult: boolean): number | Promise<ThunkResult> {
        const fail = (errno: number): number => {
            this.setErrno(errno);
            return errnoIsResult ? errno : -1;
        };
        const handle = this.fds.get(fd);
        if (!handle) return fail(9); // EBADF
        if (length < 0) return fail(22); // EINVAL
        const vfs = System.getInstance().fileSystem;
        return (async (): Promise<ThunkResult> => {
            try {
                await vfs.truncateAt(handle.path, length);
                return { value: 0 };
            } catch {
                return { value: fail(13) }; // EACCES
            }
        })();
    }

    private lseek(fd: number, offset: number, origin: number): number {
        const handle = this.descriptorFile(fd);
        if (!handle) {
            this.setErrno(9);
            return -1;
        }
        return this.seekHandle(handle, offset | 0, origin) | 0;
    }

    /** Moves a file cursor. An unknown origin or a place before the start of the file is EINVAL and moves nothing. */
    private seekHandle(handle: VfsFileHandle, offset: number, origin: number, current = handle.position): number {
        const vfs = System.getInstance().fileSystem;
        const from = origin === 0 ? 0 : origin === 1 ? current : origin === 2 ? vfs.getFileSize(handle.path) : NaN;
        const target = from + offset;
        if (!(target >= 0)) {
            this.setErrno(22);
            return -1;
        }
        return vfs.setPosition(handle, target, 0);
    }

    private lseeki64(fd: number, offsetLo: number, offsetHi: number, origin: number): number {
        const handle = this.descriptorFile(fd);
        if (!handle) {
            this.setErrno(9);
            return returnInt64(this.process.v86, -1);
        }
        return returnInt64(this.process.v86, this.seekHandle(handle, int64Argument(offsetLo, offsetHi), origin));
    }

    private tell(fd: number): number {
        const handle = this.descriptorFile(fd);
        if (!handle) {
            this.setErrno(9);
            return -1;
        }
        return handle.position;
    }

    private filelength(fd: number): number {
        const handle = this.fds.get(fd);
        if (!handle) {
            this.setErrno(9);
            return -1;
        }
        return System.getInstance().fileSystem.getFileSize(handle.path);
    }

    private eof(fd: number): number {
        const handle = this.descriptorFile(fd);
        if (!handle) {
            this.setErrno(9);
            return -1;
        }
        const size = System.getInstance().fileSystem.getFileSize(handle.path);
        return handle.position >= size ? 1 : 0;
    }

    private statImpl(pathPtr: number, structPtr: number, wide: boolean): number {
        const path = wide
            ? this.readWString(pathPtr, Msvcrt.MAX_WIDE_SCAN_CHARS)
            : this.readCString(pathPtr, 512);
        if (!path || !structPtr) {
            this.setErrno(22); // EINVAL
            return -1;
        }
        const vfs = System.getInstance().fileSystem;
        // A directory is a legal stat target (st_mode carries _S_IFDIR), and callers
        // use exactly that to probe for one — see crt-vc9-io STAT32_OFFSETS.
        if (vfs.directoryExists(path)) {
            fillStatStruct(structPtr, STAT32_OFFSETS, 36, 0, true, (p, v, n) => this.memset(p, v, n));
            return 0;
        }
        const exists = vfs.hasRomFile(path) || vfs.openSync(path, 0x80000000, 3) !== null;
        if (!exists) {
            this.setErrno(2); // ENOENT
            return -1;
        }
        fillStatStruct(structPtr, STAT32_OFFSETS, 36, vfs.getFileSize(path), false,
            (p, v, n) => this.memset(p, v, n), unixTimesOf(vfs.statEntry(path)));
        return 0;
    }

    private initterm(pfbegin: number, pfend: number): ThunkResult {
        pfbegin = pfbegin >>> 0;
        pfend = pfend >>> 0;

        if (!pfbegin || !pfend || pfbegin >= pfend) {
            Logger.info(LogCategory.SYSTEM, `_initterm(0x${pfbegin.toString(16)}, 0x${pfend.toString(16)}): empty table, skipping`);
            return { value: 0, skipStackCheck: true };
        }

        const cpu = getCPU(this.process.v86);
        const mem = getMemory(this.process.v86);
        if (!cpu || !mem) {
            Logger.error(LogCategory.SYSTEM, `_initterm: cannot get CPU/memory`);
            return { value: 0, skipStackCheck: true };
        }

        const constructors = readFunctionPointerTable(mem, pfbegin, pfend);
        Logger.log(LogCategory.SYSTEM,
            `_initterm(0x${pfbegin.toString(16)}, 0x${pfend.toString(16)}): ` +
            `${(pfend - pfbegin) >>> 2} entries, ${constructors.length} non-null`);

        return invokeGuestVoidChain(this.process, constructors, "_initterm");
    }

    private readCString(ptr: number, maxLen: number): string {
        return ptr ? readAnsi(ptr, Math.max(1, maxLen >>> 0)) : "";
    }

    private writeCString(ptr: number, value: string): void {
        if (!ptr) return;
        const encoded = encodeAnsi(value);
        const bytes = new Uint8Array(encoded.length + 1);
        bytes.set(encoded);
        Mem.writeBytes(ptr, bytes);
    }

    private readWString(ptr: number, maxChars: number): string {
        if (!ptr) return "";
        const mem = getMemory(this.process.v86);
        if (!mem) return "";
        const limit = Math.max(1, Math.min(maxChars >>> 0, Msvcrt.MAX_WIDE_SCAN_CHARS));
        // Read uint16 code units directly from raw memory
        const codes: number[] = [];
        const end = Math.min(ptr + limit * 2, mem.length - 1);
        for (let addr = ptr; addr < end; addr += 2) {
            const codeUnit = mem[addr] | (mem[addr + 1] << 8);
            if (codeUnit === 0) break;
            codes.push(codeUnit);
        }
        return String.fromCharCode(...codes);
    }

    private writeWString(ptr: number, value: string, maxChars?: number): void {
        if (!ptr) return;
        const limit = maxChars !== undefined ? Math.max(1, maxChars >>> 0) : (value.length + 1);
        const writeChars = Math.min(value.length, Math.max(0, limit - 1));
        const bytes = new Uint8Array((writeChars + 1) * 2);
        for (let i = 0; i < writeChars; i++) {
            const code = value.charCodeAt(i);
            bytes[i * 2] = code & 0xff;
            bytes[i * 2 + 1] = (code >>> 8) & 0xff;
        }
        Mem.writeBytes(ptr, bytes);
    }

    private compareCString(aPtr: number, bPtr: number, ignoreCase: boolean, max: number): number {
        let i = 0;
        while (max === 0 || i < max) {
            const aByte = Mem.readUint8(aPtr + i) ?? 0;
            const bByte = Mem.readUint8(bPtr + i) ?? 0;
            let ac = aByte;
            let bc = bByte;
            if (ignoreCase) {
                if (ac >= 0x41 && ac <= 0x5a) ac += 0x20;
                if (bc >= 0x41 && bc <= 0x5a) bc += 0x20;
            }
            if (ac !== bc) return (ac - bc) | 0;
            if (aByte === 0 || bByte === 0) return 0;
            i++;
        }
        return 0;
    }

    private findChar(ptr: number, ch: number, last: boolean): number {
        if (!ptr) return 0;
        const target = ch & 0xff;
        let found = 0;
        for (let i = 0; i < 0x100000; i++) {
            const b = Mem.readUint8(ptr + i);
            if (b === null) break;
            if (b === target) {
                const addr = (ptr + i) >>> 0;
                if (!last) return addr;
                found = addr;
            }
            if (b === 0) break;
        }
        return found >>> 0;
    }

    private wcslen(ptr: number): number {
        if (!ptr) return 0;
        return scanWString(ptr).length;
    }

    private wcscpy(dest: number, src: number): number {
        if (!dest || !src) return dest >>> 0;
        const scan = scanWString(src);
        if (scan.terminated) {
            Mem.memmove(dest, src, (scan.length + 1) * 2);
            return dest >>> 0;
        }
        const maxCharsToCopy = this.computeSafeWideCopyChars(dest);
        if (maxCharsToCopy <= 0) {
            this.setErrno(34);
            Logger.log(
                LogCategory.SYSTEM,
                `msvcrt.wcscpy blocked: no safe space (dest=0x${dest.toString(16)}, src=0x${src.toString(16)}, esp=0x${this.getCurrentEsp().toString(16)})`
            );
            return dest >>> 0;
        }

        // Safety cap: avoid runaway copies that can corrupt guest stack when source isn't terminated.
        for (let i = 0; i < maxCharsToCopy; i++) {
            const codeUnit = Mem.readUint16(src + i * 2);
            if (codeUnit === null) {
                break;
            }
            this.writeUint16(dest + i * 2, codeUnit);
            if (codeUnit === 0) {
                return dest >>> 0;
            }
        }
        this.writeUint16(dest + (maxCharsToCopy - 1) * 2, 0);
        this.setErrno(34);
        Logger.log(
            LogCategory.SYSTEM,
            `msvcrt.wcscpy truncated (dest=0x${dest.toString(16)}, src=0x${src.toString(16)}, maxChars=${maxCharsToCopy}, esp=0x${this.getCurrentEsp().toString(16)})`
        );
        return dest >>> 0;
    }

    private wcsicmp(aPtr: number, bPtr: number): number {
        if (this.dbgStrCap) this._dbgCapPair('_wcsicmp', aPtr, bPtr);
        return this.compareWString(aPtr, bPtr, true, 0);
    }

    private wcschr(ptr: number, ch: number): number {
        if (!ptr) return 0;
        const target = ch & 0xffff;
        for (let i = 0; ; i += 2) {
            const codeUnit = Mem.readUint16(ptr + i);
            if (codeUnit == null || ptr + i > 0xfffffffe) break;
            if (codeUnit === target) return (ptr + i) >>> 0;
            if (codeUnit === 0) break;
        }
        return 0;
    }

    private wcscat(dest: number, src: number): number {
        if (!dest || !src) return dest >>> 0;
        const mem = getMemory(this.process.v86);
        if (!mem) return dest >>> 0;
        // Find end of dest string
        let dstOff = dest;
        const memLen = mem.length - 1;
        while (dstOff < memLen && (mem[dstOff] | (mem[dstOff + 1] << 8)) !== 0) {
            dstOff += 2;
        }
        // Copy src to dest end (including null terminator)
        let srcOff = src;
        while (srcOff < memLen && dstOff < memLen) {
            const lo = mem[srcOff];
            const hi = mem[srcOff + 1];
            mem[dstOff] = lo;
            mem[dstOff + 1] = hi;
            if ((lo | (hi << 8)) === 0) break;
            srcOff += 2;
            dstOff += 2;
        }
        return dest >>> 0;
    }

    private wcscmp(aPtr: number, bPtr: number): number {
        if (this.dbgStrCap) this._dbgCapPair('wcscmp', aPtr, bPtr);
        return this.compareWString(aPtr, bPtr, false, 0);
    }

    private wcsncmp(aPtr: number, bPtr: number, count: number): number {
        return this.compareWString(aPtr, bPtr, false, count >>> 0);
    }

    private wcsncpy(dest: number, src: number, count: number): number {
        const max = count >>> 0;
        if (!dest || max === 0) return dest >>> 0;
        let i = 0;
        for (; i < max; i++) {
            const ch = Mem.readUint16(src + i * 2) ?? 0;
            this.writeUint16(dest + i * 2, ch);
            if (ch === 0) { i++; break; }
        }
        for (; i < max; i++) {
            this.writeUint16(dest + i * 2, 0);
        }
        return dest >>> 0;
    }

    private wcsstr(hayPtr: number, needlePtr: number): number {
        if (this.dbgStrCap) this._dbgCapPair('wcsstr', hayPtr, needlePtr);
        if (!hayPtr || !needlePtr) return 0;
        return findString(hayPtr, needlePtr, true);
    }

    private wcsnicmp(aPtr: number, bPtr: number, count: number): number {
        // Diagnostic: log when comparing a near-null pointer (NULL FNameEntry)
        if (aPtr < 0x100 || bPtr < 0x100) {
            const aStr = aPtr < 0x100 ? `(near-null@0x${aPtr.toString(16)})` : `"${this.readWString(aPtr, 30)}"`;
            const bStr = bPtr < 0x100 ? `(near-null@0x${bPtr.toString(16)})` : `"${this.readWString(bPtr, 30)}"`;
            Logger.verbose(LogCategory.THUNK,
                `[WCSNICMP] NEAR-NULL: ${aStr} vs ${bStr} count=${count}`);
        }
        return this.compareWString(aPtr, bPtr, true, count >>> 0);
    }

    /** Moves the ASCII letters that start at `firstLetter` by `shift`, as the "C" locale does. */
    private wideCase(ptr: number, firstLetter: number, shift: number): number {
        if (!ptr) return 0;
        for (let i = 0; i < Msvcrt.MAX_WIDE_SCAN_CHARS; i++) {
            const ch = Mem.readUint16(ptr + i * 2) ?? 0;
            if (ch === 0) break;
            if (ch >= firstLetter && ch < firstLetter + 26) {
                this.writeUint16(ptr + i * 2, ch + shift);
            }
        }
        return ptr >>> 0;
    }

    private compareWString(aPtr: number, bPtr: number, ignoreCase: boolean, max: number): number {
        const mem = getMemory(this.process.v86);
        if (!mem) return 0;
        let i = 0;
        const limit = max > 0 ? max : Infinity;
        const memLen = mem.length - 1;
        while (i < limit) {
            const aOff = aPtr + i * 2;
            const bOff = bPtr + i * 2;
            if (aOff >= memLen || bOff >= memLen) return 0;
            let ac = mem[aOff] | (mem[aOff + 1] << 8);
            let bc = mem[bOff] | (mem[bOff + 1] << 8);
            if (ignoreCase) {
                if (ac >= 0x41 && ac <= 0x5a) ac += 0x20;
                if (bc >= 0x41 && bc <= 0x5a) bc += 0x20;
            }
            if (ac !== bc) return (ac - bc) | 0;
            if (ac === 0) return 0;
            i++;
        }
        return 0;
    }

    /** Takes and gives byte text. */
    private formatNarrow(format: string, reader: VaListReader | ArrayVaListReader, dialect?: PrintfDialect): string {
        return formatCLazy(
            format,
            reader,
            readByteText,
            { readWString: (addr, maxChars) => this.readWString(addr, maxChars), dialect }
        );
    }

    /** The same for the wide family, where %s is a wide guest string and %hs/%S a narrow one. */
    private formatWide(format: string, reader: VaListReader | ArrayVaListReader): string {
        return formatCLazy(
            format,
            reader,
            (addr, maxLen) => this.readCString(addr, maxLen),
            { wide: true, readWString: (addr, maxChars) => this.readWString(addr, maxChars) }
        );
    }

    /**
     * Dump CPU registers and FPU stack for diagnostics.
     * Called on key game messages to diagnose native code issues.
     */
    private dumpCpuFpuState(trigger: string): void {
        try {
            const v86: any = this.process?.v86;
            const cpu: any = v86?.cpu ?? v86?.v86?.cpu;
            if (!cpu) return;

            const h = (v: number) => '0x' + (v >>> 0).toString(16).padStart(8, '0');
            const reg32 = cpu.reg32;
            if (!reg32) return;

            // CPU registers
            const regs = `EAX=${h(reg32[0])} ECX=${h(reg32[1])} EDX=${h(reg32[2])} EBX=${h(reg32[3])} ` +
                `ESP=${h(reg32[4])} EBP=${h(reg32[5])} ESI=${h(reg32[6])} EDI=${h(reg32[7])}`;

            // FPU stack — dump all 8 entries
            const fpuEntries: string[] = [];
            for (let i = 0; i < 8; i++) {
                try {
                    const val = fpuGetST(v86, i);
                    fpuEntries.push(`ST(${i})=${val}`);
                } catch {
                    fpuEntries.push(`ST(${i})=<empty>`);
                }
            }

            // FPU stack pointer and empty mask
            const fpuStackPtr = cpu.fpu_stack_ptr;
            const fpuStackEmpty = cpu.fpu_stack_empty;
            const stkPtrVal = typeof fpuStackPtr === 'number' ? fpuStackPtr : (fpuStackPtr?.[0] ?? '?');
            const emptyVal = typeof fpuStackEmpty === 'number' ? fpuStackEmpty : (fpuStackEmpty?.[0] ?? '?');

            // Stack top (raw ESP dump)
            const esp = reg32[4] >>> 0;
            const ebp = reg32[5] >>> 0;
            const eip = readEip(cpu) || (cpu.eip ?? 0);
            const mem = getMemory(this.process.v86);
            const stackLines: string[] = [];
            if (mem && esp > 0x1000 && esp + 64 <= mem.length) {
                const dv = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                for (let off = 0; off < 64; off += 4) {
                    const val = dv.getUint32(esp + off, true) >>> 0;
                    const resolved = this.process?.moduleRegistry?.resolveAddress(val);
                    stackLines.push(`  [ESP+0x${off.toString(16)}] = ${h(val)}${resolved ? '  ' + resolved : ''}`);
                }
            } else {
                stackLines.push(`  (getMemory=${!!mem} esp=${h(esp)} len=${mem?.length ?? 0})`);
            }

            // EBP chain walk for call stack
            const callStack: string[] = [];
            if (mem && ebp > 0x1000 && ebp + 8 <= mem.length) {
                const dv = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                let frame = ebp;
                for (let depth = 0; depth < 20; depth++) {
                    if (frame < 0x1000 || frame + 8 > mem.length) break;
                    // [EBP] = saved EBP, [EBP+4] = return address
                    const retAddr = dv.getUint32(frame + 4, true) >>> 0;
                    const nextFrame = dv.getUint32(frame, true) >>> 0;
                    const resolved = this.process?.moduleRegistry?.resolveAddress(retAddr);
                    callStack.push(`  #${depth} ${h(retAddr)}${resolved ? '  ' + resolved : ''}  (frame=${h(frame)})`);
                    if (nextFrame <= frame || nextFrame < 0x1000) break; // stack grows down
                    frame = nextFrame;
                }
            }

            Logger.warn(LogCategory.THUNK,
                `[CPU/FPU DUMP] ${trigger}\n` +
                `  Registers: ${regs}  EIP=${h(eip >>> 0)}\n` +
                `  FPU stack (ptr=${stkPtrVal} empty=0x${(typeof emptyVal === 'number' ? emptyVal : 0).toString(16)}):\n` +
                `    ${fpuEntries.join('  ')}\n` +
                `  Raw stack (ESP=${h(esp)}):\n${stackLines.join('\n')}\n` +
                `  Call stack (EBP chain from ${h(ebp)}):\n${callStack.length ? callStack.join('\n') : '  (no frames)'}`);
        } catch (e) {
            Logger.warn(LogCategory.THUNK, `[CPU/FPU DUMP] Failed: ${e}`);
        }
    }

    /**
     * _controlfp / _control87 — and they must reach the FPU.
     *
     * This used to fold the request into a JS field and return it, which reads as working from
     * every angle except the only one that matters: the guest's arithmetic. Direct3D switches
     * the x87 to SINGLE precision at CreateDevice (applyD3dCreateDeviceFpuMode), and a title
     * that calls `_fpreset(); _controlfp(_PC_24, _MCW_PC|_MCW_RC)` around its own float work —
     * RA3's UI renderer does, hundreds of thousands of times — was then left at the CRT default
     * EXTENDED precision, because the _fpreset half DID reach the control word and the
     * _controlfp half did not. Same expression, one precision step wider: invisible in a
     * rendered frame, decisive wherever a result is compared exactly or used as an index.
     *
     * The current value is READ BACK from the live control word rather than remembered, so the
     * answer stays right across _fpreset, D3D's own switch and a context switch.
     */
    private controlfp(newControl: number, mask: number): number {
        const v86 = this.process?.v86;
        const live = getFpuControlWord(v86);
        // No CPU (unit tests, early boot): there is nothing to control, so the DN shadow is
        // the whole answer rather than a second copy of a word we cannot read.
        if (live === null) {
            const m0 = mask >>> 0;
            if (m0 !== 0) {
                this.controlFpDnBits = (((this.controlFpDnBits & ~m0) | ((newControl >>> 0) & m0)) & MSVC_MCW_DN) >>> 0;
            }
            return this.controlFpDnBits >>> 0;
        }
        const current = (msvcControlWordFromX87(live) | this.controlFpDnBits) >>> 0;
        const m = mask >>> 0;
        if (m === 0) return current;
        const next = ((current & ~m) | ((newControl >>> 0) & m)) >>> 0;
        this.controlFpDnBits = (next & MSVC_MCW_DN) >>> 0;
        const want = x87ControlWordFromMsvc(next, live);
        const readBack = setFpuControlWord(v86, want);
        // Answering "did the guest's request reach the FPU?" from outside is otherwise
        // impossible: the control word is PER-THREAD, so a later read of the live register
        // file reports whichever thread the harness happened to interrupt, not this one.
        // Mutated in place — this runs tens of thousands of times a frame.
        const t = Msvcrt.controlFpTrace;
        t.calls++; t.live = live; t.want = want; t.readBack = readBack ?? -1;
        if (readBack !== want) t.mismatches++;
        return readBack === null
            ? next
            : (msvcControlWordFromX87(readBack) | this.controlFpDnBits) >>> 0;
    }

    private getCurrentEsp(): number {
        const v86: any = this.process?.v86;
        const cpu: any = v86?.cpu ?? v86?.v86?.cpu;
        return (cpu?.reg32?.[4] >>> 0) || 0;
    }

    private getCurrentEbp(): number {
        const v86: any = this.process?.v86;
        const cpu: any = v86?.cpu ?? v86?.v86?.cpu;
        return (cpu?.reg32?.[5] >>> 0) || 0;
    }

    private getCurrentStackBounds(): { base: number; top: number } | null {
        const sched: any = System.getInstance().scheduler;
        if (!sched || typeof sched.getCurrentThread_compat !== "function") {
            return null;
        }
        const th = sched.getCurrentThread_compat();
        if (!th) return null;
        const base = th.stackBase >>> 0;
        const top = th.stackTop >>> 0;
        if (base === 0 || top === 0 || top <= base) return null;
        return { base, top };
    }

    private computeSafeWideCopyChars(dest: number): number {
        let safeChars = Msvcrt.MAX_WIDE_COPY_CHARS;

        const region = this.process.addressSpace.getRegion(dest);
        if (region) {
            const bytesInRegion = Math.max(0, (region.base + region.size) - dest);
            safeChars = Math.min(safeChars, bytesInRegion >>> 1);
        }

        const esp = this.getCurrentEsp();
        const ebp = this.getCurrentEbp();
        const stack = this.getCurrentStackBounds();
        if (stack && dest >= stack.base && dest < stack.top) {
            safeChars = Math.min(safeChars, Msvcrt.STACK_WCSCPY_HARD_CAP_CHARS);
        }
        if (esp !== 0 && ebp !== 0 && ebp > esp) {
            // Typical x86 frame:
            // [esp ... ebp)   -> local variables (potentially writable)
            // [ebp]           -> saved EBP
            // [ebp+4]         -> return address (must never be clobbered)
            if (dest >= esp && dest < ebp) {
                const bytesUntilFrameTop = ebp - dest;
                if (bytesUntilFrameTop <= Msvcrt.STACK_GUARD_BYTES) {
                    return 0;
                }
                const frameSafeChars = (bytesUntilFrameTop - Msvcrt.STACK_GUARD_BYTES) >>> 1;
                safeChars = Math.min(safeChars, frameSafeChars);
            } else if (dest >= ebp && dest < (ebp + 8)) {
                // Destination points into saved EBP/RET area.
                return 0;
            }
        } else if (esp !== 0 && dest < esp) {
            // Fallback for non-standard frames.
            const bytesUntilEsp = esp - dest;
            if (bytesUntilEsp <= Msvcrt.STACK_GUARD_BYTES) {
                return 0;
            }
            const stackSafeChars = (bytesUntilEsp - Msvcrt.STACK_GUARD_BYTES) >>> 1;
            safeChars = Math.min(safeChars, stackSafeChars);
        }

        return safeChars | 0;
    }

    private computeCtypeFlags(ch: number): number {
        const C_UPPER = 0x0001;
        const C_LOWER = 0x0002;
        const C_DIGIT = 0x0004;
        const C_SPACE = 0x0008;
        const C_PUNCT = 0x0010;
        const C_CONTROL = 0x0020;
        const C_BLANK = 0x0040;
        const C_HEX = 0x0080;
        const C_ALPHA = 0x0100;

        let flags = 0;
        if (ch >= 0x41 && ch <= 0x5a) {
            flags |= C_UPPER | C_ALPHA;
        } else if (ch >= 0x61 && ch <= 0x7a) {
            flags |= C_LOWER | C_ALPHA;
        }
        if (ch >= 0x30 && ch <= 0x39) {
            flags |= C_DIGIT | C_HEX;
        }
        if (ch === 0x20) flags |= C_SPACE | C_BLANK;
        if (ch === 0x09 || ch === 0x0a || ch === 0x0d || ch === 0x0b || ch === 0x0c) flags |= C_SPACE;
        if (ch < 0x20 || ch === 0x7f) flags |= C_CONTROL;
        if (ch >= 0x21 && ch <= 0x7e && (flags & (C_ALPHA | C_DIGIT)) === 0) flags |= C_PUNCT;
        if (ch >= 0x41 && ch <= 0x46) flags |= C_HEX;
        if (ch >= 0x61 && ch <= 0x66) flags |= C_HEX;
        return flags;
    }

    private writeUint16(addr: number, value: number): void {
        const data = new Uint8Array([value & 0xff, (value >>> 8) & 0xff]);
        Mem.writeBytes(addr, data);
    }

    private nextFd(): number {
        while (this.fds.has(this.fdNext)) this.fdNext++;
        return this.fdNext++;
    }

    /**
     * _ftol / __ftol: convert ST(0) to a signed __int64 (truncate toward zero), pop ST(0), and
     * return the FULL 64-bit result in EDX:EAX. Returning only a clamped int32 (old behaviour)
     * broke 64-bit users — notably the UE1 launcher's RDTSC timebase `now = _ftol(seconds*2^32)`,
     * which exceeds INT32_MAX within ~0.5s and pinned per-frame DeltaTime to 0 (frozen splash).
     * JS fallback — primary path is WASM hypercall handler 17 (kept in sync).
     */
    private ftol(): number {
        try {
            const value = fpuGetST(this.process.v86, 0);
            fpuPop(this.process.v86);
            const v = Math.trunc(value);
            const reg = (this.process as any)?.dispatcher?.cachedReg32;
            if (reg) reg[2] = Math.floor(v / 4294967296) | 0;  // EDX = high 32
            return (v >>> 0) | 0;                               // EAX = low 32
        } catch (e) {
            Logger.log(LogCategory.SYSTEM, `msvcrt._ftol failed: ${e}`);
            return 0;
        }
    }

    /**
     * ceil(x): args are a double passed as two u32 (lo, hi)
     * Returns double via FPU ST(0) — but MSVC cdecl ceil returns in ST(0),
     * and the thunk system puts EAX as return. We return the integer part in EAX
     * and set ST(0) for the FPU-aware caller.
     */
    private ceil(lo: number, hi: number): number {
        const value = this.u32PairToDouble(lo, hi);
        const result = Math.ceil(value);
        fpuPush(this.process.v86, result);
        return (result | 0) >>> 0;
    }

    private floor(lo: number, hi: number): number {
        const value = this.u32PairToDouble(lo, hi);
        const result = Math.floor(value);
        fpuPush(this.process.v86, result);
        return (result | 0) >>> 0;
    }

    private isnan(lo: number, hi: number): number {
        const value = this.u32PairToDouble(lo, hi);
        return Number.isNaN(value) ? 1 : 0;
    }

    private finite(lo: number, hi: number): number {
        const value = this.u32PairToDouble(lo, hi);
        return Number.isFinite(value) ? 1 : 0;
    }

    private localeAddr = 0;
    /** The C++ library's locale view of the CRT's current locale (VC6 _Locinfo). */
    getCppLocaleSnapshot(): Vc6LocaleSnapshot {
        if (this.localeOf(LC_COLLATE) !== "C" || this.localeOf(LC_CTYPE) !== "C") {
            throw new Error(`msvcrt: non-C locale snapshot is not implemented (${this.currentLocale})`);
        }
        this.ensureRuntimeStorage();
        return { collateHandle: 0, collateCodePage: 0, ctypeHandle: 0, ctypeCodePage: 0,
            ctypeTable: this.pctypeTableAddr };
    }

    private currentLocale = "C";
    private localeOf(category: number): string { return crtLocaleName(this.currentLocale, category); }
    /** The code page of LC_CTYPE; 0 in the "C" locale. */
    private localeCodePage(): number { return this.localeOf(LC_CTYPE) === "C" ? 0 : EmulatorConfig.getInstance().ansiCodePage; }

    /**
     * The name of the category after the change, or null when it is refused. An empty name means the default of
     * the user in Windows; here it leaves the locale as it is, because only LC_CTYPE and LC_TIME have an effect.
     */
    private setlocale(category: number, requested: string): string | null {
        if (category >>> 0 > LC_TIME) { this.setErrno(22); return null; } // EINVAL
        const next = requested ? changeCrtLocale(this.currentLocale, category, requested) : this.currentLocale;
        if (next === null) return null;
        this.currentLocale = next;
        // A locale change flips tolower/toupper's 0x80-0xFF range between ASCII-only ("C")
        // and the ANSI codepage's case-folding — rebuild the shared LUTs (stub + JS read them).
        this.buildCaseTables();
        return this.localeOf(category);
    }

    /**
     * struct lconv* localeconv(void) — 10 char* fields then 8 chars (48 bytes).
     * Only LC_NUMERIC is ever set by setlocale() here, so the struct stays the "C"
     * locale's: "." for decimal_point, empty strings elsewhere, CHAR_MAX for the
     * formatting chars ("not available", which is what the C locale specifies).
     * Callers that parse floats locale-independently read decimal_point and compare.
     */
    private lconvAddr = 0;
    private localeconv(): number {
        if (this.lconvAddr) return this.lconvAddr >>> 0;
        const LCONV_SIZE = 48;
        const empty = this.process.memory.alloc(2, "THUNK_DATA", "rw");
        this.writeCString(empty, "");
        const dot = this.process.memory.alloc(2, "THUNK_DATA", "rw");
        this.writeCString(dot, ".");
        const addr = this.process.memory.alloc(LCONV_SIZE, "THUNK_DATA", "rw");
        Mem.writeUint32(addr, dot);
        for (let off = 4; off < 40; off += 4) Mem.writeUint32(addr + off, empty);
        for (let off = 40; off < LCONV_SIZE; off++) Mem.writeUint8(addr + off, 0x7f); // CHAR_MAX
        this.lconvAddr = addr;
        return addr >>> 0;
    }

    // ==================== Formatted output (new) ====================

    private vsprintf(dest: number, fmtPtr: number, reader: VaListReader | ArrayVaListReader): number {
        if (!dest || !fmtPtr) return -1;
        const text = this.formatNarrow(readByteText(fmtPtr, 0x100000), reader);
        Mem.writeBytes(dest, textToBytes(text + "\0"));
        return text.length;
    }

    /**
     * (buffer, count, format, ...): _snprintf and its relatives. The terminator is only written when
     * there is room for it, and without a buffer the result is the length the text would have.
     */
    private countedPrintf(args: number[], reader: VaListReader | ArrayVaListReader, wide: boolean): number {
        const dest = (args[0] ?? 0) >>> 0;
        const count = (args[1] ?? 0) >>> 0;
        const fmtPtr = args[2] ?? 0;
        if (!fmtPtr || (!dest && count)) { this.setErrno(22); return -1; } // EINVAL
        const text = wide
            ? this.formatWide(this.readWString(fmtPtr, Msvcrt.MAX_WIDE_SCAN_CHARS), reader)
            : this.formatNarrow(readByteText(fmtPtr, 0x100000), reader);
        if (wide) Logger.log(LogCategory.THUNK, `_vsnwprintf: len=${text.length} cap=${count} text=${JSON.stringify(text.slice(0, 512))}`);
        const units = wide ? WIDE.units(text) : textToBytes(text);
        if (!dest) return units.length;
        const kept = units.length < count ? units.length + 1 : count;
        const out = wide ? new Uint16Array(kept) : new Uint8Array(kept);
        out.set(units.subarray(0, kept));
        if (kept) Mem.writeBytes(dest, new Uint8Array(out.buffer));
        return units.length > count ? -1 : units.length;
    }
    private swprintf(dest: number, fmtPtr: number, reader: VaListReader | ArrayVaListReader): number {
        if (!dest || !fmtPtr) return -1;
        const out = this.formatWide(this.readWString(fmtPtr, Msvcrt.MAX_WIDE_SCAN_CHARS), reader);
        this.writeWString(dest, out);
        return out.length;
    }

    // ==================== High-level file I/O (FILE*) ====================

    // Simple FILE* simulation: we use the fd number as the FILE* pointer value
    // and store a mapping. Real FILE structs aren't needed since apps only pass
    // the pointer back to us.
    private fileStreams: Map<number, MsvcrtFileStream> = new Map();
    private nextFilePtr = 0x70000000; // pseudo-pointer space for FILE*
    /**
     * When true, fopen hands out a REAL zeroed guest FILE struct instead of the
     * 0x70000000 token. Borland/Watcom CRTs inline getc/putc, dereferencing FILE
     * internals directly (Borland layout: level@+0, curp@+20); a bare token
     * (which is outside guest RAM) makes those reads garbage and corrupts e.g.
     * the LZSS decompressor's input stream. A zeroed struct keeps level<=0, so the
     * inlined macro always falls through to _fgetc/_fputc, which our VFS handlers
     * implement. Enabled via enableRealFileStructs() (see modules/cw3220).
     */
    private useRealFileStructs = false;
    /**
     * MSVC `struct _iobuf` (32-bit): char *_ptr@0, int _cnt@4, char *_base@8,
     * int _flag@12, int _file@16, int _charbuf@20, int _bufsiz@24, char *_tmpfname@28.
     * MSVC compiles ferror/feof/getc/putc/fileno as MACROS straight over these fields,
     * so a FILE* has to be real guest memory with live values — a bare token makes
     * `ferror(f)` read whatever happens to sit at that address (Serious Sam read a
     * stray _IOERR bit and rejected every .gro it had just parsed correctly).
     * `_cnt`=0 with a NULL `_ptr` keeps getc/putc on the _filbuf/_flsbuf path.
     */
    private static readonly MSVC_FILE_SIZE = 32;
    private static readonly MSVC_FILE_CNT_OFF = 4;
    private static readonly MSVC_FILE_BASE_OFF = 8;
    private static readonly MSVC_FILE_FLAG_OFF = 12;
    private static readonly MSVC_FILE_FD_OFF = 16;
    /** `_charbuf`, which no macro looks at: the file position behind the buffer, all ones from 4 GB on. */
    private static readonly MSVC_FILE_END_OFF = 20;
    private static readonly MSVC_FILE_BUFSIZ_OFF = 24;
    private static readonly MSVC_IOREAD = 0x0001;
    private static readonly MSVC_IOWRT = 0x0002;
    /**
     * Set while the buffer holds bytes of the file and nothing is pushed back. The guest's getc macro
     * and the native fread, fseek, ftell and fgetc (crt_files.rs) then use it without a call to this module.
     */
    private static readonly MSVC_IOMYBUF = 0x0008;
    private static readonly MSVC_IOEOF = 0x0010;
    private static readonly MSVC_IOERR = 0x0020;
    private static readonly MSVC_IORW = 0x0080;
    /** Borland CW3220/Turbo-C FILE layout (32-bit): int level, …, char *curp @ +20. */
    private static readonly BORLAND_FILE_SIZE = 32;
    private static readonly BORLAND_FILE_LEVEL_OFF = 0;
    private static readonly BORLAND_FILE_CURP_OFF = 20;
    /** getc refill chunk for buffered (inlined-getc) mode. One trap per chunk instead
     *  of per byte — turns a per-byte OUT-trap storm (minutes for a big LZSS stream)
     *  into a few chunk reads. */
    private static readonly GETC_CHUNK = 256 * 1024;
    /** What an MSVC FILE reads ahead: the CRT's own _INTERNAL_BUFSIZ. */
    private static readonly READ_BUFFER = 4096;
    /** Buffered getc: on refill, read a 256KB CHUNK into a guest buffer and point the
     *  guest's FILE->curp/level at it, so the inlined getc macro drains it straight from
     *  guest RAM with ZERO traps (faithful to how Borland's getc drains FILE's internal
     *  buffer) — one trap per chunk instead of one per byte. Only engages for real-FILE-
     *  struct streams (Borland/Watcom CRTs). The old "T2 has no context" SuspendThread(self)
     *  scheduler bug that blocked verifying this is fixed (see dwnoir-bringup memory). */
    private static readonly BUFFERED_GETC = true;

    /** Route fopen through real guest FILE structs (for CRTs that inline getc/putc). */
    enableRealFileStructs(): void { this.useRealFileStructs = true; }

    /**
     * Borland FILE field offsets, exposed so the inline x86 getc stub
     * (crt-slab-stubs writeGetcStub) reads/writes the SAME fields this module's
     * buffered-getc path fills. Single source of truth — keep them in lockstep.
     */
    getBorlandFileLayout(): { levelOff: number; curpOff: number; size: number } {
        return {
            levelOff: Msvcrt.BORLAND_FILE_LEVEL_OFF,
            curpOff: Msvcrt.BORLAND_FILE_CURP_OFF,
            size: Msvcrt.BORLAND_FILE_SIZE,
        };
    }

    /**
     * Re-sync handle.position with the guest getc buffer's unconsumed bytes
     * (FILE->level) and mark the buffer empty. Buffered getc advances handle.position
     * by a whole chunk up front, so any non-getc op (fseek/ftell/fread) must first
     * "give back" the bytes the guest hasn't consumed yet, else positions drift.
     */
    private flushGetcBuffer(filePtr: number, stream: MsvcrtFileStream): void {
        if (!this.useRealFileStructs) { this.dropReadBuffer(stream); return; }
        const handle = stream.handle;
        const levelOff = Msvcrt.BORLAND_FILE_LEVEL_OFF;
        const curpOff = Msvcrt.BORLAND_FILE_CURP_OFF;
        const level = Mem.readInt32(filePtr + levelOff) ?? 0;
        if (level > 0) {
            // Through the seek API, not the field: the rewind has to go past the read
            // window the same way any other seek does.
            System.getInstance().fileSystem.setPosition(handle, -level, 1 /* FILE_CURRENT */);
            Mem.writeUint32(filePtr + levelOff, 0); // level = 0 → next getc refills
            Mem.writeUint32(filePtr + curpOff, 0);
        }
    }

    /** The bytes a FILE's buffer still holds. Its file handle stands behind them. */
    private bufferedBytes(stream: MsvcrtFileStream): number {
        const file = stream.structPtr;
        if (file === undefined) return 0;
        if (this.useRealFileStructs) return Math.max(0, Mem.readInt32(file + Msvcrt.BORLAND_FILE_LEVEL_OFF) ?? 0);
        if (!((Mem.readUint32(file + Msvcrt.MSVC_FILE_FLAG_OFF) ?? 0) & Msvcrt.MSVC_IOMYBUF)) return 0;
        return Math.max(0, Mem.readInt32(file + Msvcrt.MSVC_FILE_CNT_OFF) ?? 0);
    }

    /** Gives back what an MSVC FILE has read ahead: afterwards the handle stands where the stream does. */
    private dropReadBuffer(stream: MsvcrtFileStream): void {
        const file = stream.structPtr;
        if (file === undefined || this.useRealFileStructs) return;
        let left = 0;
        const locked = lockGuestStubs();
        try {
            const flag = Mem.readUint32(file + Msvcrt.MSVC_FILE_FLAG_OFF) ?? 0;
            if (!(flag & Msvcrt.MSVC_IOMYBUF)) return;
            left = this.bufferedBytes(stream);
            Mem.writeUint32(file + Msvcrt.MSVC_FILE_FLAG_OFF, flag & ~Msvcrt.MSVC_IOMYBUF);
            Mem.writeUint32(file, 0);
            Mem.writeUint32(file + Msvcrt.MSVC_FILE_CNT_OFF, 0);
        } finally { unlockGuestStubs(locked); }
        if (left) System.getInstance().fileSystem.setPosition(stream.handle, -left, 1 /* FILE_CURRENT */);
    }

    /**
     * The next `count` bytes of a binary stream that is only read, through the buffer of its FILE; fewer
     * at the end of the file. Null where the buffer does not apply or the file is not resident: nothing
     * is buffered then, and the stream has not moved. The view is good for this turn only.
     */
    private takeBuffered(stream: MsvcrtFileStream, count: number): Uint8Array | null {
        const file = stream.structPtr;
        if (file === undefined || this.useRealFileStructs || stream.text) return null;
        let next = 0;
        const locked = lockGuestStubs();
        try {
            const left = this.bufferedBytes(stream);
            if (left >= count) {
                next = Mem.readUint32(file) ?? 0;
                Mem.writeUint32(file, next + count);
                Mem.writeUint32(file + Msvcrt.MSVC_FILE_CNT_OFF, left - count);
            }
        } finally { unlockGuestStubs(locked); }
        if (next) return Mem.getView()!.subarray(next, next + count);
        this.dropReadBuffer(stream);
        // A Win32 handle under the descriptor moves without our knowledge.
        if (count > Msvcrt.READ_BUFFER || stream.ungetChar >= 0 || stream.ungetWide !== undefined || stream.wideRead
            || (stream.handle.access & 0xc0000000) >>> 0 !== 0x80000000 || this.fdHandles?.has(stream.fd)) return null;
        stream.bufPtr ||= this.malloc(Msvcrt.READ_BUFFER) >>> 0;
        const base = stream.bufPtr, view = Mem.getView();
        if (!base || !view) return null;
        const got = System.getInstance().fileSystem.readIntoSync(stream.handle, view, base, Msvcrt.READ_BUFFER, "park-preferred");
        if (got === null) return null;
        const taken = Math.min(got, count), end = stream.handle.position;
        const filling = lockGuestStubs();
        try {
            Mem.writeUint32(file, base + taken);
            Mem.writeUint32(file + Msvcrt.MSVC_FILE_CNT_OFF, got - taken);
            Mem.writeUint32(file + Msvcrt.MSVC_FILE_BASE_OFF, base);
            Mem.writeUint32(file + Msvcrt.MSVC_FILE_BUFSIZ_OFF, Msvcrt.READ_BUFFER);
            Mem.writeUint32(file + Msvcrt.MSVC_FILE_END_OFF, Math.min(end, 0xffffffff));
            Mem.writeUint32(file + Msvcrt.MSVC_FILE_FLAG_OFF, (Mem.readUint32(file + Msvcrt.MSVC_FILE_FLAG_OFF) ?? 0) | Msvcrt.MSVC_IOMYBUF);
        } finally { unlockGuestStubs(filling); }
        return Mem.getView()!.subarray(base, base + taken);
    }

    /** The file behind a descriptor. A FILE on it shares its cursor and gives back what it has read ahead. */
    private descriptorFile(fd: number): VfsFileHandle | undefined {
        const handle = this.fds.get(fd);
        if (handle) for (const stream of this.fileStreams.values()) if (stream.handle === handle) this.dropReadBuffer(stream);
        return handle;
    }

    private fopen(pathPtr: number, modePtr: number): number {
        const path = this.readCString(pathPtr, 512);
        const mode = this.readCString(modePtr, 16);
        return this.fopenPath(path, mode);
    }

    /**
     * freopen binds a NEW file to the SAME FILE*, which is the whole reason a caller uses it
     * (redirecting stdout to a log keeps every `stdout` reference valid). Opening a second
     * stream and returning that pointer instead would leave the caller's own `stdout` still
     * pointing at the console.
     */
    private freopen(pathPtr: number, modePtr: number, filePtr: number, wide: boolean): number {
        if (!filePtr) { this.setErrno(22); return 0; } // EINVAL
        const path = wide ? this.readWString(pathPtr, Msvcrt.MAX_WIDE_SCAN_CHARS) : this.readCString(pathPtr, 512);
        const mode = wide ? this.readWString(modePtr, 16) : this.readCString(modePtr, 16);
        const existing = this.fileStreams.get(filePtr);
        if (existing) {
            this.dropReadBuffer(existing);
            this.dropFd(existing.fd);
            this.fileStreams.delete(filePtr);
            // Same teardown fclose does, minus the FILE* itself — that is the caller's
            // pointer and the new stream is about to be re-homed onto it.
            if (existing.bufPtr) { try { this.free(existing.bufPtr); } catch { /* best-effort */ } }
        }
        const fresh = this.fopenPath(path, mode);
        if (!fresh) return 0;
        const stream = this.fileStreams.get(fresh);
        if (!stream) return 0;
        // Re-home the new stream onto the caller's FILE*, then drop the placeholder the
        // open allocated for it.
        this.fileStreams.delete(fresh);
        this.fileStreams.set(filePtr, stream);
        if (stream.structPtr && stream.structPtr !== filePtr) {
            try { this.free(stream.structPtr); } catch { /* best-effort */ }
            stream.structPtr = undefined;
        }
        return filePtr >>> 0;
    }

    /** tmpnam: a per-process unique name in the temp directory, returned in a static buffer. */
    private tmpnam(bufPtr: number): number {
        const name = `\\s${(this.tempnamCounter++ & 0xffff).toString(16).padStart(4, "0")}.`;
        if (bufPtr) {
            this.writeCString(bufPtr, name);
            return bufPtr >>> 0;
        }
        if (!this.tmpnamBuf) this.tmpnamBuf = this.process.memory.alloc(64, "THUNK_DATA", "rw");
        this.writeCString(this.tmpnamBuf, name);
        return this.tmpnamBuf >>> 0;
    }

    private wfopen(pathPtr: number, modePtr: number): number {
        const path = this.readWString(pathPtr, Msvcrt.MAX_WIDE_SCAN_CHARS);
        const mode = this.readWString(modePtr, 16);
        return this.fopenPath(path, mode);
    }

    /** The *_s forms: the stream goes to `*filePtr` and the error code is the result. */
    private openChecked(filePtr: number, open: () => number): number {
        if (!filePtr) { this.setErrno(22); return 22; } // EINVAL
        const file = open();
        Mem.writeUint32(filePtr, file);
        return file ? 0 : Mem.readUint32(this.errnoAddr) ?? 22;
    }

    private fopenPath(path: string, mode: string): number {
        if (!path || !/^ *[rwa]/.test(mode)) { this.setErrno(22); return 0; } // EINVAL

        const GENERIC_READ = 0x80000000;
        const GENERIC_WRITE = 0x40000000;
        const OPEN_EXISTING = 3;
        const CREATE_ALWAYS = 2;
        const OPEN_ALWAYS = 4;

        let access = GENERIC_READ;
        let disposition = OPEN_EXISTING;

        if (mode.includes("w")) {
            access = GENERIC_WRITE;
            disposition = CREATE_ALWAYS;
        } else if (mode.includes("a")) {
            access = GENERIC_READ | GENERIC_WRITE;
            disposition = OPEN_ALWAYS;
        }
        if (mode.includes("+")) {
            access = GENERIC_READ | GENERIC_WRITE;
        }

        const vfs = System.getInstance().fileSystem;
        const handle = vfs.openSync(path, access, disposition);
        if (!handle) {
            this.setErrno(Msvcrt.errnoForOpenFailure(vfs.classifyOpenFailure(path, disposition)));
            return 0;
        }

        if (mode.includes("a")) {
            handle.position = vfs.getFileSize(handle.path);
        }

        const fd = this.nextFd();
        this.fds.set(fd, handle);

        return this.createFileStream(fd, handle, mode);
    }

    /**
     * Allocate the guest-visible FILE object and register the stream. Both CRT
     * families inline stdio macros over FILE internals, so the pointer must be real
     * guest memory — see MSVC_FILE_SIZE (default) and BORLAND_FILE_SIZE
     * (enableRealFileStructs, which also drives the buffered-getc path).
     */
    private createFileStream(fd: number, handle: VfsFileHandle, mode: string): number {
        const borland = this.useRealFileStructs;
        const size = borland ? Msvcrt.BORLAND_FILE_SIZE : Msvcrt.MSVC_FILE_SIZE + GUEST_LOCK_SIZE;
        let structPtr: number | undefined = this.malloc(size) >>> 0;
        let filePtr: number;
        if (structPtr) {
            this.memset(structPtr, 0, size);
            filePtr = structPtr;
        } else {
            filePtr = this.nextFilePtr;   // OOM — fall back to a token
            this.nextFilePtr += 4;
            structPtr = undefined;
        }
        // Text mode (no "b") strips CRLF→LF on read, matching the MSVC CRT. SS2's config
        // files are CRLF; without this, fgets returns "...install.cfg\r\n" and the parsed
        // directive value keeps a trailing \r → fopen("install.cfg\r") fails → resources
        // never load. Binary mode ("b") reads bytes verbatim.
        // Without a letter `_fmode` decides: a program linked with binmode.obj sets it to binary.
        const binaryByDefault = this.fmodeAddr ? ((Mem.readUint32(this.fmodeAddr) ?? 0) & 0x8000) !== 0 : false;
        const text = !mode.includes("b") && (mode.includes("t") || !binaryByDefault);
        const flagBase = borland
            ? undefined
            : mode.includes("+") ? Msvcrt.MSVC_IORW
                : mode.includes("r") ? Msvcrt.MSVC_IOREAD : Msvcrt.MSVC_IOWRT;
        if (structPtr && flagBase !== undefined) {
            Mem.writeUint32(structPtr + Msvcrt.MSVC_FILE_FLAG_OFF, flagBase);
            Mem.writeUint32(structPtr + Msvcrt.MSVC_FILE_FD_OFF, fd);
            initGuestLock(structPtr + Msvcrt.MSVC_FILE_SIZE);
        }
        this.fileStreams.set(filePtr, this.makeFileStream(fd, handle, text, structPtr));
        return filePtr >>> 0;
    }

    /**
     * eof/err write THROUGH to the guest FILE's `_flag` — MSVC's ferror/feof are
     * macros that never call us, so the struct IS the answer the app reads. One
     * place, so every existing `stream.err = true` stays honest.
     */
    private makeFileStream(
        fd: number, handle: VfsFileHandle, text: boolean,
        structPtr: number | undefined, eof = false, err = false,
    ): MsvcrtFileStream {
        const sync = (): void => {
            if (structPtr === undefined || this.useRealFileStructs) return;
            const flag = Mem.readUint32(structPtr + Msvcrt.MSVC_FILE_FLAG_OFF) ?? 0;
            Mem.writeUint32(structPtr + Msvcrt.MSVC_FILE_FLAG_OFF, (flag & ~(Msvcrt.MSVC_IOEOF | Msvcrt.MSVC_IOERR))
                | (eof ? Msvcrt.MSVC_IOEOF : 0) | (err ? Msvcrt.MSVC_IOERR : 0));
        };
        return {
            fd, handle, ungetChar: -1, text, structPtr,
            get eof(): boolean { return eof; },
            set eof(v: boolean) { eof = v; sync(); },
            get err(): boolean { return err; },
            set err(v: boolean) { err = v; sync(); },
        };
    }

    private fclose(filePtr: number): number | Promise<ThunkResult> {
        const stream = this.fileStreams.get(filePtr);
        if (!stream) return -1;
        this.dropReadBuffer(stream);
        const handleClosed = this.dropFd(stream.fd);
        this.fileStreams.delete(filePtr);
        if (stream.bufPtr) { try { this.free(stream.bufPtr); } catch { /* best-effort */ } }
        if (stream.structPtr) { try { this.free(stream.structPtr); } catch { /* best-effort */ } }
        if (this.temporaryFiles.get(stream.handle.path)?.owner === stream) {
            return this.deleteTemporaryFile(stream.handle.path).then(
                () => ({ value: 0, stackCleanup: 0 }),
                (error) => {
                    this.setErrno(5);
                    Logger.warn(LogCategory.SYSTEM, `fclose temporary file: ${error}`);
                    return { value: -1, stackCleanup: 0 };
                },
            );
        }
        if (!handleClosed) { this.setErrno(9); return -1; }
        return 0;
    }

    /** tmpfile: a new binary update stream on a unique file, deleted when it is closed. */
    private tmpfile(): number {
        const vfs = System.getInstance().fileSystem;
        for (let attempt = 0; attempt < 32767; attempt++) {
            const path = vfs.resolvePath(`\\s${(this.tempnamCounter++).toString(16)}.tmp`);
            if (vfs.fileExists(path)) continue;
            // CREATE_NEW: a candidate name must never truncate an existing file.
            const handle = vfs.openSync(path, 0xc0000000, 1);
            if (!handle) { this.setErrno(13); return 0; }
            const fd = this.nextFd();
            this.fds.set(fd, handle);
            const fp = this.createFileStream(fd, handle, "w+b");
            this.temporaryFiles.set(handle.path, { vfs, owner: this.fileStreams.get(fp)! });
            return fp;
        }
        this.setErrno(24); // EMFILE
        return 0;
    }

    /** Closes every stream of tmpfile, which removes its file, and returns how many there were. */
    private rmtmp(): number | Promise<ThunkResult> {
        const owners = new Set(Array.from(this.temporaryFiles.values(), (entry) => entry.owner));
        const open = [...this.fileStreams].filter(([, stream]) => owners.has(stream)).map(([filePtr]) => filePtr);
        if (!open.length) return 0;
        return Promise.all(open.map((filePtr) => this.fclose(filePtr))).then(() => ({ value: open.length, stackCleanup: 0 }));
    }

    private deleteTemporaryFile(path: string): Promise<void> {
        const entry = this.temporaryFiles.get(path);
        if (!entry) return Promise.resolve();
        if (entry.deleting) return entry.deleting;
        entry.deleting = (async () => {
            const removed = await entry.vfs.deleteFile(path);
            if (!removed && entry.vfs.fileExists(path)) throw new Error(`tmpfile cleanup failed: ${path}`);
            if (this.temporaryFiles.get(path) === entry) this.temporaryFiles.delete(path);
        })().catch((error) => { entry.deleting = undefined; throw error; });
        return entry.deleting;
    }

    /** Normal termination removes the temporary files tmpfile created and nobody closed. */
    async cleanupProcessFiles(): Promise<void> {
        await Promise.all(Array.from(this.temporaryFiles.keys(), (path) => this.deleteTemporaryFile(path)));
    }

    private readFileValue(filePtr: number, wide: boolean): number | Promise<ThunkResult> {
        const failure = wide ? 0xffff : -1;
        const stream = this.fileStreams.get(filePtr);
        if (!stream) { this.setErrno(filePtr ? 9 : 22); return failure; }
        if ((stream.handle.access & 0x80000000) === 0) { stream.err = true; this.setErrno(9); return failure; }
        this.flushGetcBuffer(filePtr, stream);
        if (wide && stream.ungetWide !== undefined) {
            const ch = stream.ungetWide;
            stream.ungetWide = undefined;
            return ch;
        }
        if (stream.eof) return failure;
        const codePage = this.localeCodePage();
        const textByte = () => this.nextByte(stream);
        const readValue = function* (self: Msvcrt): Generator<number, number, Uint8Array> {
            const first = yield* textByte();
            if (first < 0) return failure;
            const count = wide ? (stream.text ? crtFileCharBytes(first, codePage) : 2) : 4;
            const bytes = new Uint8Array(Math.max(count, 1));
            bytes[0] = first;
            for (let i = 1; i < count; i++) {
                const b = yield* textByte();
                if (b < 0) {
                    if (wide && stream.text) { stream.err = true; self.setErrno(42); }
                    return failure;
                }
                bytes[i] = b;
            }
            if (!wide) return new DataView(bytes.buffer).getInt32(0, true);
            const ch = stream.text ? (count ? decodeCrtFileChar(bytes, codePage) : null) : bytes[0] | (bytes[1] << 8);
            if (ch === null) { stream.err = true; self.setErrno(42); return failure; }
            stream.wideRead = true;
            self.dropReadBuffer(stream);
            return ch;
        };
        return this.runRead(stream, readValue(this), failure);
    }

    /**
     * The next byte of a stream, -1 at its end. In text mode CRLF is one LF and Ctrl-Z ends the file.
     * A coroutine: it yields how many bytes it needs and is resumed with them, with none at the end of the file.
     */
    private *nextByte(stream: MsvcrtFileStream): Generator<number, number, Uint8Array> {
        const raw = function* (): Generator<number, number, Uint8Array> {
            if (stream.ungetChar >= 0) { const b = stream.ungetChar; stream.ungetChar = -1; return b; }
            const data = yield 1;
            if (!data.length) { stream.eof = true; return -1; }
            return data[0]!;
        };
        if (stream.text && stream.eof) return -1;
        const b = yield* raw();
        if (!stream.text || b < 0) return b;
        if (b === 0x1a) { stream.eof = true; return -1; }
        if (b === 0x0d) {
            const next = yield* raw();
            if (next === 0x0a) return next;
            if (next >= 0) stream.ungetChar = next;
        }
        return b;
    }

    /**
     * Runs such a coroutine on the bytes of the stream's file. What is not resident is awaited, so it never
     * has to pass for the end of the file.
     */
    private runRead(stream: MsvcrtFileStream, loop: Generator<number, number, Uint8Array>, failure: number): number | Promise<ThunkResult> {
        const vfs = System.getInstance().fileSystem;
        const fail = (): number => { stream.err = true; this.setErrno(5); return failure; };
        try {
            let step = loop.next(EMPTY_BYTES);
            while (!step.done) {
                const data = this.takeBuffered(stream, step.value) ?? vfs.readSync(stream.handle, step.value, "park-preferred");
                if (data === null) {
                    const wanted = step.value;
                    return (async (): Promise<ThunkResult> => {
                        try {
                            let next = loop.next(await vfs.read(stream.handle, wanted));
                            while (!next.done) {
                                this.dropReadBuffer(stream);
                                next = loop.next(await vfs.read(stream.handle, next.value));
                            }
                            return { value: next.value >>> 0, stackCleanup: 0 };
                        } catch { return { value: fail() >>> 0, stackCleanup: 0 }; }
                    })();
                }
                step = loop.next(data);
            }
            return step.value;
        } catch { return fail(); }
    }
    /**
     * fgetws: fgetwc until L'\n' (kept), count-1 characters, or WEOF. NULL on read error or EOF before any character; a successful line is NUL-terminated.
     */
    private fgetws(bufPtr: number, count: number, filePtr: number): number | Promise<ThunkResult> {
        const n = count | 0;
        if (!bufPtr || n <= 0 || !filePtr) { this.setErrno(22); return 0; }
        let read = 0, eof = false;
        const take = (ch: number): boolean => {
            if (ch === 0xffff) { eof = true; return true; }
            Mem.writeUint16(bufPtr + 2 * read++, ch);
            return ch === 0x0a;
        };
        const finish = (): number => {
            if (eof && (read === 0 || this.fileStreams.get(filePtr)?.err)) return 0;
            Mem.writeUint16(bufPtr + 2 * read, 0);
            return bufPtr >>> 0;
        };
        const resume = async (pending: Promise<ThunkResult>): Promise<ThunkResult> => {
            let complete = take((await pending).value);
            while (!complete && read < n - 1) {
                const next = this.readFileValue(filePtr, true);
                complete = take(next instanceof Promise ? (await next).value : next);
            }
            return { value: finish(), stackCleanup: 0 };
        };
        while (read < n - 1) {
            const next = this.readFileValue(filePtr, true);
            if (next instanceof Promise) return resume(next);
            if (take(next)) break;
        }
        return finish();
    }

    private writeFileValue(value: number, filePtr: number, wide: boolean): number | Promise<ThunkResult> {
        if (wide) return this.writeWide(Uint16Array.of(value), filePtr, value & 0xffff, 0xffff);
        const bytes = new Uint8Array(4);
        new DataView(bytes.buffer).setInt32(0, value, true);
        return this.writeWhole(filePtr, () => bytes, value | 0, -1);
    }

    private fwprintf(filePtr: number, fmtPtr: number, reader: VaListReader | ArrayVaListReader): number | Promise<ThunkResult> {
        if (!fmtPtr) { this.setErrno(22); return -1; } // EINVAL
        const units = WIDE.units(this.formatWide(this.readWString(fmtPtr, Msvcrt.MAX_WIDE_SCAN_CHARS), reader)) as Uint16Array;
        return this.writeWide(units, filePtr, units.length, -1);
    }

    private fputws(strPtr: number, filePtr: number): number | Promise<ThunkResult> {
        if (!strPtr) { this.setErrno(22); return -1; } // EINVAL
        return this.writeWide(readUnits(WIDE, strPtr) as Uint16Array, filePtr, 0, -1);
    }

    /** Wide characters are stored as they are in a binary stream and converted by the locale in a text one. */
    private writeWide(units: Uint16Array, filePtr: number, result: number, failure: number): number | Promise<ThunkResult> {
        const codePage = this.localeCodePage();
        return this.writeWhole(filePtr, (stream) => {
            if (!stream.text) return new Uint8Array(units.buffer, units.byteOffset, units.byteLength);
            const bytes: number[] = [];
            for (const unit of units) {
                const encoded = encodeCrtFileChar(unit, codePage);
                if (!encoded) return null;
                bytes.push(...encoded);
            }
            return Uint8Array.from(bytes);
        }, result, failure);
    }

    /** Writes bytes that count only if all of them are written. `encode` gives null for a character that the stream cannot hold. */
    private writeWhole(filePtr: number, encode: (stream: MsvcrtFileStream) => Uint8Array | null, result: number, failure: number): number | Promise<ThunkResult> {
        const stream = this.fileStreams.get(filePtr);
        if (!stream) { this.setErrno(filePtr ? 9 : 22); return failure; }
        if ((stream.handle.access & 0x40000000) === 0) { stream.err = true; this.setErrno(9); return failure; }
        this.flushGetcBuffer(filePtr, stream);
        const bytes = encode(stream);
        if (!bytes) { stream.err = true; this.setErrno(42); return failure; }
        return this.writeStream(stream, bytes, taken => {
            if (taken === bytes.length) return result;
            this.setErrno(5);
            return failure;
        });
    }
    /**
     * Writes to a FILE, to a text one with a CR before every LF. `answer` gets the number of
     * bytes of `data` that were written, or -1, and gives what the function returns.
     */
    private writeStream(stream: MsvcrtFileStream, data: Uint8Array, answer: (taken: number) => number): number | Promise<ThunkResult> {
        const vfs = System.getInstance().fileSystem, bytes = stream.text ? lineFeedsToCrLf(data) : data;
        const finish = (written: number): number => {
            if (written < bytes.length) stream.err = true;
            return answer(written === bytes.length ? data.length : Math.min(written, data.length));
        };
        try {
            const written = vfs.writeSync(stream.handle, bytes);
            if (written >= 0) return finish(written);
            // The overlay is not ready for a sync write. The bytes may be guest memory, which does not wait for it.
            const held = bytes.slice();
            return (async (): Promise<ThunkResult> => {
                try { return { value: finish(await vfs.write(stream.handle, held)), stackCleanup: 0 }; }
                catch { return { value: finish(-1), stackCleanup: 0 }; }
            })();
        } catch { return finish(-1); }
    }

    /** fseek/fsetpos/rewind clear the end-of-file indicator and discard an ungetwc push-back.
     *  https://learn.microsoft.com/en-us/cpp/c-runtime-library/reference/fseek-fseeki64 */
    private discardWidePushback(stream: MsvcrtFileStream): void {
        stream.eof = false;
        stream.ungetWide = undefined;
        stream.wideRead = false;
    }

    private ungetwc(ch: number, filePtr: number): number {
        const stream = this.fileStreams.get(filePtr);
        if (!stream) { this.setErrno(filePtr ? 9 : 22); return 0xffff; }
        const code = ch & 0xffff;
        if (code === 0xffff || !stream.wideRead || stream.ungetWide !== undefined || !(stream.handle.access & 0x80000000)) return 0xffff;
        if (stream.text && !encodeCrtFileChar(code, this.localeCodePage())) {
            this.setErrno(42);
            return 0xffff;
        }
        stream.ungetWide = code;
        stream.eof = false;
        return code;
    }


    private fread(ctx: unknown, mem: Uint8Array, bufPtr: number, size: number, count: number, filePtr: number): number | Promise<ThunkResult> {
        const stream = this.fileStreams.get(filePtr);
        if (!stream) return 0;
        const elemSize = size >>> 0;
        const numElems = count >>> 0;
        const totalBytes = elemSize * numElems;
        if (totalBytes === 0) return 0;
        if (this.useRealFileStructs) this.flushGetcBuffer(filePtr, stream);
        if ((stream.handle.access & 0x80000000) === 0) { stream.err = true; this.setErrno(9); return 0; }
        if (stream.text) return this.runRead(stream, this.readText(stream, bufPtr, totalBytes, elemSize), 0);
        const pushed = stream.ungetChar >= 0 ? 1 : 0;
        if (pushed) { Mem.writeUint8(bufPtr, stream.ungetChar); stream.ungetChar = -1; }
        const wanted = totalBytes - pushed;
        const vfs = System.getInstance().fileSystem;
        const ahead = wanted ? this.takeBuffered(stream, wanted) : null;
        const startPos = stream.handle.position;
        const finish = (got: number): number => {
            // The end of the file shows only in a read that wanted more.
            if (got < wanted) stream.eof = true;
            if (LARGE_IO_TRACE_ENABLED) traceLargeRead('fread', stream.handle.path, stream.fd, startPos, wanted, got);
            return Math.floor((pushed + got) / elemSize);
        };
        if (ahead) { Mem.getView()!.set(ahead, bufPtr + pushed); return finish(ahead.length); }
        const synced = wanted ? vfs.readIntoSync(stream.handle, mem, bufPtr + pushed, wanted, "park-preferred") : 0;
        if (synced !== null) return finish(synced);

        return (async (): Promise<ThunkResult> => {
            const freshMem = Mem.getView();
            if (!freshMem) return { value: 0 };
            try {
                return { value: finish(await vfs.readInto(stream.handle, () => Mem.getView()!, bufPtr + pushed, wanted)) };
            } catch {
                stream.err = true;
                return { value: 0 };
            }
        })();
    }

    /** fread of a text stream (see nextByte for its rules), block by block; answers whole elements. */
    private *readText(stream: MsvcrtFileStream, bufPtr: number, total: number, elemSize: number): Generator<number, number, Uint8Array> {
        let have = 0;
        // A CR is held back until the byte after it is known.
        let cr = false;
        const take = (data: Uint8Array): void => {
            const out = new Uint8Array(data.length + 1);
            let n = 0;
            for (const b of data) {
                if (cr) {
                    cr = false;
                    if (b === 0x0a) { out[n++] = b; continue; }
                    out[n++] = 0x0d;
                    if (have + n === total) { stream.ungetChar = b; break; }
                }
                if (b === 0x0d) cr = true;
                else if (b === 0x1a) { stream.eof = true; break; }
                else out[n++] = b;
            }
            Mem.writeBytes(bufPtr + have, out.subarray(0, n));
            have += n;
        };
        if (stream.ungetChar >= 0) {
            const pushed = stream.ungetChar;
            stream.ungetChar = -1;
            take(Uint8Array.of(pushed));
        }
        while (have < total && !stream.eof) {
            const wanted = Math.max(1, total - have - (cr ? 1 : 0));
            const data = yield wanted;
            take(data);
            if (data.length < wanted && have < total) {
                if (cr) Mem.writeUint8(bufPtr + have++, 0x0d);
                stream.eof = true;
            }
        }
        return Math.floor(have / elemSize);
    }
    private fwrite(bufPtr: number, size: number, count: number, filePtr: number): number | Promise<ThunkResult> {
        const stream = this.fileStreams.get(filePtr);
        if (!stream) return 0;
        this.flushGetcBuffer(filePtr, stream);
        const elemSize = size >>> 0;
        const numElems = count >>> 0;
        const totalBytes = elemSize * numElems;
        if (totalBytes === 0 || elemSize === 0) return 0;
        const data = Mem.readBytes(bufPtr, totalBytes);
        if (!data) { stream.err = true; return 0; }
        return this.writeStream(stream, data, taken => Math.floor(Math.max(0, taken) / elemSize));
    }

    private *readLine(stream: MsvcrtFileStream, bufPtr: number, max: number): Generator<number, number, Uint8Array> {
        let i = 0;
        while (i < max) {
            const b = yield* this.nextByte(stream);
            if (b < 0) break;
            Mem.writeUint8(bufPtr + i++, b);
            if (b === 0x0a) break; // include newline, stop
        }
        if (i === 0) return 0; // EOF/nothing read → NULL
        Mem.writeUint8(bufPtr + i, 0); // NUL terminate
        return bufPtr >>> 0;
    }

    private fgets(bufPtr: number, maxChars: number, filePtr: number): number | Promise<ThunkResult> {
        const stream = this.fileStreams.get(filePtr);
        if (!stream || !bufPtr) return 0;
        const n = maxChars | 0;
        if (n <= 0) return 0;
        if (n === 1) { Mem.writeUint8(bufPtr, 0); return bufPtr >>> 0; } // empty string, success
        return this.runRead(stream, this.readLine(stream, bufPtr, n - 1), 0);
    }
    private ungetc(ch: number, filePtr: number): number {
        const stream = this.fileStreams.get(filePtr);
        if (!stream) return -1;            // EOF
        if ((ch | 0) === -1) return -1;    // EOF arg → no push-back (ISO C)
        // Buffered-getc push-back (faithful Borland): when the inline x86 getc stub is
        // draining the guest FILE buffer, the JS-side ungetChar field would be invisible
        // to it. So push the byte BACK INTO the guest buffer (curp--, level++, write it) —
        // exactly how the real CRT ungetc backs up curp — so the next getc serves it
        // whether it goes through the inline stub OR JS. Requires room before curp (always
        // true after a chunk fill, since curp = bufPtr+1; and at full drain curp = bufPtr+n).
        if (this.useRealFileStructs && stream.bufPtr !== undefined) {
            const curpOff = Msvcrt.BORLAND_FILE_CURP_OFF;
            const levelOff = Msvcrt.BORLAND_FILE_LEVEL_OFF;
            const curp = (Mem.readUint32(filePtr + curpOff) ?? 0) >>> 0;
            if (curp > stream.bufPtr) {
                const level = Mem.readInt32(filePtr + levelOff) ?? 0;
                Mem.writeUint8(curp - 1, ch & 0xff);
                Mem.writeUint32(filePtr + curpOff, curp - 1);
                Mem.writeUint32(filePtr + levelOff, (level + 1) | 0);
                stream.eof = false;
                return ch & 0xff;
            }
        }
        if (this.stepBack(stream, ch & 0xff)) { stream.eof = false; return ch & 0xff; }
        if (stream.ungetChar >= 0) return -1; // only one char of push-back guaranteed
        stream.ungetChar = ch & 0xff;
        stream.eof = false;                // ungetc clears EOF indicator
        return ch & 0xff;
    }

    /** ungetc of the byte that was read last, which the buffer of an MSVC FILE still holds. Any other one leaves nothing buffered. */
    private stepBack(stream: MsvcrtFileStream, byte: number): boolean {
        const file = stream.structPtr;
        if (file === undefined || this.useRealFileStructs) return false;
        const locked = lockGuestStubs();
        try {
            const next = Mem.readUint32(file) ?? 0;
            if (((Mem.readUint32(file + Msvcrt.MSVC_FILE_FLAG_OFF) ?? 0) & Msvcrt.MSVC_IOMYBUF)
                && next > (Mem.readUint32(file + Msvcrt.MSVC_FILE_BASE_OFF) ?? 0) && Mem.readUint8(next - 1) === byte) {
                Mem.writeUint32(file + Msvcrt.MSVC_FILE_CNT_OFF, this.bufferedBytes(stream) + 1);
                Mem.writeUint32(file, next - 1);
                return true;
            }
        } finally { unlockGuestStubs(locked); }
        this.dropReadBuffer(stream);
        return false;
    }

    private puts(strPtr: number): number {
        if (!strPtr) return -1;
        const text = this.readCString(strPtr, 0x100000);
        Logger.info(LogCategory.SYSTEM, `[CRT] ${text}`);
        return text.length + 1;
    }

    private fputs(strPtr: number, filePtr: number): number | Promise<ThunkResult> {
        const stream = this.fileStreams.get(filePtr);
        if (!stream || !strPtr) return -1; // EOF
        this.flushGetcBuffer(filePtr, stream);
        const bytes: number[] = [];
        for (let i = 0; i < 0x100000; i++) {
            const b = Mem.readUint8(strPtr + i);
            if (b === null || b === 0) break;
            bytes.push(b);
        }
        if (bytes.length === 0) return 0;
        return this.writeStream(stream, new Uint8Array(bytes), taken => taken); // any non-negative value is success
    }

    private fseek(filePtr: number, offset: number, origin: number): number {
        const stream = this.fileStreams.get(filePtr);
        if (!stream) return -1;
        const from = this.logicalPosition(stream);
        this.flushGetcBuffer(filePtr, stream);
        if (this.seekHandle(stream.handle, offset, origin, from) < 0) return -1;
        stream.ungetChar = -1;
        stream.eof = false;
        this.discardWidePushback(stream);
        return 0;
    }

    private ftell(filePtr: number): number {
        const stream = this.fileStreams.get(filePtr);
        if (!stream) return -1;
        const pos = this.logicalPosition(stream);
        return Number.isNaN(pos) ? -1 : pos;
    }

    /** Where the next read starts: a pushed-back character has not been read yet. NaN when it has no encoding. */
    private logicalPosition(stream: MsvcrtFileStream): number {
        let pos = stream.handle.position - this.bufferedBytes(stream);
        if (stream.ungetChar >= 0) pos--;
        if (stream.ungetWide !== undefined) {
            const bytes = stream.text ? encodeCrtFileChar(stream.ungetWide, this.localeCodePage()) : new Uint8Array(2);
            if (!bytes) return NaN;
            pos -= bytes.length + (stream.text && stream.ungetWide === 10 ? 1 : 0);
        }
        return pos;
    }

    private feof_fn(filePtr: number): number {
        const stream = this.fileStreams.get(filePtr);
        if (!stream) return 1;
        // Only a read that wanted more sets it: a file read to its last byte is not at its end yet,
        // and a loop that asks here before it uses that byte must not lose it.
        return stream.eof ? 1 : 0;
    }

    private ferror_fn(filePtr: number): number {
        const stream = this.fileStreams.get(filePtr);
        return stream?.err ? 1 : 0;
    }

    private clearerr_fn(filePtr: number): number {
        const stream = this.fileStreams.get(filePtr);
        if (stream) {
            stream.eof = false;
            stream.err = false;
        }
        return 0;
    }

    private fileno(filePtr: number): number {
        const stream = this.fileStreams.get(filePtr);
        return stream ? stream.fd : -1;
    }

    /** VFS backing for a kernel32 file handle, or null for console/non-VFS handles. */
    private vfsHandleFromWin32Handle(h: number): VfsFileHandle | null {
        return System.getInstance().resourceProvider.getFileHandle(h)?.vfsHandle ?? null;
    }

    private openOsfhandle(osfhandle: number, _flags: number): number {
        const h = osfhandle >>> 0;
        if (h === 0xffffffff) {
            this.setErrno(22);
            return -1;
        }
        const existing = this.handleFds.get(h);
        if (existing !== undefined) return existing;

        const vfsHandle = this.vfsHandleFromWin32Handle(h);
        if (vfsHandle) {
            const fd = this.nextFd();
            this.fds.set(fd, vfsHandle);
            this.fdHandles.set(fd, h);
            this.handleFds.set(h, fd);
            return fd;
        }

        const fd = this.nextFd();
        this.fdHandles.set(fd, h);
        this.handleFds.set(h, fd);
        return fd;
    }

    private getOsfhandle(fd: number): number {
        const mapped = this.fdHandles.get(fd);
        if (mapped !== undefined) return mapped >>> 0;
        if (!this.fds.has(fd)) {
            this.setErrno(9);
            return -1;
        }
        return 0xffffffff;
    }

    private fdopen(fd: number, modePtr: number): number {
        const handle = this.descriptorFile(fd);
        if (!handle) return 0;
        const mode = this.readCString(modePtr, 16);
        if (!mode) return 0;

        return this.createFileStream(fd, handle, mode);
    }

    private rewind_fn(filePtr: number): number {
        const stream = this.fileStreams.get(filePtr);
        if (!stream) return 0;
        this.flushGetcBuffer(filePtr, stream);
        this.discardWidePushback(stream);
        stream.ungetChar = -1;
        stream.err = false;
        stream.handle.position = 0;
        return 0;
    }

    /** fgetpos/fsetpos: fpos_t is a 64-bit file offset.
     *  https://learn.microsoft.com/en-us/cpp/c-runtime-library/reference/fgetpos */
    private fgetpos(filePtr: number, posPtr: number): number {
        const fail = (error: number): number => { this.setErrno(error); return -1; };
        const stream = this.fileStreams.get(filePtr);
        if (!stream || !posPtr) return fail(22);
        const pos = this.logicalPosition(stream);
        if (Number.isNaN(pos)) return fail(42);
        if (!Number.isSafeInteger(pos) || pos < 0) return fail(22);
        const bytes = new Uint8Array(8);
        new DataView(bytes.buffer).setBigInt64(0, BigInt(pos), true);
        return Mem.writeBytes(posPtr, bytes) === 8 ? 0 : fail(22);
    }

    // fsetpos(FILE*, const fpos_t*)
    private fsetpos(filePtr: number, posPtr: number): number {
        const fail = (error: number): number => { this.setErrno(error); return -1; };
        const stream = this.fileStreams.get(filePtr);
        if (!stream || !posPtr) return fail(22);
        const bytes = Mem.readBytes(posPtr, 8);
        if (!bytes || bytes.length !== 8) return fail(22);
        const position = new DataView(bytes.buffer, bytes.byteOffset, 8).getBigInt64(0, true);
        // A negative or unrepresentable position fails without moving the stream.
        if (position < 0n || position > BigInt(Number.MAX_SAFE_INTEGER)) return fail(22);
        this.flushGetcBuffer(filePtr, stream);
        System.getInstance().fileSystem.setPosition(stream.handle, Number(position), 0);
        stream.ungetChar = -1;
        stream.eof = false;
        this.discardWidePushback(stream);
        return 0;
    }

    /** _filbuf(FILE*) — MSVC's getc-macro slow path. Unbuffered: one char, _cnt back to 0. */
    private filbuf(filePtr: number): number | Promise<ThunkResult> {
        this.resetFileCnt(filePtr);
        return this.fgetc(filePtr);
    }

    /** _flsbuf(int c, FILE*) — MSVC's putc-macro slow path. */
    private flsbuf(ch: number, filePtr: number): number | Promise<ThunkResult> {
        this.resetFileCnt(filePtr);
        return this.fputc(ch, filePtr);
    }

    private resetFileCnt(filePtr: number): void {
        const stream = this.fileStreams.get(filePtr);
        if (!stream || stream.structPtr === undefined || this.useRealFileStructs) return;
        const count = stream.structPtr + Msvcrt.MSVC_FILE_CNT_OFF;
        if ((Mem.readInt32(count) ?? 0) < 0) Mem.writeUint32(count, 0);
    }

    private fgetc(filePtr: number): number | Promise<ThunkResult> {
        const stream = this.fileStreams.get(filePtr);
        if (!stream) return -1; // EOF

        // Buffered fast path for CRTs that inline getc (Borland/Watcom). The guest's
        // getc macro reads FILE->level(+0)/curp(+20) directly; we refill a CHUNK into a
        // guest buffer and point curp/level at it, so the guest then reads bytes
        // straight from memory with no trap until the chunk drains. One trap per chunk
        // instead of per byte — the difference between a multi-minute and a sub-second
        // decompression. Works over a sync (BufferSource) or async (BlobSource) VFS.
        if (Msvcrt.BUFFERED_GETC && this.useRealFileStructs && stream.structPtr !== undefined && stream.ungetChar < 0) {
            const vfs = System.getInstance().fileSystem;
            const levelOff = Msvcrt.BORLAND_FILE_LEVEL_OFF;
            const curpOff = Msvcrt.BORLAND_FILE_CURP_OFF;
            // Guest called us with bytes still buffered (rare) — serve one inline.
            const lvl = Mem.readInt32(filePtr + levelOff) ?? 0;
            if (lvl > 0) {
                const curp = (Mem.readUint32(filePtr + curpOff) ?? 0) >>> 0;
                const b = Mem.readUint8(curp) ?? -1;
                Mem.writeUint32(filePtr + curpOff, curp + 1);
                Mem.writeUint32(filePtr + levelOff, (lvl - 1) | 0);
                return b;
            }
            if (stream.bufPtr === undefined) {
                stream.bufPtr = this.malloc(Msvcrt.GETC_CHUNK) >>> 0;
            }
            const bufPtr = stream.bufPtr;
            if (bufPtr) {
                const fillFromChunk = (n: number): number => {
                    if (n <= 0) { stream.eof = true; return -1; }
                    Mem.writeUint32(filePtr + curpOff, bufPtr + 1); // curp → second byte
                    Mem.writeUint32(filePtr + levelOff, (n - 1) | 0);      // level → remaining
                    return Mem.readUint8(bufPtr) ?? -1;             // return first byte
                };
                const view = Mem.getView();
                const sync = view ? vfs.readIntoSync(stream.handle, view, bufPtr, Msvcrt.GETC_CHUNK, "park-preferred") : null;
                if (sync !== null) return fillFromChunk(sync);
                return (async (): Promise<ThunkResult> => {
                    const m = Mem.getView();
                    if (!m) return { value: 0xffffffff };
                    try {
                        const n = await vfs.readInto(stream.handle, () => Mem.getView()!, bufPtr, Msvcrt.GETC_CHUNK);
                        return { value: fillFromChunk(n) >>> 0 };
                    } catch { return { value: 0xffffffff }; }
                })();
            }
            // malloc failed — fall through to single-byte read below.
        }

        return this.runRead(stream, this.nextByte(stream), -1);
    }
    private fputc(ch: number, filePtr: number): number | Promise<ThunkResult> {
        const stream = this.fileStreams.get(filePtr);
        if (!stream) return -1;
        this.flushGetcBuffer(filePtr, stream);
        return this.writeStream(stream, new Uint8Array([ch & 0xff]), taken => taken === 1 ? ch & 0xff : -1);
    }

    /**
     * FILE* for one of the three standard streams. The `_iob` array is ours, so its
     * stride is our own FILE size — the UCRT stopped publishing that layout at all and
     * hands every FILE* out through __acrt_iob_func for exactly this reason.
     */
    private stdioFile(index: number): number {
        if (index > 2) return 0;
        this.ensureRuntimeStorage();
        return (this.iobAddr + index * Msvcrt.MSVC_FILE_SIZE) >>> 0;
    }

    /** The lock of a FILE lies behind it, for the standard streams behind all three. 0 for a pointer that is no FILE. */
    fileLock(filePtr: number): number {
        const standard = this.stdStreamIndex(filePtr);
        if (standard >= 0) return this.iobAddr + 3 * Msvcrt.MSVC_FILE_SIZE + standard * GUEST_LOCK_SIZE;
        return !this.useRealFileStructs && this.fileStreams.get(filePtr)?.structPtr === filePtr ? filePtr + Msvcrt.MSVC_FILE_SIZE : 0;
    }

    /** Whether a file is behind the FILE. A standard stream has none until freopen gives it one. */
    hasOpenFile(filePtr: number): boolean { return this.fileStreams.has(filePtr); }

    /** Which standard stream `filePtr` is (0/1/2), or -1 when it is a real file. */
    private stdStreamIndex(filePtr: number): number {
        const base = this.iobAddr >>> 0;
        if (!base) return -1;
        const offset = (filePtr >>> 0) - base;
        if (offset < 0 || offset >= 3 * Msvcrt.MSVC_FILE_SIZE) return -1;
        return offset % Msvcrt.MSVC_FILE_SIZE === 0 ? offset / Msvcrt.MSVC_FILE_SIZE : -1;
    }

    private fprintfCore(filePtr: number, fmtPtr: number, reader: VaListReader | ArrayVaListReader, dialect?: PrintfDialect): number | Promise<ThunkResult> {
        const stream = this.fileStreams.get(filePtr);
        if (!stream || !fmtPtr) return -1;
        const text = this.formatNarrow(readByteText(fmtPtr, 0x100000), reader, dialect);
        this.flushGetcBuffer(filePtr, stream);
        return this.writeStream(stream, textToBytes(text), taken => taken < 0 ? -1 : text.length);
    }

    // ==================== Character classification ====================

    /** The CRT returns the bits that match, not 1. */
    private ischartype(ch: number, mask: number): number {
        return this.computeCtypeFlags(ch & 0xff) & mask;
    }

    // ==================== Memory (new) ====================

    private msize(ptr: number): number {
        if (!ptr) return 0;
        // Slab block first (malloc/operator new served by the shared WASM arena),
        // then the JS-tracked allocation size. Mirrors kernel32 HeapSize.
        const slabSize = getSlabSizeForPtr(ptr >>> 0);
        if (slabSize !== undefined) return slabSize;
        // The block may be the second one here: heap_slab.rs hands out blocks of the same rounded size.
        const size = this.process.memory.getSize(ptr >>> 0) ?? 0;
        const tracked = this.crtAllocations.get(ptr >>> 0);
        return tracked === 0 || (tracked !== undefined && tracked <= size && size - tracked < 8) ? tracked : size;
    }

    private u32PairToDouble(lo: number, hi: number): number {
        const buf = new ArrayBuffer(8);
        const u32 = new Uint32Array(buf);
        const f64 = new Float64Array(buf);
        u32[0] = lo >>> 0;
        u32[1] = hi >>> 0;
        return f64[0];
    }

}

/**
 * Register fast-path implementations for high-frequency CRT string functions.
 * _wcsnicmp: ~49K calls (188ms) in UT99 demo — inline wide string compare.
 */
export function registerFastPathMsvcrtFunctions(dispatcher: HleDispatcher): void {
    if (!dispatcher || typeof dispatcher.registerFastPath !== 'function') return;

    // =========================================================================
    // _wcsnicmp fast path — 49K calls, 188ms
    // cdecl: args on stack, caller cleans up
    // =========================================================================
    const fastPathWcsnicmp: FastPathImplementation = (esp, view, mem8) => {
        if (esp + 16 > mem8.length) return null;

        // Stack layout (cdecl):
        // esp + 0  = return address
        // esp + 4  = str1 (const wchar_t*)
        // esp + 8  = str2 (const wchar_t*)
        // esp + 12 = count (size_t)
        const aPtr = view.getUint32(esp + 4, true);
        const bPtr = view.getUint32(esp + 8, true);
        const count = view.getUint32(esp + 12, true);

        if (!aPtr || !bPtr) return null; // near-null pointers, fallthrough for diagnostics

        const memLen = mem8.length - 1;
        const limit = count > 0 ? count : 0x10000;

        for (let i = 0; i < limit; i++) {
            const aOff = aPtr + i * 2;
            const bOff = bPtr + i * 2;
            if (aOff >= memLen || bOff >= memLen) return 0;
            let ac = mem8[aOff] | (mem8[aOff + 1] << 8);
            let bc = mem8[bOff] | (mem8[bOff + 1] << 8);
            // Case-insensitive: ASCII uppercase to lowercase
            if (ac >= 0x41 && ac <= 0x5a) ac += 0x20;
            if (bc >= 0x41 && bc <= 0x5a) bc += 0x20;
            if (ac !== bc) return (ac - bc) | 0;
            if (ac === 0) return 0;
        }
        return 0;
    };

    dispatcher.registerFastPath('msvcrt', '_wcsnicmp', fastPathWcsnicmp);
    dispatcher.registerFastPath('crtdll', '_wcsnicmp', fastPathWcsnicmp);
    dispatcher.registerFastPath('msvcr90', '_wcsnicmp', fastPathWcsnicmp);

    // =========================================================================
    // type_info::name() fast path — ?name@type_info@@QBEPBDXZ (thiscall, this=ECX)
    // RTTI-heavy titles hammer this: Max Payne in-game issues ~24K calls/s (~10% of
    // all slow-path OUT traps). Real type_info::name() lazily demangles the decorated
    // name (at this+8) on the FIRST call per type and caches the resulting undecorated
    // string pointer in _M_data (this+4); every later call is just `return [this+4]`.
    // We fast-path ONLY that cache hit. A zero cache (cold, once per type) returns null
    // → falls through to the slow JS thunk (see exports['?name@type_info@@QBEPBDXZ'])
    // which demangles + allocs + populates the cache, so the demangle logic lives in
    // exactly one place and only cold calls pay for it.
    // =========================================================================
    const fastPathTypeInfoName: FastPathImplementation = (_esp, view, mem8, _mem32, cpu) => {
        const self = cpuViews(cpu).reg32[1] >>> 0; // ECX = thiscall `this`
        if (!self || self + 8 > mem8.length) return null;
        const cached = view.getUint32(self + 4, true) >>> 0;
        return cached !== 0 ? cached : null; // hit → return cached ptr; miss → slow thunk
    };
    for (const { name, handler } of TYPE_INFO_EXPORTS) {
        if (handler !== 'type_info.name') continue;
        for (const dll of ['msvcrt', 'crtdll', 'msvcr90']) dispatcher.registerFastPath(dll, name, fastPathTypeInfoName, { trivial: true });
    }

    // =========================================================================
    // _ftol fast path — JS fallback for when WASM hypercall falls through.
    // cdecl: no stack args, reads ST(0) from FPU, pops, returns int32.
    // =========================================================================
    const fastPathFtol: FastPathImplementation = (_esp, _view, _mem8, _mem32, cpu) => {
        if (typeof cpu.fpu_get_sti_f64 !== 'function' || !cpu.wasm_memory?.buffer?.byteLength) return null;
        const value = cpu.fpu_get_sti_f64(0);
        // The FPU block sits at the CPU's state base, which is not 0 under every provider.
        fpuPop(cpu);

        // _ftol returns a full __int64 in EDX:EAX (truncate toward zero). Returning only a clamped
        // int32 broke 64-bit users (e.g. UE1's `now = _ftol(seconds*2^32)` → frozen DeltaTime). Set
        // the high dword in EDX (reg32[2]) directly; return the low dword as EAX.
        const v = Math.trunc(value);
        const hi = Math.floor(v / 4294967296);
        const reg = cpu.reg32;
        if (reg) reg[2] = hi | 0;            // EDX = high 32
        return (v >>> 0) | 0;                // EAX = low 32
    };

    const fastPathAbs: FastPathImplementation = (esp, view, mem8) => {
        if (esp + 8 > mem8.length) return null;
        const v = view.getInt32(esp + 4, true);
        return v < 0 ? (-v | 0) : v;
    };
    for (const dll of ['msvcrt', 'crtdll', 'msvcr90']) {
        dispatcher.registerFastPath(dll, 'abs', fastPathAbs, { trivial: true });
        dispatcher.registerFastPath(dll, 'labs', fastPathAbs, { trivial: true });
    }

    dispatcher.registerFastPath('msvcrt', '_ftol', fastPathFtol);
    dispatcher.registerFastPath('crtdll', '_ftol', fastPathFtol);
    dispatcher.registerFastPath('msvcr90', '_ftol', fastPathFtol);

    // _CI* helpers touch only the x87 stack: the same operation the thunk runs, without the
    // slow path's per-call bookkeeping. Without an FPU the slow thunk answers (and logs).
    for (const [name, leaf] of CI_X87_LEAVES) {
        const fastPathX87Leaf: FastPathImplementation = (_esp, _view, _mem8, _mem32, cpu) => {
            if (typeof cpu?.fpu_get_sti_f64 !== 'function' || !cpu.wasm_memory?.buffer?.byteLength) return null;
            leaf(cpu);
            return 0;
        };
        for (const dll of ['msvcrt', 'crtdll', 'msvcr90']) dispatcher.registerFastPath(dll, name, fastPathX87Leaf, { trivial: true });
    }

    registerFastPathMbsFunctions(dispatcher);
}

/**
 * Read-only _mbs* helpers on the fast path, SBCS code page only. Text parsers call them per
 * character. The WWT module answers most of these calls itself (hypercall-data.ts); these are
 * for the ones it declines and for the other backend. They mirror the crt-mb.ts handlers
 * exactly under SBCS (one byte = one character); under a DBCS page, or for a pointer the view
 * cannot read, they return null and the slow handler answers (including its errors).
 */
function registerFastPathMbsFunctions(dispatcher: HleDispatcher): void {
    const sbcs = (): boolean => !DBCS_PAGES_FOR_FAST_PATH.has(EmulatorConfig.getInstance().multibyteCodePage);
    /** Bytes before the terminator, at most `max`; -1 when the view ends first. */
    const count = (mem8: Uint8Array, ptr: number, max: number): number => {
        if (!ptr) return -1;
        const end = Math.min(mem8.length, ptr + max);
        let p = ptr;
        while (p < end && mem8[p] !== 0) p++;
        if (p - ptr < max && p >= mem8.length) return -1;
        return p - ptr;
    };
    const arg = (view: DataView, esp: number, i: number): number => view.getUint32(esp + 4 + i * 4, true) >>> 0;

    const mbslen: FastPathImplementation = (esp, view, mem8) => {
        if (esp + 8 > mem8.length || !sbcs()) return null;
        const ptr = arg(view, esp, 0);
        if (!ptr) return null;
        const end = mem8.length;
        let p = ptr;
        // Align so no word load can cross a guest page after the terminator.
        while (p < end && (p & 3)) {
            if (view.getUint8(p) === 0) return p - ptr;
            p++;
        }
        for (; p <= end - 4; p += 4) {
            const word = view.getInt32(p, true);
            const mask = (word - 0x01010101) & ~word & 0x80808080;
            // A borrow can mark bytes after the first NUL. Only the lowest set bit matters.
            if (mask) return p - ptr + ((31 - Math.clz32(mask & -mask)) >>> 3);
        }
        while (p < end && view.getUint8(p)) p++;
        return p >= end ? null : p - ptr;
    };
    const mbsnbcnt: FastPathImplementation = (esp, view, mem8) => {
        if (esp + 12 > mem8.length || !sbcs()) return null;
        const n = count(mem8, arg(view, esp, 0), arg(view, esp, 1));
        return n < 0 ? null : n;
    };
    const mbsninc: FastPathImplementation = (esp, view, mem8) => {
        if (esp + 12 > mem8.length || !sbcs()) return null;
        const p = arg(view, esp, 0);
        if (!p) return 0;
        const n = count(mem8, p, arg(view, esp, 1));
        return n < 0 ? null : ((p + n) >>> 0) | 0;
    };
    const mbsinc: FastPathImplementation = (esp, view, mem8) => {
        // Under a DBCS page a lead byte advances two: the slow handler knows the page.
        if (esp + 8 > mem8.length || !sbcs()) return null;
        const p = arg(view, esp, 0);
        return p ? ((p + 1) >>> 0) | 0 : 0;
    };
    const mbscmp: FastPathImplementation = (esp, view, mem8) => {
        if (esp + 12 > mem8.length) return null;
        const a = arg(view, esp, 0), b = arg(view, esp, 1);
        // NULL is the CRT's invalid-parameter path (_NLSCMPERROR, errno), not a read of page 0.
        if (!a || !b) return null;
        for (let i = 0; ; i++) {
            if (a + i >= mem8.length || b + i >= mem8.length) return null;
            const ac = mem8[a + i]!, bc = mem8[b + i]!;
            if (ac !== bc) return (ac - bc) | 0;
            if (ac === 0) return 0;
        }
    };
    const mbsnbcmp: FastPathImplementation = (esp, view, mem8) => {
        if (esp + 16 > mem8.length || !sbcs()) return null;
        const n = arg(view, esp, 2);
        if (!n) return 0;
        const a = arg(view, esp, 0), b = arg(view, esp, 1);
        if (!a || !b) return null;
        const end = Math.min(n, mem8.length - a, mem8.length - b);
        for (let i = 0; i < end; i++) {
            const ac = view.getUint8(a + i), bc = view.getUint8(b + i);
            if (ac !== bc) return ac - bc;
            if (!ac) return 0;
        }
        return end === n ? 0 : null;
    };

    for (const dll of ['msvcrt', 'crtdll', 'msvcr90']) {
        // Pure reads of guest memory: no scheduler boundary needed on every call.
        dispatcher.registerFastPath(dll, '_mbslen', mbslen, { trivial: true });
        dispatcher.registerFastPath(dll, '_mbsnbcnt', mbsnbcnt, { trivial: true });
        dispatcher.registerFastPath(dll, '_mbsnccnt', mbsnbcnt, { trivial: true });
        dispatcher.registerFastPath(dll, '_mbsninc', mbsninc, { trivial: true });
        dispatcher.registerFastPath(dll, '_mbsinc', mbsinc, { trivial: true });
        dispatcher.registerFastPath(dll, '_mbscmp', mbscmp, { trivial: true });
        dispatcher.registerFastPath(dll, '_mbsnbcmp', mbsnbcmp, { trivial: true });
    }
}

// @transient(constant table)
const DBCS_PAGES_FOR_FAST_PATH: ReadonlySet<number> = new Set([
    932, 936, 949, 950, 1361, 50225, 50227, 50229, 51932, 51936, 51949, 52936, 54936,
]);
