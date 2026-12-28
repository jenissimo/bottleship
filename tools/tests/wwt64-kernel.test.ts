import { describe, expect, test } from "bun:test";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { Win64Handles } from "../../src/worker/wwt/win64/handles";
import { Win64Machine } from "../../src/worker/wwt/win64/machine";
import { installWin64Kernel } from "../../src/worker/wwt/win64/kernel";
import { Win64Threads } from "../../src/worker/wwt/win64/threads";
import type { System } from "../../src/worker/core/system";
import { DIR, OPT, TEXT, fixture } from "./fixtures/amd64-pe";

const compiler = await WwtCompiler.fromBytes(await Bun.file("public/wwt-provider/wwt_abi11.wasm").arrayBuffer(), "fast");
const base = 0x400000n;

function setup() {
    const machine = new Win64Machine(compiler, { memory64: false, guestMiB: 16, nativeMiB: 8 });
    const handles = new Win64Handles();
    const heap = installWin64Kernel(machine, {} as System, handles);
    let wakes = 0;
    const threads = new Win64Threads(machine, handles, () => { ++wakes; });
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

describe("AMD64 process services", () => {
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
