import { describe, expect, test } from "bun:test";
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
