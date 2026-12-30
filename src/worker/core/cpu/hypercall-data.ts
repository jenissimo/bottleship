/**
 * HypercallDataManager — manages the shared HYPERCALL_PAGE data between
 * JS and WASM for fast in-WASM thunk dispatch.
 *
 * Writes time data (tick count, QPC) before each tick, reads back
 * lastError after context switches, and manages the dispatch table.
 */

import { lockGuestStubs, unlockGuestStubs } from '../guest-stub-lock';
import { TimeService } from '../../runtime/time';
import { readRetiredInsns } from './cpu-views';
import { Logger, LogCategory } from '../logger';
import { System } from '../system';
import { EmulatorConfig, isSingleByteCodePage } from '../emulator-config-manager';
import { EMU_MEMORY_SIZE } from './emulator-config';
import { TARGET_INSN_PER_MS, TARGET_MIPS_PER_US } from '../scheduler/timing';
import {
    EVENT_TABLE_SLOTS,
    EVT_VALID,
    EVT_SIGNALED,
    EVT_MANUAL,
    EVT_HAS_WAITERS,
    EVT_PENDING_WAKE,
    OFF_HC_EVENT_TABLE,
    OFF_HC_EVENT_STARVATION_COUNTER,
    OFF_HC_EVENT_STARVATION_LIMIT,
    OFF_HC_MUTEX_MIRROR_PTR,
    OFF_HC_OBJECT_CHANGES,
    OFF_HC_OBJECT_WAITS,
    MUX_VALID,
    MUX_HAS_WAITERS,
    mutexMirrorValuesInRange,
    packMutexMirrorWord,
    unpackMutexMirrorWord,
    eventSlotForKernelHandle,
} from './hypercall-event-mirror';

// Offsets within HYPERCALL_PAGE (must match hypercall.rs)
const OFF_CYCLE_LIMIT = 0x000;
const OFF_HC_ENABLED = 0x008;
const OFF_HC_CALL_COUNT = 0x00C;
const OFF_HC_TICK_COUNT = 0x010;
const OFF_HC_PERF_COUNTER_LO = 0x014;
const OFF_HC_PERF_COUNTER_HI = 0x018;
const OFF_HC_PERF_FREQ_LO = 0x01C;
const OFF_HC_PERF_FREQ_HI = 0x020;
const OFF_HC_LAST_ERROR = 0x024;
const OFF_HC_TEB_BASE = 0x028;
const OFF_HC_INSN_AT_TIME_UPDATE = 0x02C;
const OFF_HC_MIPS_ESTIMATE = 0x030;
const OFF_HC_CURRENT_THREAD_ID = 0x034;
const OFF_HC_LATEST_TIME = 0x038;
const OFF_HC_CLOCK_SETTING = 0x040;
// Per-handler_id accounting written by try_dispatch (must match hypercall.rs).
// 256 slots each, u32, saturating — see getHandlerReport().
const OFF_HC_HANDLER_CALLS = 0x2000;
const OFF_HC_HANDLER_FALLBACKS = 0x2400;
/** 32 slots of (thread handle, suspend count) — see publishThreadSuspendCounts. */
const OFF_HC_THREAD_SUSPEND = 0x2800;
const HC_THREAD_SUSPEND_SLOTS = 32;
const HC_HANDLER_SLOTS = 256;
const OFF_HC_CURSOR_X = 0x080;
const OFF_HC_CURSOR_Y = 0x084;
const OFF_HC_WINDOW_X = 0x088;
const OFF_HC_WINDOW_Y = 0x08C;
const OFF_HC_MSG_QUEUE_FLAG = 0x090;
const OFF_HC_PEEK_STARVATION_COUNTER = 0x094;
const OFF_HC_PEEK_STARVATION_LIMIT = 0x098;
const OFF_HC_HAS_RUNNABLE_PEERS = 0x09C;  // 1 when other threads are READY/RUNNING
const OFF_HC_SLEEP_STARVATION_COUNTER = 0x0A0;
const OFF_HC_SLEEP_STARVATION_LIMIT = 0x0A4;
const OFF_HC_RAND_SEED = 0x0B0;
// Mouse-capture owner (GetCapture). 0 is a LEGITIMATE answer, not an "unpublished"
// sentinel, so the WASM handler cannot fall through on it — the page must therefore be
// authoritative at all times: published at init, on every capture mutation, and on
// buffer-change resync (rewriteState).
const OFF_HC_CAPTURE_HWND = 0x0B4;
/** One byte per TEB TLS-array slot: the scheduler's TlsAlloc set, read by TlsSetValue. */
const OFF_HC_TLS_ALLOCATED = 0x0B8;
const HC_TLS_SLOT_COUNT = 64;
const OFF_HC_DISPATCH_TABLE = 0x100;
const OFF_HC_DISPATCH_TABLE_EXT = 0x4000;
const HC_DISPATCH_LIMIT = 0x10000;
const HC_DISPATCH_EXT_COUNT = HC_DISPATCH_LIMIT - 4096;
const OFF_HC_FLS_ALLOCATED = 0x1100; // 129 bytes, one allocation flag per FLS slot (slot 0 unused)
const OFF_HC_FLS_VALUES = 0x1184;    // 129 * u32 slot values
// EAGL token-dispatch config pointer (handler 132) — must match hypercall.rs.
const OFF_HC_EAGL_TOKEN_CFG_PTR = 0x1C54;
const HC_FLS_SLOT_COUNT = 129;

// Handler IDs (must match hypercall.rs match arms)
const HANDLER_GET_TICK_COUNT = 1;
const HANDLER_GET_TICK_COUNT64 = 2;
const HANDLER_QPC = 3;
const HANDLER_QPF = 4;
const HANDLER_GET_LAST_ERROR = 5;
const HANDLER_SET_LAST_ERROR = 6;
const HANDLER_INTERLOCKED_INC = 7;
const HANDLER_INTERLOCKED_DEC = 8;
const HANDLER_INTERLOCKED_XCHG = 9;
const HANDLER_INTERLOCKED_CMP_XCHG = 10;
const HANDLER_ENTER_CS = 11;
const HANDLER_LEAVE_CS = 12;
const HANDLER_SCREEN_TO_CLIENT = 14;
const HANDLER_GET_CURSOR_POS = 15;
const HANDLER_PEEK_MESSAGE = 16;
// Math/FPU hypercalls (Tier 2)
const HANDLER_FTOL = 17;
const HANDLER_CI_SIN = 18;
const HANDLER_CI_COS = 19;
const HANDLER_CI_TAN = 20;
const HANDLER_CI_SQRT = 21;
const HANDLER_CI_LOG = 22;
const HANDLER_CI_EXP = 23;
const HANDLER_CI_ACOS = 24;
const HANDLER_CI_ASIN = 25;
const HANDLER_CI_LOG10 = 26;
const HANDLER_CI_ATAN2 = 27;
const HANDLER_CI_FMOD = 28;
const HANDLER_CI_POW = 29;
const HANDLER_CDECL_SIN = 30;
const HANDLER_CDECL_COS = 31;
const HANDLER_CDECL_TAN = 32;
const HANDLER_CDECL_SQRT = 33;
const HANDLER_CDECL_LOG = 34;
const HANDLER_CDECL_EXP = 35;
const HANDLER_CDECL_ACOS = 36;
const HANDLER_CDECL_ASIN = 37;
const HANDLER_CDECL_LOG10 = 38;
const HANDLER_CDECL_ATAN = 39;
const HANDLER_CDECL_FABS = 40;
const HANDLER_CDECL_ATAN2 = 41;
const HANDLER_CDECL_FMOD = 42;
const HANDLER_CDECL_POW = 43;
const HANDLER_CDECL_CEIL = 44;
const HANDLER_CDECL_FLOOR = 45;
// String/memory hypercalls (Tier 3)
const HANDLER_WCSLEN = 51;
const HANDLER_WCSCPY = 52;
const HANDLER_WCSCAT = 53;
const HANDLER_WCSICMP = 54;
const HANDLER_WCSCHR = 55;
const HANDLER_MEMCPY = 56;
const HANDLER_MEMSET = 57;
const HANDLER_STRLEN = 58;
const HANDLER_STRCMP = 59;
const HANDLER_STRCPY = 60;
const HANDLER_STRICMP = 61;
const HANDLER_MEMCMP = 62;
// Bulk-memory leaves. These have no scalar body in Rust: a residency-guard miss falls
// through to the JS implementation, so they are registered only once the engine reports
// the matching ABI (see BULK_MEMORY_HANDLERS below).
const HANDLER_MEMMOVE = 84;
const HANDLER_MEMCHR = 85;
const HANDLER_TLS_SET_VALUE = 86;
const BULK_MEMORY_HANDLERS = new Set([HANDLER_MEMMOVE, HANDLER_MEMCHR]);
/** Must match `get_bulk_memory_abi()` in vendor/v86/src/rust/cpu/bulk_memory.rs. */
const BULK_MEMORY_ABI = 1;
// Scheduler hypercalls (Tier 4)
const HANDLER_SLEEP = 63;
const HANDLER_TLS_GET_VALUE = 64;
// Additional string/stdlib hypercalls
const HANDLER_RAND = 65;
const HANDLER_WCSSTR = 66;
const HANDLER_WCSNICMP = 67;
const HANDLER_WCSNCPY = 68;
const HANDLER_FLS_GET_VALUE = 69;
// Heap arena hypercalls (Tier 5)
const HANDLER_HEAP_ALLOC = 70;
const HANDLER_HEAP_FREE = 71;
const HANDLER_SET_EVENT = 72;
// Tier 1/3 additions
const HANDLER_GET_CURRENT_THREAD_ID = 73;
const HANDLER_STRNICMP = 74;
const HANDLER_STRSTR = 75;
const HANDLER_ATOI = 76;
const HANDLER_RT_DYNAMIC_CAST = 77;
// Page-probe pointer validation (hypercall.rs handle_is_bad_ptr; one probe serves both ids)
const HANDLER_IS_BAD_READ_PTR = 78;
const HANDLER_IS_BAD_WRITE_PTR = 79;
const HANDLER_RELEASE_MUTEX = 80;
const HANDLER_WAIT_FOR_SINGLE_OBJECT = 81;
const HANDLER_GET_CAPTURE = 82;
const HANDLER_RESUME_THREAD = 83;
// Narrow string leaves of the WWT module
const HANDLER_MBSLEN = 87;
const HANDLER_MBSNBCNT = 88;
const HANDLER_MBSNINC = 89;
const HANDLER_MBSINC = 90;
const HANDLER_STRNCMP = 91;
const HANDLER_STRNCPY = 92;
const HANDLER_STRCHR = 93;
const HANDLER_STRRCHR = 94;
// Numbers in text, and copies that know the size of their buffer
const HANDLER_ATOF = 95;
const HANDLER_STRTOD = 96;
const HANDLER_STRTOL = 97;
const HANDLER_STRTOUL = 98;
const HANDLER_SSCANF = 99;
const HANDLER_ITOA = 100;
const HANDLER_ULTOA = 101;
const HANDLER_STRCPY_S = 102;
const HANDLER_STRCAT_S = 103;
// A binary stream whose bytes are in the buffer of its FILE
const HANDLER_FREAD = 104;
const HANDLER_FSEEK = 105;
const HANDLER_FTELL = 106;
const HANDLER_FGETC = 107;
// printf into a buffer. The V ones take a va_list.
const HANDLER_SPRINTF = 108;
const HANDLER_VSPRINTF = 109;
const HANDLER_SNPRINTF = 110;
const HANDLER_VSNPRINTF = 111;
const HANDLER_SPRINTF_S = 112;
const HANDLER_VSPRINTF_S = 113;
const HANDLER_SNPRINTF_S = 114;
const HANDLER_VSNPRINTF_S = 115;
const HANDLER_SCPRINTF = 116;
const HANDLER_VSCPRINTF = 117;
const HANDLER_MALLOC = 118;
const HANDLER_FREE = 119;
const HANDLER_SWITCH_TO_THREAD = 120;
/** v86 has no arm for these, and would answer such a call with an untouched EAX. */
// @transient(constant handler-id set, never mutated)
const WWT_ONLY_HANDLERS = new Set([
    HANDLER_MBSLEN, HANDLER_MBSNBCNT, HANDLER_MBSNINC, HANDLER_MBSINC,
    HANDLER_STRNCMP, HANDLER_STRNCPY, HANDLER_STRCHR, HANDLER_STRRCHR,
    HANDLER_ATOF, HANDLER_STRTOD, HANDLER_STRTOL, HANDLER_STRTOUL, HANDLER_SSCANF,
    HANDLER_ITOA, HANDLER_ULTOA, HANDLER_STRCPY_S, HANDLER_STRCAT_S,
    HANDLER_FREAD, HANDLER_FSEEK, HANDLER_FTELL, HANDLER_FGETC,
    HANDLER_SPRINTF, HANDLER_VSPRINTF, HANDLER_SNPRINTF, HANDLER_VSNPRINTF, HANDLER_SPRINTF_S, HANDLER_VSPRINTF_S,
    HANDLER_SNPRINTF_S, HANDLER_VSNPRINTF_S, HANDLER_SCPRINTF, HANDLER_VSCPRINTF, HANDLER_MALLOC, HANDLER_FREE,
    HANDLER_SWITCH_TO_THREAD,
]);

// Arena slab control offsets (must match hypercall.rs)
export const OFF_HC_SLAB_BASE = 0x1400;
export const OFF_HC_SLAB_END = 0x1404;
export const OFF_HC_SLAB_BUMP = 0x1408;
const OFF_HC_SLAB_GENERATION = 0x140C;
export const OFF_HC_SLAB_ALLOC_COUNT = 0x1410;
export const OFF_HC_SLAB_FREE_COUNT = 0x1414;
const OFF_HC_SLAB_FALLBACK_COUNT = 0x1418;
export const OFF_HC_SLAB_FREELIST = 0x1420; // 9 × u32
// Byte gap from the free-list HEAD array to the large-bin FIFO TAIL array within the
// guest-RAM control block (heads at rel 0x20, tails at rel 0x48; hypercall.rs
// SLAB_REL_FREELIST_TAIL=0x48). NOT a hypercall-page field — it exists ONLY in the
// 128-byte guest-RAM control block, so it is written as (…+OFF_HC_SLAB_FREELIST+gap),
// never at page 0x1448 (which is hc_event_table). The WASM slab handler declines when
// ctl_ptr == 0, so the FIFO tail is never touched in legacy page mode.
const SLAB_FREELIST_TAIL_GAP = 0x48 - 0x20; // 0x28
// Guest address of the slab control block (0 = legacy page mode). The WASM heap handler reads
// this to find the guest-RAM control block; JS writes it in setSlabControlAddr / rewriteState.
const OFF_HC_SLAB_CTL_PTR = 0x1444;

/** Map from "dllname.functionname" (lowercase) to handler ID.
 *
 * Time-query and sync fast-paths are handled in WASM.
 * EnterCS/LeaveCS return false for contended/full-release cases,
 * falling through to JS for scheduler wait/wake.
 * SetEvent fast-path handles no-waiter signals in WASM; JS wakes waiters.
 * Interlocked, GetLastError, SetLastError stay in JS — too frequent,
 * starves onThunkComplete() and breaks thread scheduling.
 */
/** Hypercall handlers that WRITE guest memory from Rust — the set the diagnostic
 *  switch can force back to JS so a write trap can observe them. */
const WASM_WRITE_HANDLERS = new Set<number>([
    HANDLER_WCSCPY, HANDLER_WCSCAT, HANDLER_WCSNCPY,
    HANDLER_MEMCPY, HANDLER_MEMSET, HANDLER_STRCPY, HANDLER_STRNCPY,
    HANDLER_SSCANF, HANDLER_ITOA, HANDLER_ULTOA, HANDLER_STRCPY_S, HANDLER_STRCAT_S,
    HANDLER_FREAD, HANDLER_FSEEK, HANDLER_FGETC,
    HANDLER_SPRINTF, HANDLER_VSPRINTF, HANDLER_SNPRINTF, HANDLER_VSNPRINTF, HANDLER_SPRINTF_S, HANDLER_VSPRINTF_S,
    HANDLER_SNPRINTF_S, HANDLER_VSNPRINTF_S,
]);

/** Handlers that answer from a page CACHE of TEB state (LastError, the current thread's FLS
 *  values). The trap-free guest stubs (kernel32/teb-stubs.ts) update the TEB without telling
 *  the page, so while they are bound a call that still reaches the trap is answered by JS,
 *  which reads the TEB. The writers (SetLastError, Tls*) write the TEB and stay routed. */
// @transient(constant handler-id set, never mutated)
const TEB_STUB_CACHE_HANDLERS = new Set<number>([HANDLER_GET_LAST_ERROR, HANDLER_FLS_GET_VALUE]);

const HANDLER_MAP: Record<string, number> = {
    'kernel32.gettickcount': HANDLER_GET_TICK_COUNT,
    'kernel32.gettickcount64': HANDLER_GET_TICK_COUNT64,
    'winmm.timegettime': HANDLER_GET_TICK_COUNT,
    'kernel32.queryperformancecounter': HANDLER_QPC,
    'kernel32.queryperformancefrequency': HANDLER_QPF,
    'kernel32.entercriticalsection': HANDLER_ENTER_CS,
    'kernel32.leavecriticalsection': HANDLER_LEAVE_CS,
    // NOTE: ScreenToClient is intentionally NOT hypercall-dispatched. The WASM
    // handler (handle_screen_to_client) subtracts a single global window offset
    // (OFF_HC_WINDOW_X/Y, only ever set to (0,0) — see emulator.worker.ts
    // updateWindowData) and ignores the HWND argument, so it is an identity no-op
    // that fails to convert coordinates for CHILD windows (e.g. owner-draw buttons
    // at a non-zero parent-relative origin). The JS handler in user32/window.ts does
    // the correct per-HWND conversion (pt - win.x/win.y). Keep it on the JS path.
    // 'user32.screentoclient': HANDLER_SCREEN_TO_CLIENT,
    'user32.getcursorpos': HANDLER_GET_CURSOR_POS,
    // GetCapture — pure page read of the capture owner (WindowManager publishes it on
    // every mutation). No args, no scheduler state; onTickHook compensates the skipped
    // onThunkComplete exactly as it does for GetLastError/GetCurrentThreadId. Games poll
    // this per frame from their input loop.
    'user32.getcapture': HANDLER_GET_CAPTURE,
    'user32.peekmessagea': HANDLER_PEEK_MESSAGE,
    'user32.peekmessagew': HANDLER_PEEK_MESSAGE,
    'kernel32.sleep': HANDLER_SLEEP,
    'kernel32.switchtothread': HANDLER_SWITCH_TO_THREAD,
    'kernel32.setevent': HANDLER_SET_EVENT,
    'kernel32.releasemutex': HANDLER_RELEASE_MUTEX,
    'kernel32.waitforsingleobject': HANDLER_WAIT_FOR_SINGLE_OBJECT,
    // ResumeThread — the WASM handler answers ONLY a resume of a thread that is not suspended
    // (returns 0, changes nothing); everything else falls through to the scheduler. Engines
    // that kick a worker once per main-loop iteration make this one of the hottest thunks
    // there is (Discworld Noir: ~270k calls/s, virtually all of them no-ops).
    'kernel32.resumethread': HANDLER_RESUME_THREAD,
    // GetCurrentThreadId — pure read of the page's current-thread-id (republished on every
    // context switch). Read-only, no scheduler state touched; onTickHook compensates the
    // skipped onThunkComplete the same as GetLastError. Hot via the CRT's _getptd().
    'kernel32.getcurrentthreadid': HANDLER_GET_CURRENT_THREAD_ID,
    'kernel32.tlsgetvalue': HANDLER_TLS_GET_VALUE,
    // TlsSetValue — stores into the TEB TLS array (the scheduler's storage for slots
    // 0..63). Unallocated and expansion indices fall through to the scheduler.
    'kernel32.tlssetvalue': HANDLER_TLS_SET_VALUE,
    'kernel32.flsgetvalue': HANDLER_FLS_GET_VALUE,
    // Pointer validation via page probe (EA titles call these per-pointer in hot loops).
    // Read-only probe; falls back to JS on any probe fault (decommit/CoW disambiguation).
    'kernel32.isbadreadptr': HANDLER_IS_BAD_READ_PTR,
    'kernel32.isbadwriteptr': HANDLER_IS_BAD_WRITE_PTR,
    'kernel32.isbadhugereadptr': HANDLER_IS_BAD_READ_PTR,
    'kernel32.isbadhugewriteptr': HANDLER_IS_BAD_WRITE_PTR,
    // Interlocked/LastError — safe with onTickHook() compensating for skipped onThunkComplete()
    'kernel32.getlasterror': HANDLER_GET_LAST_ERROR,
    'kernel32.setlasterror': HANDLER_SET_LAST_ERROR,
    'kernel32.interlockedincrement': HANDLER_INTERLOCKED_INC,
    'kernel32.interlockeddecrement': HANDLER_INTERLOCKED_DEC,
    'kernel32.interlockedexchange': HANDLER_INTERLOCKED_XCHG,
    'kernel32.interlockedcompareexchange': HANDLER_INTERLOCKED_CMP_XCHG,

    // Math/FPU hypercalls — msvcrt + crtdll
    'msvcrt._ftol': HANDLER_FTOL,
    'crtdll._ftol': HANDLER_FTOL,
    'msvcrt._cisin': HANDLER_CI_SIN,
    'crtdll._cisin': HANDLER_CI_SIN,
    'msvcrt._cicos': HANDLER_CI_COS,
    'crtdll._cicos': HANDLER_CI_COS,
    'msvcrt._citan': HANDLER_CI_TAN,
    'crtdll._citan': HANDLER_CI_TAN,
    'msvcrt._cisqrt': HANDLER_CI_SQRT,
    'crtdll._cisqrt': HANDLER_CI_SQRT,
    'msvcrt._cilog': HANDLER_CI_LOG,
    'crtdll._cilog': HANDLER_CI_LOG,
    'msvcrt._ciexp': HANDLER_CI_EXP,
    'crtdll._ciexp': HANDLER_CI_EXP,
    'msvcrt._ciacos': HANDLER_CI_ACOS,
    'crtdll._ciacos': HANDLER_CI_ACOS,
    'msvcrt._ciasin': HANDLER_CI_ASIN,
    'crtdll._ciasin': HANDLER_CI_ASIN,
    'msvcrt._cilog10': HANDLER_CI_LOG10,
    'crtdll._cilog10': HANDLER_CI_LOG10,
    'msvcrt._ciatan2': HANDLER_CI_ATAN2,
    'crtdll._ciatan2': HANDLER_CI_ATAN2,
    'msvcrt._cifmod': HANDLER_CI_FMOD,
    'crtdll._cifmod': HANDLER_CI_FMOD,
    'msvcrt._cipow': HANDLER_CI_POW,
    'crtdll._cipow': HANDLER_CI_POW,
    'msvcrt.sin': HANDLER_CDECL_SIN,
    'crtdll.sin': HANDLER_CDECL_SIN,
    'msvcrt.cos': HANDLER_CDECL_COS,
    'crtdll.cos': HANDLER_CDECL_COS,
    'msvcrt.tan': HANDLER_CDECL_TAN,
    'crtdll.tan': HANDLER_CDECL_TAN,
    'msvcrt.sqrt': HANDLER_CDECL_SQRT,
    'crtdll.sqrt': HANDLER_CDECL_SQRT,
    'msvcrt.log': HANDLER_CDECL_LOG,
    'crtdll.log': HANDLER_CDECL_LOG,
    'msvcrt.exp': HANDLER_CDECL_EXP,
    'crtdll.exp': HANDLER_CDECL_EXP,
    'msvcrt.acos': HANDLER_CDECL_ACOS,
    'crtdll.acos': HANDLER_CDECL_ACOS,
    'msvcrt.asin': HANDLER_CDECL_ASIN,
    'crtdll.asin': HANDLER_CDECL_ASIN,
    'msvcrt.log10': HANDLER_CDECL_LOG10,
    'crtdll.log10': HANDLER_CDECL_LOG10,
    'msvcrt.atan': HANDLER_CDECL_ATAN,
    'crtdll.atan': HANDLER_CDECL_ATAN,
    'msvcrt.fabs': HANDLER_CDECL_FABS,
    'crtdll.fabs': HANDLER_CDECL_FABS,
    'msvcrt.atan2': HANDLER_CDECL_ATAN2,
    'crtdll.atan2': HANDLER_CDECL_ATAN2,
    'msvcrt.fmod': HANDLER_CDECL_FMOD,
    'crtdll.fmod': HANDLER_CDECL_FMOD,
    'msvcrt.pow': HANDLER_CDECL_POW,
    'crtdll.pow': HANDLER_CDECL_POW,
    'msvcrt.ceil': HANDLER_CDECL_CEIL,
    'crtdll.ceil': HANDLER_CDECL_CEIL,
    'msvcrt.floor': HANDLER_CDECL_FLOOR,
    'crtdll.floor': HANDLER_CDECL_FLOOR,

    // kernel32 lstr* → reuse CRT string handlers (same arg layout)
    'kernel32.lstrlena': HANDLER_STRLEN,
    'kernel32.lstrlenw': HANDLER_WCSLEN,
    'kernel32.lstrcpya': HANDLER_STRCPY,
    'kernel32.lstrcpyw': HANDLER_WCSCPY,
    'kernel32.lstrcatw': HANDLER_WCSCAT,
    'kernel32.lstrcmpa': HANDLER_STRCMP,
    'kernel32.lstrcmpia': HANDLER_STRICMP,
    'kernel32.lstrcmpiw': HANDLER_WCSICMP,

    // String/memory hypercalls — msvcrt + crtdll
    'msvcrt.wcslen': HANDLER_WCSLEN,
    'crtdll.wcslen': HANDLER_WCSLEN,
    'msvcrt.wcscpy': HANDLER_WCSCPY,
    'crtdll.wcscpy': HANDLER_WCSCPY,
    'msvcrt.wcscat': HANDLER_WCSCAT,
    'crtdll.wcscat': HANDLER_WCSCAT,
    'msvcrt._wcsicmp': HANDLER_WCSICMP,
    'crtdll._wcsicmp': HANDLER_WCSICMP,
    'msvcrt.wcschr': HANDLER_WCSCHR,
    'crtdll.wcschr': HANDLER_WCSCHR,
    'msvcrt.memcpy': HANDLER_MEMCPY,
    'crtdll.memcpy': HANDLER_MEMCPY,
    'msvcrt.memset': HANDLER_MEMSET,
    'crtdll.memset': HANDLER_MEMSET,
    'msvcrt.strlen': HANDLER_STRLEN,
    'crtdll.strlen': HANDLER_STRLEN,
    'msvcrt.strcmp': HANDLER_STRCMP,
    'crtdll.strcmp': HANDLER_STRCMP,
    'msvcrt.strcpy': HANDLER_STRCPY,
    'crtdll.strcpy': HANDLER_STRCPY,
    'msvcrt._stricmp': HANDLER_STRICMP,
    'msvcrt._strcmpi': HANDLER_STRICMP,
    'crtdll._stricmp': HANDLER_STRICMP,
    'crtdll._strcmpi': HANDLER_STRICMP,
    'msvcrt.memcmp': HANDLER_MEMCMP,
    'crtdll.memcmp': HANDLER_MEMCMP,
    'msvcrt.memmove': HANDLER_MEMMOVE,
    'crtdll.memmove': HANDLER_MEMMOVE,
    'msvcrt.memchr': HANDLER_MEMCHR,
    // Narrow ANSI string leaves — _strnicmp (count==0 → equal, NARROW convention), strstr, atoi/atol
    'msvcrt._strnicmp': HANDLER_STRNICMP,
    'crtdll._strnicmp': HANDLER_STRNICMP,
    'msvcrt.strncmp': HANDLER_STRNCMP,
    'crtdll.strncmp': HANDLER_STRNCMP,
    'msvcrt.strncpy': HANDLER_STRNCPY,
    'crtdll.strncpy': HANDLER_STRNCPY,
    'msvcrt.strchr': HANDLER_STRCHR,
    'crtdll.strchr': HANDLER_STRCHR,
    'msvcrt.strrchr': HANDLER_STRRCHR,
    'crtdll.strrchr': HANDLER_STRRCHR,
    // A byte is a character here: see isMultibyteName.
    'msvcrt._mbslen': HANDLER_MBSLEN,
    'crtdll._mbslen': HANDLER_MBSLEN,
    'msvcrt._mbsnbcnt': HANDLER_MBSNBCNT,
    'crtdll._mbsnbcnt': HANDLER_MBSNBCNT,
    'msvcrt._mbsnccnt': HANDLER_MBSNBCNT,
    'crtdll._mbsnccnt': HANDLER_MBSNBCNT,
    'msvcrt._mbsninc': HANDLER_MBSNINC,
    'crtdll._mbsninc': HANDLER_MBSNINC,
    'msvcrt._mbsinc': HANDLER_MBSINC,
    'crtdll._mbsinc': HANDLER_MBSINC,
    'msvcrt._mbscmp': HANDLER_STRCMP,
    'crtdll._mbscmp': HANDLER_STRCMP,
    'msvcrt._mbsicmp': HANDLER_STRICMP,
    'crtdll._mbsicmp': HANDLER_STRICMP,
    'msvcrt._mbsncmp': HANDLER_STRNCMP,
    'crtdll._mbsncmp': HANDLER_STRNCMP,
    'msvcrt._mbsnbcmp': HANDLER_STRNCMP,
    'crtdll._mbsnbcmp': HANDLER_STRNCMP,
    'msvcrt._mbsnbicmp': HANDLER_STRNICMP,
    'crtdll._mbsnbicmp': HANDLER_STRNICMP,
    'msvcrt._mbsncpy': HANDLER_STRNCPY,
    'crtdll._mbsncpy': HANDLER_STRNCPY,
    'msvcrt._mbsnbcpy': HANDLER_STRNCPY,
    'crtdll._mbsnbcpy': HANDLER_STRNCPY,
    'msvcrt._mbschr': HANDLER_STRCHR,
    'crtdll._mbschr': HANDLER_STRCHR,
    'msvcrt._mbsrchr': HANDLER_STRRCHR,
    'crtdll._mbsrchr': HANDLER_STRRCHR,
    'msvcrt._mbsstr': HANDLER_STRSTR,
    'crtdll._mbsstr': HANDLER_STRSTR,
    'msvcrt.strstr': HANDLER_STRSTR,
    'crtdll.strstr': HANDLER_STRSTR,
    'msvcrt.atoi': HANDLER_ATOI,
    'crtdll.atoi': HANDLER_ATOI,
    'msvcrt.atol': HANDLER_ATOI,
    'crtdll.atol': HANDLER_ATOI,
    'msvcrt.atof': HANDLER_ATOF,
    'crtdll.atof': HANDLER_ATOF,
    'msvcrt.strtod': HANDLER_STRTOD,
    'crtdll.strtod': HANDLER_STRTOD,
    'msvcrt.strtol': HANDLER_STRTOL,
    'crtdll.strtol': HANDLER_STRTOL,
    'msvcrt.strtoul': HANDLER_STRTOUL,
    'crtdll.strtoul': HANDLER_STRTOUL,
    'msvcrt.sscanf': HANDLER_SSCANF,
    'crtdll.sscanf': HANDLER_SSCANF,
    'msvcrt._itoa': HANDLER_ITOA,
    'crtdll._itoa': HANDLER_ITOA,
    'msvcrt._ltoa': HANDLER_ITOA,
    'crtdll._ltoa': HANDLER_ITOA,
    'msvcrt._ultoa': HANDLER_ULTOA,
    'crtdll._ultoa': HANDLER_ULTOA,
    'msvcrt.strcpy_s': HANDLER_STRCPY_S,
    'msvcrt.strcat_s': HANDLER_STRCAT_S,
    'msvcrt.sprintf': HANDLER_SPRINTF,
    'crtdll.sprintf': HANDLER_SPRINTF,
    'msvcrt.vsprintf': HANDLER_VSPRINTF,
    'crtdll.vsprintf': HANDLER_VSPRINTF,
    // Not for crtdll, which reports a text that fills the buffer as cut off.
    'msvcrt._snprintf': HANDLER_SNPRINTF,
    'msvcrt._vsnprintf': HANDLER_VSNPRINTF,
    'msvcrt.sprintf_s': HANDLER_SPRINTF_S,
    'msvcrt.vsprintf_s': HANDLER_VSPRINTF_S,
    'msvcrt._snprintf_s': HANDLER_SNPRINTF_S,
    'msvcrt._vsnprintf_s': HANDLER_VSNPRINTF_S,
    'msvcrt._scprintf': HANDLER_SCPRINTF,
    'msvcrt._vscprintf': HANDLER_VSCPRINTF,
    // Not for crtdll, whose streams are its own.
    'msvcrt.fread': HANDLER_FREAD,
    'msvcrt.fseek': HANDLER_FSEEK,
    'msvcrt.ftell': HANDLER_FTELL,
    'msvcrt.fgetc': HANDLER_FGETC,
    'msvcrt.getc': HANDLER_FGETC,
    'msvcrt.__rtdynamiccast': HANDLER_RT_DYNAMIC_CAST,
    'crtdll.__rtdynamiccast': HANDLER_RT_DYNAMIC_CAST,
    // Additional string/stdlib hypercalls
    'msvcrt.rand': HANDLER_RAND,
    'crtdll.rand': HANDLER_RAND,
    'msvcrt.wcsstr': HANDLER_WCSSTR,
    'crtdll.wcsstr': HANDLER_WCSSTR,
    'msvcrt._wcsnicmp': HANDLER_WCSNICMP,
    'crtdll._wcsnicmp': HANDLER_WCSNICMP,
    'msvcrt.wcsncpy': HANDLER_WCSNCPY,
    'crtdll.wcsncpy': HANDLER_WCSNCPY,
    // Heap arena hypercalls
    'kernel32.heapalloc': HANDLER_HEAP_ALLOC,
    'kernel32.heapfree': HANDLER_HEAP_FREE,
    'msvcrt.malloc': HANDLER_MALLOC,
    'msvcrt._malloc_crt': HANDLER_MALLOC,
    'msvcrt.??2@yapaxi@z': HANDLER_MALLOC,
    'msvcrt.free': HANDLER_FREE,
    'msvcrt.??3@yaxpax@z': HANDLER_FREE,
    'msvcrt.??_v@yaxpax@z': HANDLER_FREE,
};

// Mirror msvcrt hypercall entries for msvcr90 (VC9 CRT alias).
for (const key of Object.keys(HANDLER_MAP)) {
    if (key.startsWith('msvcrt.')) {
        const alias = `msvcr90.${key.slice(7)}`;
        if (!(alias in HANDLER_MAP)) {
            HANDLER_MAP[alias] = HANDLER_MAP[key];
        }
    }
}

/** The CRT names whose handler takes a byte for a character. Bound only while the ANSI code
 *  page has no lead bytes; `_setmbcp` can change it. */
const isMultibyteName = (functionName: string): boolean => functionName.startsWith("_mbs");

/** QPF = 1 MHz (matches TimeService convention) */
const PERF_FREQ = 1_000_000;

/**
 * Virtual time constants.
 * v86 targets LOOP_COUNTER (100,003) instructions per 1ms tick (TIME_PER_FRAME=1.0).
 * We derive game-visible time from instruction count rather than wall-clock,
 * preventing large dt spikes when the emulator runs slower than real-time.
 */
const MAX_VIRTUAL_DELTA_MS = 4; // safety cap per tick
// hard clamp: virtual time can't lead wall clock by more than this. Shared with the
// scheduler's Sleep-credit path (creditIdleMs) via TimeService — single source of truth
// so no advance path can violate the ceiling the other paths assume.
const MAX_AHEAD_MS = TimeService.MAX_AHEAD_MS;
/** Shortest clock advance worth deriving an instruction rate from — below this the divide is
 *  dominated by the microsecond quantization, not by how fast the guest is running.
 *  Accumulated across publishes — one publish is far shorter than this. */
const MIPS_SAMPLE_MIN_US = 2000;
/** Hard bound on the published slope, and ONLY a bound — never a value the estimator is
 *  expected to sit at. handle_get_tick_count computes `delta_insn / (mips * 1000)` with a u32
 *  multiply, so `mips * 1000` must stay inside u32 (mips < 4_294_967); this keeps an order of
 *  magnitude clear of that wrap. A slope ABOVE the true retire rate only costs sub-publish
 *  resolution (monotonic, harmless); a slope BELOW it forces every publish to correct
 *  downwards, and the correction is credited into virtual time — so a ceiling the host can
 *  actually reach turns into a permanent, self-sustaining fast-forward. Hence a wrap guard,
 *  not a tuning knob. */
const MIPS_CEILING = 400_000;
/** The slope to assume when the clock is not advancing AT ALL (held at MAX_AHEAD_MS while the
 *  guest keeps retiring). No rate is measurable then; a steep slope makes the interpolation
 *  contribute almost nothing, which is the correct answer — a stalled clock must not invent
 *  time. Deliberately modest: the estimator decays back down over ~1 s, so parking it at the
 *  wrap-guard ceiling would blind the interpolation long after the stall cleared. */
const MIPS_STALLED_CLOCK = TARGET_MIPS_PER_US * 16;

/**
 * The largest clock value the guest can already have read since the last publish.
 *
 * WASM serves `base + (insn_now - insn_at_update) / mips` (hypercall.rs handle_qpc /
 * handle_get_tick_count / virtual_time_us), so this reproduces that formula in the SAME
 * integer arithmetic — a u32 wrapping subtract and a truncating divide. Publishing below
 * this hands the guest a backwards clock; see HypercallDataManager.publishClock.
 */
export function interpolatedClockCeilingUs(
    publishedBaseUs: number, publishedInsn: number, insnNow: number, mips: number,
): number {
    if (mips <= 0) return publishedBaseUs;
    const deltaInsn = (insnNow - publishedInsn) >>> 0;
    return publishedBaseUs + Math.floor(deltaInsn / mips);
}

export interface HypercallState {
    /** [functionId, handlerId], and a 1 for a multibyte name. */
    registered: number[][];
    enabled: boolean;
    slabControlAddr: number;
    mutexMirrorAddr: number;
    eaglTokenCfgAddr: number;
    eventTable: Uint8Array;
    flsAllocated: Uint8Array;
    flsValues: Array<[number, Uint32Array]>;
    flsCurrentTid: number;
    captureHwnd: number;
    suspendSlots: number[][];
    suspendTable: Uint8Array;
    wasmStringWritersOff: boolean;
    tebStubsBound?: boolean;
}

export class HypercallDataManager {
    private hpBase = 0;
    // Guest-RAM address of the slab control block (BASE/END/BUMP/GEN/counts/FREELIST[9]),
    // laid out at the SAME relative offsets as the HYPERCALL_PAGE slab fields minus
    // OFF_HC_SLAB_BASE. 0 = legacy mode (use the HYPERCALL_PAGE static directly).
    //
    // WHY this exists: the inline x86 HeapAlloc/HeapFree stubs read these fields via
    // absolute guest memory operands. The HYPERCALL_PAGE is a Rust static placed BELOW
    // guest RAM in WASM linear memory (hpBase < mem8 byteOffset), so it is NOT reachable
    // from guest code at all — a guest access to `hpBase+OFF` resolves to guest-physical
    // `hpBase+OFF` (inside the loaded image), reading/writing garbage. The control block
    // therefore MUST live in guest RAM so the inline stub, JS and (future) WASM agree on
    // one physical location.
    private slabControlAddr = 0;
    private wasmMemory: ArrayBuffer | null = null;
    private view: DataView | null = null;
    private cpu: any = null;
    private initialized = false;
    private enabled = false;
    private enablePending = false;  // retry flag if enable() fails due to detached buffer

    // Instruction counter baseline (set when virtual time is enabled)
    private lastInsnSnapshot = 0;
    private lastWallSnapshot = 0;
    /** The clock we last PUBLISHED, and the instruction count it was anchored to. The guest
     *  reads `base + (insn_now - insn_at_update)/mips`, so these two are what let us compute
     *  how far it may already have interpolated — see publishClock(). */
    private publishedBaseUs = 0;
    private publishedInsn = 0;
    private publishedMips = TARGET_MIPS_PER_US;
    private publishedValid = false;
    /** Instructions per microsecond the interpolation is allowed to assume. TARGET_MIPS_PER_US
     *  is a floor, not the value: it is a fixed guess that this machine beats, and an
     *  interpolation slope steeper than reality is exactly what makes a publish have to correct
     *  DOWNWARDS. Tracked as an upper bound of the observed rate — see publishClock. */
    private mipsEstimate = TARGET_MIPS_PER_US;
    private slopeInsnAcc = 0;
    private slopeUsAcc = 0;
    /** Diagnostics: how often, and by how much, a publish had to be raised to stay monotonic. */
    private clockMonotonicFixups = 0;
    private clockMonotonicMaxUs = 0;
    private clockMonotonicExcessUs = 0;
    /** Diagnostics: samples where the slope hit MIPS_CEILING. Pinned there means the estimator
     *  is no longer measuring the host, so every publish under-interpolates and the floor pays
     *  the difference — pinned WITH climbing fixups is the signature, either alone is not. */
    private mipsCeilingHits = 0;

    // FLS mirror used by WASM FlsGetValue hypercall. Allocation bitmap is
    // process-global (indices are), but VALUES are per-thread (fiber-local ==
    // thread-local without fibers): the UCRT stores each thread's _ptd in one
    // shared slot index — a global value table hands thread A's _ptd to thread B.
    // The page holds the CURRENT thread's values; syncThreadData swaps them.
    private readonly flsAllocatedShadow = new Uint8Array(HC_FLS_SLOT_COUNT);
    private readonly flsValuesByThread = new Map<number, Uint32Array>();
    private flsCurrentTid = 0;
    // Last capture owner published to the page. Needed because the page is a Rust static
    // that v86.restart() zeroes: without a shadow, a buffer change would silently drop a
    // held capture to 0 and the WASM handler would keep answering 0 forever.
    private captureHwndShadow = 0;
    // Scheduler's TlsAlloc set, kept so a restart (which zeroes the page) can republish it.
    private readonly tlsAllocatedShadow = new Uint8Array(HC_TLS_SLOT_COUNT);

    private flsValuesFor(tid: number): Uint32Array {
        let v = this.flsValuesByThread.get(tid);
        if (!v) { v = new Uint32Array(HC_FLS_SLOT_COUNT); this.flsValuesByThread.set(tid, v); }
        return v;
    }
    // Kernel event mirror for WASM SetEvent fast path (indexed by handle slot).
    private readonly eventMirrorShadow = new Uint8Array(EVENT_TABLE_SLOTS);
    // Mutex mirror lives in guest RAM (2048 × u32); pointer stored at OFF_HC_MUTEX_MIRROR_PTR.
    private mutexMirrorAddr = 0;
    private readonly mutexMirrorShadow = new Uint32Array(EVENT_TABLE_SLOTS);
    // EAGL token-dispatch config block (guest RAM); pointer at OFF_HC_EAGL_TOKEN_CFG_PTR.
    private eaglTokenCfgAddr = 0;

    // Registration tracking — Map stores functionId → handlerId for dispatch table rebuild
    // after WASM memory buffer changes (e.g., v86.restart() zeroes HYPERCALL_PAGE statics)
    private registeredEntries = new Map<number, number>();
    private readonly multibyteIds = new Set<number>();
    // Diagnostic: while true, the write-capable string/mem handlers are forced to their JS
    // fallbacks. Must be honoured by BOTH registerFunction and the dispatch-table rebuild,
    // or a WASM-buffer change would silently re-enable them mid-run and the write trap
    // would report a clean range it never actually covered.
    private wasmStringWritersOff = false;
    /** TEB stubs require GetLastError to bypass its cache; FLS always bypasses the cache. */
    private tebStubsBound = false;
    /** thread handle -> slot index in the shared suspend table (packed from the front). */
    private readonly threadSuspendSlots = new Map<number, number>();

    private backendSupportsHandler?: (id: number) => boolean;
    /** Counts the changes of the dispatch table, for whoever keeps a copy of it. */
    dispatchVersion = 0;

    initialize(cpu: any, hpBase: number, supportsHandler?: (id: number) => boolean): void {
        this.cpu = cpu;
        this.hpBase = hpBase;
        this.backendSupportsHandler = supportsHandler;
        if (hpBase === 0) return;

        this.refreshViews();
        if (!this.view) return;

        // Set guest memory size for bounds-checking in WASM hypercall handlers
        const wasmExports = cpu?.wm?.exports;
        if (wasmExports?.set_guest_mem_size) {
            wasmExports.set_guest_mem_size(EMU_MEMORY_SIZE);
        }

        // Write QPF constant (1 MHz)
        this.view.setUint32(this.hpBase + OFF_HC_PERF_FREQ_LO, PERF_FREQ & 0xFFFFFFFF, true);
        this.view.setUint32(this.hpBase + OFF_HC_PERF_FREQ_HI, 0, true);

        // Initialize rand seed to 1 (matches MSVCRT default)
        this.view.setUint32(this.hpBase + OFF_HC_RAND_SEED, 1, true);

        this.view.setUint32(this.hpBase + OFF_HC_CAPTURE_HWND, this.captureHwndShadow, true);

        this.writeTlsAllocatedState();
        this.writeFlsSharedState();
        this.writeEventMirrorState();

        // Start disabled — enable after functions are registered
        this.view.setUint32(this.hpBase + OFF_HC_ENABLED, 0, true);

        this.initialized = true;
        Logger.log(LogCategory.SYSTEM,
            `[HYPERCALL] Initialized, page base=0x${hpBase.toString(16)}`);
    }

    isInitialized(): boolean {
        return this.initialized;
    }

    /** Absolute byte offset of HYPERCALL_PAGE within WASM linear memory.
     * Guest code can reference slab fields via imm32 memory operands using
     * `getHpBase() + OFF_HC_SLAB_*`. Stable within a session; reset to 0
     * across v86.restart(). Returns 0 if not yet initialized.
     */
    getHpBase(): number {
        return this.hpBase;
    }

    private refreshViews(): void {
        const buf = this.cpu?.wasm_memory?.buffer;
        if (!buf || buf.byteLength === 0) { this.view = null; return; }
        if (buf !== this.wasmMemory) {
            this.wasmMemory = buf;
            this.view = new DataView(buf);

            // Buffer changed — WASM memory may have grown or been reset (v86.restart()).
            // HYPERCALL_PAGE is a Rust static, so restart() zeroes it.
            // Re-sync all state we've written: QPF, dispatch table, hc_enabled.
            if (this.initialized && this.hpBase !== 0) {
                this.rewriteState();
            }

            // Retry deferred enable if previous enable() failed on detached buffer
            if (this.enablePending && !this.enabled) {
                this.enablePending = false;
                this.enable();
            }
        }
    }

    private dispatchEntryOffset(functionId: number): number {
        return functionId < 4096
            ? OFF_HC_DISPATCH_TABLE + functionId
            : OFF_HC_DISPATCH_TABLE_EXT + functionId - 4096;
    }

    /** Diagnostic write used by hcoff/hcon as well as the normal registration path. */
    setDispatchEntry(functionId: number, handlerId: number): boolean {
        if (functionId <= 0 || functionId >= HC_DISPATCH_LIMIT || handlerId < 0 || handlerId > 255) return false;
        this.refreshViews();
        if (!this.view) return false;
        this.writeDispatchEntry(functionId, handlerId);
        return true;
    }

    private writeDispatchEntry(functionId: number, handlerId: number): void {
        this.view!.setUint8(this.hpBase + this.dispatchEntryOffset(functionId), handlerId);
        this.dispatchVersion++;
    }

    private clearDispatchTable(): void {
        new Uint8Array(this.view!.buffer, this.hpBase + OFF_HC_DISPATCH_TABLE, 4096).fill(0);
        new Uint8Array(this.view!.buffer, this.hpBase + OFF_HC_DISPATCH_TABLE_EXT, HC_DISPATCH_EXT_COUNT).fill(0);
        this.dispatchVersion++;
    }

    captureState(): HypercallState {
        this.refreshViews();
        const view = this.view;
        if (!view) throw new Error('hypercall page: no view');
        const page = (off: number, len: number) => new Uint8Array(view.buffer, this.hpBase + off, len).slice();
        return {
            registered: [...this.registeredEntries].map(([f, h]) => this.multibyteIds.has(f) ? [f, h, 1] : [f, h]),
            enabled: this.enabled,
            slabControlAddr: this.slabControlAddr,
            mutexMirrorAddr: this.mutexMirrorAddr,
            eaglTokenCfgAddr: this.eaglTokenCfgAddr,
            eventTable: page(OFF_HC_EVENT_TABLE, EVENT_TABLE_SLOTS),
            flsAllocated: this.flsAllocatedShadow.slice(),
            flsValues: [...this.flsValuesByThread].map(([tid, v]) => [tid, v.slice()]),
            flsCurrentTid: this.flsCurrentTid,
            captureHwnd: this.captureHwndShadow,
            suspendSlots: [...this.threadSuspendSlots],
            suspendTable: page(OFF_HC_THREAD_SUSPEND, HC_THREAD_SUSPEND_SLOTS * 8),
            wasmStringWritersOff: this.wasmStringWritersOff,
            tebStubsBound: this.tebStubsBound,
        };
    }

    restoreState(state: HypercallState): void {
        this.refreshViews();
        const view = this.view;
        if (!view) throw new Error('hypercall page: no view');
        this.registeredEntries = new Map(state.registered.map(([f, h]) => [f, h]));
        this.multibyteIds.clear();
        for (const [f, , multibyte] of state.registered) if (multibyte) this.multibyteIds.add(f!);
        this.slabControlAddr = state.slabControlAddr;
        this.mutexMirrorAddr = state.mutexMirrorAddr;
        this.eaglTokenCfgAddr = state.eaglTokenCfgAddr;
        this.eventMirrorShadow.set(state.eventTable);
        this.flsAllocatedShadow.set(state.flsAllocated);
        this.flsValuesByThread.clear();
        for (const [tid, v] of state.flsValues) this.flsValuesByThread.set(tid, v.slice());
        this.flsCurrentTid = state.flsCurrentTid;
        this.captureHwndShadow = state.captureHwnd;
        this.wasmStringWritersOff = state.wasmStringWritersOff;
        this.tebStubsBound = state.tebStubsBound ?? false;
        this.threadSuspendSlots.clear();
        for (const [h, slot] of state.suspendSlots) this.threadSuspendSlots.set(h, slot);
        new Uint8Array(view.buffer, this.hpBase + OFF_HC_THREAD_SUSPEND, HC_THREAD_SUSPEND_SLOTS * 8).set(state.suspendTable);
        this.clearDispatchTable();
        this.mutexMirrorShadow.fill(0);
        this.rewriteState();
        this.writeEventMirrorState(false);
        this.enabled = state.enabled;
        view.setUint32(this.hpBase + OFF_HC_ENABLED, state.enabled ? 1 : 0, true);
        this.resetInsnBaseline();
    }

    /** Re-write all JS-owned state into HYPERCALL_PAGE after buffer change. */
    private rewriteState(): void {
        if (!this.view) return;

        // QPF constant
        this.view.setUint32(this.hpBase + OFF_HC_PERF_FREQ_LO, PERF_FREQ & 0xFFFFFFFF, true);
        this.view.setUint32(this.hpBase + OFF_HC_PERF_FREQ_HI, 0, true);

        // Dispatch table entries
        for (const [functionId, handlerId] of this.registeredEntries) this.publishHandler(functionId, handlerId);

        // Slab control-block pointer (the slab control fields themselves live in guest RAM,
        // which survives buffer changes; only this page-resident pointer must be re-published).
        if (this.slabControlAddr !== 0) {
            this.view.setUint32(this.hpBase + OFF_HC_SLAB_CTL_PTR, this.slabControlAddr, true);
        }

        // Mutex mirror table pointer — same contract as slab: guest table survives, page pointer does not.
        if (this.mutexMirrorAddr !== 0) {
            this.view.setUint32(this.hpBase + OFF_HC_MUTEX_MIRROR_PTR, this.mutexMirrorAddr, true);
            this.writeMutexMirrorState(true);
        }

        // EAGL token-dispatch config pointer — same contract (guest block survives).
        if (this.eaglTokenCfgAddr !== 0) {
            this.view.setUint32(this.hpBase + OFF_HC_EAGL_TOKEN_CFG_PTR, this.eaglTokenCfgAddr, true);
        }

        // Capture owner — JS-owned, WASM never writes it, so the shadow is authoritative.
        this.view.setUint32(this.hpBase + OFF_HC_CAPTURE_HWND, this.captureHwndShadow, true);

        this.writeTlsAllocatedState();
        this.writeFlsSharedState();
        this.writeEventMirrorState(true); // preserve WASM-set signal bits across buffer-change resync
        this.resyncPublishedClockAfterBufferChange();

        // Re-set hc_enabled if we were enabled before buffer change
        if (this.enabled) {
            this.view.setUint32(this.hpBase + OFF_HC_ENABLED, 1, true);
            // Re-snapshot instruction counter and wall-clock — it may also have been reset
            this.lastInsnSnapshot = readRetiredInsns(this.cpu);
            this.lastWallSnapshot = TimeService.getInstance().wallMs();
            Logger.log(LogCategory.SYSTEM,
                `[HYPERCALL] Re-synced state after buffer change ` +
                `(${this.registeredEntries.size} handlers, enabled=true)`);
        }
    }

    private writeTlsAllocatedState(): void {
        if (!this.view) return;
        for (let i = 0; i < HC_TLS_SLOT_COUNT; i++) {
            this.view.setUint8(this.hpBase + OFF_HC_TLS_ALLOCATED + i, this.tlsAllocatedShadow[i]!);
        }
    }

    /** Mirror one scheduler TlsAlloc/TlsFree. Indices past the TEB array are never published,
     *  so the WASM TlsSetValue declines them. */
    setTlsSlotAllocated(index: number, allocated: boolean): void {
        if (index < 0 || index >= HC_TLS_SLOT_COUNT) return;
        this.tlsAllocatedShadow[index] = allocated ? 1 : 0;
        this.refreshViews();
        if (!this.view || this.hpBase === 0) return;
        this.view.setUint8(this.hpBase + OFF_HC_TLS_ALLOCATED + index, this.tlsAllocatedShadow[index]!);
    }

    clearTlsSlotsAllocated(): void {
        this.tlsAllocatedShadow.fill(0);
        this.refreshViews();
        if (!this.view || this.hpBase === 0) return;
        this.writeTlsAllocatedState();
    }

    private writeFlsSharedState(): void {
        if (!this.view) return;
        const values = this.flsValuesFor(this.flsCurrentTid);
        for (let i = 0; i < HC_FLS_SLOT_COUNT; i++) {
            this.view.setUint8(this.hpBase + OFF_HC_FLS_ALLOCATED + i, this.flsAllocatedShadow[i]);
            this.view.setUint32(this.hpBase + OFF_HC_FLS_VALUES + i * 4, values[i] >>> 0, true);
        }
    }

    setFlsSlot(index: number, allocated: boolean, value: number, tid = this.flsCurrentTid): void {
        if (index < 0 || index >= HC_FLS_SLOT_COUNT) return;

        this.flsAllocatedShadow[index] = allocated ? 1 : 0;
        if (allocated) {
            this.flsValuesFor(tid)[index] = value >>> 0;
        } else {
            for (const values of this.flsValuesByThread.values()) values[index] = 0;
        }

        this.refreshViews();
        if (!this.view || this.hpBase === 0) return;
        this.view.setUint8(this.hpBase + OFF_HC_FLS_ALLOCATED + index, this.flsAllocatedShadow[index]);
        if (tid === this.flsCurrentTid || !allocated) {
            this.view.setUint32(this.hpBase + OFF_HC_FLS_VALUES + index * 4,
                this.flsValuesFor(this.flsCurrentTid)[index] >>> 0, true);
        }
    }

    /**
     * Adopt `tid` as the thread whose FLS values the guest page holds. Normally
     * syncThreadData does this on context switch, but a single-threaded process
     * may never switch — leaving flsCurrentTid at its initial 0 so every
     * setFlsSlot(tid=1) skips the guest-page write and the WASM FlsGetValue
     * hypercall reads 0 forever (CRT then rebuilds its per-thread data on every
     * _getptd call and loses all state stored in it).
     */
    ensureFlsCurrentThread(tid: number): void {
        if (tid === this.flsCurrentTid) return;
        Logger.warn(LogCategory.SYSTEM,
            `FLS: adopting thread ${tid} as page-resident (was ${this.flsCurrentTid}, no context switch seen)`);
        this.flsCurrentTid = tid;
        this.refreshViews();
        if (!this.view || this.hpBase === 0) return;
        const values = this.flsValuesFor(tid);
        for (let i = 0; i < HC_FLS_SLOT_COUNT; i++) {
            this.view.setUint32(this.hpBase + OFF_HC_FLS_VALUES + i * 4, values[i] >>> 0, true);
        }
    }

    getFlsSlot(index: number, tid = this.flsCurrentTid): number {
        if (index < 0 || index >= HC_FLS_SLOT_COUNT) return 0;
        if (!this.flsAllocatedShadow[index]) return 0;
        return this.flsValuesFor(tid)[index] >>> 0;
    }

    clearFlsSlots(): void {
        this.flsAllocatedShadow.fill(0);
        this.flsValuesByThread.clear();
        this.flsCurrentTid = 0;

        this.refreshViews();
        if (!this.view || this.hpBase === 0) return;
        this.writeFlsSharedState();
    }

    private eventSlotForHandle(handle: number): number | null {
        return eventSlotForKernelHandle(handle);
    }

    /** Re-flush the JS-owned mirror state into WASM memory.
     *  @param preserveLiveSignals when true (buffer-change resync), keep the WASM-owned
     *  EVT_SIGNALED/EVT_PENDING_WAKE bits that handle_set_event wrote — otherwise the resync
     *  would clobber a pending fast-path signal with the stale shadow (lost wakeup). On a real
     *  reset (clearEventMirrors) pass false so everything is zeroed. */
    private writeEventMirrorState(preserveLiveSignals = false): void {
        if (!this.view) return;
        const SIG = EVT_SIGNALED | EVT_PENDING_WAKE;
        for (let slot = 0; slot < EVENT_TABLE_SLOTS; slot++) {
            const shadow = this.eventMirrorShadow[slot]!;
            let out = shadow;
            if (preserveLiveSignals) {
                const live = this.view.getUint8(this.hpBase + OFF_HC_EVENT_TABLE + slot);
                out = (shadow & ~SIG) | (live & SIG);
            }
            this.view.setUint8(this.hpBase + OFF_HC_EVENT_TABLE + slot, out);
        }
    }

    clearEventMirrors(): void {
        this.eventMirrorShadow.fill(0);
        this.mutexMirrorShadow.fill(0);
        this.refreshViews();
        if (!this.view || this.hpBase === 0) return;
        this.writeEventMirrorState();
        this.writeMutexMirrorState();
        this.view.setUint32(this.hpBase + OFF_HC_EVENT_STARVATION_COUNTER, 0, true);
    }

    /** A/B kill-switch: when set BEFORE the first mutex is created, the mirror is never
     *  allocated → the HYPERCALL_PAGE pointer stays 0 → WASM handlers 80/81 see base==0 and
     *  fall through to JS, and readMutexMirrorState() returns null so JS uses its own
     *  KernelMutexObject state. Lets us bisect a mutex-mirror regression without a wasm rebuild.
     *  Set from the host console via `dbgFlag('__noMutexMirror', true)` (persisted, replayed
     *  before load — same channel as __detAudio/__noHeapSlab). */
    private mutexMirrorDisabled(): boolean {
        return (globalThis as any).__noMutexMirror === true;
    }

    /** Allocate guest-RAM mutex mirror (2048×u32) and publish pointer to HYPERCALL_PAGE. */
    ensureMutexMirrorAlloc(): number {
        if (this.mutexMirrorDisabled()) return 0;
        if (this.mutexMirrorAddr) return this.mutexMirrorAddr;
        const mem = System.getInstance().process?.memory;
        if (!mem) return 0;
        const bytes = EVENT_TABLE_SLOTS * 4;
        const addr = mem.alloc(bytes) >>> 0;
        if (!addr) return 0;
        this.mutexMirrorAddr = addr;
        this.mutexMirrorShadow.fill(0);
        this.refreshViews();
        if (this.view && this.hpBase !== 0) {
            this.view.setUint32(this.hpBase + OFF_HC_MUTEX_MIRROR_PTR, addr, true);
            this.writeMutexMirrorState();
        }
        return addr;
    }

    private mutexMirrorView(): Uint32Array | null {
        // `wasmMemory` detaches on grow, and a view over a detached buffer throws rather
        // than writing — so every derivation re-bases first (refreshViews updates the cache
        // before it resyncs, so the nested call here sees no change).
        this.refreshViews();
        if (!this.mutexMirrorAddr || !this.wasmMemory) return null;
        const memBase = this.guestMemBase();
        if (memBase === null) return null;
        return new Uint32Array(this.wasmMemory, memBase + this.mutexMirrorAddr, EVENT_TABLE_SLOTS);
    }

    /**
     * Flush the JS-owned shadow into the mirror table.
     *
     * @param preserveLive when true (buffer-change resync), a slot the live table still
     * reports VALID is left alone and the shadow is refreshed FROM it. WASM owns the whole
     * mutex word — handle_wait_for_single_object / handle_release_mutex take and drop
     * ownership without JS ever seeing it, so the shadow is only as fresh as the last
     * contended op JS handled. Rewriting a live slot from it resurrects a long-dead owner,
     * and a mutex nobody holds then blocks every waiter forever. The table lives in guest
     * RAM, which survives a grow; only a restart zeroes it, and that is the VALID-clear
     * case this still republishes.
     */
    private writeMutexMirrorState(preserveLive = false): void {
        const u32 = this.mutexMirrorView();
        if (!u32) return;
        for (let slot = 0; slot < EVENT_TABLE_SLOTS; slot++) {
            if (preserveLive && (u32[slot]! & MUX_VALID) !== 0) {
                this.mutexMirrorShadow[slot] = u32[slot]!;
                continue;
            }
            u32[slot] = this.mutexMirrorShadow[slot]!;
        }
    }

    private writeMutexMirrorSlot(slot: number): void {
        const u32 = this.mutexMirrorView();
        if (u32) u32[slot] = this.mutexMirrorShadow[slot]!;
        this.noteObjectChange();
    }

    /** A thread on another processor may sleep until this object changes. */
    private noteObjectChange(): void {
        const { view, hpBase } = this;
        if (!view || hpBase === 0 || view.getUint32(hpBase + OFF_HC_OBJECT_WAITS, true) === 0) return;
        const changes = new Int32Array(view.buffer, hpBase + OFF_HC_OBJECT_CHANGES, 1);
        Atomics.add(changes, 0, 1);
        Atomics.notify(changes, 0);
    }

    private liveMutexWord(slot: number): number {
        this.refreshViews();
        const u32 = this.mutexMirrorView();
        if (u32) return u32[slot]!;
        return this.mutexMirrorShadow[slot] ?? 0;
    }

    registerMutexMirror(handle: number, ownerThreadId: number | null, recursion: number): void {
        if (this.mutexMirrorDisabled()) return;
        const slot = this.eventSlotForHandle(handle);
        if (slot === null) return;
        if (!mutexMirrorValuesInRange(ownerThreadId, recursion)) {
            this.unregisterMutexMirror(handle);
            return;
        }
        this.ensureMutexMirrorAlloc();
        const word = packMutexMirrorWord(ownerThreadId ?? 0, recursion, true, false);
        this.mutexMirrorShadow[slot] = word;
        this.writeMutexMirrorSlot(slot);
    }

    unregisterMutexMirror(handle: number): void {
        const slot = this.eventSlotForHandle(handle);
        if (slot === null) return;
        const locked = lockGuestStubs();
        this.mutexMirrorShadow[slot] = 0;
        this.writeMutexMirrorSlot(slot);
        unlockGuestStubs(locked);
    }

    writeMutexMirror(
        handle: number,
        ownerThreadId: number | null,
        recursion: number,
        hasWaiters?: boolean,
        abandoned?: boolean,
    ): void {
        if (this.mutexMirrorDisabled()) return;
        const slot = this.eventSlotForHandle(handle);
        if (slot === null) return;
        if (!mutexMirrorValuesInRange(ownerThreadId, recursion)) {
            this.unregisterMutexMirror(handle);
            return;
        }
        this.ensureMutexMirrorAlloc();
        const locked = lockGuestStubs();
        const prev = unpackMutexMirrorWord(this.liveMutexWord(slot));
        const word = packMutexMirrorWord(
            ownerThreadId ?? 0,
            recursion,
            true,
            hasWaiters ?? prev.hasWaiters,
            abandoned ?? prev.abandoned,
        );
        this.mutexMirrorShadow[slot] = word;
        this.writeMutexMirrorSlot(slot);
        unlockGuestStubs(locked);
    }

    setMutexMirrorHasWaiters(handle: number, hasWaiters: boolean): void {
        if (this.mutexMirrorDisabled()) return;
        const slot = this.eventSlotForHandle(handle);
        if (slot === null) return;
        const locked = lockGuestStubs();
        const prev = unpackMutexMirrorWord(this.liveMutexWord(slot));
        if (prev.valid) {
            this.mutexMirrorShadow[slot] = packMutexMirrorWord(prev.owner ?? 0, prev.recursion, true, hasWaiters, prev.abandoned);
            this.writeMutexMirrorSlot(slot);
        }
        unlockGuestStubs(locked);
    }

    readMutexMirrorState(handle: number): {
        owner: number | null;
        recursion: number;
        hasWaiters: boolean;
        abandoned: boolean;
    } | null {
        if (this.mutexMirrorDisabled()) return null;
        const slot = this.eventSlotForHandle(handle);
        if (slot === null) return null;
        const u = unpackMutexMirrorWord(this.liveMutexWord(slot));
        if (!u.valid) return null;
        return { owner: u.owner, recursion: u.recursion, hasWaiters: u.hasWaiters, abandoned: u.abandoned };
    }

    registerEventMirror(handle: number, manualReset: boolean, initialState: boolean): void {
        const slot = this.eventSlotForHandle(handle);
        if (slot === null) return;

        let flags = EVT_VALID;
        if (manualReset) flags |= EVT_MANUAL;
        if (initialState) {
            flags |= EVT_SIGNALED;
            if (manualReset) flags |= EVT_PENDING_WAKE;
        }
        this.putEventMirror(slot, flags);
    }

    unregisterEventMirror(handle: number): void {
        const slot = this.eventSlotForHandle(handle);
        if (slot === null) return;
        const locked = lockGuestStubs();
        this.putEventMirror(slot, 0);
        unlockGuestStubs(locked);
    }

    /** Live mirror flags for a slot. The WASM SetEvent fast-path (handle_set_event) writes
     *  EVT_SIGNALED/EVT_PENDING_WAKE straight into WASM memory, which the JS-only shadow never
     *  sees — so the WASM byte is authoritative. Every read-modify-write of the mirror must base
     *  on this (not eventMirrorShadow), or the JS write clobbers the WASM-set signal → lost
     *  wakeup → deadlock. Falls back to the shadow only before the WASM view exists. */
    private liveEventFlags(slot: number): number {
        this.refreshViews();
        if (this.view && this.hpBase !== 0) {
            return this.view.getUint8(this.hpBase + OFF_HC_EVENT_TABLE + slot);
        }
        return this.eventMirrorShadow[slot] ?? 0;
    }

    writeEventMirrorSignaled(handle: number, signaled: boolean, manualReset: boolean): void {
        const signal = EVT_SIGNALED | EVT_PENDING_WAKE;
        if (!signaled) this.changeEventMirror(handle, 0, signal);
        else this.changeEventMirror(handle, manualReset ? signal : EVT_SIGNALED, 0);
    }

    clearEventMirrorPendingWake(handle: number): void {
        this.changeEventMirror(handle, 0, EVT_PENDING_WAKE);
    }

    setEventMirrorHasWaiters(handle: number, hasWaiters: boolean): void {
        if (hasWaiters) this.changeEventMirror(handle, EVT_HAS_WAITERS, 0);
        else this.changeEventMirror(handle, 0, EVT_HAS_WAITERS);
    }

    /** Under the lock: another processor's native handlers change the flags too. */
    private changeEventMirror(handle: number, set: number, clear: number): void {
        const slot = this.eventSlotForHandle(handle);
        if (slot === null) return;
        const locked = lockGuestStubs();
        const live = this.liveEventFlags(slot);
        if ((live & EVT_VALID) !== 0) this.putEventMirror(slot, (live & ~clear) | set);
        unlockGuestStubs(locked);
    }

    private putEventMirror(slot: number, flags: number): void {
        this.eventMirrorShadow[slot] = flags;
        this.refreshViews();
        if (!this.view || this.hpBase === 0) return;
        this.view.setUint8(this.hpBase + OFF_HC_EVENT_TABLE + slot, flags);
        this.noteObjectChange();
    }

    readEventMirrorState(handle: number): { signaled: boolean; manualReset: boolean; pendingWake: boolean } | null {
        const slot = this.eventSlotForHandle(handle);
        if (slot === null) return null;

        // Read the LIVE WASM byte, not the shadow — the SetEvent fast-path signals here.
        const flags = this.liveEventFlags(slot);
        if ((flags & EVT_VALID) === 0) return null;

        return {
            signaled: (flags & EVT_SIGNALED) !== 0,
            manualReset: (flags & EVT_MANUAL) !== 0,
            pendingWake: (flags & EVT_PENDING_WAKE) !== 0,
        };
    }

    /**
     * Set the starvation limit for WASM SetEvent handler.
     * Every N consecutive fast-path calls, one falls through to JS.
     */
    setEventStarvationLimit(limit: number): void {
        if (!this.initialized || !this.view) return;
        this.refreshViews();
        if (!this.view) return;
        this.view.setUint32(this.hpBase + OFF_HC_EVENT_STARVATION_LIMIT, limit >>> 0, true);
    }

    /** The engine's bulk-memory ABI, or 0 when this build has no bulk kernels. */
    private bulkMemoryAbi(): number {
        const probe = (this.cpu as any)?.wm?.exports?.get_bulk_memory_abi;
        return typeof probe === "function" ? Number(probe()) : 0;
    }

    /**
     * Register a function for WASM handling.
     * Called after stubs are generated so functionId is known.
     */
    registerFunction(dllName: string, functionName: string, functionId: number): void {
        if (!this.initialized || !this.view) return;
        if (functionId <= 0 || functionId >= HC_DISPATCH_LIMIT) return;

        const key = `${dllName.toLowerCase()}.${functionName.toLowerCase()}`;
        const handlerId = HANDLER_MAP[key];
        if (!handlerId || this.backendSupportsHandler?.(handlerId) === false) return;
        // A v86 built before these kernels has no handler behind the id, and an unhandled
        // dispatch answers with an untouched EAX rather than declining. Registering only
        // when the engine reports the ABI keeps such a build on its JS fallbacks.
        if (!this.backendSupportsHandler && BULK_MEMORY_HANDLERS.has(handlerId) && this.bulkMemoryAbi() !== BULK_MEMORY_ABI) return;

        if (!this.backendSupportsHandler && WWT_ONLY_HANDLERS.has(handlerId)) return;

        this.refreshViews();
        if (!this.view) return;

        if (isMultibyteName(functionName.toLowerCase())) this.multibyteIds.add(functionId);
        else this.multibyteIds.delete(functionId);
        this.registeredEntries.set(functionId, handlerId);
        this.publishHandler(functionId, handlerId);

        Logger.verbose(LogCategory.SYSTEM,
            `[HYPERCALL] Registered ${key} (funcId=${functionId}) → handler ${handlerId}`);
    }

    /** Whether the engine itself says that it has this handler. v86 does not say. */
    hasNativeHandler(handlerId: number): boolean {
        return this.backendSupportsHandler?.(handlerId) ?? false;
    }

    /**
     * Bind a raw functionId → handler_id (no name lookup). Used by Guarded
     * Inner-Loop HLE: the hle-lib patcher hands the
     * converter's JMP-stub functionId here with the inner-loop handler band id
     * (128..=255), so the guest OUT is served entirely in WASM. If the WASM
     * handler returns false (guard miss), dispatch falls through to the JS
     * thunk registered under the same functionId — the shadow-validated kernel.
     * Idempotent; survives dispatch-table rebuild via registeredEntries.
     */
    registerRawHandler(functionId: number, handlerId: number): void {
        if (functionId <= 0 || functionId >= HC_DISPATCH_LIMIT) {
            Logger.warn(LogCategory.SYSTEM,
                `[HYPERCALL] registerRawHandler: functionId ${functionId} out of dispatch-table range`);
            return;
        }
        if (handlerId <= 0 || handlerId > 255) {
            Logger.warn(LogCategory.SYSTEM,
                `[HYPERCALL] registerRawHandler: handlerId ${handlerId} not a u8`);
            return;
        }
        if (this.backendSupportsHandler?.(handlerId) === false) return;
        this.registeredEntries.set(functionId, handlerId);
        this.refreshViews();
        if (this.view) this.writeDispatchEntry(functionId, handlerId);
        Logger.log(LogCategory.SYSTEM,
            `[HYPERCALL] Registered raw funcId=${functionId} → handler ${handlerId} (inner-loop HLE)`);
    }

    /**
     * Route the WASM string/memory handlers that WRITE guest memory back to their JS
     * fallbacks (`on = false`), or restore them (`on = true`). Live — no reload needed.
     *
     * Diagnostic seam, not a perf knob. A Rust hypercall writes guest memory through a
     * raw pointer: it raises no #PF (so MemWriteTrap cannot see it) and never touches
     * `Mem` (so the JS write trap cannot see it either). Forcing these six to JS is what
     * makes a memory-corruption hunt able to observe them at all, and doubles as the A/B
     * that convicts or clears the WASM implementations. The heap-slab handlers are NOT in
     * this set — `__noHeapSlab` owns that switch.
     */
    setWasmStringWritersEnabled(on: boolean): { enabled: boolean; affected: number[] } {
        const writers = WASM_WRITE_HANDLERS;
        this.wasmStringWritersOff = !on;
        this.refreshViews();
        const affected: number[] = [];
        for (const [functionId, handlerId] of this.registeredEntries) {
            if (!writers.has(handlerId)) continue;
            affected.push(functionId);
            this.publishHandler(functionId, handlerId);
        }
        Logger.log(LogCategory.SYSTEM,
            `[HYPERCALL] WASM string/mem WRITERS ${on ? "enabled" : "DISABLED (JS fallback)"} ` +
            `for ${affected.length} functionIds`);
        return { enabled: on, affected };
    }

    /** Write the entry of the dispatch table, 0 for a call that JS has to answer. */
    private publishHandler(functionId: number, handlerId: number): void {
        const suppressed = this.isSuppressed(handlerId)
            || (this.multibyteIds.has(functionId) && !isSingleByteCodePage(EmulatorConfig.getInstance().multibyteCodePage));
        if (this.view) this.writeDispatchEntry(functionId, suppressed ? 0 : handlerId);
    }

    /** The code page of the multibyte functions changed. */
    refreshMultibyteHandlers(): void {
        if (!this.initialized) return;
        this.refreshViews();
        for (const functionId of this.multibyteIds) {
            this.publishHandler(functionId, this.registeredEntries.get(functionId)!);
        }
    }

    private isSuppressed(handlerId: number): boolean {
        // FLS values and block presence are authoritative in guest RTL_FLS_DATA.
        // The old cache reader neither clears LastError nor detects a thread without a block.
        return handlerId === HANDLER_FLS_GET_VALUE
            || (this.wasmStringWritersOff && WASM_WRITE_HANDLERS.has(handlerId))
            || (this.tebStubsBound && TEB_STUB_CACHE_HANDLERS.has(handlerId));
    }

    /** The TEB guest stubs were bound (pe-loader): route the page-cache readers to JS. */
    setTebStubsBound(bound: boolean): void {
        this.tebStubsBound = bound;
        this.refreshViews();
        if (!this.view || this.hpBase === 0) return;
        for (const [functionId, handlerId] of this.registeredEntries) {
            if (TEB_STUB_CACHE_HANDLERS.has(handlerId)) this.publishHandler(functionId, handlerId);
        }
    }

    areTebStubsBound(): boolean {
        return this.tebStubsBound;
    }

    /** True while the write-capable string/mem handlers are forced to JS. */
    areWasmStringWritersOff(): boolean {
        return this.wasmStringWritersOff;
    }

    /** Remove a raw dispatch-table binding (inner-loop hook unpatch). */
    unregisterRawHandler(functionId: number): void {
        if (functionId <= 0 || functionId >= HC_DISPATCH_LIMIT) return;
        this.registeredEntries.delete(functionId);
        this.multibyteIds.delete(functionId);
        this.refreshViews();
        if (this.view) this.writeDispatchEntry(functionId, 0);
    }

    /**
     * Publish (or clear, addr=0) the EAGL token-dispatch config block pointer
     * for inner-loop handler 132 (hypercall.rs handle_eagl_token_dispatch).
     * The block itself lives in guest RAM (survives buffer changes); only this
     * page-resident pointer needs re-publishing, same contract as the slab /
     * mutex-mirror pointers.
     */
    setEaglTokenConfigPtr(addr: number): void {
        this.eaglTokenCfgAddr = addr >>> 0;
        this.refreshViews();
        if (this.view && this.hpBase !== 0) {
            this.view.setUint32(this.hpBase + OFF_HC_EAGL_TOKEN_CFG_PTR, this.eaglTokenCfgAddr, true);
        }
    }

    /** Enable WASM hypercall dispatch and activate instruction-based virtual time. */
    enable(): void {
        if (!this.initialized) return;

        // Arm instruction-based virtual time as soon as dispatch is requested — BEFORE any early
        // return (detached buffer, or already-enabled). The old code only called this inside the
        // `if(!this.enabled)` block AFTER both early returns, so a deferred-enable retry (where
        // rewriteState() had already flipped this.enabled true off the WASM hc_enabled flag) hit the
        // `this.enabled && wasmEnabled===1` early return and SILENTLY left virtual time off
        // (observed: vtActive=false). Then GetTickCount/QPC/timeGetTime — and now RDTSC, which reads
        // the SAME HYPERCALL_PAGE base — all fell back to raw performance.now(). enableVirtualTime()
        // is idempotent (guards on virtualTimeActive), so calling it unconditionally up-front is safe.
        const machine = this.cpu?.machine;
        if (machine?.wallClock) {
            TimeService.getInstance().useWallTime();
            machine.refreshWallTimers = () => this.refreshTimeAfterThunk(this.cpu);
        } else {
            TimeService.getInstance().enableVirtualTime();
        }

        this.refreshViews();
        if (!this.view) {
            Logger.warn(LogCategory.SYSTEM,
                `[HYPERCALL] enable() deferred: WASM memory buffer unavailable (detached?). ` +
                `${this.registeredEntries.size} handlers registered but not yet activated.`);
            this.enablePending = true;
            return;
        }

        // Check if already enabled both in JS and WASM — skip to avoid
        // resetting virtual time baseline on redundant calls
        const wasmEnabled = this.view.getUint32(this.hpBase + OFF_HC_ENABLED, true);
        if (this.enabled && wasmEnabled === 1) return;

        this.view.setUint32(this.hpBase + OFF_HC_ENABLED, 1, true);

        // Only snapshot the instruction-counter baseline on the FIRST enable (must seed once).
        // Re-enable after buffer change (rewriteState) already re-snapshots.
        if (!this.enabled) {
            this.lastInsnSnapshot = readRetiredInsns(this.cpu);
            this.lastWallSnapshot = TimeService.getInstance().wallMs();
        }
        this.enabled = true;

        // Dump dispatch table entries for string/memory handlers (51+) for diagnostics
        const activeHandlers: string[] = [];
        for (const fid of this.registeredEntries.keys()) {
            const hid = this.view.getUint8(this.hpBase + this.dispatchEntryOffset(fid));
            if (hid >= 51) {
                activeHandlers.push(`${fid}→${hid}`);
            }
        }
        Logger.log(LogCategory.SYSTEM,
            `[HYPERCALL] Enabled with ${this.registeredEntries.size} registered functions, virtual time active. ` +
            `String/mem handlers (${activeHandlers.length}): [${activeHandlers.join(', ')}]`);
    }

    /** Disable WASM hypercall dispatch (JS fallback takes over) */
    disable(): void {
        if (!this.initialized || !this.view) return;
        this.refreshViews();
        if (!this.view) return;
        this.view.setUint32(this.hpBase + OFF_HC_ENABLED, 0, true);
        this.enabled = false;
    }

    isEnabled(): boolean {
        return this.enabled;
    }

    /** Reset dispatch table and registration state. Call on system reset. */
    resetDispatchTable(): void {
        this.refreshViews();
        if (this.view && this.hpBase !== 0) {
            this.clearDispatchTable();
            this.view.setUint32(this.hpBase + OFF_HC_ENABLED, 0, true);
        }
        this.registeredEntries.clear();
        this.enabled = false;
        this.enablePending = false;
        this.tebStubsBound = false;
        this.clearFlsSlots();
    }

    /** Reset instruction baseline after pause/resume to prevent stale delta. */
    resetInsnBaseline(): void {
        this.lastInsnSnapshot = readRetiredInsns(this.cpu);
        this.lastWallSnapshot = TimeService.getInstance().wallMs();
        this.resetPublishedClock();
    }

    /**
     * Update time-related data in shared page.
     * Called before each main_loop() tick via tick_hooks_before.
     *
     * Virtual time model: game-visible time advances proportionally to
     * instructions executed (insnDelta / TARGET_INSN_PER_MS), with gentle
     * drift correction toward wall-clock for audio sync. A per-tick cap
     * (MAX_VIRTUAL_DELTA_MS) prevents large dt that causes physics tunneling
     * (e.g. car skipping through checkpoint triggers in Re-Volt).
     */
    updateTimeData(): void {
        if (!this.initialized || !this.view) return;
        this.refreshViews();
        if (!this.view) return;

        const timeService = TimeService.getInstance();

        // --- Compute instruction-based virtual delta ---
        const insnNow = readRetiredInsns(this.cpu);
        const insnDelta = (insnNow - this.lastInsnSnapshot) >>> 0;
        let virtualDeltaMs = insnDelta / TARGET_INSN_PER_MS;

        // Safety cap: prevent physics tunneling even in worst case
        virtualDeltaMs = Math.min(virtualDeltaMs, MAX_VIRTUAL_DELTA_MS);

        // Hard clamp: virtual time must not lead wall clock by more than MAX_AHEAD_MS.
        // v86 in a Web Worker can tick faster than 1ms, causing instruction-based time
        // to accumulate faster than wall clock. This prevents runaway speedup.
        const wallNow = timeService.wallMs();
        const currentVirtual = timeService.nowMs();
        const maxAllowed = wallNow + MAX_AHEAD_MS - currentVirtual;
        if (maxAllowed < virtualDeltaMs) {
            virtualDeltaMs = Math.max(0, maxAllowed);
        }

        // Catch-up rate limiter: when virtual time is behind wall-clock (e.g. after
        // heavy sync thunks like video decode), limit advancement to ~10% above
        // wall-clock rate. Without this, instruction-based delta runs at up to 4ms/tick
        // while wall-clock advances ~1ms/tick, creating 4× speedup (death spiral:
        // fast-forwarded video → more decodes → more deficit → more catch-up).
        if (currentVirtual < wallNow) {
            const wallDelta = wallNow - this.lastWallSnapshot;
            if (wallDelta > 0) {
                const maxCatchupDelta = wallDelta * 1.1;
                virtualDeltaMs = Math.min(virtualDeltaMs, maxCatchupDelta);
            }
        }

        // Advance virtual time
        timeService.advanceVirtualTime(virtualDeltaMs);

        // --- Write to HYPERCALL_PAGE ---
        this.publishClock(timeService, insnNow);

        this.lastInsnSnapshot = insnNow;
        this.lastWallSnapshot = wallNow;
    }

    /**
     * Publish the guest clock (tick count / QPC / the base RDTSC derives from) and re-anchor
     * the WASM interpolation, MONOTONICALLY.
     *
     * WASM serves every clock read as `base + (insn_now - insn_at_update) / mips`
     * (hypercall.rs handle_qpc / handle_get_tick_count / virtual_time_us). That is monotonic
     * only BETWEEN publishes: the instruction counter climbs while `base` stands still. Across
     * a publish it is not, because the interpolation is unbounded while the new base is
     * clamped (MAX_AHEAD_MS, the catch-up limiter, MAX_VIRTUAL_DELTA_MS). Whenever the guest
     * out-runs TARGET_MIPS_PER_US the interpolated value passes the value the next publish
     * wants to install, and the guest's clock steps BACKWARDS.
     *
     * Windows guarantees QPC, GetTickCount and the TSC are monotonic, and a guest computing an
     * UNSIGNED delta across the step reads ~2^32 ticks, not a small negative — a millisecond of
     * regression becomes an enormous elapsed time that nothing downstream can distinguish from
     * a real one.
     *
     * So a publish never lowers the clock: the floor is exactly the largest value the guest
     * could already have read. When that floor bites, the excess is pushed INTO virtual time
     * as well — otherwise the page and TimeService drift apart and the next publish reproduces
     * the same step. That is self-limiting rather than a ratchet: virtual time now leads wall,
     * so updateTimeData's `maxAllowed` clamp holds the clock still until wall catches up.
     */
    private publishClock(timeService: TimeService, insnNow: number): void {
        if (!this.view) return;
        let nowMs = timeService.nowMs();
        let nowMicros = Math.floor(nowMs * 1000);

        if (this.publishedValid) {
            const deltaInsn = (insnNow - this.publishedInsn) >>> 0;
            const clockDeltaUs = nowMicros - this.publishedBaseUs;

            // Keep the slope an UPPER bound of what the guest actually retires: rise to a faster
            // observed rate at once, fall back towards it with a ~1 s time constant. Too steep
            // and the publish has to correct downwards (the bug); too shallow only costs
            // sub-publish resolution, which is monotonic and harmless.
            this.slopeInsnAcc += deltaInsn;
            this.slopeUsAcc += Math.max(0, clockDeltaUs);
            // Publishes land far below the sampling window (a tick is well under a millisecond),
            // so the rate has to be ACCUMULATED. Measuring one publish at a time only ever sees
            // microsecond quantization, which is why a per-publish test never moved the slope.
            // The insn escape hatch covers a clock that is not advancing at all: instructions
            // still pile up, and the slope must go to the ceiling rather than sit stale.
            if (this.slopeUsAcc >= MIPS_SAMPLE_MIN_US || this.slopeInsnAcc >= MIPS_SAMPLE_MIN_US * MIPS_STALLED_CLOCK) {
                const observed = this.slopeUsAcc > 0 ? this.slopeInsnAcc / this.slopeUsAcc : MIPS_STALLED_CLOCK;
                this.mipsEstimate = observed > this.mipsEstimate
                    ? observed
                    : this.mipsEstimate + (observed - this.mipsEstimate) * Math.min(1, this.slopeUsAcc / 1_000_000);
                this.mipsEstimate = Math.min(MIPS_CEILING, Math.max(TARGET_MIPS_PER_US, this.mipsEstimate));
                if (this.mipsEstimate >= MIPS_CEILING) this.mipsCeilingHits++;
                this.slopeInsnAcc = 0;
                this.slopeUsAcc = 0;
            }

            // Floor: the largest value the guest can already have read, computed with the slope
            // WASM was actually serving (publishedMips), not the one we are about to install.
            const ceilingUs = interpolatedClockCeilingUs(
                this.publishedBaseUs, this.publishedInsn, insnNow, this.publishedMips);
            if (nowMicros < ceilingUs) {
                const excessUs = ceilingUs - nowMicros;
                this.clockMonotonicFixups++;
                this.clockMonotonicExcessUs += excessUs;
                if (excessUs > this.clockMonotonicMaxUs) this.clockMonotonicMaxUs = excessUs;
                nowMicros = ceilingUs;
                // Push it into virtual time too: the page and TimeService must stay ONE clock,
                // or the next publish recomputes the same regression from a stale TimeService.
                // The raw primitive is required here (not creditIdleMs): this amount has
                // ALREADY been served to the guest, so clamping it to the wall leash would
                // re-open the backwards step. See advanceVirtualTime's carve-out.
                timeService.advanceVirtualTime(excessUs / 1000);
                nowMs = timeService.nowMs();
            }
        }
        const mips = Math.max(1, Math.round(this.mipsEstimate));

        // Tick count (truncated to 32-bit ms) — derived from the SAME microseconds as QPC, so
        // the two clocks cannot disagree about whether time went backwards.
        this.view.setUint32(this.hpBase + OFF_HC_TICK_COUNT,
            (Math.floor(nowMicros / 1000) + TimeService.GUEST_BOOT_UPTIME_MS) >>> 0, true);
        this.view.setUint32(this.hpBase + OFF_HC_PERF_COUNTER_LO, nowMicros & 0xFFFFFFFF, true);
        this.view.setUint32(this.hpBase + OFF_HC_PERF_COUNTER_HI,
            Math.floor(nowMicros / 0x100000000), true);

        // No processor shows a time before the latest that a guest has seen (hypercall.rs shown_us),
        // unless the clock was set. One that notices the new setting takes the time from there.
        const setting = timeService.settings;
        if (setting !== this.view.getUint32(this.hpBase + OFF_HC_CLOCK_SETTING, true)) {
            this.view.setBigUint64(this.hpBase + OFF_HC_LATEST_TIME, BigInt(setting & 0xFFFF) << 48n | BigInt(nowMicros), true);
            this.view.setUint32(this.hpBase + OFF_HC_CLOCK_SETTING, setting, true);
        }

        // WASM interpolation anchor + slope.
        // (This drives QPC/GetTickCount AND RDTSC — v86 read_tsc derives the TSC from this
        // same interpolated base ×4294.967296 ticks/µs, so their ratio is constant and guest
        // cross-clock calibration (UE1 GSecondsPerCycle) is exact by construction.)
        this.view.setUint32(this.hpBase + OFF_HC_INSN_AT_TIME_UPDATE, insnNow >>> 0, true);
        this.view.setUint32(this.hpBase + OFF_HC_MIPS_ESTIMATE, mips, true);

        this.publishedBaseUs = nowMicros;
        this.publishedInsn = insnNow >>> 0;
        this.publishedMips = mips;
        this.publishedValid = true;
    }

    /** Diagnostics: how often a publish had to be raised to keep the guest clock monotonic,
     *  and the largest backwards step that was suppressed. A non-zero `maxUs` here is the
     *  amount a guest would otherwise have read as a ~2^32-tick jump.
     *  `mipsPinned` with `fixups` climbing means the slope has stopped tracking the host and
     *  the floor has become the clock's only advance path — see MIPS_CEILING. */
    getClockMonotonicStats(): {
        fixups: number; maxSuppressedUs: number; totalSuppressedMs: number;
        mipsEstimate: number; mipsCeiling: number; mipsPinned: boolean; mipsCeilingHits: number;
    } {
        return {
            fixups: this.clockMonotonicFixups,
            maxSuppressedUs: this.clockMonotonicMaxUs,
            totalSuppressedMs: +(this.clockMonotonicExcessUs / 1000).toFixed(1),
            mipsEstimate: +this.mipsEstimate.toFixed(1),
            mipsCeiling: MIPS_CEILING,
            mipsPinned: this.mipsEstimate >= MIPS_CEILING,
            mipsCeilingHits: this.mipsCeilingHits,
        };
    }

    /** Drop the published-clock anchor (pause/resume, game switch): the instruction counter it
     *  refers to is no longer meaningful, and a stale anchor would compute a bogus
     *  interpolation ceiling. NOT for a WASM buffer change — see
     *  resyncPublishedClockAfterBufferChange, which keeps the anchor when it is still live. */
    resetPublishedClock(): void {
        this.publishedValid = false;
    }

    /**
     * Decide whether the published-clock anchor survived a WASM buffer change.
     *
     * The two causes look identical from JS and are opposite here. A `memory.grow` preserves
     * page contents and does not touch instruction_counter: WASM keeps interpolating from the
     * anchor we published, so dropping it would let the next publish skip the monotonicity
     * floor and install a value BELOW one the guest has already read — the exact hole
     * publishClock exists to close, re-opened by any mid-gameplay allocation that grows memory.
     * A v86.restart() zeroes HYPERCALL_PAGE (a Rust static) and restarts the counter, so the
     * anchor is meaningless and must go. The page itself is the discriminator: only the grow
     * still carries the values we last wrote.
     */
    private resyncPublishedClockAfterBufferChange(): void {
        if (!this.publishedValid) return;
        if (!this.view) { this.publishedValid = false; return; }
        const baseLo = this.view.getUint32(this.hpBase + OFF_HC_PERF_COUNTER_LO, true);
        const baseHi = this.view.getUint32(this.hpBase + OFF_HC_PERF_COUNTER_HI, true);
        const pageBaseUs = baseHi * 0x100000000 + baseLo;
        const intact = pageBaseUs === this.publishedBaseUs
            && this.view.getUint32(this.hpBase + OFF_HC_INSN_AT_TIME_UPDATE, true) === this.publishedInsn
            && this.view.getUint32(this.hpBase + OFF_HC_MIPS_ESTIMATE, true) === this.publishedMips;
        if (!intact) this.publishedValid = false;
    }

    /**
     * Refresh tick count / QPC in the hypercall page after a sync thunk has already
     * called advanceVirtualTime().  The WASM GetTickCount hypercall reads directly
     * from OFF_HC_TICK_COUNT — it never calls JS — so the page must be updated here
     * for the change to be visible within the same tick (e.g. AVI spin-wait loops).
     * Also resets OFF_HC_INSN_AT_TIME_UPDATE so WASM interpolation starts fresh.
     * Does NOT update lastInsnSnapshot / lastWallSnapshot — updateTimeData() handles those.
     */
    refreshTimeAfterThunk(cpu: any): void {
        if (!this.initialized || !this.view) return;
        this.refreshViews();
        if (!this.view) return;

        // Same publish primitive as updateTimeData: this is a re-anchor of the very same
        // interpolation, so it carries the same monotonicity obligation. One publisher is the
        // invariant — a second one writing the fields directly bypasses the floor.
        this.publishClock(TimeService.getInstance(), readRetiredInsns(cpu));
    }

    /**
     * Sync per-thread data on context switch.
     * Called from scheduler.performSwitch().
     */
    syncThreadData(threadId: number, lastError: number, tebBase: number): void {
        if (!this.initialized || !this.view) return;
        this.refreshViews();
        if (!this.view) return;

        this.view.setUint32(this.hpBase + OFF_HC_LAST_ERROR, lastError >>> 0, true);
        this.view.setUint32(this.hpBase + OFF_HC_TEB_BASE, tebBase >>> 0, true);
        this.view.setUint32(this.hpBase + OFF_HC_CURRENT_THREAD_ID, threadId >>> 0, true);

        // FLS values are per-thread — swap the page-resident table (read by the
        // WASM FlsGetValue fast path) to the incoming thread's set.
        if (threadId !== this.flsCurrentTid) {
            this.flsCurrentTid = threadId;
            const values = this.flsValuesFor(threadId);
            for (let i = 0; i < HC_FLS_SLOT_COUNT; i++) {
                this.view.setUint32(this.hpBase + OFF_HC_FLS_VALUES + i * 4, values[i] >>> 0, true);
            }
        }
    }

    /** The TEB the WASM fast paths currently resolve TLS/LastError through (0 = none). */
    readTebBase(): number {
        if (!this.initialized || !this.view) return 0;
        this.refreshViews();
        if (!this.view) return 0;
        return this.view.getUint32(this.hpBase + OFF_HC_TEB_BASE, true);
    }

    /** Read lastError back from WASM (WASM may have modified via SetLastError) */
    readLastError(): number {
        if (!this.initialized || !this.view) return 0;
        this.refreshViews();
        if (!this.view) return 0;
        return this.view.getUint32(this.hpBase + OFF_HC_LAST_ERROR, true);
    }

    /**
     * Push a JS-side SetLastError into the WASM hypercall page so a subsequent
     * GetLastError hypercall (served from the page, no context switch in between)
     * observes the fresh value. Without this, a JS thunk that fails and calls
     * scheduler.setLastError() leaves the page stale until the next context
     * switch, and the guest's immediate GetLastError reads the old code.
     */
    writeLastError(value: number): void {
        if (!this.initialized || !this.view) return;
        this.refreshViews();
        if (!this.view) return;
        this.view.setUint32(this.hpBase + OFF_HC_LAST_ERROR, value >>> 0, true);
    }

    /** Get total WASM-handled call count (diagnostic) */
    getCallCount(): number {
        if (!this.initialized || !this.view) return 0;
        this.refreshViews();
        if (!this.view) return 0;
        return this.view.getUint32(this.hpBase + OFF_HC_CALL_COUNT, true);
    }

    getRegisteredCount(): number {
        return this.registeredEntries.size;
    }

    // =========================================================================
    // Heap arena slab management
    // =========================================================================

    /** Point the JS/inline-stub slab control block at a guest-RAM address. When set,
     * all slab field reads/writes target guest RAM (so the inline x86 stub, which can
     * only address guest RAM, shares one physical control block with JS). Must be a
     * zero-initialised THUNK_DATA block ≥ (OFF_HC_SLAB_FREELIST_TAIL-OFF_HC_SLAB_BASE)+36 B
     * = 0x6C B (heads at 0x20, large-bin FIFO tails at 0x48, each 9×u32). */
    setSlabControlAddr(guestAddr: number): void {
        this.slabControlAddr = guestAddr >>> 0;
        // Publish the guest address into the page so the WASM heap handler can find the
        // control block too (it can't otherwise know the guest-RAM location). Re-published
        // on buffer change via rewriteState().
        this.refreshViews();
        if (this.view && this.hpBase !== 0) {
            this.view.setUint32(this.hpBase + OFF_HC_SLAB_CTL_PTR, this.slabControlAddr, true);
        }
    }

    /**
     * WASM-buffer offset B such that `B + OFF_HC_SLAB_*` addresses the slab control
     * block. In guest-RAM mode the block lives at guest address `slabControlAddr`
     * (laid out at the SAME relative offsets as the page fields), which maps to WASM
     * buffer offset `mem8.byteOffset + slabControlAddr`; rebasing by OFF_HC_SLAB_BASE
     * lets every existing `B + OFF_HC_SLAB_*` access work unchanged. Legacy mode
     * (slabControlAddr===0, or guest mem base unavailable) falls back to the page.
     */
    private slabBlockBase(): number {
        if (this.slabControlAddr !== 0) {
            const memBase = this.guestMemBase();
            if (memBase !== null) {
                return memBase + this.slabControlAddr - OFF_HC_SLAB_BASE;
            }
        }
        return this.hpBase;
    }

    /**
     * Offset of guest RAM inside the WASM buffer. Addresses published through the
     * hypercall page are GUEST addresses (Rust uses memory::read32); JS indexes the
     * buffer, where guest RAM starts after the CPU/runtime data.
     */
    private guestMemBase(): number | null {
        const memBase = this.cpu?.mem8?.byteOffset;
        return typeof memBase === 'number' ? memBase : null;
    }

    /** Initialize a heap slab for HeapAlloc/HeapFree (inline stub + JS share the block). */
    initializeHeapSlab(slabBase: number, slabEnd: number): void {
        if (!this.view) return;
        this.refreshViews();
        if (!this.view) return;
        const B = this.slabBlockBase();
        const locked = lockGuestStubs();
        this.view.setUint32(B + OFF_HC_SLAB_BASE, slabBase, true);
        this.view.setUint32(B + OFF_HC_SLAB_END, slabEnd, true);
        this.view.setUint32(B + OFF_HC_SLAB_BUMP, slabBase, true);
        this.view.setUint32(B + OFF_HC_SLAB_ALLOC_COUNT, 0, true);
        this.view.setUint32(B + OFF_HC_SLAB_FREE_COUNT, 0, true);
        this.view.setUint32(B + OFF_HC_SLAB_FALLBACK_COUNT, 0, true);
        for (let i = 0; i < 9; i++) {
            this.view.setUint32(B + OFF_HC_SLAB_FREELIST + i * 4, 0, true);
        }
        // Clear the large-bin FIFO tails alongside the heads — only in guest-RAM mode,
        // where the tail lives in the control block (in the legacy page 0x1448 is the
        // event table; the WASM handler never runs the FIFO there — see the constant).
        if (this.slabControlAddr !== 0) {
            for (let i = 0; i < 9; i++) {
                this.view.setUint32(B + OFF_HC_SLAB_FREELIST + SLAB_FREELIST_TAIL_GAP + i * 4, 0, true);
            }
        }
        const gen = this.view.getUint32(B + OFF_HC_SLAB_GENERATION, true);
        this.view.setUint32(B + OFF_HC_SLAB_GENERATION, gen + 1, true);
        unlockGuestStubs(locked);
    }

    /**
     * Read the 9 per-bin free-list head pointers (bins 16..4096) from the slab
     * control block. Each head is a freed block's user pointer; the free list is
     * linked through the freed block's first data word (see handle_heap_free in
     * hypercall.rs). Used by a faithful HeapWalk to mark slab blocks busy vs free.
     */
    getSlabFreelistHeads(): number[] {
        if (!this.view) return [];
        this.refreshViews();
        if (!this.view) return [];
        const heads: number[] = [];
        const B = this.slabBlockBase();
        for (let i = 0; i < 9; i++) {
            heads.push(this.view.getUint32(B + OFF_HC_SLAB_FREELIST + i * 4, true) >>> 0);
        }
        return heads;
    }

    /** Reset slab on process cleanup — disables WASM heap dispatch. */
    resetHeapSlab(): void {
        if (!this.view) return;
        this.refreshViews();
        if (!this.view) return;
        const B = this.slabBlockBase();
        this.view.setUint32(B + OFF_HC_SLAB_BASE, 0, true);
        this.view.setUint32(B + OFF_HC_SLAB_END, 0, true);
        this.view.setUint32(B + OFF_HC_SLAB_BUMP, 0, true);
        for (let i = 0; i < 9; i++) {
            this.view.setUint32(B + OFF_HC_SLAB_FREELIST + i * 4, 0, true);
        }
    }

    /** Read slab statistics for diagnostics. */
    getSlabStats(): { allocs: number; frees: number; fallbacks: number; used: number; capacity: number } {
        if (!this.view) return { allocs: 0, frees: 0, fallbacks: 0, used: 0, capacity: 0 };
        this.refreshViews();
        if (!this.view) return { allocs: 0, frees: 0, fallbacks: 0, used: 0, capacity: 0 };
        const B = this.slabBlockBase();
        const base = this.view.getUint32(B + OFF_HC_SLAB_BASE, true);
        const end = this.view.getUint32(B + OFF_HC_SLAB_END, true);
        const bump = this.view.getUint32(B + OFF_HC_SLAB_BUMP, true);
        return {
            allocs: this.view.getUint32(B + OFF_HC_SLAB_ALLOC_COUNT, true),
            frees: this.view.getUint32(B + OFF_HC_SLAB_FREE_COUNT, true),
            fallbacks: this.view.getUint32(B + OFF_HC_SLAB_FALLBACK_COUNT, true),
            used: bump - base,
            capacity: end - base,
        };
    }

    /**
     * Update cursor position in shared page.
     * Published by InputManager on every pointer mutation, and seeded before each tick.
     * A guest warp must be visible to the next GetCursorPos in the SAME tick.
     */
    updateCursorData(x: number, y: number): void {
        if (!this.initialized || !this.view) return;
        this.refreshViews();
        if (!this.view) return;
        this.view.setInt32(this.hpBase + OFF_HC_CURSOR_X, x, true);
        this.view.setInt32(this.hpBase + OFF_HC_CURSOR_Y, y, true);
    }

    /**
     * Publish the mouse-capture owner (GetCapture) into the shared page.
     *
     * Event-driven, NOT per tick: capture changes on SetCapture/ReleaseCapture/window
     * destroy, while games poll GetCapture every frame. Must be called from the single
     * owner of the capture slot (WindowManager) so no path can leave the page stale —
     * a stale value here is not a slow answer, it is a WRONG one the guest cannot detect.
     */
    updateCaptureHwnd(hwnd: number): void {
        this.captureHwndShadow = hwnd >>> 0;
        if (!this.initialized) return;
        this.refreshViews();
        if (!this.view || this.hpBase === 0) return;
        this.view.setUint32(this.hpBase + OFF_HC_CAPTURE_HWND, this.captureHwndShadow, true);
    }

    /**
     * Update main window offset in shared page.
     * Called when window position changes.
     */
    updateWindowData(x: number, y: number): void {
        if (!this.initialized || !this.view) return;
        this.refreshViews();
        if (!this.view) return;
        this.view.setInt32(this.hpBase + OFF_HC_WINDOW_X, x, true);
        this.view.setInt32(this.hpBase + OFF_HC_WINDOW_Y, y, true);
    }

    /** Whether any thread has a PostQuitMessage that GetMessage/PeekMessage has not consumed. */
    private quitPendingProbe: (() => boolean) | null = null;
    private nonqueuedMessageProbe: (() => boolean) | null = null;

    setNonqueuedMessageProbe(probe: () => boolean): void {
        this.nonqueuedMessageProbe = probe;
    }

    /** The scheduler owns the per-thread quit flags; it registers how to ask about them. */
    setQuitPendingProbe(probe: (() => boolean) | null): void {
        this.quitPendingProbe = probe;
    }

    /**
     * Update the message queue flag in shared page.
     * WASM PeekMessage handler reads this to short-circuit when queue is empty.
     *
     * A pending quit keeps the flag up even with an empty queue: WM_QUIT is synthesized by
     * the JS PeekMessage paths from the per-thread flag, so a WASM short-circuit would hide
     * it. (Win32 marks the queue QS_POSTMESSAGE on PostQuitMessage for the same reason.)
     * Every caller passes "is the queue non-empty", so the quit leg lives here, once —
     * a BeginPaint that drained the last WM_PAINT used to clear the flag under a pending
     * quit and leave a Delphi pump (PeekMessage -> WaitMessage) asleep forever.
     */
    updateMessageQueueFlag(hasMessages: boolean): void {
        if (!this.initialized || !this.view) return;
        this.refreshViews();
        if (!this.view) return;
        const flag = hasMessages || this.quitPendingProbe?.() || this.nonqueuedMessageProbe?.();
        this.view.setUint32(this.hpBase + OFF_HC_MSG_QUEUE_FLAG, flag ? 1 : 0, true);
    }

    /**
     * Set the starvation limit for WASM PeekMessage handler.
     * Every N consecutive WASM-handled calls, one falls through to JS
     * so that onThunkComplete() / scheduler hooks still run.
     */
    setPeekMessageStarvationLimit(limit: number): void {
        if (!this.initialized || !this.view) return;
        this.refreshViews();
        if (!this.view) return;
        this.view.setUint32(this.hpBase + OFF_HC_PEEK_STARVATION_LIMIT, limit >>> 0, true);
    }

    /**
     * Set the starvation limit for WASM Sleep(0) handler.
     * Every N consecutive Sleep(0) calls with runnable peers, one falls through
     * to JS for actual context switch. Others are no-ops in WASM.
     */
    setSleepStarvationLimit(limit: number): void {
        if (!this.initialized || !this.view) return;
        this.refreshViews();
        if (!this.view) return;
        this.view.setUint32(this.hpBase + OFF_HC_SLEEP_STARVATION_LIMIT, limit >>> 0, true);
    }

    /**
     * Publish one thread's suspend count for the WASM ResumeThread handler.
     *
     * The handler answers only "this thread is NOT suspended, so the resume is a no-op", so the
     * table must never claim 0 for a thread that IS suspended — every count change publishes,
     * and a terminated thread is removed (its handle can come back on a new thread). A handle
     * that is absent, or a full table, simply means the JS scheduler answers as it always did.
     */
    setThreadSuspendCount(handle: number, suspendCount: number): void {
        if (!this.initialized || !this.view) return;
        const h = handle >>> 0;
        if (h === 0) return;
        let slot = this.threadSuspendSlots.get(h);
        if (slot === undefined) {
            if (this.threadSuspendSlots.size >= HC_THREAD_SUSPEND_SLOTS) return;
            slot = this.threadSuspendSlots.size;
            this.threadSuspendSlots.set(h, slot);
        }
        this.refreshViews();
        if (!this.view) return;
        const base = this.hpBase + OFF_HC_THREAD_SUSPEND + slot * 8;
        this.view.setUint32(base, h, true);
        this.view.setUint32(base + 4, suspendCount >>> 0, true);
    }

    /** Drop a thread from the table (termination). Slots stay packed from the front: the
     *  handler stops scanning at the first empty one. */
    forgetThreadSuspendCount(handle: number): void {
        if (!this.initialized || !this.view) return;
        const h = handle >>> 0;
        const slot = this.threadSuspendSlots.get(h);
        if (slot === undefined) return;
        this.threadSuspendSlots.delete(h);
        this.refreshViews();
        if (!this.view) return;
        const lastSlot = this.threadSuspendSlots.size; // index of the now-surplus tail entry
        if (slot !== lastSlot) {
            // Move the tail entry into the hole so the scan never sees a gap.
            const from = this.hpBase + OFF_HC_THREAD_SUSPEND + lastSlot * 8;
            const to = this.hpBase + OFF_HC_THREAD_SUSPEND + slot * 8;
            const movedHandle = this.view.getUint32(from, true);
            this.view.setUint32(to, movedHandle, true);
            this.view.setUint32(to + 4, this.view.getUint32(from + 4, true), true);
            if (movedHandle !== 0) this.threadSuspendSlots.set(movedHandle >>> 0, slot);
        }
        const tail = this.hpBase + OFF_HC_THREAD_SUSPEND + lastSlot * 8;
        this.view.setUint32(tail, 0, true);
        this.view.setUint32(tail + 4, 0, true);
    }

    /** Process reset — the next run's threads are not this one's. */
    resetThreadSuspendTable(): void {
        this.threadSuspendSlots.clear();
        if (!this.initialized) return;
        this.refreshViews();
        if (!this.view) return;
        for (let i = 0; i < HC_THREAD_SUSPEND_SLOTS; i++) {
            const off = this.hpBase + OFF_HC_THREAD_SUSPEND + i * 8;
            this.view.setUint32(off, 0, true);
            this.view.setUint32(off + 4, 0, true);
        }
    }

    /**
     * Update the "has runnable peers" flag in shared page.
     * WASM Sleep(0) handler reads this: if 0, Sleep(0) is a no-op (stay in WASM).
     * The scheduler calls it on every change of its queue of ready threads.
     */
    updateRunnablePeersFlag(hasRunnablePeers: boolean): void {
        if (!this.initialized || !this.view) return;
        this.refreshViews();
        if (!this.view) return;
        this.view.setUint32(this.hpBase + OFF_HC_HAS_RUNNABLE_PEERS, hasRunnablePeers ? 1 : 0, true);
    }

    /**
     * Read message queue flag from shared page.
     * 1 means WASM-side fast PeekMessage path sees queue as non-empty.
     */
    readMessageQueueFlag(): number {
        if (!this.initialized || !this.view) return 0;
        this.refreshViews();
        if (!this.view) return 0;
        return this.view.getUint32(this.hpBase + OFF_HC_MSG_QUEUE_FLAG, true);
    }

    /**
     * Read PeekMessage starvation counter from shared page.
     */
    readPeekStarvationCounter(): number {
        if (!this.initialized || !this.view) return 0;
        this.refreshViews();
        if (!this.view) return 0;
        return this.view.getUint32(this.hpBase + OFF_HC_PEEK_STARVATION_COUNTER, true);
    }

    /**
     * Read Sleep(0) starvation counter from shared page.
     */
    readSleepStarvationCounter(): number {
        if (!this.initialized || !this.view) return 0;
        this.refreshViews();
        if (!this.view) return 0;
        return this.view.getUint32(this.hpBase + OFF_HC_SLEEP_STARVATION_COUNTER, true);
    }

    /**
     * Read runnable peers flag from shared page.
     * 1 means scheduler has peer threads eligible to run.
     */
    readRunnablePeersFlag(): number {
        if (!this.initialized || !this.view) return 0;
        this.refreshViews();
        if (!this.view) return 0;
        return this.view.getUint32(this.hpBase + OFF_HC_HAS_RUNNABLE_PEERS, true);
    }

    /**
     * Update rand seed in shared page.
     * Called by srand() to sync JS seed to WASM.
     */
    updateRandSeed(seed: number): void {
        if (!this.initialized || !this.view) return;
        this.refreshViews();
        if (!this.view) return;
        this.view.setUint32(this.hpBase + OFF_HC_RAND_SEED, seed >>> 0, true);
    }

    /**
     * Read rand seed from shared page (for diagnostics).
     */
    readRandSeed(): number {
        if (!this.initialized || !this.view) return 0;
        this.refreshViews();
        if (!this.view) return 0;
        return this.view.getUint32(this.hpBase + OFF_HC_RAND_SEED, true);
    }

    /**
     * Per-handler_id accounting from HYPERCALL_PAGE — the answer to "which hypercall",
     * which the single wrapping hc_call_count cannot give.
     *
     * `served` = calls the WASM handler completed; `fellBack` = calls it declined
     * (returned false), which then cost a full JS thunk round-trip. A fast path with a
     * high fallback ratio is not a fast path — that ratio is the number worth reading.
     * Counters saturate rather than wrap, so `saturated: true` is reported explicitly
     * instead of a lapped value passing for a small one.
     *
     * Cumulative since page init (and reset by v86.restart(), which zeroes the static) —
     * take two readings and subtract for a windowed measurement.
     */
    getHandlerReport(): Array<{
        handlerId: number;
        names: string[];
        served: number;
        fellBack: number;
        saturated: boolean;
    }> {
        const result: Array<{
            handlerId: number; names: string[]; served: number; fellBack: number; saturated: boolean;
        }> = [];
        if (!this.initialized) return result;
        this.refreshViews();
        if (!this.view || this.hpBase === 0) return result;

        for (let id = 0; id < HC_HANDLER_SLOTS; id++) {
            const served = this.view.getUint32(this.hpBase + OFF_HC_HANDLER_CALLS + id * 4, true);
            const fellBack = this.view.getUint32(this.hpBase + OFF_HC_HANDLER_FALLBACKS + id * 4, true);
            if (served === 0 && fellBack === 0) continue;
            result.push({
                handlerId: id,
                names: namesForHandlerId(id),
                served,
                fellBack,
                saturated: served === 0xFFFFFFFF || fellBack === 0xFFFFFFFF,
            });
        }
        result.sort((a, b) => (b.served + b.fellBack) - (a.served + a.fellBack));
        return result;
    }
}

/** The functions that have a Wasm handler, as "module.name" in lower case. */
export const hypercallNames = (): string[] => Object.keys(HANDLER_MAP);

/** handler_id → the WinAPI/CRT names bound to it (several names share one handler). */
let handlerIdNames: Map<number, string[]> | null = null;
function namesForHandlerId(id: number): string[] {
    if (handlerIdNames === null) {
        handlerIdNames = new Map();
        for (const [key, handlerId] of Object.entries(HANDLER_MAP)) {
            const list = handlerIdNames.get(handlerId);
            if (list) list.push(key);
            else handlerIdNames.set(handlerId, [key]);
        }
    }
    return handlerIdNames.get(id) ?? [];
}

export const hypercallDataManager = new HypercallDataManager();
