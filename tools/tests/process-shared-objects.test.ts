// Events, mutexes and semaphores that two processes hold, by name or by an inherited handle. This
// realm is the parent; the child is a real worker with its own handle table and scheduler.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { System } from '../../src/worker/core/system';
import { Mem } from '../../src/worker/core/memory/mem-accessor';
import { Scheduler } from '../../src/worker/core/scheduler/scheduler';
import { SessionObjects } from '../../src/worker/core/scheduler/session-objects';
import { ThreadState, type Thread } from '../../src/worker/core/scheduler/types';
import { childProcessIdentity } from '../../src/worker/core/process-identity';
import { createChildProcessIpc, getProcessIpc } from '../../src/worker/core/process-ipc';
import { collectInheritedHandles, resetInheritedHandleState, shareObjects } from '../../src/worker/modules/kernel32/inherited-handles';
import { namedObjects } from '../../src/worker/modules/kernel32/named-objects';
import { exports as syncApi } from '../../src/worker/modules/kernel32/sync';
import { exports as fileApi } from '../../src/worker/modules/kernel32/file-io';

const WAIT_OBJECT_0 = 0, WAIT_ABANDONED = 0x80, WAIT_TIMEOUT = 0x102, PARKED = -1;
const ERROR_FILE_NOT_FOUND = 2, ERROR_INVALID_HANDLE = 6, ERROR_ALREADY_EXISTS = 183;
const ESP = 0x1000, HANDLES = 0x1800, ATTRIBUTES = 0x1900, NAME = 0x200;
const INFINITE = 0xffffffff;

describe('objects that two processes hold', () => {
    const system = System.getInstance();
    const api = { ...fileApi, ...syncApi };
    const memory = new Uint8Array(0x4000);
    const view = new DataView(memory.buffer);
    let saved: { scheduler: Scheduler; process: unknown; mem: Map<string, PropertyDescriptor | undefined> };
    let scheduler: Scheduler;
    const children: Child[] = [];

    interface Child {
        pid: number;
        worker: Worker;
        close(): void;
        ask<T = any>(message: Record<string, unknown>, transfer?: Transferable[]): Promise<T>;
        /** A kernel32 function with `text` as the name that NAME points to. */
        call(name: string, args: number[], text?: string): Promise<{ result: number; lastError: number }>;
        /** Everything that one of the two has told the other has arrived. */
        settled(): Promise<unknown>;
    }

    /** A kernel32 function of the parent. PARKED when its thread waits. */
    function call(name: string, args: number[], text?: string): number {
        if (text !== undefined) memory.set(new TextEncoder().encode(text + '\0'), NAME);
        const result = (api[name] as any)({ esp: ESP, ecx: 0, edx: 0, ebx: 0, ebp: 0, esi: 0, edi: 0, eflags: 0x202 }, memory, args);
        if (typeof result === 'object' && result.blockedNoSwitch) return PARKED;
        return (typeof result === 'number' ? result : result.value) >>> 0;
    }

    function thread(id: number): Thread {
        const made = {
            id, handle: system.resourceProvider.registerKernelObject({ kind: 'thread', threadId: id }), state: ThreadState.RUNNING, context: null,
            stackBase: 0x200000, stackSize: 0x100000, stackTop: 0x300000, startAddress: 0x401000, parameter: 0, waitInfo: null, exitCode: null,
            tlsValues: new Map(), lastError: 0, suspendCount: 0, priority: 0, lastSwitchTime: 0, lastSwitchInsn: 0, tebAddress: 0, kernelPinCount: 0,
            apcQueue: [], quitPosted: false, quitExitCode: 0, asyncParkGeneration: 0,
        } as unknown as Thread;
        (scheduler as any).threads.set(id, made);
        return made;
    }
    function asThread(id: number): Thread {
        const current = (scheduler as any).threads.get(id) ?? thread(id);
        (scheduler as any).currentThreadId = id;
        return current;
    }
    /** The result of a wait that parked its thread. */
    const woken = (waiter: Thread): number => {
        expect(waiter.state).toBe(ThreadState.READY);
        return waiter.context!.eax >>> 0;
    };

    async function startChild(inherit = false): Promise<Child> {
        const identity = childProcessIdentity(), link = createChildProcessIpc(identity.pid);
        const objects = shareObjects(), specs = inherit ? collectInheritedHandles(identity.pid) : [];
        const worker = new Worker(new URL('./fixtures/inherited-handles-child.ts', import.meta.url).href, { type: 'module' });
        const ask: Child['ask'] = (message, transfer = []) => new Promise((resolve, reject) => {
            worker.onmessage = event => event.data.type === 'failed' ? reject(new Error(event.data.error)) : resolve(event.data);
            worker.postMessage(message, transfer);
        });
        const child: Child = {
            pid: identity.pid, worker, close: link.close, ask,
            call: (name, args, text) => ask({ type: 'api', name, args, text }),
            settled: () => getProcessIpc().request(identity.pid, 'test.echo', null),
        };
        children.push(child);
        const booted = await ask({ type: 'boot', identity, port: link.port, specs, objects }, [link.port]);
        expect(booted.valid).toEqual(specs.map(() => true));
        return child;
    }

    beforeEach(() => {
        saved = { scheduler: system.scheduler, process: system.process, mem: new Map() };
        for (const key of ['memoryGetter', 'validateRange', 'getRegion']) saved.mem.set(key, Object.getOwnPropertyDescriptor(Mem, key));
        memory.fill(0);
        view.setUint32(ESP, 0x401000, true);
        view.setUint32(ATTRIBUTES, 12, true);
        view.setUint32(ATTRIBUTES + 8, 1, true);
        Mem.bind(() => memory);
        namedObjects.reset();
        system.scheduler = scheduler = new Scheduler();
        system.process = { getCurrentMemory: () => memory, memory: { alloc: () => 0 }, v86: { cpu: {
            reg32: new Int32Array(8), instruction_pointer: new Int32Array(1), flags: new Int32Array(1), sreg: new Int16Array(8),
            segment_offsets: new Int32Array(8), instruction_counter: new Int32Array(1), is_jumping: false,
        } } } as never;
        asThread(1);
    });
    afterEach(() => {
        for (const child of children.splice(0)) { child.worker.terminate(); child.close(); }
        resetInheritedHandleState();
        namedObjects.reset();
        scheduler.syncObjects.reset();
        system.scheduler = saved.scheduler;
        system.process = saved.process as never;
        for (const [key, descriptor] of saved.mem) {
            if (descriptor) Object.defineProperty(Mem, key, descriptor);
            else Reflect.deleteProperty(Mem, key);
        }
    });

    test('a launcher waits for an event that the program it started sets by its name', async () => {
        const event = call('CreateEventA', [0, 0, 0, NAME], 'GAME_STARTED');
        const never = scheduler.createEvent(true, false);
        const child = await startChild();
        const opened = await child.call('CreateEventA', [0, 0, 0, NAME], 'GAME_STARTED');
        expect(opened.lastError).toBe(ERROR_ALREADY_EXISTS);
        expect(opened.result).not.toBe(0);

        view.setUint32(HANDLES, never, true);
        view.setUint32(HANDLES + 4, event, true);
        const launcher = asThread(1);
        expect(call('WaitForMultipleObjects', [2, HANDLES, 0, INFINITE])).toBe(PARKED);
        expect((await child.call('SetEvent', [opened.result])).result).toBe(1);
        await child.settled();
        expect(woken(launcher)).toBe(WAIT_OBJECT_0 + 1);
        // It was an auto-reset event: the wait took the signal, for both of them.
        expect((await child.ask({ type: 'wait', handle: opened.result, timeout: 0 })).result).toBe(WAIT_TIMEOUT);
    });

    test('a name made after the start belongs to both, and to one kind of object', async () => {
        const child = await startChild();
        const theirs = await child.call('CreateSemaphoreA', [0, 1, 3, NAME], 'POOL');
        expect(theirs.lastError).toBe(0);
        const ours = call('OpenSemaphoreA', [0x1f0003, 0, NAME], 'POOL');
        expect(ours).not.toBe(0);
        expect(call('ReleaseSemaphore', [ours, 2, 0x300])).toBe(1);
        expect(view.getUint32(0x300, true)).toBe(1);
        for (let i = 0; i < 3; i++) expect((await child.ask({ type: 'wait', handle: theirs.result, timeout: 0 })).result).toBe(WAIT_OBJECT_0);
        expect(call('WaitForSingleObject', [ours, 0])).toBe(WAIT_TIMEOUT);

        expect(call('CreateMutexA', [0, 0, NAME], 'POOL')).toBe(0);
        expect(scheduler.getLastError()).toBe(ERROR_INVALID_HANDLE);
        expect(call('OpenEventA', [0x1f0003, 0, NAME], 'POOL')).toBe(0);
        expect(scheduler.getLastError()).toBe(ERROR_INVALID_HANDLE);

        // The name lives as long as anybody has a handle.
        expect((await child.call('CloseHandle', [theirs.result])).result).toBe(1);
        const again = await child.call('CreateSemaphoreA', [0, 1, 3, NAME], 'POOL');
        expect(again.lastError).toBe(ERROR_ALREADY_EXISTS);
        expect((await child.call('CloseHandle', [again.result])).result).toBe(1);
        expect(call('CloseHandle', [ours])).toBe(1);
        expect(await child.call('OpenSemaphoreA', [0x1f0003, 0, NAME], 'POOL')).toMatchObject({ result: 0, lastError: ERROR_FILE_NOT_FOUND });
        expect(call('OpenSemaphoreA', [0x1f0003, 0, NAME], 'POOL')).toBe(0);
        expect(scheduler.getLastError()).toBe(ERROR_FILE_NOT_FOUND);
    });

    test('a mutex has one owner in all processes, and is abandoned when that one ends', async () => {
        const mutex = call('CreateMutexA', [0, 1, NAME], 'ONLY_ONE');
        const child = await startChild();
        const theirs = await child.call('CreateMutexA', [0, 1, NAME], 'ONLY_ONE');
        expect(theirs.lastError).toBe(ERROR_ALREADY_EXISTS);
        // Thread 1 of the child is not thread 1 of the parent.
        expect((await child.call('ReleaseMutex', [theirs.result])).result).toBe(0);
        expect((await child.ask({ type: 'wait', handle: theirs.result, timeout: 0 })).result).toBe(WAIT_TIMEOUT);

        const waiting = child.ask({ type: 'wait', handle: theirs.result, timeout: 5000 });
        expect(call('ReleaseMutex', [mutex])).toBe(1);
        expect((await waiting).result).toBe(WAIT_OBJECT_0);
        expect(call('WaitForSingleObject', [mutex, 0])).toBe(WAIT_TIMEOUT);

        const waiter = asThread(2);
        expect(call('WaitForSingleObject', [mutex, INFINITE])).toBe(PARKED);
        child.worker.terminate();
        getProcessIpc().markProcessExited(child.pid, 0);
        expect(woken(waiter)).toBe(WAIT_ABANDONED);
        asThread(1);
        expect(call('WaitForSingleObject', [mutex, 0])).toBe(WAIT_TIMEOUT);
    });

    test('SetEvent releases all who wait, though ResetEvent follows at once', async () => {
        const event = call('CreateEventA', [0, 1, 0, NAME], 'GO');
        const child = await startChild();
        const theirs = (await child.call('OpenEventA', [0x1f0003, 0, NAME], 'GO')).result;
        const first = asThread(1);
        expect(call('WaitForSingleObject', [event, INFINITE])).toBe(PARKED);
        const second = asThread(2);
        expect(call('WaitForSingleObject', [event, INFINITE])).toBe(PARKED);
        await child.ask({ type: 'apis', calls: [['SetEvent', theirs], ['ResetEvent', theirs]] });
        await child.settled();
        expect(woken(first)).toBe(WAIT_OBJECT_0);
        expect(woken(second)).toBe(WAIT_OBJECT_0);
        asThread(1);
        expect(call('WaitForSingleObject', [event, 0])).toBe(WAIT_TIMEOUT);
    });

    test('inherited mutexes and semaphores outlive the handle of the parent', async () => {
        const mutex = call('CreateMutexA', [ATTRIBUTES, 1, 0]), semaphore = call('CreateSemaphoreA', [ATTRIBUTES, 2, 2, 0]);
        const child = await startChild(true);
        expect((await child.ask({ type: 'wait', handle: mutex, timeout: 0 })).result).toBe(WAIT_TIMEOUT);
        expect(call('WaitForSingleObject', [semaphore, 0])).toBe(WAIT_OBJECT_0);
        expect(call('CloseHandle', [semaphore])).toBe(1);
        expect((await child.ask({ type: 'wait', handle: semaphore, timeout: 0 })).result).toBe(WAIT_OBJECT_0);
        expect((await child.ask({ type: 'wait', handle: semaphore, timeout: 0 })).result).toBe(WAIT_TIMEOUT);
        expect(call('ReleaseMutex', [mutex])).toBe(1);
        expect((await child.ask({ type: 'wait', handle: mutex, timeout: 0 })).result).toBe(WAIT_OBJECT_0);
    });

    test('two processes that take at the same time never take the same unit', async () => {
        const units = 40_000, semaphore = call('CreateSemaphoreA', [ATTRIBUTES, units, units, 0]);
        const child = await startChild(true);
        const drained = child.ask({ type: 'drain', handle: semaphore });
        const shared = system.resourceProvider.getKernelObject(semaphore) as { count: number };
        while (shared.count === units) await Bun.sleep(0);
        let taken = 0;
        while (scheduler.tryConsumeWait(semaphore, 1)) taken++;
        expect(taken + (await drained).taken).toBe(units);
    });
});

test('a mutex duplicated in one process has one owner, whichever handle is used', () => {
    const scheduler = new Scheduler(), { syncObjects } = scheduler, mutex = syncObjects.createMutex(true, 1);
    const twin = syncObjects.duplicate(mutex)!;
    expect(scheduler.tryConsumeWait(twin, 2)).toBe(false);
    expect(syncObjects.releaseMutex(twin, 1)).toBe(true);
    expect(scheduler.tryConsumeWait(mutex, 2)).toBe(true);
    expect(scheduler.tryConsumeWait(twin, 1)).toBe(false);
    syncObjects.reset();
});

test('a process that ended in the middle of a step does not keep the others out', () => {
    const dead = new SessionObjects(7), alive = new SessionObjects(8, dead.buffer);
    expect(dead.whole(() => alive.whole(() => 'done'))).toBe('done');
    expect(alive.whole(() => 'again')).toBe('again');
});
