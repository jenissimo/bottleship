import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { System } from "../../src/worker/core/system";
import { registerVc9SetjmpExports } from "../../src/worker/modules/crt-vc9-setjmp";
import type { ThunkImplementation } from "../../src/worker/core/thunking/thunk-dispatcher";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCompiler } from "../../src/worker/wwt/translator";

describe("crt-vc9-setjmp", () => {
    const reg32 = new Uint32Array(8);
    const instruction_pointer = new Uint32Array(1);
    const segment_offsets = new Uint32Array(8);
    const mockCpu = {
        reg32,
        instruction_pointer,
        segment_offsets,
    };
    const mockProcess = { v86: { /* getCPU returns mock */ } };

    let mem: Uint8Array;

    beforeEach(() => {
        reg32.fill(0);
        instruction_pointer[0] = 0;
        segment_offsets.fill(0);
        mem = new Uint8Array(0x10000);
        Mem.bind(() => mem);
    });

    test("_setjmp3 saves return address to guest jmp_buf", () => {
        const exports: Record<string, ThunkImplementation> = {};
        registerVc9SetjmpExports(exports, {
            process: {
                v86: { cpu: mockCpu },
            } as any,
        });

        const buf = 0x500;
        reg32[4] = 0x800;
        Mem.writeUint32(0x800, 0x00401000);
        reg32[5] = 0x00123456;
        reg32[3] = 0x11111111;

        const ret = exports["_setjmp3"]!(null as any, mem, [buf, 0]);
        expect(ret).toBe(0);
        expect(Mem.readUint32(buf + 5 * 4)).toBe(0x00401000);
        expect(Mem.readUint32(buf + 0)).toBe(0x00123456);
    });

    test("_setjmp3 records the live SEH frame into Registration (offset 24)", () => {
        const exports: Record<string, ThunkImplementation> = {};
        registerVc9SetjmpExports(exports, { process: { v86: { cpu: mockCpu } } as any });

        const buf = 0x500;
        const tebAddr = 0x2000;
        segment_offsets[4] = tebAddr;
        Mem.writeUint32(tebAddr, 0x3000); // FS:[0] = current SEH head
        reg32[4] = 0x800;
        Mem.writeUint32(0x800, 0x00401000);

        exports["_setjmp3"]!(null as any, mem, [buf, 0]);
        expect(Mem.readUint32(buf + 6 * 4)).toBe(0x3000);
    });

    test("__CxxLongjmpUnwind is a no-op when the buffer's Registration is invalid", () => {
        const exports: Record<string, ThunkImplementation> = {};
        registerVc9SetjmpExports(exports, { process: { v86: { cpu: mockCpu } } as any });

        const buf = 0x500;
        segment_offsets[4] = 0x2000;
        Mem.writeUint32(buf + 6 * 4, 0xFFFFFFFF); // Registration unset

        const ret = exports["__CxxLongjmpUnwind"]!({ esp: 0x800 } as any, mem, [buf]);
        expect(ret).toBe(0);
    });

    test("__CxxLongjmpUnwind unlinks unwound SEH frames up to the target Registration", () => {
        const exports: Record<string, ThunkImplementation> = {};
        registerVc9SetjmpExports(exports, { process: { v86: { cpu: mockCpu } } as any });

        const buf = 0x500;
        const tebAddr = 0x2000;
        const targetFrame = 0x3000;
        const liveFrame = 0x4000; // one frame with no MSVC FuncInfo — nothing to unwind
        segment_offsets[4] = tebAddr;
        Mem.writeUint32(tebAddr, liveFrame); // FS:[0] = liveFrame
        Mem.writeUint32(liveFrame, targetFrame); // liveFrame->next = targetFrame
        Mem.writeUint32(liveFrame + 4, 0); // handler = 0 (not a valid MSVC thunk)
        Mem.writeUint32(liveFrame + 8, 0); // no FuncInfo/scopetable
        Mem.writeUint32(buf + 6 * 4, targetFrame); // Registration = targetFrame

        const ret = exports["__CxxLongjmpUnwind"]!({ esp: 0x800 } as any, mem, [buf]);
        expect(ret).toBe(0); // no destructors found -> plain return, no trampoline
        expect(Mem.readUint32(tebAddr)).toBe(targetFrame); // FS:[0] unlinked up to target
    });

    test.each(["run", "guard page", "no scratch"])("__CxxLongjmpUnwind preserves the caller's jmp_buf (%s)", async mode => {
        const artifact = new URL("../../public/wwt-provider/wwt_abi11.wasm", import.meta.url);
        const compiler = await WwtCompiler.fromBytes(await Bun.file(artifact).arrayBuffer(), "fast");
        const limit = 4 << 20;
        const machine = new BottleShipMachine(compiler, limit);
        await machine.init();
        const esp = 0x30100, buf = esp + 8, frame = esp + 0x100, target = frame + 0x200;
        const teb = 0x10000, info = 0x11000, map = 0x12000, ctorExit = 0x20000, scratchTop = 0x50000;
        const system = spyOn(System, "getInstance").mockReturnValue({ process: {
            addressSpace: { validateRange: (at: number, n: number) =>
                at + n <= limit && !(mode === "guard page" && at < esp && at + n > esp - 0x1000) },
            dispatcher: { getThunkMemoryRegions: () => ({ sehStackTop: mode === "no scratch" ? 0 : scratchTop }) },
        } } as never);
        try {
            mem = new Uint8Array(machine.memory.buffer, 0, limit);
            const cpu = machine.newCpu(), { GPR, PREEMPT_AT } = machine.abi.cpu;
            const regs = new Uint32Array(mem.buffer, cpu + GPR, 8);
            const published: number[][] = [];
            const exports: Record<string, ThunkImplementation> = {};
            registerVc9SetjmpExports(exports, { process: { v86: { cpu: {
                ...mockCpu, reg32: regs, registerTransientCode: (start: number, end: number) => published.push([start, end]),
            } } } as any });
            segment_offsets[4] = teb;
            Mem.writeUint32(teb, target);
            regs[4] = target - 0x40;
            Mem.writeUint32(regs[4], 0x123456);
            exports._setjmp3(null as any, mem, [buf, 0]);
            // Two unwind-map entries set then increment a marker through the frame's EBP.
            Mem.writeUint32(teb, frame);
            new Uint32Array(mem.buffer, frame, 4).set([target, 0, info, 1]);
            new Uint32Array(mem.buffer, info, 3).set([0x19930520, 2, map]);
            new Uint32Array(mem.buffer, map, 4).set([0xffffffff, ctorExit + 16, 0, ctorExit]);
            mem.set([0xc7, 0x45, 4, 40, 0, 0, 0, 0xc3], ctorExit);
            mem.set([0xff, 0x45, 4, 0xc3], ctorExit + 16);
            regs[4] = esp;
            Mem.writeUint32(esp, machine.stopAddress);
            Mem.writeUint32(esp + 4, buf);
            const caller = mem.slice(esp, frame);
            const dead = mem.slice(esp - 0x100, esp);
            const result = exports.__CxxLongjmpUnwind({ esp } as any, mem, [buf]);
            expect(mem.slice(esp, frame)).toEqual(caller);
            if (mode !== "run") {
                expect(result).toBe(0);
                expect(published).toEqual([]);
                expect(regs[4]).toBe(esp);
                expect(Mem.readUint32(teb)).toBe(frame);
                expect(mem.slice(esp - 0x100, esp)).toEqual(dead);
                return;
            }
            expect(result).toEqual({ value: 0, skipStackCheck: true });
            expect(Mem.readUint32(teb)).toBe(target);
            const entry = Mem.readUint32(regs[4])!;
            expect(published).toEqual([[entry, entry + 37]]);
            expect(entry + 37).toBeLessThanOrEqual(esp);
            regs[4] += 4; // cdecl thunk RET
            new DataView(mem.buffer).setUint32(cpu + PREEMPT_AT, 1000, true);
            expect(machine.run(cpu, entry)).toBe(machine.stopAddress);
            expect(Mem.readUint32(frame + 16)).toBe(41);
            expect(regs[4]).toBe(esp + 4);
            expect(mem.slice(esp, frame)).toEqual(caller);
            exports.longjmp(null as any, mem, [buf, 1]);
            expect(regs[4]).toBe(target - 0x40 + 4); // past the return address of the _setjmp3 call
            expect(instruction_pointer[0]).toBe(0x123456);
        } finally {
            system.mockRestore();
            machine.dispose();
        }
    });
});
