import { expect, test } from "bun:test";
import { createBootloader } from "../../src/worker/core/bootloader";
import { buildHleModuleImage, kernel32StartRva } from "../../src/worker/core/hle-module-image";

test("the process starts through a kernel32 call with its PEB and returns to ExitProcess", () => {
    const base = 0x2a000000;
    const exports = Array.from({ length: 256 }, (_, i) => ({
        name: i === 9 ? "ExitProcess" : "F" + i, code: new Uint8Array(16).fill(0xcc),
    }));
    const image = buildHleModuleImage("kernel32", base, 0x40000, exports);
    const start = base + kernel32StartRva(image.exportAddresses.size);
    expect(start).toBe(image.textBase + 256 * 16);
    const offset = start - base;
    const view = new DataView(image.bytes.buffer);
    expect(view.getUint32(view.getUint32(0x3c, true) + 0x78, true)).toBeGreaterThan(offset + 24);
    expect(image.bytes[offset - 1]).toBe(0xcc);
    expect([...image.bytes.slice(offset, offset + 17)]).toEqual([
        0x89, 0xc2, 0x64, 0xa1, 0x30, 0, 0, 0, 0x89, 0xc3, 0x55, 0x89, 0xe5, 0x50, 0xff, 0xd2, 0x50,
    ]);
    expect(image.bytes[offset + 17]).toBe(0xe8);
    expect(start + 22 + view.getInt32(offset + 18, true)).toBe(image.exportAddresses.get("ExitProcess"));
    const { code } = createBootloader(0x401000, 0x4100000, [], undefined, start);
    const jump = Buffer.from(code.slice(0, 510)).indexOf(Buffer.from([0xb8, 0, 0x10, 0x40, 0, 0xe9]));
    expect(jump).toBeGreaterThan(0);
    expect(0x7c00 + jump + 10 + new DataView(code.buffer).getInt32(jump + 6, true)).toBe(start);
    expect(buildHleModuleImage("kernel32", base, 0x40000, []).bytes[0x1000]).toBe(0);
    expect(buildHleModuleImage("user32", base, 0x40000, exports).bytes[offset]).not.toBe(0x89);
});
