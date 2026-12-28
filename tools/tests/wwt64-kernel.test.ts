import { describe, expect, test } from "bun:test";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { WWT_SLICE_MS, WWT_WALL_QUANTUM_MS } from "../../src/worker/wwt/wall-clock";
import { Win64Handles } from "../../src/worker/wwt/win64/handles";
import { Win64Machine } from "../../src/worker/wwt/win64/machine";
import { installWin64Kernel } from "../../src/worker/wwt/win64/kernel";
import { Win64Threads } from "../../src/worker/wwt/win64/threads";
import { TimeService } from "../../src/worker/runtime/time";
import type { System } from "../../src/worker/core/system";
import { DIR, OPT, TEXT, fixture } from "./fixtures/amd64-pe";

const compiler = await WwtCompiler.fromBytes(await Bun.file("public/wwt-provider/wwt_abi11.wasm").arrayBuffer(), "fast");
const base = 0x400000n;

function setup(wallNow?: () => number) {
    const machine = new Win64Machine(compiler, { memory64: false, guestMiB: 16, nativeMiB: 8 });
    const handles = new Win64Handles();
    const heap = installWin64Kernel(machine, {} as System, handles);
    let wakes = 0;
    const threads = new Win64Threads(machine, handles, () => { ++wakes; }, wallNow);
    const { imports, memory, call } = machine;
    const f = fixture();
    f.u64(OPT + 24, base);
    f.u64(OPT + 72, 0x100000n);
    f.u64(DIR + 40, 0n);
    const load = (bytes: number[] = [0xc3]) => {
        f.file.set(bytes, TEXT + 0x10);
        imports.define("d3d11.dll", 0xf00d, () => 1);
        imports.define("d3d11.dll", "D3D11CreateDevice", () => 0);
        machine.load(f.file);
    };
    const api = (symbol: string, ...args: bigint[]) => {
        call.enter(base + 0x1010n, memory.u64(call.teb + 8n), args);
        const dll = symbol.endsWith("jmp") ? "msvcrt" : "kernel32";
        expect(imports.dispatch(call, imports.resolve(dll + ".dll", symbol)!)).toBe(base + 0x1010n);
        return call.reg(0);
    };
    return { machine, heap, threads, handles, memory, call, api, load, wakes: () => wakes };
}

// Return the result of fn(handle from .data, timeout) through the real AMD64 import boundary.
function entryCalling(fn: bigint, timeout: number) {
    const address = new Uint8Array(new BigUint64Array([fn]).buffer);
    return [0x48, 0x83, 0xec, 0x28, 0x48, 0x8b, 0x0d, 0xe5, 0x1f, 0, 0,
        0xba, ...new Uint8Array(new Uint32Array([timeout]).buffer), 0x48, 0xb8, ...address,
        0xff, 0xd0, 0x48, 0x83, 0xc4, 0x28, 0xc3];
}

// Two real register blocks enter the same guest loop. Only the instant of each boundary is scripted.
function slicePair(priority = 0n) {
    let wall = 100, elapsed = 0, sleep: number | undefined;
    const { machine, threads, load, memory, api } = setup(() => wall);
    const boundary = machine.imports.thunk(() => {
        wall += elapsed;
        machine.suspend(sleep === undefined ? { kind: "preempt" } : { kind: "sleep", milliseconds: sleep });
    });
    const loop = entryCalling(boundary, 0);
    loop.pop();
    load([...loop, 0xeb, (-(loop.length + 2)) & 0xff]);
    const main = machine.activeContext.tid;
    const out = memory.allocate(4);
    const handle = api("CreateThread", 0n, 0n, base + 0x1010n, 0n, 0n, out);
    expect(handle).not.toBe(0n);
    expect(api("SetThreadPriority", handle, priority)).toBe(1n);
    const peer = memory.u32(out);
    const budgets: (number | undefined)[] = [];
    const run = machine.runSlice.bind(machine);
    machine.runSlice = (context, duration) => {
        budgets.push(duration);
        return run(context, duration);
    };
    const step = (ms: number, delay?: number) => {
        elapsed = ms;
        sleep = delay;
        expect(threads.run()).toEqual({ kind: "sleep", milliseconds: 0 });
        return machine.activeContext.tid;
    };
    return { main, peer, threads, budgets, step, delayHost: (ms: number) => { wall += ms; } };
}

async function withManualClock(run: (clock: TimeService) => Promise<void>) {
    const clock = TimeService.getInstance();
    const mode = clock.getMode(), saved = clock.nowMs(), unix = clock.nowUnixMs();
    clock.setManualTime(100);
    try { await run(clock); }
    finally {
        clock.setManualTime(saved, unix);
        clock.nowMs();
        clock.setMode(mode, saved, unix);
    }
}

describe("AMD64 process services", () => {
    test("host slices preserve the running thread until the Fast wall quantum expires", () => {
        const { main, peer, threads, budgets, step } = slicePair();
        for (let left = WWT_WALL_QUANTUM_MS; left > 0; left -= WWT_SLICE_MS) {
            expect(step(Math.min(left, WWT_SLICE_MS))).toBe(main);
            expect(budgets.at(-1)).toBe(Math.min(left, WWT_SLICE_MS));
        }
        expect(threads.stats.switches).toBe(0);
        expect(step(1)).toBe(peer);
        expect(step(1)).toBe(peer);
        expect(threads.stats.switches).toBe(1);
        threads.dispose();
    });

    test("a quantum that expired while the host was busy rotates before guest re-entry", () => {
        const { main, peer, threads, step, delayHost } = slicePair();
        expect(step(1)).toBe(main);
        delayHost(WWT_WALL_QUANTUM_MS - 2);
        expect(step(0)).toBe(main);
        delayHost(2);
        expect(step(1)).toBe(peer);
        expect(step(1)).toBe(peer);
        expect(threads.stats.switches).toBe(1);
        threads.dispose();
    });

    test("a peer waking on the expiry boundary competes before the spent thread", () => withManualClock(async clock => {
        const { main, peer, threads, step, delayHost } = slicePair();
        expect(step(1, WWT_WALL_QUANTUM_MS)).toBe(main);
        expect(step(WWT_SLICE_MS)).toBe(peer);
        delayHost(WWT_WALL_QUANTUM_MS - WWT_SLICE_MS);
        clock.advanceByMs(WWT_WALL_QUANTUM_MS);
        expect(step(1)).toBe(main);
        threads.dispose();
    }));

    test("Sleep(0) yields the turn and the returning thread receives a fresh quantum", () => {
        const { main, peer, threads, step } = slicePair();
        for (let left = WWT_WALL_QUANTUM_MS - 1; left > 0; left -= WWT_SLICE_MS) {
            expect(step(Math.min(left, WWT_SLICE_MS))).toBe(main);
        }
        expect(step(0, 0)).toBe(main);
        expect(step(0, 0)).toBe(peer);
        expect(step(1)).toBe(main);
        expect(step(1)).toBe(main);
        threads.dispose();
    });

    test("a higher-priority peer interrupts the quantum and its caller keeps the remainder", () => {
        const { main, peer, threads, step, delayHost, budgets } = slicePair(1n);
        expect(step(WWT_SLICE_MS)).toBe(main);
        delayHost(WWT_WALL_QUANTUM_MS - WWT_SLICE_MS - 1);
        expect(step(WWT_SLICE_MS, 100)).toBe(peer);
        expect(step(1)).toBe(main);
        expect(budgets.at(-1)).toBe(1);
        threads.dispose();
    });

    test("a pending sleep caps the other thread's slice at the guest timer resolution", () => withManualClock(async clock => {
        const { main, peer, threads, budgets, step } = slicePair();
        const resolution = clock.timerResolutionMs;
        try {
            clock.setTimerResolutionMs(2);
            expect(step(1, 3)).toBe(main);
            expect(step(2)).toBe(peer);
            clock.advanceByMs(2);
            expect(step(1)).toBe(peer);
            expect(budgets).toEqual([WWT_SLICE_MS, 4, 2]);
        } finally {
            clock.setTimerResolutionMs(resolution);
            threads.dispose();
        }
    }));

    test("Sleep(0) dispatches higher priorities first, then equal-priority peers in FIFO order", () => {
        const { load, api, threads, machine, memory, call } = setup();
        const yieldOnce = machine.imports.thunk(() => {
            machine.suspend({ kind: "sleep", milliseconds: 0 });
            return 37;
        });
        const entry = entryCalling(yieldOnce, 0);
        const worker = base + 0x1010n + BigInt(entry.length);
        load([...entry, 0x89, 0xc8, 0xc3]); // Worker returns the parameter in ECX.
        const tid = memory.allocate(16);
        const current = -2n;
        expect(api("SetThreadPriority", current, -2n)).toBe(1n);
        expect(api("GetThreadPriority", current)).toBe(0xfffffffen);
        expect(api("GetThreadPriority", 0xfffffffen)).toBe(0x7fffffffn);
        expect(memory.u32(call.teb + 0x68n)).toBe(6);
        expect(api("SetThreadPriority", current, 3n)).toBe(0n);
        expect(memory.u32(call.teb + 0x68n)).toBe(87);
        expect(api("SetThreadPriority", current, 0n)).toBe(1n);
        for (const [i, priority] of [-1n, 0n, 0n, 15n].entries()) {
            const h = api("CreateThread", 0n, 0n, worker, BigInt(i), 0n, tid + BigInt(i * 4));
            expect(api("SetThreadPriority", h, priority)).toBe(1n);
        }
        expect(threads.run()).toEqual({ kind: "sleep", milliseconds: 0 });
        expect(threads.stats.switches).toBe(0);
        for (const index of [3, 1, 2]) {
            expect(threads.run()).toEqual({ kind: "sleep", milliseconds: 0 });
            expect(machine.activeContext.tid).toBe(memory.u32(tid + BigInt(index * 4)));
        }
        expect(threads.run()).toEqual({ kind: "exit", exitCode: 37 });
        expect(threads.stats.switches).toBe(4);
        expect(threads.stats.exited).toBe(3);
        threads.dispose();
    });

    test("sleep deadlines follow the guest clock and leave infinite waits unarmed", () => withManualClock(async clock => {
        for (const ms of [12, 0xffffffff]) {
            const { machine, load, threads } = setup();
            const sleep = machine.imports.thunk(c => {
                machine.suspend({ kind: "sleep", milliseconds: c.u32(1) });
                return 29;
            });
            load(entryCalling(sleep, ms));
            expect(threads.run()).toEqual({ kind: "sleep", milliseconds: ms });
            expect(threads.run()).toEqual({ kind: "sleep", milliseconds: ms });
            clock.advanceByMs(11);
            expect(threads.run()).toEqual({ kind: "sleep", milliseconds: ms === 12 ? 1 : ms });
            clock.advanceByMs(1);
            expect(threads.run()).toEqual(ms === 12 ? { kind: "exit", exitCode: 29 } : { kind: "sleep", milliseconds: ms });
            threads.dispose();
        }
    }));

    test("a finite event wait completes once across signal, timeout and disposal", () => withManualClock(async clock => {
        for (const mode of ["signal", "timeout", "dispose"]) {
            const { machine, load, api, memory, threads, wakes } = setup();
            load(entryCalling(machine.imports.resolve("kernel32.dll", "WaitForSingleObject")!, 12));
            const event = api("CreateEventW", 0n, 0n, 0n, 0n);
            memory.set64(base + 0x3000n, event);
            expect(threads.run()).toEqual({ kind: "sleep", milliseconds: 12 });
            clock.advanceByMs(11);
            expect(threads.run()).toEqual({ kind: "sleep", milliseconds: 1 });
            if (mode === "dispose") {
                threads.dispose();
                expect(threads.setEvent(Number(event))).toBe(false);
                await Promise.resolve();
                expect(wakes()).toBe(0);
                continue;
            }
            if (mode === "signal") expect(threads.setEvent(Number(event))).toBe(true);
            clock.advanceByMs(1);
            if (mode === "timeout") expect(threads.run()).toEqual({ kind: "sleep", milliseconds: 0xffffffff });
            expect(threads.setEvent(Number(event))).toBe(true);
            await Promise.resolve();
            expect(wakes()).toBe(1);
            expect(threads.run()).toEqual({ kind: "exit", exitCode: mode === "signal" ? 0 : 258 });
            threads.dispose();
        }
    }));

    test("an expired high-priority waiter competes before the next ready peer", () => withManualClock(async clock => {
        const { machine, load, api, memory, threads, wakes } = setup();
        const entry = entryCalling(machine.imports.resolve("kernel32.dll", "WaitForSingleObject")!, 12);
        load([...entry, 0xc3]);
        memory.set64(base + 0x3000n, api("CreateEventW", 0n, 0n, 0n, 0n));
        expect(api("SetThreadPriority", -2n, 15n)).toBe(1n);
        expect(api("CreateThread", 0n, 0n, base + 0x1010n + BigInt(entry.length), 0n, 0n, 0n)).not.toBe(0n);
        expect(threads.run()).toEqual({ kind: "sleep", milliseconds: 0 });
        clock.advanceByMs(12);
        expect(threads.run()).toEqual({ kind: "sleep", milliseconds: 0 });
        await Promise.resolve();
        expect(wakes()).toBe(1);
        expect(threads.run()).toEqual({ kind: "exit", exitCode: 258 });
        expect(threads.stats.switches).toBe(0);
        threads.dispose();
    }));

    test("aligned heap coalesces adjacent spans and zeroes only the extension on growth", () => {
        const { api, load, memory, call, heap } = setup();
        load();
        const h = api("GetProcessHeap");
        expect(memory.u64(memory.u64(call.teb + 0x60n) + 0x30n)).toBe(h);
        const p = api("HeapAlloc", h, 0n, 3n);
        expect(p & 15n).toBe(0n);
        const next = heap.alloc(48), end = heap.alloc(16);
        memory.bytes(p, 64).fill(0xaa);
        expect(heap.resize(p, 40, 16)).toBe(0n);
        expect(heap.free(next)).toBe(true);
        expect(api("HeapReAlloc", h, 24n, p, 50n)).toBe(p);
        expect([...memory.bytes(p, 4)]).toEqual([170, 170, 170, 0]);
        expect(memory.bytes(p + 3n, 47).every(x => !x)).toBe(true);
        expect(heap.resize(p, 9, 0)).toBe(p);
        expect(heap.free(end)).toBe(true);
        expect(heap.free(p)).toBe(true);
        expect(heap.free(p)).toBe(false);
        expect(heap.alloc(1 << 20)).toBe(p);
        expect(heap.snapshot().committed).toBe(1 << 20);
        expect(heap.alloc(2 ** 40)).toBe(0n);
    });

    test("_setjmp and longjmp restore nonvolatile registers, XMM and FP control", () => {
        const { api, call, heap, load, memory, machine } = setup();
        load();
        const buf = heap.alloc(256);
        call.setReg(14, 0x12_34567890n);
        call.vector(15).fill(0x92);
        call.mxcsr = 0x3f80;
        expect(api("_setjmp", buf, 0x1234n)).toBe(0n);
        const sp = call.rsp;
        call.setReg(14, 0n);
        call.vector(15).fill(0);
        call.mxcsr = 0x1f80;
        call.enter(machine.stop, sp - 4096n, [buf, 0n]);
        expect(machine.imports.dispatch(call, machine.imports.resolve("msvcrt.dll", "longjmp")!)).toBe(base + 0x1010n);
        expect(memory.u64(buf)).toBe(0x1234n);
        expect(call.reg(0)).toBe(1n);
        expect(call.rsp).toBe(sp);
        expect(call.reg(14)).toBe(0x12_34567890n);
        expect(call.vector(15).every(x => x === 0x92)).toBe(true);
        expect(call.mxcsr).toBe(0x3f80);
    });

    test("automatic events are consumed by one waiter while manual events persist until reset", () => {
        const { load, api, handles } = setup();
        load();
        for (const manual of [0n, 1n]) {
            const event = api("CreateEventW", 0n, manual, 1n, 0n);
            expect(api("WaitForSingleObject", event, 0n)).toBe(0n);
            expect(api("WaitForSingleObject", event, 0n)).toBe(manual ? 0n : 258n);
            expect(api("SetEvent", event)).toBe(1n);
            expect(api("ResetEvent", event)).toBe(1n);
            expect(api("WaitForSingleObject", event, 0n)).toBe(258n);
            expect(api("CloseHandle", event)).toBe(1n);
            expect(api("WaitForSingleObject", event, 0n)).toBe(0xffffffffn);
        }
        expect(handles.count).toBe(0);
    });

    test("waiting for a resumed thread returns to the correct CPU and wakes exactly once", async () => {
        const { load, api, threads, machine, wakes, memory, call } = setup();
        const address = (name: string) => [...new Uint8Array(new BigUint64Array([machine.imports.resolve("kernel32.dll", name)!]).buffer)];
        const tid = memory.allocate(16);
        // Main loads a thread handle from the data section, waits, then returns 42.
        load([0x48, 0x83, 0xec, 0x28, 0x48, 0x8b, 0x0d, 0xe5, 0x1f, 0, 0,
            0xba, 0xff, 0xff, 0xff, 0xff, 0x48, 0xb8, ...address("WaitForSingleObject"), 0xff, 0xd0,
            0x83, 0xc0, 42, 0x48, 0x83, 0xc4, 0x28, 0xc3, 0xb8, 7, 0, 0, 0, 0xc3]);
        const h = api("CreateThread", 0n, 0n, base + 0x1034n, 0n, 4n, tid);
        expect(h).not.toBe(0n);
        expect(api("ResumeThread", h)).toBe(1n);
        memory.set64(base + 0x3000n, h);
        call.setReg(4, memory.u64(call.teb + 8n));
        expect(threads.run().kind).toBe("sleep");
        expect(threads.stats.asyncCalls).toBe(1);
        expect(threads.run().kind).toBe("sleep");
        await Promise.resolve();
        expect(wakes()).toBe(1);
        expect(threads.run()).toEqual({ kind: "exit", exitCode: 42 });
        expect(threads.stats.switches).toBe(2);
        expect(api("GetExitCodeThread", h, tid)).toBe(1n);
        expect(memory.u32(tid)).toBe(7);
        threads.dispose();
    });
});
