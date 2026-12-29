/** Events, mutexes, semaphores, critical sections and waits: one behaviour, called through both ABIs. */
import { describe, expect, test } from "bun:test";
import { setGuestProcessorCount } from "../../src/worker/core/guest-cpu-identity";
import { SystemResourceProvider } from "../../src/worker/core/resources/system-resource-provider";
import type { Scheduler } from "../../src/worker/core/scheduler/scheduler";
import { ThreadState } from "../../src/worker/core/scheduler/types";
import { System } from "../../src/worker/core/system";
import { CRITICAL_SECTION } from "../../src/worker/winapi/kernel32/critical-section";
import { SECURITY_ATTRIBUTES } from "../../src/worker/winapi/kernel32/security-attributes";
import { guestRigs, type GuestRig } from "./helpers/both-abis";

const INFINITE = 0xffffffff, WAIT_FAILED = 0xffffffff, WAIT_TIMEOUT = 258, WAIT_ABANDONED = 128;
const ansi = (text: string) => [...new TextEncoder().encode(text), 0];
const wide = (text: string) => [...new Uint8Array(Uint16Array.from([...text, "\0"], c => c.charCodeAt(0)).buffer)];

test("structures have the layout of their ABI", () => {
    expect(CRITICAL_SECTION[4]).toEqual({ DebugInfo: 0, LockCount: 4, RecursionCount: 8, OwningThread: 12, LockSemaphore: 16, SpinCount: 20, size: 24 });
    expect(CRITICAL_SECTION[8]).toEqual({ DebugInfo: 0, LockCount: 8, RecursionCount: 12, OwningThread: 16, LockSemaphore: 24, SpinCount: 32, size: 40 });
    expect(SECURITY_ATTRIBUTES[4]).toEqual({ nLength: 0, lpSecurityDescriptor: 4, bInheritHandle: 8, size: 12 });
    expect(SECURITY_ATTRIBUTES[8]).toEqual({ nLength: 0, lpSecurityDescriptor: 8, bInheritHandle: 16, size: 24 });
});

describe.each(guestRigs())("%s", (abi, create) => {
    const handleArray = (rig: GuestRig, ...handles: number[]) => {
        const at = rig.data(handles.length * rig.memory.pointerSize);
        handles.forEach((handle, i) => rig.memory.setPointer(at + i * rig.memory.pointerSize, handle));
        return at;
    };

    test("objects of all kinds share the names, and a second opener gets the first object", () => {
        const rig = create(), a = rig.data(ansi(`${abi} shared`)), w = rig.data(wide(`${abi} shared`));
        const event = rig.call("CreateEventA", 0, 1, 1, a);
        expect(event).not.toBe(0);
        expect(rig.lastError()).toBe(0);
        expect(rig.call("CreateEventW", 0, 0, 0, w)).toBe(event);
        expect(rig.lastError()).toBe(183);
        expect(rig.call("OpenEventW", 0, 0, w)).toBe(event);
        for (const failing of [() => rig.call("CreateMutexW", 0, 0, w), () => rig.call("CreateSemaphoreA", 0, 0, 1, a), () => rig.call("OpenSemaphoreW", 0, 0, w)]) {
            expect(failing()).toBe(0);
            expect(rig.lastError()).toBe(6);
        }
        expect(rig.call("OpenMutexA", 0, 0, rig.data(ansi(`${abi} nobody`)))).toBe(0);
        expect(rig.lastError()).toBe(2);
        expect(rig.call("OpenEventA", 0, 0, 0)).toBe(0);
        expect(rig.lastError()).toBe(87);
    });

    test("only the A functions limit the length of a name", () => {
        const rig = create(), name = `${abi} `.padEnd(260, "x");
        expect(rig.call("CreateEventA", 0, 0, 0, rig.data(ansi(name)))).toBe(0);
        expect(rig.lastError()).toBe(206);
        expect(rig.call("CreateEventA", 0, 0, 0, rig.data(ansi(name.slice(1))))).not.toBe(0);
        expect(rig.call("CreateEventW", 0, 0, 0, rig.data(wide(name)))).not.toBe(0);
    });

    test("SECURITY_ATTRIBUTES makes a handle inheritable", () => {
        const rig = create(), at = SECURITY_ATTRIBUTES[rig.memory.pointerSize];
        const inherited = (length: number, inherit: number) => {
            const attributes = rig.data(at.size);
            rig.memory.setU32(attributes + at.nLength, length);
            rig.memory.setU32(attributes + at.bInheritHandle, inherit);
            const mutex = rig.call("CreateMutexW", attributes, 0, 0);
            return SystemResourceProvider.getInstance().inheritableKernelHandles().includes(mutex);
        };
        expect(inherited(at.size, 1)).toBe(true);
        expect(inherited(at.size, 0)).toBe(false);
        expect(inherited(at.size - 1, 1)).toBe(false);
    });

    test("a semaphore counts to its maximum", () => {
        const rig = create(), previous = rig.data(4);
        expect(rig.call("CreateSemaphoreW", 0, 3, 2, 0)).toBe(0);
        expect(rig.lastError()).toBe(87);
        const semaphore = rig.call("CreateSemaphoreExW", 0, 1, 2, 0, 0, 0x1f0003);
        expect(rig.call("ReleaseSemaphore", semaphore, 1, previous)).toBe(1);
        expect(rig.memory.u32(previous)).toBe(1);
        expect(rig.call("ReleaseSemaphore", semaphore, 1, previous)).toBe(0);
        expect(rig.lastError()).toBe(298);
        expect(rig.call("ReleaseSemaphore", semaphore, 0, 0)).toBe(0);
        expect(rig.lastError()).toBe(87);
        expect([0, 0, 0].map(() => rig.call("WaitForSingleObject", semaphore, 0))).toEqual([0, 0, WAIT_TIMEOUT]);
    });

    test("a mutex is released by its owner, as often as it was taken", async () => {
        const rig = create(), mutex = rig.call("CreateMutexW", 0, 1, 0), event = rig.call("CreateEventW", 0, 0, 0, 0);
        expect(rig.call("WaitForSingleObject", mutex, 0)).toBe(0);
        const waiter = await rig.peer("WaitForSingleObject", mutex, INFINITE);
        expect(rig.call("ReleaseMutex", mutex)).toBe(1);
        expect(await waiter.result()).toBeUndefined();
        expect(rig.call("ReleaseMutex", mutex)).toBe(1);
        expect(await waiter.result()).toBe(0);
        expect(rig.call("ReleaseMutex", mutex)).toBe(0);
        // The AMD64 peer has ended by now, and the mutex is free again.
        expect(rig.lastError()).toBe(288);
        expect(rig.call("ReleaseMutex", event)).toBe(0);
        expect(rig.lastError()).toBe(6);
    });

    test("WaitForMultipleObjects reads an array of handles and takes all of them or none", async () => {
        const rig = create();
        const [first, second] = [rig.call("CreateEventW", 0, 0, 1, 0), rig.call("CreateEventW", 0, 0, 0, 0)];
        const both = handleArray(rig, first!, second!);
        expect(rig.call("WaitForMultipleObjects", 2, both, 1, 0)).toBe(WAIT_TIMEOUT);
        expect(rig.call("WaitForMultipleObjects", 2, both, 0, 0)).toBe(0);
        rig.call("SetEvent", second!);
        expect(rig.call("WaitForMultipleObjects", 2, both, 0, 0)).toBe(1);

        const waiter = await rig.peer("WaitForMultipleObjects", 2, both, 1, INFINITE);
        rig.call("SetEvent", first!);
        expect(await waiter.result()).toBeUndefined();
        rig.call("SetEvent", second!);
        expect(await waiter.result()).toBe(0);
        expect(rig.call("WaitForMultipleObjects", 2, both, 0, 0)).toBe(WAIT_TIMEOUT);

        const failures: [number, number[]][] = [
            [87, [0, both, 0, 0]], [87, [65, both, 0, 0]], [998, [2, 0, 0, 0]],
            [87, [2, handleArray(rig, first!, first!), 1, 0]], [6, [2, handleArray(rig, first!, 0x12345), 0, 0]],
        ];
        for (const [error, args] of failures) {
            expect(rig.call("WaitForMultipleObjects", ...args)).toBe(WAIT_FAILED);
            expect(rig.lastError()).toBe(error);
        }
    });

    describe("critical section", () => {
        const setup = () => {
            const rig = create(), at = CRITICAL_SECTION[rig.memory.pointerSize], section = rig.data(at.size);
            const state = () => ({
                lock: rig.memory.i32(section + at.LockCount), recursion: rig.memory.i32(section + at.RecursionCount),
                owner: rig.memory.pointer(section + at.OwningThread),
            });
            return { rig, at, section, state };
        };
        const FREE = { lock: -1, recursion: 0, owner: 0 };

        test("the structure describes its state", () => {
            const { rig, at, section, state } = setup();
            rig.memory.setPointer(section + at.LockSemaphore, 0x1234);
            expect(rig.call("InitializeCriticalSectionAndSpinCount", section, 0x80000400)).toBe(1);
            expect(state()).toEqual(FREE);
            expect([...rig.memory.bytes(section, rig.memory.pointerSize)].every(byte => byte === 0xff)).toBe(true);
            expect(rig.memory.pointer(section + at.LockSemaphore)).toBe(0);
            // One processor: nothing to spin for.
            expect(rig.memory.pointer(section + at.SpinCount)).toBe(0);

            rig.call("EnterCriticalSection", section);
            expect(rig.call("TryEnterCriticalSection", section)).toBe(1);
            expect(state()).toEqual({ lock: 0, recursion: 2, owner: rig.me });
            rig.call("LeaveCriticalSection", section);
            rig.call("LeaveCriticalSection", section);
            expect(state()).toEqual(FREE);
            rig.call("DeleteCriticalSection", section);
            expect(rig.memory.pointer(section)).toBe(0);
        });

        test("the last leave hands the section to the thread that waits", async () => {
            const { rig, at, section, state } = setup();
            rig.call("InitializeCriticalSection", section);
            rig.call("EnterCriticalSection", section);
            const refused = await rig.peer("TryEnterCriticalSection", section);
            expect(await refused.result()).toBe(0);
            const waiter = await rig.peer("EnterCriticalSection", section);
            expect(await waiter.result()).toBeUndefined();
            expect(rig.memory.pointer(section + at.LockSemaphore)).not.toBe(0);
            rig.call("LeaveCriticalSection", section);
            expect(state()).toEqual({ lock: 0, recursion: 1, owner: waiter.id });
            expect(await waiter.result()).toBe(0);
        });

        test("a signal that nobody took does not open an owned section", async () => {
            const { rig, at, section } = setup();
            rig.call("InitializeCriticalSection", section);
            rig.call("EnterCriticalSection", section);
            const waiter = await rig.peer("EnterCriticalSection", section);
            const event = rig.memory.pointer(section + at.LockSemaphore);
            rig.call("LeaveCriticalSection", section);
            expect(await waiter.result()).toBe(0);
            expect(rig.call("WaitForSingleObject", event, 0)).toBe(WAIT_TIMEOUT);
        });
    });
});

describe("i386 only", () => {
    const create = guestRigs()[0]![1], at = CRITICAL_SECTION[4];

    test("a section is refused only where the program itself could not write", () => {
        const rig = create(), section = rig.data(at.size), process = System.getInstance().process as any;
        let pages = true;
        process.addressSpace = { validateRange: () => false, getMemorySize: () => 0x20000 };
        process.pageTableManager = { isRangeAccessible: () => pages };
        const owner = () => rig.memory.pointer(section + at.OwningThread);
        rig.call("InitializeCriticalSection", section);
        rig.call("EnterCriticalSection", section);
        expect(owner()).toBe(rig.me);
        pages = false;
        rig.call("LeaveCriticalSection", section);
        expect(owner()).toBe(rig.me);
        pages = true;
        rig.call("LeaveCriticalSection", section);
        expect(owner()).toBe(0);
        rig.call("EnterCriticalSection", 0);
        rig.call("EnterCriticalSection", 0x20000 - at.size + 4);
    });

    test("without a retry stub a section is handed over, whatever number of processors the program sees", async () => {
        const rig = create(), section = rig.data(at.size);
        setGuestProcessorCount(2);
        try {
            rig.call("InitializeCriticalSection", section);
            rig.call("EnterCriticalSection", section);
            const waiter = await rig.peer("EnterCriticalSection", section);
            rig.call("LeaveCriticalSection", section);
            expect(await waiter.result()).toBe(0);
            expect(rig.memory.pointer(section + at.OwningThread)).toBe(waiter.id);
            expect(rig.call("TryEnterCriticalSection", section)).toBe(0);
        } finally {
            setGuestProcessorCount(1);
        }
    });

    for (const again of [true, false]) {
        test(`a suspended waiter ${again ? "does not get a section that its former owner took again" : "gets a free section when it resumes"}`, async () => {
            const rig = create(), section = rig.data(at.size), kernel = rig.kernel as Scheduler;
            const owner = () => rig.memory.pointer(section + at.OwningThread);
            rig.call("InitializeCriticalSection", section);
            rig.call("EnterCriticalSection", section);
            const waiter = await rig.peer("EnterCriticalSection", section);
            const { handle } = (kernel as any).threads.get(waiter.id);
            expect(kernel.suspendThread(handle)).toBe(0);
            rig.call("LeaveCriticalSection", section);
            expect(owner()).toBe(0);
            if (again) {
                rig.call("EnterCriticalSection", section);
                expect(rig.memory.i32(section + at.RecursionCount)).toBe(1);
            }
            expect(kernel.resumeThread(handle)).toBe(1);
            if (again) {
                expect(owner()).toBe(rig.me);
                expect(await waiter.result()).toBeUndefined();
                rig.call("LeaveCriticalSection", section);
            }
            expect(owner()).toBe(waiter.id);
            expect(await waiter.result()).toBe(0);
        });
    }

    for (const processors of [1, 2]) {
        test(`the owner ends while its only waiter is suspended: the waiter goes on when it resumes, ${processors} processor(s)`, async () => {
            const rig = create(), section = rig.data(at.size), kernel = rig.kernel as Scheduler;
            // The retry stub of a second processor. Nothing runs there in this test.
            if (processors === 2) (kernel as any).sectionRetry = 0x1000;
            rig.call("InitializeCriticalSection", section);
            const owner = await rig.peer("EnterCriticalSection", section);
            expect(rig.memory.pointer(section + at.OwningThread)).toBe(owner.id);
            const waiter = await rig.peer("EnterCriticalSection", section);
            const thread = (kernel as any).threads.get(waiter.id);
            expect(thread.state).toBe(ThreadState.WAITING);
            expect(kernel.suspendThread(thread.handle)).toBe(0);
            (kernel as any).process = System.getInstance().process;
            rig.endThread(owner.id);
            expect(kernel.resumeThread(thread.handle)).toBe(1);
            expect(thread.state).toBe(ThreadState.READY);
        });
    }
});

describe("AMD64 only", () => {
    const create = guestRigs()[1]![1];

    test("the end of a thread abandons its mutexes and frees nothing twice", async () => {
        const rig = create(), mutex = rig.call("CreateMutexW", 0, 0, 0);
        const peer = await rig.peer("WaitForSingleObject", mutex, INFINITE);
        expect(await peer.result()).toBe(0);
        expect(rig.call("WaitForSingleObject", mutex, 0)).toBe(WAIT_ABANDONED);
        expect(rig.call("WaitForSingleObject", mutex, 0)).toBe(0);
        expect([rig.call("ReleaseMutex", mutex), rig.call("ReleaseMutex", mutex), rig.call("ReleaseMutex", mutex)]).toEqual([1, 1, 0]);
    });

    test("a section is handed on when its owner has ended", async () => {
        const rig = create(), section = rig.data(CRITICAL_SECTION[8].size);
        rig.call("InitializeCriticalSection", section);
        const peer = await rig.peer("EnterCriticalSection", section);
        expect(await peer.result()).toBe(0);
        rig.call("EnterCriticalSection", section);
        expect(rig.memory.pointer(section + CRITICAL_SECTION[8].OwningThread)).toBe(rig.me);
    });

    test("the upper half of a register is no part of a BOOL or a timeout, but it is of a handle", () => {
        const rig = create(), garbage = 0xdead * 2 ** 32;
        const event = rig.call("CreateEventW", 0, garbage, garbage + 1, 0);
        expect(rig.call("WaitForSingleObject", event, garbage)).toBe(0);
        expect(rig.call("WaitForSingleObject", event, garbage)).toBe(WAIT_TIMEOUT);
        expect(rig.call("SetEvent", garbage + event)).toBe(0);
        expect(rig.lastError()).toBe(6);
    });

    test("a named object lives until its last handle is closed", () => {
        const rig = create(), name = rig.data(wide("AMD64 closing"));
        const event = rig.call("CreateEventW", 0, 0, 0, name);
        expect(rig.call("OpenEventW", 0, 0, name)).toBe(event);
        expect(rig.call("CloseHandle", event)).toBe(1);
        expect(rig.call("SetEvent", event)).toBe(1);
        expect(rig.call("CloseHandle", event)).toBe(1);
        expect(rig.call("OpenEventW", 0, 0, name)).toBe(0);
        expect(rig.lastError()).toBe(2);
        expect(rig.call("CloseHandle", event)).toBe(0);
    });
});
