import { expect, test } from "bun:test";
import { WwtCompiler } from "../../src/worker/wwt/translator";

test("WWT compiler accepts wasm32 heap pointers above 2 GiB", () => {
    const base = 0x80000000;
    const memory = new WebAssembly.Memory({ initial: 32769, maximum: 32769 });
    const data = new DataView(memory.buffer);
    let nextAllocation = base;
    const result = base + 4096;
    data.setUint32(result, 1, true);
    data.setUint8(result + 4, 0x7f);
    const wasm = {
        memory,
        wwt_alloc(bytes: number) {
            const pointer = nextAllocation;
            nextAllocation += bytes;
            return pointer | 0;
        },
        wwt_free() {},
        wwt_kernel: () => result | 0,
        wwt_translate(code: number, length: number, address: bigint, entries: number) {
            expect(data.getUint8(code)).toBe(0xc3);
            expect(length).toBe(1);
            expect(data.getBigUint64(entries, true)).toBe(address);
            return result | 0;
        },
        wwt_translate_pe(file: number, length: number, seeds: number) {
            expect(data.getUint8(file)).toBe(0x4d);
            expect(length).toBe(1);
            expect(data.getBigUint64(seeds, true)).toBe(0x401000n);
            return result | 0;
        },
    };
    const compiler: WwtCompiler = Object.assign(Object.create(WwtCompiler.prototype), {
        wasm, abi: { version: 11, fault: {} },
    });
    const expected = Uint8Array.of(0x7f);
    expect(compiler.kernel()).toEqual(expected);
    expect(compiler.translate(Uint8Array.of(0xc3), 0x401000, [], 0x20000000)).toEqual(expected);
    expect(compiler.translatePe(Uint8Array.of(0x4d), [0x401000], 0x20000000, false)).toEqual(expected);
});
