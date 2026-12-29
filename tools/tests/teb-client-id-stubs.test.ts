/**
 * GetCurrentThreadId and GetCurrentProcessId answered from the TEB (kernel32/teb-stubs.ts),
 * EXECUTED as translated x86. The oracle is the JS handler each stub stands in for, asked on the
 * same thread: a TEB built with another id, or a stub that reads another field, disagrees.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { WwtCpu } from "../../src/worker/wwt/cpu";
import { installWwtHypercall } from "../../src/worker/wwt/hypercall";
import { writeTebStubs } from "../../src/worker/modules/kernel32/teb-stubs";
import { TebManager } from "../../src/worker/core/teb-manager";
import { System } from "../../src/worker/core/system";
import { adoptProcessIdentity, getProcessIdentity } from "../../src/worker/core/process-identity";
import { exports as processApi } from "../../src/worker/modules/kernel32/process/process";
import { runGuest } from "./helpers/run-guest";

const asset = (path: string) => Bun.file(new URL(`../../public/${path}`, import.meta.url)).arrayBuffer();
const RAM = 4 << 20, STACK = 0x40000, DONE = 0x21000;

const system = System.getInstance() as unknown as { scheduler: unknown };
const savedScheduler = system.scheduler, savedIdentity = getProcessIdentity();
afterEach(() => { system.scheduler = savedScheduler; adoptProcessIdentity(savedIdentity); });

describe("ClientId stubs", () => {
    test("each thread reads its own id and the process's, as the handlers answer", async () => {
        const machine = new BottleShipMachine(await WwtCompiler.fromBytes(await asset("wwt-provider/wwt_abi11.wasm"), "fast"), RAM);
        await machine.init();
        try {
            const state = machine.nativeAlloc(4096, 4096);
            const hypercall = await installWwtHypercall(machine, RAM, state, {
                hypercall: await asset("wwt-hypercall.wasm"), d3d9Arena: await asset("wwt-d3d9-arena.wasm"),
            });
            const cpu = new WwtCpu(machine, RAM, hypercall, state);
            const mem = cpu.mem8 as Uint8Array;
            let bump = 0x20000;
            const stubs = writeTebStubs(
                { alloc: (n: number) => { const a = bump; bump += (n + 15) & ~15; return a; } }, () => mem,
                { tlsGetValue: 1, tlsSetValue: 2, flsSetValue: 3 });
            mem.set([0xba, 0x34, 0x12, 0, 0, 0xef], DONE);        // mov edx,0x1234; out dx,eax

            // A child process's identity, so that a constant cannot pass for the process id.
            adoptProcessIdentity({ ...savedIdentity, pid: 5007 });
            let heap = 0x100000;
            const memory = { alloc: (size: number) => { const a = heap; heap += (size + 0xfff) & ~0xfff; return a; } };
            const tebs = new TebManager();
            tebs.initProcess(() => mem, memory as never);
            const threads = [1, 2, 0x1234];
            for (const id of threads) tebs.allocateTeb(id, 0x30000, STACK, memory as never);

            let answer = -1, traps = 0;
            cpu.io.register_write(0xb077, null, undefined, undefined, () => { traps++; });
            cpu.io.register_write(0x1234, null, undefined, undefined, (v: number) => { answer = v >>> 0; cpu.requestYield(); });
            cpu.enterProtectedMode({ eip: DONE, esp: STACK, gdtBase: 0, idtBase: 0 });
            const call = (stub: number): number => {
                answer = -1;
                new DataView(mem.buffer, mem.byteOffset).setUint32(STACK - 4, DONE, true);
                cpu.reg32.set([0xdead, 0x0c0c0c0c, 0x0d0d0d0d, 0x0b0b0b0b, STACK - 4, 0x0e0e0e0e, 0x51515151, 0x71717171]);
                cpu.instruction_pointer[0] = stub;
                runGuest(cpu, () => answer >= 0);
                expect(cpu.reg32[4]! >>> 0).toBe(STACK);
                expect([1, 3, 5, 6, 7].map((r) => cpu.reg32[r]! >>> 0))
                    .toEqual([0x0c0c0c0c, 0x0b0b0b0b, 0x0e0e0e0e, 0x51515151, 0x71717171]);
                return answer;
            };
            const handler = (name: string) => Number(processApi[name]!(null as never, mem, []));

            for (const id of [...threads, threads[0]!]) {
                cpu.segment_offsets[4] = tebs.getTebAddress(id)!;
                system.scheduler = { getCurrentThreadId: () => id };
                expect(call(stubs.currentThreadIdStub)).toBe(id);
                expect(handler("GetCurrentThreadId")).toBe(id);
                expect(call(stubs.currentProcessIdStub)).toBe(5007);
                expect(handler("GetCurrentProcessId")).toBe(5007);
            }
            expect(traps).toBe(0);
        } finally {
            machine.dispose();
        }
    });
});