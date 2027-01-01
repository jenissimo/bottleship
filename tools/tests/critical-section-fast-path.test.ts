/**
 * The dispatcher asks the fast paths of Enter/LeaveCriticalSection before the handlers. Another
 * processor may run the guest's own stub for the same section meanwhile, so between the look at the
 * owner and the last change they have to hold the lock that those stubs take.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { setGuestStubLock } from "../../src/worker/core/guest-stub-lock";
import { System } from "../../src/worker/core/system";
import type { FastPathImplementation } from "../../src/worker/core/thunking/thunk-dispatcher";
import { registerFastPathSyncFunctions } from "../../src/worker/modules/kernel32/sync";

const SECTION = 0x100, STACK = 0x200, ME = 7, OTHER = 8;
const LOCK_COUNT = 1, RECURSION = 2, OWNER = 3, LOCK_SEMAPHORE = 4;
const fastPaths: Record<string, FastPathImplementation> = {};
registerFastPathSyncFunctions({ registerFastPath: (_dll: string, name: string, impl: FastPathImplementation) => { fastPaths[name] = impl; } } as never);

const system = System.getInstance() as any, savedScheduler = system.scheduler;
let mem: Uint8Array, words: Uint32Array, locked: boolean, takes: number, bare: string[];
beforeEach(() => {
    mem = new Uint8Array(0x400);
    words = new Uint32Array(mem.buffer);
    words[(STACK + 4) >>> 2] = SECTION;
    [locked, takes, bare] = [false, 0, []];
    setGuestStubLock({ acquire: () => { locked = true; takes++; return true; }, release: () => { locked = false; } });
    system.scheduler = {
        getCurrentThreadId: () => ME, getThreadStateById: () => 1,
        registerCriticalSectionOwner: () => {}, clearCriticalSectionOwner: () => true,
    };
});
afterEach(() => {
    setGuestStubLock(null);
    system.scheduler = savedScheduler;
});

function call(name: string, section: Partial<Record<number, number>>): { answer: number | null | undefined; section: number[] } {
    const at = SECTION >>> 2;
    for (const [field, value] of Object.entries(section)) words[at + Number(field)] = value! >>> 0;
    const note = (what: string, key: string | symbol) => { if (!locked && typeof key === "string" && /^\d+$/.test(key)) bare.push(`${what} +${(Number(key) - at) * 4}`); };
    const watched = new Proxy(words, {
        get: (target, key) => { note("read", key); return Reflect.get(target, key); },
        set: (target, key, value) => { note("write", key); return Reflect.set(target, key, value); },
    });
    const answer = fastPaths[name]!(STACK, new DataView(mem.buffer), mem, watched, null);
    return { answer, section: [...words.subarray(at + LOCK_COUNT, at + LOCK_SEMAPHORE + 1)] };
}
const FREE = { [LOCK_COUNT]: -1, [RECURSION]: 0, [OWNER]: 0 }, held = (owner: number, times = 1) => ({ [LOCK_COUNT]: 0, [RECURSION]: times, [OWNER]: owner });

for (const [name, what, before, answer, after] of [
    ["EnterCriticalSection", "a free section", FREE, 0, [0, 1, ME, 0]],
    ["EnterCriticalSection", "its own section", held(ME), 0, [0, 2, ME, 0]],
    ["EnterCriticalSection", "another thread's section", held(OTHER), null, [0, 1, OTHER, 0]],
    ["LeaveCriticalSection", "its own section", held(ME), 0, [0xffffffff, 0, 0, 0]],
    ["LeaveCriticalSection", "a section entered twice", held(ME, 2), 0, [0, 1, ME, 0]],
    ["LeaveCriticalSection", "another thread's section", held(OTHER), null, [0, 1, OTHER, 0]],
    ["LeaveCriticalSection", "a section with waiters", { ...held(ME), [LOCK_SEMAPHORE]: 0x44 }, null, [0, 1, ME, 0x44]],
] as Array<[string, string, Partial<Record<number, number>>, number | null, number[]]>) {
    test(`the fast path of ${name} looks at ${what} only under the lock of the guest's stubs`, () => {
        expect(call(name, before)).toEqual({ answer, section: after });
        expect({ bare, takes, locked }).toEqual({ bare: [], takes: 1, locked: false });
    });
}

test("the fast paths leave a section at no multiple of 4 to the handlers", () => {
    const section = SECTION + 2, view = new DataView(mem.buffer);
    view.setUint32(STACK + 4, section, true);
    [0, 0, 1, ME, 0x44, 0].forEach((value, i) => view.setUint32(section + i * 4, value, true));
    const before = [...mem];
    for (const name of ["EnterCriticalSection", "LeaveCriticalSection"]) {
        expect(fastPaths[name]!(STACK, view, mem, words, null)).toBeNull();
        expect([...mem]).toEqual(before);
    }
});
