import { describe, expect, test } from "bun:test";
import { parsePeExports } from "@bottleship/formats/pe";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { Win64Machine } from "../../src/worker/wwt/win64/machine";
import { installWin64Modules } from "../../src/worker/wwt/win64/modules";
import { parsePe64 } from "../../src/worker/wwt/win64/pe64";
import { DATA, DIR, OPT, fixture } from "./fixtures/amd64-pe";

const compiler = await WwtCompiler.fromBytes(await Bun.file("public/wwt-provider/wwt_abi11.wasm").arrayBuffer(), "fast");
const path = "C:\\Тест\\Demo.exe";
const base = 0x400000n;

function harness() {
    const { file, u16, u32, u64 } = fixture();
    u64(OPT + 72, 0x100000n);
    // An EXE can export local code as well as importing HLE modules.
    u32(DIR, 0x3100);
    u32(DIR + 4, 0x80);
    u32(DATA + 0x10c, 0x3160);
    u32(DATA + 0x110, 77);
    u32(DATA + 0x114, 2);
    u32(DATA + 0x118, 1);
    u32(DATA + 0x11c, 0x3130);
    u32(DATA + 0x120, 0x3138);
    u32(DATA + 0x124, 0x313c);
    u32(DATA + 0x130, 0x1010);
    u32(DATA + 0x134, 0x3060);
    u32(DATA + 0x138, 0x3150);
    u16(DATA + 0x13c, 0);
    file.set(new TextEncoder().encode("Entry\0"), DATA + 0x150);
    file.set(new TextEncoder().encode("demo.exe\0"), DATA + 0x160);

    const machine = new Win64Machine(compiler, { guestMiB: 8, nativeMiB: 8, memory64: false });
    const { imports, memory, call } = machine;
    const create = imports.define("d3d11.dll", "D3D11CreateDevice", () => 0);
    const ordinal = imports.define("D3D11.dll", 0xf00d, () => 42);
    const dynamic = imports.define("user32.dll", "GetMessageW", () => 17);
    imports.define("user32.dll", "DispatchMessageW", () => 0);
    const modules = installWin64Modules(machine, file, path);
    machine.load(file, base);
    const stackTop = call.rsp;
    const text = memory.allocate(4096), output = text + 512n;
    function string(value: string, wide = false) {
        const bytes = Buffer.from(value + "\0", wide ? "utf16le" : "ascii");
        memory.bytes(text, bytes.length).set(bytes);
        return text;
    }
    function kernel(name: string, ...args: bigint[]) {
        call.enter(machine.stop, stackTop, args);
        expect(imports.dispatch(call, imports.resolve("kernel32.dll", name)!)).toBe(machine.stop);
        call.setReg(4, stackTop);
        return call.reg(0);
    }
    const lastError = () => memory.u32(call.teb + 0x68n);
    return { machine, modules, memory, string, output, kernel, create, ordinal, dynamic, lastError };
}

describe("Win64 module lifetime", () => {
    test("static imports, PE32+ export directory and GetProcAddress agree on full IAT addresses", () => {
        const h = harness();
        const { string, kernel, memory } = h;
        const iat = h.machine.invoke();
        expect(iat).toBe(base + 0x3060n);
        const dll = kernel("GetModuleHandleW", string("D3d11", true));
        expect(dll).not.toBe(0n);
        expect(dll % 65536n).toBe(0n);
        expect(kernel("LoadLibraryA", string("C:\\Windows\\System32\\D3D11.DLL"))).toBe(dll);
        expect(kernel("FreeLibrary", dll)).toBe(1n);
        expect(kernel("GetModuleHandleA", string("d3d11.dll"))).toBe(dll);
        expect(h.modules.snapshot()[0].refs).toBe(1);
        expect(kernel("GetProcAddress", dll, string("D3D11CreateDevice"))).toBe(h.create);
        expect(kernel("GetProcAddress", dll, 0xf00dn)).toBe(h.ordinal);
        expect(memory.u64(iat)).toBe(h.create);
        expect(memory.u64(iat + 8n)).toBe(h.ordinal);
        const bytes = memory.bytes(dll, h.modules.snapshot()[0].metadataSize);
        const headers = parsePe64(bytes);
        expect(headers.preferredBase).toBe(dll);
        expect(headers.isDll).toBe(true);
        const exports = parsePeExports(bytes);
        expect(exports.dllName).toBe("d3d11.dll");
        expect(exports.ordinals.get(0xf00d)).toBeNull();
        expect(exports.ordinals.get(1)).toBe("D3D11CreateDevice");
        expect(dll + BigInt(exports.addresses.get("D3D11CreateDevice")!)).toBe(h.create);
        expect(kernel("GetProcAddress", dll, 1n)).toBe(h.create);
        expect(kernel("GetProcAddress", dll, string("d3d11createdevice"))).toBe(0n);
        expect(h.lastError()).toBe(127);
        expect(kernel("GetProcAddress", dll, 0x1_0000_f00dn)).toBe(0n);
        expect(h.lastError()).toBe(998);
    });

    test("dynamic loads share a handle, lookups do not retain, final unload invalidates and reuses metadata", () => {
        const h = harness();
        const { kernel, string, memory } = h;
        expect(kernel("GetModuleHandleA", string("USER32"))).toBe(0n);
        expect(h.lastError()).toBe(126);
        expect(kernel("LoadLibraryA", string("user32."))).toBe(0n);
        expect(kernel("LoadLibraryW", string("missing", true))).toBe(0n);
        const user = kernel("LoadLibraryW", string("user32", true));
        expect(user).not.toBe(0n);
        expect(kernel("GetModuleHandleA", string("USER32.DLL"))).toBe(user);
        expect(kernel("LoadLibraryA", string("User32"))).toBe(user);
        expect(kernel("GetProcAddress", user, string("GetMessageW"))).toBe(h.dynamic);
        const metadata = memory.bytes(user, h.modules.snapshot()[0].metadataSize);
        expect([...parsePeExports(metadata).names]).toEqual(["DispatchMessageW", "GetMessageW"]);
        expect(kernel("FreeLibrary", user)).toBe(1n);
        expect(kernel("GetModuleHandleW", string("user32.dll", true))).toBe(user);
        expect(kernel("FreeLibrary", user)).toBe(1n);
        expect(kernel("GetModuleHandleA", string("user32"))).toBe(0n);
        expect(kernel("GetProcAddress", user, string("GetMessageW"))).toBe(0n);
        expect(kernel("FreeLibrary", user)).toBe(0n);
        expect(h.lastError()).toBe(6);
        expect(memory.u32(user)).toBe(0);
        expect(kernel("LoadLibraryA", string("USER32.dll"))).toBe(user);
        expect(memory.u32(user)).toBe(0x5a4d);
        expect(kernel("GetProcAddress", user, string("GetMessageW"))).toBe(h.dynamic);
    });

    test("main executable lookup uses the relocated base, including named and ordinal-only exports", () => {
        const { kernel, string, lastError } = harness();
        expect(kernel("GetModuleHandleW", 0n)).toBe(base);
        expect(kernel("GetModuleHandleA", string("DEMO.EXE"))).toBe(base);
        expect(kernel("GetModuleHandleW", string(path, true))).toBe(base);
        expect(kernel("GetProcAddress", base, string("Entry"))).toBe(base + 0x1010n);
        expect(kernel("GetProcAddress", base, 77n)).toBe(base + 0x1010n);
        expect(kernel("GetProcAddress", base, 78n)).toBe(base + 0x3060n);
        expect(kernel("GetProcAddress", base, 79n)).toBe(0n);
        expect(lastError()).toBe(127);
        expect(kernel("GetModuleHandleA", string("kernel32.dll"))).not.toBe(0n);
    });

    test("file names preserve UTF-16, count ANSI bytes, and terminate at capacity", () => {
        const { kernel, memory, string, output, lastError } = harness();
        expect(kernel("GetModuleFileNameW", 0n, output, 128n)).toBe(BigInt(path.length));
        expect(Buffer.from(memory.bytes(output, (path.length + 1) * 2)).toString("utf16le")).toBe(path + "\0");
        const dll = kernel("GetModuleHandleA", string("D3D11"));
        const filename = "C:\\Windows\\System32\\d3d11.dll";
        expect(kernel("GetModuleFileNameA", dll, output, 128n)).toBe(BigInt(filename.length));
        expect(Buffer.from(memory.bytes(output, filename.length + 1)).toString("ascii")).toBe(filename + "\0");
        memory.bytes(output, 16).fill(0xab);
        expect(kernel("GetModuleFileNameW", base, output, 4n)).toBe(4n);
        expect(lastError()).toBe(122);
        expect(Buffer.from(memory.bytes(output, 8)).toString("utf16le")).toBe("C:\\\0");
        expect(memory.view(output + 8n, 1).getUint8(0)).toBe(0xab);
        expect(kernel("GetModuleFileNameA", dll, 0n, 0n)).toBe(0n);
        expect(lastError()).toBe(122);
    });
});
