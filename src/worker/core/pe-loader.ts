// pe-loader.ts
// Portably parses Win32 PE files and loads them into emulator memory

import { ThunkGenerator } from './thunking/thunk-generator';
import { markHleModuleLoaded, redirectHleImageExport } from './hle-module-images';
import { hleExportBindingAddress } from './thunking/export-resolver';
import { APIRegistry } from './api-registry';
import { System } from './system';
import { Logger, LogCategory } from './logger';
import { ModuleRegistry, LoadedPEModule } from './module-registry';
import type { AddressSpace, RegionEntry } from './memory/address-space';
import { VirtualFileSystem } from '../runtime/filesystem/vfs';
import { hypercallDataManager } from './cpu/hypercall-data';
import { libHleManager } from './hle-lib/lib-hle-manager';
import { hookRegistry } from './hooks';
import { runNativeModulePatchers } from '../modules/native-patchers';
import { savestatesEnabled } from '../savestate/participant';
import { sha256HexSync } from '../savestate/sha256';
import { normalizeDllPathToken } from './dll-rules';
import { isUnderSystemDirectory, isWithheldDll } from './hle-system-catalog';
import { EmulatorConfig } from './emulator-config-manager';
import { installCw3220Stdio } from '../modules/cw3220/cw3220-stdio';
import { writeHeapSlabStubs } from '../modules/kernel32/heap-slab-stubs';
import { writeCrtSlabStubs, writeCaseFoldStubs } from '../modules/crt-slab-stubs';
import { CRT_CHAR_STUB_EXPORTS, writeCrtCharStubs, type CrtCharStubs } from '../modules/crt-char-stubs';
import { writeCrtMathStubs, type CrtMathStubs, type CrtMathStubName } from '../modules/crt-math-stubs';
import { writeLocaleStubs, resetLocaleInlineStubs, type LocaleInlineStubs } from '../modules/kernel32/locale-stubs';
import { serializeLocaleStubTable, writeLocaleStubDestLimit } from '../modules/kernel32/locale-data';
import { writeMbwcStubs, resetMbwcInlineStubs, type MbwcInlineStubs } from '../modules/kernel32/mbwc-stubs';
import { serializeMbwcStubTable, writeMbwcStubDestLimit } from '../modules/kernel32/codepage-lut';
import { writeTebStubs, TEB_STUB_EXPORTS, type TebInlineStubs } from '../modules/kernel32/teb-stubs';
import { contendedEnter, writeSyncStubs, SYNC_STUB_EXPORTS, type SyncInlineStubs } from '../modules/kernel32/sync-stubs';
import { getPointerCookie } from '../modules/kernel32/exception';
import { writeThreadInformationStub } from '../modules/ntdll/thread-information';
import { loadDiagnostics } from './diagnostics/load-diagnostics';
import { writeGuestCode, invalidateGuestCode } from './memory/guest-code';
import { markGuestPagesDirty, zeroGuestRange } from './memory/guest-page-dirty';
import {
    resolveImportBinding, trapsUnknownImport, bindTimeCallingConvention, uncoveredHleImports,
    type ImportBindingDeps, type ImportFn,
} from './pe-import-binding';
import { dllChoices, dllRule, loadsMods, WRAPPED_DLLS } from './dll-policy';
import { readPeVersionString } from './pe-version';
import { planProcessCrt, processCrtBinding, type CrtScanImport } from './crt-binding';
import { parsePeImports, readPeSymbolName } from '@bottleship/formats/pe';
import { applyBaseRelocations } from './pe-relocations';
import { nameOrdinalImports, readExportNameDirectory, shippedExportNames } from './pe-export-names';
import { normalizeDllBaseName, resolveThunkedDllAlias } from './dll-aliases';
import { dllSearchDirectories } from './dll-search-order';
import { SideBySideAssemblies, readManifestBeside, readManifestFromModule, type AssemblyIdentity } from './side-by-side';

export interface LoadedModule {
    baseAddress: number;
    entryPoint: number;
    size: number;
    sizeOfStackReserve: number;
}

/**
 * Entry for a DLL whose DllMain needs to be called at boot time.
 * Collected during PE loading, emitted as x86 PUSH/CALL in the bootloader trampoline.
 */
export interface DllInitEntry {
    /** Module base address (passed as hModule to DllMain) */
    baseAddress: number;
    /** Absolute address of DllMain (baseAddress + entryPointRVA) */
    entryPoint: number;
    /** Module name for logging */
    name: string;
}

/**
 * DllMain reason codes
 */
const DLL_PROCESS_ATTACH = 1;
const DLL_PROCESS_DETACH = 0;
const DLL_THREAD_ATTACH = 2;
const DLL_THREAD_DETACH = 3;

export interface InlineStubState {
    heap: { heapAllocStub: number; heapFreeStub: number; regionBase: number; regionEnd: number } | null;
    crt: { mallocStub: number; freeStub: number; regionBase: number; regionEnd: number } | null;
    caseFold: { tolowerStub: number; toupperStub: number; regionBase: number; regionEnd: number } | null;
    locale: LocaleInlineStubs | null;
    mbwc: MbwcInlineStubs | null;
    mbwcDeclined: boolean;
    math: CrtMathStubs | null;
    chars: CrtCharStubs | null;
    teb: TebInlineStubs | null;
    sync: SyncInlineStubs | null;
}

export class PELoader {
    /**
     * The name an import binds under: its declared name, else the canonical export name
     * our descriptors publish for that ordinal, else the `ord_N` placeholder. Every lookup
     * AND every log line must agree on it — a stub registered under one spelling and
     * searched for under another silently binds nothing.
     */
    private resolveImportName(dllName: string, f: { name?: string; ordinal?: number }): string {
        if (f.name) return f.name;
        if (f.ordinal === undefined) return "";
        return this.apiRegistry.getFunctionNameByOrdinal(dllName, f.ordinal) ?? `ord_${f.ordinal}`;
    }

    /**
     * Register a stub DLL's freshly bumped code range with MemoryManager.
     *
     * The ThunkGenerator's arena is registered once at its INITIAL size, but the bump
     * frontier grows for the life of the process; only this call extends the registration
     * and advances the THUNK_CODE bucket past the live stubs. Without it the bucket's own
     * allocator can hand the same range out again, on top of code the guest's IAT points at.
     *
     * The kind is therefore not optional: allocAt defaults to HEAP/rw, and a thunk address
     * is outside the HEAP bucket by construction, so an unkinded call can only throw.
     */
    private reserveStubCodeRegion(dllName: string, baseAddress: number, size: number): void {
        const memory = System.getInstance().process?.memory;
        if (!memory) return;
        try {
            memory.allocAt(baseAddress, size, "THUNK_CODE", "rx");
        } catch (e) {
            // A range already reserved at this size returns rather than throwing, so a
            // throw here means the stubs sit in memory nothing owns — say so out loud.
            Logger.warn(LogCategory.SYSTEM,
                `[PE] Stub code for ${dllName} at 0x${baseAddress.toString(16)} (${size} bytes) not reserved: ${e}`);
        }
    }

    private getMemory: () => Uint8Array;
    private thunkGenerator: ThunkGenerator;
    private apiRegistry: APIRegistry;
    private moduleRegistry: ModuleRegistry | null = null;
    private vfs: VirtualFileSystem | null = null;
    private readonly sideBySide = new SideBySideAssemblies();

    /**
     * DLLs that must NOT be loaded as real x86 code. Their native code uses OS features
     * (SEH, TEB, FS segment) that our minimal protected mode doesn't support.
     * These get safe stubs (return 0) instead.
     */
    private static readonly DLL_FORCE_STUB: Set<string> = new Set([
        'ifc20',   // Immersion TouchSense force-feedback — no hardware in emulator.
        'ifc21',   // IFC20's native code throws C++ exceptions on init failure instead
        'ifc22',   // of returning error codes; heroes3 catch blocks don't set "no FF"
                   // flag properly, breaking mouse input on the adventure map.
        'mscoree', // .NET runtime host — games link it for _CorDllMain managed-DLL detection.
                   // Native code needs full CLR; safe to stub (returns 0).
    ]);

    /**
     * Real DLLs that load natively but whose stdio/CRT is non-functional in HLE and
     * must have specific exports overridden with VFS-backed thunks. See
     * modules/cw3220/cw3220-stdio.ts — the Borland C++ runtime's _fopen does no file
     * I/O, so games reading data through it abort at startup.
     */
    private static readonly DLL_PARTIAL_HLE: Set<string> = new Set([
        'cw3220',  // Borland C++ 1996 RTL (Discworld Noir / Tin3 engine).
    ]);

    /**
     * Parse MSVC C++ mangled name to extract stack cleanup bytes.
     * Handles thiscall/stdcall methods — returns param count × 4.
     * Returns 0 for cdecl (caller cleans), null if unparseable.
     */
    private static parseMsvcStackCleanup(mangledName: string): number | null {
        if (!mangledName.startsWith('?')) return null;

        // Find @@ separator (end of qualified name)
        const qqIdx = mangledName.indexOf('@@');
        if (qqIdx < 0 || qqIdx + 5 >= mangledName.length) return null;

        // 3-char qualifier after @@: [access][cv-qual][calling-conv]
        // E.g. QAE = public, no-cv, thiscall; UAE = public virtual, no-cv, thiscall
        let pos = qqIdx + 5; // skip @@ + 3-char qualifier
        const ccChar = mangledName[qqIdx + 4]; // calling convention: E=thiscall, A=cdecl, G=stdcall

        if (ccChar === 'A') return 0; // cdecl — caller cleans stack, RET 0 is correct
        if (ccChar !== 'E' && ccChar !== 'G') return null; // unknown calling convention

        // Skip return type
        const isCtorDtor = mangledName.startsWith('??0') || mangledName.startsWith('??1');
        if (isCtorDtor) {
            // Constructors/destructors: '@' marker instead of return type
            if (pos < mangledName.length && mangledName[pos] === '@') pos++;
        } else {
            pos = PELoader.skipMsvcType(mangledName, pos);
            if (pos < 0) return null;
        }

        // Check for void params (XZ = no parameters)
        if (pos + 1 < mangledName.length && mangledName[pos] === 'X' && mangledName[pos + 1] === 'Z') {
            return 0;
        }

        // Count parameters until @Z
        let paramCount = 0;
        while (pos < mangledName.length) {
            if (mangledName[pos] === '@' || mangledName[pos] === 'Z') break;
            const nextPos = PELoader.skipMsvcType(mangledName, pos);
            if (nextPos <= pos) return null;
            paramCount++;
            pos = nextPos;
        }

        return paramCount * 4;
    }

    /**
     * Skip one MSVC C++ mangled type at the given position.
     * Returns position after the type, or -1 on error.
     */
    private static skipMsvcType(name: string, pos: number): number {
        if (pos >= name.length) return -1;
        const ch = name[pos];

        // Back-reference (0-9)
        if (ch >= '0' && ch <= '9') return pos + 1;

        // Simple types: C(signed char) D(char) E(unsigned char) F(short) G(unsigned short)
        // H(int) I(unsigned int) J(long) K(unsigned long) M(float) N(double) O(long double) X(void)
        if ('CDEFGHIJKMNOX'.includes(ch)) return pos + 1;

        // Underscore-prefixed: _J(__int64) _K(unsigned __int64) _N(bool) _W(wchar_t)
        if (ch === '_' && pos + 1 < name.length) return pos + 2;

        // Pointer/reference: PA/PB/QA/AA/AB + pointed-to type
        if ((ch === 'P' || ch === 'Q' || ch === 'A') && pos + 1 < name.length && 'ABCDEQ'.includes(name[pos + 1])) {
            return PELoader.skipMsvcType(name, pos + 2);
        }

        // Named types: V(class) U(struct) T(union) + qualified_name + @@
        if (ch === 'V' || ch === 'U' || ch === 'T') {
            const endIdx = name.indexOf('@@', pos + 1);
            return endIdx >= 0 ? endIdx + 2 : -1;
        }

        // Enum: W4 + name + @@
        if (ch === 'W' && pos + 1 < name.length && name[pos + 1] === '4') {
            const endIdx = name.indexOf('@@', pos + 2);
            return endIdx >= 0 ? endIdx + 2 : -1;
        }

        return -1; // Unknown encoding
    }

    // Track DLLs currently being loaded to detect circular dependencies
    private loadingDlls: Set<string> = new Set();

    /**
     * Cached addresses of inline x86 stubs for kernel32!HeapAlloc/HeapFree.
     * Generated on first kernel32 import; reused to rewrite IAT entries in every
     * subsequent PE that imports these functions. See kernel32/heap-slab-stubs writeHeapSlabStubs.
     */
    private heapInlineStubs: { heapAllocStub: number; heapFreeStub: number; regionBase: number; regionEnd: number } | null = null;

    /**
     * Cached addresses of inline x86 stubs for the msvcrt cdecl CRT allocator pair
     * (malloc/operator new + free/operator delete). Generated on first msvcrt import;
     * reused to rewrite IAT entries in every subsequent PE that imports these. Rides
     * the same WASM slab arena as the kernel32 heap stubs. See crt-slab-stubs writeCrtSlabStubs.
     */
    private crtInlineStubs: { mallocStub: number; freeStub: number; regionBase: number; regionEnd: number } | null = null;
    private caseFoldInlineStubs: { tolowerStub: number; toupperStub: number; regionBase: number; regionEnd: number } | null = null;

    /** Trap-free inline kernel32!GetLocaleInfoW. Emitted on the first kernel32 import;
     *  see kernel32/locale-stubs writeLocaleStubs. */
    private localeInlineStubs: LocaleInlineStubs | null = null;

    /** Trap-free inline kernel32!MultiByteToWideChar + WideCharToMultiByte. Emitted on
     *  the first kernel32 import; see kernel32/mbwc-stubs writeMbwcStubs. */
    private mbwcInlineStubs: MbwcInlineStubs | null = null;
    /** The stubs are not emittable for this bundle (multi-byte ANSI page, or the emitter
     *  refused). Latched so the 128KB table build is attempted ONCE, not per kernel32
     *  importer — every DLL in the process comes back through that import path. */
    private mbwcStubsDeclined = false;

    /**
     * Cached addresses of the native x86 micro-thunks for the pure-compute CRT math
     * imports. Generated on the first CRT-module import; reused for later CRT modules'
     * IAT patching. See crt-math-stubs writeCrtMathStubs.
     */
    private mathInlineStubs: CrtMathStubs | null = null;

    /** Guest x86 for the per-character CRT calls; see crt-char-stubs writeCrtCharStubs. */
    private charInlineStubs: CrtCharStubs | null = null;

    /** Trap-free kernel32 LastError/TLS/FLS accessors over the TEB. Emitted on the first
     *  kernel32 import; see kernel32/teb-stubs writeTebStubs. */
    private tebInlineStubs: TebInlineStubs | null = null;
    /** Trap-free critical sections, Interlocked* and pseudo handles. Emitted on the first
     *  kernel32 import; see kernel32/sync-stubs writeSyncStubs. */
    private syncInlineStubs: SyncInlineStubs | null = null;
    /** Guest NtQueryInformationThread stub (ntdll/thread-information); 0 until emitted.
     *  Not part of InlineStubState: after a restore the redirect and the stub are both in
     *  guest memory already, and a later emission would only point the export at a copy. */
    // @transient(rebuilt from guest memory state)
    private threadInfoStub = 0;
    // @transient(rebuilt from guest memory state)
    private threadInfoStubBound = false;

    /** Dynamically-linked C runtime modules that export the cdecl malloc/free pair
     *  and the MSVC operator new/delete aliases — all share one slab fast path. */
    private static readonly CRT_SLAB_MODULES = new Set<string>([
        'msvcrt', 'msvcr70', 'msvcr71', 'msvcr80', 'msvcr90', 'msvcr100', 'msvcr110', 'msvcr120',
    ]);
    /** Slow-path targets for the inline stubs: names that BOTH resolve to a real JS
     *  handler and mean cdecl malloc/free. Plain `malloc`/`free` first so the JMP prefers
     *  them. Nothing outside these lists may be a JMP target — a slow path landing on an
     *  unimplemented export returns garbage instead of memory. */
    private static readonly CRT_MALLOC_TRAP_KEYS = ['malloc', '_malloc', '??2@yapaxi@z', '_malloc_dbg'];
    private static readonly CRT_FREE_TRAP_KEYS = ['free', '_free', '??3@yaxpax@z', '_free_dbg'];
    /** IAT names redirected to the inline stubs. Supersets of the trap lists with the
     *  MSVC ARRAY forms `operator new[]` / `operator delete[]`, which the CRT implements
     *  as forwarders to the scalar ones — same cdecl signature, same allocator. They are
     *  redirect-only: the slow path still JMPs to a scalar trap, which exists because the
     *  stubs are not emitted at all unless one of each trap list is imported. */
    private static readonly CRT_MALLOC_KEYS = [...PELoader.CRT_MALLOC_TRAP_KEYS, '??_u@yapaxi@z'];
    private static readonly CRT_FREE_KEYS = [...PELoader.CRT_FREE_TRAP_KEYS, '??_v@yaxpax@z'];

    /** C runtime modules whose math exports the micro-thunks may replace. Supersets
     *  CRT_SLAB_MODULES with crtdll, which exports the same cdecl _ftol. */
    private static readonly CRT_MATH_MODULES = new Set<string>([...PELoader.CRT_SLAB_MODULES, 'crtdll']);
    /** EXPLICIT allowlist: imports whose entire contract is a pure computation on their
     *  arguments, so a block of real x86 in guest memory IS the implementation and the
     *  OUT trap buys nothing. Additive — the JS/hypercall handlers stay registered and
     *  remain the path for GetProcAddress, for every other CRT module, and for the flag-off
     *  A/B. Nothing with state, errno, locale or an out-pointer belongs here. */
    private static readonly CRT_MATH_KEYS: Record<string, CrtMathStubName> = {
        'floor': 'floorStub',
        'ceil': 'ceilStub',
        'fabs': 'fabsStub',
        'sqrt': 'sqrtStub',
        '_ftol': 'ftolStub',
        '__ftol': 'ftolStub',
        '_finite': 'finiteStub',
        '_isnan': 'isnanStub',
    };

    /**
     * DLLs whose DllMain(DLL_PROCESS_ATTACH) must be called before the EXE entry point.
     * Collected during loadExecutable → loadDll, consumed by bootloader trampoline.
     */
    private pendingDllInits: DllInitEntry[] = [];
    private bootImagesLoaded = false;

    constructor(getMemory: () => Uint8Array, thunkGenerator: ThunkGenerator, apiRegistry: APIRegistry) {
        this.getMemory = getMemory;
        this.thunkGenerator = thunkGenerator;
        this.apiRegistry = apiRegistry;
    }

    captureInlineStubs(): InlineStubState {
        return structuredClone({
            heap: this.heapInlineStubs, crt: this.crtInlineStubs, caseFold: this.caseFoldInlineStubs,
            locale: this.localeInlineStubs, mbwc: this.mbwcInlineStubs, mbwcDeclined: this.mbwcStubsDeclined,
            math: this.mathInlineStubs, chars: this.charInlineStubs, teb: this.tebInlineStubs, sync: this.syncInlineStubs,
        });
    }

    restoreInlineStubs(state: InlineStubState): void {
        const saved = structuredClone(state);
        this.heapInlineStubs = saved.heap;
        this.crtInlineStubs = saved.crt;
        this.caseFoldInlineStubs = saved.caseFold;
        this.localeInlineStubs = saved.locale;
        this.mbwcInlineStubs = saved.mbwc;
        this.mbwcStubsDeclined = saved.mbwcDeclined;
        this.mathInlineStubs = saved.math;
        this.charInlineStubs = saved.chars ?? null;
        this.tebInlineStubs = saved.teb ?? null;
        this.syncInlineStubs = saved.sync ?? null;
        const scheduler = System.getInstance().scheduler;
        for (const stubs of [saved.heap, saved.crt]) {
            if (stubs) scheduler?.registerNonPreemptibleRange(stubs.regionBase, stubs.regionEnd, true);
        }
        if (saved.sync) {
            scheduler?.registerNonPreemptibleRange(saved.sync.regionBase, saved.sync.atomicEnd, true);
            scheduler?.setContendedEnter(contendedEnter(saved.sync));
        }
    }

    async readImageFile(path: string): Promise<Uint8Array | null> {
        if (!this.vfs) return null;
        const handle = await this.vfs.open(path, 0x80000000, 3);
        if (!handle) return null;
        return this.vfs.read(handle, this.vfs.getFileSize(path));
    }

    /**
     * Return DLLs that need DllMain(DLL_PROCESS_ATTACH) called at boot time.
     * Consumed by bootloader trampoline; clears the list after retrieval.
     */
    getPendingDllInits(): DllInitEntry[] {
        const inits = this.pendingDllInits;
        this.pendingDllInits = [];
        return inits;
    }

    /** Clear per-process caches (heap inline stubs, etc.) tied to specific guest
     *  memory addresses. Called from Process.reset() before thunk memory is regenerated. */
    resetCaches(): void {
        this.heapInlineStubs = null;
        this.crtInlineStubs = null;
        this.caseFoldInlineStubs = null;
        this.localeInlineStubs = null;
        resetLocaleInlineStubs();
        this.mbwcInlineStubs = null;
        this.mbwcStubsDeclined = false;
        resetMbwcInlineStubs();
        this.mathInlineStubs = null;
        this.charInlineStubs = null;
        this.tebInlineStubs = null;
        this.syncInlineStubs = null;
        hypercallDataManager.setTebStubsBound(false);
        this.threadInfoStub = 0;
        this.threadInfoStubBound = false;
    }

    /** Bind NtQueryInformationThread/ZwQueryInformationThread to the guest stub once ntdll's
     *  image exports exist (an importer of ntdll or of kernel32 brings them); retried on the
     *  next such import until both routes point at it. */
    private bindThreadInformationStub(): void {
        const tmm = System.getInstance().process?.thunkMemoryManager;
        const allowImage = !(globalThis as { __noImageIatBinding?: boolean }).__noImageIatBinding;
        const trap = this.thunkGenerator.findStubsByName('ntdll', 'NtQueryInformationThread')[0]?.functionId;
        if (!tmm || !trap) return;
        let bound = false;
        for (const name of ['ntqueryinformationthread', 'zwqueryinformationthread']) {
            const at = hleExportBindingAddress(this.thunkGenerator, 'ntdll', name, allowImage);
            if (at === undefined) continue;
            if (!this.threadInfoStub) this.threadInfoStub = writeThreadInformationStub(tmm.stubAllocator, this.getMemory, trap);
            if (redirectHleImageExport(this.thunkGenerator, 'ntdll', name, this.threadInfoStub, at) !== undefined) bound = true;
        }
        this.threadInfoStubBound = bound;
    }

    /**
     * Emit the TEB stubs and point every route to the exports at them: the image bodies are
     * redirected here, not only when an importer's IAT names them, because the CRTs that
     * storm FlsGetValue resolve it through GetProcAddress. Once bound, the WASM handlers that
     * answer from the hypercall page's copy of LastError/FLS are routed to JS, which reads
     * the TEB the stubs write.
     */
    private emitTebStubs(exportTable: Map<string, number>): TebInlineStubs | null {
        const tmm = System.getInstance().process?.thunkMemoryManager;
        const allowImage = !(globalThis as { __noImageIatBinding?: boolean }).__noImageIatBinding;
        const traps = {
            tlsGetValue: this.kernel32FunctionId(exportTable, 'TlsGetValue'),
            tlsSetValue: this.kernel32FunctionId(exportTable, 'TlsSetValue'),
            flsSetValue: this.kernel32FunctionId(exportTable, 'FlsSetValue'),
        };
        if (!tmm || !traps.tlsGetValue || !traps.tlsSetValue || !traps.flsSetValue) {
            Logger.warn(LogCategory.SYSTEM,
                `[PE] TEB stubs skipped: tmm=${!!tmm} traps=${JSON.stringify(traps)}`);
            return null;
        }
        const stubs = writeTebStubs(tmm.stubAllocator, this.getMemory, {
            tlsGetValue: traps.tlsGetValue, tlsSetValue: traps.tlsSetValue, flsSetValue: traps.flsSetValue,
        });
        for (const [exportKey, field] of Object.entries(TEB_STUB_EXPORTS)) {
            redirectHleImageExport(this.thunkGenerator, 'kernel32', exportKey, stubs[field],
                hleExportBindingAddress(this.thunkGenerator, 'kernel32', exportKey, allowImage));
        }
        hypercallDataManager.setTebStubsBound(true);
        return stubs;
    }

    /** The id a kernel32 export traps with, whichever of its bodies the guest was given. */
    private kernel32FunctionId(exportTable: Map<string, number>, name: string): number | undefined {
        const lower = name.toLowerCase();
        const allowImage = !(globalThis as { __noImageIatBinding?: boolean }).__noImageIatBinding;
        for (const addr of [hleExportBindingAddress(this.thunkGenerator, 'kernel32', lower, allowImage),
            exportTable.get(lower)]) {
            const id = addr === undefined ? undefined : this.thunkGenerator.getStubByAddress(addr)?.functionId;
            if (id) return id;
        }
        return this.thunkGenerator.findStubsByName('kernel32', name)[0]?.functionId;
    }

    /** Emit the critical-section, SRW lock, Interlocked*, pointer-coding and pseudo-handle stubs
     *  and point the image bodies at them, as emitTebStubs does. */
    private emitSyncStubs(exportTable: Map<string, number>): SyncInlineStubs | null {
        const sys = System.getInstance();
        const tmm = sys.process?.thunkMemoryManager;
        const id = (name: string) => this.kernel32FunctionId(exportTable, name) ?? 0;
        const traps = {
            enter: id('EnterCriticalSection'), tryEnter: id('TryEnterCriticalSection'), leave: id('LeaveCriticalSection'),
            acquireExclusive: id('AcquireSRWLockExclusive'), tryAcquireExclusive: id('TryAcquireSRWLockExclusive'),
            releaseExclusive: id('ReleaseSRWLockExclusive'),
            acquireShared: id('AcquireSRWLockShared'), tryAcquireShared: id('TryAcquireSRWLockShared'),
            releaseShared: id('ReleaseSRWLockShared'),
        };
        if (!tmm || Object.values(traps).includes(0)) {
            Logger.warn(LogCategory.SYSTEM,
                `[PE] sync stubs skipped: tmm=${!!tmm} traps=${JSON.stringify(traps)}`);
            return null;
        }
        const stubs = writeSyncStubs(tmm.stubAllocator, this.getMemory, traps, getPointerCookie());
        sys.scheduler?.registerNonPreemptibleRange(stubs.regionBase, stubs.atomicEnd, true);
        sys.scheduler?.setContendedEnter(contendedEnter(stubs));
        const allowImage = !(globalThis as { __noImageIatBinding?: boolean }).__noImageIatBinding;
        for (const [exportKey, field] of Object.entries(SYNC_STUB_EXPORTS)) {
            redirectHleImageExport(this.thunkGenerator, 'kernel32', exportKey, stubs[field],
                hleExportBindingAddress(this.thunkGenerator, 'kernel32', exportKey, allowImage));
        }
        return stubs;
    }

    /**
     * Set module registry for tracking loaded modules
     */
    setModuleRegistry(registry: ModuleRegistry): void {
        this.moduleRegistry = registry;
    }

    /**
     * Set VFS for loading DLLs from the file system
     */
    setVfs(vfs: VirtualFileSystem): void {
        this.vfs = vfs;
    }

    private get memory(): Uint8Array {
        return this.getMemory();
    }

    private get view(): DataView {
        const mem = this.memory;
        return new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    }

    /** Hard ceiling on a PE's mapped extent — far above any 32-bit game image, far below the
     *  address space, so a corrupt SizeOfImage cannot reach either end of guest RAM. */
    private static readonly MAX_IMAGE_SIZE = 512 * 1024 * 1024;
    /** SizeOfImage is the section extent rounded to SectionAlignment; 1 MiB covers oddities. */
    private static readonly IMAGE_SIZE_SLACK = 0x100000;

    /**
     * SizeOfImage as the loader is willing to trust it.
     *
     * The field comes straight out of an untrusted file and two operations scale with it
     * directly: a `memory.fill` that silently CLAMPS to the end of guest RAM (so an absurd
     * value zeroes the rest of the address space rather than failing) and a page-granular
     * JIT invalidation that would then walk a million pages. The section table is the
     * independent witness — the mapped extent cannot be smaller than the last section's end,
     * and has no legitimate reason to be much larger.
     */
    private trustedImageSize(
        peView: DataView,
        optHeaderPtr: number,
        sizeOfOptionalHeader: number,
        numberOfSections: number,
        declared: number,
        label: string,
    ): number {
        const alignment = Math.max(peView.getUint32(optHeaderPtr + 32, true) || 0x1000, 0x1000);
        const align = (v: number): number => Math.ceil(v / alignment) * alignment;
        let extent = peView.getUint32(optHeaderPtr + 60, true) || 0; // SizeOfHeaders
        const sectionHeaderPtr = optHeaderPtr + sizeOfOptionalHeader;
        for (let i = 0; i < numberOfSections; i++) {
            const ptr = sectionHeaderPtr + i * 40;
            if (ptr + 40 > peView.byteLength) break;
            const virtualSize = peView.getUint32(ptr + 8, true);
            const virtualAddress = peView.getUint32(ptr + 12, true);
            const rawDataSize = peView.getUint32(ptr + 16, true);
            extent = Math.max(extent, virtualAddress + (virtualSize || rawDataSize));
        }
        const computed = align(Math.max(extent, alignment));

        let trusted = declared > 0 ? declared : computed;
        if (trusted < computed) trusted = computed;
        const ceiling = Math.min(PELoader.MAX_IMAGE_SIZE, computed + PELoader.IMAGE_SIZE_SLACK);
        if (trusted > ceiling) {
            Logger.warn(LogCategory.SYSTEM,
                `[PE] ${label}: SizeOfImage 0x${(declared >>> 0).toString(16)} exceeds the section ` +
                `extent 0x${computed.toString(16)} — using 0x${ceiling.toString(16)}`);
            trusted = ceiling;
        }
        return trusted;
    }

    /** Zero `[base, base+length)`, clipped to guest RAM. Returns the bytes actually cleared,
     *  so the caller's JIT invalidation covers exactly what it touched.
     *
     *  Lazily: pages already known zero are not written (guest-page-dirty.ts), so the part
     *  of a .bss nobody touches never becomes resident. The image is NOT dirty yet — the
     *  section copies mark what they write, the .bss fill relies on that, and the caller
     *  marks the whole image once it is mapped ({@link markImageMapped}). */
    private clearImageRegion(base: number, length: number, label: string): number {
        const mem = this.memory;
        const start = base >>> 0;
        if (start >= mem.length) {
            Logger.error(LogCategory.SYSTEM, `[PE] ${label}: image base 0x${start.toString(16)} is beyond guest RAM`);
            return 0;
        }
        const cleared = Math.min(length, mem.length - start);
        if (cleared < length) {
            Logger.warn(LogCategory.SYSTEM,
                `[PE] ${label}: image at 0x${start.toString(16)} needs 0x${length.toString(16)} bytes but only ` +
                `0x${cleared.toString(16)} of guest RAM remain — the load will be truncated`);
        }
        zeroGuestRange(mem, start, cleared);
        return cleared;
    }

    /** The image is mapped: from here on the guest owns its pages (.bss included). */
    private markImageMapped(base: number, length: number): void {
        markGuestPagesDirty(base >>> 0, length);
    }

    private wwtCpu(): import('../wwt/cpu').WwtCpu | undefined {
        const v86 = System.getInstance().process?.v86;
        const cpu = v86?.cpu ?? v86?.v86?.cpu;
        return cpu?.registerCodeRange ? cpu : undefined;
    }

    private registerExecutableSections(
        baseAddress: number, imageSize: number, sections: readonly import('./module-registry').PESection[],
        originalFile: Uint8Array, name: string, runtime = false,
    ): Promise<void> | undefined {
        const cpu = this.wwtCpu();
        if (!cpu) return;
        this.registerCodeRanges(cpu, baseAddress, imageSize, sections);
        return cpu.registerPeImage?.(name, baseAddress, imageSize, originalFile, runtime);
    }

    private registerCodeRanges(
        cpu: import('../wwt/cpu').WwtCpu, baseAddress: number, imageSize: number,
        sections: readonly import('./module-registry').PESection[],
    ): void {
        for (const section of sections) {
            if (!(section.characteristics & 0x20000000)) continue; // IMAGE_SCN_MEM_EXECUTE
            const size = Math.min(Math.max(section.virtualSize, section.rawSize), imageSize - section.virtualAddress);
            if (size > 0) {
                const start = baseAddress + section.virtualAddress;
                cpu.registerCodeRange(start, start + size, Boolean(section.characteristics & 0x80000000));
            }
        }
    }

    /** A DLL that the saved program had loaded at run time, so this session never mapped it. */
    registerRestoredImage(module: LoadedPEModule, file: Uint8Array): void {
        const cpu = this.wwtCpu();
        if (!cpu || !module.sections || !module.contentHash) return;
        this.registerCodeRanges(cpu, module.baseAddress, module.size, module.sections);
        cpu.addRestoredPeImage(`${normalizeDllBaseName(module.path)}.dll`, module.baseAddress, module.size, file, module.contentHash);
    }

    /** Loading a savestate drops the translations of every image, and does not report protections. */
    async relinkRestoredImages(): Promise<void> {
        const cpu = this.wwtCpu(), space = System.getInstance().process?.addressSpace;
        if (!cpu) return;
        for (const module of this.moduleRegistry?.getAllModules() ?? []) {
            for (const region of space?.findRegionsIntersecting(module.baseAddress, module.size) ?? []) {
                if (region.protection !== undefined) cpu.updateCodePermissions(region.base, region.size);
            }
        }
        await cpu.relinkPeImages();
    }

    async loadExecutable(peData: Uint8Array): Promise<LoadedModule> {
        this.bootImagesLoaded = false;
        const peView = new DataView(peData.buffer, peData.byteOffset, peData.byteLength);

        // Verify DOS Header
        if (peView.getUint16(0, true) !== 0x5A4D) throw new Error('Not a DOS executable');
        const e_lfanew = peView.getUint32(0x3C, true);

        // Verify PE Header
        if (peView.getUint32(e_lfanew, true) !== 0x00004550) throw new Error('Not a PE executable');

        const numberOfSections = peView.getUint16(e_lfanew + 6, true);
        const sizeOfOptionalHeader = peView.getUint16(e_lfanew + 20, true);
        const optHeaderPtr = e_lfanew + 24;

        const magic = peView.getUint16(optHeaderPtr, true);
        if (magic !== 0x10B) throw new Error('Only 32-bit PE is supported');

        const imageBase = peView.getUint32(optHeaderPtr + 28, true);
        const sizeOfImage = this.trustedImageSize(
            peView, optHeaderPtr, sizeOfOptionalHeader, numberOfSections,
            peView.getUint32(optHeaderPtr + 56, true), 'EXE');
        const entryPointRVA = peView.getUint32(optHeaderPtr + 16, true);

        const baseAddress = imageBase || 0x00400000;
        if (imageBase === 0) {
            const relocsStripped = (peView.getUint16(e_lfanew + 22, true) & 0x0001) !== 0;
            const hasRelocations = sizeOfOptionalHeader >= 144 &&
                peView.getUint32(optHeaderPtr + 92, true) > 5 &&
                peView.getUint32(optHeaderPtr + 136, true) !== 0 &&
                peView.getUint32(optHeaderPtr + 140, true) !== 0;
            if (relocsStripped || !hasRelocations) {
                throw new Error('PE executable has a zero image base without relocations');
            }
        }

        // Register the image range so AddressGuard accepts app reads/writes.
        const system = System.getInstance();
        // IMAGE_FILE_UP_SYSTEM_ONLY: Windows binds such a process to one processor.
        if ((peView.getUint16(e_lfanew + 22, true) & 0x4000) !== 0) system.scheduler?.setProcessAffinity(1);
        const addressSpace = system.process?.addressSpace;
        if (addressSpace) {
            this.dropStaleImageRegions(addressSpace, baseAddress, sizeOfImage, 'EXE');
            addressSpace.mapRegion(baseAddress, sizeOfImage, "rwx", "ROM", "PELoader", "image");
        }

        // --- Clear image region before loading ---
        // Zero out the image region to prevent stale data from previous loads.
        const clearedBytes = this.clearImageRegion(baseAddress, sizeOfImage + 0x10000, 'EXE'); // +64KB buffer

        // --- Copy PE headers to memory ---
        // The headers (DOS header, PE header, optional header, section headers) must be
        // present in memory for FindResource, GetModuleHandle, and other APIs to work.
        // SizeOfHeaders is at offset 60 from optional header start.
        const sizeOfHeaders = peView.getUint32(optHeaderPtr + 60, true);
        if (!writeGuestCode(this.memory, peData.subarray(0, sizeOfHeaders), baseAddress)) {
            throw new Error(`[PE] header write of ${sizeOfHeaders} bytes at 0x${baseAddress.toString(16)} overruns guest memory`);
        }
        Logger.log(LogCategory.SYSTEM, `[PE] Copied ${sizeOfHeaders} bytes of headers to 0x${baseAddress.toString(16)}`);

        // Load Sections
        const sections = this.loadSections(peData, peView, optHeaderPtr, sizeOfOptionalHeader, numberOfSections, baseAddress);

        // Apply base relocations if loaded at different address than PE ImageBase
        if (baseAddress !== imageBase) {
            this.applyRelocations(peData, baseAddress);
        }

        // Relocation fixups rewrite bytes inside already-written code; one invalidation
        // covers them and any address reused by a previous tenant. It must span everything
        // the load TOUCHED, not just the image — the clear runs 64KB past SizeOfImage, and
        // a previous tenant's compiled blocks in that tail would otherwise survive the zeroing.
        invalidateGuestCode(baseAddress, clearedBytes);
        this.markImageMapped(baseAddress, clearedBytes);

        // Registered BEFORE its imports are resolved, the order Windows uses. An import whose
        // preferred ImageBase is the EXE's own (cw3220, like every Watcom runtime, prefers
        // 0x400000) asks chooseDllBase whether that VA is free, and an unregistered EXE reads
        // there as a mapping some unloaded image left behind — so its live region is released
        // and the DLL is mapped over the sections just written.
        //
        // The export table is parsed for the same ordering reason: engine-style games export
        // an API from the EXE that their own DLLs import back (Bladex.dll/netgame.dll import
        // Blade.exe!GetStringValue), and an unregistered EXE gets those slots trapped.
        let exeModuleForHle: LoadedPEModule | null = null;
        if (this.moduleRegistry) {
            // Registered under the file name it maps, extension included: the registry keys
            // on that, and a game that ships XIII.exe next to Xiii.dll has two modules.
            const exeName = system.executableName.toLowerCase();
            const { exports: exeExports, ordinals: exeOrdinals } = this.parseExportTable(peData, baseAddress);
            if (exeExports.size > 0 || exeOrdinals.size > 0) {
                Logger.log(LogCategory.SYSTEM,
                    `[PE] Main EXE exports parsed: ${exeExports.size} named, ${exeOrdinals.size} ordinals`);
            }
            const exeModule: LoadedPEModule = {
                name: exeName,
                path: system.executablePath || `C:\\${system.executableName}`,
                baseAddress,
                size: sizeOfImage,
                entryPoint: entryPointRVA,
                exports: exeExports,
                ordinalExports: exeOrdinals,
                isRealDll: false,
                isExecutable: true,
                initialized: true,
                sections
            };
            this.moduleRegistry.register(exeModule);
            exeModuleForHle = exeModule;
        }

        // Process Imports (now async to support real DLL loading)
        const importDirRVA = peView.getUint32(optHeaderPtr + 104, true);
        this.sideBySide.reset();
        const exePath = system.executablePath || `C:\\${system.executableName}`;
        await this.bindManifest(readManifestFromModule(this.memory, baseAddress)
            ?? (this.vfs && await readManifestBeside(this.vfs, exePath)), exePath);
        // One C runtime for the whole process, decided before the first import is bound.
        await this.findModLoaders();
        await this.planProcessCrtBinding(system.executableName || 'exe', peData);
        if (importDirRVA !== 0) {
            await this.processImports(baseAddress, importDirRVA, sizeOfImage);
        }

        // Process TLS directory (implicit __declspec(thread) variables)
        // Must be after sections+relocations so guest memory has correct VAs.
        {
            const exeName = system.executableName.toLowerCase().replace(/\.exe$/, '');
            this.processTlsDirectory(peView, optHeaderPtr, baseAddress, exeName);
        }


        // Static Library HLE detection: scan the freshly-loaded image for
        // signatures of zlib/libpng/etc and hook any matches. Must run AFTER
        // applyRelocations + processImports so signatures see their final
        // post-relocation bytes. No-op when hleLibs.enable=false.
        if (exeModuleForHle) {
            try {
                libHleManager.onModuleLoaded(exeModuleForHle);
            } catch (e) {
                Logger.warn(LogCategory.SYSTEM, `[HLE-lib] onModuleLoaded threw on EXE: ${e}`);
            }
            try {
                hookRegistry.onModuleLoaded(exeModuleForHle);
            } catch (e) {
                Logger.warn(LogCategory.SYSTEM, `[hooks] onModuleLoaded threw on EXE: ${e}`);
            }
        }

        const aot = this.registerExecutableSections(baseAddress, sizeOfImage, sections, peData, system.executableName);
        if (aot) await aot;

        // PE32 optional header offset 72 = SizeOfStackReserve
        const sizeOfStackReserve = peView.getUint32(optHeaderPtr + 72, true);

        this.bootImagesLoaded = true;
        return {
            baseAddress,
            entryPoint: baseAddress + entryPointRVA,
            size: sizeOfImage,
            sizeOfStackReserve,
        };
    }

    /**
     * Load sections from PE data into memory at given base address
     */
    private loadSections(
        peData: Uint8Array,
        peView: DataView,
        optHeaderPtr: number,
        sizeOfOptionalHeader: number,
        numberOfSections: number,
        baseAddress: number
    ): import('./module-registry').PESection[] {
        const sectionHeaderPtr = optHeaderPtr + sizeOfOptionalHeader;
        const sections: import('./module-registry').PESection[] = [];

        for (let i = 0; i < numberOfSections; i++) {
            const ptr = sectionHeaderPtr + (i * 40);

            // Read section name for logging
            let sectionName = '';
            for (let j = 0; j < 8 && peData[ptr + j] !== 0; j++) {
                sectionName += String.fromCharCode(peData[ptr + j]);
            }

            const virtualSize = peView.getUint32(ptr + 8, true);      // +8: VirtualSize
            const virtualAddress = peView.getUint32(ptr + 12, true);  // +12: VirtualAddress
            const rawDataSize = peView.getUint32(ptr + 16, true);     // +16: SizeOfRawData
            const rawDataPtr = peView.getUint32(ptr + 20, true);      // +20: PointerToRawData
            const characteristics = peView.getUint32(ptr + 36, true); // +36: Characteristics

            const targetAddr = baseAddress + virtualAddress;

            sections.push({
                name: sectionName,
                virtualAddress,
                virtualSize,
                rawSize: rawDataSize,
                characteristics
            });

            Logger.log(LogCategory.SYSTEM,
                `[PE] Section ${sectionName}: VA=0x${virtualAddress.toString(16)}, ` +
                `VS=0x${virtualSize.toString(16)}, Raw=0x${rawDataSize.toString(16)}, ` +
                `RawPtr=0x${rawDataPtr.toString(16)}, Target=0x${targetAddr.toString(16)}`);

            // A NULL PointerToRawData means the section has NO file content, however
            // large SizeOfRawData claims to be — Watcom describes .bss that way
            // (VirtualSize 0, SizeOfRawData 0x6b600, RawPtr 0). Copying that many
            // bytes "from offset 0" silently fills the guest's uninitialized data
            // with a copy of the image header + code, so every global it expects to
            // be zero reads back garbage.
            const hasFileData = rawDataPtr !== 0 && rawDataSize > 0;
            // Old linkers leave VirtualSize 0; the mapped extent is then SizeOfRawData.
            const mappedSize = virtualSize || rawDataSize;

            // 1. Copy raw data from file
            const copySize = hasFileData ? Math.min(rawDataSize, Math.max(0, peData.length - rawDataPtr)) : 0;
            if (copySize > 0
                && !writeGuestCode(this.memory, peData.subarray(rawDataPtr, rawDataPtr + copySize), targetAddr)) {
                throw new Error(
                    `[PE] section ${sectionName}: ${copySize} bytes at 0x${targetAddr.toString(16)} overrun guest memory`);
            }

            // 2. Zero-fill the rest of the mapped extent (BSS-like behavior)
            // This is REQUIRED by PE spec - uninitialized global variables depend on this
            const fillStart = targetAddr + copySize;
            const fillEnd = Math.min(targetAddr + Math.max(mappedSize, copySize), this.memory.length);
            if (fillEnd > fillStart) {
                // Only the pages a section copy (or a previous tenant) dirtied are written;
                // clearImageRegion already left the rest of the extent zero.
                zeroGuestRange(this.memory, fillStart, fillEnd - fillStart);
                Logger.log(LogCategory.SYSTEM,
                    `[PE] Section ${sectionName}: zero-filled ${fillEnd - fillStart} bytes at 0x${fillStart.toString(16)}`);
            }
        }
        return sections;
    }

    /**
     * Everything loadDll decides BEFORE its first await, as a value.
     *
     * Split out so a caller can learn the outcome synchronously: LoadLibrary* must not
     * park the guest thread (§3.5) for a probe whose answer is "no such DLL" or "already
     * loaded", and only the "path" case actually reads a file. Keeping the decision in one
     * place is what stops the sync predicate and the loader drifting apart.
     */
    private resolveLoadTarget(dllName: string, loadFlags = 0, searchDirectories?: readonly string[]):
        | { kind: "none" }
        | { kind: "existing"; module: LoadedPEModule }
        | { kind: "path"; path: string; nameLower: string } {
        if (!this.vfs || !this.moduleRegistry) return { kind: "none" };

        const dllNameLower = dllName.toLowerCase().replace(/\.dll$/, '');

        const hidden = dllRule(dllNameLower).hidesFile;
        if (hidden && EmulatorConfig.getInstance().dllSetting(dllName) !== "own") {
            Logger.log(LogCategory.SYSTEM, `[PE] "${dllName}" is not loaded: our module stands for it`);
            return { kind: "none" };
        }

        // Check if already loaded. Pass the ORIGINAL name (with .dll) so getByName's
        // executable-vs-dll guard works — "…\hl.dll" must not resolve to the hl.exe module.
        const existing = this.moduleRegistry.getByName(dllName);
        if (existing) {
            Logger.log(LogCategory.SYSTEM, `[PE] DLL "${dllName}" already loaded at 0x${existing.baseAddress.toString(16)}`);
            return { kind: "existing", module: existing };
        }

        // Check for circular dependency
        if (this.loadingDlls.has(dllNameLower)) {
            Logger.warn(LogCategory.SYSTEM, `[PE] Circular dependency detected for "${dllName}", skipping`);
            return { kind: "none" };
        }

        // Find DLL in VFS
        const dllPath = this.findDllPath(dllNameLower, loadFlags, searchDirectories);
        if (!dllPath) return { kind: "none" };
        if (hidden && isUnderSystemDirectory(normalizeDllPathToken(dllPath))) {
            return { kind: "none" };
        }
        return { kind: "path", path: dllPath, nameLower: dllNameLower };
    }

    /**
     * loadDll's verdict as far as it can be reached without I/O: nothing to load, an
     * already-loaded module, or "io" — a file must actually be read. Only the last case
     * has to park the guest thread, so LoadLibrary* asks this first.
     */
    peekLoadDll(dllName: string, loadFlags = 0):
        | { kind: "none" }
        | { kind: "existing"; module: LoadedPEModule }
        | { kind: "io" } {
        const target = this.resolveLoadTarget(dllName, loadFlags);
        return target.kind === "path" ? { kind: "io" } : target;
    }

    /** Load a real DLL from VFS. Returns the module, or null if it is not there. */
    async loadDll(dllName: string, invokeDllMain: boolean = true, loadFlags = 0,
        searchDirectories?: readonly string[]): Promise<LoadedPEModule | null> {
        const target = this.resolveLoadTarget(dllName, loadFlags, searchDirectories);
        if (target.kind === "none") return null;
        if (target.kind === "existing") return target.module;
        if (!this.vfs || !this.moduleRegistry) return null;
        const { path: dllPath, nameLower: dllNameLower } = target;
        // Keep this call's search order across awaits and recursive imports; another
        // guest thread may load a DLL with a different directory at the same time.
        const dependencyDirectories = searchDirectories
            ?? this.getDllSearchDirectories(loadFlags, dllPath.slice(0, dllPath.lastIndexOf('\\') + 1));

        Logger.log(LogCategory.SYSTEM, `[PE] Loading real DLL: ${dllName} from VFS path: ${dllPath}`);

        // Mark as loading to detect circular dependencies
        this.loadingDlls.add(dllNameLower);

        let registered = false;
        const runTime = this.bootImagesLoaded;
        try {
            // Open and read DLL from VFS
            const handle = await this.vfs.open(dllPath, 0x80000000, 3); // GENERIC_READ, OPEN_EXISTING
            if (!handle) {
                Logger.warn(LogCategory.SYSTEM, `[PE] Failed to open DLL: ${dllPath}`);
                return null;
            }

            const fileSize = this.vfs.getFileSize(dllPath);
            const peData = await this.vfs.read(handle, fileSize);

            if (peData.length === 0) {
                Logger.warn(LogCategory.SYSTEM, `[PE] Empty DLL file: ${dllPath}`);
                return null;
            }

            // Parse PE headers
            const peView = new DataView(peData.buffer, peData.byteOffset, peData.byteLength);

            // Verify DOS Header
            if (peView.getUint16(0, true) !== 0x5A4D) {
                Logger.warn(LogCategory.SYSTEM, `[PE] Invalid DOS header in DLL: ${dllPath}`);
                return null;
            }
            const e_lfanew = peView.getUint32(0x3C, true);

            // Verify PE Header
            if (peView.getUint32(e_lfanew, true) !== 0x00004550) {
                Logger.warn(LogCategory.SYSTEM, `[PE] Invalid PE header in DLL: ${dllPath}`);
                return null;
            }

            const numberOfSections = peView.getUint16(e_lfanew + 6, true);
            const sizeOfOptionalHeader = peView.getUint16(e_lfanew + 20, true);
            const optHeaderPtr = e_lfanew + 24;

            const magic = peView.getUint16(optHeaderPtr, true);
            if (magic !== 0x10B) {
                Logger.warn(LogCategory.SYSTEM, `[PE] Only 32-bit PE DLLs are supported: ${dllPath}`);
                return null;
            }

            const sizeOfImage = this.trustedImageSize(
                peView, optHeaderPtr, sizeOfOptionalHeader, numberOfSections,
                peView.getUint32(optHeaderPtr + 56, true), dllPath);
            const entryPointRVA = peView.getUint32(optHeaderPtr + 16, true);

            // Pick the load address the way Windows does: the DLL's own ImageBase when
            // that VA is free, the rebase bucket only on conflict.
            const baseAddress = this.chooseDllBase(
                peView.getUint32(optHeaderPtr + 28, true), sizeOfImage, dllPath);

            // Register address space region
            const system = System.getInstance();
            const addressSpace = system.process?.addressSpace;
            if (addressSpace) {
                // FreeLibrary hands the VA back to the registry's pool but leaves the image
                // mapped, so whatever the pool hands out next can still be covered by the
                // records of images nobody has loaded for a while — drop those first.
                this.dropStaleImageRegions(addressSpace, baseAddress, sizeOfImage, dllPath);
                addressSpace.mapRegion(baseAddress, sizeOfImage, "rwx", "ROM", "PELoader", "dll");
            }

            // Clear region before loading
            const clearedBytes = this.clearImageRegion(baseAddress, sizeOfImage, dllPath);

            // Copy PE headers to memory (needed for resource access, etc.)
            const sizeOfHeaders = peView.getUint32(optHeaderPtr + 60, true);
            if (!writeGuestCode(this.memory, peData.subarray(0, sizeOfHeaders), baseAddress)) {
                Logger.error(LogCategory.SYSTEM,
                    `[PE] ${dllPath}: header write of ${sizeOfHeaders} bytes at 0x${baseAddress.toString(16)} ` +
                    `overruns guest memory — refusing to load`);
                return null;
            }

            // Load sections
            const sections = this.loadSections(peData, peView, optHeaderPtr, sizeOfOptionalHeader, numberOfSections, baseAddress);

            // Apply base relocations (MUST be done after sections are loaded, before imports)
            this.applyRelocations(peData, baseAddress);
            invalidateGuestCode(baseAddress, clearedBytes);
            this.markImageMapped(baseAddress, clearedBytes);

            // Process TLS directory (implicit __declspec(thread) variables)
            // Must be after sections+relocations so guest memory has correct VAs.
            this.processTlsDirectory(peView, optHeaderPtr, baseAddress, dllNameLower);

            // Parse export table (from guest memory — relocations already applied)
            const { exports, ordinals } = this.parseExportTable(peData, baseAddress);

            // Create module entry (register before processing imports to handle circular deps)
            const module: LoadedPEModule = {
                name: dllNameLower,
                path: dllPath,
                baseAddress,
                size: sizeOfImage,
                fileSize: peData.byteLength,
                entryPoint: entryPointRVA,
                exports,
                ordinalExports: ordinals,
                isRealDll: true,
                initialized: false,
                sections
            };
            if (runTime) module.unsaved = 'has no content hash';
            this.moduleRegistry.register(module);
            registered = true;
            let hostPatched = false;

            // Static Library HLE detection for this DLL's image (same reason as EXE path).
            try {
                if (libHleManager.onModuleLoaded(module)) hostPatched = true;
            } catch (e) {
                hostPatched = true;
                Logger.warn(LogCategory.SYSTEM, `[HLE-lib] onModuleLoaded threw on DLL ${dllName}: ${e}`);
            }
            try {
                if (hookRegistry.onModuleLoaded(module)) hostPatched = true;
            } catch (e) {
                hostPatched = true;
                Logger.warn(LogCategory.SYSTEM, `[hooks] onModuleLoaded threw on DLL ${dllName}: ${e}`);
            }

            // Process DLL's own imports (recursive)
            // Native DLLs importing thunked modules (kernel32, user32, dinput, etc.)
            // get HLE thunk stubs patched into their IAT.
            await this.bindManifest(readManifestFromModule(this.memory, baseAddress), dllPath);
            const importDirRVA = peView.getUint32(optHeaderPtr + 104, true);
            if (importDirRVA !== 0) {
                Logger.warn(LogCategory.SYSTEM,
                    `[PE] === Processing imports for NATIVE DLL "${dllNameLower}" (base=0x${baseAddress.toString(16)}) ===`);
                await this.processImports(baseAddress, importDirRVA, sizeOfImage, dependencyDirectories);
            }

            // Real-DLL export patchers (HLE replacements for a library the game ships), AFTER
            // imports: they patch function BODIES rather than the packed 5-byte export thunks,
            // and their handlers run as ordinary thunks, which needs the IAT bound. Each entry
            // is isolated by the registry, so one library's patcher cannot fail the DLL load.
            {
                const system = System.getInstance();
                if (system.process && runNativeModulePatchers(system.process, module)) hostPatched = true;
            }
            if (runTime) {
                if (hostPatched) module.unsaved = 'is patched by host-side hooks';
                else if (savestatesEnabled()) {
                    delete module.unsaved;
                    module.contentHash = sha256HexSync(peData);
                    if (handle.source !== 'rom') module.imageBytes = peData.slice();
                }
            }

            Logger.warn(LogCategory.SYSTEM,
                `[PE] Loaded real DLL "${dllName}" at 0x${baseAddress.toString(16)}, ` +
                `exports: ${exports.size} by name, ${ordinals.size} by ordinal, entryPointRVA=0x${entryPointRVA.toString(16)}`);

            const aot = this.registerExecutableSections(baseAddress, sizeOfImage, sections, peData, `${normalizeDllBaseName(dllPath)}.dll`, runTime);
            if (aot) await aot;

            // Queue DllMain for bootloader trampoline (runs as x86 code before EXE entry).
            // Runtime LoadLibrary* path can defer this to thunk-dispatcher callback flow.
            if (invokeDllMain && entryPointRVA !== 0) {
                module.initialized = true;
                const sched = System.getInstance().scheduler;
                sched?.dllNotify.noteDllInitialized(baseAddress, sched.getCurrentThread()?.id ?? 0);
                this.pendingDllInits.push({
                    baseAddress,
                    entryPoint: baseAddress + entryPointRVA,
                    name: dllNameLower,
                });
                Logger.warn(LogCategory.SYSTEM,
                    `[PE] Queued DllMain for "${dllNameLower}" at 0x${(baseAddress + entryPointRVA).toString(16)}`);
            } else if (entryPointRVA === 0) {
                Logger.warn(LogCategory.SYSTEM,
                    `[PE] DLL "${dllNameLower}" has NO entry point (entryPointRVA=0), skipping DllMain`);
            }

            return module;
        } catch (e) {
            // LoadLibrary is all-or-nothing: a half-linked module must not stay
            // resolvable, or a later LoadLibrary returns its base with an unpatched
            // IAT and the guest jumps wild. Memory stays allocated (harmless leak);
            // the registry entry must go so subsequent loads report NOT FOUND.
            loadDiagnostics.noteDllFailure({ name: dllName, path: dllPath,
                searchDirectories: dependencyDirectories, reason: String(e) });
            if (registered) {
                this.moduleRegistry.unregister(dllNameLower);
                for (const p of this.pendingDllInits) {
                    if (p.name === dllNameLower) System.getInstance().scheduler?.dllNotify.noteDllUnloaded(p.baseAddress);
                }
                this.pendingDllInits = this.pendingDllInits.filter(p => p.name !== dllNameLower);
                Logger.warn(LogCategory.SYSTEM,
                    `[PE] Load of "${dllName}" failed after registration — unregistered half-linked module: ${e}`);
            }
            throw e;
        } finally {
            this.loadingDlls.delete(dllNameLower);
        }
    }

    /**
     * Drop the region records of images that are no longer loaded but overlap the span a
     * new image is about to occupy.
     *
     * FreeLibrary leaves the image mapped on purpose (a stale pointer into an unloaded
     * DLL reads its old bytes instead of faulting), so ModuleRegistry can hand the VA out
     * again while AddressSpace still holds the old record. Dropping only the record at the
     * exact base covers the reload-in-place case alone: recycled VA is coalesced, so the
     * next image can start BELOW a leftover record and cover it, and registerRegion then
     * refuses the whole mapping.
     *
     * A region whose base still names a LIVE module is never dropped — that would map a
     * new image over a loaded one. It is left to fail the overlap check, which names both
     * spans, because the allocator handing out live VA is a different bug.
     */
    private dropStaleImageRegions(
        addressSpace: AddressSpace,
        base: number,
        size: number,
        label: string,
    ): RegionEntry[] {
        const dropped: RegionEntry[] = [];
        const visited = new Set<number>();
        const records = addressSpace.getRegions();
        for (const region of addressSpace.findRegionsIntersecting(base, size)) {
            if (region.kind !== "ROM" || region.owner !== "PELoader") continue;
            const allocationId = region.allocationId ?? region.id;
            const allocationBase = region.allocationBase ?? region.base;
            if (visited.has(allocationId)) continue;
            visited.add(allocationId);
            if (this.moduleRegistry?.getByBase(allocationBase)) {
                Logger.error(LogCategory.SYSTEM,
                    `[PE] ${label}: image span 0x${base.toString(16)}..0x${(base + size).toString(16)} ` +
                    `overlaps LIVE module region 0x${region.base.toString(16)}..` +
                    `0x${(region.base + region.size).toString(16)} — not releasing it`);
                continue;
            }
            // A VirtualProtect split does not create independently unloadable images.
            // Save all siblings, even when only one fragment intersects the new image.
            const siblings = records.filter(candidate => candidate.owner === "PELoader" &&
                candidate.kind === "ROM" && (candidate.allocationId ?? candidate.id) === allocationId);
            if (!addressSpace.releaseRegion(allocationBase)) continue;
            dropped.push(...siblings);
            Logger.log(LogCategory.SYSTEM,
                `[PE] ${label}: released stale image region 0x${region.base.toString(16)}..` +
                `0x${(region.base + region.size).toString(16)} covered by the new image`);
        }
        return dropped;
    }

    /**
     * Load address for a DLL: its own ImageBase when that VA is free, the rebase bucket
     * otherwise — the Windows rule. Honouring it is a correctness requirement, not a
     * preference: a .reloc table that does not cover every absolute operand still loads
     * (and still relocates most of the image), so the gap only shows up as a call through
     * a stale pointer far from the loader. Hitman's system.dll has no relocation for the
     * `call [__imp__GetCurrentThreadId]` in its CRT and calls through 0 anywhere else.
     */
    private chooseDllBase(preferredBase: number, sizeOfImage: number, dllPath: string): number {
        const registry = this.moduleRegistry!;
        const system = System.getInstance();
        const memory = system.process?.memory;
        const addressSpace = system.process?.addressSpace;
        if (memory && addressSpace && preferredBase) {
            // Mappings unloaded images left behind must not block a placement: the
            // preferred base is tested with a SPAN check (findBlockingRegion), so a stale
            // record anywhere inside the image would otherwise force a needless rebase.
            const dropped = this.dropStaleImageRegions(addressSpace, preferredBase, sizeOfImage, dllPath);
            if (!memory.canPlaceImageAt(preferredBase, sizeOfImage)) {
                // Nothing will be mapped over them, and their VAs would otherwise fall back
                // to the ROM layout bucket's read-only perms — a pointer into a freed DLL's
                // data would start failing a write validation it used to pass.
                for (const r of dropped) {
                    // New record IDs, same allocation identity/protection metadata.
                    const { id: _id, ...entry } = r;
                    addressSpace.registerRegion(entry);
                }
            } else {
                Logger.log(LogCategory.SYSTEM,
                    `[PE] ${dllPath}: mapped at its preferred base 0x${preferredBase.toString(16)} ` +
                    `(size=0x${sizeOfImage.toString(16)}, no relocation)`);
                return preferredBase;
            }
        }
        return registry.allocateBase(sizeOfImage, dllPath);
    }

    /**
     * Apply base relocations to a PE loaded at a different address than its preferred ImageBase.
     * Without this, all absolute addresses in the DLL's code/data are wrong when loaded
     * at a non-preferred base, causing crashes (bad jumps, wrong global accesses, etc.).
     */
    private applyRelocations(
        peData: Uint8Array,
        baseAddress: number
    ): void {
        const peView = new DataView(peData.buffer, peData.byteOffset, peData.byteLength);
        const e_lfanew = peView.getUint32(0x3C, true);
        const optHeaderPtr = e_lfanew + 24;

        // Read preferred ImageBase
        const preferredBase = peView.getUint32(optHeaderPtr + 28, true);
        const delta = (baseAddress - preferredBase) | 0; // signed 32-bit delta

        if (delta === 0) {
            Logger.verbose(LogCategory.SYSTEM,
                `[PE] No relocation needed (loaded at preferred base 0x${preferredBase.toString(16)})`);
            return;
        }

        // Base Relocation Table is DataDirectory[5] (offset 136 from optional header)
        const relocDirRVA = peView.getUint32(optHeaderPtr + 136, true);
        const relocDirSize = peView.getUint32(optHeaderPtr + 140, true);

        if (relocDirRVA === 0 || relocDirSize === 0) {
            Logger.warn(LogCategory.SYSTEM,
                `[PE] DLL has no relocation table but loaded at non-preferred base! ` +
                `Preferred=0x${preferredBase.toString(16)}, Actual=0x${baseAddress.toString(16)}, Delta=0x${(delta >>> 0).toString(16)}`);
            return;
        }

        const { applied, duplicates } = applyBaseRelocations(this.memory, baseAddress, relocDirRVA, relocDirSize, delta);
        if (duplicates > 0) {
            Logger.warn(LogCategory.SYSTEM,
                `[PE] Relocation table names ${duplicates} location(s) more than once; each is fixed up once`);
        }
        Logger.log(LogCategory.SYSTEM,
            `[PE] Applied ${applied} relocations (delta=0x${(delta >>> 0).toString(16)}, ` +
            `preferred=0x${preferredBase.toString(16)} -> actual=0x${baseAddress.toString(16)})`);
    }

    /**
     * Process the PE TLS directory (IMAGE_DATA_DIRECTORY[9]).
     * Sets up implicit TLS (__declspec(thread)) for the module:
     * - Allocates a TLS index
     * - Writes the index to AddressOfIndex in guest memory
     * - Copies TLS template data into a per-thread allocation
     * - Stores the data pointer in the current thread's TLS array (FS:[0x2C])
     * - Registers the entry so new threads get TLS data too
     */
    private processTlsDirectory(
        peView: DataView,
        optHeaderPtr: number,
        baseAddress: number,
        moduleName: string
    ): void {
        // TLS directory is DataDirectory[9] at optional header offset 96 + 9*8 = 168
        const tlsDirRVA = peView.getUint32(optHeaderPtr + 168, true);
        const tlsDirSize = peView.getUint32(optHeaderPtr + 172, true);

        if (tlsDirRVA === 0 || tlsDirSize === 0) return;

        // Read IMAGE_TLS_DIRECTORY from GUEST MEMORY (after relocations applied)
        const mem = this.memory;
        const memView = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const tlsDirAddr = baseAddress + tlsDirRVA;

        const startOfRawData = memView.getUint32(tlsDirAddr, true);
        const endOfRawData = memView.getUint32(tlsDirAddr + 4, true);
        const addressOfIndex = memView.getUint32(tlsDirAddr + 8, true);
        const addressOfCallbacks = memView.getUint32(tlsDirAddr + 12, true);
        const sizeOfZeroFill = memView.getUint32(tlsDirAddr + 16, true);

        const templateSize = endOfRawData > startOfRawData ? endOfRawData - startOfRawData : 0;
        const totalTlsSize = templateSize + sizeOfZeroFill;

        if (totalTlsSize === 0) {
            Logger.log(LogCategory.SYSTEM,
                `[PE] TLS directory in "${moduleName}": empty (0 bytes), skipping`);
            return;
        }

        Logger.log(LogCategory.SYSTEM,
            `[PE] TLS directory in "${moduleName}": template=0x${startOfRawData.toString(16)}-0x${endOfRawData.toString(16)} ` +
            `(${templateSize}+${sizeOfZeroFill} bytes), index@0x${addressOfIndex.toString(16)}, callbacks@0x${addressOfCallbacks.toString(16)}`);

        // An implicit-TLS index, disjoint from every index TlsAlloc/TlsSetValue can reach.
        const system = System.getInstance();
        const scheduler = system.scheduler;
        const tlsIndex = scheduler.implicitTlsAlloc();

        if (tlsIndex === 0xFFFFFFFF) {
            Logger.error(LogCategory.SYSTEM, `[PE] TLS: Failed to allocate index for "${moduleName}" (all slots full)`);
            return;
        }

        // Write TLS index to AddressOfIndex in guest memory
        memView.setUint32(addressOfIndex, tlsIndex, true);

        // Register the entry so threads created LATER get their copy...
        const entry = {
            tlsIndex,
            templateStart: startOfRawData,
            templateSize,
            zeroFillSize: sizeOfZeroFill,
            moduleName,
        };
        system.implicitTlsEntries.push(entry);
        // ...and give the threads that already exist theirs now, as Windows' loader does.
        // A LoadLibrary'd module (any mod/plugin DLL) always arrives after its threads.
        scheduler.initImplicitTlsEntryForExistingThreads(entry);

        Logger.log(LogCategory.SYSTEM,
            `[PE] TLS: "${moduleName}" index=${tlsIndex} template=0x${startOfRawData.toString(16)} (${totalTlsSize} bytes) ` +
            `index@0x${addressOfIndex.toString(16)}=${tlsIndex}`);
    }

    /**
     * Parse PE Export Directory to get exports
     */
    parseExportTable(peData: Uint8Array, baseAddress: number): {
        exports: Map<string, number>;
        ordinals: Map<number, number>;
    } {
        const exports = new Map<string, number>();
        const ordinals = new Map<number, number>();

        const peView = new DataView(peData.buffer, peData.byteOffset, peData.byteLength);
        const e_lfanew = peView.getUint32(0x3C, true);
        const optHeaderPtr = e_lfanew + 24;

        // Export Directory is at DataDirectory[0] (offset 96 from optional header start)
        const exportDirRVA = peView.getUint32(optHeaderPtr + 96, true);
        const exportDirSize = peView.getUint32(optHeaderPtr + 100, true);

        if (exportDirRVA === 0) {
            return { exports, ordinals };
        }

        // Read from PE data, not memory (since we're parsing before loading is complete)
        // Need to convert RVA to file offset
        const exportDirOffset = this.rvaToFileOffset(peData, exportDirRVA);
        if (exportDirOffset === null) {
            Logger.warn(LogCategory.SYSTEM, `[PE] Could not convert export dir RVA 0x${exportDirRVA.toString(16)} to file offset`);
            return { exports, ordinals };
        }

        // Export Directory structure
        const numberOfFunctions = peView.getUint32(exportDirOffset + 20, true);
        const numberOfNames = peView.getUint32(exportDirOffset + 24, true);
        const addressOfFunctionsRVA = peView.getUint32(exportDirOffset + 28, true);
        const addressOfNamesRVA = peView.getUint32(exportDirOffset + 32, true);
        const addressOfNameOrdinalsRVA = peView.getUint32(exportDirOffset + 36, true);
        const ordinalBase = peView.getUint32(exportDirOffset + 16, true);

        const functionsOffset = this.rvaToFileOffset(peData, addressOfFunctionsRVA);
        const namesOffset = this.rvaToFileOffset(peData, addressOfNamesRVA);
        const nameOrdinalsOffset = this.rvaToFileOffset(peData, addressOfNameOrdinalsRVA);

        if (functionsOffset === null) {
            return { exports, ordinals };
        }

        // Parse function addresses (by ordinal)
        for (let i = 0; i < numberOfFunctions; i++) {
            const funcRVA = peView.getUint32(functionsOffset + i * 4, true);
            if (funcRVA !== 0) {
                // Check if this is a forwarder (RVA points within export directory)
                if (funcRVA >= exportDirRVA && funcRVA < exportDirRVA + exportDirSize) {
                    // Forwarder - skip for now (would need to resolve the forwarded function)
                    continue;
                }
                const absoluteAddr = baseAddress + funcRVA;
                const ordinal = ordinalBase + i;
                ordinals.set(ordinal, absoluteAddr);
            }
        }

        // Parse named exports
        if (namesOffset !== null && nameOrdinalsOffset !== null) {
            for (let i = 0; i < numberOfNames; i++) {
                const nameRVA = peView.getUint32(namesOffset + i * 4, true);
                const ordinalIndex = peView.getUint16(nameOrdinalsOffset + i * 2, true);

                const nameOffset = this.rvaToFileOffset(peData, nameRVA);
                if (nameOffset === null) continue;

                const name = readPeSymbolName(peData, nameOffset);
                if (!name) continue;

                // Get function address
                const funcRVA = peView.getUint32(functionsOffset + ordinalIndex * 4, true);
                if (funcRVA !== 0) {
                    // Skip forwarders
                    if (funcRVA >= exportDirRVA && funcRVA < exportDirRVA + exportDirSize) {
                        continue;
                    }
                    const absoluteAddr = baseAddress + funcRVA;
                    exports.set(name.toLowerCase(), absoluteAddr);
                }
            }
        }

        return { exports, ordinals };
    }

    /**
     * Convert RVA to file offset using section headers
     */
    private rvaToFileOffset(peData: Uint8Array, rva: number): number | null {
        const peView = new DataView(peData.buffer, peData.byteOffset, peData.byteLength);
        const e_lfanew = peView.getUint32(0x3C, true);
        const numberOfSections = peView.getUint16(e_lfanew + 6, true);
        const sizeOfOptionalHeader = peView.getUint16(e_lfanew + 20, true);
        const sectionHeaderPtr = e_lfanew + 24 + sizeOfOptionalHeader;

        for (let i = 0; i < numberOfSections; i++) {
            const ptr = sectionHeaderPtr + (i * 40);
            const virtualAddress = peView.getUint32(ptr + 12, true);
            const virtualSize = peView.getUint32(ptr + 8, true);
            const rawDataPtr = peView.getUint32(ptr + 20, true);
            const rawDataSize = peView.getUint32(ptr + 16, true);

            // Use the larger of virtualSize and rawDataSize for section bounds
            const sectionSize = Math.max(virtualSize, rawDataSize);

            if (rva >= virtualAddress && rva < virtualAddress + sectionSize) {
                return rawDataPtr + (rva - virtualAddress);
            }
        }

        // RVA might be in headers (before first section)
        const sizeOfHeaders = peView.getUint32(e_lfanew + 24 + 60, true);
        if (rva < sizeOfHeaders) {
            return rva;
        }

        return null;
    }

    /** Side-by-side DLLs of one image, bound before its imports are. */
    private async bindManifest(manifestXml: string | null | undefined, imagePath: string): Promise<void> {
        if (!manifestXml || !this.vfs) return;
        const imageDir = imagePath.slice(0, imagePath.lastIndexOf('\\') + 1);
        await this.sideBySide.installLooseRuntimes(manifestXml, imageDir, this.vfs);
        this.sideBySide.add(manifestXml, imageDir, this.vfs);
    }

    /** Every DLL of the installed assembly a bound manifest names. */
    async sideBySideFiles(asm: AssemblyIdentity): Promise<Array<{ name: string; path: string }>> {
        return this.vfs ? this.sideBySide.installedFiles(asm, this.vfs) : [];
    }

    /** The shipped file a manifest redirects this DLL name to, or null. */
    sideBySidePath(dllFileName: string): string | null {
        return this.sideBySide.find(dllFileName);
    }

    /**
     * Find DLL path in VFS (case-insensitive search)
     * Search order: 1. The side-by-side assembly a manifest names, 2. Application directory (same as EXE),
     * 3. C:\ root, 4. Windows system directories
     */
    /** VFS path of a DLL by the Windows search order, or null. Public because HLE
     *  modules that shadow a shipped DLL still need the file (e.g. to read its
     *  version resource and match that build's ABI). */
    findDllPath(dllName: string, loadFlags = 0, searchDirectories?: readonly string[]): string | null {
        if (!this.vfs) return null;

        const dllNameLower = dllName.toLowerCase();
        // Only append .dll if the name has no extension at all (e.g. "kernel32" → "kernel32.dll").
        // Preserve non-.dll extensions like .lng, .drv, etc. — Windows LoadLibrary handles any extension.
        // A numeric-only suffix is a version, not an extension: callers key modules by the
        // name with ".dll" stripped, so "lua5.1.dll" arrives here as "lua5.1".
        const hasExtension = /\.\w*[a-z_]\w*$/.test(dllNameLower);
        const dllFileName = hasExtension ? dllNameLower : `${dllNameLower}.dll`;

        // Handle explicitly absolute inputs only (e.g. "C:\foo.dll" or "\foo.dll").
        // Do not call resolvePath() before this check: it would turn relative names
        // like "window.dll" into absolute paths and skip EXE-directory search.
        const normalizedInput = dllName.trim().replace(/\//g, "\\");
        const isAbsoluteInput = /^[A-Za-z]:\\/.test(normalizedInput) || normalizedInput.startsWith("\\");
        if (isAbsoluteInput) {
            const candidateInput = /\.\w*[a-z_]\w*$/i.test(normalizedInput)
                ? normalizedInput
                : `${normalizedInput}.dll`;
            const candidatePath = this.vfs.resolvePath(candidateInput);

            const found = this.statDllFile(candidatePath);
            if (found) {
                Logger.log(LogCategory.SYSTEM,
                    `[PE] findDllPath("${dllName}"): found at absolute path ${found}`);
                return found;
            }

            Logger.verbose(LogCategory.SYSTEM,
                `[PE] findDllPath("${dllName}"): absolute path ${candidatePath} not found`);
            return null;
        }

        const assemblyFile = this.sideBySide.find(dllFileName);
        if (assemblyFile) {
            Logger.log(LogCategory.SYSTEM, `[PE] findDllPath("${dllName}"): side-by-side ${assemblyFile}`);
            return assemblyFile;
        }

        const searchPaths = (searchDirectories ?? this.getDllSearchDirectories(loadFlags))
            .map((dir) => `${dir}${dllFileName}`);

        Logger.verbose(LogCategory.SYSTEM, `[PE] findDllPath("${dllName}"): searching in ${searchPaths.join(', ')}`);

        for (const path of searchPaths) {
            const found = this.statDllFile(path);
            if (found) {
                Logger.log(LogCategory.SYSTEM, `[PE] findDllPath("${dllName}"): found at ${found}`);
                return found;
            }
        }

        Logger.verbose(LogCategory.SYSTEM, `[PE] findDllPath("${dllName}"): NOT FOUND`);
        return null;
    }

    private getDllSearchDirectories(loadFlags = 0, loadDir?: string): string[] {
        const exePath = System.getInstance().executablePath;
        const lastSlash = exePath.lastIndexOf('\\');
        const appDir = lastSlash > 2 ? exePath.slice(0, lastSlash + 1) : 'C:\\';
        return dllSearchDirectories({ appDir, currentDir: this.vfs?.currentDir ?? 'C:\\', loadFlags, loadDir });
    }

    /**
     * One search-path probe: the stored file's real path (original case), or null.
     *
     * statEntry is an O(1) index lookup that also sees the OPFS overlay leg, so it
     * subsumes both hasRomFile and the case-insensitive directory listings this used
     * to fall back on — a runtime-created DLL is now found, and a MISS no longer costs
     * a full scan of the ROM index. That scan ran up to three times per failed probe
     * (app dir, current dir, and C:\ unconditionally), and a title that polls for an
     * absent DLL every frame (SDL2 re-probing hid.dll) paid it every frame.
     */
    private statDllFile(path: string): string | null {
        const entry = this.vfs?.statEntry(path);
        return entry?.kind === 'file' ? entry.path : null;
    }

    /** The file image of a DLL the bundle ships, also when an HLE module answers for it. */
    async readShippedDll(dllName: string, searchDirectories?: readonly string[]): Promise<{ path: string; image: Uint8Array } | null> {
        const path = this.findDllPath(dllName, 0, searchDirectories);
        const handle = path ? await this.vfs?.open(path, 0x80000000, 3) : null;
        if (!this.vfs || !path || !handle) return null;
        return { path, image: await this.vfs.read(handle, this.vfs.getFileSize(path)) };
    }

    /**
     * Ordinal-only imports of a thunked module take the export name of the DLL the bundle
     * ships: ordinals differ between builds of the same DLL, so only that build's export
     * directory says which function an ordinal is. Without a shipped DLL nothing changes.
     */
    private async nameOrdinalImportsFromShippedDll(dllNameRaw: string,
        functions: Array<{ name?: string; ordinal?: number }>, searchDirectories: readonly string[]): Promise<void> {
        if (!this.vfs || !functions.some(f => f.name === undefined && f.ordinal !== undefined)) return;
        const moduleName = resolveThunkedDllAlias(dllNameRaw);
        if (!this.apiRegistry.hasModule(moduleName)) return;
        let directory = shippedExportNames.get(moduleName);
        if (!directory) {
            const shipped = await this.readShippedDll(dllNameRaw.toLowerCase(), searchDirectories);
            const parsed = shipped && readExportNameDirectory(shipped.image);
            if (!parsed) return;
            directory = parsed;
            shippedExportNames.set(moduleName, directory);
            Logger.log(LogCategory.SYSTEM, `[PE] ${shipped.path}: ${directory.names.size} named exports ` +
                `(timestamp 0x${directory.timeDateStamp.toString(16)}) resolve ordinal imports of ${moduleName}`);
        }
        const named = nameOrdinalImports(functions, directory,
            (name) => this.apiRegistry.hasExportedFunction(moduleName, name));
        for (const { ordinal, name } of named) {
            Logger.log(LogCategory.SYSTEM, `[PE] ${dllNameRaw} ordinal ${ordinal} -> ${name} (shipped export directory)`);
        }
    }

    /** What resolveImportBinding needs from the loader, bound to one search order. */
    private importBindingDeps(searchDirectories: readonly string[], quiet = false): ImportBindingDeps {
        return {
            hasThunkedModule: (n) => this.apiRegistry.hasModule(n) && !isWithheldDll(n),
            findDllPath: (n) => this.findDllPath(n, 0, searchDirectories),
            setting: (raw) => EmulatorConfig.getInstance().dllSetting(raw),
            loadsMods: (raw) => this.isModLoader(raw),
            isInRoot: () => this.isProgramInRoot(),
            isLoaded: (raw) => !!this.moduleRegistry?.getByName(/\.[^.\\/]*$/.test(raw) ? raw : `${raw}.dll`),
            isUnderSystemDirectory: (p) => isUnderSystemDirectory(normalizeDllPathToken(p)),
            exportFacts: (thunked, f) => f.name !== undefined
                ? {
                    callingConvention: this.apiRegistry.getCallingConvention(thunked, f.name),
                    argCount: this.apiRegistry.getArgCount(thunked, f.name),
                    stackCleanupBytes: this.apiRegistry.getStackCleanupBytes(thunked, f.name),
                    isDataExport: this.thunkGenerator.getDataExportAddress(thunked, f.name) !== undefined,
                }
                : { argCount: f.ordinal !== undefined ? this.apiRegistry.getArgCountByOrdinal(thunked, f.ordinal) : undefined },
            log: quiet ? () => {} : (m) => Logger.log(LogCategory.SYSTEM, m),
            warn: quiet ? () => {} : (m) => Logger.warn(LogCategory.SYSTEM, m),
        };
    }

    /** The DLLs of the program that load mods, by the name of the Windows DLL whose place they take. */
    private modLoaders: ReadonlySet<string> = new Set();

    /** Is the folder of the program the root of a drive? */
    isProgramInRoot(): boolean {
        return /^[a-z]:\\?$/i.test(this.vfs?.programDir ?? "");
    }

    isModLoader(dllName: string): boolean {
        return this.modLoaders.has(normalizeDllBaseName(dllName));
    }

    /** Reads the files, which the binding of an import or a LoadLibrary cannot wait for. */
    private async findModLoaders(): Promise<void> {
        const found = new Set<string>();
        this.modLoaders = found;
        if (!this.vfs) return;
        for (const name of WRAPPED_DLLS) {
            const path = this.findDllPath(name, 0, this.getDllSearchDirectories());
            if (path === null || isUnderSystemDirectory(normalizeDllPathToken(path))) continue;
            try {
                const handle = await this.vfs.open(path, 0x80000000, 3);
                if (!handle) continue;
                const image = await this.vfs.read(handle, this.vfs.getFileSize(path));
                const description = readPeVersionString(image, "FileDescription");
                const mods = loadsMods(description, readPeVersionString(image, "ProductName"));
                if (mods) found.add(name);
                Logger.log(LogCategory.SYSTEM, `[PE] ${path} (${description ?? "no description"}) ${mods ? "loads mods" : "takes the place of a Windows DLL"}`);
            } catch (e) {
                Logger.warn(LogCategory.SYSTEM, `[PE] ${path} cannot be read: ${e}`);
            }
        }
    }

    /**
     * C runtime names a bundle may ship. Without any of them on disk there is nothing to
     * choose between, and the walk (which reads every statically linked DLL) is skipped.
     */
    private static readonly SHIPPED_CRT_PROBES = [
        'msvcrt', 'msvcrtd', 'msvcr70', 'msvcr71', 'msvcr80', 'msvcr90', 'msvcr100', 'msvcr110', 'msvcr120',
        'msvcp60', 'msvcp70', 'msvcp71', 'msvcp80', 'msvcp90', 'msvcp100', 'msvcp110', 'msvcp120',
        'ucrtbase', 'vcruntime140',
    ];

    /**
     * Decide, once per process, whether each CRT the images import binds to HLE or to the
     * shipped DLL (crt-binding.ts). Walks the EXE and the real DLLs it links, transitively,
     * reading them from the VFS; the per-import walk in processImports then follows it.
     */
    private async planProcessCrtBinding(exeName: string, exeData: Uint8Array): Promise<void> {
        processCrtBinding.reset();
        const mode = EmulatorConfig.getInstance().crtBinding;
        processCrtBinding.mode = mode;
        // A/B: dbgFlag('__perModuleCrt', true) BEFORE loading a game restores the old
        // per-module rule (and with it the mixed bindings) to compare against.
        if ((globalThis as { __perModuleCrt?: boolean }).__perModuleCrt) {
            processCrtBinding.disable();
            Logger.warn(LogCategory.SYSTEM, `[PE] Process CRT binding OFF (__perModuleCrt): binding per module`);
            return;
        }
        if (!this.vfs) return;
        const searchDirectories = this.getDllSearchDirectories();
        if (!PELoader.SHIPPED_CRT_PROBES.some(n => this.findDllPath(n, 0, searchDirectories) !== null)) {
            Logger.log(LogCategory.SYSTEM, `[PE] Process CRT binding: ${exeName} — no shipped C runtime in ` +
                `${searchDirectories.join(' ')}; nothing to choose between`);
            return;
        }

        const deps = this.importBindingDeps(searchDirectories, true);
        const importsOf = async (image: Uint8Array): Promise<CrtScanImport[]> => {
            const out: CrtScanImport[] = [];
            for (const d of parsePeImports(image).dlls) {
                const functions: ImportFn[] = d.entries.map(e =>
                    e.name !== undefined ? { name: e.name } : { ordinal: e.ordinal });
                await this.nameOrdinalImportsFromShippedDll(d.dll, functions, searchDirectories);
                out.push({ dll: d.dll, functions });
            }
            return out;
        };
        try {
            const { choices, importers } = await planProcessCrt(exeName.toLowerCase(), await importsOf(exeData), mode, {
                readImports: async (raw) => {
                    const path = this.findDllPath(normalizeDllBaseName(raw), 0, searchDirectories);
                    if (!path || !this.vfs) return null;
                    const handle = await this.vfs.open(path, 0x80000000, 3);
                    if (!handle) return null;
                    const image = await this.vfs.read(handle, this.vfs.getFileSize(path));
                    return image.length > 0 ? importsOf(image) : null;
                },
                bindAlone: (raw, functions) => resolveImportBinding(raw, functions, deps),
                uncovered: (raw, functions) => uncoveredHleImports(raw, functions, deps),
                shipped: (raw) => this.findDllPath(normalizeDllBaseName(raw), 0, searchDirectories) !== null,
                log: (m) => Logger.log(LogCategory.SYSTEM, m),
                warn: (m) => Logger.warn(LogCategory.SYSTEM, m),
            });
            processCrtBinding.adoptPlan(mode, choices, importers);
        } catch (e) {
            // The per-module rule still binds every import; only the one-CRT guarantee is lost.
            Logger.warn(LogCategory.SYSTEM, `[PE] Process CRT binding walk failed, binding per module: ${e}`);
        }
    }

    private async processImports(baseAddress: number, importDirRVA: number, sizeOfImage: number,
        searchDirectories: readonly string[] = this.getDllSearchDirectories()): Promise<void> {
        let descriptorAddr = baseAddress + importDirRVA;
        const allDependencies: Array<{
            dllName: string;
            dllNameRaw: string;
            functions: Array<{ name?: string; ordinal?: number }>;
            isThunked: boolean;
            isRealDll: boolean;
        }> = [];

        Logger.log(LogCategory.SYSTEM, `[PE] Starting import table processing...`);

        while (true) {
            const nameRVA = this.view.getUint32(descriptorAddr + 12, true);
            if (nameRVA === 0) break;

            const dllNameRaw = this.readString(baseAddress + nameRVA);

            const iltRVA = this.view.getUint32(descriptorAddr, true); // Import Lookup Table
            const iatRVA = this.view.getUint32(descriptorAddr + 16, true); // Import Address Table

            const functions = this.parseImportTable(baseAddress, iltRVA || iatRVA, sizeOfImage);
            await this.nameOrdinalImportsFromShippedDll(dllNameRaw, functions, searchDirectories);

            const { dllName, aliasTarget, isThunked, why } = resolveImportBinding(dllNameRaw, functions, {
                ...this.importBindingDeps(searchDirectories),
                processCrtChoice: (raw) => processCrtBinding.choiceFor(raw),
            });
            if (this.apiRegistry.hasModule(resolveThunkedDllAlias(dllNameRaw))) dllChoices.note(dllNameRaw, isThunked ? 'ours' : 'own', why);
            const crtChoice = processCrtBinding.choiceFor(dllNameRaw);
            if (crtChoice !== undefined &&
                resolveImportBinding(dllNameRaw, functions, this.importBindingDeps(searchDirectories, true)).isThunked !== isThunked) {
                const image = this.moduleRegistry?.getModuleContainingAddress(baseAddress)?.name ?? `0x${baseAddress.toString(16)}`;
                processCrtBinding.noteOverride(image, dllNameRaw, crtChoice);
            }
            // A CRT name no static image imported: this first binding becomes the process's.
            processCrtBinding.noteLateBinding(dllNameRaw, isThunked);

            if (loadDiagnostics.noteImportBinding(dllNameRaw, isThunked)) {
                Logger.warn(LogCategory.SYSTEM,
                    `[PE] ${dllNameRaw} is now bound ${isThunked ? 'to the HLE module' : 'to the shipped DLL'} here and ` +
                    `${isThunked ? 'to the shipped DLL' : 'to the HLE module'} for an earlier image: two copies of one ` +
                    `library in one process (a CRT's heap, FILE table and locale are not shared between them)`);
            }

            // Log ALL DLLs and their functions
            const importedNames = functions.map(f => this.resolveImportName(dllName, f));
            const thunkedStatus = isThunked ? "THUNKED" : "NOT THUNKED";
            Logger.log(LogCategory.SYSTEM, `[PE] DLL: ${dllNameRaw} (${thunkedStatus}) - ${functions.length} functions`);

            // Log ALL imported function names (no truncation)
            Logger.log(LogCategory.SYSTEM, `[PE]   Functions: ${importedNames.join(", ")}`);

            let isRealDll = false;
            let iatAddr = baseAddress + iatRVA;

            // PRIORITY 1: Thunked APIs (kernel32, user32, ddraw, dsound, etc.)
            // These ALWAYS use our HLE implementations, even if a real DLL exists in VFS
            if (isThunked) {
                // Generate stubs with arg counts and calling conventions
                // For aliased DLLs, some imports may not exist in our registry — use trap stubs for those
                const knownFunctions: typeof functions = [];
                const unknownFunctions = new Set<string>();

                const stubInfos: { name: string, argCount?: number, stackCleanupBytes?: number, callingConvention?: string }[] = [];
                for (const f of functions) {
                    const name = this.resolveImportName(dllName, f);
                    let argCount: number | undefined;
                    let stackCleanupBytes: number | undefined;
                    let callingConvention: string | undefined;

                    if (f.name) {
                        argCount = this.apiRegistry.getArgCount(dllName, f.name);
                        stackCleanupBytes = this.apiRegistry.getStackCleanupBytes(dllName, f.name);
                        callingConvention = this.apiRegistry.getCallingConvention(dllName, f.name);
                    } else if (f.ordinal !== undefined) {
                        argCount = this.apiRegistry.getArgCountByOrdinal(dllName, f.ordinal);
                        stackCleanupBytes = argCount !== undefined ? argCount * 4 : undefined;
                    }

                    // A data export has no arg count to know — generateStubDll points the
                    // IAT straight at the variable. Warning about it names a defect that
                    // isn't there and hides the ones that are.
                    if (argCount === undefined && f.name &&
                        this.thunkGenerator.getDataExportAddress(dllName, f.name) !== undefined) {
                        knownFunctions.push(f);
                        stubInfos.push({ name, argCount, stackCleanupBytes, callingConvention });
                        continue;
                    }

                    if (f.name) callingConvention = bindTimeCallingConvention(dllName, callingConvention, argCount);
                    if (argCount === undefined) {
                        Logger.warn(LogCategory.SYSTEM, `[PE] Unknown arg count for ${dllName}:${name}${aliasTarget ? ` (aliased from ${dllNameRaw})` : ''}`);
                        loadDiagnostics.noteUnknownArgCount(dllName, name, aliasTarget ? dllNameRaw : null);
                        const aliased = aliasTarget !== null;
                        if (aliased || !this.thunkGenerator.canGenerateStub(name, { argCount, stackCleanupBytes, callingConvention })) {
                            if (!trapsUnknownImport(f, aliased)) {
                                throw new Error(`${dllNameRaw} has the variable ${name}, which BottleShip does not provide`);
                            }
                            unknownFunctions.add(name.toLowerCase());
                            continue;
                        }
                    }

                    knownFunctions.push(f);
                    stubInfos.push({ name, argCount, stackCleanupBytes, callingConvention });
                }

                // Binding a DLL's imports is the process LOADING it — the line between the modules
                // it really has and the rest of the eagerly materialized image arena.
                markHleModuleLoaded(dllName);
                const stubDll = this.thunkGenerator.generateStubDll(dllName, stubInfos);

                // One-time inline x86 stub generation for kernel32!HeapAlloc/HeapFree.
                // Happens on first kernel32 import; cached for later DLLs' IAT patching.
                if (dllName === 'kernel32' && !this.heapInlineStubs) {
                    const heapAllocTrap = stubDll.exportTable.get('heapalloc');
                    const heapFreeTrap = stubDll.exportTable.get('heapfree');
                    const hpBase = hypercallDataManager.getHpBase();
                    if (heapAllocTrap && heapFreeTrap && hpBase !== 0) {
                        try {
                            // The inline HeapAlloc stub routes HEAP_ZERO_MEMORY to the
                            // original OUT-trap so Rust handle_heap_alloc can use
                            // zero_block on the shared slab. Register those trap IDs
                            // immediately; dynamic DLL loads can execute import stubs
                            // before the next broad applyPendingRegistrations() pass.
                            const heapAllocTrapStub = this.thunkGenerator.getStubByAddress(heapAllocTrap);
                            const heapFreeTrapStub = this.thunkGenerator.getStubByAddress(heapFreeTrap);
                            if (heapAllocTrapStub) {
                                hypercallDataManager.registerFunction('kernel32', 'HeapAlloc', heapAllocTrapStub.functionId);
                            }
                            if (heapFreeTrapStub) {
                                hypercallDataManager.registerFunction('kernel32', 'HeapFree', heapFreeTrapStub.functionId);
                            }

                            const sys = System.getInstance();
                            const tmm = sys.process?.thunkMemoryManager;
                            const lutAddr = tmm?.getRegions().heapBinLutAddr;
                            const slabCtlAddr = tmm?.getRegions().slabControlAddr;
                            if (tmm && lutAddr && slabCtlAddr) {
                                // Tell the JS slab manager to read/write the SAME guest-RAM
                                // control block the inline stubs use (else stub & JS diverge).
                                hypercallDataManager.setSlabControlAddr(slabCtlAddr);
                                this.heapInlineStubs = writeHeapSlabStubs(tmm.stubAllocator,
                                    this.getMemory, slabCtlAddr, lutAddr, heapAllocTrap, heapFreeTrap);
                                // The free-list pop/push/bump in these stubs are non-atomic RMWs
                                // on shared slab state — mark the stub block non-preemptible so a
                                // 1ms-quantum thread switch can't interleave two threads mid-RMW.
                                sys.scheduler?.registerNonPreemptibleRange(
                                    this.heapInlineStubs.regionBase, this.heapInlineStubs.regionEnd, true);
                            }
                        } catch (e) {
                            Logger.warn(LogCategory.SYSTEM, `[PE] Inline heap stubs unavailable: ${e}`);
                        }
                    }
                }

                // One-time trap-free inline stub for kernel32!GetLocaleInfoW. The MSVC CRT
                // rebuilds lconv on every setlocale(), so a title that switches locale per
                // string compare issues millions of these; the JS fast path already answers
                // them, and what is left to remove is the OUT trap. DEFAULT-ON; set
                // window.__noLocaleStubs=true BEFORE loading a game for the A/B.
                if (dllName === 'kernel32' && !this.localeInlineStubs
                    && !(globalThis as { __noLocaleStubs?: boolean }).__noLocaleStubs) {
                    const glinfoTrap = stubDll.exportTable.get('getlocaleinfow');
                    try {
                        const sys = System.getInstance();
                        const tmm = sys.process?.thunkMemoryManager;
                        if (tmm && glinfoTrap && sys.process?.memory) {
                            // Serialised FROM the JS answer cache, so the two tiers cannot
                            // disagree by construction (locale-data serializeLocaleStubTable).
                            const table = serializeLocaleStubTable();
                            const tableAddr = sys.process.memory.alloc(table.length, 'THUNK_DATA', 'rw');
                            this.memory.set(table, tableAddr);
                            writeLocaleStubDestLimit(this.memory, tableAddr, this.memory.length);
                            this.localeInlineStubs = writeLocaleStubs(
                                tmm.stubAllocator, this.getMemory, tableAddr, glinfoTrap);
                        } else {
                            Logger.warn(LogCategory.SYSTEM,
                                `[PE] Inline locale stub skipped: tmm=${!!tmm} trap=${glinfoTrap ?? 0}`);
                        }
                    } catch (e) {
                        Logger.warn(LogCategory.SYSTEM, `[PE] Inline locale stub unavailable: ${e}`);
                    }
                }

                // One-time trap-free inline stubs for kernel32!MultiByteToWideChar and
                // WideCharToMultiByte. The CRT converts ANSI<->UTF-16 around every
                // locale-aware string operation, so the same titles that storm
                // GetLocaleInfoW storm these; the JS fast paths already answer them, and
                // what is left to remove is the OUT trap. DEFAULT-ON; set
                // window.__noMbwcStubs=true BEFORE loading a game for the A/B.
                if (dllName === 'kernel32' && !this.mbwcInlineStubs && !this.mbwcStubsDeclined
                    && !(globalThis as { __noMbwcStubs?: boolean }).__noMbwcStubs) {
                    const mbToWcTrap = stubDll.exportTable.get('multibytetowidechar');
                    const wcToMbTrap = stubDll.exportTable.get('widechartomultibyte');
                    try {
                        const sys = System.getInstance();
                        const tmm = sys.process?.thunkMemoryManager;
                        if (tmm && mbToWcTrap && wcToMbTrap && sys.process?.memory) {
                            // Serialised FROM the same LUTs locale.ts's fast paths index, so
                            // the two tiers cannot translate a byte differently (codepage-lut).
                            // Built INSIDE the guard: it is a 128KB allocation plus a 65536-entry
                            // fill, and every DLL that imports kernel32 comes back through here.
                            const table = serializeMbwcStubTable(this.memory.length);
                            if (table) {
                                const tableAddr = sys.process.memory.alloc(table.bytes.length, 'THUNK_DATA', 'rw');
                                this.memory.set(table.bytes, tableAddr);
                                writeMbwcStubDestLimit(this.memory, tableAddr, this.memory.length);
                                this.mbwcInlineStubs = writeMbwcStubs(
                                    tmm.stubAllocator, this.getMemory, tableAddr,
                                    table.codePage, table.alsoOem, mbToWcTrap, wcToMbTrap);
                            } else {
                                // A multi-byte ANSI page has no 1:1 table to emit, and that is a
                                // property of the bundle, not of this import — never retry it.
                                this.mbwcStubsDeclined = true;
                                Logger.warn(LogCategory.SYSTEM,
                                    `[PE] Inline mbwc stubs skipped: multi-byte ANSI code page`);
                            }
                        } else {
                            Logger.warn(LogCategory.SYSTEM,
                                `[PE] Inline mbwc stubs skipped: tmm=${!!tmm} traps=${mbToWcTrap ?? 0}/${wcToMbTrap ?? 0}`);
                        }
                    } catch (e) {
                        this.mbwcStubsDeclined = true;
                        Logger.warn(LogCategory.SYSTEM, `[PE] Inline mbwc stubs unavailable: ${e}`);
                    }
                }

                // One-time trap-free TEB accessors (GetLastError/SetLastError, Tls/Fls Get/Set).
                // The CRT's per-thread-data lookup brackets every FlsGetValue/TlsGetValue with
                // GetLastError/SetLastError, thousands of times a frame. DEFAULT-ON; set
                // window.__noTebStubs=true BEFORE loading a game for the A/B.
                if (dllName === 'kernel32' && !this.tebInlineStubs
                    && !(globalThis as { __noTebStubs?: boolean }).__noTebStubs) {
                    try {
                        this.tebInlineStubs = this.emitTebStubs(stubDll.exportTable);
                    } catch (e) {
                        Logger.warn(LogCategory.SYSTEM, `[PE] TEB stubs unavailable: ${e}`);
                    }
                }

                // One-time trap-free critical sections and Interlocked*: engines take them
                // thousands of times a frame, nearly always uncontended. Encode/DecodePointer too,
                // which the CRT calls on every thread. DEFAULT-ON; set
                // window.__noSyncStubs=true BEFORE loading a game for the A/B.
                if (dllName === 'kernel32' && !this.syncInlineStubs
                    && !(globalThis as { __noSyncStubs?: boolean }).__noSyncStubs) {
                    try {
                        this.syncInlineStubs = this.emitSyncStubs(stubDll.exportTable);
                    } catch (e) {
                        Logger.warn(LogCategory.SYSTEM, `[PE] sync stubs unavailable: ${e}`);
                    }
                }

                // NtQueryInformationThread(GetCurrentThread(), ThreadBasicInformation) answered
                // in guest code (ntdll/thread-information). DEFAULT-ON; window.__noNtQitStub=true
                // before loading a game for the A/B.
                if ((dllName === 'kernel32' || dllName === 'ntdll') && !this.threadInfoStubBound
                    && !(globalThis as { __noNtQitStub?: boolean }).__noNtQitStub) {
                    try {
                        this.bindThreadInformationStub();
                    } catch (e) {
                        Logger.warn(LogCategory.SYSTEM, `[PE] NtQueryInformationThread stub unavailable: ${e}`);
                    }
                }

                // One-time inline x86 stub generation for the msvcrt cdecl CRT
                // allocator pair (malloc/operator new + free/operator delete). Rides
                // the same WASM slab arena as the kernel32 heap stubs. Generated on the
                // first CRT module import; reused for later CRT modules' IAT patching.
                if (PELoader.CRT_SLAB_MODULES.has(dllName) && !this.crtInlineStubs) {
                    const mallocTrap = PELoader.CRT_MALLOC_TRAP_KEYS
                        .map(k => stubDll.exportTable.get(k)).find(a => a !== undefined);
                    const freeTrap = PELoader.CRT_FREE_TRAP_KEYS
                        .map(k => stubDll.exportTable.get(k)).find(a => a !== undefined);
                    const hpBase = hypercallDataManager.getHpBase();
                    if (mallocTrap && freeTrap && hpBase !== 0) {
                        try {
                            const sys = System.getInstance();
                            const tmm = sys.process?.thunkMemoryManager;
                            const lutAddr = tmm?.getRegions().heapBinLutAddr;
                            const slabCtlAddr = tmm?.getRegions().slabControlAddr;
                            if (tmm && lutAddr && slabCtlAddr) {
                                hypercallDataManager.setSlabControlAddr(slabCtlAddr);
                                this.crtInlineStubs = writeCrtSlabStubs(tmm.stubAllocator,
                                    this.getMemory, slabCtlAddr, lutAddr, mallocTrap, freeTrap);
                                sys.scheduler?.registerNonPreemptibleRange(
                                    this.crtInlineStubs.regionBase, this.crtInlineStubs.regionEnd, true);
                            } else {
                                Logger.warn(LogCategory.SYSTEM,
                                    `[PE] Inline CRT slab stubs skipped for ${dllName}: tmm=${!!tmm} ` +
                                    `lut=${lutAddr ?? 0} slabCtl=${slabCtlAddr ?? 0}`);
                            }
                        } catch (e) {
                            Logger.warn(LogCategory.SYSTEM, `[PE] Inline CRT slab stubs unavailable: ${e}`);
                        }
                    } else {
                        Logger.warn(LogCategory.SYSTEM,
                            `[PE] Inline CRT slab stubs skipped for ${dllName}: mallocTrap=${mallocTrap ?? 0} ` +
                            `freeTrap=${freeTrap ?? 0} hpBase=${hpBase}`);
                    }
                }

                // One-time inline x86 stubs for msvcrt tolower/toupper (trap-free single LUT
                // lookup — kills the per-char OUT-trap in path-normalization loops). Generated
                // on the first CRT-module import; the LUTs live in msvcrt and track the codepage.
                if (PELoader.CRT_SLAB_MODULES.has(dllName) && !this.caseFoldInlineStubs
                    && !(globalThis as any).__noCaseFoldStub) {
                    try {
                        const sys = System.getInstance();
                        const tmm = sys.process?.thunkMemoryManager;
                        const msvcrt = sys.process?.getModule?.('msvcrt') as
                            { getCaseTableAddrs?: () => { lower: number; upper: number } } | undefined;
                        const tbl = msvcrt?.getCaseTableAddrs?.();
                        if (tmm && tbl && tbl.lower && tbl.upper) {
                            this.caseFoldInlineStubs = writeCaseFoldStubs(tmm.stubAllocator, this.getMemory, tbl.lower, tbl.upper);
                        } else {
                            Logger.warn(LogCategory.SYSTEM,
                                `[PE] case-fold stubs skipped for ${dllName}: tmm=${!!tmm} msvcrt=${!!msvcrt} ` +
                                `getCaseTableAddrs=${typeof msvcrt?.getCaseTableAddrs} tbl=${JSON.stringify(tbl)}`);
                        }
                    } catch (e) {
                        Logger.warn(LogCategory.SYSTEM, `[PE] Inline case-fold stubs unavailable: ${e}`);
                    }
                }

                // One-time guest x86 for the per-character CRT calls (is*, abs, strspn and its kin).
                // DEFAULT-ON; set window.__noCrtCharStubs=true BEFORE loading a game for an A/B.
                if (PELoader.CRT_SLAB_MODULES.has(dllName) && !this.charInlineStubs
                    && !(globalThis as { __noCrtCharStubs?: boolean }).__noCrtCharStubs) {
                    const process = System.getInstance().process;
                    const msvcrt = process?.getModule?.('msvcrt') as { getCharStubAddresses?: () => Parameters<typeof writeCrtCharStubs>[2] } | undefined;
                    const addresses = msvcrt?.getCharStubAddresses?.();
                    if (process?.thunkMemoryManager && addresses) {
                        this.charInlineStubs = writeCrtCharStubs(process.thunkMemoryManager.stubAllocator, this.getMemory, addresses);
                    } else {
                        Logger.warn(LogCategory.SYSTEM, `[PE] CRT character stubs skipped for ${dllName}`);
                    }
                }

                // One-time native x86 micro-thunks for the pure-compute CRT math imports.
                // DEFAULT-ON; set window.__noCrtMathStubs=true BEFORE loading a game to force
                // the OUT-trap/hypercall path back on for an A/B. Global toggle, not a per-game
                // branch; binding happens here at load, so a later toggle affects later loads.
                if (PELoader.CRT_MATH_MODULES.has(dllName) && !this.mathInlineStubs
                    && !(globalThis as { __noCrtMathStubs?: boolean }).__noCrtMathStubs) {
                    try {
                        const sys = System.getInstance();
                        const tmm = sys.process?.thunkMemoryManager;
                        if (tmm) {
                            this.mathInlineStubs = writeCrtMathStubs(tmm.stubAllocator, this.getMemory);
                        } else {
                            Logger.warn(LogCategory.SYSTEM,
                                `[PE] CRT math micro-thunks skipped for ${dllName}: no thunkMemoryManager`);
                        }
                    } catch (e) {
                        Logger.warn(LogCategory.SYSTEM, `[PE] CRT math micro-thunks unavailable: ${e}`);
                    }
                }

                // Patch IAT with stub addresses
                const inlinePatched: string[] = [];
                for (const func of functions) {
                    const funcKey = this.resolveImportName(dllName, func).toLowerCase();
                    if (unknownFunctions.has(funcKey)) {
                        const importName = this.resolveImportName(dllName, func);
                        this.view.setUint32(iatAddr, this.thunkGenerator.bindUnboundImport(this.memory, dllName, importName), true);
                        Logger.warn(LogCategory.SYSTEM, `[PE] Trap stub for unknown ${dllName}:${importName}${aliasTarget ? ` (from alias ${dllNameRaw})` : ''}`);
                    } else {
                        // Heap slab fast path: override IAT with inline x86 stub when available.
                        // Inline stub's fallback JMPs to the original OUT-trap stub. HEAP_ZERO
                        // is deliberately routed there for Rust zero_block; uninitialized slab /
                        // dwBytes=0 / >4KB / exhausted cases can still fall through to JS.
                        let stubAddress = stubDll.exportTable.get(funcKey);
                        // Windows binds an import to the export's address inside the
                        // exporting image, and GetProcAddress returns that same address.
                        // Wrappers the games in this era ship (ASI/mod loaders, ddraw and
                        // d3d shims) hook by scanning the IAT for the value GetProcAddress
                        // gave them, so a second address for one export makes them install
                        // nothing at all — silently. hleExportBindingAddress is the single
                        // owner of that one address: the in-image body where the module has
                        // one, a registered data export ahead of it, the arena stub as the
                        // fallback.
                        const bound = hleExportBindingAddress(
                            this.thunkGenerator, dllName, funcKey,
                            !(globalThis as { __noImageIatBinding?: boolean }).__noImageIatBinding);
                        if (bound !== undefined) stubAddress = bound;
                        // The kernel32/CRT heap-slab fast path is DEFAULT-ON. The slab control block
                        // lives in guest RAM so it is reachable from guest code; RMW atomicity vs
                        // thread switch is covered by the non-preemptible stub region.
                        // Set window.__noHeapSlab=true BEFORE loading a game to force it OFF (the JS
                        // process.memory + lookaside path). Global toggle, NOT a per-game branch.
                        const slabOn = !(globalThis as any).__noHeapSlab;
                        let inlineTarget: number | undefined;
                        if (slabOn && dllName === 'kernel32' && this.heapInlineStubs) {
                            if (funcKey === 'heapalloc') inlineTarget = this.heapInlineStubs.heapAllocStub;
                            else if (funcKey === 'heapfree') inlineTarget = this.heapInlineStubs.heapFreeStub;
                        } else if (slabOn && this.crtInlineStubs && PELoader.CRT_SLAB_MODULES.has(dllName)) {
                            if (PELoader.CRT_MALLOC_KEYS.includes(funcKey)) inlineTarget = this.crtInlineStubs.mallocStub;
                            else if (PELoader.CRT_FREE_KEYS.includes(funcKey)) inlineTarget = this.crtInlineStubs.freeStub;
                        }
                        // Trap-free GetLocaleInfoW: answers inside guest code, bails to this
                        // same trap stub for RETURN_NUMBER / unknown type / bad buffer.
                        if (this.localeInlineStubs && dllName === 'kernel32'
                            && funcKey === 'getlocaleinfow'
                            && !(globalThis as { __noLocaleStubs?: boolean }).__noLocaleStubs) {
                            inlineTarget = this.localeInlineStubs.getLocaleInfoWStub;
                        }
                        // Trap-free ANSI<->UTF-16 conversion: answers inside guest code for
                        // the ANSI code page, bails to this same trap stub for any other
                        // page, any flag, a default char, or a buffer it cannot fill.
                        if (this.mbwcInlineStubs && dllName === 'kernel32'
                            && !(globalThis as { __noMbwcStubs?: boolean }).__noMbwcStubs) {
                            if (funcKey === 'multibytetowidechar') inlineTarget = this.mbwcInlineStubs.mbToWcStub;
                            else if (funcKey === 'widechartomultibyte') inlineTarget = this.mbwcInlineStubs.wcToMbStub;
                        }
                        // Trap-free tolower/toupper (any CRT module exporting them).
                        if (this.caseFoldInlineStubs && PELoader.CRT_SLAB_MODULES.has(dllName)) {
                            if (funcKey === 'tolower') inlineTarget = this.caseFoldInlineStubs.tolowerStub;
                            else if (funcKey === 'toupper') inlineTarget = this.caseFoldInlineStubs.toupperStub;
                        }
                        // Per-character CRT calls: answered in guest code.
                        if (this.charInlineStubs && PELoader.CRT_SLAB_MODULES.has(dllName)) {
                            const field = CRT_CHAR_STUB_EXPORTS.get(funcKey);
                            if (field) inlineTarget = this.charInlineStubs[field];
                        }
                        // TEB accessors: answered in guest code through FS.
                        if (this.tebInlineStubs && dllName === 'kernel32'
                            && !(globalThis as { __noTebStubs?: boolean }).__noTebStubs) {
                            const field = TEB_STUB_EXPORTS[funcKey];
                            if (field) inlineTarget = this.tebInlineStubs[field];
                        }
                        // Critical sections, Interlocked*, Encode/DecodePointer and the pseudo handles.
                        if (this.syncInlineStubs && dllName === 'kernel32'
                            && !(globalThis as { __noSyncStubs?: boolean }).__noSyncStubs) {
                            const field = SYNC_STUB_EXPORTS[funcKey];
                            if (field) inlineTarget = this.syncInlineStubs[field];
                        }
                        // Pure-compute math: real x86 in guest memory, no trap at all.
                        if (this.mathInlineStubs && PELoader.CRT_MATH_MODULES.has(dllName)) {
                            const field = PELoader.CRT_MATH_KEYS[funcKey];
                            if (field) inlineTarget = this.mathInlineStubs[field];
                        }
                        // An inline fast path must not become a SECOND address for the export
                        // (see the binding comment above): the export's body inside the image
                        // is patched to JMP there instead, so the IAT still holds the one
                        // address. A module with no image has no such body — bind the stub
                        // directly rather than lose the fast path.
                        if (inlineTarget !== undefined) {
                            stubAddress = redirectHleImageExport(
                                this.thunkGenerator, dllName, funcKey, inlineTarget, bound) ?? inlineTarget;
                            inlinePatched.push(funcKey);
                        }
                        if (stubAddress) {
                            this.view.setUint32(iatAddr, stubAddress, true);
                        } else {
                            Logger.warn(LogCategory.SYSTEM, `[PE] Failed to generate stub for ${dllName}:${this.resolveImportName(dllName, func)}`);
                        }
                    }
                    iatAddr += 4;
                }
                // "Which imports actually became trap-free inline stubs" is otherwise
                // unanswerable from a log, and a silently-missing redirect looks exactly
                // like a slow guest.
                if (inlinePatched.length > 0) {
                    Logger.log(LogCategory.SYSTEM,
                        `[PE] Inline stubs bound for ${dllNameRaw}: ${inlinePatched.join(', ')}`);
                }

                // Load stub code into memory (skip if all stubs were reused)
                if (stubDll.stubCode.length > 0) {
                    this.reserveStubCodeRegion(dllName, stubDll.baseAddress, stubDll.stubCode.length);
                    if (!writeGuestCode(this.memory, stubDll.stubCode, stubDll.baseAddress)) {
                        Logger.error(LogCategory.SYSTEM,
                            `[PE] Stub DLL for ${dllName} at 0x${stubDll.baseAddress.toString(16)} overruns guest memory — ` +
                            `its imports are unbacked and will run into whatever the IAT points at`);
                    } else {
                        Logger.log(LogCategory.SYSTEM, `[PE] Stub DLL for ${dllName} written at 0x${stubDll.baseAddress.toString(16)}, size: ${stubDll.stubCode.length}`);
                    }
                } else {
                    Logger.verbose(LogCategory.SYSTEM, `[PE] All stubs for ${dllName} reused from existing (no new code written)`);
                }
            }
            // PRIORITY 2: Real DLLs from VFS (game-specific DLLs)
            else if (this.vfs && this.moduleRegistry) {
                const isForceStub = PELoader.DLL_FORCE_STUB.has(dllName);

                if (isForceStub) {
                    Logger.warn(LogCategory.SYSTEM,
                        `🔌 [PE] FORCE STUB ${dllNameRaw} - NOT loading natively, creating safe stubs instead`);

                    // Note: Parse @N or MSVC mangled names to get correct stack cleanup!
                    const stubInfos = functions.map(f => {
                        const name = f.name || `ord_${f.ordinal}`;
                        // 1) Try @N suffix (stdcall decoration, e.g. "_BinkSetSoundSystem@8")
                        const atMatch = name.match(/@(\d+)$/);
                        if (atMatch) {
                            const stackCleanupBytes = parseInt(atMatch[1], 10);
                            return { name, argCount: stackCleanupBytes / 4, stackCleanupBytes, callingConvention: 'stdcall' };
                        }
                        // 2) Try MSVC C++ mangled name (thiscall methods like IFC20 exports)
                        const msvcCleanup = PELoader.parseMsvcStackCleanup(name);
                        if (msvcCleanup !== null) {
                            return { name, argCount: msvcCleanup / 4, stackCleanupBytes: msvcCleanup, callingConvention: 'stdcall' };
                        }
                        // 3) Unknown — default to 0 cleanup
                        return { name, argCount: 0, stackCleanupBytes: 0, callingConvention: 'stdcall' };
                    });

                    markHleModuleLoaded(dllName);
                    const stubDll = this.thunkGenerator.generateStubDll(dllName, stubInfos, { absentDll: true });

                    // Patch IAT with stub addresses
                    for (const func of functions) {
                        const stubAddress = stubDll.exportTable.get((func.name || `ord_${func.ordinal}`).toLowerCase());
                        if (stubAddress) {
                            this.view.setUint32(iatAddr, stubAddress, true);
                        }
                        iatAddr += 4;
                    }

                    // Write stub code
                    if (stubDll.stubCode.length > 0
                        && !writeGuestCode(this.memory, stubDll.stubCode, stubDll.baseAddress)) {
                        Logger.error(LogCategory.SYSTEM,
                            `[PE] Safe stubs for ${dllNameRaw} at 0x${stubDll.baseAddress.toString(16)} overrun guest memory`);
                    }

                    Logger.log(LogCategory.SYSTEM,
                        `🔌 [PE] Created ${functions.length} safe stubs for ${dllNameRaw} (native code blocked)`);

                    allDependencies.push({ dllName, dllNameRaw, functions, isThunked: false, isRealDll: false });
                    descriptorAddr += 20;
                    continue; // Skip normal DLL loading
                }

                Logger.warn(LogCategory.SYSTEM, `[PE] Loading real DLL from VFS: "${dllName}" (${functions.length} imports)`);
                const dllModule = await this.loadDll(dllName, true, 0, searchDirectories);

                if (dllModule) {
                    isRealDll = true;

                    // Partial HLE: this real DLL ships a broken CRT (Borland cw3220's stdio
                    // does no file I/O in HLE). Route those exports to VFS-backed thunks while
                    // keeping the rest of the DLL native. Stub addresses override the real
                    // export in the IAT below.
                    let overrideStubs: Map<string, number> | null = null;
                    if (PELoader.DLL_PARTIAL_HLE.has(dllName)) {
                        try {
                            const proc = System.getInstance().process;
                            if (proc) overrideStubs = installCw3220Stdio(proc);
                        } catch (e) {
                            Logger.warn(LogCategory.SYSTEM, `[PE] partial-HLE install failed for ${dllName}: ${e}`);
                        }
                    }

                    // Patch IAT with real export addresses
                    for (const func of functions) {
                        const funcName = func.name?.toLowerCase() || `ord_${func.ordinal}`;
                        if (overrideStubs) {
                            const stubAddr = overrideStubs.get(funcName);
                            if (stubAddr !== undefined) {
                                this.view.setUint32(iatAddr, stubAddr, true);
                                Logger.verbose(LogCategory.SYSTEM,
                                    `[PE] partial-HLE: ${dllName}:${funcName} -> stub 0x${stubAddr.toString(16)}`);
                                iatAddr += 4;
                                continue;
                            }
                        }
                        let exportAddr: number | undefined;

                        if (func.name) {
                            exportAddr = dllModule.exports.get(func.name.toLowerCase());
                        }
                        if (exportAddr === undefined && func.ordinal !== undefined) {
                            exportAddr = dllModule.ordinalExports.get(func.ordinal);
                        }

                        if (exportAddr !== undefined) {
                            this.view.setUint32(iatAddr, exportAddr, true);
                            Logger.verbose(LogCategory.SYSTEM,
                                `[PE] IAT patched: ${dllName}:${funcName} -> 0x${exportAddr.toString(16)}`);
                        } else {
                            Logger.warn(LogCategory.SYSTEM,
                                `[PE] Export not found in real DLL: ${dllName}:${funcName}`);
                            this.view.setUint32(iatAddr, this.thunkGenerator.bindUnboundImport(
                                this.memory, dllName, this.resolveImportName(dllName, func)), true);
                        }
                        iatAddr += 4;
                    }

                    Logger.log(LogCategory.SYSTEM,
                        `[PE] Patched IAT for real DLL "${dllName}" with ${functions.length} imports`);
                } else {
                    // DLL not found in VFS - fall through to stub generation
                    Logger.warn(LogCategory.SYSTEM, `[PE] DLL "${dllName}" not found in VFS, generating stubs`);
                    this.generateStubsForUnknownDll(dllName, functions, iatAddr);
                }
            }
            // PRIORITY 3: Unknown DLL - generate stubs with warnings
            else {
                this.generateStubsForUnknownDll(dllName, functions, iatAddr);
            }

            allDependencies.push({ dllName, dllNameRaw, functions, isThunked, isRealDll });
            descriptorAddr += 20;
        }

        // Summary: List all dependencies and highlight non-thunked ones
        Logger.log(LogCategory.SYSTEM, `[PE] ===== DEPENDENCY SUMMARY =====`);
        Logger.log(LogCategory.SYSTEM, `[PE] Total DLLs: ${allDependencies.length}`);

        const thunkedDlls = allDependencies.filter(d => d.isThunked);
        const realDlls = allDependencies.filter(d => d.isRealDll);
        const nonThunkedDlls = allDependencies.filter(d => !d.isThunked && !d.isRealDll);

        Logger.log(LogCategory.SYSTEM, `[PE] Thunked DLLs: ${thunkedDlls.length} (${thunkedDlls.map(d => d.dllNameRaw).join(", ")})`);

        if (realDlls.length > 0) {
            Logger.log(LogCategory.SYSTEM, `[PE] Real DLLs from VFS: ${realDlls.length} (${realDlls.map(d => d.dllNameRaw).join(", ")})`);
        }

        if (nonThunkedDlls.length > 0) {
            Logger.warn(LogCategory.SYSTEM, `[PE] NON-THUNKED DLLs (${nonThunkedDlls.length}): ${nonThunkedDlls.map(d => d.dllNameRaw).join(", ")}`);
            Logger.warn(LogCategory.SYSTEM, `[PE] These DLLs are NOT intercepted - calls go directly to stubs!`);

            for (const dep of nonThunkedDlls) {
                const criticalFunctions = dep.functions.filter(f => {
                    const name = f.name?.toLowerCase() || '';
                    return name.includes('mem') || name.includes('copy') || name.includes('move') ||
                        name.includes('str') || name.includes('alloc') || name.includes('free');
                });
                if (criticalFunctions.length > 0) {
                    const funcNames = criticalFunctions.map(f => f.name || `ord_${f.ordinal}`).join(", ");
                    Logger.warn(LogCategory.SYSTEM, `[PE]   ${dep.dllNameRaw} critical functions: ${funcNames}`);
                }
            }
        }

        Logger.log(LogCategory.SYSTEM, `[PE] =================================`);

        // Apply any pending registrations now that stubs are created
        const system = System.getInstance();
        if (system.process?.dispatcher) {
            system.process.dispatcher.applyPendingRegistrations();
        }
    }

    /**
     * Generate stub entries for an unknown DLL that couldn't be loaded
     */
    private generateStubsForUnknownDll(
        dllName: string,
        functions: Array<{ name?: string; ordinal?: number }>,
        iatAddr: number
    ): void {
        // Generate stubs with arg counts and calling conventions (if known)
        const stubInfos = functions.map(f => {
            const name = this.resolveImportName(dllName, f);
            let argCount: number | undefined;
            let callingConvention: string | undefined;

            let stackCleanupBytes: number | undefined;

            if (f.name) {
                argCount = this.apiRegistry.getArgCount(dllName, f.name);
                stackCleanupBytes = this.apiRegistry.getStackCleanupBytes(dllName, f.name);
                callingConvention = this.apiRegistry.getCallingConvention(dllName, f.name);
                if (argCount === undefined) {
                    const msvcCleanup = PELoader.parseMsvcStackCleanup(name);
                    if (msvcCleanup !== null) {
                        stackCleanupBytes = msvcCleanup;
                        argCount = msvcCleanup / 4;
                        callingConvention = callingConvention ?? 'stdcall';
                    }
                }
            } else if (f.ordinal !== undefined) {
                argCount = this.apiRegistry.getArgCountByOrdinal(dllName, f.ordinal);
            }

            if (f.name) callingConvention = bindTimeCallingConvention(dllName, callingConvention, argCount);
            if (argCount === undefined) {
                Logger.warn(LogCategory.SYSTEM, `[PE] Unknown arg count for ${dllName}:${name}`);
                loadDiagnostics.noteUnknownArgCount(dllName, name);
            }

            return { name, argCount, stackCleanupBytes, callingConvention };
        });

        markHleModuleLoaded(dllName);
        const trapped = new Set<string>();
        const stubbable = stubInfos.filter(info => {
            if (this.thunkGenerator.canGenerateStub(info.name, info)) return true;
            trapped.add(info.name.toLowerCase());
            return false;
        });
        if (trapped.size) {
            Logger.warn(LogCategory.SYSTEM,
                `[PE] ${dllName}: ${trapped.size} import(s) without a known stack cleanup bound to the trap stub; ` +
                `a call fails there instead of aborting the load`);
        }
        const stubDll = this.thunkGenerator.generateStubDll(dllName, stubbable);

        // Patch IAT
        let addr = iatAddr;
        for (const func of functions) {
            const importName = this.resolveImportName(dllName, func).toLowerCase();
            const stubAddress = stubDll.exportTable.get(importName);
            if (stubAddress) {
                this.view.setUint32(addr, stubAddress, true);
            } else if (trapped.has(importName)) {
                this.view.setUint32(addr, this.thunkGenerator.bindUnboundImport(
                    this.memory, dllName, this.resolveImportName(dllName, func)), true);
            } else {
                Logger.warn(LogCategory.SYSTEM, `[PE] Failed to generate stub for ${dllName}:${this.resolveImportName(dllName, func)}`);
            }
            addr += 4;
        }

        // Load stub code into memory
        this.reserveStubCodeRegion(dllName, stubDll.baseAddress, stubDll.stubCode.length);
        if (!writeGuestCode(this.memory, stubDll.stubCode, stubDll.baseAddress)) {
            Logger.error(LogCategory.SYSTEM,
                `[PE] Stub DLL for ${dllName} at 0x${stubDll.baseAddress.toString(16)} overruns guest memory — ` +
                `its imports are unbacked`);
            return;
        }

        Logger.log(LogCategory.SYSTEM, `[PE] Stub DLL for ${dllName} written at 0x${stubDll.baseAddress.toString(16)}, size: ${stubDll.stubCode.length}`);
    }

    /**
     * Walk an ILT/IAT. Bounded, and each entry is validated as an RVA before it is
     * dereferenced: a PREBOUND table holds resolved ADDRESSES, not name RVAs, so
     * `base + entry + 2` would point outside the image entirely. An entry that cannot be
     * a name RVA is recorded as unnamed rather than used to index memory.
     */
    private parseImportTable(baseAddress: number, tableRVA: number, sizeOfImage: number): Array<{ name?: string, ordinal?: number }> {
        const functions: Array<{ name?: string, ordinal?: number }> = [];
        const imageEnd = Math.min(baseAddress + sizeOfImage, this.memory.length);
        let addr = baseAddress + tableRVA;
        // No real module imports more than this from one DLL; a runaway loop here means the
        // table is not a table.
        const MAX_IMPORTS = 65536;

        for (let i = 0; i < MAX_IMPORTS; i++) {
            if (addr < baseAddress || addr + 4 > imageEnd) break;
            const entry = this.view.getUint32(addr, true);
            if (entry === 0) break;

            if (entry & 0x80000000) {
                functions.push({ ordinal: entry & 0xFFFF });
            } else {
                const name = readPeSymbolName(this.memory, baseAddress + entry + 2, imageEnd);
                // Keep the IAT slot count when a prebound or invalid entry has no name.
                functions.push(name === undefined ? {} : { name });
            }
            addr += 4;
        }
        return functions;
    }

    /**
     * Read a bounded DLL file name from the mapped import descriptors.
     */
    private readString(addr: number, maxLen = 512): string {
        let str = '';
        const limit = Math.min(addr + maxLen, this.memory.length);
        for (let i = addr; i < limit; i++) {
            const b = this.memory[i];
            if (b === 0 || b === undefined) return str;
            str += String.fromCharCode(b);
        }
        return str;
    }

    /**
     * Get module registry (for kernel32 module functions)
     */
    getModuleRegistry(): ModuleRegistry | null {
        return this.moduleRegistry;
    }

    /**
     * Map an absolute address to a PE section and offset info.
     * Used for diagnostics to understand what "0x1302d4b8" actually is.
     */
    public describeAddr(
        moduleBase: number,
        addr: number,
        sections?: import('./module-registry').PESection[]
    ): { section: string, rva: number, inRaw: boolean, inBss: boolean, offset: number } | null {
        if (!sections) return null;

        const rva = (addr - moduleBase) >>> 0;

        for (const sec of sections) {
            // Check if RVA is within section virtual bounds
            if (rva >= sec.virtualAddress && rva < sec.virtualAddress + sec.virtualSize) {
                const offset = rva - sec.virtualAddress;
                const inRaw = offset < sec.rawSize;
                const inBss = !inRaw; // If in virtual range but past raw size, it's BSS (zero-init)
                return { section: sec.name, rva, inRaw, inBss, offset };
            }
        }

        // Check if in headers
        if (rva < 0x1000) { // Assuming first section usually starts at 0x1000
            return { section: 'HEADERS', rva, inRaw: true, inBss: false, offset: rva };
        }

        return null;
    }

}
