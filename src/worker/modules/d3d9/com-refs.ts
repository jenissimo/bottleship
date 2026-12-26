/**
 * D3D9 COM reference registry: the counts, the finalizers, the backing-store
 * disposers — and nothing else.
 *
 * Deliberately a LEAF module. The WebGPU backend holds real references on every
 * COM object it binds (textures, buffers, shaders), so it needs these functions;
 * importing them from shared-state would close a value-level cycle
 * (shared-state → resource-registry → d3d9-device → shared-state) that only
 * evaluates today because every use sits inside a method body.
 *
 * WHERE THE COUNT LIVES. Real COM keeps an object's refcount inside the object.
 * By default the count of record is a dword in the guest COM
 * block; the Map is then a MIRROR written from the same computed value by the
 * same single writer — never a second, independently-updated copy. That mirror is
 * what the differential oracle (`__d3d9RefcountVerify`) compares against, and it
 * is why flipping either flag mid-run is safe: the accessors below are the only
 * mutators of either store, and a flag transition reseeds the guest words.
 *
 * The point of the move is the FOLLOW-UP: with the count in the object, the
 * AddRef/Release vtable slots can become guest-side `inc [this+off]` stubs that
 * never trap. Storage correctness is the prerequisite, and this file is only that
 * prerequisite — the membership lookup below still costs a Map hit per call, so
 * moving the storage alone is not itself a speedup.
 *
 * BINDINGS ARE NOT PUBLIC REFERENCES. Native D3D9 never lets SetTexture / SetStreamSource /
 * SetIndices / Set*Shader / SetVertexDeclaration / SetRenderTarget / a captured state block show
 * in AddRef/Release's answer: the runtime holds an INTERNAL reference, only the Get* methods
 * AddRef the public count, and an object whose public count reaches zero while still bound
 * stays alive until the last binding lets go (dropping its device reference at the zero, as a
 * device child does — so releasing the device last still destroys it). Under
 * `__d3d9InternalBindingRefs` bindings are counted separately here; without it a binding takes
 * a public reference, the historical behaviour.
 */

import { Mem } from '../../core/memory/mem-accessor';
import { afterRingDrain, applyHeldSetters, heldSettersWaiting, ringDrainActive } from '../../core/thunking/ring-drain';
import { invalidateResourceId, resetResourceIds } from './resource-ids';

/**
 * Guest-block offset of the authoritative refcount. Offset 0 is the vtable
 * pointer (see com-memory's layout); d3d9 keeps every other per-object field in
 * JS registries, so the second dword of the 0x100-byte block is free, and
 * allocateComObject zero-fills the block before trackComObject seeds it at 1.
 *
 * Scoped to d3d9 on purpose: other modules' COM blocks stay opaque, so this is a
 * reservation d3d9 makes of its own objects, not of the shared layout.
 */
export const D3D9_COM_REFCOUNT_OFFSET = 4;

/** A Surface9's third dword: the object whose count its references move (resource-registry's
 *  SurfaceRegistry writes it, guest-ref-stubs reads it). */
export const D3D9_SURFACE_REF_OWNER_OFFSET = 8;

// @participant(d3d9)
const comRefCounts: Map<number, number> = new Map();
// @transient(closures; each object is rebuilt with its own on restore)
const comFinalizers: Map<number, () => void> = new Map();
/** Frees the object's guest allocation; owned by whoever allocated it. */
// @transient(closures; each object is rebuilt with its own on restore)
const comDisposers: Map<number, () => void> = new Map();

interface RefcountFlags {
    /** Opt OUT of the guest block being the count of record (default: guest block wins). */
    __d3d9MirrorRefcount?: boolean;
    /** Maintain both stores and count disagreements (default off). */
    __d3d9RefcountVerify?: boolean;
    /** Device/state-block bindings hold INTERNAL references, not public ones (default off). */
    __d3d9InternalBindingRefs?: boolean;
}
const flags = globalThis as RefcountFlags;

/** Binding references per object. Populated only under `__d3d9InternalBindingRefs`. */
// @participant(d3d9)
const comBindingRefs: Map<number, number> = new Map();
/** Sum of comBindingRefs, so the default mode's binding release costs no Map lookup. */
// @participant(d3d9)
let bindingRefsHeld = 0;
/** Device child -> the device its creation reference retains (registerDeviceChildFinalizer). */
// @participant(d3d9)
const comParents: Map<number, number> = new Map();
/** Children that reached public zero while bound: their device reference is already dropped. */
// @participant(d3d9)
const parentDetached: Set<number> = new Set();

/**
 * Read at every binding ACQUIRE, so one boot can A/B both. Release does not consult it: it
 * drops an internal reference when the object has one and a public one otherwise, which keeps
 * a mid-run flip balanced in both directions (counts are fungible, and consuming the internal
 * ones first can only keep an object alive longer, never destroy it early).
 */
function internalBindingRefsWanted(): boolean {
    return flags.__d3d9InternalBindingRefs === true;
}

/**
 * Real COM keeps the count inside the object, and so do we now: the guest block is the count
 * of record unless `__d3d9MirrorRefcount` asks for the old JS-Map-authoritative behaviour.
 * The differential oracle below compares the guest and JS counts, including the 1->0
 * destruction path, so both modes must agree on object lifetime.
 */
function guestRefcountWanted(): boolean {
    return !flags.__d3d9MirrorRefcount;
}

// @transient(follows the flags and is reseeded by syncStorageMode)
let guestStoreLive = false;
/**
 * Latched by the guest-side AddRef stub. Once guest code is
 * incrementing the word itself, the guest block is the count of record whatever the flag
 * says, and the JS mirror is knowingly behind between two JS-visible calls — so the flag may
 * not be allowed to hand authority back to a mirror that missed increments, and the mirror
 * comparison stops being an oracle and would only manufacture "disagreements".
 */
// @transient(latched again by the guest AddRef stub registration at init)
let guestStorePinned = false;
// @transient(diagnostic counter; a load restarts it)
let oracleChecked = 0;
// @transient(diagnostic counter; a load restarts it)
let oracleMismatch = 0;
// @transient(diagnostic counter; a load restarts it)
let oracleFirst: string | null = null;
/** Objects whose guest block could not be read — see currentCount. */
// @transient(diagnostic counter; a load restarts it)
let guestUnreadable = 0;

/**
 * The guest word, or `undefined` when it cannot be read.
 *
 * The distinction is load-bearing now that the guest block is the count of record by DEFAULT:
 * coercing an unreadable word to 0 says "this object is dead", which is the worst possible
 * wrong answer and is indistinguishable from a real zero. Every caller must decide what to do
 * with "no answer" rather than be handed a plausible one.
 */
function readGuestCount(key: number): number | undefined {
    const v = Mem.readUint32(key + D3D9_COM_REFCOUNT_OFFSET);
    return (v === undefined || v === null) ? undefined : v >>> 0;
}

function writeGuestCount(key: number, value: number): void {
    Mem.writeUint32(key + D3D9_COM_REFCOUNT_OFFSET, value >>> 0);
}

/**
 * Follow the LIVE flags. Read per call rather than latched at construction so one
 * boot can A/B both storages; a transition into guest storage reseeds every
 * tracked object's word from the mirror, so no object can be left with a stale
 * count by a flag flipped in the middle of a run.
 */
function syncStorageMode(): void {
    const want = guestStorePinned || guestRefcountWanted() || !!flags.__d3d9RefcountVerify;
    if (want === guestStoreLive) return;
    guestStoreLive = want;
    if (want) for (const [key, n] of comRefCounts) writeGuestCount(key, n);
}

/**
 * The count to mutate. Under verify BOTH stores are read and disagreements
 * counted; the authoritative one is still chosen by __d3d9MirrorRefcount, so
 * verify alone changes nothing the guest can observe.
 */
function currentCount(key: number, mirrored: number): number {
    if (!guestStoreLive) return mirrored;
    const guest = readGuestCount(key);
    if (guest === undefined) {
        // Unreadable guest word: the mirror is the only answer there is. Counted, because a
        // COM object whose block is not in readable guest memory is a real anomaly and a
        // silent fallback here would hide it.
        guestUnreadable++;
        return mirrored;
    }
    if (flags.__d3d9RefcountVerify && !guestStorePinned) {
        oracleChecked++;
        if (guest !== mirrored) {
            oracleMismatch++;
            if (oracleFirst === null) {
                oracleFirst = `0x${key.toString(16)}: guest=${guest} js=${mirrored}`;
            }
        }
    }
    return (guestStorePinned || guestRefcountWanted()) ? guest : mirrored;
}

/**
 * Move a pinned count. Guest code moves the same word between two calls, so the mirror is
 * behind anyway and is left there; null (not pinned, or a word that cannot be reached) sends
 * the caller to the two-store path, which counts the unreadable case.
 */
function movePinnedCount(key: number, delta: number): number | null {
    return guestStorePinned ? Mem.addUint32(key + D3D9_COM_REFCOUNT_OFFSET, delta) : null;
}

/** The ONE writer of the count on the two-store path, in whichever stores are live. */
function storeCount(key: number, next: number): void {
    comRefCounts.set(key, next);
    if (guestStoreLive) writeGuestCount(key, next);
}

/**
 * The ONE place an object stops existing — `releaseComRef`'s 1->0 transition, the last
 * `releaseBindingRef` of an object already at public zero, and `forgetComObject` all land here,
 * and the guest-side Release stub declines at a count of 1, so no destruction bypasses it. That is why the pointer->id invalidation lives here and not at the
 * six call sites: the block is about to be recyclable, and an id table still naming it would
 * dispatch into whoever takes the block next.
 */
function dropCount(key: number): void {
    comRefCounts.delete(key);
    if (guestStoreLive) writeGuestCount(key, 0);
    invalidateResourceId(key);
}

/**
 * Differential oracle readout. `checked: 0` means the oracle never ran — not that
 * it passed; a run is evidence only when `checked` is large AND `mismatch` is 0.
 */
export function d3d9RefcountStorageStats(reset = false): {
    guestAuthoritative: boolean;
    verify: boolean;
    guestStoreLive: boolean;
    guestStorePinned: boolean;
    tracked: number;
    guestUnreadable: number;
    checked: number;
    mismatch: number;
    firstMismatch: string | null;
    verdict: string;
} {
    const out = {
        guestAuthoritative: guestStorePinned || guestRefcountWanted(),
        verify: !!flags.__d3d9RefcountVerify,
        guestStoreLive,
        guestStorePinned,
        tracked: comRefCounts.size,
        guestUnreadable,
        checked: oracleChecked,
        mismatch: oracleMismatch,
        firstMismatch: oracleFirst,
        verdict: guestStorePinned
            ? 'not applicable: the guest AddRef stub owns the word, the mirror lags by design'
            : (oracleChecked === 0
                ? 'oracle did not run'
                : (oracleMismatch === 0 ? 'agree' : 'DISAGREE')),
    };
    if (reset) { oracleChecked = 0; oracleMismatch = 0; oracleFirst = null; guestUnreadable = 0; }
    return out;
}

/**
 * The guest word as it stands RIGHT NOW, for the AddRef/Release stub oracles.
 *
 * They need it because their own trap displaces what they measure: the guest
 * trampoline reads the word, then OUT-traps, and `handlePortWrite` drains the
 * WBUF ring before dispatching — and a drain handler (SetTexture releasing the
 * previously bound texture, say) can mutate this very count. The live stub
 * causes no trap and therefore no drain, so a prediction that disagrees with
 * the JS answer by exactly the drain's own delta is an artifact of running the
 * oracle, not a defect in the stub. Reading the word here is what lets the
 * oracle tell the two apart instead of reporting an unexplained mismatch.
 *
 * Returns **-1**, not 0, when there is no informative word: the mirror is
 * authoritative, or the object is not tracked at all. A sentinel rather than a
 * count because 0 is the answer JS gives for an untracked pointer, and an oracle
 * that accepted `answer === word` there would excuse every prediction it could
 * not explain — a check that cannot fail.
 */
export function readComRefGuestWord(ptr: number): number {
    const key = ptr >>> 0;
    if (!guestStoreLive || !comRefCounts.has(key)) return -1;
    return readGuestCount(key) ?? -1;
}

/**
 * Latch the guest block as the count of record for good. Called by the guest AddRef stub's
 * registration: once guest code increments the word with no JS in the loop, a flag flip back
 * to the mirror would silently drop every increment the stub made.
 */
export function pinGuestRefcountStore(): void {
    guestStorePinned = true;
    syncStorageMode();
}

/** Test hook: undo the latch (there is no runtime path that should). */
export function unpinGuestRefcountStoreForTests(): void {
    guestStorePinned = false;
    syncStorageMode();
}

/** Seed a freshly allocated COM object at refcount 1 (the creator's reference). */
export function trackComObject(ptr: number, dispose?: () => void): void {
    const key = ptr >>> 0;
    syncStorageMode();
    // A recycled block is a new object: nothing it inherits from the previous occupant is its.
    dropBindingState(key);
    storeCount(key, 1);
    if (dispose) comDisposers.set(key, dispose);
}

export function addComRef(ptr: number): number | undefined {
    const key = ptr >>> 0;
    const mirrored = comRefCounts.get(key);
    if (mirrored === undefined) return undefined;
    let next = movePinnedCount(key, 1);
    if (next === null) {
        syncStorageMode();
        next = currentCount(key, mirrored) + 1;
        storeCount(key, next);
    }
    if (parentDetached.size !== 0) reattachParent(key);
    return next;
}

export function releaseComRef(ptr: number): number | undefined {
    const key = ptr >>> 0;
    const mirrored = comRefCounts.get(key);
    if (mirrored === undefined) return undefined;
    // Signed: a word already at zero must not read as a huge count.
    let next = movePinnedCount(key, -1);
    if (next !== null) next |= 0;
    else {
        syncStorageMode();
        next = currentCount(key, mirrored) - 1;
        if (next > 0) storeCount(key, next);
    }
    if (next > 0) {
        // The guest AddRef stub can lift a count off zero without JS seeing it.
        if (parentDetached.size !== 0) reattachParent(key);
        return next;
    }
    if (bindingRefsHeld !== 0 && comBindingRefs.has(key)) {
        // Public zero while bound: the object lives until unbound, its device reference does not.
        storeCount(key, 0);
        detachParent(key);
        return 0;
    }
    destroyUnreferenced(key);
    return 0;
}

/**
 * The last reference is gone. Inside a ring drain that is not final: a Release answered in guest
 * code is counted at once, a binding still in the ring is not, so for `bind(other), bind(A),
 * A->Release()` the count of a bound A passes through zero before its new binding is taken.
 * Nor is it final while a split front holds a setter back that binds the object.
 */
function destroyUnreferenced(key: number): void {
    const destroyIfStill = (): void => {
        if (getComRefCount(key) === 0 && !comBindingRefs.has(key)) destroyComObject(key);
    };
    if (ringDrainActive()) {
        storeCount(key, 0);
        afterRingDrain(destroyIfStill);
        return;
    }
    if (heldSettersWaiting()) {
        storeCount(key, 0);
        applyHeldSetters();
        destroyIfStill();
        return;
    }
    destroyComObject(key);
}

function destroyComObject(key: number): void {
    dropCount(key);
    // Unregister before running: a finalizer that reaches back here (forgetComObject
    // on a subresource, a parent release) must not re-enter this object's teardown.
    const finalizer = comFinalizers.get(key);
    comFinalizers.delete(key);
    const dispose = comDisposers.get(key);
    comDisposers.delete(key);
    try {
        finalizer?.();
    } finally {
        dispose?.();
    }
}

/**
 * Take the reference a device binding (or a captured state block) holds. Returns false for a
 * pointer that is not a live object, in which case nothing was taken and nothing may be released.
 */
export function addBindingRef(ptr: number): boolean {
    const key = ptr >>> 0;
    if (!internalBindingRefsWanted()) return addComRef(key) !== undefined;
    if (!comRefCounts.has(key)) return false;
    comBindingRefs.set(key, (comBindingRefs.get(key) ?? 0) + 1);
    bindingRefsHeld++;
    return true;
}

/** Drop one binding reference; the last one destroys an object already at public zero. */
export function releaseBindingRef(ptr: number): void {
    const key = ptr >>> 0;
    if (bindingRefsHeld !== 0) {
        const held = comBindingRefs.get(key);
        if (held !== undefined) {
            bindingRefsHeld--;
            if (held > 1) {
                comBindingRefs.set(key, held - 1);
                return;
            }
            comBindingRefs.delete(key);
            const mirrored = comRefCounts.get(key);
            if (mirrored === undefined) return;
            syncStorageMode();
            if (currentCount(key, mirrored) === 0) destroyUnreferenced(key);
            return;
        }
    }
    releaseComRef(key);
}

/**
 * Hand a binding the public reference its caller already owns — an implicit object created
 * for the slot, which native D3D9 creates at public count 0.
 */
export function adoptBindingRef(ptr: number): void {
    if (!internalBindingRefsWanted()) return;
    if (addBindingRef(ptr)) releaseComRef(ptr);
}

function detachParent(key: number): void {
    const parent = comParents.get(key);
    if (parent === undefined || parentDetached.has(key)) return;
    parentDetached.add(key);
    // Last: this may destroy the device, whose unbinding destroys this object.
    releaseComRef(parent);
}

function reattachParent(key: number): void {
    if (!parentDetached.delete(key)) return;
    const parent = comParents.get(key);
    if (parent !== undefined && addComRef(parent) === undefined) comParents.delete(key);
}

function dropBindingState(key: number): void {
    const held = comBindingRefs.get(key);
    if (held !== undefined) {
        bindingRefsHeld -= held;
        comBindingRefs.delete(key);
    }
    comParents.delete(key);
    parentDetached.delete(key);
}

/**
 * Binding-reference readout. `pendingDestruction` counts objects the app has released to zero
 * that a binding still keeps alive — legal in D3D9, and the case the default mode cannot express.
 */
export function d3d9BindingRefStats(): {
    internal: boolean;
    boundObjects: number;
    bindingRefs: number;
    pendingDestruction: number;
    devicesDetached: number;
} {
    let pendingDestruction = 0;
    for (const key of comBindingRefs.keys()) {
        const mirrored = comRefCounts.get(key);
        if (mirrored !== undefined && effectiveCount(key, mirrored) === 0) pendingDestruction++;
    }
    return {
        internal: internalBindingRefsWanted(),
        boundObjects: comBindingRefs.size,
        bindingRefs: bindingRefsHeld,
        pendingDestruction,
        devicesDetached: parentDetached.size,
    };
}

export function registerComFinalizer(ptr: number, finalizer: () => void): void {
    comFinalizers.set(ptr >>> 0, finalizer);
}

/**
 * Keep a D3D9 device alive while one of its child COM objects is publicly referenced — real
 * D3D9 holds a device reference for every resource, state block and shader it created, and
 * drops it when the child's public count reaches zero even if a binding keeps the child alive
 * (see detachParent). The finally block guarantees a balanced parent reference even if a
 * resource-specific cleanup path throws.
 */
export function registerDeviceChildFinalizer(
    childPtr: number,
    devicePtr: number,
    finalizer: () => void,
): void {
    const child = childPtr >>> 0;
    const retainedDevice = addComRef(devicePtr) !== undefined;
    if (retainedDevice) comParents.set(child, devicePtr >>> 0);
    registerComFinalizer(child, () => {
        try {
            finalizer();
        } finally {
            const detached = parentDetached.delete(child);
            comParents.delete(child);
            if (retainedDevice && !detached) releaseComRef(devicePtr);
        }
    });
}

export interface ComRefsState {
    counts: Array<[number, number]>;
    bindings: Array<[number, number]>;
    parents: Array<[number, number]>;
    detached: number[];
}

function effectiveCount(key: number, mirrored: number): number {
    if (!guestStoreLive || !(guestStorePinned || guestRefcountWanted())) return mirrored;
    return readGuestCount(key) ?? mirrored;
}

export function captureComRefs(): ComRefsState {
    syncStorageMode();
    return {
        counts: [...comRefCounts].map(([k, n]) => [k, effectiveCount(k, n)] as [number, number]).sort((a, b) => a[0] - b[0]),
        bindings: [...comBindingRefs].sort((a, b) => a[0] - b[0]),
        parents: [...comParents].sort((a, b) => a[0] - b[0]),
        detached: [...parentDetached].sort((a, b) => a - b),
    };
}

export function restoreComRefs(state: ComRefsState): void {
    syncStorageMode();
    comRefCounts.clear();
    comBindingRefs.clear();
    comParents.clear();
    parentDetached.clear();
    bindingRefsHeld = 0;
    for (const [key, n] of state.counts) storeCount(key, n);
    for (const [key, n] of state.bindings) {
        comBindingRefs.set(key, n);
        bindingRefsHeld += n;
    }
    for (const [child, parent] of state.parents) comParents.set(child, parent);
    for (const key of state.detached) parentDetached.add(key);
}

export function liveComObjects(): number[] {
    return [...comRefCounts.keys()].sort((a, b) => a - b);
}

export function hasComFinalizer(ptr: number): boolean {
    return comFinalizers.has(ptr >>> 0);
}

export function comRefTableSizes(): { counts: number; finalizers: number; disposers: number; bindings: number; parents: number } {
    return {
        counts: comRefCounts.size,
        finalizers: comFinalizers.size,
        disposers: comDisposers.size,
        bindings: comBindingRefs.size,
        parents: comParents.size,
    };
}

export function dropComRefsForRestore(): void {
    comRefCounts.clear();
    comFinalizers.clear();
    comDisposers.clear();
    comBindingRefs.clear();
    bindingRefsHeld = 0;
    comParents.clear();
    parentDetached.clear();
    resetResourceIds();
}

/** Drop an object outright (an implicit subresource dying with its owner). */
export function forgetComObject(ptr: number): void {
    const key = ptr >>> 0;
    syncStorageMode();
    dropBindingState(key);
    dropCount(key);
    comFinalizers.delete(key);
    const dispose = comDisposers.get(key);
    comDisposers.delete(key);
    dispose?.();
}

export function getComRefCount(ptr: number): number | undefined {
    const key = ptr >>> 0;
    const mirrored = comRefCounts.get(key);
    if (mirrored === undefined) return undefined;
    syncStorageMode();
    return currentCount(key, mirrored);
}

/**
 * Run every outstanding finalizer once and drop the registry. Module reset must
 * go through here: the finalizers are what return GPU textures, VB/IB and WASM
 * block slots, and a reused WebGPU device would otherwise inherit all of them.
 * Guest allocations are NOT disposed — the address space goes with the session.
 */
export function drainComFinalizers(): void {
    const pending = [...comFinalizers.values()];
    comFinalizers.clear();
    for (const finalizer of pending) {
        try {
            finalizer();
        } catch {
            /* one broken finalizer must not strand the rest */
        }
    }
    if (guestStoreLive) for (const key of comRefCounts.keys()) writeGuestCount(key, 0);
    comRefCounts.clear();
    comDisposers.clear();
    comBindingRefs.clear();
    bindingRefsHeld = 0;
    comParents.clear();
    parentDetached.clear();
    // Every object just ceased to exist without passing through dropCount.
    resetResourceIds();
}
