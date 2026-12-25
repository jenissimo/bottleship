// Characterization harness for ThunkDispatcher (god-object #1).
// The constructor only needs a v86 handle
// (no WASM/DOM), so it instantiates clean in isolation with a fake. We then pin the
// pure sub-functions that the async-park / sync-RET paths depend on, ahead of the
// async-park atomicization. These are CHARACTERIZATION tests: they
// assert what the code does TODAY. Pin first, slice second.

import { afterEach, beforeEach, describe, it, expect } from 'bun:test';
import { ThunkDispatcher } from '../../src/worker/core/thunking/thunk-dispatcher';
import { Logger } from '../../src/worker/core/logger';
import { stubRegistry } from '../../src/worker/core/diagnostics/stub-registry';
import { preemptionManager } from '../../src/worker/core/cpu/preemption-manager';
import { System } from '../../src/worker/core/system';
import { ThunkBoundaryKind } from '../../src/worker/core/scheduler/types';
import { TimeService } from '../../src/worker/runtime/time';

const SPIN_ADDR = 0xdead0000;

/** Construct a dispatcher with fakes; no v86/DOM is touched (emulator-ready never fires). */
function mkDispatcher(): any {
    return new ThunkDispatcher({ add_listener: () => {} } as any, {} as any);
}

/** Bind a fresh guest-memory window so the cached-view-dependent helpers run. */
function bindMemory(d: any, size = 0x10000): { mem: Uint8Array; dv: DataView } {
    const mem = new Uint8Array(size);
    const dv = new DataView(mem.buffer);
    d.cachedMem8 = mem;
    d.cachedDataView = dv;
    d.memLength = mem.length;
    d.spinLoopAddress = SPIN_ADDR;
    // The dispatcher's cache-validity test reads the CPU-state views, not the
    // memory Proxy (isDataViewValid) — a fixture that binds only mem8/DataView
    // models half a cache and reads back as detached.
    d.cachedWasmBuffer = mem.buffer;
    d.cachedReg32Raw = new Int32Array(mem.buffer, 64, 8);
    d.cachedFlagsRaw = new Int32Array(mem.buffer, 120, 1);
    d.cachedIpRaw = new Int32Array(mem.buffer, 556, 1);
    d.cachedSegOffsetsRaw = new Int32Array(mem.buffer, 736, 8);
    d.cachedMem32 = new Uint32Array(mem.buffer, 0, size >>> 2);
    return { mem, dv };
}

describe('ThunkDispatcher — instantiation', () => {
    it('constructs in isolation with a fake v86 (no WASM/DOM)', () => {
        expect(mkDispatcher()).toBeTruthy();
    });
});

describe('ThunkDispatcher — failed sync call ABI', () => {
    let originalProcess: typeof System.prototype.process;
    beforeEach(() => {
        originalProcess = System.getInstance().process;
        System.getInstance().process = null;
    });
    afterEach(() => { System.getInstance().process = originalProcess; });

    for (const failure of ['missing', 'throw'] as const) {
        for (const cleanup of [0, 16]) {
            it(`${failure} handler preserves the stub RET ${cleanup} at the scheduler boundary`, () => {
                const d = mkDispatcher();
                const { dv } = bindMemory(d);
                const id = 0x1000;
                const name = 'kernel32:MissingCall';
                const cpu = { reg32: d.cachedReg32Raw, instruction_pointer: d.cachedIpRaw, flags: d.cachedFlagsRaw };
                cpu.reg32[4] = 0x1000;
                cpu.instruction_pointer[0] = 0x00402000;
                dv.setUint32(0x1000, 0x00401000, true);
                d.cachedCpu = cpu;
                d.namesTable[id] = name;
                d.argCountsTable[id] = 4;
                d.stackCleanupTable[id] = cleanup;
                d.thunkGenerator = { getStubById: () => ({ dllName: 'kernel32', functionName: 'MissingCall', argCount: 4 }) };
                d.markHleRegistrationComplete();
                d.validateReturnAddrFast = () => true;
                d._trySameNameLookup = d._tryDllForward = d._tryPendingRegistration = () => null;
                const boundaries: Array<[ThunkBoundaryKind, number]> = [];
                d.ensureScheduler = () => ({
                    isThreadExitId: () => false,
                    getCurrentThreadId: () => 1,
                    getCurrentThread: () => null,
                    setLastError: () => {},
                    onThunkBoundary: (_cpu: unknown, kind: ThunkBoundaryKind, bytes: number) => boundaries.push([kind, bytes]),
                });
                if (failure === 'throw') d.dispatchTable[id] = () => { throw new Error('handler failed'); };

                d._handlePortWriteSlow(id, true);

                expect(boundaries).toEqual([[ThunkBoundaryKind.THUNK_STUB, cleanup]]);
                expect(cpu.reg32[4]).toBe(0x1000);
                expect(d.lastExpectedEspAfterReturn).toBe(0x1004 + cleanup);
                expect(d.lastThunkIdAfterReturn).toBe(id);
                expect(d.lastThunkName).toBe(name);
            });
        }
    }
});

describe('ThunkDispatcher — retained handler inputs', () => {
    for (const mode of ['async', 'callback'] as const) {
        it(`${mode} handlers retain their entry registers and arguments across later thunks`, () => {
            const d = mkDispatcher();
            const { dv } = bindMemory(d);
            const id = 0x1000;
            const cpu = { reg32: d.cachedReg32Raw, instruction_pointer: d.cachedIpRaw, flags: d.cachedFlagsRaw };
            d.cachedCpu = cpu;
            d.namesTable[id] = 'kernel32:RetainedInputs';
            d.argCountsTable[id] = 1;
            d.stackCleanupTable[id] = 4;
            d.thunkGenerator = { getStubById: () => ({ dllName: 'kernel32', functionName: 'RetainedInputs', argCount: 1 }) };
            d.markHleRegistrationComplete();
            d.validateReturnAddrFast = () => true;
            d.ensureScheduler = () => ({ isThreadExitId: () => false, getCurrentThreadId: () => 1, getCurrentThread: () => null });
            d._handleSyncResult = d._handleAsyncResult = d.notifySchedulerBoundary = () => {};
            const inputs: Array<{ ctx: any; args: number[] }> = [];
            d.dispatchTable[id] = (ctx: any, _mem: Uint8Array, args: number[]) => {
                inputs.push({ ctx, args });
                return mode === 'async' ? new Promise(() => {}) : { value: 0, suspendedForCallback: true };
            };
            for (let i = 0; i < 2; i++) {
                cpu.reg32[4] = 0x1000 + i * 0x100;
                cpu.reg32[6] = 10 + i;
                // Keep return-address symbol lookup outside this handler-lifetime fixture.
                dv.setUint32(cpu.reg32[4], 0x100, true);
                dv.setUint32(cpu.reg32[4] + 4, 30 + i, true);
                d._handlePortWriteSlow(id, true);
            }
            expect(inputs[0]!.ctx.esp).toBe(0x1000);
            expect(inputs[0]!.ctx.esi).toBe(10);
            expect(inputs[0]!.args[0]).toBe(30);
            expect(inputs[1]!.ctx.esp).toBe(0x1100);
            expect(inputs[1]!.args[0]).toBe(31);
        });
    }
});

describe('ThunkDispatcher — WBUF dynarec lifecycle', () => {
    it('clears stale descriptors on reset and re-registers VS/PS/barrier hot slots', () => {
        let generation = 0;
        const names = [
            'IDirect3DDevice9_SetVertexShaderConstantF',
            'IDirect3DDevice9_SetPixelShaderConstantF',
            'IDirect3DDevice9_DrawIndexedPrimitive',
        ];
        const makeStubs = () => names.map((functionName, i) => ({
            dllName: 'd3d9', functionName,
            functionId: 100 + generation * 10 + i,
            address: 0x1000 + generation * 0x300 + i * 0x20,
            argCount: i < 2 ? 4 : 7,
            stackCleanupBytes: i < 2 ? 16 : 28,
        }));
        let stubs = makeStubs();
        const generator = {
            findStubsByName: (dll: string, fn: string) => stubs.filter(s =>
                s.dllName.toLowerCase() === dll.toLowerCase() && s.functionName.toLowerCase() === fn.toLowerCase()),
            getAllStubs: () => stubs,
            getStubById: (id: number) => stubs.find(s => s.functionId === id),
        };
        const registrations: number[][] = [];
        const hot: number[][] = [];
        let clears = 0;
        const exports = {
            jit_dirty_cache: () => {},
            jit_wbuf_intrinsic_set_enabled: () => {},
            jit_wbuf_intrinsic_register: (...args: number[]) => { registrations.push(args); return 1; },
            jit_wbuf_intrinsic_mark_hot: (...args: number[]) => { hot.push(args); return 1; },
            jit_wbuf_intrinsic_clear_registry: () => { clears++; },
        };
        const pm = preemptionManager as any;
        const oldExports = pm.wasmExports;
        pm.wasmExports = exports;
        try {
            const d = new ThunkDispatcher({ add_listener: () => {} } as any, generator as any) as any;
            bindMemory(d, 0x10000);
            d.writeBufControlAddr = 0x3000;
            d.writeBufDataBase = 0x4000;
            d.writeBufCapacity = 0x2000;
            d.writeBufTrampolineAddrs[12] = 0x2800; // seven-arg stdcall barrier
            d.writeBufTrampolineAddrs[20] = 0x2900; // shader constants
            const handler = () => {};

            d.registerShaderConstantWriteBufferFunction('d3d9', names[0], handler);
            d.registerShaderConstantWriteBufferFunction('d3d9', names[1], handler);
            d.registerWriteBufferFunction('d3d9', names[2], 7, handler, true, 0, { barrier: true });
            expect(hot.map(args => args[0])).toEqual([0, 1, 2]);

            d.reset();
            expect(clears).toBe(1);
            generation++;
            stubs = makeStubs();
            d.applyPendingRegistrations();

            expect(registrations.slice(-3).map(args => [args[0], args[1]])).toEqual(
                stubs.map(s => [s.address, s.functionId]),
            );
            expect(hot.slice(-3).map(args => args[0])).toEqual([0, 1, 2]);
        } finally {
            pm.wasmExports = oldExports;
        }
    });
});

describe('ThunkDispatcher — zero-argument WBUF registration', () => {
    it('patches every zero-arity stub to the zero-arg trampoline, skips declared arities, replays after reset', () => {
        let generation = 0;
        const makeStubs = () => [
            { dllName: 'opengl32', functionName: 'glPushMatrix', functionId: 200 + generation * 10, address: 0x1000 + generation * 0x100, argCount: 0 },
            { dllName: 'opengl32', functionName: 'glPushMatrix', functionId: 201 + generation * 10, address: 0x1020 + generation * 0x100 },
            { dllName: 'opengl32', functionName: 'glPushMatrix', functionId: 202 + generation * 10, address: 0x1040 + generation * 0x100, argCount: 2 },
        ];
        let stubs = makeStubs();
        const generator = {
            findStubsByName: (dll: string, fn: string) => stubs.filter(s =>
                s.dllName.toLowerCase() === dll.toLowerCase() && s.functionName.toLowerCase() === fn.toLowerCase()),
            getAllStubs: () => stubs,
            getStubById: (id: number) => stubs.find(s => s.functionId === id),
        };
        const pm = preemptionManager as any;
        const oldExports = pm.wasmExports;
        pm.wasmExports = { jit_dirty_cache: () => {}, jit_wbuf_intrinsic_clear_registry: () => {} };
        try {
            const d = new ThunkDispatcher({ add_listener: () => {} } as any, generator as any) as any;
            const { mem } = bindMemory(d, 0x10000);
            d.writeBufControlAddr = 0x3000;
            d.writeBufTrampolineAddrs[21] = 0x2a00;
            const handler = () => {};
            expect(d.registerZeroArgWriteBufferFunction('opengl32', 'glPushMatrix', handler)).toBe(true);
            const jmpTarget = (addr: number) => (addr + 10 + new DataView(mem.buffer).getInt32(addr + 6, true)) >>> 0;
            for (const s of stubs.slice(0, 2)) {
                expect(mem[s.address + 5]).toBe(0xE9);
                expect(jmpTarget(s.address)).toBe(0x2a00);
                expect(d.writeBufHandlerTable[s.functionId]).toBe(handler);
                expect(d.writeBufArgCountTable[s.functionId]).toBe(1);
            }
            expect(mem[stubs[2]!.address + 5]).not.toBe(0xE9);
            expect(d.writeBufHandlerTable[stubs[2]!.functionId]).toBeFalsy();

            d.reset();
            generation++;
            stubs = makeStubs();
            bindMemory(d, 0x10000);
            d.writeBufControlAddr = 0x3000;
            d.writeBufTrampolineAddrs[21] = 0x2a00;
            d.applyPendingRegistrations();
            const fresh = d.cachedMem8 as Uint8Array;
            expect(fresh[stubs[0]!.address + 5]).toBe(0xE9);
            expect(d.writeBufHandlerTable[stubs[0]!.functionId]).toBe(handler);
        } finally {
            pm.wasmExports = oldExports;
        }
    });
});

describe('ThunkDispatcher — cache validity is Proxy-free', () => {
    /** v86's memory view (vendor/v86/src/lib.js): every property read is a trap. */
    function proxyMem(memory: WebAssembly.Memory): { view: Uint8Array; gets: () => number } {
        let n = 0, cached: Uint8Array | null = null, cachedBuffer: ArrayBufferLike | null = null;
        const resolve = () => {
            if (cachedBuffer !== memory.buffer) {
                cachedBuffer = memory.buffer;
                cached = new Uint8Array(cachedBuffer);
            }
            return cached!;
        };
        const view = new Proxy({} as Uint8Array, {
            get(_t, prop) {
                n++;
                const b = resolve();
                const x = (b as any)[prop];
                return typeof x === 'function' ? x.bind(b) : x;
            },
            set(_t, prop, value) { (resolve() as any)[prop] = value; return true; },
        });
        return { view, gets: () => n };
    }

    function bindWasm(d: any, memory: WebAssembly.Memory, view: Uint8Array): void {
        const buf = memory.buffer;
        d.cachedMem8 = view;
        d.cachedDataView = new DataView(buf);
        d.memLength = buf.byteLength;
        d.cachedWasmBuffer = buf;
        d.cachedReg32Raw = new Int32Array(buf, 64, 8);
        d.cachedMem32 = new Uint32Array(buf, 0, buf.byteLength >>> 2);
    }

    it('answers without touching v86 memory Proxy', () => {
        const memory = new WebAssembly.Memory({ initial: 2 });
        const { view, gets } = proxyMem(memory);
        const d = mkDispatcher() as any;
        bindWasm(d, memory, view);
        const before = gets();
        for (let i = 0; i < 1000; i++) expect(d.isDataViewValid()).toBe(true);
        expect(gets() - before).toBe(0);
    });

    it('reports invalid once a wasm grow detaches the cached buffer', () => {
        const memory = new WebAssembly.Memory({ initial: 2 });
        const { view } = proxyMem(memory);
        const d = mkDispatcher() as any;
        bindWasm(d, memory, view);
        expect(d.isDataViewValid()).toBe(true);
        memory.grow(1);                       // detaches the ArrayBuffer the views sit on
        expect(d.isDataViewValid()).toBe(false);
    });

    it('reports invalid when the DataView and the CPU views disagree on a buffer', () => {
        const memory = new WebAssembly.Memory({ initial: 2 });
        const { view } = proxyMem(memory);
        const d = mkDispatcher() as any;
        bindWasm(d, memory, view);
        d.cachedDataView = new DataView(new ArrayBuffer(0x1000)); // half-refreshed cache
        expect(d.isDataViewValid()).toBe(false);
    });
});

describe('ThunkDispatcher.redirectStackToSpinLoop (async-park step b)', () => {
    it('overwrites [esp] with spinLoopAddress and returns the original return address', () => {
        const d = mkDispatcher();
        const { dv } = bindMemory(d);
        const esp = 0x200;
        dv.setUint32(esp, 0x12345678, true); // guest return address at [esp]

        const original = d.redirectStackToSpinLoop(esp);

        expect(original).toBe(0x12345678);
        expect(dv.getUint32(esp, true)).toBe(SPIN_ADDR); // RET N now lands on the spin loop
    });

    it('returns undefined for out-of-bounds esp (and leaves memory untouched)', () => {
        const d = mkDispatcher();
        const { mem } = bindMemory(d);
        expect(d.redirectStackToSpinLoop(0)).toBeUndefined();          // esp < 4
        expect(d.redirectStackToSpinLoop(mem.length)).toBeUndefined(); // esp + 4 > length
        expect(d.redirectStackToSpinLoop(mem.length - 2)).toBeUndefined();
    });

    it('returns undefined when no valid data view is bound', () => {
        const d = mkDispatcher();
        d.cachedDataView = null;
        d.cachedMem8 = null;
        expect(d.redirectStackToSpinLoop(0x200)).toBeUndefined();
    });
});

describe('ThunkDispatcher.resolveThunkCleanup (sync + async cleanup)', () => {
    const MAX = 65536;

    it('returns the cached stackCleanupTable value when present (authoritative)', () => {
        const d = mkDispatcher();
        d.stackCleanupTable[42] = 16;
        expect(d.resolveThunkCleanup(42, 99)).toBe(16);
    });

    it('treats cleanup 0 (cdecl / RET) as a valid cached value, not a miss', () => {
        const d = mkDispatcher();
        d.stackCleanupTable[7] = 0;
        // Stub decode so a miss would be detectable; it must NOT be consulted.
        d.decodeThunkStubCleanupById = () => 0xbad;
        expect(d.resolveThunkCleanup(7, 4)).toBe(0);
    });

    it('falls back to argCount*4 when neither cache nor stub decode resolves', () => {
        const d = mkDispatcher();
        d.stackCleanupTable[100] = -1;       // cache miss
        d.decodeThunkStubCleanupById = () => -1; // decode miss
        expect(d.resolveThunkCleanup(100, 5)).toBe(20);
        expect(d.resolveThunkCleanup(100, -1)).toBe(0); // unknown argCount -> 0
    });

    it('prefers stub decode over the argCount fallback on a cache miss', () => {
        const d = mkDispatcher();
        d.stackCleanupTable[101] = -1;
        d.decodeThunkStubCleanupById = () => 12;
        expect(d.resolveThunkCleanup(101, 99)).toBe(12);
    });

    it('skips the cache for out-of-range function ids', () => {
        const d = mkDispatcher();
        d.decodeThunkStubCleanupById = () => -1;
        expect(d.resolveThunkCleanup(0, 3)).toBe(12);   // id 0 -> no cache, fallback 3*4
        expect(d.resolveThunkCleanup(MAX, 2)).toBe(8);  // id >= MAX -> no cache, fallback 2*4
    });
});

describe('ThunkDispatcher.tryApplyPendingAsyncRestoreAtSafePoint — per-thread drain (no head-of-line)', () => {
    // Faithful-to-NT regression: async-thunk completions are PER-THREAD and independent
    // (IoCompleteRequest → KiUnwaitThread). The HP #7 livelock was head-of-line blocking — a
    // blocked head restore starved a ready cross-thread completion behind it. These tests pin
    // the two-phase drain: Phase 1 readies cross-thread waiters regardless of the head; Phase 2
    // applies the CURRENT thread's restore by thread-id lookup, not by FIFO position.
    function mkWithScheduler() {
        const d = mkDispatcher();
        bindMemory(d);
        const tr = { woken: [] as number[], switched: [] as number[], appliedTids: [] as number[], parked: new Set<number>(), rejected: [] as string[] };
        let currentTid = 1;
        const sched = {
            getCurrentThreadId: () => currentTid,
            getCurrentThread: () => ({ id: currentTid, kernelPinCount: 0, state: 2 /* RUNNING */ }),
            wakeThreadForAsyncCompletion: (tid: number) => { tr.woken.push(tid); return true; },
            markThreadRunningAfterAsyncWake: (_tid: number) => true,
            requestSwitchToThread: (tid: number) => { tr.switched.push(tid); },
            isThreadAsyncParked: (tid: number) => tr.parked.has(tid),
            traceTimerEvent: () => {},
            traceAsyncRestore: () => {},
            validateAsyncRestoreTarget: () => ({ ok: true }),
            rejectAsyncRestore: (_tid: number, reason: string) => { tr.rejected.push(reason); },
        };
        d.ensureScheduler = () => sched;
        d.updateMemoryCache = () => {};                          // avoid v86 deps
        d.isInAsyncCallbackStubRange = () => false;
        d.isInAsyncThunkStubReturnPath = () => false;
        // Stub the register-apply: we test SELECTION (which restore drains), not the CPU writes.
        d.applyPendingAsyncRestoreAtSafePoint = (pending: any) => { tr.appliedTids.push(pending.info.threadId); };
        return { d, tr, sched, setCurrent: (t: number) => { currentTid = t; } };
    }
    const cpu = { instruction_pointer: [0x401000], reg32: [0, 0, 0, 0, 0x200] }; // eip not at spin loop
    const restore = (threadId: number, name: string, gen = 1) => ({
        info: { threadId, asyncParkGeneration: gen, returnAddr: 0x401000, esp: 0x200, functionId: 0x44 },
        returnValue: 0,
        cleanupBytes: 0,
        completionName: name,
    });

    it('Phase 1: readies a cross-thread waiter even when the FIFO head is blocked (head-of-line eliminated)', () => {
        const { d, tr } = mkWithScheduler();
        tr.parked.add(3);                                        // T3 is async-parked & ready
        d._callbackManager = { hasInFlightCallbacks: () => true, getPendingCount: () => 1, hasSavedThunkContext: () => false }; // current (T1) blocked
        d.pendingAsyncRestores = [restore(1, 'blockedHead'), restore(3, 'readyCrossThread')];

        const applied = d.tryApplyPendingAsyncRestoreAtSafePoint(cpu);

        expect(tr.woken).toContain(3);                           // T3 readied despite blocked head
        expect(tr.switched).toContain(3);                        // switch requested toward T3
        expect(tr.appliedTids).toEqual([]);                      // nothing applied this tick (T1 blocked, T3 cross-thread)
        expect(applied).toBe(false);
        expect(d.pendingAsyncRestores.length).toBe(2);           // both still queued
    });

    it('Phase 2: applies the CURRENT thread\'s restore by thread-id, not the head', () => {
        const { d, tr, setCurrent } = mkWithScheduler();
        d._callbackManager = { hasInFlightCallbacks: () => false, getPendingCount: () => 0, hasSavedThunkContext: () => false };
        tr.parked.add(3);
        d.pendingAsyncRestores = [restore(1, 'otherThreadHead'), restore(3, 'currentParked')];
        setCurrent(3);                                           // scheduler switched to T3 (still parked)

        const applied = d.tryApplyPendingAsyncRestoreAtSafePoint(cpu);

        expect(applied).toBe(true);
        expect(tr.appliedTids).toEqual([3]);                     // T3's restore applied even though head is T1's
        expect(d.pendingAsyncRestores.some((p: any) => p.info.threadId === 3)).toBe(false); // T3 drained
        expect(d.pendingAsyncRestores.some((p: any) => p.info.threadId === 1)).toBe(true);  // T1's head untouched
    });

    it('preflight drops stale-generation restore before wake/apply', () => {
        const { d, tr, sched } = mkWithScheduler();
        sched.validateAsyncRestoreTarget = () => ({ ok: false, reason: 'stale-generation expected=1 actual=2 T3' });
        d._callbackManager = { hasInFlightCallbacks: () => false, getPendingCount: () => 0, hasSavedThunkContext: () => false };
        d.pendingAsyncRestores = [restore(3, 'stale', 1)];

        const applied = d.tryApplyPendingAsyncRestoreAtSafePoint(cpu, 'yieldToHost.resume');

        expect(applied).toBe(false);
        expect(d.pendingAsyncRestores.length).toBe(0);
        expect(tr.woken).toEqual([]);
        expect(tr.appliedTids).toEqual([]);
        expect(tr.rejected[0]).toContain('stale-generation');
    });

    it('preflight drops invalid return/ESP restore before touching the current CPU', () => {
        const { d, tr, sched, setCurrent } = mkWithScheduler();
        setCurrent(3);
        tr.parked.add(3);
        sched.validateAsyncRestoreTarget = () => ({ ok: false, reason: 'invalid-returnAddr 0x141 T3' });
        d._callbackManager = { hasInFlightCallbacks: () => false, getPendingCount: () => 0, hasSavedThunkContext: () => false };
        d.pendingAsyncRestores = [restore(3, 'badRet', 4)];

        const applied = d.tryApplyPendingAsyncRestoreAtSafePoint(cpu, 'yieldToHost.resume');

        expect(applied).toBe(false);
        expect(d.pendingAsyncRestores.length).toBe(0);
        expect(tr.woken).toEqual([]);
        expect(tr.appliedTids).toEqual([]);
        expect(tr.rejected[0]).toContain('invalid-returnAddr');
    });

    it('returns false (no work) when the queue is empty', () => {
        const { d } = mkWithScheduler();
        d.pendingAsyncRestores = [];
        expect(d.tryApplyPendingAsyncRestoreAtSafePoint(cpu)).toBe(false);
    });
});

// Async-restore ESP reconciliation — the invariant behind the Re-Volt mac wild-EBP wedge.
// `_restoreAsyncContext` used to force `esp = parkEsp + 4 + cleanupBytes` unconditionally; if
// the recorded cleanup disagreed with the RET N v86 actually executed on the same-thread
// early-wake path, ESP was shifted and a later `pop ebp` loaded a wrong slot → wild EBP.
// reconcileAsyncRestoreEsp() trusts v86's live ESP only when it provably ran a divergent RET N.
describe('ThunkDispatcher.reconcileAsyncRestoreEsp (async-restore ESP invariant)', () => {
    const parkEsp = 0x10ffbf0; // Re-Volt Flip park ESP from the crash trace

    it('keeps computed newEsp when v86 ran the matching RET N (normal case, no-op)', () => {
        // Flip cleanup=12: liveEsp = parkEsp+4+12 = computed newEsp → trust the computed value.
        const liveEsp = (parkEsp + 4 + 12) >>> 0;
        const r = ThunkDispatcher.reconcileAsyncRestoreEsp(parkEsp, 12, liveEsp);
        expect(r.esp).toBe((parkEsp + 4 + 12) >>> 0);
        expect(r.mismatch).toBe(false);
    });

    it('keeps computed newEsp on the cross-thread/context-restore state (liveEsp === parkEsp+4)', () => {
        // performSwitch restored the parked context with esp = parkEsp+4 (no stub RET N ran);
        // newEsp is authoritative here and must NOT be second-guessed.
        const liveEsp = (parkEsp + 4) >>> 0;
        const r = ThunkDispatcher.reconcileAsyncRestoreEsp(parkEsp, 12, liveEsp);
        expect(r.esp).toBe((parkEsp + 4 + 12) >>> 0);
        expect(r.mismatch).toBe(false);
    });

    it('trusts v86 live ESP when it ran a RET N divergent from the recorded cleanup', () => {
        // Recorded cleanup=12 but v86 actually executed RET 8 → liveEsp = parkEsp+4+8.
        // Forcing newEsp (parkEsp+16) would shift ESP up by 4 → wild EBP on the next pop.
        const liveEsp = (parkEsp + 4 + 8) >>> 0;
        const r = ThunkDispatcher.reconcileAsyncRestoreEsp(parkEsp, 12, liveEsp);
        expect(r.esp).toBe(liveEsp);
        expect(r.mismatch).toBe(true);
    });

    it('keeps computed newEsp when the stub RET N has not executed at all (liveEsp === parkEsp)', () => {
        // Early-wake applied the restore before v86 ever resumed the stub tail — ESP is
        // untouched since the OUT. Trusting the live ESP here applies the pre-RET-N value
        // (short by 4+cleanup) → wild EBP → guest SEH exit (NFSU LoadLibraryA cleanup=4 /
        // Present cleanup=20 crash signature; became frequent with the wasm park-exit).
        const liveEsp = parkEsp >>> 0;
        const r = ThunkDispatcher.reconcileAsyncRestoreEsp(parkEsp, 20, liveEsp);
        expect(r.esp).toBe((parkEsp + 4 + 20) >>> 0);
        expect(r.mismatch).toBe(false);
    });

    // A live ESP that cannot be a RET N from parkEsp belongs to ANOTHER thread: the completion
    // is applied from a peer's slice (the modal dialog pump dispatches callbacks while its peers
    // are parked), so the shared register file holds the peer's ESP. Adopting it gave the resumed
    // thread a foreign stack, whose next park recorded a saved ESP inside the peer's live frame;
    // the pump's next invokeCallback then overwrote the peer's return address and the peer RET'd
    // into the bootloader (HP CoS: EIP=0x7c07, "parked-stack write violation").
    it('ignores a live ESP below parkEsp (another thread stack) and keeps the recorded cleanup', () => {
        const t3ParkEsp = 0x170ffb0; // T3 parked in its own stack [0x1610000,0x1710000)
        const t1LiveEsp = 0x10fefc4; // T1's ESP — a different stack entirely
        const r = ThunkDispatcher.reconcileAsyncRestoreEsp(t3ParkEsp, 16, t1LiveEsp);
        expect(r.esp).toBe((t3ParkEsp + 4 + 16) >>> 0);
        expect(r.mismatch).toBe(false);
    });

    it('ignores a live ESP implausibly far ABOVE parkEsp', () => {
        const liveEsp = (parkEsp + 0x10000) >>> 0; // no stdcall stub pops 64 KiB
        const r = ThunkDispatcher.reconcileAsyncRestoreEsp(parkEsp, 12, liveEsp);
        expect(r.esp).toBe((parkEsp + 4 + 12) >>> 0);
        expect(r.mismatch).toBe(false);
    });

    it('ignores a misaligned live ESP (a RET N moves ESP in dword steps)', () => {
        const liveEsp = (parkEsp + 4 + 9) >>> 0;
        const r = ThunkDispatcher.reconcileAsyncRestoreEsp(parkEsp, 12, liveEsp);
        expect(r.esp).toBe((parkEsp + 4 + 12) >>> 0);
        expect(r.mismatch).toBe(false);
    });

    it('still trusts a divergent RET N at the top of the plausible range', () => {
        const liveEsp = (parkEsp + 4 + ThunkDispatcher.MAX_STUB_CLEANUP_BYTES) >>> 0;
        const r = ThunkDispatcher.reconcileAsyncRestoreEsp(parkEsp, 12, liveEsp);
        expect(r.esp).toBe(liveEsp);
        expect(r.mismatch).toBe(true);
    });
});

// EBP-sanity tripwire — a guest frame pointer outside the thread stack pointing at non-writable
// memory is the fingerprint of the Re-Volt mac wedge (EBP=0x2130d16 while the real saved-EBP
// chain stayed on the stack). Diagnostic-only: it records a note, never throws. Mirrors
// The park instruction is `JMP $` (EB FE) at spinLoopAddress and nothing else; the bytes after
// it are live SEH machinery (+2 the `JMP EAX` catch-funclet gadget, +4 the hardware-exception
// dispatch stub). Every caller of this predicate goes on to overwrite EIP/ESP/EAX, so treating
// a thread that is mid-unwind as "parked" destroys its continuation.
describe('ThunkDispatcher.isParkedAtSpinLoop (park vs SEH machinery)', () => {
    it('accepts only the exact park address', () => {
        const d = mkDispatcher();
        bindMemory(d);
        expect(d.isParkedAtSpinLoop(SPIN_ADDR)).toBe(true);
    });

    it('rejects the SEH stubs sharing the spin-loop page', () => {
        const d = mkDispatcher();
        bindMemory(d);
        for (const off of [1, 2, 3, 4, 0x200]) {
            expect(d.isParkedAtSpinLoop(SPIN_ADDR + off)).toBe(false);
        }
    });

    it('rejects everything while the spin loop is unallocated', () => {
        const d = mkDispatcher();
        d.spinLoopAddress = 0;
        expect(d.isParkedAtSpinLoop(0)).toBe(false);
    });
});

// checkEspSanity (stack bounds + FPO/alt-stack tolerance). No addressSpace is wired in the test,
// so an out-of-stack EBP is treated as not-writable → flagged.
describe('ThunkDispatcher.checkEbpSanity (frame-pointer tripwire)', () => {
    const STACK_BASE = 0x1000000, STACK_TOP = 0x1100000; // T1 stack from the crash dump
    const withBounds = (): any => {
        const d = mkDispatcher();
        d.curStackBase = STACK_BASE;
        d.curStackTop = STACK_TOP;
        return d;
    };

    it('stays quiet for an in-stack frame pointer', () => {
        const d = withBounds();
        d.checkEbpSanity(0x10ffb34, 'mss32:_AIL_start_sample@4'); // real saved-EBP from the dump
        expect(d.getLastWildEbpNote()).toBeNull();
    });

    it('skips the check when the thread stack bounds are unknown', () => {
        const d = mkDispatcher(); // curStackBase/Top default to 0
        d.checkEbpSanity(0x2130d16, 'mss32:_AIL_start_sample@4');
        expect(d.getLastWildEbpNote()).toBeNull();
    });

    it('flags an out-of-stack, non-writable EBP (the observed wedge value)', () => {
        const d = withBounds();
        d.checkEbpSanity(0x2130d16, 'mss32:_AIL_start_sample@4');
        const note = d.getLastWildEbpNote();
        expect(note).toBeTruthy();
        expect(note).toContain('wild EBP');
        expect(note).toContain('2130d16');
    });

    it('flags obvious garbage EBP', () => {
        const d = withBounds();
        d.checkEbpSanity(0xffffffff, 'k32:Sleep@4');
        expect(d.getLastWildEbpNote()).toContain('wild EBP');
    });

    // FPO callers hold a COM vtable / export-stub pointer in EBP at COM method entries; those
    // pointers live in the synthetic band [MEM_THUNK_CODE_BASE, MEM_THUNK_DATA_BASE+SIZE) =
    // [0x21000000, 0x23000000). Observed false positives: 0x21047930 (Surface8::Release),
    // 0x210458e0 (IMediaEventEx::GetEvent). A mis-popped saved-EBP lands in guest memory, not here.
    it('stays quiet for an EBP in the synthetic thunk/vtable band (FPO COM pointer)', () => {
        const d = withBounds();
        d.checkEbpSanity(0x210458e0, 'quartz:IMediaEventEx_GetEvent');
        expect(d.getLastWildEbpNote()).toBeNull();
        d.checkEbpSanity(0x21047930, 'd3d8:IDirect3DSurface8_Release');
        expect(d.getLastWildEbpNote()).toBeNull();
    });
});

describe('ThunkDispatcher.drainWriteBuffer — prefix-fusion consumer that throws', () => {
    const F = 10;   // first-constant id that opens a pair run
    const M = 11;   // ordinary setter between the constant and the prefix draw
    const D = 12;   // draw id (the pair run's second half, and the prefix draw)
    const CONTROL = 0x3000;
    const DATA = 0x4000;

    /** Ring: F, M, D(prefix draw), then the exact F/D pair run the consumer is offered. */
    function layout(mem32: Uint32Array): number {
        const at = (offset: number) => (DATA + offset) >> 2;
        const ids = [F, M, D, F, D, F, D];
        ids.forEach((id, i) => { mem32[at(i * 8)] = id; });
        return ids.length * 8;
    }

    function setup(pairRunHandler: any) {
        const d = mkDispatcher();
        const mem = new Uint8Array(0x10000);
        const mem32 = new Uint32Array(mem.buffer);
        d.cachedMem8 = mem;
        d.cachedMem32 = mem32;
        d.memLength = mem.length;
        d.writeBufControlAddr = CONTROL;
        d.writeBufDataBase = DATA;
        d.writeBufCapacity = 0x2000;

        const calls: Array<{ id: number; offset: number }> = [];
        for (const id of [F, M, D]) {
            d.writeBufArgCountTable[id] = 1;
            d.writeBufHandlerTable[id] = (_m8: Uint8Array, _m32: Uint32Array, addr: number) => {
                calls.push({ id, offset: addr - 4 - DATA });
            };
        }
        d.writeBufBarrierTable[D] = 1;
        d.writeBufPairRunByFirst[F] = [{ secondIds: new Set([D]), handler: pairRunHandler }];

        const head = layout(mem32);
        mem32[CONTROL >> 2] = head;
        return { d, mem32, calls, head };
    }

    it('declines to the ordinary path instead of replaying the applied prefix entries', () => {
        // The consumer is offered the fused run first (7 args) and throws; the constant and the
        // middle setter it has already applied must not be applied a second time.
        const offers: number[] = [];
        const { d, mem32, calls, head } = setup((...args: any[]) => {
            offers.push(args.length);
            if (args.length > 5) throw new Error('consumer blew up mid-run');
            return false;
        });

        d.drainWriteBuffer();

        expect(offers[0]).toBe(7);
        // Every ring entry applied exactly once, in ring order.
        expect(calls).toEqual([
            { id: F, offset: 0 },
            { id: M, offset: 8 },
            { id: D, offset: 16 },
            { id: F, offset: 24 },
            { id: D, offset: 32 },
            { id: F, offset: 40 },
            { id: D, offset: 48 },
        ]);
        // Fully drained: the head reset only fires when wbufTail reached the segment end.
        expect(mem32[CONTROL >> 2]).toBe(0);
        expect(d.wbufTail).toBe(0);
        expect(d.getWbufStats().fusedConsumerThrows).toBe(1);
        expect(head).toBe(56);
    });

    it('consumes the fused run when the consumer accepts it', () => {
        const { d, mem32, calls } = setup(() => true);

        d.drainWriteBuffer();

        // The consumer owns the prefix draw and the whole tail run; only the constant and the
        // middle setter reach ordinary handlers.
        expect(calls).toEqual([
            { id: F, offset: 0 },
            { id: M, offset: 8 },
        ]);
        expect(mem32[CONTROL >> 2]).toBe(0);
        expect(d.getWbufStats().fusedConsumerThrows).toBe(0);
    });

    // The census answers "what the guest called", so it must be independent of how the drain
    // chose to consume the ring. The accepted-fusion case above runs 2 handlers for 7 entries:
    // a census counted at the handlers would report 2, which is the whole failure it exists to
    // avoid — a batched renderer's draws reading as "never called".
    it('counts every ring entry whether or not fusion swallowed it', () => {
        const names = { [F]: 'fake:First', [M]: 'fake:Middle', [D]: 'fake:Draw' };

        const census = (accept: boolean) => {
            const { d, calls } = setup(() => accept);
            Object.assign(d.namesTable, names);
            d.setWriteBufCensusEnabled(true);
            d.drainWriteBuffer();
            return { rows: d.getWriteBufCensus(), handlerCalls: calls.length };
        };

        const fused = census(true);
        const declined = census(false);

        // Identical ring ⇒ identical census, though the drain ran 2 handlers versus 7.
        const expected = [
            { name: 'fake:First', count: 3 },
            { name: 'fake:Draw', count: 3 },
            { name: 'fake:Middle', count: 1 },
        ];
        expect(fused.rows).toEqual(expected);
        expect(declined.rows).toEqual(expected);
        expect(fused.handlerCalls).toBe(2);
        expect(declined.handlerCalls).toBe(7);
    });

    it('stays off — and reports nothing — until it is enabled', () => {
        const { d } = setup(() => false);
        d.drainWriteBuffer();
        // An empty array, not zeros: a zeroed row would read exactly like "called zero times".
        expect(d.getWriteBufCensus()).toEqual([]);
        // And it must SAY it is off, so a reader cannot mistake the silence for a count.
        expect(d.isWriteBufCensusEnabled()).toBe(false);
        d.setWriteBufCensusEnabled(true);
        expect(d.isWriteBufCensusEnabled()).toBe(true);
    });

    it('reset zeroes the counts without disabling the census', () => {
        const { d, mem32, head } = setup(() => false);
        d.setWriteBufCensusEnabled(true);
        d.drainWriteBuffer();
        expect(d.getWriteBufCensus().length).toBe(3);

        d.resetWriteBufCensus();
        expect(d.getWriteBufCensus()).toEqual([]);

        // Still armed: a second drain of the same ring counts again.
        d.wbufTail = 0;
        mem32[CONTROL >> 2] = head;
        d.drainWriteBuffer();
        expect(d.getWriteBufCensus().length).toBe(3);
    });
});

describe('ThunkDispatcher — plain CPU-state views cannot be read stale', () => {
    // The per-thunk X86Context is assembled from `cachedReg32Raw`, a PLAIN Int32Array over
    // the WASM buffer. A grow detaches it, and a detached typed array reads `undefined`
    // rather than throwing — ctx.eax would silently become NaN. The whole safety argument
    // is that `isDataViewValid()` sees the detachment and sends the caller through
    // updateMemoryCache() BEFORE the context is built, which is what this pins.
    it('isDataViewValid() reports a detached register view as invalid', () => {
        const d = mkDispatcher();
        const { mem } = bindMemory(d);
        expect(d.isDataViewValid()).toBe(true);

        // ArrayBuffer.transfer() detaches the original, exactly as WebAssembly.Memory.grow does.
        (mem.buffer as ArrayBuffer).transfer();

        expect(d.cachedReg32Raw.length).toBe(0);
        expect(d.isDataViewValid()).toBe(false);
    });

    it('a half-bound cache (memory views only) also reads as invalid', () => {
        const d = mkDispatcher();
        const mem = new Uint8Array(0x10000);
        d.cachedMem8 = mem;
        d.cachedDataView = new DataView(mem.buffer);
        d.memLength = mem.length;
        // No CPU-state views bound: answering "valid" here would let the slow path build a
        // context out of whatever `cachedReg32` still points at.
        expect(d.isDataViewValid()).toBe(false);
    });
});

describe('ThunkDispatcher — fast-path calling convention', () => {
    // The fast-path signature is (esp, dataView, mem8, mem32, cpu). Nothing in the type
    // system pinned it until `registerFastPath` stopped being reached through a
    // `dispatcher: any` — so the order is pinned HERE too, at the real dispatch site,
    // because a silently reordered argument is a wrong pointer, not a crash.
    it('passes (esp, dataView, mem8, mem32, cpu) with the live ESP first', () => {
        const d = mkDispatcher();
        const { mem, dv } = bindMemory(d);
        const ESP = 0x2000;
        d.cachedReg32Raw[4] = ESP;

        const cpu = { reg32: d.cachedReg32Raw, instruction_pointer: d.cachedIpRaw };
        d.cachedCpu = cpu;
        d.cachedScheduler = { onThunkEnter: () => {}, onThunkBoundary: () => {} };

        const seen: any[] = [];
        const FID = 77;
        d.fastPathTable[FID] = (...args: any[]) => { seen.push(args); return 0x1234; };
        d.namesTable[FID] = 'test:FastPathProbe';

        // TWO call sites dispatch a fast path — the frame-profiled one fires on every 32nd
        // call, the plain one on the rest — and they pass the arguments independently. One
        // call exercises only the plain branch, which is how a planted reorder in the
        // profiled branch went undetected the first time this test was written.
        for (let i = 0; i < 33; i++) d.handlePortWrite(FID);

        expect(seen.length).toBe(33);
        for (const [esp, dataView, mem8, mem32, gotCpu] of seen) {
            expect(esp).toBe(ESP);
            expect(dataView).toBe(dv);
            expect(mem8).toBe(mem);
            expect(mem32).toBe(d.cachedMem32);
            expect(gotCpu).toBe(cpu);
        }
        // The answer lands in EAX.
        expect(d.cachedReg32Raw[0] >>> 0).toBe(0x1234);
    });
});

describe('ThunkDispatcher — a trap that outruns a pause completes', () => {
    // v86 honours stop() at the next tick, so the guest can still reach an OUT after a pause.
    // The OUT has retired: dropping the trap leaves the function id in EAX as the "result"
    // (CreateThread answered with its own id and created nothing).
    it('dispatches the call, answers in EAX and stops the inner engine', () => {
        const d = mkDispatcher();
        bindMemory(d);
        d.cachedReg32Raw[4] = 0x2000;
        d.cachedCpu = { reg32: d.cachedReg32Raw, instruction_pointer: d.cachedIpRaw };
        d.cachedScheduler = { onThunkEnter: () => {}, onThunkBoundary: () => {} };
        let stops = 0;
        d.v86 = { v86: { stop: () => { stops++; } }, stop: () => { throw new Error('starter stop() used'); } };

        const FID = 79;
        d.namesTable[FID] = 'test:DuringPause';
        d.fastPathTable[FID] = () => 0x30010;
        d.cachedReg32Raw[0] = FID;

        const sys = System.getInstance();
        const wasPaused = sys.isPaused;
        const warn = (Logger as any).warn;
        (Logger as any).warn = () => {};
        sys.isPaused = true;
        try {
            d.handlePortWrite(FID);
        } finally {
            sys.isPaused = wasPaused;
            (Logger as any).warn = warn;
        }

        expect(d.cachedReg32Raw[0] >>> 0).toBe(0x30010);
        expect(stops).toBe(1);
        expect(d.pausedTraps).toBe(1);
    });
});

describe('ThunkDispatcher — a fast path that grows guest memory is caught, not tolerated', () => {
    // The fast-path tier is handed a PLAIN guest view, which is only sound because a fast
    // path may not allocate. If one does, the view detaches and every later read in that
    // handler yields `undefined` while its writes vanish — silently. This pins the detector.
    it('names the offending export and refreshes the cache', () => {
        const d = mkDispatcher();
        const { mem } = bindMemory(d);
        d.cachedReg32Raw[4] = 0x2000;
        d.cachedCpu = { reg32: d.cachedReg32Raw, instruction_pointer: d.cachedIpRaw };
        d.cachedScheduler = { onThunkEnter: () => {}, onThunkBoundary: () => {} };

        const errors: string[] = [];
        const spy = (Logger as any).error;
        (Logger as any).error = (_cat: unknown, msg: string) => { errors.push(msg); };

        const FID = 78;
        d.namesTable[FID] = 'test:GrowsMemory';
        d.fastPathTable[FID] = (_esp: number, _dv: DataView, mem8: Uint8Array) => {
            (mem8.buffer as ArrayBuffer).transfer(); // what a WASM grow does to this view
            return 0;
        };
        // getMemory() is what updateMemoryCache re-reads from after the detach.
        const replacement = new Uint8Array(0x10000);
        d.getMemory = () => replacement;

        try {
            d.handlePortWrite(FID);
        } finally {
            (Logger as any).error = spy;
        }

        expect(errors.some(e => e.includes('FAST PATH GREW GUEST MEMORY') && e.includes('test:GrowsMemory'))).toBe(true);
        // And the cache is re-derived, so the NEXT dispatch is not handed the dead view.
        expect(d.cachedMem8!.length).toBe(replacement.length);
    });
});

describe('ThunkDispatcher - implementation-lookup miss cache', () => {
    function mkMissFixture(stubName: string) {
        const d = mkDispatcher();
        const { dv } = bindMemory(d);
        const id = 0x1000;
        const cpu = { reg32: d.cachedReg32Raw, instruction_pointer: d.cachedIpRaw, flags: d.cachedFlagsRaw };
        cpu.reg32[4] = 0x1000;
        dv.setUint32(0x1000, 0x00401000, true);
        d.cachedCpu = cpu;
        d.namesTable[id] = 'kernel32:' + stubName;
        d.argCountsTable[id] = 0;
        d.stackCleanupTable[id] = 0;
        const stub = { dllName: 'kernel32', functionName: stubName, functionId: id, argCount: 0, stackCleanupBytes: 0 };
        let scans = 0;
        d.thunkGenerator = {
            getStubById: () => stub,
            getAllStubs: () => { scans++; return [stub]; },
            findStubsByName: () => [],
        };
        d.markHleRegistrationComplete();
        d.validateReturnAddrFast = () => true;
        d.ensureScheduler = () => ({
            isThreadExitId: () => false, getCurrentThreadId: () => 1, getCurrentThread: () => null,
            setLastError: () => {}, onThunkBoundary: () => {},
        });
        return { d, id, cpu, getScans: () => scans };
    }

    let originalProcess: typeof System.prototype.process;
    beforeEach(() => { originalProcess = System.getInstance().process; System.getInstance().process = null; stubRegistry.clear(); });
    afterEach(() => { System.getInstance().process = originalProcess; });

    it('skips the full stub scan on repeat misses, still counts each call, and sees a late registration', () => {
        const { d, id, cpu, getScans } = mkMissFixture('LateImpl');
        d._handlePortWriteSlow(id, true);
        const scansAfterFirst = getScans();
        expect(scansAfterFirst).toBeGreaterThan(0);
        d._handlePortWriteSlow(id, true);
        expect(getScans()).toBe(scansAfterFirst);
        expect(stubRegistry.list().find((h: any) => h.func === 'LateImpl' || h.functionName === 'LateImpl')?.count).toBe(2);

        // Late registration of the same name (deferred: register() finds no stub).
        d.register('kernel32', 'LateImpl', () => 0x1234);
        cpu.reg32[4] = 0x1000;
        d._handlePortWriteSlow(id, true);
        expect(cpu.reg32[0] >>> 0).toBe(0x1234);
        expect(stubRegistry.list().find((h: any) => h.func === 'LateImpl' || h.functionName === 'LateImpl')?.count).toBe(2);
    });

    describe('clock catch-up after a sync thunk, on a clock a savestate restored', () => {
        const ts = TimeService.getInstance() as any;
        const FIELDS = ['virtualTimeActive', 'virtualTimeMs', 'wallOffsetMs', 'lastReturnedMs', 'unixEpochOffsetMs', 'mode'];
        let saved: unknown[];
        beforeEach(() => { saved = FIELDS.map(f => ts[f]); ts.mode = 'realtime'; ts.wallOffsetMs = ts.lastReturnedMs = 0; ts.enableVirtualTime(); });
        afterEach(() => { FIELDS.forEach((f, i) => { ts[f] = saved[i]; }); });
        const spin = (ms: number) => { const until = performance.now() + ms; while (performance.now() < until) { /* wall passes */ } };
        const thunks = (n: number, gapMs: number): number => {
            const { d, id, cpu } = mkMissFixture('ClockImpl');
            d.register('kernel32', 'ClockImpl', () => 1);
            const before = ts.nowMs();
            for (let i = 0; i < n; i++) { spin(gapMs); cpu.reg32[4] = 0x1000; d._handlePortWriteSlow(id, true); }
            return ts.nowMs() - before;
        };

        it('a snapshot taken later in its session than this worker is old: the clock still follows wall', () => {
            ts.restoreClock({ nowMs: performance.now() + 60_000 });
            const advanced = thunks(10, 2);
            expect(advanced).toBeGreaterThan(15);
            expect(advanced).toBeLessThan(200);
        });

        it('a snapshot taken earlier than this worker is old: thunks do not push the clock ahead of wall', () => {
            spin(20);
            ts.restoreClock({ nowMs: 5 });
            const t0 = performance.now();
            const advanced = thunks(50, 0);
            expect(advanced).toBeLessThanOrEqual(performance.now() - t0 + 1);
        });

        it('with no restored clock the catch-up is what it was', () => {
            const advanced = thunks(10, 2);
            expect(advanced).toBeGreaterThan(15);
            expect(advanced).toBeLessThan(200);
        });

        it('a guest on the wall clock has nothing to catch up with, so its thunks do not ask for the time', () => {
            const { d, id, cpu } = mkMissFixture('WallClockImpl');
            d.register('kernel32', 'WallClockImpl', () => 1);
            const call = () => { cpu.reg32[4] = 0x1000; d._handlePortWriteSlow(id, true); };
            const { wallMs } = ts;
            let reads = 0;
            ts.wallMs = function () { reads++; return wallMs.call(this); };
            try {
                call();
                expect(reads).toBeGreaterThan(0);
                ts.useWallTime();
                reads = 0;
                call();
                expect(reads).toBe(0);
            } finally { delete ts.wallMs; }
        });
    });

    it('throttles the full UNIMPLEMENTED log to 8 calls per id but keeps accounting', () => {
        const { d, id } = mkMissFixture('NoisyImpl');
        let unimpl = 0;
        const orig = Logger.unimplemented;
        (Logger as any).unimplemented = () => { unimpl++; };
        try {
            for (let i = 0; i < 20; i++) d._handlePortWriteSlow(id, true);
        } finally { (Logger as any).unimplemented = orig; }
        expect(unimpl).toBe(8);
        expect(stubRegistry.list().find((h: any) => h.func === 'NoisyImpl' || h.functionName === 'NoisyImpl')?.count).toBe(20);
    });
});
