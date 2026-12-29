/**
 * FPU Helper for v86 x87 FPU stack manipulation
 *
 * Bypasses cpu.fpu_stack_empty / fpu_stack_ptr JS properties entirely.
 * Reads/writes directly to WASM linear memory at known offsets from
 * vendor/v86/src/rust/cpu/global_pointers.rs.
 *
 * This avoids the bug where v86's JS layer replaces the Uint8Array
 * property with a plain number, causing writes to shadow a JS property
 * instead of WASM memory.
 */

// Known WASM memory offsets (from global_pointers.rs)
const FPU_STACK_EMPTY_OFFSET = 816;   // u8
const FPU_STACK_PTR_OFFSET = 1032;    // u8
const FPU_SIMD_DIRTY_OFFSET = 632;    // u8
const FPU_RELAXED_TAG = 0x7FFE;
export const FPU_ST_OFFSET = 1152;           // 8 × F80 (mantissa: u64 + sign_exponent: u16, padded to 16 bytes)

// F80 struct size in WASM: mantissa(8) + sign_exponent(2) + padding(6) = 16 bytes
export const F80_SIZE = 16;

// Reusable buffer for double ↔ u32 pair conversion (avoids allocation)
const _cvtBuf = new ArrayBuffer(8);
const _cvtF64 = new Float64Array(_cvtBuf);
const _cvtU32 = new Uint32Array(_cvtBuf);

/**
 * Get CPU from v86 instance
 */
function getCPU(v86: any): any {
    return v86?.wasm_memory ? v86 : (v86?.cpu ?? v86?.v86?.cpu ?? null);
}

// The x87/SSE state lives at fixed offsets in WASM linear memory, and save/restore runs on
// every context switch. Rebuilding a DataView and a Uint8Array per call allocated on that
// path for no reason: the pair stays valid for as long as the buffer's identity holds, and
// a grow replaces that identity. Re-checked on every hand-out, so these can never become
// the stale-view hazard a cached GUEST-RAM view is.
let wasmViewBuffer: ArrayBufferLike | null = null;
// @transient(offset is part of the FPU view cache key, not guest state)
let wasmViewOffset = 0;
let wasmViewDv: DataView | null = null;
let wasmViewBytes: Uint8Array | null = null;

const wasmViewPair: { dv: DataView; bytes: Uint8Array } = { dv: null!, bytes: null! };

/** The cached pair, handed out as one reused object (callers read it immediately). */
function wasmViews(cpu: any): { dv: DataView; bytes: Uint8Array } | null {
    const buffer = cpu?.wasm_memory?.buffer;
    if (!buffer) return null;
    const offset: number = cpu?.cpuStateBase ?? 0;
    if (wasmViewBuffer !== buffer || wasmViewOffset !== offset || wasmViewDv === null || wasmViewBytes === null) {
        if (buffer.byteLength <= offset) return null;
        wasmViewBuffer = buffer;
        wasmViewOffset = offset;
        wasmViewDv = new DataView(buffer, offset);
        wasmViewBytes = new Uint8Array(buffer, offset);
        wasmViewPair.dv = wasmViewDv;
        wasmViewPair.bytes = wasmViewBytes;
    }
    return wasmViewPair;
}

/** v86 lib.js `view()` wraps WASM memory in a Proxy — not instanceof Uint8Array. */
function isV86MemoryByteView(v: unknown): v is { [index: number]: number; length: number } {
    if (v == null || typeof v !== "object") return false;
    const len = (v as { length?: unknown }).length;
    return typeof len === "number" && len > 0;
}

function getExportedFpuSimdDirty(cpu: any): { [index: number]: number; length: number } | null {
    const exported = cpu?.fpu_simd_dirty;
    return isV86MemoryByteView(exported) ? exported : null;
}

/**
 * The live dirty byte.
 *
 * The v86-exported `cpu.fpu_simd_dirty` view and the raw-offset fallback address the SAME
 * byte of WASM memory, so this reads that byte directly and skips the Proxy on a path that
 * runs at every context switch. `hasFpuSimdDirtyFlag` — which must distinguish a wired
 * export from pre-rebuild padding, and cannot be answered from the byte's value — still
 * asks the CPU object.
 */
function readFpuSimdDirty(v86: any): number {
    const cpu = getCPU(v86);
    const views = wasmViews(cpu);
    if (views && views.bytes.length > FPU_SIMD_DIRTY_OFFSET) return views.bytes[FPU_SIMD_DIRTY_OFFSET]!;
    const flag = getExportedFpuSimdDirty(cpu);
    return flag !== null ? flag[0]! : 0;
}

/** Indexes the whole-memory byte view at the flag's offset: a one-byte subarray per call
 *  was an allocation on every context switch. */
function writeFpuSimdDirty(v86: any, value: number): void {
    const cpu = getCPU(v86);
    const views = wasmViews(cpu);
    if (views && views.bytes.length > FPU_SIMD_DIRTY_OFFSET) {
        views.bytes[FPU_SIMD_DIRTY_OFFSET] = value;
        return;
    }
    const flag = getExportedFpuSimdDirty(cpu);
    if (flag) flag[0] = value;
}

/** True only when v86 cpu.js wired cpu.fpu_simd_dirty (post-rebuild). No raw-offset probe —
 *  old wasm padding @632 is always 0 and would false-enable skip-save. */
export function hasFpuSimdDirtyFlag(v86: any): boolean {
    return getExportedFpuSimdDirty(getCPU(v86)) !== null;
}

export function isFpuSimdDirty(v86: any): boolean {
    return readFpuSimdDirty(v86) !== 0;
}

export function markFpuSimdDirty(v86: any): void {
    writeFpuSimdDirty(v86, 1);
}

export function clearFpuSimdDirty(v86: any): void {
    writeFpuSimdDirty(v86, 0);
}

/**
 * Get a DataView rooted at the CPU compatibility state block.
 */
export function getWasmView(v86OrCpu: any): DataView | null {
    // Accepts either the v86 instance or a bare CPU — callers on the harness side
    // already hold the CPU, and making them re-wrap it invites a silent null.
    const cpu = getCPU(v86OrCpu) ?? v86OrCpu;
    return wasmViews(cpu)?.dv ?? null;
}

function readFpuByte(dv: DataView, offset: number): number {
    return dv.getUint8(offset);
}

function writeFpuByte(dv: DataView, offset: number, value: number): void {
    dv.setUint8(offset, value & 0xFF);
}

export function isRelaxedFpu(v86: any): boolean {
    const cpu = getCPU(v86);
    const getRelaxed = cpu?.wm?.exports?.get_relaxed_fpu;
    return typeof getRelaxed === 'function' && (getRelaxed() >>> 0) !== 0;
}

/**
 * Read a double from FPU stack position i (0 = ST(0), 1 = ST(1), etc.)
 * Uses the Rust-exported fpu_get_sti_f64 which reads directly from WASM memory.
 */
export function fpuGetST(v86: any, i: number): number {
    const cpu = getCPU(v86);
    if (!cpu || typeof cpu.fpu_get_sti_f64 !== 'function') {
        throw new Error('FPU not available in v86 CPU');
    }
    return cpu.fpu_get_sti_f64(i);
}

/**
 * Write a double to FPU stack position ST(0) by converting to x87 80-bit format.
 * Writes directly to WASM memory at the F80 struct for the current stack top.
 */
export function fpuSetST0(v86: any, value: number): void {
    const dv = getWasmView(v86);
    if (!dv) throw new Error('FPU: cannot get WASM memory view');
    markFpuSimdDirty(v86);

    const stackPtr = readFpuByte(dv, FPU_STACK_PTR_OFFSET) & 7;
    const base = FPU_ST_OFFSET + stackPtr * F80_SIZE;

    if (isRelaxedFpu(v86)) {
        _cvtF64[0] = value;
        dv.setUint32(base, _cvtU32[0], true);
        dv.setUint32(base + 4, _cvtU32[1], true);
        dv.setUint16(base + 8, FPU_RELAXED_TAG, true);
        dv.setUint16(base + 10, 0, true);
        dv.setUint32(base + 12, 0, true);
        return;
    }

    // Convert double to F80 mantissa (u64) + sign_exponent (u16)
    const { mantLo, mantHi, signExp } = doubleToF80(value);

    // Write mantissa as two u32 (little-endian)
    dv.setUint32(base, mantLo, true);
    dv.setUint32(base + 4, mantHi, true);
    // Write sign+exponent as u16
    dv.setUint16(base + 8, signExp, true);
    // Padding bytes (10-15) don't matter but zero them for safety
    dv.setUint16(base + 10, 0, true);
    dv.setUint32(base + 12, 0, true);
}

/**
 * Pop value from FPU stack (marks current top as empty, increments stack pointer).
 * Writes directly to WASM memory.
 */
export function fpuPop(v86: any): void {
    const dv = getWasmView(v86);
    if (!dv) return;
    markFpuSimdDirty(v86);

    const oldTop = readFpuByte(dv, FPU_STACK_PTR_OFFSET) & 7;
    // Mark old top as empty
    const emptyMask = readFpuByte(dv, FPU_STACK_EMPTY_OFFSET);
    writeFpuByte(dv, FPU_STACK_EMPTY_OFFSET, emptyMask | (1 << oldTop));
    // Advance stack pointer (pop = increment mod 8)
    writeFpuByte(dv, FPU_STACK_PTR_OFFSET, (oldTop + 1) & 7);
}

/**
 * Push value to FPU stack (decrements stack pointer, marks slot as full, writes value).
 * Writes directly to WASM memory.
 */
export function fpuPush(v86: any, value: number): void {
    const dv = getWasmView(v86);
    if (!dv) return;
    markFpuSimdDirty(v86);

    // Decrement stack pointer (push grows downward)
    const prevTop = readFpuByte(dv, FPU_STACK_PTR_OFFSET) & 7;
    const newTop = (prevTop - 1) & 7;
    writeFpuByte(dv, FPU_STACK_PTR_OFFSET, newTop);

    // Mark new top as full
    const emptyMask = readFpuByte(dv, FPU_STACK_EMPTY_OFFSET);
    writeFpuByte(dv, FPU_STACK_EMPTY_OFFSET, emptyMask & ~(1 << newTop));

    // Write value to new top
    fpuSetST0(v86, value);
}

// ─── Full x87 state snapshot (context switches) ────────────────────────────
//
// The guest threads share ONE v86 FPU. Without saving/restoring the x87 state
// across thread switches, a thread preempted MID-COMPUTATION (operands live on
// the FPU stack) resumes with whatever the other threads left there — garbage
// flows into dot products / transforms → UE1 BSP visibility flips → random
// one-frame surface flicker, occasional NaN vertices, etc.
//
// Snapshot layout (134 bytes):
//   [0..128)   fpu_st: 8 × F80 (16 bytes each) from WASM offset 1152
//   [128]      fpu_stack_ptr   (u8  @ 1032)
//   [129]      fpu_stack_empty (u8  @ 816)
//   [130..132) fpu_control_word(u16 @ 1036)
//   [132..134) fpu_status_word (u16 @ 1040)
//
// The control word is written straight into wasm memory here, never through
// set_control_word — so rounding/precision control is per-thread only as long as the
// Rust side keeps reading RC/PC from the live word (softfloat.rs). Any cached copy of
// those fields would survive this write and belong to the previous thread.

const FPU_CONTROL_WORD_OFFSET = 1036;
const FPU_STATUS_WORD_OFFSET = 1040;
export const FPU_SNAPSHOT_BYTES = 134;

export function createDefaultFpuSnapshot(): Uint8Array {
    const out = new Uint8Array(FPU_SNAPSHOT_BYTES);
    out[128] = 0;      // fpu_stack_ptr
    out[129] = 0xFF;   // fpu_stack_empty
    out[130] = 0x7F;   // fpu_control_word = 0x037F
    out[131] = 0x03;
    out[132] = 0;
    out[133] = 0;
    return out;
}

/** Copy the full x87 state out of WASM memory. Pass a reusable target buffer
 *  (length ≥ FPU_SNAPSHOT_BYTES) to avoid per-switch allocation, or omit it. */
export function fpuSnapshot(v86: any, target?: Uint8Array): Uint8Array | null {
    const views = wasmViews(getCPU(v86));
    if (!views) return null;
    const src = views.bytes;
    const out = target && target.length >= FPU_SNAPSHOT_BYTES ? target : new Uint8Array(FPU_SNAPSHOT_BYTES);
    out.set(src.subarray(FPU_ST_OFFSET, FPU_ST_OFFSET + 128), 0);
    out[128] = src[FPU_STACK_PTR_OFFSET];
    out[129] = src[FPU_STACK_EMPTY_OFFSET];
    out[130] = src[FPU_CONTROL_WORD_OFFSET];
    out[131] = src[FPU_CONTROL_WORD_OFFSET + 1];
    out[132] = src[FPU_STATUS_WORD_OFFSET];
    out[133] = src[FPU_STATUS_WORD_OFFSET + 1];
    return out;
}

// ─── the CRT's _controlfp / _statusfp layout ─────────────────────────────────
//
// The MSVC CRT does NOT hand the x87 words through: it defines its own bit layout and
// translates both ways. Two fields are RE-ENCODED rather than shifted — the six exception
// bits are in a different ORDER, and the precision field's values run the other way
// (_PC_24 is the x87 encoding 0, _PC_64 is 3) — so passing the raw word through answers with
// a perfectly plausible number that means something else. This is the single owner of that
// mapping; `_controlfp`, `_control87`, `_statusfp` and `_clearfp` all go through it.
//
// Polarity note: a set _EM_* bit means the exception is MASKED, which is the same polarity as
// the x87 mask bits, so only the positions move.

/** _MCW_EM — the six interrupt-exception masks. */
export const MSVC_MCW_EM = 0x0008001f;
/** _EM_DENORMAL — the mask that _controlfp and _controlfp_s never change. */
export const MSVC_EM_DENORMAL = 0x00080000;
/** _MCW_RC — rounding control. Same value order as x87 (near, down, up, chop). */
export const MSVC_MCW_RC = 0x00000300;
/** _MCW_PC — precision control. Value order is REVERSED against x87. */
export const MSVC_MCW_PC = 0x00030000;
/** _MCW_IC — infinity control (387 legacy; x87 control word bit 12). */
export const MSVC_MCW_IC = 0x00040000;
/** _MCW_DN — denormal control. An SSE (MXCSR FTZ/DAZ) field: the x87 has no such control,
 *  so it round-trips through the caller's shadow rather than through the control word. */
export const MSVC_MCW_DN = 0x03000000;
/** Every bit that _controlfp_s takes. */
export const MSVC_CONTROL_BITS = MSVC_MCW_EM | MSVC_MCW_RC | MSVC_MCW_PC | MSVC_MCW_IC | MSVC_MCW_DN;

/** [msvc bit, x87 bit] for each exception, in _EM_/mask order. */
const EXCEPTION_BITS: ReadonlyArray<readonly [number, number]> = [
    [0x00000010, 0x01],  // invalid
    [MSVC_EM_DENORMAL, 0x02],  // denormal
    [0x00000008, 0x04],  // zero divide
    [0x00000004, 0x08],  // overflow
    [0x00000002, 0x10],  // underflow
    [0x00000001, 0x20],  // inexact
];
/** _PC_64/_PC_53/_PC_24 (0,1,2) -> x87 PC (3=64-bit, 2=53-bit, 0=24-bit). */
const PC_MSVC_TO_X87 = [3, 2, 0, 3];
/** x87 PC -> MSVC. Encoding 1 is reserved on the x87 and reads back as _PC_64. */
const PC_X87_TO_MSVC = [2, 0, 1, 0];

/** The x87 CONTROL word as the CRT would report it (minus _MCW_DN, which x87 lacks). */
export function msvcControlWordFromX87(cw: number): number {
    let out = 0;
    for (const [msvcBit, x87Bit] of EXCEPTION_BITS) if (cw & x87Bit) out |= msvcBit;
    out |= PC_X87_TO_MSVC[(cw >> 8) & 3]! << 16;
    out |= ((cw >> 10) & 3) << 8;
    if (cw & 0x1000) out |= MSVC_MCW_IC;
    return out >>> 0;
}

/** The x87 control word a CRT-layout value asks for, keeping `base`'s reserved bits. */
export function x87ControlWordFromMsvc(msvc: number, base: number): number {
    let cw = base & ~0x1f3f;
    for (const [msvcBit, x87Bit] of EXCEPTION_BITS) if (msvc & msvcBit) cw |= x87Bit;
    cw |= PC_MSVC_TO_X87[(msvc >> 16) & 3]! << 8;
    cw |= ((msvc >> 8) & 3) << 10;
    if (msvc & MSVC_MCW_IC) cw |= 0x1000;
    return cw & 0xffff;
}

/** The x87 STATUS word as the CRT would report it: _SW_* share the _EM_* positions. */
export function msvcStatusWordFromX87(sw: number): number {
    let out = 0;
    for (const [msvcBit, x87Bit] of EXCEPTION_BITS) if (sw & x87Bit) out |= msvcBit;
    return out >>> 0;
}

/** D3DCREATE_FPU_PRESERVE. */
const D3DCREATE_FPU_PRESERVE = 0x2;

/** Read the live x87 status word, or null when WASM memory is unavailable. */
export function getFpuStatusWord(v86: any): number | null {
    const dv = getWasmView(v86);
    return dv ? dv.getUint16(FPU_STATUS_WORD_OFFSET, true) : null;
}

/** Write the live x87 status word (the CRT's _fpreset clears it). */
export function setFpuStatusWord(v86: any, value: number): void {
    const dv = getWasmView(v86);
    if (dv) dv.setUint16(FPU_STATUS_WORD_OFFSET, value & 0xffff, true);
}

/** Read the live x87 control word, or null when WASM memory is unavailable. */
export function getFpuControlWord(v86: any): number | null {
    const dv = getWasmView(v86);
    return dv ? dv.getUint16(FPU_CONTROL_WORD_OFFSET, true) : null;
}

/**
 * Write the live x87 control word.
 *
 * Goes through WASM memory rather than `cpu.fpu_control_word[0]`: v86's JS layer
 * can replace that property with a plain number, in which case the store shadows a
 * JS field and the guest's arithmetic never changes. Returns the value read back,
 * so a caller can tell a real write from a silent one.
 */
export function setFpuControlWord(v86: any, value: number): number | null {
    const dv = getWasmView(v86);
    if (!dv) return null;
    dv.setUint16(FPU_CONTROL_WORD_OFFSET, value & 0xFFFF, true);
    return dv.getUint16(FPU_CONTROL_WORD_OFFSET, true);
}

/**
 * Decode one x87 F80 (mantissa u64 + sign/exponent u16) to a double.
 *
 * The single decoder: the layout is pinned to v86's `global_pointers.rs`, so a
 * second copy is a place for a future bump to be missed.
 */
export function decodeF80(mantLo: number, mantHi: number, signExp: number): number {
    const sign = (signExp & 0x8000) ? -1 : 1;
    const exponent = signExp & 0x7FFF;
    const mantissa = mantHi * 4294967296 + mantLo;
    if (exponent === 0 && mantissa === 0) return sign * 0;
    if (exponent === 0x7FFF) return mantissa === 0 ? sign * Infinity : NaN;
    // An exponent of 0 is a DENORMAL, whose scale is 2^(1-16383-63) — the biased
    // exponent is clamped to 1, it is not literally zero.
    const e = exponent === 0 ? 1 : exponent;
    return sign * mantissa * Math.pow(2, e - 16383 - 63);
}

/**
 * Apply Direct3D's CreateDevice side effect on the x87 control word.
 *
 * Real Direct3D (D3D7 through D3D9) switches the FPU to SINGLE precision with all
 * exceptions masked at device creation unless the caller passes D3DCREATE_FPU_PRESERVE.
 * A title that never touches the control word itself therefore runs every float op at
 * 24-bit precision on Windows, and leaving the CRT default (0x037F, extended) computes
 * the same expression one precision step wider — invisible in a rendered frame, decisive
 * wherever a result is compared exactly, hashed, or used as an array index.
 *
 * The write targets the LIVE control word, i.e. the calling thread's, which is the
 * faithful scope: the setting is per-thread on Windows too, so a thread created later
 * gets the ordinary default. `createDefaultFpuSnapshot` stays at 0x037F for that reason,
 * and the per-thread snapshot (§3.6) carries this word across context switches.
 *
 * Kill switch: `globalThis.__noD3dFpuSingle`.
 */
export function applyD3dCreateDeviceFpuMode(v86: any, behaviorFlags: number): number | null {
    // Last outcome, for A/B and for answering "did it fire?" without log plumbing.
    const trace = (why: string, extra?: Record<string, unknown>) => {
        (globalThis as any).__d3dFpuLast = { why, behaviorFlags, ...extra };
    };
    if ((globalThis as any).__noD3dFpuSingle) { trace("disabled-by-flag"); return null; }
    if ((behaviorFlags & D3DCREATE_FPU_PRESERVE) !== 0) { trace("fpu-preserve"); return null; }
    const before = getFpuControlWord(v86);
    if (before === null) { trace("no-wasm-memory", { hasCpu: !!getCPU(v86) }); return null; }
    // Clear the precision-control field (bits 8-9 -> 00 = single) and the reserved
    // bit 6, and mask all six exceptions. From the 0x037F default this yields 0x003F,
    // the value real D3D leaves behind.
    const after = ((before & ~0x0340) | 0x003F) & 0xFFFF;
    const readBack = after !== before ? setFpuControlWord(v86, after) : before;
    if (readBack !== after) { trace("write-did-not-stick", { before, after, readBack }); return null; }
    // Relaxed FPU deliberately ignores precision control, so the word is now correct
    // but the arithmetic is unchanged. Say so — a probe reading __d3dFpuLast must not
    // read "applied" as "the guest now rounds to 24 bits".
    trace(isRelaxedFpu(v86) ? "applied-but-relaxed-fpu-ignores-pc" : "applied", { before, after });
    return after;
}

/** Write a previously captured x87 snapshot back into WASM memory. */
export function fpuRestore(v86: any, snap: Uint8Array): boolean {
    const views = wasmViews(getCPU(v86));
    if (!views || snap.length < FPU_SNAPSHOT_BYTES) return false;
    const dst = views.bytes;
    dst.set(snap.subarray(0, 128), FPU_ST_OFFSET);
    dst[FPU_STACK_PTR_OFFSET] = snap[128];
    dst[FPU_STACK_EMPTY_OFFSET] = snap[129];
    dst[FPU_CONTROL_WORD_OFFSET] = snap[130];
    dst[FPU_CONTROL_WORD_OFFSET + 1] = snap[131];
    dst[FPU_STATUS_WORD_OFFSET] = snap[132];
    dst[FPU_STATUS_WORD_OFFSET + 1] = snap[133];
    return true;
}

// ─── Relaxed-FPU mode change: re-encode SAVED x87 state ────────────────────
//
// The 16 bytes of an F80 slot mean different numbers depending on a single
// global flag: under relaxed FPU, `sign_exponent == RELAXED_TAG` (0x7FFE) means
// `mantissa` holds raw f64 bits; under strict FPU the same bytes are a true
// 80-bit value (0x7FFE is a legal exponent field — 2^16383, e.g. LDBL_MAX).
// Toggling the mode canonicalizes only the LIVE register file (wasm
// set_relaxed_fpu), but every parked thread's x87 state lives in a saved
// snapshot over the SHARED register file, so those must be re-encoded too or
// each parked thread resumes reading old-mode bytes under new-mode tag rules.
// Semantics mirror F80::of_f64_strict / to_f64_strict and the 0x7FFE alias
// handling in fpu_load_m80 (vendor/v86/src/rust) — do not re-derive rounding.

const U64_MASK = (1n << 64n) - 1n;

function leadingZeros64(v: bigint): number {
    const hi = Number((v >> 32n) & 0xFFFFFFFFn) >>> 0;
    return hi !== 0 ? Math.clz32(hi) : 32 + Math.clz32(Number(v & 0xFFFFFFFFn) >>> 0);
}

/** True 80-bit value → IEEE-754 double bits. Port of F80::to_f64_strict. */
function f80StrictToF64Bits(mant: bigint, signExp: number): bigint {
    const sign = BigInt(signExp >>> 15);
    const exp = signExp & 0x7FFF;

    if (exp === 0 && mant === 0n) return sign << 63n;

    if (exp === 0x7FFF) {
        if (mant === 0x8000000000000000n) return (sign << 63n) | (0x7FFn << 52n);
        const payload = (mant & 0x3FFFFFFFFFFFFFFFn) >> 11n;
        const quiet = (mant >> 62n) & 1n;
        return (sign << 63n) | (0x7FFn << 52n) | (quiet << 51n) | (payload & 0x7FFFFFFFFFFFFn);
    }

    // F80 denormal / pseudo-denormal: underflows to zero in f64.
    if (exp === 0) return sign << 63n;

    const f64Exp = exp - 16383 + 1023;
    if (f64Exp >= 0x7FF) return (sign << 63n) | (0x7FFn << 52n);
    if (f64Exp <= 0) {
        const shift = 1 - f64Exp;
        if (shift >= 64) return sign << 63n;
        return (sign << 63n) | (mant >> BigInt(11 + shift));
    }
    return (sign << 63n) | (BigInt(f64Exp) << 52n) | ((mant & 0x7FFFFFFFFFFFFFFFn) >> 11n);
}

/** IEEE-754 double bits → true 80-bit value. Port of F80::of_f64_strict. */
function f64BitsToF80Strict(src: bigint): { mant: bigint; signExp: number } {
    const sign = Number((src >> 63n) & 1n);
    const exp = Number((src >> 52n) & 0x7FFn);
    const mant = src & 0xFFFFFFFFFFFFFn;

    if (exp === 0 && mant === 0n) return { mant: 0n, signExp: sign << 15 };

    if (exp === 0x7FF) {
        if (mant === 0n) return { mant: 0x8000000000000000n, signExp: (sign << 15) | 0x7FFF };
        const quiet = (mant >> 51n) & 1n;
        const payload = (mant & 0x7FFFFFFFFFFFFn) << 11n;
        return { mant: 0x8000000000000000n | (quiet << 62n) | payload, signExp: (sign << 15) | 0x7FFF };
    }

    if (exp === 0) {
        // Subnormal: normalize so the leading 1 lands on the explicit J-bit. The bias
        // term is -1023, not 1-1023 — normalizing already consumes the implicit-bit
        // offset, and biasing as if it were still there doubles the value. Matches
        // of_f64_strict in vendor/v86/src/rust/softfloat.rs.
        const shift = leadingZeros64(mant) - 12;
        const normalized = (mant << BigInt(shift + 1)) & U64_MASK;
        const f80Exp = (-1023 + 16383 - shift) & 0xFFFF;
        return { mant: (0x8000000000000000n | ((normalized << 11n) & U64_MASK)) & U64_MASK, signExp: (sign << 15) | f80Exp };
    }

    return { mant: 0x8000000000000000n | (mant << 11n), signExp: (sign << 15) | ((exp - 1023 + 16383) & 0xFFFF) };
}

/**
 * Re-encode a saved x87 snapshot for the relaxed-FPU mode it is about to be
 * restored under, preserving the NUMBER each slot holds (not its bytes).
 * `toRelaxed` is the mode being switched TO. Returns true if any slot was
 * rewritten.
 */
export function canonicalizeFpuSnapshotForMode(snap: Uint8Array, toRelaxed: boolean): boolean {
    if (snap.length < FPU_SNAPSHOT_BYTES) return false;
    const stackEmpty = snap[129];
    const dv = new DataView(snap.buffer, snap.byteOffset, snap.byteLength);
    let changed = false;

    for (let i = 0; i < 8; i++) {
        if (stackEmpty & (1 << i)) continue; // empty slot holds garbage by definition
        const base = i * F80_SIZE;
        if (dv.getUint16(base + 8, true) !== FPU_RELAXED_TAG) continue;
        const mant = dv.getBigUint64(base, true);
        if (toRelaxed) {
            // A genuine 80-bit image whose exponent aliases the tag; relaxed mode would
            // misread it as f64 bits. Re-express as f64 bits — 2^16383 is out of f64
            // range and becomes the infinity every op on it would produce (fpu_load_m80).
            dv.setBigUint64(base, f80StrictToF64Bits(mant, FPU_RELAXED_TAG), true);
        } else {
            const { mant: m, signExp } = f64BitsToF80Strict(mant);
            dv.setBigUint64(base, m, true);
            dv.setUint16(base + 8, signExp, true);
        }
        changed = true;
    }
    return changed;
}

// ─── Full SSE state snapshot (context switches) ────────────────────────────
//
// Exactly the same hazard as the x87 block above, for the SSE register file.
// v86 implements SSE/SSE2 (reg_xmm + MXCSR) and we advertise PF_XMMI*_AVAILABLE
// to guests, so D3DX math, the MSVC CRT and engine SIMD all run SSE. The 8 XMM
// registers (XMM0-7, 32-bit mode) and MXCSR (rounding mode / FZ / DAZ) are a SINGLE shared v86 register
// file across all guest threads — a thread preempted mid-SSE-computation (live
// operands in XMM) or one that set a non-default MXCSR resumes with whatever
// another thread left there → the same non-deterministic float garbage the x87
// fix cured, just via the SSE path. So XMM+MXCSR must travel with the thread
// context wherever the x87 state does.
//
// Snapshot layout (132 bytes):
//   [0..4)     mxcsr   (i32 @ 824)
//   [4..132)   reg_xmm (8 × xmm128 = 128 bytes @ 832)
//
// 32-bit x86 has 8 XMM registers (XMM0-7) = 128 bytes; the next v86 field is
// current_tsc @ 960 (832 + 128). Snapshotting 16 (256 bytes) would overrun into
// current_tsc / reg_pdpte / the FPU control+status words and corrupt them on
// restore — DON'T widen this without checking vendor/v86 global_pointers.rs.

const MXCSR_OFFSET = 824;
const REG_XMM_OFFSET = 832;
const REG_XMM_BYTES = 8 * 16; // 8 XMM registers (XMM0-7, 32-bit mode) × 128 bits
export const SIMD_SNAPSHOT_BYTES = 4 + REG_XMM_BYTES; // 132

export function createDefaultSimdSnapshot(): Uint8Array {
    const out = new Uint8Array(SIMD_SNAPSHOT_BYTES);
    out[0] = 0x80; // MXCSR = 0x00001F80
    out[1] = 0x1F;
    out[2] = 0;
    out[3] = 0;
    return out;
}

/** Copy MXCSR, XMM0–7 and any independent MMX register file into a thread snapshot. */
export function simdSnapshot(v86: any, target?: Uint8Array): Uint8Array | null {
    const cpu = getCPU(v86);
    const views = wasmViews(cpu);
    if (!views) return null;
    const src = views.bytes;
    if (src.length < REG_XMM_OFFSET + REG_XMM_BYTES) return null;
    const mmx: Uint8Array | undefined = cpu?.independentMmxRegisters;
    const bytes = SIMD_SNAPSHOT_BYTES + (mmx?.byteLength ?? 0);
    const out = target && target.length >= bytes ? target : new Uint8Array(bytes);
    if (mmx) out.set(mmx, SIMD_SNAPSHOT_BYTES);
    out[0] = src[MXCSR_OFFSET];
    out[1] = src[MXCSR_OFFSET + 1];
    out[2] = src[MXCSR_OFFSET + 2];
    out[3] = src[MXCSR_OFFSET + 3];
    out.set(src.subarray(REG_XMM_OFFSET, REG_XMM_OFFSET + REG_XMM_BYTES), 4);
    return out;
}

/**
 * The low 64 bits of XMM<i> read as a double — the operand/result register of the
 * MSVC `_libm_sse2_*` math entry points, which pass nothing on the stack. Returns
 * null when the CPU has no WASM memory, so a caller can fall back rather than
 * invent a value.
 */
export function xmmGetLowDouble(v86: any, index: number): number | null {
    const views = wasmViews(getCPU(v86));
    if (!views) return null;
    const offset = REG_XMM_OFFSET + index * 16;
    if (views.dv.byteLength < offset + 8) return null;
    return views.dv.getFloat64(offset, true);
}

/** Set the low 64 bits of XMM<i> from a double, zeroing the high half as the SSE2
 *  scalar math routines do. False when the CPU has no WASM memory. */
export function xmmSetLowDouble(v86: any, index: number, value: number): boolean {
    const views = wasmViews(getCPU(v86));
    if (!views) return false;
    const offset = REG_XMM_OFFSET + index * 16;
    if (views.dv.byteLength < offset + 16) return false;
    views.dv.setFloat64(offset, value, true);
    views.dv.setFloat64(offset + 8, 0, true);
    return true;
}

/** Write a previously captured SIMD snapshot back into WASM memory. */
export function simdRestore(v86: any, snap: Uint8Array): boolean {
    const cpu = getCPU(v86);
    const views = wasmViews(cpu);
    if (!views || snap.length < SIMD_SNAPSHOT_BYTES) return false;
    const dst = views.bytes;
    if (dst.length < REG_XMM_OFFSET + REG_XMM_BYTES) return false;
    dst[MXCSR_OFFSET] = snap[0];
    dst[MXCSR_OFFSET + 1] = snap[1];
    dst[MXCSR_OFFSET + 2] = snap[2];
    dst[MXCSR_OFFSET + 3] = snap[3];
    dst.set(snap.subarray(4, SIMD_SNAPSHOT_BYTES), REG_XMM_OFFSET);
    const mmx: Uint8Array | undefined = cpu?.independentMmxRegisters;
    if (mmx) {
        if (snap.length >= SIMD_SNAPSHOT_BYTES + mmx.byteLength) {
            mmx.set(snap.subarray(SIMD_SNAPSHOT_BYTES, SIMD_SNAPSHOT_BYTES + mmx.byteLength));
        } else {
            mmx.fill(0);
        }
    }
    return true;
}

/**
 * Convert IEEE 754 double (64-bit) to x87 F80 struct fields.
 * Returns mantissa as two u32 halves and sign+exponent as u16.
 */
function doubleToF80(value: number): { mantLo: number; mantHi: number; signExp: number } {
    // Handle special cases
    if (value === 0) {
        // Check for -0
        _cvtF64[0] = value;
        const neg = (_cvtU32[1] >>> 31) !== 0;
        return { mantLo: 0, mantHi: 0, signExp: neg ? 0x8000 : 0 };
    }
    if (Number.isNaN(value)) {
        // QNaN
        return { mantLo: 0x00000000, mantHi: 0xC0000000, signExp: 0x7FFF };
    }
    if (!Number.isFinite(value)) {
        // Infinity
        const sign = value < 0 ? 0x8000 : 0;
        return { mantLo: 0x00000000, mantHi: 0x80000000, signExp: 0x7FFF | sign };
    }

    // Extract IEEE 754 double components via typed array reinterpret
    _cvtF64[0] = value;
    const lo32 = _cvtU32[0];
    const hi32 = _cvtU32[1];

    const sign = (hi32 >>> 31) & 1;
    const exp = (hi32 >>> 20) & 0x7FF;
    const mantHigh20 = hi32 & 0xFFFFF;

    if (exp === 0) {
        // Subnormal: x87 exponent = 16383 - 1023 + 1 = 15361 (but really need to normalize)
        // For simplicity, handle via the Rust F80::of_f64 path. But since we're writing
        // F80 directly, let's do an approximate conversion.
        // Subnormals are extremely rare in game code, so just convert via float arithmetic.
        const abv = Math.abs(value);
        const e = Math.floor(Math.log2(abv));
        const extExp = e + 16383;
        const frac = abv / Math.pow(2, e);
        // frac is in [1, 2), shift to get 64-bit mantissa with explicit integer bit
        const mantissa = frac * 0x8000000000000000; // 2^63
        const mHi = (mantissa / 0x100000000) >>> 0;
        const mLo = mantissa >>> 0;
        return { mantLo: mLo, mantHi: mHi, signExp: (sign << 15) | (extExp & 0x7FFF) };
    }

    // Normal number
    // x87 exponent: rebias from 1023 to 16383
    const extExp = exp - 1023 + 16383;

    // x87 has explicit integer bit (bit 63 of mantissa = 1 for normals)
    // Double mantissa: 52 bits (implicit 1.xxxx)
    // F80 mantissa: 64 bits (explicit 1.xxxx with bit63 = integer bit)
    //
    // Double bits: [mantHigh20 (20 bits)][lo32 (32 bits)] = 52 bits
    // F80 bits: [1][mantHigh20 (20 bits)][lo32 (32 bits)][000...0 (11 bits)] = 64 bits
    //
    // Shift left by 11: places the 52-bit mantissa at bits 63-12, then set bit 63
    const mantLo = (lo32 << 11) >>> 0;
    const mantHi = (0x80000000 | (mantHigh20 << 11) | (lo32 >>> 21)) >>> 0;

    return { mantLo, mantHi, signExp: (sign << 15) | (extExp & 0x7FFF) };
}
