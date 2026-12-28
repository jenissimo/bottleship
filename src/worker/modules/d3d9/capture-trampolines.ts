// Guest-side WBUF-ring trampoline emitters for high-volume D3D9 setter/draw paths:
// value-shadow skip, state-block shadow copy, struct-capture and DrawPrimitiveUP capture.
// Codegen primitives are module-agnostic; registrations are the D3D9 device wave.
// Byte layout pinned by tools/tests/thunk-stub-emitters.test.ts.
// Caller: thunk-dispatcher's register*WriteBufferFunction family, passing
// ThunkMemoryManager.stubAllocator.

import { Logger, LogCategory } from '../../core/logger';
import { stubsPreserveEflags, type StubAllocator } from '../../core/thunking/thunk-memory-manager';

/** this, Offset, Size, ppData, Flags. */
export const MAPPED_LOCK_ARGS = 5;

/** "Unknown" in a shadow slot: the next set of that slot passes through. */
export const SHADOW_SENTINEL = 0x80000000;

/**
 * Describes a high-volume, idempotent stdcall setter that a module wants to short-circuit in
 * guest code via {@link writeShadowTrampoline}. Module-agnostic: the module
 * supplies the arg layout and the slot-folding rule; core only emits codegen from it.
 */
export interface ShadowTrampolineSpec {
    /** Total stdcall args (e.g. 3 for SetRenderState this/State/Value). */
    argCount: number;
    /** 0-based stdcall-arg index of the value to compare/shadow (e.g. 2 = Value). */
    valueArgIndex: number;
    /** Shadow table size (entries); must cover every reachable folded slot index. */
    slotCount: number;
    /**
     * Key args folded into the shadow slot: `slot = OR( (arg[argIndex] < max ? arg : →ring) << shift )`.
     * Each part is range-guarded to `< max` (out-of-range falls back to the ring-write path).
     * e.g. SetRenderState: [{argIndex:1, shift:0, max:256}];
     *      SetSamplerState: [{argIndex:1, shift:4, max:16}, {argIndex:2, shift:0, max:16}].
     */
    keyParts: Array<{ argIndex: number; shift: number; max: number }>;
}

/**
 * GENERIC guest-side value-shadow trampoline emitter. Given a {@link ShadowTrampolineSpec},
 * emits an x86 trampoline that compares an incoming "value" argument against a per-owner
 * shadow table in guest RAM and RETs immediately (EAX = 0) on a match — no WBUF ring entry,
 * no JS drain, no downstream work. On a real change it updates the shadow and falls through
 * to the SAME ring-write as the generic WBUF trampoline (writeWriteBufTrampolines).
 *
 * This is a pure codegen primitive — it knows nothing about D3D9 (or any module). Callers
 * (a module registering its own high-volume idempotent setters) supply the arg layout, the
 * Value-arg index, and how to fold the key args into a shadow slot. The classic instance is a
 * COM `this`-keyed render/sampler state setter, but nothing here is graphics-specific.
 *
 * Coherence invariant the caller must uphold (the only way to behave wrong): the shadow must
 * NEVER report equality when the real state differs. The shadow starts at a SENTINEL so the
 * first set of every slot passes through; the caller re-seeds/invalidates it on any external
 * state reset. Every 32-bit pattern is a legal state value, the sentinel included, so a set
 * of the sentinel value itself is never skipped. The single-owner fast path (lastOwnerGlobal)
 * routes any other/unknown owner straight to the ring-write (no shadow), keeping it generic and
 * safe for multi-owner cases.
 *
 * On entry the setter's OUT-trap stub prologue has already run `mov eax, funcId`, so
 * EAX = funcId and the stdcall args are on the stack at [ESP+4..]. The caller points the
 * setter's stub JMP at the returned `trampAddr` (in place of the generic trampoline) when
 * enabled, and restores the generic target to disable (pure A/B). The returned code region
 * should be registered non-preemptible (the shadow cmp/mov RMW must not interleave a quantum
 * switch), mirroring the heap/getc inline stubs.
 *
 * @param lastOwnerGlobal guest-RAM addr of a shared u32 holding the "active owner" pointer
 *        (e.g. the bound COM device `this`); the caller owns/seeds it. Args matched against it
 *        come from stdcall arg 0. Pass 0 to disable the owner gate (always shadow).
 * @param liveTable data region of a table already in use for this setter, with the same
 *        slotCount: the new code compares against it as it stands. Slot addresses then survive a
 *        re-registration, which state-block shadow lists depend on. 0 allocates a fresh table.
 */
export function writeShadowTrampoline(
    allocator: StubAllocator,
    getMemory: () => Uint8Array,
    ctrlAddr: number,
    dataBase: number,
    capacity: number,
    lastOwnerGlobal: number,
    spec: ShadowTrampolineSpec,
    liveTable = 0,
): {
    trampAddr: number; shadowBase: number; slotCount: number; sentinel: number;
    skipCounterAddr: number;
    dataRegionBase: number; dataRegionEnd: number;
    codeRegionBase: number; codeRegionEnd: number;
} {
    const { argCount, valueArgIndex, slotCount, keyParts } = spec;

    // --- shadow table in guest RAM (THUNK_DATA, rw): [+0]=u32 skip counter, [+4..]=slots ---
    // The skip is invisible to JS by design (the trampoline RETs in guest code), so the
    // trampoline bumps this counter on each skip — the only direct A/B signal of the win.
    const DATA_SIZE = 4 + slotCount * 4;
    const dataRegionBase = liveTable || allocator.alloc(DATA_SIZE, 'THUNK_DATA', 'rw');
    const skipCounterAddr = dataRegionBase;
    const shadowBase = dataRegionBase + 4;
    if (!liveTable) {
        const m = getMemory();
        const d = new DataView(m.buffer, m.byteOffset, m.byteLength);
        d.setUint32(skipCounterAddr, 0, true);
        for (let i = 0; i < slotCount; i++) d.setUint32(shadowBase + i * 4, SHADOW_SENTINEL, true);
    }

    // --- code region (THUNK_CODE, rx) ---
    const CODE_SIZE = 256;
    const codeRegionBase = allocator.alloc(CODE_SIZE, 'THUNK_CODE', 'rx');
    const mem = getMemory();
    const dv = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    let off = codeRegionBase;
    const w8 = (v: number) => { mem[off++] = v & 0xFF; };
    const w32 = (v: number) => { dv.setUint32(off, v >>> 0, true); off += 4; };
    // cmp r/m32 (EDX or ECX) against an unsigned bound — imm8 form when it fits.
    const cmpEdxImm = (m: number) => { if (m <= 0x7F) { w8(0x83); w8(0xFA); w8(m); } else { w8(0x81); w8(0xFA); w32(m); } };
    const cmpEcxImm = (m: number) => { if (m <= 0x7F) { w8(0x83); w8(0xF9); w8(m); } else { w8(0x81); w8(0xF9); w32(m); } };
    const capacityLimit = capacity - 36;
    const stride = (argCount + 1) * 4;
    const retPop = argCount * 4;
    const pf = stubsPreserveEflags() ? 4 : 0;
    // After edx/ebx/ecx (+ optional flags) + retAddr, stdcall args are at [ESP+16+pf + i*4].
    const argDisp = (i: number) => 16 + pf + i * 4;
    const valueDisp = argDisp(valueArgIndex);

    const trampStart = off;
    const ringPatch: number[] = []; // rel32 sites → .ringwrite (owner mismatch / out-of-range)

    // [pushfd]; push edx; push ebx; push ecx
    if (pf) w8(0x9C);
    w8(0x52); w8(0x53); w8(0x51);

    // Owner gate: mov ebx,[esp+arg0]; cmp ebx,[lastOwnerGlobal]; jne .ringwrite
    if (lastOwnerGlobal !== 0) {
        w8(0x8B); w8(0x5C); w8(0x24); w8(argDisp(0));
        w8(0x3B); w8(0x1D); w32(lastOwnerGlobal);
        w8(0x0F); w8(0x85); ringPatch.push(off); w32(0);
    }

    // Compute shadow slot into EDX = OR over keyParts of (arg[part] range-guarded) << shift.
    // A spec with no key parts is a SINGLE-slot shadow (the whole setter is one piece of
    // state, e.g. SetVertexShader): EDX must still be zeroed — it holds the caller's value
    // at this point, and the compare below indexes the table with it.
    if (keyParts.length === 0) { w8(0x31); w8(0xD2); }  // xor edx, edx
    for (let pi = 0; pi < keyParts.length; pi++) {
        const part = keyParts[pi];
        if (pi === 0) {
            // mov edx, [esp+disp]
            w8(0x8B); w8(0x54); w8(0x24); w8(argDisp(part.argIndex));
            cmpEdxImm(part.max);
            // jae .ringwrite
            w8(0x0F); w8(0x83); ringPatch.push(off); w32(0);
            if (part.shift) { w8(0xC1); w8(0xE2); w8(part.shift); } // shl edx, shift
        } else {
            // mov ecx, [esp+disp]
            w8(0x8B); w8(0x4C); w8(0x24); w8(argDisp(part.argIndex));
            cmpEcxImm(part.max);
            // jae .ringwrite
            w8(0x0F); w8(0x83); ringPatch.push(off); w32(0);
            if (part.shift) { w8(0xC1); w8(0xE1); w8(part.shift); } // shl ecx, shift
            w8(0x09); w8(0xCA);                                     // or edx, ecx
        }
    }

    // mov ecx,[esp+valueDisp]; mov ebx,shadowBase; cmp [ebx+edx*4],ecx; je .skip; mov [ebx+edx*4],ecx
    w8(0x8B); w8(0x4C); w8(0x24); w8(valueDisp);
    w8(0xBB); w32(shadowBase);
    w8(0x39); w8(0x0C); w8(0x93);
    w8(0x0F); w8(0x84); const skipPatch = off; w32(0);
    w8(0x89); w8(0x0C); w8(0x93);

    // .ringwrite: (identical to the generic scalar trampoline; EAX still = funcId)
    const ringAddr = off;
    w8(0x8B); w8(0x15); w32(ctrlAddr);                 // mov edx, [ctrlAddr]
    w8(0x81); w8(0xFA); w32(capacityLimit);            // cmp edx, capacityLimit
    w8(0x0F); w8(0x8D); const ovfPatch = off; w32(0);  // jge .overflow
    w8(0xBB); w32(dataBase);                           // mov ebx, dataBase
    w8(0x03); w8(0xDA);                                // add ebx, edx
    w8(0x89); w8(0x03);                                // mov [ebx], eax (funcId)
    for (let i = 0; i < argCount; i++) {
        w8(0x8B); w8(0x44); w8(0x24); w8(argDisp(i));  // mov eax, [esp+arg i]
        w8(0x89); w8(0x43); w8((i + 1) * 4);           // mov [ebx+(i+1)*4], eax
    }
    w8(0x83); w8(0x05); w32(ctrlAddr); w8(stride);     // add dword [ctrlAddr], stride

    // .tail: pop ecx; pop ebx; pop edx; mov edx,0xB077; xor eax,eax; [popfd]; ret retPop
    w8(0x59); w8(0x5B); w8(0x5A);
    w8(0xBA); w32(0xB077);
    w8(0x31); w8(0xC0);
    if (pf) w8(0x9D);
    w8(0xC2); w8(retPop & 0xFF); w8((retPop >> 8) & 0xFF);

    // .skip: cmp ecx,SENTINEL; je .ringwrite; inc [skipCounter]; pop ecx; pop ebx; pop edx;
    //        xor eax,eax; [popfd]; ret retPop
    const skipAddr = off;
    w8(0x81); w8(0xF9); w32(SHADOW_SENTINEL);
    w8(0x0F); w8(0x84); ringPatch.push(off); w32(0);
    w8(0xFF); w8(0x05); w32(skipCounterAddr);  // inc dword [skipCounterAddr]
    w8(0x59); w8(0x5B); w8(0x5A);
    w8(0x31); w8(0xC0);
    if (pf) w8(0x9D);
    w8(0xC2); w8(retPop & 0xFF); w8((retPop >> 8) & 0xFF);

    // .overflow: pop ecx; pop ebx; pop edx; [popfd]; mov edx,0xB077; out dx,eax; ret retPop
    const ovfAddr = off;
    w8(0x59); w8(0x5B); w8(0x5A);
    if (pf) w8(0x9D);
    w8(0xBA); w32(0xB077);
    w8(0xEF);
    w8(0xC2); w8(retPop & 0xFF); w8((retPop >> 8) & 0xFF);

    for (const p of ringPatch) dv.setInt32(p, ringAddr - (p + 4), true);
    dv.setInt32(skipPatch, skipAddr - (skipPatch + 4), true);
    dv.setInt32(ovfPatch, ovfAddr - (ovfPatch + 4), true);
    if (off > codeRegionBase + CODE_SIZE) throw new Error('writeShadowTrampoline: code overflow');

    Logger.log(LogCategory.SYSTEM,
        `Shadow trampoline emitted: 0x${trampStart.toString(16)} ` +
        `(argCount=${argCount} valueArg=${valueArgIndex} slots=${slotCount} shadow@0x${shadowBase.toString(16)})`);

    return {
        trampAddr: trampStart, shadowBase, slotCount, sentinel: SHADOW_SENTINEL,
        skipCounterAddr,
        dataRegionBase, dataRegionEnd: dataRegionBase + DATA_SIZE,
        codeRegionBase, codeRegionEnd: codeRegionBase + CODE_SIZE,
    };
}

/**
 * A method that returns `value` in guest code while the dword at `gateAddr` is non-zero, and
 * takes the OUT trap otherwise. EAX holds the functionId on entry, as the stub's first
 * instruction left it.
 */
export function writeGatedReturnTrampoline(
    allocator: StubAllocator,
    getMemory: () => Uint8Array,
    spec: { gateAddr: number; value: number; popBytes: number },
): number {
    const CODE_SIZE = 40;
    const base = allocator.alloc(CODE_SIZE, 'THUNK_CODE', 'rx');
    const mem = getMemory();
    const pf = stubsPreserveEflags();
    const u32 = (v: number) => [v & 0xFF, (v >>> 8) & 0xFF, (v >>> 16) & 0xFF, (v >>> 24) & 0xFF];
    const popfd = pf ? [0x9D] : [];
    const ret = [0xC2, spec.popBytes & 0xFF, (spec.popBytes >> 8) & 0xFF];
    const answer = [...popfd, 0xB8, ...u32(spec.value), ...ret];              // mov eax, value ; ret N
    const code = [
        ...(pf ? [0x9C] : []),                                                 // pushfd
        0x83, 0x3D, ...u32(spec.gateAddr), 0x00,                               // cmp dword [gate], 0
        0x74, answer.length,                                                   // jz .trap
        ...answer,
        ...popfd, 0xBA, ...u32(0xB077), 0xEF, ...ret,                          // .trap: mov edx, 0xB077 ; out dx, eax
    ];
    if (code.length > CODE_SIZE) throw new Error('writeGatedReturnTrampoline: code overflow');
    mem.set(code, base);
    return base;
}

/**
 * GENERIC guest-side INC-AND-RETURN trampoline for a COM AddRef whose refcount lives in the
 * object itself (`this[fieldOffset]`), the layout real COM uses. The whole method becomes
 * `inc [this+off]; mov eax,[this+off]; ret 4` in guest code — no OUT trap, no JS at all —
 * which is the point: a trivial crossing costs microseconds and this one is 40% of every
 * WASM exit an in-game D3D9 title makes.
 *
 * VALIDITY. `this` is only trusted when its vptr still equals the dword at
 * `expectVtableAddr` (the module publishes the interface's installed vtable address there,
 * and 0 while none is published, which routes everything to the OUT trap). That is what
 * keeps a stale pointer from silently incrementing a recycled block: a block recycled into
 * a DIFFERENT interface no longer carries this vtable, and a poisoned one carries the
 * released-COM trap's. A block recycled into the SAME interface is not a new hazard — the
 * JS handler's address-keyed registry increments the new object there too — and a freed
 * block not yet recycled takes a write that allocateComObject's zero-fill erases.
 *
 * OWNER (`ownerField`): an object that keeps no count of its own names the one that does. The
 * gate stays on `this`; the word it holds is ours, so the object it names is live while `this` is.
 *
 * VERIFY MODE (`predictAddr !== 0`) mutates NOTHING: it computes the value the real stub
 * WOULD have returned, stores it at `predictAddr` (with a validity byte at `predictAddr+4`),
 * and falls through to the OUT trap so the JS handler still does the work and can compare.
 * That runs both paths on every real call, which is the only honest evidence.
 */
export function writeIncRefStubTrampoline(
    allocator: StubAllocator,
    getMemory: () => Uint8Array,
    spec: {
        fieldOffset: number;
        popBytes: number;
        expectVtableAddr: number;
        /** `this[ownerField]` names the object whose count moves; 0 there traps. */
        ownerField?: number;
        /** 0 = live stub; non-zero = non-mutating oracle writing its prediction here. */
        predictAddr?: number;
    },
): { trampAddr: number; codeRegionBase: number; codeRegionEnd: number } {
    const { fieldOffset, popBytes, expectVtableAddr } = spec;
    const predictAddr = spec.predictAddr ?? 0;
    if (fieldOffset < 0 || fieldOffset > 0x7f) {
        throw new Error(`writeIncRefStubTrampoline: fieldOffset ${fieldOffset} needs a disp8`);
    }
    const ownerField = spec.ownerField;
    if (ownerField !== undefined && (ownerField < 0 || ownerField > 0x7f)) {
        throw new Error(`writeIncRefStubTrampoline: ownerField ${ownerField} needs a disp8`);
    }
    const CODE_SIZE = 96;
    const codeRegionBase = allocator.alloc(CODE_SIZE, 'THUNK_CODE', 'rx');
    const mem = getMemory();
    const dv = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    let off = codeRegionBase;
    const w8 = (v: number) => { mem[off++] = v & 0xFF; };
    const w32 = (v: number) => { dv.setUint32(off, v >>> 0, true); off += 4; };
    const outPatch: number[] = [];
    const pf = stubsPreserveEflags() ? 4 : 0;

    const trampAddr = off;
    // [pushfd]; push ecx; push edx — with retAddr, `this` sits at [esp+12+pf].
    if (pf) w8(0x9C);
    w8(0x51); w8(0x52);
    if (predictAddr) {
        w8(0xC6); w8(0x05); w32(predictAddr + 4); w8(0x00);   // mov byte [predict+4], 0
    }
    w8(0x8B); w8(0x4C); w8(0x24); w8(12 + pf);                // mov ecx, [esp+this]
    w8(0x85); w8(0xC9);                                       // test ecx, ecx
    w8(0x0F); w8(0x84); outPatch.push(off); w32(0);           // jz .out
    w8(0x8B); w8(0x11);                                       // mov edx, [ecx]
    w8(0x3B); w8(0x15); w32(expectVtableAddr);                // cmp edx, [expectVtableAddr]
    w8(0x0F); w8(0x85); outPatch.push(off); w32(0);           // jne .out
    if (ownerField !== undefined) {
        w8(0x8B); w8(0x49); w8(ownerField);                   // mov ecx, [ecx+owner]
        w8(0x85); w8(0xC9);                                   // test ecx, ecx
        w8(0x0F); w8(0x84); outPatch.push(off); w32(0);       // jz .out
    }
    if (predictAddr) {
        w8(0x8B); w8(0x51); w8(fieldOffset);                  // mov edx, [ecx+off]
        w8(0x42);                                             // inc edx
        w8(0x89); w8(0x15); w32(predictAddr);                 // mov [predict], edx
        w8(0xC6); w8(0x05); w32(predictAddr + 4); w8(0x01);   // mov byte [predict+4], 1
        // fall through to .out — the JS handler stays the one that mutates.
    } else {
        w8(0xFF); w8(0x41); w8(fieldOffset);                  // inc dword [ecx+off]
        w8(0x8B); w8(0x41); w8(fieldOffset);                  // mov eax, [ecx+off]
        w8(0x5A); w8(0x59);                                   // pop edx; pop ecx
        if (pf) w8(0x9D);                                     // popfd
        w8(0xC2); w8(popBytes & 0xFF); w8((popBytes >> 8) & 0xFF);
    }

    const outAddr = off;                                      // .out: original OUT-trap tail
    w8(0x5A); w8(0x59);                                       // pop edx; pop ecx
    if (pf) w8(0x9D);                                         // popfd
    w8(0xBA); w32(0xB077);                                    // mov edx, 0xB077
    w8(0xEF);                                                 // out dx, eax  (EAX = funcId)
    w8(0xC2); w8(popBytes & 0xFF); w8((popBytes >> 8) & 0xFF);
    for (const p of outPatch) dv.setInt32(p, outAddr - (p + 4), true);

    if (off > codeRegionBase + CODE_SIZE) throw new Error('writeIncRefStubTrampoline: code overflow');
    Logger.log(LogCategory.SYSTEM,
        `IncRef stub trampoline: 0x${trampAddr.toString(16)} (field=+${fieldOffset} ret ${popBytes}` +
        `${predictAddr ? ` VERIFY predict@0x${predictAddr.toString(16)}` : ''})`);
    return { trampAddr, codeRegionBase, codeRegionEnd: codeRegionBase + CODE_SIZE };
}

/**
 * GENERIC guest-side DEC-AND-RETURN trampoline for a COM Release whose refcount lives in the
 * object itself (`this[fieldOffset]`) — the Release counterpart of
 * {@link writeIncRefStubTrampoline}, and the other half of the same 40 %-of-all-WASM-exits pair.
 *
 * THE ZERO TRANSITION MUST REACH JS: at 1→0 the JS handler runs the finalizer and the disposer.
 * So the body TESTS BEFORE IT DECREMENTS — `cmp edx,1; jbe .out` — and falls through to the
 * ordinary OUT trap with the count UNTOUCHED whenever it is 1 or less. The alternative
 * (decrement, then decide to trap) would need JS to know the guest already decremented: a
 * second contract, invisible at the trap, that turns any route reaching the handler another way
 * into a double decrement. Testing first has no such secret, and it is `jbe` rather than `je`
 * so a count that is already 0 — a block freed but still carrying this vtable — traps instead
 * of wrapping to 0xFFFFFFFF.
 *
 * It also preserves, for free, the ordering the WBUF ring depends on: destruction still happens
 * at an OUT trap, and handlePortWrite drains the ring before dispatching one, so anything the
 * ring has buffered against the object is applied before the object dies.
 *
 * VALIDITY: identical gate to the inc-ref stub — `this` is touched only while its vptr equals
 * the dword at `expectVtableAddr` (0 while none is published ⇒ everything traps).
 *
 * VERIFY MODE (`predictAddr !== 0`) mutates NOTHING and always traps. It publishes
 * `[predictAddr] = value` and a CODE byte at `predictAddr+4`:
 *   0 — no prediction (null `this`, or the vtable gate refused)
 *   1 — the live stub would have answered `value` in guest code (count-1)
 *   2 — the live stub would have DECLINED and let JS run; `value` is the count it read.
 * Code 2 is the whole point: it is how the oracle gets to check the zero transition, which is
 * the one place a wrong answer destroys a live object.
 */
export function writeDecRefStubTrampoline(
    allocator: StubAllocator,
    getMemory: () => Uint8Array,
    spec: {
        fieldOffset: number;
        popBytes: number;
        expectVtableAddr: number;
        /** `this[ownerField]` names the object whose count moves; 0 there traps. */
        ownerField?: number;
        /** 0 = live stub; non-zero = non-mutating oracle writing its prediction here. */
        predictAddr?: number;
    },
): { trampAddr: number; codeRegionBase: number; codeRegionEnd: number } {
    const { fieldOffset, popBytes, expectVtableAddr } = spec;
    const predictAddr = spec.predictAddr ?? 0;
    if (fieldOffset < 0 || fieldOffset > 0x7f) {
        throw new Error(`writeDecRefStubTrampoline: fieldOffset ${fieldOffset} needs a disp8`);
    }
    const ownerField = spec.ownerField;
    if (ownerField !== undefined && (ownerField < 0 || ownerField > 0x7f)) {
        throw new Error(`writeDecRefStubTrampoline: ownerField ${ownerField} needs a disp8`);
    }
    const CODE_SIZE = 96;
    const codeRegionBase = allocator.alloc(CODE_SIZE, 'THUNK_CODE', 'rx');
    const mem = getMemory();
    const dv = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    let off = codeRegionBase;
    const w8 = (v: number) => { mem[off++] = v & 0xFF; };
    const w32 = (v: number) => { dv.setUint32(off, v >>> 0, true); off += 4; };
    const outPatch: number[] = [];
    const pf = stubsPreserveEflags() ? 4 : 0;

    const trampAddr = off;
    // [pushfd]; push ecx; push edx — with retAddr, `this` sits at [esp+12+pf].
    if (pf) w8(0x9C);
    w8(0x51); w8(0x52);
    if (predictAddr) {
        w8(0xC6); w8(0x05); w32(predictAddr + 4); w8(0x00);   // mov byte [predict+4], 0
    }
    w8(0x8B); w8(0x4C); w8(0x24); w8(12 + pf);                // mov ecx, [esp+this]
    w8(0x85); w8(0xC9);                                       // test ecx, ecx
    w8(0x0F); w8(0x84); outPatch.push(off); w32(0);           // jz .out
    w8(0x8B); w8(0x11);                                       // mov edx, [ecx]
    w8(0x3B); w8(0x15); w32(expectVtableAddr);                // cmp edx, [expectVtableAddr]
    w8(0x0F); w8(0x85); outPatch.push(off); w32(0);           // jne .out
    if (ownerField !== undefined) {
        w8(0x8B); w8(0x49); w8(ownerField);                   // mov ecx, [ecx+owner]
        w8(0x85); w8(0xC9);                                   // test ecx, ecx
        w8(0x0F); w8(0x84); outPatch.push(off); w32(0);       // jz .out
    }
    w8(0x8B); w8(0x51); w8(fieldOffset);                      // mov edx, [ecx+off]
    if (predictAddr) {
        w8(0x89); w8(0x15); w32(predictAddr);                 // mov [predict], edx (the raw count)
        w8(0x83); w8(0xFA); w8(0x01);                         // cmp edx, 1
        w8(0x76); const declineRel8 = off; w8(0);             // jbe .decline
        w8(0x4A);                                             // dec edx
        w8(0x89); w8(0x15); w32(predictAddr);                 // mov [predict], edx (guest answer)
        w8(0xC6); w8(0x05); w32(predictAddr + 4); w8(0x01);   // mov byte [predict+4], 1
        w8(0xEB); const skipDecline = off; w8(0);             // jmp .out
        mem[declineRel8] = off - (declineRel8 + 1);           // .decline:
        w8(0xC6); w8(0x05); w32(predictAddr + 4); w8(0x02);   // mov byte [predict+4], 2
        mem[skipDecline] = off - (skipDecline + 1);
        // fall through to .out — the JS handler stays the one that mutates.
    } else {
        w8(0x83); w8(0xFA); w8(0x01);                         // cmp edx, 1
        w8(0x0F); w8(0x86); outPatch.push(off); w32(0);       // jbe .out  (the 1→0, and a bogus 0)
        w8(0xFF); w8(0x49); w8(fieldOffset);                  // dec dword [ecx+off]
        w8(0x8B); w8(0x41); w8(fieldOffset);                  // mov eax, [ecx+off]
        w8(0x5A); w8(0x59);                                   // pop edx; pop ecx
        if (pf) w8(0x9D);                                     // popfd
        w8(0xC2); w8(popBytes & 0xFF); w8((popBytes >> 8) & 0xFF);
    }

    const outAddr = off;                                      // .out: original OUT-trap tail
    w8(0x5A); w8(0x59);                                       // pop edx; pop ecx
    if (pf) w8(0x9D);                                         // popfd
    w8(0xBA); w32(0xB077);                                    // mov edx, 0xB077
    w8(0xEF);                                                 // out dx, eax  (EAX = funcId)
    w8(0xC2); w8(popBytes & 0xFF); w8((popBytes >> 8) & 0xFF);
    for (const p of outPatch) dv.setInt32(p, outAddr - (p + 4), true);

    if (off > codeRegionBase + CODE_SIZE) throw new Error('writeDecRefStubTrampoline: code overflow');
    Logger.log(LogCategory.SYSTEM,
        `DecRef stub trampoline: 0x${trampAddr.toString(16)} (field=+${fieldOffset} ret ${popBytes}` +
        `${predictAddr ? ` VERIFY predict@0x${predictAddr.toString(16)}` : ''})`);
    return { trampAddr, codeRegionBase, codeRegionEnd: codeRegionBase + CODE_SIZE };
}

/** "Unknown" in a constant slot. Its own marker, because the scalar one is -0.0, which a title
 *  puts in matrices all the time; this one is a signalling NaN. */
export const CONSTANT_SHADOW_SENTINEL = 0x7fa5c3e1;

/**
 * Value shadow for Set*ShaderConstantF(this, StartRegister, pConstantData, Vector4fCount): a
 * call whose registers all hold the incoming bits returns in guest code; any other one updates
 * the table and writes the ordinary shader-constant ring entry (funcId, this, start, count,
 * float bits captured at the call).
 *
 * The table covers the first `registers` registers. A call past them does not touch it and goes
 * to the ring; one that straddles the end takes the OUT trap, where JS writes the covered part
 * back. So do an empty call, one of more than 256 registers, and a full ring.
 *
 * Coherence and `liveTable` are those of writeShadowTrampoline; the table layout is the same
 * (skip counter, then one dword per slot), so shadow lists can name its slots.
 */
export function writeConstantShadowTrampoline(
    allocator: StubAllocator,
    getMemory: () => Uint8Array,
    ctrlAddr: number,
    dataBase: number,
    capacity: number,
    ownerGlobalAddr: number,
    registers: number,
    liveTable = 0,
): {
    trampAddr: number; shadowBase: number; slotCount: number; sentinel: number; skipCounterAddr: number;
    codeRegionBase: number; codeRegionEnd: number;
} {
    const slotCount = registers * 4;
    const skipCounterAddr = liveTable || allocator.alloc(4 + slotCount * 4, 'THUNK_DATA', 'rw');
    const shadowBase = skipCounterAddr + 4;
    const CODE_SIZE = 448;
    const codeRegionBase = allocator.alloc(CODE_SIZE, 'THUNK_CODE', 'rx');
    const mem = getMemory();
    const dv = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    if (!liveTable) {
        dv.setUint32(skipCounterAddr, 0, true);
        for (let i = 0; i < slotCount; i++) dv.setUint32(shadowBase + i * 4, CONSTANT_SHADOW_SENTINEL, true);
    }

    let off = codeRegionBase;
    const w8 = (v: number) => { mem[off++] = v & 0xFF; };
    const w32 = (v: number) => { dv.setUint32(off, v >>> 0, true); off += 4; };
    const pf = stubsPreserveEflags() ? 4 : 0;
    // funcId, ebx, edi, esi [+ flags] + retAddr
    const THIS = 20 + pf, START = 24 + pf, DATA = 28 + pf, COUNT = 32 + pf;
    const toOut: number[] = [], toRing: number[] = [], toChanged: number[] = [];
    const jcc = (cc: number, sites: number[]) => { w8(0x0F); w8(cc); sites.push(off); w32(0); };
    const land = (sites: number[]) => { for (const p of sites) dv.setInt32(p, off - (p + 4), true); };
    const leave = (skipFuncId: boolean) => {
        if (skipFuncId) { w8(0x83); w8(0xC4); w8(4); }        // add esp, 4 (funcId)
        else w8(0x58);                                        // pop eax (funcId)
        w8(0x5B); w8(0x5F); w8(0x5E);                         // pop ebx,edi,esi
    };
    const retOk = () => {
        leave(true);
        w8(0xBA); w32(0xB077);                                // mov edx, 0xB077
        w8(0x31); w8(0xC0);                                   // xor eax, eax
        if (pf) w8(0x9D);                                     // popfd
        w8(0xC2); w8(16); w8(0);                              // ret 16
    };
    /** Ring entry for ECX = register count; `table` also writes the copied dwords through EBX. */
    const ringWrite = (table: boolean) => {
        w8(0x8B); w8(0x15); w32(ctrlAddr);                    // mov edx, [ctrlAddr]
        w8(0x89); w8(0xC8);                                   // mov eax, ecx
        w8(0xC1); w8(0xE0); w8(4);                            // shl eax, 4
        w8(0x83); w8(0xC0); w8(16);                           // add eax, 16 (entry bytes)
        w8(0x01); w8(0xD0);                                   // add eax, edx
        w8(0x3D); w32(capacity);                              // cmp eax, capacity
        jcc(0x87, toOut);                                     // ja .out
        w8(0xBF); w32(dataBase);                              // mov edi, dataBase
        w8(0x01); w8(0xD7);                                   // add edi, edx
        w8(0xA3); w32(ctrlAddr);                              // mov [ctrlAddr], eax
        w8(0x8B); w8(0x04); w8(0x24);                         // mov eax, [esp] (funcId)
        w8(0x89); w8(0x07);                                   // mov [edi], eax
        w8(0x8B); w8(0x44); w8(0x24); w8(THIS);               // mov eax, [esp+this]
        w8(0x89); w8(0x47); w8(4);                            // mov [edi+4], eax
        w8(0x8B); w8(0x44); w8(0x24); w8(START);              // mov eax, [esp+start]
        w8(0x89); w8(0x47); w8(8);                            // mov [edi+8], eax
        w8(0x89); w8(0x4F); w8(12);                           // mov [edi+12], ecx
        w8(0x8B); w8(0x74); w8(0x24); w8(DATA);               // mov esi, [esp+data]
        w8(0xC1); w8(0xE1); w8(2);                            // shl ecx, 2 (dwords)
        const copy = off;                                     // .copy: ecx counts down, 1-based
        w8(0x8B); w8(0x44); w8(0x8E); w8(0xFC);               // mov eax, [esi+ecx*4-4]
        w8(0x89); w8(0x44); w8(0x8F); w8(12);                 // mov [edi+ecx*4+12], eax
        if (table) { w8(0x89); w8(0x44); w8(0x8B); w8(0xFC); } // mov [ebx+ecx*4-4], eax
        w8(0x49);                                             // dec ecx
        w8(0x75); w8(copy - (off + 1));                       // jnz .copy
        retOk();
    };

    const trampAddr = off;
    if (pf) w8(0x9C);                                         // pushfd
    w8(0x56); w8(0x57); w8(0x53); w8(0x50);                   // push esi,edi,ebx,eax
    w8(0x8B); w8(0x4C); w8(0x24); w8(COUNT);                  // mov ecx, [esp+count]
    w8(0x8D); w8(0x41); w8(0xFF);                             // lea eax, [ecx-1]
    w8(0x3D); w32(256);                                       // cmp eax, 256
    jcc(0x83, toOut);                                         // jae .out (0 or more than 256)
    w8(0x8B); w8(0x5C); w8(0x24); w8(START);                  // mov ebx, [esp+start]
    w8(0x81); w8(0xFB); w32(registers);                       // cmp ebx, registers
    jcc(0x83, toRing);                                        // jae .ring
    w8(0x8D); w8(0x04); w8(0x0B);                             // lea eax, [ebx+ecx]
    w8(0x3D); w32(registers);                                 // cmp eax, registers
    jcc(0x87, toOut);                                         // ja .out (straddles the table)
    w8(0x8B); w8(0x44); w8(0x24); w8(THIS);                   // mov eax, [esp+this]
    w8(0x3B); w8(0x05); w32(ownerGlobalAddr);                 // cmp eax, [ownerGlobal]
    jcc(0x85, toRing);                                        // jne .ring
    w8(0xC1); w8(0xE3); w8(4);                                // shl ebx, 4
    w8(0x81); w8(0xC3); w32(shadowBase);                      // add ebx, shadowBase
    w8(0x8B); w8(0x74); w8(0x24); w8(DATA);                   // mov esi, [esp+data]
    w8(0xC1); w8(0xE1); w8(2);                                // shl ecx, 2 (dwords)
    const compare = off;                                      // .compare: ecx counts down, 1-based
    w8(0x8B); w8(0x44); w8(0x8E); w8(0xFC);                   // mov eax, [esi+ecx*4-4]
    w8(0x3B); w8(0x44); w8(0x8B); w8(0xFC);                   // cmp eax, [ebx+ecx*4-4]
    jcc(0x85, toChanged);                                     // jne .changed
    w8(0x3D); w32(CONSTANT_SHADOW_SENTINEL);                  // cmp eax, SENTINEL
    jcc(0x84, toChanged);                                     // je .changed
    w8(0x49);                                                 // dec ecx
    w8(0x75); w8(compare - (off + 1));                        // jnz .compare
    w8(0xFF); w8(0x05); w32(skipCounterAddr);                 // inc dword [skipCounter]
    retOk();

    land(toChanged);                                          // .changed:
    w8(0x8B); w8(0x4C); w8(0x24); w8(COUNT);                  // mov ecx, [esp+count]
    ringWrite(true);
    land(toRing);                                             // .ring: (ecx = count)
    ringWrite(false);

    land(toOut);                                              // .out: OUT-trap fallback
    leave(false);
    if (pf) w8(0x9D);                                         // popfd
    w8(0xBA); w32(0xB077);                                    // mov edx, 0xB077
    w8(0xEF);                                                 // out dx, eax (EAX = funcId)
    w8(0xC2); w8(16); w8(0);                                  // ret 16

    if (off > codeRegionBase + CODE_SIZE) throw new Error('writeConstantShadowTrampoline: code overflow');
    Logger.log(LogCategory.SYSTEM,
        `Constant shadow trampoline emitted: 0x${trampAddr.toString(16)} (registers=${registers} shadow@0x${shadowBase.toString(16)})`);
    return {
        trampAddr, shadowBase, slotCount, sentinel: CONSTANT_SHADOW_SENTINEL, skipCounterAddr,
        codeRegionBase, codeRegionEnd: codeRegionBase + CODE_SIZE,
    };
}

/**
 * A shadow list: the shadow-table slots one object saves and restores, in guest memory.
 *   +0  owner the list may be used under (the owner gate's value), or SHADOW_LIST_STALE
 *   +4  pair count
 *   +8  pairs of { slot address, saved value }
 */
export const SHADOW_LIST_HEADER = 8;
/** Never an owner pointer and never the closed gate (0), so it matches no gate value. */
export const SHADOW_LIST_STALE = 1;

/**
 * WBUF trampoline for a one-argument stdcall method (`this`) whose ring-deferred work READS
 * ('save') or WRITES ('restore') state that the setter shadows mirror; the canonical pair is
 * IDirect3DStateBlock9 Capture and Apply. The shadows are compared at CALL time, so the saved
 * values have to reach the tables before the guest's next setter, not when the ring drains:
 * the trampoline copies between the tables and the shadow list at `[this + listField]`, then
 * writes the ordinary ring entry that performs the operation.
 *
 * The copy runs only while the owner gate holds the list's owner. Otherwise the tables do not
 * mirror this object's owner at this point of the ring:
 *  - 'save' marks the list stale, so the object is not restored from it until JS refreshes it;
 *  - 'restore' closes the gate, which routes every later setter to the ring until the drain has
 *    applied the operation and reopens the gate. An object without a list takes the same path.
 *
 * Entry contract as in writeWriteBufTrampolines. A full ring falls back to the OUT trap, where
 * the operation runs in JS after the drain and writes the tables itself.
 */
export function writeShadowListTrampoline(
    allocator: StubAllocator,
    getMemory: () => Uint8Array,
    ctrlAddr: number,
    dataBase: number,
    capacity: number,
    spec: { mode: 'save' | 'restore'; listField: number; ownerGlobalAddr: number },
): { trampAddr: number; codeRegionBase: number; codeRegionEnd: number } {
    const { mode, listField, ownerGlobalAddr } = spec;
    if (listField < 0 || listField > 0x7f) {
        throw new Error(`writeShadowListTrampoline: listField ${listField} needs a disp8`);
    }
    const CODE_SIZE = 160;
    const codeRegionBase = allocator.alloc(CODE_SIZE, 'THUNK_CODE', 'rx');
    const mem = getMemory();
    const dv = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    let off = codeRegionBase;
    const w8 = (v: number) => { mem[off++] = v & 0xFF; };
    const w32 = (v: number) => { dv.setUint32(off, v >>> 0, true); off += 4; };
    const rel8 = (at: number, target: number) => { mem[at] = (target - (at + 1)) & 0xFF; };
    const pf = stubsPreserveEflags() ? 4 : 0;
    const thisDisp = 20 + pf; // 4 pushes [+ flags] + retAddr
    const noList: number[] = [];

    const trampAddr = off;
    if (pf) w8(0x9C);                                         // pushfd
    w8(0x52); w8(0x53); w8(0x51); w8(0x56);                   // push edx,ebx,ecx,esi
    w8(0x8B); w8(0x15); w32(ctrlAddr);                        // mov edx, [ctrlAddr]
    w8(0x81); w8(0xFA); w32(capacity - 36);                   // cmp edx, capacityLimit
    w8(0x0F); w8(0x8D); const ovfPatch = off; w32(0);         // jge .overflow
    w8(0x8B); w8(0x74); w8(0x24); w8(thisDisp);               // mov esi, [esp+this]
    w8(0x85); w8(0xF6);                                       // test esi, esi
    w8(0x74); noList.push(off); w8(0);                        // jz .nolist
    w8(0x8B); w8(0x76); w8(listField);                        // mov esi, [esi+listField]
    w8(0x85); w8(0xF6);                                       // test esi, esi
    w8(0x74); noList.push(off); w8(0);                        // jz .nolist
    w8(0x8B); w8(0x0E);                                       // mov ecx, [esi] (list owner)
    w8(0x3B); w8(0x0D); w32(ownerGlobalAddr);                 // cmp ecx, [ownerGlobal]
    w8(0x75); const foreignPatch = off; w8(0);                // jne .foreign
    w8(0x8B); w8(0x4E); w8(0x04);                             // mov ecx, [esi+4] (pair count)
    w8(0x85); w8(0xC9);                                       // test ecx, ecx
    w8(0x74); const emptyPatch = off; w8(0);                  // jz .ringwrite
    const loopAddr = off;                                     // .pair: ecx counts down, 1-based
    w8(0x8B); w8(0x1C); w8(0xCE);                             // mov ebx, [esi+ecx*8] (slot address)
    if (mode === 'save') {
        w8(0x8B); w8(0x13);                                   // mov edx, [ebx]
        w8(0x89); w8(0x54); w8(0xCE); w8(0x04);               // mov [esi+ecx*8+4], edx
    } else {
        w8(0x8B); w8(0x54); w8(0xCE); w8(0x04);               // mov edx, [esi+ecx*8+4]
        w8(0x89); w8(0x13);                                   // mov [ebx], edx
    }
    w8(0x49);                                                 // dec ecx
    w8(0x75); rel8(off, loopAddr); off++;                     // jnz .pair
    w8(0xEB); const copiedPatch = off; w8(0);                 // jmp .ringwrite

    let joins: number[];
    if (mode === 'save') {
        rel8(foreignPatch, off);                              // .foreign:
        w8(0xC7); w8(0x06); w32(SHADOW_LIST_STALE);           // mov dword [esi], STALE
        joins = noList;                                       // .nolist = .ringwrite
    } else {
        rel8(foreignPatch, off);                              // .foreign: .nolist:
        for (const p of noList) rel8(p, off);
        w8(0xC7); w8(0x05); w32(ownerGlobalAddr); w32(0);     // mov dword [ownerGlobal], 0
        joins = [];
    }

    for (const p of [emptyPatch, copiedPatch, ...joins]) rel8(p, off); // .ringwrite:
    w8(0x8B); w8(0x15); w32(ctrlAddr);                        // mov edx, [ctrlAddr]
    w8(0xBB); w32(dataBase);                                  // mov ebx, dataBase
    w8(0x03); w8(0xDA);                                       // add ebx, edx
    w8(0x89); w8(0x03);                                       // mov [ebx], eax (funcId)
    w8(0x8B); w8(0x44); w8(0x24); w8(thisDisp);               // mov eax, [esp+this]
    w8(0x89); w8(0x43); w8(0x04);                             // mov [ebx+4], eax
    w8(0x83); w8(0x05); w32(ctrlAddr); w8(8);                 // add dword [ctrlAddr], 8
    w8(0x5E); w8(0x59); w8(0x5B); w8(0x5A);                   // pop esi,ecx,ebx,edx
    w8(0xBA); w32(0xB077);                                    // mov edx, 0xB077
    w8(0x31); w8(0xC0);                                       // xor eax, eax
    if (pf) w8(0x9D);                                         // popfd
    w8(0xC2); w8(4); w8(0);                                   // ret 4

    dv.setInt32(ovfPatch, off - (ovfPatch + 4), true);        // .overflow: OUT-trap fallback
    w8(0x5E); w8(0x59); w8(0x5B); w8(0x5A);
    if (pf) w8(0x9D);
    w8(0xBA); w32(0xB077);
    w8(0xEF);                                                 // out dx, eax (EAX = funcId)
    w8(0xC2); w8(4); w8(0);

    if (off > codeRegionBase + CODE_SIZE) throw new Error('writeShadowListTrampoline: code overflow');
    Logger.log(LogCategory.SYSTEM,
        `Shadow-list WBUF trampoline (${mode}) emitted: 0x${trampAddr.toString(16)} ` +
        `(list@+${listField} owner@0x${ownerGlobalAddr.toString(16)})`);
    return { trampAddr, codeRegionBase, codeRegionEnd: codeRegionBase + CODE_SIZE };
}

/**
 * GENERIC capture-at-call WBUF trampoline for a stdcall function with one pointer-to-struct
 * argument of a FIXED byte size (SetTransform/SetMaterial/SetLight/SetViewport/SetClipPlane
 * class). Ring entry layout: [funcId][all scalar args verbatim, incl. the raw ptr slot]
 * [payloadDwords copied inline from *ptr] — so the drain-side stride is the standard
 * (argCountTable+1)*4 with argCountTable = argCount + payloadDwords, and the drain handler
 * reads the payload from the RING (guest RAM) instead of dereferencing the (possibly reused)
 * guest pointer. Null/out-of-RAM pointers and ring-full fall back to the OUT trap (the
 * FastPath handler stays registered and validates as before).
 *
 * The returned code region must be scheduler-registered non-preemptible by the caller (the
 * head read→bump RMW plus rep movsd must not interleave a quantum switch — same rule as the
 * shadow/heap stubs; the fixed trampoline block is covered by the parked-thread head-reset
 * deferral instead, which does not know about dynamically allocated regions).
 */
export function writeStructCaptureTrampoline(
    allocator: StubAllocator,
    getMemory: () => Uint8Array,
    ctrlAddr: number,
    dataBase: number,
    capacity: number,
    spec: { argCount: number; ptrArgIndex: number; payloadDwords: number },
): { trampAddr: number; codeRegionBase: number; codeRegionEnd: number } {
    const { argCount, ptrArgIndex, payloadDwords } = spec;
    if (argCount < 1 || argCount > 8 || ptrArgIndex < 0 || ptrArgIndex >= argCount || payloadDwords < 1 || payloadDwords > 64) {
        throw new Error(`writeStructCaptureTrampoline: bad spec ${JSON.stringify(spec)}`);
    }
    const CODE_SIZE = 224;
    const codeRegionBase = allocator.alloc(CODE_SIZE, 'THUNK_CODE', 'rx');
    const mem = getMemory();
    const dv = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    let off = codeRegionBase;
    const w8 = (v: number) => { mem[off++] = v & 0xFF; };
    const w32 = (v: number) => { dv.setUint32(off, v >>> 0, true); off += 4; };

    const strideBytes = (1 + argCount + payloadDwords) * 4;
    const payloadBytes = payloadDwords * 4;
    const retPop = argCount * 4;
    const pf = stubsPreserveEflags() ? 4 : 0;
    // 5 pushes (edx,ebx,ecx,esi,edi) [+ flags] + retAddr → stdcall arg i at [esp+24+pf+4i].
    const argDisp = (i: number) => 24 + pf + i * 4;
    const ramLimit = mem.length >>> 0;
    const ovfPatch: number[] = [];

    const trampStart = off;
    if (pf) w8(0x9C);                                            // pushfd
    w8(0x52); w8(0x53); w8(0x51); w8(0x56); w8(0x57);            // push edx,ebx,ecx,esi,edi
    w8(0x89); w8(0xC7);                                          // mov edi, eax (funcId)
    w8(0x8B); w8(0x74); w8(0x24); w8(argDisp(ptrArgIndex));      // mov esi, [esp+ptrDisp]
    w8(0x85); w8(0xF6);                                          // test esi, esi
    w8(0x0F); w8(0x84); ovfPatch.push(off); w32(0);              // jz .ovf
    w8(0x81); w8(0xFE); w32(ramLimit - payloadBytes);            // cmp esi, ramLimit-payload
    w8(0x0F); w8(0x87); ovfPatch.push(off); w32(0);              // ja .ovf
    w8(0x8B); w8(0x15); w32(ctrlAddr);                           // mov edx, [ctrlAddr]
    w8(0x81); w8(0xFA); w32(capacity - strideBytes);             // cmp edx, capacity-stride
    w8(0x0F); w8(0x8D); ovfPatch.push(off); w32(0);              // jge .ovf
    w8(0xBB); w32(dataBase);                                     // mov ebx, dataBase
    w8(0x03); w8(0xDA);                                          // add ebx, edx
    w8(0x89); w8(0x3B);                                          // mov [ebx], edi (funcId)
    for (let i = 0; i < argCount; i++) {
        w8(0x8B); w8(0x44); w8(0x24); w8(argDisp(i));            // mov eax, [esp+disp]
        w8(0x89); w8(0x43); w8((i + 1) * 4);                     // mov [ebx+(i+1)*4], eax
    }
    w8(0x8D); w8(0x7B); w8((1 + argCount) * 4);                  // lea edi, [ebx+(1+argCount)*4]
    w8(0xB9); w32(payloadDwords);                                // mov ecx, payloadDwords
    w8(0xF3); w8(0xA5);                                          // rep movsd
    w8(0x81); w8(0x05); w32(ctrlAddr); w32(strideBytes);         // add dword [ctrlAddr], stride
    w8(0x5F); w8(0x5E); w8(0x59); w8(0x5B); w8(0x5A);            // pop edi,esi,ecx,ebx,edx
    w8(0xBA); w32(0xB077);                                       // mov edx, 0xB077
    w8(0x31); w8(0xC0);                                          // xor eax, eax
    if (pf) w8(0x9D);                                            // popfd
    w8(0xC2); w8(retPop & 0xFF); w8((retPop >> 8) & 0xFF);       // ret retPop

    const ovfAddr = off;                                         // .ovf: OUT-trap fallback
    w8(0x89); w8(0xF8);                                          // mov eax, edi (funcId)
    w8(0x5F); w8(0x5E); w8(0x59); w8(0x5B); w8(0x5A);
    if (pf) w8(0x9D);                                            // popfd
    w8(0xBA); w32(0xB077);
    w8(0xEF);                                                    // out dx, eax
    w8(0xC2); w8(retPop & 0xFF); w8((retPop >> 8) & 0xFF);
    for (const p of ovfPatch) dv.setInt32(p, ovfAddr - (p + 4), true);

    if (off > codeRegionBase + CODE_SIZE) throw new Error('writeStructCaptureTrampoline: code overflow');
    Logger.log(LogCategory.SYSTEM,
        `StructCapture trampoline: 0x${trampStart.toString(16)} (args=${argCount} ptrIdx=${ptrArgIndex} payload=${payloadDwords}dw stride=${strideBytes})`);
    return { trampAddr: trampStart, codeRegionBase, codeRegionEnd: codeRegionBase + CODE_SIZE };
}

/** Where a mapped-lock trampoline finds its answer and which locks it may give. */
export interface MappedLockSpec {
    /** Object field holding the guest address of the storage. */
    baseField: number;
    /** Object field holding the storage size in bytes; 0 = not published, so every lock traps. */
    sizeField: number;
    /** Flags a lock must carry to be answered here: the promise not to touch bytes in use. */
    needFlags: number;
    /** Flags that send a lock to the trap even so. */
    trapFlags: number;
}

/**
 * GENERIC guest-side answer for a stdcall `Lock(this, Offset, Size, ppData, Flags)` on a
 * resource whose storage is one guest allocation for its whole life: the pointer is
 * `base + Offset`, which the guest can compute itself. The call then goes into the ring, so the
 * module's bookkeeping runs at the next drain, in order with the setters and draws around it.
 *
 * Only a lock that promises not to overwrite bytes in use may skip the trap. For every other
 * one the trap's drain is what lets the work already in the ring read the old bytes before the
 * caller writes new ones; that is also why the matching Unlock may ride the ring after ANY lock.
 *
 * A range that does not fit, a null `this` or `ppData`, and a full ring take the OUT trap, whose
 * handler owns the errors. The pointer is stored BEFORE the ring entry is written: a fault on
 * `ppData` then leaves no entry behind.
 *
 * The returned code region must be scheduler-registered non-preemptible by the caller.
 */
export function writeMappedLockTrampoline(
    allocator: StubAllocator,
    getMemory: () => Uint8Array,
    ctrlAddr: number,
    dataBase: number,
    capacity: number,
    spec: MappedLockSpec,
): { trampAddr: number; codeRegionBase: number; codeRegionEnd: number } {
    const { baseField, sizeField, needFlags, trapFlags } = spec;
    if ([baseField, sizeField].some(f => f < 4 || f > 0x7c || (f & 3) !== 0) || baseField === sizeField
        || needFlags === 0 || (needFlags & trapFlags) !== 0) {
        throw new Error(`writeMappedLockTrampoline: bad spec ${JSON.stringify(spec)}`);
    }
    const CODE_SIZE = 224;
    const codeRegionBase = allocator.alloc(CODE_SIZE, 'THUNK_CODE', 'rx');
    const mem = getMemory();
    const dv = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    let off = codeRegionBase;
    const w8 = (v: number) => { mem[off++] = v & 0xFF; };
    const w32 = (v: number) => { dv.setUint32(off, v >>> 0, true); off += 4; };

    const ARGS = MAPPED_LOCK_ARGS;
    const stride = (ARGS + 1) * 4;
    const retPop = ARGS * 4;
    const pf = stubsPreserveEflags() ? 4 : 0;
    // 3 pushes (edx,ebx,ecx) [+ flags] + retAddr: stdcall arg i at [esp+16+pf+4i].
    const argDisp = (i: number) => 16 + pf + i * 4;
    const outPatch: number[] = [];
    const jccOut = (cc: number) => { w8(0x0F); w8(cc); outPatch.push(off); w32(0); };

    const trampAddr = off;
    if (pf) w8(0x9C);                                            // pushfd
    w8(0x52); w8(0x53); w8(0x51);                                // push edx,ebx,ecx
    w8(0x8B); w8(0x4C); w8(0x24); w8(argDisp(4));                // mov ecx, [esp+Flags]
    w8(0x81); w8(0xE1); w32(needFlags | trapFlags);              // and ecx, need|trap
    w8(0x81); w8(0xF9); w32(needFlags);                          // cmp ecx, need
    jccOut(0x85);                                                // jne .out
    w8(0x8B); w8(0x15); w32(ctrlAddr);                           // mov edx, [ctrlAddr]
    w8(0x81); w8(0xFA); w32(capacity - stride);                  // cmp edx, capacity-stride
    jccOut(0x8D);                                                // jge .out
    w8(0x8B); w8(0x5C); w8(0x24); w8(argDisp(0));                // mov ebx, [esp+this]
    w8(0x85); w8(0xDB);                                          // test ebx, ebx
    jccOut(0x84);                                                // jz .out
    w8(0x8B); w8(0x4B); w8(sizeField);                           // mov ecx, [ebx+size]
    w8(0x2B); w8(0x4C); w8(0x24); w8(argDisp(1));                // sub ecx, [esp+Offset]
    jccOut(0x86);                                                // jbe .out  (nothing past Offset)
    w8(0x39); w8(0x4C); w8(0x24); w8(argDisp(2));                // cmp [esp+Size], ecx
    jccOut(0x87);                                                // ja .out
    w8(0x8B); w8(0x4B); w8(baseField);                           // mov ecx, [ebx+base]
    w8(0x03); w8(0x4C); w8(0x24); w8(argDisp(1));                // add ecx, [esp+Offset]
    w8(0x8B); w8(0x5C); w8(0x24); w8(argDisp(3));                // mov ebx, [esp+ppData]
    w8(0x85); w8(0xDB);                                          // test ebx, ebx
    jccOut(0x84);                                                // jz .out
    w8(0x89); w8(0x0B);                                          // mov [ebx], ecx
    w8(0xBB); w32(dataBase);                                     // mov ebx, dataBase
    w8(0x03); w8(0xDA);                                          // add ebx, edx
    w8(0x89); w8(0x03);                                          // mov [ebx], eax (funcId)
    for (let i = 0; i < ARGS; i++) {
        w8(0x8B); w8(0x4C); w8(0x24); w8(argDisp(i));            // mov ecx, [esp+arg i]
        w8(0x89); w8(0x4B); w8((i + 1) * 4);                     // mov [ebx+(i+1)*4], ecx
    }
    w8(0x83); w8(0x05); w32(ctrlAddr); w8(stride);               // add dword [ctrlAddr], stride
    w8(0x59); w8(0x5B); w8(0x5A);                                // pop ecx,ebx,edx
    w8(0xBA); w32(0xB077);                                       // mov edx, 0xB077
    w8(0x31); w8(0xC0);                                          // xor eax, eax
    if (pf) w8(0x9D);                                            // popfd
    w8(0xC2); w8(retPop & 0xFF); w8((retPop >> 8) & 0xFF);       // ret retPop

    const outAddr = off;                                         // .out: OUT-trap fallback
    w8(0x59); w8(0x5B); w8(0x5A);
    if (pf) w8(0x9D);
    w8(0xBA); w32(0xB077);
    w8(0xEF);                                                    // out dx, eax (EAX = funcId)
    w8(0xC2); w8(retPop & 0xFF); w8((retPop >> 8) & 0xFF);
    for (const p of outPatch) dv.setInt32(p, outAddr - (p + 4), true);

    if (off > codeRegionBase + CODE_SIZE) throw new Error('writeMappedLockTrampoline: code overflow');
    Logger.log(LogCategory.SYSTEM,
        `MappedLock trampoline: 0x${trampAddr.toString(16)} (base@+${baseField} size@+${sizeField} ` +
        `need=0x${needFlags.toString(16)} trap=0x${trapFlags.toString(16)})`);
    return { trampAddr, codeRegionBase, codeRegionEnd: codeRegionBase + CODE_SIZE };
}

/**
 * GENERIC capture-at-call WBUF trampoline for a stdcall function with SEVERAL
 * pointer-to-struct arguments of one fixed size — grDrawTriangle(GrVertex*, GrVertex*,
 * GrVertex*) is the shape this exists for. Ring entry layout:
 * [funcId][all scalar args verbatim, incl. the raw ptr slots][payloadDwords from *ptr, one
 * block per pointer, in ptrArgIndices order] — so the drain-side stride is the ordinary
 * (argCountTable+1)*4 with argCountTable = argCount + ptrCount*payloadDwords, and no new
 * stride case is needed in the dispatcher.
 *
 * EVERY pointer is validated before any of them is copied, so a partially written entry
 * can never be committed: the ring head is only bumped once all three blocks are in.
 * Null/out-of-RAM pointers and ring-full fall back to the OUT trap (the ordinary handler
 * stays registered and validates as before).
 *
 * The returned code region must be scheduler-registered non-preemptible by the caller —
 * the head read→bump RMW plus the rep movsd runs must not interleave a quantum switch.
 */
export function writeMultiStructCaptureTrampoline(
    allocator: StubAllocator,
    getMemory: () => Uint8Array,
    ctrlAddr: number,
    dataBase: number,
    capacity: number,
    spec: { argCount: number; ptrArgIndices: number[]; payloadDwords: number },
): { trampAddr: number; codeRegionBase: number; codeRegionEnd: number } {
    const { argCount, ptrArgIndices, payloadDwords } = spec;
    const ptrCount = ptrArgIndices.length;
    if (argCount < 1 || argCount > 8 || ptrCount < 1 || ptrCount > 8 ||
        payloadDwords < 1 || payloadDwords > 64 ||
        ptrArgIndices.some(i => i < 0 || i >= argCount) ||
        new Set(ptrArgIndices).size !== ptrCount) {
        throw new Error(`writeMultiStructCaptureTrampoline: bad spec ${JSON.stringify(spec)}`);
    }
    const CODE_SIZE = 384;
    const codeRegionBase = allocator.alloc(CODE_SIZE, 'THUNK_CODE', 'rx');
    const mem = getMemory();
    const dv = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    let off = codeRegionBase;
    const w8 = (v: number) => { mem[off++] = v & 0xFF; };
    const w32 = (v: number) => { dv.setUint32(off, v >>> 0, true); off += 4; };

    const strideBytes = (1 + argCount + ptrCount * payloadDwords) * 4;
    const payloadBytes = payloadDwords * 4;
    const retPop = argCount * 4;
    const pf = stubsPreserveEflags() ? 4 : 0;
    // 5 pushes (edx,ebx,ecx,esi,edi) [+ flags] + retAddr → stdcall arg i at [esp+24+pf+4i].
    const argDisp = (i: number) => 24 + pf + i * 4;
    const ramLimit = mem.length >>> 0;
    const ovfPatch: number[] = [];

    const trampStart = off;
    if (pf) w8(0x9C);                                            // pushfd
    w8(0x52); w8(0x53); w8(0x51); w8(0x56); w8(0x57);            // push edx,ebx,ecx,esi,edi
    w8(0x89); w8(0xC7);                                          // mov edi, eax (funcId)
    // Validate EVERY pointer first — edi still carries funcId here, which is what .ovf
    // hands back to the trap, and nothing has been written to the ring yet.
    for (const p of ptrArgIndices) {
        w8(0x8B); w8(0x74); w8(0x24); w8(argDisp(p));            // mov esi, [esp+ptrDisp]
        w8(0x85); w8(0xF6);                                      // test esi, esi
        w8(0x0F); w8(0x84); ovfPatch.push(off); w32(0);          // jz .ovf
        w8(0x81); w8(0xFE); w32(ramLimit - payloadBytes);        // cmp esi, ramLimit-payload
        w8(0x0F); w8(0x87); ovfPatch.push(off); w32(0);          // ja .ovf
    }
    w8(0x8B); w8(0x15); w32(ctrlAddr);                           // mov edx, [ctrlAddr]
    w8(0x81); w8(0xFA); w32(capacity - strideBytes);             // cmp edx, capacity-stride
    w8(0x0F); w8(0x8D); ovfPatch.push(off); w32(0);              // jge .ovf
    w8(0xBB); w32(dataBase);                                     // mov ebx, dataBase
    w8(0x03); w8(0xDA);                                          // add ebx, edx
    w8(0x89); w8(0x3B);                                          // mov [ebx], edi (funcId)
    for (let i = 0; i < argCount; i++) {
        w8(0x8B); w8(0x44); w8(0x24); w8(argDisp(i));            // mov eax, [esp+disp]
        w8(0x89); w8(0x43); w8((i + 1) * 4);                     // mov [ebx+(i+1)*4], eax
    }
    // rep movsd walks upward only with DF clear. The ABI guarantees that at a call
    // boundary, but this trampoline runs guest code we emitted, so assert it rather than
    // inherit it; DF=0 is also what the ABI requires the caller to get back.
    w8(0xFC);                                                    // cld
    w8(0x8D); w8(0x7B); w8((1 + argCount) * 4);                  // lea edi, [ebx+(1+argCount)*4]
    for (const p of ptrArgIndices) {
        // edi is left pointing at the next free dword by each rep movsd, so the payload
        // blocks land back to back in ptrArgIndices order.
        w8(0x8B); w8(0x74); w8(0x24); w8(argDisp(p));            // mov esi, [esp+ptrDisp]
        w8(0xB9); w32(payloadDwords);                            // mov ecx, payloadDwords
        w8(0xF3); w8(0xA5);                                      // rep movsd
    }
    w8(0x81); w8(0x05); w32(ctrlAddr); w32(strideBytes);         // add dword [ctrlAddr], stride
    w8(0x5F); w8(0x5E); w8(0x59); w8(0x5B); w8(0x5A);            // pop edi,esi,ecx,ebx,edx
    w8(0xBA); w32(0xB077);                                       // mov edx, 0xB077
    w8(0x31); w8(0xC0);                                          // xor eax, eax
    if (pf) w8(0x9D);                                            // popfd
    w8(0xC2); w8(retPop & 0xFF); w8((retPop >> 8) & 0xFF);       // ret retPop

    const ovfAddr = off;                                         // .ovf: OUT-trap fallback
    w8(0x89); w8(0xF8);                                          // mov eax, edi (funcId)
    w8(0x5F); w8(0x5E); w8(0x59); w8(0x5B); w8(0x5A);
    if (pf) w8(0x9D);                                            // popfd
    w8(0xBA); w32(0xB077);
    w8(0xEF);                                                    // out dx, eax
    w8(0xC2); w8(retPop & 0xFF); w8((retPop >> 8) & 0xFF);
    for (const p of ovfPatch) dv.setInt32(p, ovfAddr - (p + 4), true);

    if (off > codeRegionBase + CODE_SIZE) throw new Error('writeMultiStructCaptureTrampoline: code overflow');
    Logger.log(LogCategory.SYSTEM,
        `MultiStructCapture trampoline: 0x${trampStart.toString(16)} (args=${argCount} ` +
        `ptrIdx=[${ptrArgIndices.join(',')}] payload=${payloadDwords}dw stride=${strideBytes})`);
    return { trampAddr: trampStart, codeRegionBase, codeRegionEnd: codeRegionBase + CODE_SIZE };
}

/**
 * Turn the primitive count in ecx into its vertex count, by the D3DPRIMITIVETYPE in eax:
 * 4→*3, 5/6→+2, 3→+1, 2→*2. Any other type jumps to .ovf.
 */
function emitPrimitiveVertexCount(
    mem: Uint8Array, at: () => number, w8: (v: number) => void, w32: (v: number) => void, ovfPatch: number[],
): void {
    const havePatch: number[] = []; // rel8 sites → .have
    w8(0x83); w8(0xF8); w8(4); w8(0x75); w8(0x05);          // cmp eax,4; jne +5
    w8(0x8D); w8(0x0C); w8(0x49);                           //   lea ecx,[ecx+ecx*2]
    w8(0xEB); havePatch.push(at()); w8(0);                  //   jmp .have
    w8(0x83); w8(0xF8); w8(5);                              // cmp eax,5
    const je5 = at() + 1; w8(0x74); w8(0);                  // je .plus2
    w8(0x83); w8(0xF8); w8(6);                              // cmp eax,6
    const je6 = at() + 1; w8(0x74); w8(0);                  // je .plus2
    w8(0x83); w8(0xF8); w8(3); w8(0x75); w8(0x03);          // cmp eax,3; jne +3
    w8(0x41);                                               //   inc ecx
    w8(0xEB); havePatch.push(at()); w8(0);                  //   jmp .have
    w8(0x83); w8(0xF8); w8(2);                              // cmp eax,2
    w8(0x0F); w8(0x85); ovfPatch.push(at()); w32(0);        // jne .ovf
    w8(0xD1); w8(0xE1);                                     // shl ecx,1
    w8(0xEB); havePatch.push(at()); w8(0);                  // jmp .have
    const plus2Addr = at();                                 // .plus2:
    mem[je5] = plus2Addr - (je5 + 1);
    mem[je6] = plus2Addr - (je6 + 1);
    w8(0x83); w8(0xC1); w8(2);                              // add ecx,2
    const haveAddr = at();                                  // .have:
    for (const p of havePatch) mem[p] = haveAddr - (p + 1);
}

/**
 * Capture-at-call WBUF trampoline for IDirect3DDevice9_DrawPrimitiveUP
 * (this, PrimitiveType, PrimitiveCount, pVertexStreamZeroData, VertexStreamZeroStride).
 * Computes vertexCount from (PrimitiveType, PrimitiveCount) in x86, copies
 * vertexCount×stride bytes inline into the ring. Ring entry (variable stride):
 * [funcId][this][primType][primCount][stride][byteCount][payload…] — drain stride is
 * 24 + byteCount (see WBUF_ARG_UP_DRAW in the dispatcher). Falls back to the OUT trap on:
 * unknown primType, primCount=0, stride 0/unaligned/>512, byteCount>64KiB, null/OOB
 * pointer, or ring-full. Register the code region non-preemptible (same rule as above).
 */
export function writeUpDrawCaptureTrampoline(
    allocator: StubAllocator,
    getMemory: () => Uint8Array,
    ctrlAddr: number,
    dataBase: number,
    capacity: number,
): { trampAddr: number; codeRegionBase: number; codeRegionEnd: number } {
    const CODE_SIZE = 384;
    const codeRegionBase = allocator.alloc(CODE_SIZE, 'THUNK_CODE', 'rx');
    const mem = getMemory();
    const dv = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    let off = codeRegionBase;
    const w8 = (v: number) => { mem[off++] = v & 0xFF; };
    const w32 = (v: number) => { dv.setUint32(off, v >>> 0, true); off += 4; };
    const ramLimit = mem.length >>> 0;
    const ovfPatch: number[] = [];
    const pf = stubsPreserveEflags() ? 4 : 0;
    // 5 pushes [+ flags] + retAddr: this, primType, primCount, pData, stride from [esp+24+pf].
    const THIS = 24 + pf, PRIM_TYPE = 28 + pf, PRIM_COUNT = 32 + pf, P_DATA = 36 + pf, STRIDE = 40 + pf;

    const trampStart = off;
    if (pf) w8(0x9C);                                       // pushfd
    w8(0x52); w8(0x53); w8(0x51); w8(0x56); w8(0x57);       // push edx,ebx,ecx,esi,edi
    w8(0x89); w8(0xC7);                                     // mov edi, eax (funcId)
    w8(0x8B); w8(0x44); w8(0x24); w8(PRIM_TYPE);            // mov eax, [esp+primType]
    w8(0x8B); w8(0x4C); w8(0x24); w8(PRIM_COUNT);           // mov ecx, [esp+primCount]
    w8(0x85); w8(0xC9);                                     // test ecx, ecx
    w8(0x0F); w8(0x84); ovfPatch.push(off); w32(0);         // jz .ovf
    emitPrimitiveVertexCount(mem, () => off, w8, w32, ovfPatch);
    w8(0x8B); w8(0x44); w8(0x24); w8(STRIDE);               // mov eax, [esp+stride]
    w8(0x85); w8(0xC0);                                     // test eax, eax
    w8(0x0F); w8(0x84); ovfPatch.push(off); w32(0);         // jz .ovf
    w8(0xA8); w8(0x03);                                     // test al, 3 (dword-multiple only)
    w8(0x0F); w8(0x85); ovfPatch.push(off); w32(0);         // jnz .ovf
    w8(0x3D); w32(512);                                     // cmp eax, 512
    w8(0x0F); w8(0x87); ovfPatch.push(off); w32(0);         // ja .ovf
    w8(0x0F); w8(0xAF); w8(0xC8);                           // imul ecx, eax → byteCount
    w8(0x81); w8(0xF9); w32(65536);                         // cmp ecx, 64KiB
    w8(0x0F); w8(0x87); ovfPatch.push(off); w32(0);         // ja .ovf
    w8(0x8B); w8(0x74); w8(0x24); w8(P_DATA);               // mov esi, [esp+pData]
    w8(0x85); w8(0xF6);                                     // test esi, esi
    w8(0x0F); w8(0x84); ovfPatch.push(off); w32(0);         // jz .ovf
    w8(0x81); w8(0xFE); w32(ramLimit);                      // cmp esi, ramLimit (kills lea wrap)
    w8(0x0F); w8(0x83); ovfPatch.push(off); w32(0);         // jae .ovf
    w8(0x8D); w8(0x04); w8(0x0E);                           // lea eax, [esi+ecx] (end)
    w8(0x3D); w32(ramLimit);                                // cmp eax, ramLimit
    w8(0x0F); w8(0x87); ovfPatch.push(off); w32(0);         // ja .ovf
    w8(0x8B); w8(0x15); w32(ctrlAddr);                      // mov edx, [ctrlAddr]
    w8(0x8D); w8(0x44); w8(0x0A); w8(24);                   // lea eax, [edx+ecx+24]
    w8(0x3D); w32(capacity);                                // cmp eax, capacity
    w8(0x0F); w8(0x87); ovfPatch.push(off); w32(0);         // ja .ovf
    w8(0xBB); w32(dataBase);                                // mov ebx, dataBase
    w8(0x03); w8(0xDA);                                     // add ebx, edx
    w8(0x89); w8(0x3B);                                     // mov [ebx], edi (funcId)
    w8(0x8B); w8(0x44); w8(0x24); w8(THIS); w8(0x89); w8(0x43); w8(4);        // this
    w8(0x8B); w8(0x44); w8(0x24); w8(PRIM_TYPE); w8(0x89); w8(0x43); w8(8);   // primType
    w8(0x8B); w8(0x44); w8(0x24); w8(PRIM_COUNT); w8(0x89); w8(0x43); w8(12); // primCount
    w8(0x8B); w8(0x44); w8(0x24); w8(STRIDE); w8(0x89); w8(0x43); w8(16);     // stride
    w8(0x89); w8(0x4B); w8(20);                             // mov [ebx+20], ecx (byteCount)
    w8(0x8D); w8(0x7B); w8(24);                             // lea edi, [ebx+24]
    w8(0xC1); w8(0xE9); w8(2);                              // shr ecx, 2
    w8(0xF3); w8(0xA5);                                     // rep movsd
    w8(0x8B); w8(0x43); w8(20);                             // mov eax, [ebx+20]
    w8(0x83); w8(0xC0); w8(24);                             // add eax, 24
    w8(0x01); w8(0x05); w32(ctrlAddr);                      // add [ctrlAddr], eax
    w8(0x5F); w8(0x5E); w8(0x59); w8(0x5B); w8(0x5A);       // pops
    w8(0xBA); w32(0xB077);
    w8(0x31); w8(0xC0);                                     // xor eax, eax
    if (pf) w8(0x9D);                                       // popfd
    w8(0xC2); w8(20); w8(0);                                // ret 20

    const ovfAddr = off;                                    // .ovf: OUT-trap fallback
    w8(0x89); w8(0xF8);                                     // mov eax, edi
    w8(0x5F); w8(0x5E); w8(0x59); w8(0x5B); w8(0x5A);
    if (pf) w8(0x9D);                                       // popfd
    w8(0xBA); w32(0xB077);
    w8(0xEF);
    w8(0xC2); w8(20); w8(0);
    for (const p of ovfPatch) dv.setInt32(p, ovfAddr - (p + 4), true);

    if (off > codeRegionBase + CODE_SIZE) throw new Error('writeUpDrawCaptureTrampoline: code overflow');
    Logger.log(LogCategory.SYSTEM, `UpDrawCapture trampoline: 0x${trampStart.toString(16)}`);
    return { trampAddr: trampStart, codeRegionBase, codeRegionEnd: codeRegionBase + CODE_SIZE };
}

/**
 * Capture-at-call WBUF trampoline for IDirect3DDevice9_DrawIndexedPrimitiveUP
 * (this, PrimitiveType, MinVertexIndex, NumVertices, PrimitiveCount, pIndexData, IndexDataFormat,
 * pVertexStreamZeroData, VertexStreamZeroStride). Ring entry, the WBUF_ARG_UP_DRAW layout:
 * [funcId][this][primType][primCount][stride][byteCount][numVertices][indexFormat]
 * [indices, padded to a dword][vertices], with byteCount from numVertices on.
 *
 * Takes only calls the handler draws: a known type and index format, 1..0x4000 primitives,
 * 1..0xFFFF vertices from index 0 on, a dword stride up to 512, both arrays inside RAM and
 * 64 KiB of payload at most. Everything else, and a full ring, takes the OUT trap, whose handler
 * owns the errors. Register the code region non-preemptible (same rule as above).
 */
export function writeIndexedUpDrawCaptureTrampoline(
    allocator: StubAllocator,
    getMemory: () => Uint8Array,
    ctrlAddr: number,
    dataBase: number,
    capacity: number,
): { trampAddr: number; codeRegionBase: number; codeRegionEnd: number } {
    const CODE_SIZE = 448;
    const codeRegionBase = allocator.alloc(CODE_SIZE, 'THUNK_CODE', 'rx');
    const mem = getMemory();
    const dv = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    let off = codeRegionBase;
    const w8 = (v: number) => { mem[off++] = v & 0xFF; };
    const w32 = (v: number) => { dv.setUint32(off, v >>> 0, true); off += 4; };
    const ramLimit = mem.length >>> 0;
    const ovfPatch: number[] = [];
    const ovf = (cc: number) => { w8(0x0F); w8(cc); ovfPatch.push(off); w32(0); };
    const JAE = 0x83, JZ = 0x84, JNZ = 0x85, JA = 0x87;
    const pf = stubsPreserveEflags() ? 4 : 0;
    // 6 pushes [+ flags] + retAddr: the arguments from [esp+28+pf].
    const arg = (i: number) => 28 + pf + i * 4;
    const THIS = arg(0), PRIM_TYPE = arg(1), MIN_VERTEX = arg(2), NUM_VERTICES = arg(3), PRIM_COUNT = arg(4),
        P_INDICES = arg(5), FORMAT = arg(6), P_VERTICES = arg(7), STRIDE = arg(8);

    const trampStart = off;
    if (pf) w8(0x9C);                                       // pushfd
    w8(0x52); w8(0x53); w8(0x51); w8(0x56); w8(0x57); w8(0x55); // push edx,ebx,ecx,esi,edi,ebp
    w8(0x89); w8(0xC7);                                     // mov edi, eax (funcId)
    w8(0x83); w8(0x7C); w8(0x24); w8(MIN_VERTEX); w8(0);    // cmp dword [esp+minVertexIndex], 0
    ovf(JNZ);
    w8(0x8B); w8(0x4C); w8(0x24); w8(PRIM_COUNT);           // mov ecx, [esp+primCount]
    w8(0x8D); w8(0x51); w8(0xFF);                           // lea edx, [ecx-1]
    w8(0x81); w8(0xFA); w32(0x3FFF);                        // cmp edx, 0x3FFF
    ovf(JA);
    w8(0x8B); w8(0x44); w8(0x24); w8(PRIM_TYPE);            // mov eax, [esp+primType]
    emitPrimitiveVertexCount(mem, () => off, w8, w32, ovfPatch); // ecx = index count
    w8(0x8B); w8(0x44); w8(0x24); w8(FORMAT);               // mov eax, [esp+format]
    w8(0x83); w8(0xF8); w8(102);                            // cmp eax, D3DFMT_INDEX32
    w8(0x75); w8(0x04);                                     // jne +4
    w8(0x01); w8(0xC9);                                     //   add ecx, ecx
    w8(0xEB); w8(0x09);                                     //   jmp .words
    w8(0x83); w8(0xF8); w8(101);                            // cmp eax, D3DFMT_INDEX16
    ovf(JNZ);
    // .words: ecx counts 16-bit words
    w8(0x8D); w8(0x6C); w8(0x09); w8(0x03);                 // lea ebp, [ecx+ecx+3]
    w8(0x83); w8(0xE5); w8(0xFC);                           // and ebp, -4 (index bytes, padded)
    w8(0x8B); w8(0x74); w8(0x24); w8(P_INDICES);            // mov esi, [esp+pIndices]
    w8(0x85); w8(0xF6);                                     // test esi, esi
    ovf(JZ);
    w8(0x81); w8(0xFE); w32(ramLimit);                      // cmp esi, ramLimit (kills lea wrap)
    ovf(JAE);
    w8(0x8D); w8(0x04); w8(0x2E);                           // lea eax, [esi+ebp] (end)
    w8(0x3D); w32(ramLimit);                                // cmp eax, ramLimit
    ovf(JA);
    w8(0x8B); w8(0x44); w8(0x24); w8(STRIDE);               // mov eax, [esp+stride]
    w8(0x85); w8(0xC0);                                     // test eax, eax
    ovf(JZ);
    w8(0xA8); w8(0x03);                                     // test al, 3 (dword-multiple only)
    ovf(JNZ);
    w8(0x3D); w32(512);                                     // cmp eax, 512
    ovf(JA);
    w8(0x8B); w8(0x54); w8(0x24); w8(NUM_VERTICES);         // mov edx, [esp+numVertices]
    w8(0x8D); w8(0x5A); w8(0xFF);                           // lea ebx, [edx-1]
    w8(0x81); w8(0xFB); w32(0xFFFE);                        // cmp ebx, 0xFFFE (kills imul wrap)
    ovf(JA);
    w8(0x0F); w8(0xAF); w8(0xC2);                           // imul eax, edx (vertex bytes)
    w8(0x8D); w8(0x54); w8(0x28); w8(0x08);                 // lea edx, [eax+ebp+8] (byteCount)
    w8(0x81); w8(0xFA); w32(65536);                         // cmp edx, 64KiB
    ovf(JA);
    w8(0x8B); w8(0x5C); w8(0x24); w8(P_VERTICES);           // mov ebx, [esp+pVertices]
    w8(0x85); w8(0xDB);                                     // test ebx, ebx
    ovf(JZ);
    w8(0x81); w8(0xFB); w32(ramLimit);                      // cmp ebx, ramLimit (kills add wrap)
    ovf(JAE);
    w8(0x01); w8(0xD8);                                     // add eax, ebx (end)
    w8(0x3D); w32(ramLimit);                                // cmp eax, ramLimit
    ovf(JA);
    w8(0xA1); w32(ctrlAddr);                                // mov eax, [ctrlAddr]
    w8(0x8D); w8(0x5C); w8(0x10); w8(24);                   // lea ebx, [eax+edx+24]
    w8(0x81); w8(0xFB); w32(capacity);                      // cmp ebx, capacity
    ovf(JA);
    w8(0x8D); w8(0x98); w32(dataBase);                      // lea ebx, [eax+dataBase]
    w8(0x89); w8(0x3B);                                     // mov [ebx], edi (funcId)
    for (const [i, disp] of [THIS, PRIM_TYPE, PRIM_COUNT, STRIDE].entries()) {
        w8(0x8B); w8(0x44); w8(0x24); w8(disp);             // mov eax, [esp+disp]
        w8(0x89); w8(0x43); w8((i + 1) * 4);                // mov [ebx+(i+1)*4], eax
    }
    w8(0x89); w8(0x53); w8(20);                             // mov [ebx+20], edx (byteCount)
    w8(0x8B); w8(0x44); w8(0x24); w8(NUM_VERTICES); w8(0x89); w8(0x43); w8(24);
    w8(0x8B); w8(0x44); w8(0x24); w8(FORMAT); w8(0x89); w8(0x43); w8(28);
    w8(0x8D); w8(0x7B); w8(32);                             // lea edi, [ebx+32]
    w8(0x89); w8(0xC8);                                     // mov eax, ecx
    w8(0xD1); w8(0xE9);                                     // shr ecx, 1
    w8(0xF3); w8(0xA5);                                     // rep movsd (indices)
    w8(0xA8); w8(0x01);                                     // test al, 1
    w8(0x74); w8(0x04);                                     // jz +4
    w8(0x0F); w8(0xB7); w8(0x06);                           //   movzx eax, word [esi]
    w8(0xAB);                                               //   stosd
    w8(0x8B); w8(0x74); w8(0x24); w8(P_VERTICES);           // mov esi, [esp+pVertices]
    w8(0x8D); w8(0x4A); w8(0xF8);                           // lea ecx, [edx-8]
    w8(0x29); w8(0xE9);                                     // sub ecx, ebp (vertex bytes)
    w8(0xC1); w8(0xE9); w8(2);                              // shr ecx, 2
    w8(0xF3); w8(0xA5);                                     // rep movsd
    w8(0x83); w8(0xC2); w8(24);                             // add edx, 24
    w8(0x01); w8(0x15); w32(ctrlAddr);                      // add [ctrlAddr], edx
    w8(0x5D); w8(0x5F); w8(0x5E); w8(0x59); w8(0x5B); w8(0x5A); // pops
    w8(0xBA); w32(0xB077);
    w8(0x31); w8(0xC0);                                     // xor eax, eax
    if (pf) w8(0x9D);                                       // popfd
    w8(0xC2); w8(36); w8(0);                                // ret 36

    const ovfAddr = off;                                    // .ovf: OUT-trap fallback
    w8(0x89); w8(0xF8);                                     // mov eax, edi
    w8(0x5D); w8(0x5F); w8(0x5E); w8(0x59); w8(0x5B); w8(0x5A);
    if (pf) w8(0x9D);                                       // popfd
    w8(0xBA); w32(0xB077);
    w8(0xEF);
    w8(0xC2); w8(36); w8(0);
    for (const p of ovfPatch) dv.setInt32(p, ovfAddr - (p + 4), true);

    if (off > codeRegionBase + CODE_SIZE) throw new Error('writeIndexedUpDrawCaptureTrampoline: code overflow');
    Logger.log(LogCategory.SYSTEM, `IndexedUpDrawCapture trampoline: 0x${trampStart.toString(16)} (${off - trampStart} bytes)`);
    return { trampAddr: trampStart, codeRegionBase, codeRegionEnd: codeRegionBase + CODE_SIZE };
}

/** The size rule of a counted capture: `Count` units of `unitDwords`, inside a bank of `limit` units. */
export interface CountedCaptureSpec { unitDwords: 1 | 4; limit: number }

/**
 * GENERIC capture-at-call WBUF trampoline for a stdcall `Set(this, Start, pData, Count)` that
 * writes `Count` units of a register bank (the integer and boolean shader constants). Ring entry
 * (variable stride): [funcId][this][Start][pData][Count][byteCount][payload...], the
 * WBUF_ARG_UP_DRAW layout.
 *
 * Answers only what the handler always accepts: 0 < Count, Start + Count <= limit, a pointer
 * inside RAM. Everything else, and a full ring, takes the OUT trap, whose handler owns the
 * errors. Register the code region non-preemptible (same rule as the captures above).
 */
export function writeCountedCaptureTrampoline(
    allocator: StubAllocator,
    getMemory: () => Uint8Array,
    ctrlAddr: number,
    dataBase: number,
    capacity: number,
    spec: CountedCaptureSpec,
): { trampAddr: number; codeRegionBase: number; codeRegionEnd: number } {
    const { unitDwords, limit } = spec;
    if ((unitDwords !== 1 && unitDwords !== 4) || !Number.isInteger(limit) || limit < 1 || limit > 256) {
        throw new Error(`writeCountedCaptureTrampoline: bad spec ${JSON.stringify(spec)}`);
    }
    const CODE_SIZE = 256;
    const codeRegionBase = allocator.alloc(CODE_SIZE, 'THUNK_CODE', 'rx');
    const mem = getMemory();
    const dv = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    let off = codeRegionBase;
    const w8 = (v: number) => { mem[off++] = v & 0xFF; };
    const w32 = (v: number) => { dv.setUint32(off, v >>> 0, true); off += 4; };
    const ramLimit = mem.length >>> 0;
    const ovfPatch: number[] = [];
    const pf = stubsPreserveEflags() ? 4 : 0;
    // 5 pushes [+ flags] + retAddr: this, Start, pData, Count from [esp+24+pf].
    const argDisp = (i: number) => 24 + pf + i * 4;
    const START = argDisp(1), P_DATA = argDisp(2), COUNT = argDisp(3);

    const trampStart = off;
    if (pf) w8(0x9C);                                       // pushfd
    w8(0x52); w8(0x53); w8(0x51); w8(0x56); w8(0x57);       // push edx,ebx,ecx,esi,edi
    w8(0x89); w8(0xC7);                                     // mov edi, eax (funcId)
    w8(0x8B); w8(0x4C); w8(0x24); w8(COUNT);                // mov ecx, [esp+Count]
    w8(0x85); w8(0xC9);                                     // test ecx, ecx
    w8(0x0F); w8(0x84); ovfPatch.push(off); w32(0);         // jz .ovf
    w8(0x81); w8(0xF9); w32(limit);                         // cmp ecx, limit
    w8(0x0F); w8(0x87); ovfPatch.push(off); w32(0);         // ja .ovf
    w8(0x8B); w8(0x44); w8(0x24); w8(START);                // mov eax, [esp+Start]
    w8(0x3D); w32(limit);                                   // cmp eax, limit (kills add wrap)
    w8(0x0F); w8(0x87); ovfPatch.push(off); w32(0);         // ja .ovf
    w8(0x01); w8(0xC8);                                     // add eax, ecx
    w8(0x3D); w32(limit);                                   // cmp eax, limit
    w8(0x0F); w8(0x87); ovfPatch.push(off); w32(0);         // ja .ovf
    w8(0xC1); w8(0xE1); w8(unitDwords === 4 ? 4 : 2);       // shl ecx, n (byteCount)
    w8(0x8B); w8(0x74); w8(0x24); w8(P_DATA);               // mov esi, [esp+pData]
    w8(0x85); w8(0xF6);                                     // test esi, esi
    w8(0x0F); w8(0x84); ovfPatch.push(off); w32(0);         // jz .ovf
    w8(0x81); w8(0xFE); w32(ramLimit);                      // cmp esi, ramLimit (kills lea wrap)
    w8(0x0F); w8(0x83); ovfPatch.push(off); w32(0);         // jae .ovf
    w8(0x8D); w8(0x04); w8(0x0E);                           // lea eax, [esi+ecx] (end)
    w8(0x3D); w32(ramLimit);                                // cmp eax, ramLimit
    w8(0x0F); w8(0x87); ovfPatch.push(off); w32(0);         // ja .ovf
    w8(0x8B); w8(0x15); w32(ctrlAddr);                      // mov edx, [ctrlAddr]
    w8(0x8D); w8(0x44); w8(0x0A); w8(24);                   // lea eax, [edx+ecx+24]
    w8(0x3D); w32(capacity);                                // cmp eax, capacity
    w8(0x0F); w8(0x87); ovfPatch.push(off); w32(0);         // ja .ovf
    w8(0xBB); w32(dataBase);                                // mov ebx, dataBase
    w8(0x03); w8(0xDA);                                     // add ebx, edx
    w8(0x89); w8(0x3B);                                     // mov [ebx], edi (funcId)
    for (let i = 0; i < 4; i++) {
        w8(0x8B); w8(0x44); w8(0x24); w8(argDisp(i));       // mov eax, [esp+disp]
        w8(0x89); w8(0x43); w8((i + 1) * 4);                // mov [ebx+(i+1)*4], eax
    }
    w8(0x89); w8(0x4B); w8(20);                             // mov [ebx+20], ecx (byteCount)
    w8(0x8D); w8(0x7B); w8(24);                             // lea edi, [ebx+24]
    w8(0xC1); w8(0xE9); w8(2);                              // shr ecx, 2
    w8(0xF3); w8(0xA5);                                     // rep movsd
    w8(0x8B); w8(0x43); w8(20);                             // mov eax, [ebx+20]
    w8(0x83); w8(0xC0); w8(24);                             // add eax, 24
    w8(0x01); w8(0x05); w32(ctrlAddr);                      // add [ctrlAddr], eax
    w8(0x5F); w8(0x5E); w8(0x59); w8(0x5B); w8(0x5A);       // pops
    w8(0xBA); w32(0xB077);
    w8(0x31); w8(0xC0);                                     // xor eax, eax
    if (pf) w8(0x9D);                                       // popfd
    w8(0xC2); w8(16); w8(0);                                // ret 16

    const ovfAddr = off;                                    // .ovf: OUT-trap fallback
    w8(0x89); w8(0xF8);                                     // mov eax, edi
    w8(0x5F); w8(0x5E); w8(0x59); w8(0x5B); w8(0x5A);
    if (pf) w8(0x9D);                                       // popfd
    w8(0xBA); w32(0xB077);
    w8(0xEF);
    w8(0xC2); w8(16); w8(0);
    for (const p of ovfPatch) dv.setInt32(p, ovfAddr - (p + 4), true);

    if (off > codeRegionBase + CODE_SIZE) throw new Error('writeCountedCaptureTrampoline: code overflow');
    Logger.log(LogCategory.SYSTEM,
        `CountedCapture trampoline: 0x${trampStart.toString(16)} (unit=${unitDwords}dw limit=${limit})`);
    return { trampAddr: trampStart, codeRegionBase, codeRegionEnd: codeRegionBase + CODE_SIZE };
}
