// Trap-free guest x86 for the kernel32 exports that are a few instructions on Windows too:
// the uncontended half of Enter/TryEnter/LeaveCriticalSection and of the SRW locks, the Interlocked*
// family, Encode/DecodePointer and the two pseudo-handle getters. The RTL_CRITICAL_SECTION fields and the SRWLOCK word are
// the ones the JS handlers (sync.ts, srw-lock.ts) read and write, so the tiers share one state.
// Caller: pe-loader (first kernel32 import), via ThunkMemoryManager.stubAllocator.
// Executed against the JS handlers in tools/tests/sync-stubs.test.ts.

import { Logger, LogCategory } from '../../core/logger';
import type { StubAllocator } from '../../core/thunking/thunk-memory-manager';
import { TEB_OFFSETS } from '../../core/teb-manager';
import { SRW_HELD, SRW_QUEUED, SRW_SHARE } from './srw-lock';

export type SyncStubName =
    'enterStub' | 'tryEnterStub' | 'leaveStub' | 'reenterStub'
    | 'incrementStub' | 'decrementStub' | 'exchangeStub' | 'compareExchangeStub' | 'exchangeAddStub'
    | 'acquireExclusiveStub' | 'tryAcquireExclusiveStub' | 'releaseExclusiveStub'
    | 'acquireSharedStub' | 'tryAcquireSharedStub' | 'releaseSharedStub'
    | 'reacquireExclusiveStub' | 'reacquireSharedStub'
    | 'pointerCodingStub' | 'currentThreadStub' | 'currentProcessStub';

/** [regionBase, atomicEnd) holds the read-modify-write sequences a thread switch must not split. */
export type SyncInlineStubs = Record<SyncStubName, number> & { regionBase: number; atomicEnd: number; regionEnd: number };

/**
 * The OUT of an EnterCriticalSection that found another owner, where to try again from there, and
 * where a thread that was blocked on a section or an SRW lock tries again, with the return address on
 * top of its stack.
 */
export const contendedEnter = (stubs: SyncInlineStubs) => ({
    trap: stubs.atomicEnd + 10, retry: stubs.enterStub, blockedRetry: stubs.reenterStub,
    srwRetry: { exclusive: stubs.reacquireExclusiveStub, shared: stubs.reacquireSharedStub },
});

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
    acquiresrwlockexclusive: 'acquireExclusiveStub',
    tryacquiresrwlockexclusive: 'tryAcquireExclusiveStub',
    releasesrwlockexclusive: 'releaseExclusiveStub',
    acquiresrwlockshared: 'acquireSharedStub',
    tryacquiresrwlockshared: 'tryAcquireSharedStub',
    releasesrwlockshared: 'releaseSharedStub',
    encodepointer: 'pointerCodingStub',
    decodepointer: 'pointerCodingStub',
    getcurrentthread: 'currentThreadStub',
    getcurrentprocess: 'currentProcessStub',
};

/** functionIds the stubs OUT with when the lock is contended, not ours, or has waiters. */
export interface SyncStubTraps {
    enter: number;
    tryEnter: number;
    leave: number;
    acquireExclusive: number;
    tryAcquireExclusive: number;
    releaseExclusive: number;
    acquireShared: number;
    tryAcquireShared: number;
    releaseShared: number;
}

const REGION_SIZE = 832;
const LOCK_COUNT = 4, RECURSION = 8, OWNER = 12, LOCK_SEMAPHORE = 16;

/**
 * Emit the stubs. All are stdcall and touch only EAX/ECX/EDX and EFLAGS.
 *
 * LeaveCriticalSection answers here only while LockSemaphore is 0: the handlers put an event
 * there before they park a waiter, and take it off again on the first release without one.
 *
 * `pointerCookie`: what the handlers of Encode/DecodePointer XOR with, the same for the life of the process.
 */
export function writeSyncStubs(
    allocator: StubAllocator,
    getMemory: () => Uint8Array,
    traps: SyncStubTraps,
    pointerCookie: number,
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
    const JB = 0x82, JZ = 0x84, JNZ = 0x85, JLE = 0x8E;
    const jumpBack = (cc: number, to: number) => { dv.setInt32(jcc(cc), to - off, true); };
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

    /** The export's own OUT trap. Outside the atomic part: the handler may switch threads here. */
    const trap = (sites: number[], id: number) => {
        bind(...sites);
        w(0xB8); u32(id);
        w(0xBA); u32(0xB077);
        w(0xEF);
        retN(4);
    };
    trap(enterTraps, traps.enter);
    trap(tryEnterTraps, traps.tryEnter);
    trap(leaveTraps, traps.leave);

    // A blocked thread parks through the return address's slot, so that comes from the stack's top again.
    const again = (stub: number): number => {
        const at = off;
        w(0x8F, 0x04, 0x24);                                // pop dword [esp], the slot above
        w(0xE9); u32(stub - (off + 4));                     // jmp stub
        return at;
    };
    const reenterStub = again(enterStub);

    const cmpxchg = () => w(0xF0, 0x0F, 0xB1, 0x11);        // lock cmpxchg [ecx], edx
    const answer = (value: number) => { w(0xB8); u32(value); retN(4); };

    const acquireExclusive = (id: number, tries: boolean): number => {
        const at = off;
        loadArg(ECX, 0);
        w(0x31, 0xC0);                                      // xor eax, eax
        w(0xBA); u32(SRW_HELD);
        cmpxchg();
        const taken = jcc(JNZ);
        answer(1);
        if (tries) {
            bind(taken);
            w(0xA8, SRW_HELD);                              // test al, HELD
            const queuedOnly = jcc(JZ);
            answer(0);
            trap([queuedOnly], id);
        } else trap([taken], id);
        return at;
    };
    const acquireShared = (id: number, tries: boolean): number => {
        const at = off;
        loadArg(ECX, 0);
        w(0x8B, 0x01);                                      // mov eax, [ecx]
        const look = off;
        w(0x83, 0xF8, SRW_HELD);                            // cmp eax, held exclusively
        const exclusive = jcc(JZ);
        w(0xA8, SRW_QUEUED);
        const queued = jcc(JNZ);
        w(0x8D, 0x50, SRW_SHARE);                           // lea edx, [eax+SHARE]
        w(0x83, 0xCA, SRW_HELD);                            // or edx, HELD
        cmpxchg();
        jumpBack(JNZ, look);
        answer(1);
        if (tries) { bind(exclusive); answer(0); }
        trap(tries ? [queued] : [exclusive, queued], id);
        return at;
    };
    const acquireExclusiveStub = acquireExclusive(traps.acquireExclusive, false);
    const tryAcquireExclusiveStub = acquireExclusive(traps.tryAcquireExclusive, true);
    const acquireSharedStub = acquireShared(traps.acquireShared, false);
    const tryAcquireSharedStub = acquireShared(traps.tryAcquireShared, true);
    const reacquireExclusiveStub = again(acquireExclusiveStub), reacquireSharedStub = again(acquireSharedStub);

    const releaseExclusiveStub = off;
    loadArg(ECX, 0);
    w(0xB8); u32(SRW_HELD);
    w(0x31, 0xD2);                                          // xor edx, edx
    cmpxchg();
    const notAlone = jcc(JNZ);
    answer(0);
    trap([notAlone], traps.releaseExclusive);

    const releaseSharedStub = off;
    loadArg(ECX, 0);
    w(0x8B, 0x01);
    const releaseAgain = off;
    w(0xA8, SRW_QUEUED);
    const awaited = jcc(JNZ);
    w(0x83, 0xF8, SRW_SHARE | SRW_HELD);
    const notShared = jcc(JB);
    w(0x8D, 0x50, -SRW_SHARE);                              // lea edx, [eax-SHARE], keeps the flags
    const others = jcc(JNZ);
    w(0x31, 0xD2);
    bind(others);
    cmpxchg();
    jumpBack(JNZ, releaseAgain);
    answer(0);
    trap([awaited, notShared], traps.releaseShared);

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

    const pointerCodingStub = off;
    loadArg(EAX, 0);
    w(0x35); u32(pointerCookie);                            // xor eax, cookie
    retN(4);

    const currentThreadStub = off;
    w(0xB8); u32(0xFFFFFFFE); w(0xC3);
    const currentProcessStub = off;
    w(0xB8); u32(0xFFFFFFFF); w(0xC3);

    Logger.log(LogCategory.SYSTEM, `Sync stubs emitted (${off - base}B) at 0x${base.toString(16)}`);
    return {
        enterStub, tryEnterStub, leaveStub, reenterStub,
        incrementStub, decrementStub, exchangeStub, compareExchangeStub, exchangeAddStub,
        acquireExclusiveStub, tryAcquireExclusiveStub, releaseExclusiveStub,
        acquireSharedStub, tryAcquireSharedStub, releaseSharedStub, reacquireExclusiveStub, reacquireSharedStub,
        pointerCodingStub, currentThreadStub, currentProcessStub,
        regionBase: base, atomicEnd, regionEnd: base + regionSize,
    };
}
