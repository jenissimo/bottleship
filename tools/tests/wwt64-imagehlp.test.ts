import { describe, expect, test } from "bun:test";
import { Win64Call, Win64Imports } from "../../src/worker/wwt/win64/abi";
import { installWin64Imagehlp } from "../../src/worker/wwt/win64/imagehlp";
import type { Win64Machine } from "../../src/worker/wwt/win64/machine";
import { Win64Memory } from "../../src/worker/wwt/win64/memory";
import { installWin64Modules, readString } from "../../src/worker/wwt/win64/modules";
import { mapPe64 } from "../../src/worker/wwt/win64/pe64";
import { DATA, DIR, PE, TABLE, fixture } from "./fixtures/amd64-pe";

const base = 0x400000n, process = -1n, stop = 0xf0000001n;
const path = "C:\\Games\\Demo.exe";
const pc = base + 0x1014n, entry = base + 0x30e0n;
const symbols = ["EnumerateLoadedModules64", "SymInitialize", "SymFunctionTableAccess64", "SymGetModuleBase64",
    "SymGetModuleInfo64", "SymGetLineFromAddr64", "SymGetSymFromAddr64", "StackWalk64", "SymCleanup"];

function harness() {
    const { file, u16, u32 } = fixture();
    // One RUNTIME_FUNCTION using UWOP_ALLOC_SMALL for the 32-byte home area.
    u32(DIR + 24, 0x30e0);
    u32(DIR + 28, 12);
    u32(DATA + 0xe0, 0x1010);
    u32(DATA + 0xe4, 0x101b);
    u32(DATA + 0xe8, 0x3100);
    file.set([1, 4, 1, 0, 4, 0x32], DATA + 0x100);
    u32(PE + 8, 0x12345678);
    u32(PE + 12, 0x700);
    u32(PE + 16, 4);
    const str = (offset: number, text: string) => file.set(new TextEncoder().encode(text), offset);
    str(0x700, ".file");
    file[0x710] = 103;
    file[0x711] = 1;
    str(0x712, "module.c");
    str(0x724, "Function");
    u32(0x72c, 0x10);
    u16(0x730, 1);
    u16(0x732, 0x20);
    file[0x734] = 2;
    file[0x735] = 1;
    u32(0x73a, 11);
    u32(0x748, 4);
    u32(TABLE + 28, 0x750);
    u16(TABLE + 34, 2);
    u32(0x750, 2);
    u32(0x756, 0x1012);
    u16(0x75a, 42);
    const m = new Win64Memory(new WebAssembly.Memory({ initial: 129 }), 128 << 16);
    const imports = new Win64Imports(m);
    const call = new Win64Call(m, m.limit, {
        cpu64: { GPR: 0, GS_BASE: 128, SIZE: 512 }, cpu: { XMM: 160 },
    });
    const machine = { memory: m, imports, call, stop } as Win64Machine;
    const teb = m.allocate(65536), stack = m.allocate(65536), top = stack + 65536n;
    const out = teb + 0x1000n, frame = out + 0x800n, ctx = out + 0xa00n, rsp = stack + 0x8000n;
    call.setGs(teb);
    m.set64(teb + 8n, top);
    m.set64(teb + 16n, stack);
    m.set64(teb + 0x60n, teb + 0x200n);
    m.set64(teb + 0x210n, base);
    m.set64(frame, pc);
    for (const offset of [12n, 44n, 60n]) m.set32(frame + offset, 3);
    m.set64(frame + 48n, rsp);
    m.set64(ctx + 152n, rsp);
    m.set64(ctx + 248n, pc);
    m.set64(rsp + 32n, base + 0x1000n);
    m.set64(rsp + 40n, stop);
    const thunk = imports.define("d3d11.dll", "D3D11CreateDevice", () => 0);
    imports.define("d3d11.dll", 0xf00d, () => 1);
    installWin64Imagehlp(machine, file, path, () => modules.loaded());
    const modules = installWin64Modules(machine, file, path);
    m.writeGuestCode(mapPe64(file, { baseAddress: base, resolveImport: imports.resolve }));
    function start(name: string, ...args: bigint[]) {
        call.enter(stop, top, args);
        return imports.dispatch(call, imports.resolve("imagehlp.dll", name)!);
    }
    function invoke(name: string, ...args: bigint[]) {
        expect(start(name, ...args)).toBe(stop);
        return call.reg(0);
    }
    function resume(result: bigint) {
        const ret = m.u64(call.rsp);
        call.setReg(0, result);
        call.setReg(4, call.rsp + 8n);
        return imports.dispatch(call, ret);
    }
    return { m, call, imports, modules, out, frame, ctx, rsp, thunk, start, invoke, resume,
        error: () => m.u32(teb + 0x68n) };
}

describe("Win64 ImageHlp", () => {
    test("publishes the x64 APIs and reports actual loaded image bases and export addresses", () => {
        const { imports, invoke, m, out, error, thunk, modules } = harness();
        for (const name of symbols) for (const dll of ["imagehlp.dll", "dbghelp.dll"]) {
            expect(imports.resolve(dll, name)).toBeDefined();
        }
        expect(invoke("SymGetModuleBase64", process, pc)).toBe(0n);
        expect(error()).toBe(6);
        expect(invoke("SymInitialize", process, 0n, 1n)).toBe(1n);
        expect(invoke("SymGetModuleBase64", process, pc)).toBe(base);
        const dll = modules.loaded().find(mod => mod.name === "d3d11.dll")!;
        expect(invoke("SymGetModuleBase64", process, thunk)).toBe(dll.handle);
        expect(invoke("SymGetModuleBase64", process, dll.symbols.get(0xf00d)!)).toBe(dll.handle);
        m.set32(out, 1680);
        expect(invoke("SymGetModuleInfo64", process, pc, out)).toBe(1n);
        expect(m.u64(out + 8n)).toBe(base);
        expect(m.u32(out + 20n)).toBe(0x12345678);
        expect(m.u32(out + 32n)).toBe(1);
        expect(readString(m, out + 36n, false)).toBe("Demo");
        expect(readString(m, out + 68n, false)).toBe(path);
        expect(m.u32(out + 1672n)).toBe(0x8664);
        m.set32(out, 32);
        m.set32(out + 24n, 128);
        expect(invoke("SymGetSymFromAddr64", process, thunk, 0n, out)).toBe(1n);
        expect(readString(m, out + 28n, false)).toBe("D3D11CreateDevice");
        expect(invoke("SymCleanup", process)).toBe(1n);
        expect(invoke("SymGetModuleBase64", process, pc)).toBe(0n);
    });

    test("uses COFF symbol and line records, preserving DWORD vs DWORD64 displacement sizes", () => {
        const { invoke, out, m } = harness();
        expect(invoke("SymInitialize", process, 0n, 1n)).toBe(1n);
        const displacement = out + 256n;
        m.set32(out, 32);
        m.set32(out + 24n, 9);
        expect(invoke("SymGetSymFromAddr64", process, pc, displacement, out)).toBe(1n);
        expect(m.u64(out + 8n)).toBe(base + 0x1010n);
        expect(m.u64(displacement)).toBe(4n);
        expect(readString(m, out + 28n, false)).toBe("Function");
        m.set32(out, 40);
        m.set64(displacement, 0xdeadbeef00000000n);
        expect(invoke("SymGetLineFromAddr64", process, pc, displacement, out)).toBe(1n);
        expect(readString(m, m.u64(out + 24n), false)).toBe("module.c");
        expect(m.u32(out + 16n)).toBe(42);
        expect(m.u64(out + 32n)).toBe(base + 0x1012n);
        expect(m.u64(displacement)).toBe(0xdeadbeef00000002n);
        expect(invoke("SymGetLineFromAddr64", process, base + 0x101bn, displacement, out)).toBe(0n);
        expect(invoke("SymGetSymFromAddr64", process, pc, 0n, 0n)).toBe(0n);
    });

    test("enumerates the relocated EXE and active DLLs through balanced guest callbacks", () => {
        const { m, start, resume, call } = harness();
        const paths: string[] = [];
        let at = start("EnumerateLoadedModules64", process, pc, 0x100000001n);
        const scratch = call.arg(0);
        expect(call.arg(1)).toBe(base);
        expect(call.arg(2)).toBe(0x5000n);
        while (at !== stop) {
            expect(at).toBe(pc);
            paths.push(readString(m, call.arg(0), false)!);
            expect(call.arg(3)).toBe(0x100000001n);
            at = resume(1n);
        }
        expect(paths).toEqual([path, "C:\\Windows\\System32\\kernel32.dll", "C:\\Windows\\System32\\d3d11.dll"]);
        expect(call.reg(0)).toBe(1n);
        expect(call.frames.length).toBe(0);
        expect(m.valid(scratch, 1)).toBeFalse();
        expect(start("EnumerateLoadedModules64", process, pc, 1n)).toBe(pc);
        expect(resume(0n)).toBe(stop);
    });

    test("unwinds the supplied CONTEXT using .pdata without disturbing live guest registers", () => {
        const { invoke, imports, frame, ctx, rsp, m } = harness();
        expect(invoke("SymInitialize", process, 0n, 1n)).toBe(1n);
        expect(invoke("SymFunctionTableAccess64", process, pc)).toBe(entry);
        const table = imports.resolve("dbghelp.dll", "SymFunctionTableAccess64")!;
        const module = imports.resolve("imagehlp.dll", "SymGetModuleBase64")!;
        const walk = () => invoke("StackWalk64", 0x8664n, process, -2n, frame, ctx, 0n, table, module, 0n);
        expect(walk()).toBe(1n);
        expect(m.u64(frame)).toBe(pc);
        expect(m.u64(frame + 16n)).toBe(base + 0x1000n);
        expect(m.u64(frame + 80n)).toBe(entry);
        expect(m.u64(ctx + 152n)).toBe(rsp + 40n);
        expect(walk()).toBe(1n);
        expect(m.u64(frame)).toBe(base + 0x1000n);
        expect(m.u64(frame + 16n)).toBe(0n);
        expect(walk()).toBe(0n);
    });

    test("runs caller-supplied table, module and memory callbacks and respects read failure", () => {
        const { start, resume, call, frame, ctx, rsp, m } = harness();
        const walk = () => start("StackWalk64", 0x8664n, process, -2n, frame, ctx, pc + 2n, pc + 1n, pc, 0n);
        expect(walk()).toBe(pc);
        expect(call.arg(1)).toBe(pc);
        expect(resume(base)).toBe(pc + 1n);
        expect(resume(entry)).toBe(pc + 2n);
        expect(call.arg(1)).toBe(rsp + 32n);
        expect(call.u32(3)).toBe(8);
        expect(resume(0n)).toBe(stop);
        expect(call.reg(0)).toBe(0n);
        expect(m.u64(ctx + 152n)).toBe(rsp);
        expect(walk()).toBe(pc);
        expect(resume(base)).toBe(pc + 1n);
        expect(resume(entry)).toBe(pc + 2n);
        m.set64(call.arg(2), base + 0x1002n);
        m.set32(call.arg(4), 8);
        expect(resume(1n)).toBe(stop);
        expect(m.u64(frame + 16n)).toBe(base + 0x1002n);
        expect(call.reg(0)).toBe(1n);
    });
});
