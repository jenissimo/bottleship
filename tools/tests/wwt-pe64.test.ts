import { describe, expect, test } from "bun:test";
import { bindPe64Imports, mapPe64, packMappedPe64, parsePe64 } from "../../src/worker/wwt/win64/pe64";

import { fixture, BASE, PE, OPT, DIR, TABLE, TEXT, DATA, RELOC } from "./fixtures/amd64-pe";

describe("WWT PE32+ staging", () => {
    test("maps sparse sections, page protections, zero fill and full-width header values", () => {
        const { file } = fixture();
        const original = file.slice();
        const m = mapPe64(file);
        expect(m.baseAddress).toBe(BASE);
        expect(m.entryPoint).toBe(BASE + 0x1010n);
        expect(m.headers.sizeOfStackReserve).toBe(0x100010000n);
        expect(m.headers.sizeOfStackCommit).toBe(0x1000n);
        expect(m.image.length).toBe(0x5000);
        expect(m.image.subarray(0x1000, 0x1200)).toEqual(file.subarray(TEXT, TEXT + 0x200));
        expect(m.image.subarray(0x3200, 0x3400)).toEqual(new Uint8Array(0x200));
        expect(m.regions.map(r => [r.rva, r.size, r.read, r.write, r.execute])).toEqual([
            [0, 0x1000, true, false, false],
            [0x1000, 0x1000, true, false, true],
            [0x2000, 0x1000, false, false, false],
            [0x3000, 0x1000, true, true, false],
            [0x4000, 0x1000, true, false, false],
        ]);
        m.image.fill(0);
        expect(file).toEqual(original);
    });

    test("rebases unaligned operands up and down exactly once, preserving the guest ImageBase", () => {
        const { file, u16 } = fixture();
        for (const baseAddress of [0x400000n, 0x1000000000n, 0xffff800000000000n]) {
            const mapped = mapPe64(file, { baseAddress });
            const view = new DataView(mapped.image.buffer);
            expect(view.getBigUint64(0x1012, true)).toBe(baseAddress + 0x3060n);
            expect(view.getBigUint64(OPT + 24, true)).toBe(BASE);
            expect(mapped.entryPoint).toBe(baseAddress + 0x1010n);
            u16(RELOC + 10, 0xa012);
        }
    });

    test("accepts RIP-relative images with no relocation table, rejects a stripped rebase", () => {
        const { file, u16, u32, u64 } = fixture();
        file.fill(0x90, TEXT + 0x10, TEXT + 0x1a);
        u64(DIR + 40, 0n);
        expect(mapPe64(file, { baseAddress: 0x400000n }).entryPoint).toBe(0x401010n);
        u16(PE + 22, 0x23);
        expect(() => mapPe64(file, { baseAddress: 0x400000n })).toThrow("stripped");
        u16(PE + 22, 0x2022);
        u32(OPT + 16, 0);
        expect(mapPe64(file).entryPoint).toBe(0n);
    });

    test("binds by name and full 16-bit ordinal using 8-byte IAT slots only", () => {
        const { file, u64 } = fixture();
        u64(DATA + 0x60, 0xffff000081234567n);
        const mapped = mapPe64(file, { resolveImport: (_, symbol) =>
            symbol === "D3D11CreateDevice" ? 0x123456789n : symbol === 0xf00d ? 0xffff000000001111n : undefined });
        const v = new DataView(mapped.image.buffer);
        expect(mapped.imports).toEqual([
            { dll: "D3D11.dll", symbol: "D3D11CreateDevice", iatRva: 0x3060 },
            { dll: "D3D11.dll", symbol: 0xf00d, iatRva: 0x3068 },
        ]);
        expect(v.getBigUint64(0x3060, true)).toBe(0x123456789n);
        expect(v.getBigUint64(0x3068, true)).toBe(0xffff000000001111n);
        expect(v.getBigUint64(0x3070, true)).toBe(0n);
        expect(v.getBigUint64(0x3040, true)).toBe(0x30a0n);
    });

    test("resolves all imports before changing an aliased lookup table, allows retry", () => {
        const { file, u32 } = fixture();
        u32(DATA, 0);
        const mapped = mapPe64(file);
        const before = mapped.image.slice();
        for (const bad of [undefined, 0n, -1n, 1n << 64n]) {
            expect(() => bindPe64Imports(mapped, (_, symbol) => typeof symbol === "number" ? bad : 0x180001000n))
                .toThrow("D3D11.dll!61453");
            expect(mapped.image).toEqual(before);
        }
        bindPe64Imports(mapped, () => 0x123456789n);
        expect(new DataView(mapped.image.buffer).getBigUint64(0x3068, true)).toBe(0x123456789n);
    });

    test("compiler copy has relocated addresses and linked sections without mutating guest headers", () => {
        const { file, u32 } = fixture();
        u32(DATA, 0);
        const baseAddress = 0x180000000n;
        const mapped = mapPe64(file, { baseAddress, resolveImport: () => 0x212345678n });
        const before = mapped.image.slice();
        const packed = packMappedPe64(mapped);
        expect(mapped.image).toEqual(before);
        expect(parsePe64(packed).preferredBase).toBe(baseAddress);
        const copy = mapPe64(packed);
        expect(copy.imports).toEqual([]);
        expect(copy.image.subarray(0x1000)).toEqual(mapped.image.subarray(0x1000));
    });

    test("rejects malformed headers and images before allocation", () => {
        for (const mutate of [
            ({ u16 }: ReturnType<typeof fixture>) => u16(PE + 4, 0x14c),
            ({ u16 }: ReturnType<typeof fixture>) => u16(OPT, 0x10b),
            ({ u32 }: ReturnType<typeof fixture>) => u32(OPT + 108, 17),
            ({ u32 }: ReturnType<typeof fixture>) => u32(OPT + 16, 0x5000),
            ({ u32 }: ReturnType<typeof fixture>) => u32(TABLE + 40 + 12, 0x1000),
            ({ u32 }: ReturnType<typeof fixture>) => u32(TABLE + 20, 0xfffffe00),
            ({ u32 }: ReturnType<typeof fixture>) => u32(OPT + 56, 0xfffff000),
        ]) {
            const f = fixture();
            mutate(f);
            expect(() => mapPe64(f.file)).toThrow("Invalid AMD64");
        }
        const { file } = fixture();
        expect(() => mapPe64(file.subarray(0, 63))).toThrow("Invalid AMD64");
        expect(() => mapPe64(file, { maxImageBytes: 0x4fff })).toThrow("staging limit");
        expect(() => mapPe64(file, { baseAddress: BASE + 1n })).toThrow("image base");
        expect(() => mapPe64(file, { baseAddress: 1n << 64n })).toThrow("image base");
    });

    test("rejects truncated or self-modifying relocation streams and unknown fixup types", () => {
        const { file, u16, u32 } = fixture();
        const rebase = () => mapPe64(file, { baseAddress: 0x100000n });
        u32(RELOC + 4, 16);
        expect(rebase).toThrow("relocation block");
        u32(RELOC + 4, 12);
        u16(RELOC + 8, 0x7012);
        expect(rebase).toThrow("unsupported relocation");
        u32(RELOC, 0x4000);
        u16(RELOC + 8, 0xa000);
        expect(rebase).toThrow("DIR64 target");
        u16(RELOC + 8, 0xaff9);
        expect(rebase).toThrow("DIR64 target");
    });

    test("bad import metadata never reaches the resolver", () => {
        const { file, u32, u64 } = fixture();
        const map = () => mapPe64(file, { resolveImport: () => { throw new Error("unexpected callback"); } });
        u32(DIR + 12, 20);
        expect(map).toThrow("unterminated import directory");
        u32(DIR + 12, 40);
        u64(DATA + 0x40, 0x1000030a0n);
        expect(map).toThrow("reserved import name");
        u64(DATA + 0x40, 0x8000000000010000n);
        expect(map).toThrow("reserved import ordinal");
        u64(DATA + 0x40, 0x30a0n);
        u32(DATA + 16, 0x4ff8);
        expect(map).toThrow("import thunk range");
    });
});
