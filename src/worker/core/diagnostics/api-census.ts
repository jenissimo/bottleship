/**
 * API call census + silent-stub detector — the companion to stub-registry.ts.
 *
 * stub-registry tracks UNIMPLEMENTED thunks (no JS handler at all → the dispatcher
 * returns ERROR_NOT_SUPPORTED). But the nastier class is the SILENT STUB: a handler
 * that EXISTS and returns a success code (D3D_OK / 0) without doing the real work —
 * `() => D3D_OK`, or one that declares (ctx,mem,args) but ignores them and never
 * writes the out-params the caller reads back. These "pretend to work" and are hell
 * to debug: the game reads uninitialised/garbage data and derails far from the stub.
 *
 * This census records EVERY implemented thunk/COM-method the guest actually calls
 * (deduped, with a hit count + sample caller) and flags the likely silent stubs so
 * `report()` answers "what DX/API did the game use, and which of those are fake?"
 * across ALL modules (DDraw, D3D8, D3D9, D3DX, DInput, …) — not just D3D8.
 *
 * Silent-stub signal:
 *   - arity 0  : `impl.length === 0` → the handler ignores ctx/mem/args entirely
 *                (the `() => D3D_OK` pattern) of an export that takes arguments.
 *   - curated  : SILENT_STUBS holds keys for handlers that DECLARE (ctx,mem,args)
 *                but still don't do the work (can't be caught by arity). Add as found.
 *
 * Zero-alloc on the hot repeat: a repeated call just bumps a counter. Recording is a
 * single Map lookup on the thunk hot path — same cost class as the WinAPI ring.
 */

export interface ApiCallRecord {
    /** "module:Method" (e.g. "d3d8:IDirect3DDevice8_GetLight"). */
    name: string;
    count: number;
    /** Declared parameter count of the JS handler (0 ⇒ ignores ctx/mem/args). */
    arity: number;
    /** True if flagged a likely silent stub (arity 0 or curated). */
    suspectStub: boolean;
    firstCaller: number;
    lastCaller: number;
    /** Monotonic sequence of the last hit (ordering only; no Date/time on the hot path). */
    lastSeq: number;
}

/**
 * Curated keys for handlers that DECLARE args but are still no-ops / don't fill the
 * out-params the caller reads (arity heuristic can't catch these). Grow as the audit
 * finds them. Key = exact thunk name "module:Method".
 */
export const SILENT_STUBS = new Set<string>([
    // D3D8 — return D3D_OK / a constant without real work or without filling out-params.
    "d3d8:IDirect3DDevice8_Reset",            // recreates device/swapchain → we no-op
    "d3d8:IDirect3DDevice8_GetFrontBuffer",   // should copy front buffer to the given surface
    "d3d8:IDirect3DDevice8_ProcessVertices",  // software T&L+lighting → dest VB; if no-op, garbage verts
]);

/**
 * Handlers that take no parameters ON PURPOSE for an export that does: each was checked
 * against the real contract and answers it without reading its arguments (a device class
 * with no devices, a handle that can never be issued, a call Windows itself ignores). They
 * are exempt from the arity signal so the census stays a list worth reading.
 */
export const VERIFIED_PARAMETERLESS = new Set<string>([
    // hid: no HID interface is ever enumerable, so every handle argument is invalid.
    "hid:HidD_GetAttributes", "hid:HidD_GetManufacturerString", "hid:HidD_GetProductString",
    "hid:HidD_GetSerialNumberString", "hid:HidD_GetIndexedString", "hid:HidD_GetPreparsedData",
    "hid:HidD_FreePreparsedData", "hid:HidD_SetFeature", "hid:HidD_GetFeature",
    "hid:HidD_SetNumInputBuffers", "hid:HidD_SetOutputReport", "hid:HidD_GetInputReport",
    "hid:HidP_GetCaps", "hid:HidP_GetButtonCaps", "hid:HidP_GetValueCaps",
    "hid:HidP_MaxDataListLength", "hid:HidP_GetData",
    // user32: no WM_TOUCH is ever delivered, so no touch-input handle exists.
    "user32:GetTouchInputInfo", "user32:CloseTouchInputHandle",
    // imm32: NT's ImmReleaseContext only returns TRUE.
    "imm32:ImmReleaseContext",
    // d3d9: takes only `this`; one adapter.
    "d3d9:IDirect3D9_GetAdapterCount",
]);

/** The one silent-stub rule, shared by the call census and the GetProcAddress census. */
export function isSuspectSilentStub(name: string, arity: number, argCount: number): boolean {
    if (SILENT_STUBS.has(name)) return true;
    return arity === 0 && argCount !== 0 && !VERIFIED_PARAMETERLESS.has(name);
}

/**
 * A FAILED HRESULT is the third kind of silent hole, and the worst to chase: the call is
 * implemented, it answers honestly, and the guest stores the NULL out-param it was handed
 * and derefs it several seconds later in its own code. The census names the API that said
 * no, so "a NULL nobody checked" stops being a reverse-engineering exercise.
 *
 * Only modules whose exports really return HRESULTs are watched — elsewhere a high bit is
 * an ordinary negative return (a handle, a count) and would be a false accusation.
 */
const HRESULT_MODULES = new Set<string>([
    "d3d9", "d3dx9", "d3d8", "d3dx8", "ddraw", "dsound", "dinput", "dinput8",
    "quartz", "dplayx", "dmusic", "amstream", "d3drm", "wined3d",
]);

export interface ApiFailureRecord {
    /** "module:Method". */
    name: string;
    /** The failing HRESULT, unsigned. */
    hr: number;
    count: number;
    firstCaller: number;
    lastCaller: number;
    lastSeq: number;
}

/** A handler that threw: the guest was answered with a failure our code did not intend. */
export interface ThrownHandlerRecord {
    name: string;
    /** Message of the most recent throw. */
    error: string;
    /** What the guest got in EAX, unsigned. */
    returned: number;
    count: number;
    lastCaller: number;
    lastSeq: number;
}

/** Does a failing return from this thunk mean an HRESULT failure? */
export function isHresultThunk(name: string): boolean {
    const colon = name.indexOf(":");
    return colon > 0 && HRESULT_MODULES.has(name.slice(0, colon));
}

class ApiCensus {
    private map = new Map<string, ApiCallRecord>();
    /** Keyed "name|hr" so one export failing two different ways stays two rows. */
    private failures = new Map<string, ApiFailureRecord>();
    private thrown = new Map<string, ThrownHandlerRecord>();
    private seq = 0;

    /** Record one implemented dispatch. `arity` = impl.length (handler param count);
     *  `argCount` = the export's declared argument count (-1 unknown). A handler that
     *  takes nothing is only suspect when the export does take something: GetDesktopWindow
     *  has no arguments to ignore. Hot-path cheap: a Map lookup + a couple of field writes. */
    record(name: string, arity: number, caller: number, argCount: number = -1): void {
        const existing = this.map.get(name);
        if (existing) {
            existing.count++;
            existing.lastCaller = caller >>> 0;
            existing.lastSeq = ++this.seq;
            return;
        }
        this.map.set(name, {
            name,
            count: 1,
            arity: arity | 0,
            suspectStub: isSuspectSilentStub(name, arity, argCount),
            firstCaller: caller >>> 0,
            lastCaller: caller >>> 0,
            lastSeq: ++this.seq,
        });
    }

    /** All recorded calls, most-recently-hit first. */
    list(): ApiCallRecord[] {
        return [...this.map.values()].sort((a, b) => b.lastSeq - a.lastSeq);
    }

    /** Record one FAILED HRESULT. The dispatcher has already gated on the module. */
    recordFailure(name: string, hr: number, caller: number): void {
        const value = hr >>> 0;
        const key = `${name}|${value}`;
        const existing = this.failures.get(key);
        if (existing) {
            existing.count++;
            existing.lastCaller = caller >>> 0;
            existing.lastSeq = ++this.seq;
            return;
        }
        // Unbounded growth is impossible in practice (one row per export/HRESULT pair), but
        // a corrupted name stream must not be able to grow this without limit either.
        if (this.failures.size >= 512) return;
        this.failures.set(key, {
            name, hr: value, count: 1,
            firstCaller: caller >>> 0, lastCaller: caller >>> 0, lastSeq: ++this.seq,
        });
    }

    recordThrown(name: string, error: string, returned: number, caller: number): void {
        const known = this.thrown.get(name);
        if (!known && this.thrown.size >= 512) return;
        this.thrown.set(name, {
            name, error: error.slice(0, 300), returned: returned >>> 0, count: (known?.count ?? 0) + 1,
            lastCaller: caller >>> 0, lastSeq: ++this.seq,
        });
    }

    /** Every handler that threw, most-recent first. */
    thrownList(): ThrownHandlerRecord[] {
        return [...this.thrown.values()].sort((a, b) => b.lastSeq - a.lastSeq);
    }

    /** Every HRESULT failure the guest was handed, most-recent first. */
    failureList(): ApiFailureRecord[] {
        return [...this.failures.values()].sort((a, b) => b.lastSeq - a.lastSeq);
    }

    /** Only the likely silent stubs the guest actually CALLED (most-hit first). */
    suspectStubs(): ApiCallRecord[] {
        return [...this.map.values()].filter(r => r.suspectStub).sort((a, b) => b.count - a.count);
    }

    clear(): void {
        this.map.clear();
        this.failures.clear();
        this.thrown.clear();
    }
}

/** Worker-wide singleton (dispatcher records into it, report()/harness read from it). */
export const apiCensus = new ApiCensus();
