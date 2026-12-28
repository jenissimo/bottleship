import type { System } from "../../core/system";
import { debugOutputRing } from "../../core/diagnostics/debug-output-ring";
import { EmulatorConfig, encodeAnsiString } from "../../core/emulator-config-manager";
import type { Win64Machine } from "./machine";
import { Win64Heap } from "./heap";
import { readString } from "./modules";
import type { Win64Handles } from "./handles";
import type { Win64Call, Win64Handler } from "./abi";
import { WRITE, EXECUTE, Win64AccessViolation } from "./memory";
import { expandWin64Message, MAX_MESSAGE_BYTES } from "./format-message";

function fail(c: Win64Call, code: number) {
    c.memory.set32(c.teb + 0x68n, code);
    return 0;
}

const messages: Readonly<Record<number, string>> = {
    0: "The operation completed successfully.", 1: "Incorrect function.",
    2: "The system cannot find the file specified.", 3: "The system cannot find the path specified.",
    5: "Access is denied.", 6: "The handle is invalid.", 8: "Not enough memory resources are available to process this command.",
    18: "There are no more files.", 32: "The process cannot access the file because it is being used by another process.",
    50: "The request is not supported.", 80: "The file exists.", 87: "The parameter is incorrect.",
    112: "There is not enough space on the disk.", 122: "The data area passed to a system call is too small.",
    126: "The specified module could not be found.", 127: "The specified procedure could not be found.",
    183: "Cannot create a file when that file already exists.", 259: "No more data is available.",
    10050: "A socket operation encountered a dead network.", 10051: "A socket operation was attempted to an unreachable network.",
    11001: "No such host is known.",
};

const ALLOCATE_BUFFER = 0x100, FROM_STRING = 0x400, FROM_HMODULE = 0x800, FROM_SYSTEM = 0x1000;

function formatMessage(c: Win64Call, wide: boolean, heap: Win64Heap) {
    const { memory } = c;
    const flags = c.u32(0), size = c.u32(5), unit = wide ? 2 : 1;
    let dst = c.arg(4);
    if (!dst) return fail(c, 87);
    try {
        if (flags & ALLOCATE_BUFFER) memory.set64(dst, 0n);
        let template: string | undefined;
        if (flags & FROM_STRING) {
            if (flags & (FROM_HMODULE | FROM_SYSTEM)) return fail(c, 87);
            template = readString(memory, c.arg(1), wide);
            if (template === undefined) return fail(c, 87);
        } else if (flags & FROM_SYSTEM) {
            template = messages[c.u32(2)];
            if (template === undefined) return fail(c, 317);
            if ((flags & 255) !== 255) template += "%n";
        } else return fail(c, flags & FROM_HMODULE ? 1813 : 87);

        const text = expandWin64Message(c, template, flags, wide);
        if (typeof text === "number") return fail(c, text);
        const data = encodeText(text + "\0", wide);
        if (data.length > MAX_MESSAGE_BYTES) return fail(c, 234);
        const count = data.length / unit;
        if (flags & ALLOCATE_BUFFER) {
            const ptr = heap.alloc(Math.max(data.length, size * unit));
            if (!ptr) return fail(c, 8);
            memory.set64(dst, ptr);
            dst = ptr;
        } else if (count > size) return fail(c, 122);
        memory.bytes(dst, data.length, WRITE).set(data);
        return count - 1;
    } catch (error) {
        if (error instanceof Win64AccessViolation) return fail(c, 998);
        throw error;
    }
}

export function encodeText(s: string, wide: boolean) {
    if (!wide) return encodeAnsiString(s, EmulatorConfig.getInstance().ansiCodePage);
    const bytes = new Uint8Array(s.length * 2);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < s.length; ++i) view.setUint16(i * 2, s.charCodeAt(i), true);
    return bytes;
}

export function installWin64Kernel(machine: Win64Machine, system: System, handles: Win64Handles) {
    const { memory, imports } = machine;
    const heap = new Win64Heap(machine);
    const kernel = (name: string, fn: Win64Handler) => imports.define("kernel32.dll", name, fn);
    const crt = (name: string, fn: Win64Handler) => imports.define("msvcrt.dll", name, fn);
    let filter = 0n;
    kernel("SetUnhandledExceptionFilter", c => {
        const prev = filter;
        filter = c.arg(0);
        return prev;
    });
    kernel("IsDebuggerPresent", () => 0);
    kernel("ReadProcessMemory", c => {
        const out = c.arg(4), count = Number(c.arg(3));
        if (out) memory.set64(out, 0n);
        if (c.arg(0) !== 0xffffffffffffffffn) return fail(c, 6);
        if (!memory.valid(c.arg(1), count) || !memory.valid(c.arg(2), count, WRITE)) return fail(c, 299);
        memory.bytes(c.arg(2), count, WRITE).set(memory.bytes(c.arg(1), count));
        if (out) memory.set64(out, BigInt(count));
        return 1;
    });
    for (const wide of [false, true]) {
        const suffix = wide ? "W" : "A";
        let command = 0n;
        kernel("GetCommandLine" + suffix, () => {
            if (!command) {
                const line = system.executableCommandLine ?? ('"' + system.executablePath + '"' +
                    (system.executableArgs ? " " + system.executableArgs : ""));
                const data = encodeText(line + "\0", wide);
                command = memory.allocate(data.length);
                memory.bytes(command, data.length, WRITE).set(data);
            }
            return command;
        });
        for (const which of ["Windows", "System"]) kernel("Get" + which + "Directory" + suffix, c => {
            const name = which === "Windows" ? "C:\\Windows" : "C:\\Windows\\System32";
            if (c.u32(1) <= name.length) return name.length + 1;
            const data = encodeText(name + "\0", wide);
            memory.bytes(c.arg(0), data.length, WRITE).set(data);
            return name.length;
        });
        kernel("GetVersionEx" + suffix, c => {
            const size = memory.u32(c.arg(0)), short = wide ? 276 : 148;
            if (size !== short && size !== short + 8) return fail(c, 87);
            const version = EmulatorConfig.getInstance().osVersion;
            memory.bytes(c.arg(0) + 4n, size - 4, WRITE).fill(0);
            const view = memory.view(c.arg(0), size, WRITE);
            [version.major, version.minor, version.build, version.platformId].forEach((v, i) => view.setUint32(4 + i * 4, v, true));
            if (size > short) view.setUint8(short + 6, 1);
            return 1;
        });
        kernel("OutputDebugString" + suffix, c => { debugOutputRing.push(readString(memory, c.arg(0), wide) ?? ""); });
        kernel("FormatMessage" + suffix, c => formatMessage(c, wide, heap));
        kernel("CreateProcess" + suffix, c => {
            const out = c.arg(9), startup = c.arg(8);
            if (!memory.valid(out, 24, WRITE) || !memory.valid(startup, 104) || memory.u32(startup) < 104) return fail(c, 87);
            const raw = readString(memory, c.arg(1), wide) ?? "";
            const first = /^\s*(?:"([^"]*)"|(\S+))\s*/.exec(raw);
            const file = readString(memory, c.arg(0), wide) || first?.[1] || first?.[2];
            if (!file) return fail(c, 87);
            const directory = readString(memory, c.arg(7), wide);
            if (!system.isSelfImage(file, directory)) return fail(c, 2);
            if (c.u32(5) & 4 || !system.requestReExec(raw.slice(first?.[0].length ?? 0))) return fail(c, 50);
            const child = { path: file, commandLine: raw };
            const process = handles.create("process", child), thread = handles.create("child-thread", child);
            memory.set64(out, BigInt(process));
            memory.set64(out + 8n, BigInt(thread));
            memory.set32(out + 16n, process);
            memory.set32(out + 20n, thread);
            return 1;
        });
    }

    kernel("RtlCaptureContext", c => {
        const ptr = c.arg(0), bytes = memory.bytes(ptr, 1232, WRITE);
        bytes.fill(0);
        const v = memory.view(ptr, bytes.length, WRITE);
        v.setUint32(48, 0x10000b, true);
        v.setUint32(52, c.mxcsr, true);
        [0x33, 0x2b, 0x2b, 0x53, 0x2b, 0x2b].forEach((s, i) => v.setUint16(56 + 2 * i, s, true));
        for (let i = 0; i < 16; ++i) {
            v.setBigUint64(120 + 8 * i, i === 4 ? c.rsp + 8n : c.reg(i), true);
            bytes.set(c.vector(i), 416 + 16 * i);
        }
        v.setBigUint64(248, memory.u64(c.rsp), true);
        v.setUint16(256, c.controlWord, true);
        v.setUint32(280, c.mxcsr, true);
    });
    imports.define("advapi32.dll", "SystemFunction036", c => {
        const out = memory.bytes(c.arg(0), c.u32(1), WRITE);
        for (let p = 0; p < out.length; p += 65536) {
            const chunk = out.subarray(p, p + 65536);
            chunk.set(crypto.getRandomValues(new Uint8Array(chunk.length)));
        }
        return 1;
    });
    for (const name of ["memcpy", "memmove"]) crt(name, c => {
        const n = Number(c.arg(2)), dst = c.arg(0);
        if (n) memory.bytes(dst, n, WRITE).set(memory.bytes(c.arg(1), n));
        return dst;
    });
    crt("memset", c => {
        const n = Number(c.arg(2)), dst = c.arg(0);
        if (n) memory.bytes(dst, n, WRITE).fill(c.u32(1));
        return dst;
    });
    crt("strlen", c => {
        let p = c.arg(0), length = 0;
        for (;;) {
            const page = memory.bytes(p, 4096 - Number(p & 4095n));
            const zero = page.indexOf(0);
            if (zero >= 0) return BigInt(length + zero);
            p += BigInt(page.length);
            length += page.length;
        }
    });

    // MinGW and MSVC use the same 256-byte AMD64 _JUMP_BUFFER.
    const nonvolatile = [3, 4, 5, 6, 7, 12, 13, 14, 15];
    crt("_setjmp", c => {
        const bytes = memory.bytes(c.arg(0), 256, WRITE), v = memory.view(c.arg(0), 256, WRITE);
        v.setBigUint64(0, c.arg(1), true);
        nonvolatile.forEach((r, i) => v.setBigUint64(8 + i * 8, r === 4 ? c.rsp + 8n : c.reg(r), true));
        v.setBigUint64(80, memory.u64(c.rsp), true);
        v.setUint32(88, c.mxcsr, true);
        v.setUint16(92, c.controlWord, true);
        for (let i = 6; i < 16; ++i) bytes.set(c.vector(i), i * 16);
        return 0;
    });
    crt("longjmp", c => {
        const bytes = memory.bytes(c.arg(0), 256), v = memory.view(c.arg(0), 256);
        const dest = v.getBigUint64(80, true), sp = v.getBigUint64(16, true);
        if (!memory.valid(dest, 1, EXECUTE) || sp > memory.u64(c.teb + 8n) || sp - 8n < memory.u64(c.teb + 16n)) {
            throw new Error("Invalid AMD64 jump buffer");
        }
        const value = c.u32(1) || 1;
        nonvolatile.forEach((r, i) => c.setReg(r, v.getBigUint64(8 + i * 8, true)));
        c.mxcsr = v.getUint32(88, true);
        c.controlWord = v.getUint16(92, true);
        for (let i = 6; i < 16; ++i) c.vector(i).set(bytes.subarray(i * 16, i * 16 + 16));
        while (c.frames.length && c.frames[c.frames.length - 1].rsp < sp) c.frames.pop();
        c.setReg(4, sp - 8n);
        memory.set64(sp - 8n, dest);
        return value;
    });
    return heap;
}
