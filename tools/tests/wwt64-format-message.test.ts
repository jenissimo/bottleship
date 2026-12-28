import { describe, expect, test } from "bun:test";
import type { System } from "../../src/worker/core/system";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { Win64Handles } from "../../src/worker/wwt/win64/handles";
import { encodeText, installWin64Kernel } from "../../src/worker/wwt/win64/kernel";
import { Win64Machine } from "../../src/worker/wwt/win64/machine";
import { PAGE, WRITE } from "../../src/worker/wwt/win64/memory";
import { readString } from "../../src/worker/wwt/win64/modules";
import { DIR, OPT, fixture } from "./fixtures/amd64-pe";

const compiler = await WwtCompiler.fromBytes(await Bun.file("public/wwt-provider/wwt_abi11.wasm").arrayBuffer(), "fast");
const ALLOCATE = 0x100n, IGNORE = 0x200n, STRING = 0x400n, SYSTEM = 0x1000n, ARRAY = 0x2000n;

function setup() {
    const machine = new Win64Machine(compiler, { memory64: false, guestMiB: 16, nativeMiB: 8 });
    const heap = installWin64Kernel(machine, {} as System, new Win64Handles());
    const { call, imports, memory } = machine;
    const f = fixture();
    f.u64(OPT + 24, 0x400000n);
    f.u64(OPT + 72, 0x100000n);
    f.u64(DIR + 40, 0n);
    imports.define("d3d11.dll", 0xf00d, () => 1);
    imports.define("d3d11.dll", "D3D11CreateDevice", () => 0);
    machine.load(f.file);
    const out = memory.allocate(PAGE);
    const api = (name: string, ...args: bigint[]) => {
        call.enter(0x401010n, memory.u64(call.teb + 8n), args);
        expect(imports.dispatch(call, imports.resolve("kernel32.dll", name)!)).toBe(0x401010n);
        return call.reg(0);
    };
    const str = (text: string, wide = false) => {
        const data = encodeText(text + "\0", wide);
        const ptr = memory.allocate(data.length);
        memory.bytes(ptr, data.length, WRITE).set(data);
        return ptr;
    };
    const slots = (...values: bigint[]) => {
        const ptr = memory.allocate(values.length * 8);
        values.forEach((v, i) => memory.set64(ptr + BigInt(i * 8), v));
        return ptr;
    };
    const format = (wide: boolean, text: string, args = 0n, flags = 0n, size = 128n, dst = out) =>
        api(wide ? "FormatMessageW" : "FormatMessageA", STRING | flags, str(text, wide), 0n, 0n, dst, size, args);
    return { memory, heap, out, api, str, slots, format, error: () => memory.u32(call.teb + 0x68n) };
}

describe("Win64 FormatMessage", () => {
    test("A addresses 8-byte array slots by number and applies Windows integer widths", () => {
        const { format, str, slots, memory, out } = setup();
        const args = slots(str("icon"), 0x123456780000002an, 0xffffffffn, str("wide", true));
        const expected = "0000002A icon -1 42 wide %\r\n";
        expect(format(false, "%2!08X! %1 %3!ld! %2!u! %4!ls! %%%n%0discard", args, ARRAY)).toBe(BigInt(expected.length));
        expect(readString(memory, out, false)).toBe(expected);
    });

    test("W dereferences va_list* once and keeps full pointer and integer values", () => {
        const { format, str, slots, memory, out } = setup();
        const args = slots(slots(str("окно", true), str("ANSI"), 0x123456789abcdef0n, 0x100000002n, 0x41n));
        const expected = "окно ANSI 123456789ABCDEF0 4294967298 A";
        expect(format(true, "%1 %2!hs! %3!p! %4!I64u! %5!c!", args)).toBe(BigInt(expected.length));
        expect(readString(memory, out, true)).toBe(expected);
    });

    test("starred width and precision follow the argument source's numbering", () => {
        const { format, str, slots, memory, out } = setup();
        const bill = str("Bill"), args = slots(4n, 2n, bill, str("Bob"), 6n, bill);
        const expected = "  Bi Bob   Bill";
        expect(format(false, "%1!*.*s! %4 %5!*s!", args, ARRAY)).toBe(BigInt(expected.length));
        expect(readString(memory, out, false)).toBe(expected);
        expect(format(false, "%1!*.*s! %3 %4!*s!", slots(args))).toBe(BigInt(expected.length));
        expect(readString(memory, out, false)).toBe(expected);
    });

    test("ignored inserts and plain text never dereference Arguments, hard breaks survive wrapping", () => {
        const { format, str, slots, memory, out } = setup();
        const ignored = "%1!d! %2\r\n";
        expect(format(true, "%1!d! %2%n", 1n, IGNORE)).toBe(BigInt(ignored.length));
        expect(readString(memory, out, true)).toBe(ignored);
        expect(format(false, "one\r\ntwo three%nfour", 1n, 7n)).toBe(21n);
        expect(readString(memory, out, false)).toBe("one\r\ntwo\r\nthree\r\nfour");
        expect(format(false, "one\r\ntwo three%nfour", 1n, 8n)).toBe(20n);
        expect(readString(memory, out, false)).toBe("one two\r\nthree\r\nfour");
        expect(format(true, "%1", slots(str("abc defghij", true)), ARRAY | 7n)).toBe(13n);
        expect(readString(memory, out, true)).toBe("abc defghij\r\n");
    });

    test("invalid inserts and addresses fail without a partial write or a 32-bit pointer alias", () => {
        const { format, str, slots, memory, out, error } = setup();
        memory.set32(out, 0xdeadbeef);
        const args = slots(7n);
        for (const spec of ["%1!f!", "%1!n!", "%1!d", "%1!!", "%1!I64d!"]) {
            expect(format(false, spec, args, ARRAY)).toBe(0n);
            expect(error()).toBe(87);
        }
        expect(format(false, "missing %1")).toBe(0n);
        expect(error()).toBe(87);
        expect(format(false, "%1", slots(str("alias") + 0x100000000n), ARRAY)).toBe(0n);
        expect(error()).toBe(998);
        expect(format(false, "%1!*s!", slots(0x7fffffffn, 0n), ARRAY)).toBe(0n);
        expect(error()).toBe(234);
        expect(memory.u32(out)).toBe(0xdeadbeef);
    });

    test("precision bounds a read at the end of a page and nSize includes the terminator", () => {
        const { format, memory, slots, out, error } = setup();
        const src = memory.allocate(PAGE) + BigInt(PAGE - 4);
        memory.bytes(src, 4, WRITE).set(encodeText("AB", true));
        const args = slots(src);
        memory.set32(out, 0xdeadbeef);
        expect(format(true, "%1!.2s!", args, ARRAY, 2n)).toBe(0n);
        expect(error()).toBe(122);
        expect(memory.u32(out)).toBe(0xdeadbeef);
        expect(format(true, "%1!.2s!", args, ARRAY, 3n)).toBe(2n);
        expect(readString(memory, out, true)).toBe("AB");
    });

    test("allocation is LocalFree-compatible and a bad output slot cannot leak a block", () => {
        const { format, api, memory, slots, heap, out, error } = setup();
        const args = slots(7n);
        const before = heap.snapshot().blocks;
        expect(format(true, "%1!d!", args, ARRAY | ALLOCATE, 32n, 1n)).toBe(0n);
        expect(error()).toBe(998);
        expect(heap.snapshot().blocks).toBe(before);
        expect(format(true, "%1!d!", args, ARRAY | ALLOCATE, 32n)).toBe(1n);
        const ptr = memory.u64(out);
        expect(readString(memory, ptr, true)).toBe("7");
        expect(api("LocalSize", ptr)).toBeGreaterThanOrEqual(64n);
        expect(api("LocalFree", ptr)).toBe(0n);
        expect(heap.snapshot().blocks).toBe(before);
        expect(format(true, "%1", 0n, ALLOCATE)).toBe(0n);
        expect(memory.u64(out)).toBe(0n);
    });

    test("system messages use the same buffer rules and reject unknown IDs and mixed sources", () => {
        const { api, memory, out, format, error } = setup();
        expect(api("FormatMessageA", SYSTEM | 255n, 0n, 5n, 0n, out, 32n, 0n)).toBe(17n);
        expect(readString(memory, out, false)).toBe("Access is denied.");
        expect(api("FormatMessageW", SYSTEM, 0n, 5n, 0n, out, 32n, 0n)).toBe(19n);
        expect(readString(memory, out, true)).toBe("Access is denied.\r\n");
        expect(api("FormatMessageA", SYSTEM, 0n, 0xffffn, 0n, out, 32n, 0n)).toBe(0n);
        expect(error()).toBe(317);
        expect(format(false, "invalid", 0n, SYSTEM)).toBe(0n);
        expect(error()).toBe(87);
    });
});
