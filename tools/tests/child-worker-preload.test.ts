import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
    childProcessHistory, liveChildProcessCount, startChildProcess, stopChildProcesses,
    type ChildBoot, type ChildProcessRecord,
} from '../../src/worker/core/child-process';
import { ChildWorkerPreload } from '../../src/worker/core/child-worker-preload';
import { closeProcessNetworkNamespace } from '../../src/worker/core/process-network';
import type { VirtualFileSystem } from '../../src/worker/runtime/filesystem/vfs';

const request = { imagePath: 'C:\\compiler.exe', commandLine: '', currentDirectory: 'C:\\' };
const script = 'https://example.test/worker.js';
const workers: Boundary[] = [];
let refuse = -1;
class Boundary {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: ((event: { preventDefault(): void }) => void) | null = null;
    onmessageerror: (() => void) | null = null;
    messages: string[] = [];
    boot?: ChildBoot;
    terminations = 0;

    constructor(readonly url = script, readonly options?: WorkerOptions) {
        if (workers.length === refuse) throw new Error('worker limit');
        workers.push(this);
    }
    postMessage(message: ChildBoot | { type: 'child_resume'; bootId: number }) {
        this.messages.push(message.type);
        if (message.type === 'child_boot') {
            this.boot = message;
            queueMicrotask(() => this.onmessage?.({ data: {
                type: 'child_ready', bootId: message.bootId, processId: message.processIdentity!.pid,
            } }));
        } else if (message.type === 'child_resume') {
            queueMicrotask(() => this.onmessage?.({ data: { type: 'process_exit', exitCode: 0 } }));
        }
    }
    terminate() { this.terminations++; }
}

const host = new Map<string, PropertyDescriptor | undefined>();
const flags = globalThis as { __noChildWorkerPreload?: boolean };
const loader = new ChildWorkerPreload();
beforeEach(() => {
    const NativeWorker = globalThis.Worker;
    class GuestWorker extends Boundary {
        constructor(url: string | URL, options?: WorkerOptions) {
            if (options?.name !== 'guest-child') return new NativeWorker(url, options) as unknown as GuestWorker;
            super(String(url), options);
        }
    }
    for (const [key, value] of [
        ['self', { location: { href: script } }], ['Worker', GuestWorker], ['__noChildWorkerPreload', false],
    ] as const) {
        host.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
        Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    }
    refuse = -1;
    workers.length = 0;
});
afterEach(async () => {
    loader.reset();
    for (const [key, descriptor] of host) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
    }
    await stopChildProcesses();
    await closeProcessNetworkNamespace();
});

function filesystem(): VirtualFileSystem {
    return {
        open: async (path: string) => ({ path }), getFileSize: () => 2,
        read: async () => Uint8Array.of(0x4d, 0x5a), flushAll: async () => {},
    } as unknown as VirtualFileSystem;
}

test('serial launches deliver the same fresh boot, resume and exit with and without preload', async () => {
    async function run(disabled: boolean) {
        flags.__noChildWorkerPreload = disabled;
        const vfs = filesystem(), record = [];
        workers.length = 0;
        for (let i = 0; i < 5; i++) {
            const task = startChildProcess(vfs, { ...request, commandLine: String(i) });
            await task.ready;
            const code = await task.completion;
            const child = workers[i]!;
            expect(task.record.workerPreloaded ?? false).toBe(!disabled && i >= 2);
            expect(child.boot!.commandLine).toBe(String(i));
            expect(child.messages).toEqual(['child_boot', 'child_resume']);
            expect(child.terminations).toBe(1);
            expect(childProcessHistory.at(-1)).toBe(task.record);
            expect(liveChildProcessCount()).toBe(0);
            record.push([child.boot!.commandLine, [...child.boot!.bytes], code]);
            const spare = !disabled && i > 0;
            expect(workers).toHaveLength(i + 1 + Number(spare));
            if (spare) expect(workers.at(-1)!.messages).toEqual([]);
        }
        const boots = workers.slice(0, 5).map(w => w.boot!);
        expect(new Set(boots.map(b => b.bootId)).size).toBe(5);
        expect(new Set(boots.map(b => b.processIdentity!.pid)).size).toBe(5);
        expect(new Set(boots.map(b => b.io)).size).toBe(5);
        await stopChildProcesses(true);
        expect(workers.every(w => w.terminations === 1)).toBe(true);
        return record;
    }
    const control = await run(true);
    const candidate = await run(false);
    expect(candidate).toEqual(control);
    expect(candidate).toEqual(['0', '1', '2', '3', '4'].map(arg => [arg, [0x4d, 0x5a], 0]));
});

const record = (started: number): ChildProcessRecord => ({ ...request, started, finished: started + 200, exitCode: 0 });
function burst(pool = loader) {
    const vfs = filesystem();
    pool.acquire(vfs, record(0), true);
    pool.acquire(vfs, record(210), true);
    expect(workers).toHaveLength(3);
    return vfs;
}

test('a fault or refusal while importing a spare does not fail a guest launch', () => {
    const vfs = burst();
    let suppressed = false;
    workers[2]!.onerror!({ preventDefault: () => { suppressed = true; } });
    expect(suppressed).toBe(true);
    expect(workers[2]!.terminations).toBe(1);
    expect(loader.acquire(vfs, record(420), true)).toBe(workers[3] as unknown as Worker);
    refuse = 5;
    expect(loader.acquire(vfs, record(630), true)).toBe(workers[4] as unknown as Worker);
    expect(() => loader.acquire(vfs, record(840), true)).toThrow('worker limit');
});

test('a late callback cannot discard an adopted worker or its successor', () => {
    const vfs = burst();
    const late = workers[2]!.onmessageerror!;
    expect(loader.acquire(vfs, record(420), true)).toBe(workers[2] as unknown as Worker);
    late();
    expect(workers[2]!.terminations).toBe(0);
    expect(loader.acquire(vfs, record(630), true)).toBe(workers[3] as unknown as Worker);
});

test.each(['owner', 'script', 'disabled', 'image', 'overlap', 'gap', 'ineligible'])('discard across %s boundary', kind => {
    const vfs = burst();
    const next = record(kind === 'gap' ? 2000 : kind === 'overlap' ? 300 : 420);
    if (kind === 'disabled') flags.__noChildWorkerPreload = true;
    if (kind === 'script') Object.assign(self.location, { href: script + '?new' });
    if (kind === 'image') next.imagePath = 'C:\\other.exe';
    loader.acquire(kind === 'owner' ? filesystem() : vfs, next, kind !== 'ineligible');
    expect(workers[2]!.terminations).toBe(1);
    expect(workers).toHaveLength(4);
    expect(next.workerPreloaded).toBeUndefined();
});

test.each(['long', 'failed', 'session', 'stalled', 'running'])('a %s child does not trigger speculation', kind => {
    const vfs = filesystem(), first = record(0);
    if (kind === 'long') first.finished = 8000;
    if (kind === 'failed') first.exitCode = 1;
    if (kind === 'session') first.session = true;
    if (kind === 'stalled') first.stalled = 'cleanup drain';
    if (kind === 'running') delete first.finished;
    loader.acquire(vfs, first, true);
    loader.acquire(vfs, record((first.finished ?? 200) + 10), true);
    expect(workers).toHaveLength(2);
});

test('a spare expires without a guest request', async () => {
    const pool = new ChildWorkerPreload(1);
    burst(pool);
    await Bun.sleep(10);
    expect(workers[2]!.terminations).toBe(1);
    expect(workers[2]!.messages).toEqual([]);
});

test('injected workers remain under the caller’s factory', async () => {
    const vfs = filesystem();
    let calls = 0;
    for (let i = 0; i < 3; i++) {
        const task = startChildProcess(vfs, request, () => {
            calls++;
            return new Boundary('custom') as unknown as Worker;
        });
        expect(await task.completion).toBe(0);
    }
    expect(calls).toBe(3);
    expect(workers.map(worker => worker.url)).toEqual(['custom', 'custom', 'custom']);
});
