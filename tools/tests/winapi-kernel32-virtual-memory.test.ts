/**
 * VirtualAlloc and its relatives for both ABIs, and what a program can know of the machine. The answers are those
 * of Windows 11, where a program was asked for them as x64 and as x86. Where the two differ, so do these tests.
 * https://learn.microsoft.com/en-us/windows/win32/memory/virtual-memory-functions
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { guestRigs, queryMemory, type GuestRig } from "./helpers/both-abis";

const NOACCESS = 1, READONLY = 2, READWRITE = 4, WRITECOPY = 8, EXECUTE_READ = 0x20, EXECUTE_READWRITE = 0x40, EXECUTE_WRITECOPY = 0x80;
const GUARD = 0x100, NOCACHE = 0x200, WRITECOMBINE = 0x400, TARGETS_INVALID = 0x40000000;
const COMMIT = 0x1000, RESERVE = 0x2000, DECOMMIT = 0x4000, RELEASE = 0x8000, FREE = 0x10000, PRIVATE = 0x20000, IMAGE = 0x1000000;
const RESET = 0x80000, TOP_DOWN = 0x100000, WRITE_WATCH = 0x200000, PHYSICAL = 0x400000, RESET_UNDO = 0x1000000, LARGE_PAGES = 0x20000000;
const PAGE = 0x1000, UNIT = 0x10000, SELF = -1, THREAD = -2;
/** The last error before each call, which a success must leave alone. */
const FINE = 777;

describe.each(guestRigs())("virtual memory, %s", (abi, create) => {
    const wide = abi === "AMD64", last = wide ? 0x7fffffff0000 : 0x7fff0000;
    let rig: GuestRig;
    beforeEach(() => { rig = create(); });

    /** The last error of a call, which fails with 0. */
    const errorOf = (name: string, ...args: number[]): number => {
        rig.kernel.setLastError(FINE);
        const result = rig.pointer(name, ...args), error = rig.lastError();
        expect([name, args, error, result === 0]).toEqual([name, args, error, error !== FINE]);
        return error;
    };
    const alloc = (address: number, size: number, type = RESERVE | COMMIT, protection = READWRITE): number => {
        rig.kernel.setLastError(FINE);
        const at = rig.pointer("VirtualAlloc", address, size, type, protection);
        expect([at > 0, rig.lastError()]).toEqual([true, FINE]);
        return at;
    };
    const refusal = (address: number, size: number, type = RESERVE | COMMIT, protection = READWRITE): number => errorOf("VirtualAlloc", address, size, type, protection);
    const query = (address: number): number[] => queryMemory(rig, address);
    const stateOf = (address: number): number[] => query(address).slice(3, 6);
    /** The error, and what is in the place of the old protection then: 555 when nobody has written there. */
    const protect = (address: number, size: number, protection: number): [error: number, old: number] => {
        const old = rig.data(4);
        rig.memory.setU32(old, 555);
        return [errorOf("VirtualProtect", address, size, protection, old), rig.memory.u32(old)];
    };
    const put = (address: number, value: number): void => rig.memory.data().setUint8(address, value);
    const at = (address: number): number => rig.memory.data().getUint8(address);

    describe("VirtualAlloc", () => {
        test("knows its types", () => {
            for (const type of [0, 0x100, DECOMMIT, RELEASE, TOP_DOWN, RESET | COMMIT, RESET_UNDO | RESERVE, PHYSICAL | COMMIT | RESERVE, LARGE_PAGES | RESERVE]) {
                expect([type, refusal(0, PAGE, type)]).toEqual([type, 87]);
            }
            expect([refusal(0, 0), refusal(0, PAGE, LARGE_PAGES | RESERVE | COMMIT), refusal(0, 0x200000, LARGE_PAGES | RESERVE | COMMIT)]).toEqual([87, 87, 1314]);
            alloc(0, PAGE, PHYSICAL | RESERVE);
            alloc(0, PAGE, WRITE_WATCH | RESERVE);
            if (wide) expect(refusal(0, PAGE, WRITE_WATCH | COMMIT)).toBe(87);
            else alloc(0, PAGE, WRITE_WATCH | COMMIT);
        });

        test("knows its protections, and VirtualQuery tells what was given", () => {
            for (const protection of [0, 3, 6, READWRITE | EXECUTE_READ, WRITECOPY, EXECUTE_WRITECOPY, GUARD, GUARD | NOACCESS, NOCACHE | NOACCESS,
                READWRITE | GUARD | NOCACHE, READWRITE | NOCACHE | WRITECOMBINE, TARGETS_INVALID | READWRITE, 0x80000000 + READWRITE]) {
                expect([protection, refusal(0, PAGE, RESERVE | COMMIT, protection)]).toEqual([protection, 87]);
            }
            expect([refusal(0, PAGE, COMMIT, 0x800 | READWRITE), refusal(0, PAGE, COMMIT, 0x1000 | READWRITE)]).toEqual([50, 50]);
            for (const protection of [NOACCESS, READONLY, READWRITE, EXECUTE_READ, EXECUTE_READWRITE, READWRITE | GUARD, READWRITE | WRITECOMBINE]) {
                const base = alloc(0, PAGE, RESERVE | COMMIT, protection);
                expect(query(base)).toEqual([base, base, protection, PAGE, COMMIT, protection, PRIVATE]);
            }
            expect(query(alloc(0, PAGE, COMMIT, TARGETS_INVALID | EXECUTE_READWRITE)).slice(2, 6)).toEqual([EXECUTE_READWRITE, PAGE, COMMIT, EXECUTE_READWRITE]);
        });

        test("knows what is no place for memory", () => {
            for (const type of [RESERVE, COMMIT]) {
                expect([1, 0x1000, 0xffff].map(address => refusal(address, PAGE, type))).toEqual([87, 87, 87]);
                expect([refusal(last, PAGE, type), refusal(last - PAGE, 2 * PAGE, type)]).toEqual(wide ? [87, 87] : [487, 487]);
            }
            expect([refusal(0, -1), refusal(0, -UNIT), refusal(0x10000, -1)]).toEqual([87, 87, 87]);
            // There is an address, but no memory.
            expect([refusal(last - UNIT, PAGE), refusal(last - UNIT, PAGE, COMMIT), refusal(0, 0x70000000)]).toEqual([487, 487, 8]);
        });

        test("reserves whole units and commits whole pages", () => {
            const free = alloc(0, 3 * UNIT);
            expect(errorOf("VirtualFree", free, 0, RELEASE)).toBe(FINE);
            const base = free + UNIT;
            expect(alloc(base + 0x2345, 1, RESERVE)).toBe(base);
            expect(query(base)).toEqual([base, base, READWRITE, 3 * PAGE, RESERVE, 0, PRIVATE]);
            expect(alloc(base + 0x1fff, 2, COMMIT)).toBe(base + PAGE);
            expect(stateOf(base)).toEqual([PAGE, RESERVE, 0]);
            expect(query(base + 0x2fff)).toEqual([base + 2 * PAGE, base, READWRITE, PAGE, COMMIT, READWRITE, PRIVATE]);
            const [, allocation, given, , ...rest] = query(base + 3 * PAGE);
            expect([allocation, given, ...rest]).toEqual([0, 0, FREE, NOACCESS, 0]);
            // The rest of the unit is no room for another one.
            expect([refusal(base + 0x4000, PAGE), refusal(base + 0x3000, PAGE, COMMIT), refusal(base + 0x2000, 2 * PAGE, COMMIT)]).toEqual([487, 487, 487]);
        });

        test("commits again without a change of the contents, and gives zeros after a decommit", () => {
            const base = alloc(0, 3 * PAGE);
            put(base, 1);
            put(base + PAGE, 2);
            expect(alloc(base, 2 * PAGE, COMMIT, READONLY)).toBe(base);
            expect([at(base), at(base + PAGE), query(base)]).toEqual([1, 2, [base, base, READWRITE, 2 * PAGE, COMMIT, READONLY, PRIVATE]]);
            expect(errorOf("VirtualFree", base + PAGE, PAGE, DECOMMIT)).toBe(FINE);
            expect([stateOf(base), stateOf(base + PAGE)]).toEqual([[PAGE, COMMIT, READONLY], [PAGE, RESERVE, 0]]);
            alloc(base, 2 * PAGE, COMMIT);
            expect([at(base), at(base + PAGE), stateOf(base)]).toEqual([1, 0, [3 * PAGE, COMMIT, READWRITE]]);
        });

        test("resets pages of one reservation, which changes nothing here", () => {
            const base = alloc(0, 3 * PAGE, RESERVE);
            alloc(base, PAGE, COMMIT);
            put(base, 1);
            for (const type of [RESET, RESET_UNDO]) expect(alloc(base, 2 * PAGE, type, NOACCESS)).toBe(base);
            expect([at(base), stateOf(base)]).toEqual([1, [PAGE, COMMIT, READWRITE]]);
            expect([refusal(0, PAGE, RESET), refusal(base + 1, PAGE, RESET), refusal(base, 4 * PAGE, RESET), refusal(base, PAGE, RESET, 0)]).toEqual([487, 487, 487, 87]);
        });

        test("leaves the image alone", () => {
            const code = 0x401000;
            expect(query(code).slice(1, 3)).toEqual([0x400000, EXECUTE_WRITECOPY]);
            expect(query(code).slice(4)).toEqual([COMMIT, EXECUTE_READ, IMAGE]);
            expect([refusal(code, PAGE, COMMIT), refusal(code, PAGE, RESET)]).toEqual([5, 1224]);
            expect([errorOf("VirtualFree", 0x400000, 0, RELEASE), errorOf("VirtualFree", code, PAGE, DECOMMIT)]).toEqual([87, 87]);
        });

        if (wide) test("MEM_TOP_DOWN takes the highest place", () => {
            const first = alloc(0, PAGE, RESERVE | TOP_DOWN), second = alloc(0, UNIT + 1, COMMIT | TOP_DOWN), third = alloc(0, PAGE);
            expect([second, third < second]).toEqual([first - 2 * UNIT, true]);
            expect(errorOf("VirtualFree", first, 0, RELEASE)).toBe(FINE);
            expect(alloc(0, UNIT, RESERVE | TOP_DOWN)).toBe(first);
        });

        if (wide) test("a reservation takes no memory", () => {
            const status = rig.data(64), left = () => {
                rig.memory.setU32(status, 64);
                rig.call("GlobalMemoryStatusEx", status);
                return rig.memory.pointer(status + 16);
            };
            const before = left(), base = alloc(0, 0x800000, RESERVE);
            expect(left()).toBe(before);
            alloc(base + 0x400000, 3 * PAGE, COMMIT);
            alloc(base + 0x401000, 3 * PAGE, COMMIT);
            expect(left()).toBe(before - 4 * PAGE);
            expect(errorOf("VirtualFree", base + 0x400000, PAGE, DECOMMIT)).toBe(FINE);
            expect(left()).toBe(before - 3 * PAGE);
            expect(errorOf("VirtualFree", base, 0, RELEASE)).toBe(FINE);
            expect(left()).toBe(before);
        });
    });

    test("VirtualFree", () => {
        const base = alloc(0, 3 * PAGE), other = alloc(0, UNIT), free = (address: number, size: number, type: number) => errorOf("VirtualFree", address, size, type);
        put(base, 1);
        put(other, 1);
        expect([free(base, 0, 0), free(base, 0, COMMIT), free(base, 0, RELEASE | DECOMMIT), free(base, PAGE, RELEASE), free(base, 0, RELEASE | 1)]).toEqual([87, 87, 87, 87, 87]);
        expect([free(base + PAGE, 0, RELEASE), free(0, 0, RELEASE), free(base + PAGE, 0, DECOMMIT), free(0, PAGE, DECOMMIT)]).toEqual([487, 487, 487, 487]);
        expect([free(base + 2 * PAGE, 2 * PAGE, DECOMMIT), free(base, UNIT + 1, DECOMMIT), free(base, -1, DECOMMIT)]).toEqual([87, 87, 87]);
        expect(free(last, PAGE, DECOMMIT)).toBe(wide ? 87 : 487);
        expect([at(base), at(other), stateOf(base)]).toEqual([1, 1, [3 * PAGE, COMMIT, READWRITE]]);

        expect([free(base + PAGE + 5, 1, DECOMMIT), free(base + PAGE, PAGE, DECOMMIT)]).toEqual([FINE, FINE]);
        expect([stateOf(base), stateOf(base + PAGE), stateOf(base + 2 * PAGE)]).toEqual([[PAGE, COMMIT, READWRITE], [PAGE, RESERVE, 0], [PAGE, COMMIT, READWRITE]]);
        expect([free(base + 1, 0, DECOMMIT), stateOf(base)]).toEqual([FINE, [3 * PAGE, RESERVE, 0]]);
        expect([free(base + 1, 0, RELEASE), query(base)[4], free(base, 0, RELEASE), at(other)]).toEqual([FINE, FREE, 487, 1]);
    });

    test("VirtualProtect", () => {
        const base = alloc(0, 3 * PAGE), other = alloc(0, UNIT), reserved = alloc(0, PAGE, RESERVE);
        expect([errorOf("VirtualProtect", base, PAGE, READONLY, 0), errorOf("VirtualProtect", base, 0, 0, reserved)]).toEqual([998, 998]);
        // As x64 Windows checks these, nobody has looked at the old protection.
        const early = [87, wide ? 555 : 0];
        expect([protect(base, 0, READONLY), protect(base, PAGE, 0), protect(base, PAGE, GUARD), protect(base, PAGE, GUARD | NOACCESS)]).toEqual([early, early, early, early]);
        expect([protect(last, PAGE, READONLY), protect(last - PAGE, 2 * PAGE, READONLY)]).toEqual(wide ? [early, early] : [[487, NOACCESS], [487, NOACCESS]]);
        expect(protect(base, PAGE, 0x1000 | READWRITE)).toEqual([50, NOACCESS]);
        expect([protect(base, PAGE, WRITECOPY), protect(base, PAGE, EXECUTE_WRITECOPY)]).toEqual([[87, NOACCESS], [87, NOACCESS]]);
        for (const [address, size] of [[reserved, 1], [0, 1], [base, 4 * PAGE], [base, UNIT + 1], [base + 3 * PAGE, 1], [last - UNIT, 1]] as const) {
            expect([address, size, protect(address, size, NOACCESS)]).toEqual([address, size, [487, NOACCESS]]);
        }
        expect([stateOf(base), stateOf(other)]).toEqual([[3 * PAGE, COMMIT, READWRITE], [UNIT, COMMIT, READWRITE]]);

        expect(protect(base + 0x1fff, 2, READONLY)).toEqual([FINE, READWRITE]);
        expect(query(base + PAGE)).toEqual([base + PAGE, base, READWRITE, 2 * PAGE, COMMIT, READONLY, PRIVATE]);
        expect(protect(base, 3 * PAGE, TARGETS_INVALID | EXECUTE_READWRITE)).toEqual([FINE, READWRITE]);
        expect(protect(base + PAGE, PAGE, READWRITE | GUARD)).toEqual([FINE, EXECUTE_READWRITE]);
        expect(protect(base + PAGE, 1, READWRITE)).toEqual([FINE, READWRITE | GUARD]);
        expect(stateOf(base)).toEqual([PAGE, COMMIT, EXECUTE_READWRITE]);

        // The old protection has its place in a page that is not writable any more.
        rig.memory.setU32(base + PAGE, 555);
        expect([errorOf("VirtualProtect", base + PAGE, PAGE, READONLY, base + PAGE), at(base + PAGE)]).toEqual([FINE, 555 & 0xff]);
        expect([errorOf("VirtualProtect", base + PAGE, PAGE, READWRITE, base + PAGE), stateOf(base + PAGE)[2]]).toEqual([998, READONLY]);
    });

    test("VirtualQuery", () => {
        const base = alloc(0, PAGE), size = wide ? 48 : 28, info = rig.data(64);
        const ask = (address: number, to = info, length = size) => errorOf("VirtualQuery", address, to, length);
        expect([ask(base, info, size - 1), ask(base, 0, 0), ask(base, 0), ask(last), ask(last + PAGE), ask(-1)]).toEqual([24, 24, 998, 87, 87, 87]);
        expect([protect(base, PAGE, READONLY)[0], ask(base, base)]).toEqual([FINE, 998]);

        rig.memory.data().setUint32(info + size, 0x12345678, true);
        for (let i = 0; i < size; ++i) put(info + i, 0xff);
        expect([rig.call("VirtualQuery", base + 5, info, 64), rig.memory.u32(info + size)]).toEqual([size, 0x12345678]);
        const words = Array.from({ length: size / 4 }, (_, i) => rig.memory.u32(info + 4 * i));
        expect(words).toEqual(wide
            ? [base, 0, base, 0, READWRITE, 0, PAGE, 0, COMMIT, READONLY, PRIVATE, 0]
            : [base, base, READWRITE, PAGE, COMMIT, READONLY, PRIVATE]);

        expect(query(0).filter((_, i) => i !== 3)).toEqual([0, 0, 0, FREE, NOACCESS, 0]);
        // A walk through the address space reaches its end.
        let address = 0, steps = 0;
        for (; ask(address) === FINE; ++steps) address = query(address)[0]! + query(address)[3]!;
        expect([address, steps < 1000, rig.lastError()]).toEqual([last, true, 87]);
        const [, end, ...rest] = query(last - PAGE);
        expect([end! < last, ...rest]).toEqual([true, NOACCESS, PAGE, RESERVE, NOACCESS, PRIVATE]);
    });

    test("the variants for another process know this one by any of its handles", () => {
        const old = rig.data(4), info = rig.data(64), size = wide ? 48 : 28, event = rig.call("CreateEventA", 0, 0, 0, 0);
        for (const process of [SELF, rig.handles.duplicate(SELF >>> 0)]) {
            const base = rig.pointer("VirtualAllocEx", process, 0, PAGE, RESERVE | COMMIT, READWRITE);
            expect([errorOf("VirtualProtectEx", process, base, PAGE, READONLY, old), rig.memory.u32(old), stateOf(base)]).toEqual([FINE, READWRITE, [PAGE, COMMIT, READONLY]]);
            expect([rig.call("VirtualQueryEx", process, base, info, 64), errorOf("VirtualFreeEx", process, base, 0, RELEASE), query(base)[4]]).toEqual([size, FINE, FREE]);
        }
        const base = alloc(0, PAGE);
        for (const process of [0, THREAD, event]) {
            expect([errorOf("VirtualAllocEx", process, 0, 0, 0, 0), errorOf("VirtualFreeEx", process, base, 0, RELEASE)]).toEqual([6, 6]);
            expect([errorOf("VirtualProtectEx", process, base, PAGE, READONLY, old), errorOf("VirtualQueryEx", process, base, info, size)]).toEqual([6, 6]);
        }
        // These errors come before that of the handle.
        expect([errorOf("VirtualFreeEx", 0, base, 0, 0), errorOf("VirtualProtectEx", 0, base, PAGE, 0, old), errorOf("VirtualProtectEx", 0, base, PAGE, READONLY, 0)])
            .toEqual([87, 87, 998]);
        expect(errorOf("VirtualQueryEx", 0, base, info, size - 1)).toBe(24);
        expect(stateOf(base)).toEqual([PAGE, COMMIT, READWRITE]);
    });

    test("IsBadReadPtr and its relatives look at every page", () => {
        const base = alloc(0, 4 * PAGE), bad = (name: string, ...args: number[]) => rig.call("IsBad" + name, ...args);
        expect([errorOf("VirtualFree", base + 3 * PAGE, PAGE, DECOMMIT), protect(base + 2 * PAGE, PAGE, READONLY)[0]]).toEqual([FINE, FINE]);
        for (const name of ["ReadPtr", "HugeReadPtr"]) {
            expect([bad(name, 0, 0), bad(name, base, 3 * PAGE), bad(name, 0, 1), bad(name, base, 3 * PAGE + 1), bad(name, base, -1), bad(name, last, 1)]).toEqual([0, 0, 1, 1, 1, 1]);
        }
        for (const name of ["WritePtr", "HugeWritePtr"]) {
            expect([bad(name, 0, 0), bad(name, base, 2 * PAGE), bad(name, base, 2 * PAGE + 1), bad(name, base + 2 * PAGE, 1)]).toEqual([0, 0, 1, 1]);
        }
        // Whether there is code does not matter.
        expect([bad("CodePtr", base), bad("CodePtr", 0), bad("CodePtr", base + 3 * PAGE)]).toEqual([0, 1, 1]);

        rig.memory.data().setUint32(base, 0x00410041, true);
        for (let i = 4; i < 2 * PAGE; ++i) put(base + i, 0x41);
        expect([bad("StringPtrA", 0, 0), bad("StringPtrA", 0, 1), bad("StringPtrA", base, 0x7fffffff), bad("StringPtrW", base, 0x7fffffff)]).toEqual([0, 1, 0, 0]);
        const text = base + PAGE + 1;
        expect([bad("StringPtrA", text, 9), bad("StringPtrW", text, 9), bad("StringPtrA", text, PAGE), bad("StringPtrW", text, PAGE)]).toEqual([0, 0, 0, 0]);
        protect(base + 2 * PAGE, PAGE, NOACCESS);
        expect([bad("StringPtrA", text, PAGE - 1), bad("StringPtrA", text, PAGE), bad("StringPtrW", text, PAGE / 2 - 1), bad("StringPtrW", text, PAGE / 2)]).toEqual([0, 1, 0, 1]);
    });

    test("all of memory is locked", () => {
        const base = alloc(0, 2 * PAGE), reserved = alloc(0, PAGE, RESERVE);
        protect(base + PAGE, PAGE, NOACCESS);
        expect([errorOf("VirtualLock", base, PAGE), errorOf("VirtualLock", base, 0), errorOf("VirtualLock", base, PAGE + 1), errorOf("VirtualLock", reserved, 1), errorOf("VirtualLock", 0, 1)])
            .toEqual([FINE, 87, 998, 998, 998]);
        expect([errorOf("VirtualUnlock", base, PAGE), errorOf("VirtualUnlock", base, 0)]).toEqual([FINE, 87]);
    });

    test("FlushInstructionCache takes anything", () => {
        expect([[SELF, 0, 0], [SELF, 0x401000, 16], [SELF, 0x401000, 0], [0, 0, 16], [SELF, 0x401000, 0x7fffffff]].map(args => errorOf("FlushInstructionCache", ...args)))
            .toEqual([FINE, FINE, FINE, FINE, FINE]);
    });

    test("GetSystemInfo and what is left of memory", () => {
        const info = rig.data(56), size = wide ? 48 : 36, { memory } = rig;
        for (const name of ["GetSystemInfo", "GetNativeSystemInfo"]) {
            for (let i = 0; i < 56; ++i) put(info + i, 0xff);
            rig.call(name, info);
            const word = (offset: number) => memory.u16(info + offset), pointer = (index: number) => wide ? memory.pointer(info + 8 + 8 * index) : memory.u32(info + 8 + 4 * index);
            const rest = info + 8 + 3 * memory.pointerSize, processors = memory.u32(rest);
            expect([word(0), word(2), memory.u32(info + 4), pointer(0), pointer(2)]).toEqual([wide ? 9 : 0, 0, PAGE, UNIT, 2 ** processors - 1]);
            expect([memory.u32(rest + 4), memory.u32(rest + 8), memory.u16(rest + 12)]).toEqual(wide ? [8664, UNIT, 15] : [586, UNIT, 6]);
            expect((pointer(1) + 1) % 0x100000).toBe(0);
            expect([processors > 0, memory.u32(info + size)]).toEqual([true, 0xffffffff]);
        }
        const highest = wide ? memory.pointer(info + 16) : memory.u32(info + 12);

        const status = rig.data(64), number = (index: number) => memory.pointerSize === 8 ? memory.pointer(status + 8 + 8 * index) : memory.u32(status + 8 + 8 * index);
        expect([errorOf("GlobalMemoryStatusEx", 0), errorOf("GlobalMemoryStatusEx", status)]).toEqual([87, 87]);
        memory.setU32(status, 64);
        expect(errorOf("GlobalMemoryStatusEx", status)).toBe(FINE);
        const numbers = [0, 1, 2, 3, 4, 5, 6].map(number), [total, available] = numbers as [number, number];
        expect(numbers).toEqual([highest + 1, available, total, available, last - UNIT, available, 0]);
        expect(memory.u32(status + 4)).toBe(Math.floor((total - available) / total * 100));

        const old = rig.data(56);
        rig.call("GlobalMemoryStatus", old);
        const pointer = (index: number) => wide ? memory.pointer(old + 8 + 8 * index) : memory.u32(old + 8 + 4 * index);
        expect([memory.u32(old), pointer(0), pointer(2), pointer(4)]).toEqual([wide ? 56 : 32, total, total, last - UNIT]);

        expect([rig.pointer("GetLargePageMinimum"), errorOf("GetNumaHighestNodeNumber", 0), errorOf("GetNumaHighestNodeNumber", old), memory.u32(old)]).toEqual([0x200000, 87, FINE, 0]);
    });
});
