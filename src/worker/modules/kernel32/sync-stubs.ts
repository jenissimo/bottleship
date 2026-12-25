// Trap-free guest x86 for the kernel32 exports that are a few instructions on Windows too:
// the uncontended half of Enter/TryEnter/LeaveCriticalSection, the Interlocked* family and the
// two pseudo-handle getters. The RTL_CRITICAL_SECTION fields are the ones the JS handlers
// (sync.ts) and the Wasm hypercalls read and write, so the three tiers share one state.
// Caller: pe-loader (first kernel32 import), via ThunkMemoryManager.stubAllocator.
// Executed against the JS handlers in tools/tests/sync-stubs.test.ts.

import { Logger, LogCategory } from '../../core/logger';
import type { StubAllocator } from '../../core/thunking/thunk-memory-manager';
import { TEB_OFFSETS } from '../../core/teb-manager';

export type SyncStubName =
    'enterStub' | 'tryEnterStub' | 'leaveStub' | 'reenterStub'
    | 'incrementStub' | 'decrementStub' | 'exchangeStub' | 'compareExchangeStub' | 'exchangeAddStub'
    | 'currentThreadStub' | 'currentProcessStub';

/** [regionBase, atomicEnd) holds the read-modify-write sequences a thread switch must not split. */
export type SyncInlineStubs = Record<SyncStubName, number> & { regionBase: number; atomicEnd: number; regionEnd: number };

/**
 * The OUT of an EnterCriticalSection that found another owner, where to try again from there, and
 * where a thread that was blocked tries again, with the return address on top of its stack.
 */
export const contendedEnter = (stubs: SyncInlineStubs) =>
    ({ trap: stubs.atomicEnd + 10, retry: stubs.enterStub, blockedRetry: stubs.reenterStub });

/** Export (lower-case) -> stub. */
export const SYNC_STUB_EXPORTS: Readonly<Record<string, SyncStubName>> = {
    entercriticalsection: 'enterStub',
    tryentercriticalsection: 'tryEnterStub',
    leavecriticalsection: 'leaveStub',
    interlockedincrement: 'incrementStub',
    interlockeddecrement: 'decrementStub',
    interlockedexchange: 'exchangeStub',
    interlockedcompareexchange: 'compareExchangeStub',
    interlockedexchangeadd: 'exchangeAddStub',
    getcurrentthread: 'currentThreadStub',
    getcurrentprocess: 'currentProcessStub',
};

/** functionIds the stubs OUT with when the section is contended, not ours, or has waiters. */
export interface SyncStubTraps {
    enter: number;
    tryEnter: number;
    leave: number;
}

const REGION_SIZE = 480;
const LOCK_COUNT = 4, RECURSION = 8, OWNER = 12, LOCK_SEMAPHORE = 16;

/**
 * Emit the stubs. All are stdcall and touch only EAX/ECX/EDX and EFLAGS.
 *
 * LeaveCriticalSection answers here only while LockSemaphore is 0: the handlers put an event
 * there before they park a waiter, and take it off again on the first release without one.
 */
export function writeSyncStubs(
    allocator: StubAllocator,
    getMemory: () => Uint8Array,
    traps: SyncStubTraps,
    regionSize = REGION_SIZE,
): SyncInlineStubs {
    const base = allocator.alloc(regionSize, 'THUNK_CODE', 'rx');
    const mem = getMemory();
    const dv = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    const limit = base + regionSize;
    let off = base;
    const w = (...bytes: number[]) => {
        if (off + bytes.length > limit) throw new Error(`[sync-stubs] emit past the ${regionSize}B region`);
        for (const b of bytes) mem[off++] = b & 0xFF;
    };
    const u32 = (v: number) => w(v, v >>> 8, v >>> 16, v >>> 24);
    const jcc = (cc: number): number => { w(0x0F, cc); const at = off; u32(0); return at; };
    const JZ = 0x84, JNZ = 0x85, JLE = 0x8E;
    const bind = (...sites: number[]) => { for (const at of sites) dv.setInt32(at, off - (at + 4), true); };
    const retN = (n: number) => w(0xC2, n, n >> 8);
    const loadArg = (reg: number, index: number) => w(0x8B, 0x44 | (reg << 3), 0x24, 4 + index * 4);
    const EAX = 0, ECX = 1, EDX = 2;
    /** mov dword [ecx+field], imm32 */
    const storeImm = (field: number, value: number) => { w(0xC7, 0x41, field); u32(value); };

    /** ecx = the section, edx = this thread, eax = the owner. Returns the null-pointer exit. */
    const loadSection = (): number => {
        loadArg(ECX, 0);
        w(0x85, 0xC9);                                      // test ecx, ecx
        const none = jcc(JZ);
        w(0x64, 0x8B, 0x15); u32(TEB_OFFSETS.clientIdThread); // mov edx, fs:[ClientId.UniqueThread]
        w(0x8B, 0x41, OWNER);                               // mov eax, [ecx+owner]
        return none;
    };
    const acquire = (answer: number): number[] => {
        const none = loadSection();
        w(0x85, 0xC0);                                      // test eax, eax
        const owned = jcc(JNZ);
        storeImm(LOCK_COUNT, 0);
        storeImm(RECURSION, 1);
        w(0x89, 0x51, OWNER);                               // mov [ecx+owner], edx
        w(0xB8); u32(answer);
        retN(4);
        bind(owned);
        w(0x39, 0xD0);                                      // cmp eax, edx
        const other = jcc(JNZ);
        w(0xFF, 0x41, RECURSION);                           // inc dword [ecx+recursion]
        w(0xB8); u32(answer);
        retN(4);
        return [none, other];
    };

    const enterStub = off;
    const enterTraps = acquire(0);
    const tryEnterStub = off;
    const tryEnterTraps = acquire(1);

    const leaveStub = off;
    const leaveTraps: number[] = [loadSection()];
    w(0x39, 0xD0);                                          // cmp eax, edx
    leaveTraps.push(jcc(JNZ));
    w(0x8B, 0x41, RECURSION);                               // mov eax, [ecx+recursion]
    w(0x48);                                                // dec eax
    const last = jcc(JLE);
    w(0x89, 0x41, RECURSION);                               // mov [ecx+recursion], eax
    w(0x31, 0xC0);
    retN(4);
    bind(last);
    w(0x83, 0x79, LOCK_SEMAPHORE, 0);                       // cmp dword [ecx+semaphore], 0
    leaveTraps.push(jcc(JNZ));
    storeImm(LOCK_COUNT, 0xFFFFFFFF);
    w(0x31, 0xC0);
    w(0x89, 0x41, RECURSION);
    w(0x89, 0x41, OWNER);
    retN(4);
    const atomicEnd = off;

    // The export's own OUT trap. Outside the atomic part: the handler may switch threads here.
    for (const [sites, id] of [[enterTraps, traps.enter], [tryEnterTraps, traps.tryEnter], [leaveTraps, traps.leave]] as const) {
        bind(...sites);
        w(0xB8); u32(id);
        w(0xBA); u32(0xB077);
        w(0xEF);
        retN(4);
    }

    // A blocked thread parks through the return address's slot, so that comes from the stack's top again.
    const reenterStub = off;
    w(0x8F, 0x04, 0x24);                                    // pop dword [esp], the slot above
    w(0xE9); u32(enterStub - (off + 4));                    // jmp enterStub

    const add = (delta: number, last: number): number => {  // lock xadd [ecx], eax ; inc/dec eax
        const at = off;
        loadArg(ECX, 0);
        w(0xB8); u32(delta);
        w(0xF0, 0x0F, 0xC1, 0x01, last);
        retN(4);
        return at;
    };
    const incrementStub = add(1, 0x40);
    const decrementStub = add(-1, 0x48);

    const exchangeStub = off;
    loadArg(ECX, 0); loadArg(EAX, 1);
    w(0x87, 0x01);                                          // xchg [ecx], eax
    retN(8);

    const compareExchangeStub = off;
    loadArg(ECX, 0); loadArg(EDX, 1); loadArg(EAX, 2);
    w(0xF0, 0x0F, 0xB1, 0x11);                              // lock cmpxchg [ecx], edx
    retN(12);

    const exchangeAddStub = off;
    loadArg(ECX, 0); loadArg(EAX, 1);
    w(0xF0, 0x0F, 0xC1, 0x01);
    retN(8);

    const currentThreadStub = off;
    w(0xB8); u32(0xFFFFFFFE); w(0xC3);
    const currentProcessStub = off;
    w(0xB8); u32(0xFFFFFFFF); w(0xC3);

    Logger.log(LogCategory.SYSTEM, `Sync stubs emitted (${off - base}B) at 0x${base.toString(16)}`);
    return {
        enterStub, tryEnterStub, leaveStub, reenterStub,
        incrementStub, decrementStub, exchangeStub, compareExchangeStub, exchangeAddStub,
        currentThreadStub, currentProcessStub,
        regionBase: base, atomicEnd, regionEnd: base + regionSize,
    };
}
