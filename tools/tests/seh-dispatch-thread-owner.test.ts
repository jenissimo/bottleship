import { expect, test } from 'bun:test';
import { ThunkDispatcher } from '../../src/worker/core/thunking/thunk-dispatcher';
import { SEH_SCRATCH_LAYOUT as L } from '../../src/worker/core/thunking/seh-layout';

const RETURN_TO = 0x18000;
const OTHER_FUNCTION = 23;

function fixture() {
    const mem = new Uint8Array(0x90000), view = new DataView(mem.buffer);
    const d: any = new ThunkDispatcher({ add_listener() {} } as any, {} as any);
    let current = 1;
    const runtime: { owner: number; generation: number }[] = [];
    let pinned = 0;
    const cpu: any = {
        reg32: Int32Array.from([11, 12, 13, 14, 0x30000, 16, 17, 18]),
        instruction_pointer: new Int32Array([0x14000]), segment_offsets: [0, 0, 0, 0, 0x10000],
        flags: new Int32Array([0x202]), flags_changed: new Int32Array([0]), get_eflags: () => 0x202,
    };
    Object.assign(d, { cachedMem8: mem, cachedDataView: view, memLength: mem.length,
        sehScratchAddr: 0x40000, sehDispatchStubAddress: 0x11000, cachedCpu: cpu });
    d.captureSehRuntimeDump = () => {};
    d.ensureScheduler = () => ({
        getCurrentThreadId: () => current,
        registerTransientExecRange() {}, unregisterTransientExecRange() {},
        enterCriticalRuntime(_s: string, owner: number, generation: number) { runtime[0] = { owner, generation }; },
        exitCriticalRuntime() { runtime.length = 0; },
        pinCurrentThread() { pinned = current; }, pinThread(id: number) { pinned = id; }, unpinThread(id: number) { if (pinned === id) pinned = 0; },
    });
    view.setUint32(0x10000, 0x50000, true);
    view.setUint32(0x50000, 0xffffffff, true);
    view.setUint32(0x50004, 0x12000, true);
    const run = (thread: number, esp: number) => { current = thread; cpu.reg32[4] = esp; };
    const raise = (thread: number, esp: number) => {
        run(thread, esp);
        view.setUint32(esp, RETURN_TO + thread * 0x100, true);
        cpu.reg32[3] = 0x500 + thread;
        expect(d.setupCxxExceptionX86Dispatch(cpu, mem, esp, 0xe0000001, 0, 0, 0, 16)).not.toBeNull();
        return d.sehDispatchStack.at(-1);
    };
    const finish = (thread: number, ctx: any) => {
        const esp = view.getUint32(ctx.scratchAddr + L.SAFE_ESP, true);
        run(thread, esp);
        cpu.reg32[3] = 0;
        view.setUint32(esp, 0, true);
        view.setUint32(ctx.scratchAddr + L.DISPATCH_RESULT, 0, true);
        d._handleSehDispatchResult(cpu);
        return { target: view.getUint32(cpu.reg32[4] >>> 0, true), ebx: cpu.reg32[3] };
    };
    return { d, view, cpu, run, raise, finish, runtime, pinned: () => pinned };
}

test('a call from another thread with a higher stack keeps the blocked thread\'s dispatch', () => {
    const f = fixture(), ctx = f.raise(1, 0x30000);
    f.run(7, 0x80000);
    f.d._checkSehNonLocalJump(OTHER_FUNCTION);
    expect(f.d.sehDispatchStack).toEqual([ctx]);
    expect(f.runtime).toEqual([{ owner: 1, generation: ctx.generation }]);
    expect(f.pinned()).toBe(1);
    const done = f.finish(1, ctx);
    expect(done.target).toBe(RETURN_TO + 0x100);
    expect(done.ebx).toBe(0x501);
    expect(f.d.sehDispatchStack).toHaveLength(0);
    expect(f.pinned()).toBe(0);
});

test('the owning thread leaving upward still ends its dispatch', () => {
    const f = fixture(); f.raise(1, 0x30000);
    f.run(1, 0x30100);
    f.d._checkSehNonLocalJump(OTHER_FUNCTION);
    expect(f.d.sehDispatchStack).toHaveLength(0);
    expect(f.pinned()).toBe(0);
});

test('two threads dispatching at once each finish on their own state', () => {
    const f = fixture(), first = f.raise(1, 0x30000), second = f.raise(7, 0x80000);
    const a = f.finish(1, first);
    expect(a.target).toBe(RETURN_TO + 0x100);
    expect(a.ebx).toBe(0x501);
    expect(f.d.sehDispatchStack).toEqual([second]);
    expect(f.runtime).toEqual([{ owner: 7, generation: second.generation }]);
    expect(f.pinned()).toBe(7);
    const b = f.finish(7, second);
    expect(b.target).toBe(RETURN_TO + 0x700);
    expect(b.ebx).toBe(0x507);
    expect(f.d.sehDispatchStack).toHaveLength(0);
});

test('a fault on another thread neither drops nor nests into the dispatch', () => {
    const f = fixture(), ctx = f.raise(1, 0x30000);
    f.run(7, 0x80000);
    expect(f.d._sehFaultDispatchGuard(0x80000, 0x12345, 0, f.view)).toBe(true);
    expect(f.d._sehFaultDispatchGuard(0x80000, 0x12345, 0, f.view)).toBe(true);
    expect(f.d.sehDispatchStack).toEqual([ctx]);
});

test('a terminated thread takes its dispatch with it', () => {
    const f = fixture(); f.raise(1, 0x30000); const other = f.raise(7, 0x80000);
    f.d.discardSehContextsFor(1);
    expect(f.d.sehDispatchStack).toEqual([other]);
    expect(f.pinned()).toBe(7);
});

test('the pin stays on the first thread when the second one finishes before it', () => {
    const f = fixture(), first = f.raise(1, 0x30000), second = f.raise(7, 0x80000);
    f.finish(7, second);
    expect(f.pinned()).toBe(1);
    f.finish(1, first);
    expect(f.pinned()).toBe(0);
});
