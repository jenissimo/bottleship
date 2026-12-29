import { describe, expect, spyOn, test } from "bun:test";
import { WWT_SLICE_MS } from "../../src/worker/wwt/wall-clock";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { hasMemory64, Win64Machine } from "../../src/worker/wwt/win64/machine";
import { WRITE } from "../../src/worker/wwt/win64/memory";
import { BASE, DIR, OPT, TEXT, fixture } from "./fixtures/amd64-pe";

const compiler = await WwtCompiler.fromBytes(await Bun.file("public/wwt-provider/wwt_abi11.wasm").arrayBuffer(), "fast");
const low = 0x400000n;
function program(bytes?: number[]) {
    const f = fixture();
    f.u64(OPT + 72, 0x100000n);
    if (bytes) {
        f.u64(OPT + 24, low);
        f.u64(DIR + 40, 0n);
        f.file.set(bytes, TEXT + 0x10);
    }
    return f.file;
}

for (const memory64 of hasMemory64() ? [false, true] : [false]) {
    describe(`Win64 WWT with memory${memory64 ? 64 : 32}`, () => {
        function machine() {
            const m = new Win64Machine(compiler, { guestMiB: 8, nativeMiB: 8, memory64 });
            m.imports.define("d3d11.dll", 0xf00d, () => 1);
            return m;
        }

        test("SSE3 duplication resumes WWT with live flags, XMM8 and aliasing intact", () => {
            const m = machine();
            m.imports.define("d3d11.dll", "D3D11CreateDevice", () => 0);
            m.load(program([
                0x66, 0x48, 0x0f, 0x6e, 0xc9, // movq xmm1,rcx
                0x31, 0xc0, 0x39, 0xc0,
                0xf2, 0x44, 0x0f, 0x12, 0xc1, // movddup xmm8,xmm1
                0x75, 0x0a,
                0xf3, 0x45, 0x0f, 0x16, 0xc0, // movshdup xmm8,xmm8
                0x66, 0x4c, 0x0f, 0x7e, 0xc0, 0xc3,
            ]));
            expect(m.invoke([0x7fc0_abcd_ffeeddccn])).toBe(0x7fc0_abcd_7fc0_abcdn);
            expect(m.call.vectorView(8).getBigUint64(8, true)).toBe(0x7fc0_abcd_7fc0_abcdn);
            expect(m.stats.sse3).toBe(2);
        });

        test("SSE3 reads exactly eight bytes at a page end and computes RIP-relative addresses", () => {
            const m = machine();
            m.imports.define("d3d11.dll", "D3D11CreateDevice", () => 0);
            const p = m.memory.allocate(4096) + 4088n;
            m.memory.set64(p, 0xf0f1f2f3f4f5f6f7n);
            m.load(program([
                0xf2, 0x0f, 0x12, 0x01,
                0xf3, 0x0f, 0x12, 0x15, 0xe4, 0x20, 0, 0, // movsldup xmm2,[rip+0x20e4]
                0x66, 0x48, 0x0f, 0x7e, 0xc0, 0xc3,
            ]));
            m.memory.set64(low + 0x3100n, 0x11223344_55667788n);
            expect(m.invoke([p])).toBe(0xf0f1f2f3f4f5f6f7n);
            expect(m.call.vectorView(2).getBigUint64(0, true)).toBe(0x55667788_55667788n);
        });

        test("the time stamp counter moves with every read", () => {
            const m = machine();
            m.imports.define("d3d11.dll", "D3D11CreateDevice", () => 0);
            m.load(program([
                0x0f, 0x31, 0x48, 0xc1, 0xe2, 0x20, 0x48, 0x09, 0xd0, // rdtsc ; shl rdx,32 ; or rax,rdx
                0x48, 0x89, 0xc1, // mov rcx,rax
                0x0f, 0x31, 0x48, 0xc1, 0xe2, 0x20, 0x48, 0x09, 0xd0,
                0x48, 0x29, 0xc8, 0xc3, // sub rax,rcx
            ]));
            expect(m.invoke([])).toBeGreaterThan(0n);
        });

        test("a parked Win64 import resumes after CALL with its return register and caller stack intact", () => {
            const m = machine();
            const top = m.imports.define("D3D11.dll", "D3D11CreateDevice", () => {
                m.suspend({ kind: "sleep", milliseconds: 16 });
                return 41;
            });
            m.load(program([0x48, 0x83, 0xec, 0x28, 0xff, 0x15, 0x46, 0x20, 0, 0,
                0x48, 0x83, 0xc4, 0x28, 0xff, 0xc0, 0xc3]));
            expect(m.memory.u64(low + 0x3060n)).toBe(top);
            const stack = m.call.rsp;
            expect(m.runSlice()).toEqual({ kind: "sleep", milliseconds: 16 });
            expect(m.resumeAddress).toBe(low + 0x101an);
            expect(m.call.rsp).toBe(stack - 80n);
            expect(m.runSlice()).toEqual({ kind: "exit", exitCode: 42 });
            expect(m.stats.hostCalls).toBe(1);
            expect(() => m.runSlice()).toThrow(/not ready/);
        });

        test("an HLE fault reports the import and observed guest return PC without changing RSP", () => {
            const m = machine();
            const thunk = m.imports.define("D3D11.dll", "D3D11CreateDevice", () => { throw new Error("failed call"); });
            m.load(program([0x48, 0x83, 0xec, 0x28, 0xff, 0x15, 0x46, 0x20, 0, 0,
                0x48, 0x83, 0xc4, 0x28, 0xc3]));
            expect(() => m.runSlice()).toThrow("failed call");
            const rsp = m.call.rsp;
            expect(m.faultStack()?.frames).toEqual([{ rip: thunk, rsp }, { rip: low + 0x101an, rsp: rsp + 8n }]);
            expect(m.call.rsp).toBe(rsp);
        });

        test("a parked nested import returns to its callback before the original caller", () => {
            const m = new Win64Machine(compiler, { guestMiB: 8, nativeMiB: 8, memory64 });
            m.imports.define("d3d11.dll", 0xf00d, call => {
                expect(call.rsp & 15n).toBe(8n);
                m.suspend({ kind: "sleep", milliseconds: 0 });
                return call.arg(0) + 1n;
            });
            m.imports.define("d3d11.dll", "D3D11CreateDevice", () => ({
                address: low + 0x1060n, args: [40n], complete: value => value + 1n,
            }));
            const bytes = program([0xff, 0x25, 0x4a, 0x20, 0, 0]);
            bytes.set([0x48, 0x83, 0xec, 0x28, 0xff, 0x15, 0xfe, 0x1f, 0, 0,
                0x48, 0x83, 0xc4, 0x28, 0xc3], TEXT + 0x60);
            m.load(bytes);
            expect(m.runSlice()).toEqual({ kind: "sleep", milliseconds: 0 });
            expect(m.resumeAddress).toBe(low + 0x106an);
            expect(m.runSlice()).toEqual({ kind: "exit", exitCode: 42 });
            expect(m.stats.hostCalls).toBe(3);
        });

        test("the Fast ticker interrupts a pure CPU loop and resumes each increment exactly once", async () => {
            const m = machine();
            m.imports.define("d3d11.dll", "D3D11CreateDevice", () => 0);
            m.load(program([0xb9, 0, 0, 0, 1, 0x31, 0xc0, 0xff, 0xc0, 0xff, 0xc9, 0x75, 0xfa, 0xc3]));
            await m.initClock();
            try {
                let preemptions = 0, next = m.runSlice(undefined, 1);
                while (next.kind === "preempt" && ++preemptions <= 4096) {
                    expect(m.call.reg(0) + m.call.reg(1)).toBe(0x1000000n);
                    next = m.runSlice();
                }
                expect(preemptions).toBeGreaterThan(0);
                expect(m.stats.polls).toBe(preemptions);
                expect(next).toEqual({ kind: "exit", exitCode: 0x1000000 });
            } finally {
                m.wallClock!.dispose();
            }
        });

        test("epoch rotation defers entry and a long import resumes after the call", async () => {
            const m = machine();
            m.imports.define("d3d11.dll", "D3D11CreateDevice", () => {
                const clock = m.wallClock!;
                clock.publish(performance.now() + WWT_SLICE_MS * 10);
                return 41;
            });
            m.load(program([0x48, 0x83, 0xec, 0x28, 0xff, 0x15, 0x46, 0x20, 0, 0,
                0x48, 0x83, 0xc4, 0x28, 0xff, 0xc0, 0xc3]));
            await m.initClock();
            const clock = m.wallClock!;
            try {
                clock.reset();
                expect(m.runSlice()).toEqual({ kind: "preempt" });
                expect(m.stats.hostCalls).toBe(0);
                for (let i = 0; i < 500 && clock.arm(1) === undefined; ++i) await Bun.sleep(1);
                const arm = spyOn(clock, "arm");
                expect(m.runSlice()).toEqual({ kind: "preempt" });
                expect(arm).toHaveBeenCalledWith(WWT_SLICE_MS);
                expect(m.resumeAddress).toBe(low + 0x101an);
                expect(m.runSlice()).toEqual({ kind: "exit", exitCode: 42 });
                expect(m.stats.hostCalls).toBe(1);
            } finally {
                clock.dispose();
            }
        });

        test("each WWT register block has private GS, caller stack, return state and deadline", async () => {
            const m = machine();
            m.imports.define("d3d11.dll", "D3D11CreateDevice", () => {
                m.suspend({ kind: "sleep", milliseconds: 2 });
                return 5;
            });
            const bytes = program([0x48, 0x83, 0xec, 0x28, 0xff, 0x15, 0x46, 0x20, 0, 0,
                0x48, 0x83, 0xc4, 0x28, 0xc3]);
            bytes.set([0x65, 0x8b, 0x04, 0x25, 0x48, 0, 0, 0, 0x01, 0xc8, 0xc3], TEXT + 0x60);
            m.load(bytes);
            const parent = m.activeContext;
            await m.initClock();
            const clock = m.wallClock!;
            const deadline = (cpu: number) =>
                new DataView(m.memory.wasm.buffer, cpu + compiler.abi.cpu.PREEMPT_AT, 4).getUint32(0, true);
            try {
                spyOn(clock, "arm").mockReturnValueOnce(0x80000001).mockReturnValueOnce(0x80000002)
                    .mockReturnValueOnce(0x80000003);
                expect(m.runSlice()).toEqual({ kind: "sleep", milliseconds: 2 });
                const child = m.createThread(24, low + 0x1060n, 18n, 0, false);
                expect(child.call.teb).not.toBe(parent.call.teb);
                expect(m.runSlice(child)).toEqual({ kind: "thread-exit", exitCode: 42 });
                expect(deadline(parent.call.cpu)).toBe(0x80000001);
                expect(deadline(child.call.cpu)).toBe(0x80000002);
                expect(m.runSlice(parent)).toEqual({ kind: "exit", exitCode: 5 });
                expect(deadline(parent.call.cpu)).toBe(0x80000003);
                m.releaseThread(child);
                expect(m.memory.valid(child.stack, 1)).toBe(false);
            } finally {
                clock.dispose();
            }
        });

        test("relocates a movabs and protects HLE reads and writes", () => {
            const m = machine();
            m.imports.define("D3D11.DLL", "D3D11CreateDevice", () => 0);
            expect(m.load(program(), low)).toBe(low + 0x1010n);
            expect(m.invoke()).toBe(low + 0x3060n);
            expect(m.memory.valid(low + 0x1010n, 1, WRITE)).toBe(false);
            expect(m.memory.valid(BASE + 0x1010n, 1)).toBe(false);
            expect(() => m.memory.set64(low + 0x3fffn, 1n)).toThrow();
            expect(() => m.memory.u64(BigInt(m.memory.limit))).toThrow();
            expect(() => m.memory.u64(0n)).toThrow();
        });

        test("on-demand translation requires an executable page and reuses its table slot", () => {
            const m = machine();
            m.imports.define("d3d11.dll", "D3D11CreateDevice", () => 0);
            const bytes = program([0xc3]);
            bytes.set([0xb8, 42, 0, 0, 0, 0xc3], TEXT + 0x60);
            m.load(bytes);
            const pc = low + 0x1060n;
            expect(m.invoke([], pc)).toBe(42n);
            expect(m.stats.misses).toBe(1);
            expect(m.invoke([], pc)).toBe(42n);
            expect(m.stats.misses).toBe(1);
            expect(() => m.invoke([], low + 0x3000n)).toThrow(/access violation/i);
            expect(() => m.invoke([], (1n << 64n) + pc)).toThrow(/access violation/i);
            expect(() => m.invoke(new Array(131072))).toThrow(/exceed the stack/);
        });

        test("rebases around existing HLE reservations", () => {
            const m = machine();
            m.imports.define("d3d11.dll", "D3D11CreateDevice", () => 0);
            expect(m.memory.allocate(65536)).toBe(0x10000n);
            const f = fixture();
            f.u64(OPT + 72, 0x100000n);
            f.u64(OPT + 24, 0x10000n);
            f.u64(TEXT + 0x12, 0x13060n);
            expect(() => m.load(f.file, 0x10000n)).toThrow(/unavailable/i);
            expect(m.load(f.file)).toBe(0x21010n);
            expect(m.invoke()).toBe(0x23060n);
        });

        test("scheduled TLS attach may park in an import before the first instruction of main", async () => {
            const m = machine();
            let attached = 0;
            m.imports.define("d3d11.dll", "D3D11CreateDevice", call => {
                expect(call.arg(0)).toBe(low);
                expect(call.arg(1)).toBe(1n);
                ++attached;
                m.suspendAsync(Promise.resolve(0));
            });
            const file = program([0xb8, 37, 0, 0, 0, 0xc3]);
            const v = new DataView(file.buffer, file.byteOffset);
            v.setUint32(DIR + 9 * 8, 0x3100, true);
            v.setUint32(DIR + 9 * 8 + 4, 40, true);
            for (const [i, rva] of [0x3140, 0x3144, 0x3148, 0x3150].entries()) {
                v.setBigUint64(0x500 + 8 * i, low + BigInt(rva), true);
            }
            v.setBigUint64(0x550, low + 0x1060n, true);
            file.set([0xff, 0x25, 0xfa, 0x1f, 0, 0], TEXT + 0x60); // jmp [IAT]
            m.load(file, undefined, "scheduled");
            expect(attached).toBe(0);
            const edge = m.runSlice();
            if (edge.kind !== "async") throw new Error(edge.kind);
            expect(await edge.work).toBe(0);
            m.call.setReg(0, 0n);
            expect(m.runSlice()).toEqual({ kind: "exit", exitCode: 37 });
            expect(m.call.frames).toHaveLength(0);
            expect(attached).toBe(1);
        });

        test("initializes a static TLS template before calling its process attach callback", () => {
            const m = machine();
            m.imports.define("d3d11.dll", "D3D11CreateDevice", () => 0);
            const file = program([0x65, 0x48, 0x8b, 0x04, 0x25, 0x58, 0, 0, 0, 0x48, 0x8b, 0, 0xc3]);
            const v = new DataView(file.buffer, file.byteOffset);
            v.setUint32(DIR + 9 * 8, 0x3100, true);
            v.setUint32(DIR + 9 * 8 + 4, 40, true);
            const tls = 0x500;
            for (const [i, rva] of [0x3140, 0x3144, 0x3148, 0x3150].entries()) {
                v.setBigUint64(tls + 8 * i, low + BigInt(rva), true);
            }
            v.setUint32(tls + 32, 4, true);
            v.setUint32(tls + 64, 0xabcdef01, true);
            v.setUint32(tls + 72, 0xffffffff, true);
            v.setBigUint64(tls + 80, low + 0x1060n, true);
            // mov [rcx + 0x314c], edx / ret
            file.set([0x89, 0x91, 0x4c, 0x31, 0, 0, 0xc3], TEXT + 0x60);
            m.load(file);
            expect(m.memory.u32(low + 0x3148n)).toBe(0);
            expect(m.memory.u32(low + 0x314cn)).toBe(1);
            expect(m.memory.u64(m.invoke())).toBe(0xabcdef01n);
            const other = m.memory.allocate(32);
            const child = m.createThread(24, low + 0x1010n, 0n, 0, false);
            const slot = m.memory.u64(child.call.teb + 0x58n);
            const block = m.memory.u64(slot);
            expect(m.memory.u64(block)).toBe(0xabcdef01n);
            m.memory.set64(slot, other);
            m.releaseThread(child);
            expect(m.memory.valid(block, 8)).toBe(false);
            expect(m.memory.valid(other, 32)).toBe(true);
        });

        test("tail call to an imported Win64 function with a real fifth and sixth argument", () => {
            const m = machine();
            const args = [0x1_0000_0001n, 2n, 3n, 0x7fff_1234_1234n, 0x1_2345_6789n, 0xffff_ffff_ffff_ffffn];
            const result = 0x1234_5678_9abc_def0n;
            m.imports.define("D3D11.dll", "D3D11CreateDevice", call => {
                expect(call.rsp % 16n).toBe(8n);
                expect(call.memory.u64(call.rsp)).toBe(m.stop);
                for (let i = 0; i < 4; ++i) call.memory.set64(call.rsp + BigInt(8 + 8 * i), 0n);
                expect(args.map((_, i) => call.arg(i))).toEqual(args);
                return result;
            });
            // jmp qword ptr [rip + (0x3060 - 0x1016)]
            m.load(program([0xff, 0x25, 0x4a, 0x20, 0, 0]));
            expect(m.invoke(args)).toBe(result);
            expect(m.stats.hostCalls).toBe(1);
        });

        test("GS points to the TEB and the PEB points to the relocated image", () => {
            const m = machine();
            m.imports.define("D3D11.dll", "D3D11CreateDevice", () => 0);
            m.load(program([0x65, 0x48, 0x8b, 0x04, 0x25, 0x60, 0, 0, 0, 0x48, 0x8b, 0x40, 0x10, 0xc3]));
            expect(m.invoke()).toBe(low);
        });

        test("XMM arguments use the original parameter position and FP results use XMM0", () => {
            const m = machine();
            m.imports.define("D3D11.dll", "D3D11CreateDevice", call => {
                expect(call.f64(1)).toBe(-2.5);
                expect(call.f32(2)).toBe(1.25);
                call.returnFloat(3.5, true);
            });
            // movq xmm1,rdx / movd xmm2,r8d / jmp [rip+disp32]
            m.load(program([0x66, 0x48, 0x0f, 0x6e, 0xca, 0x66, 0x41, 0x0f, 0x6e, 0xd0,
                0xff, 0x25, 0x40, 0x20, 0, 0]));
            m.invoke([0n, 0xc004000000000000n, 0x3fa00000n]);
            expect(m.call.f64(0)).toBe(3.5);
        });
    });
}
