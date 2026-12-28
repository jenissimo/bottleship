import { expect, spyOn, test } from "bun:test";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { BinkW32 } from "../../src/worker/modules/binkw32";

test("BinkGetError returns one stable pointer to an empty string, never NULL", () => {
    const mem = new Uint8Array(1024).fill(0xAA);
    const module = new BinkW32();
    let allocations = 0;
    module.initialize({ memory: { alloc: () => { allocations++; return 256; } } } as never);
    Object.assign(module, { getMemory: () => mem });
    const write = spyOn(Mem, "writeBytes").mockImplementation((addr: number, bytes: Uint8Array) => {
        mem.set(bytes, addr);
        return bytes.length;
    });
    try {
        const getError = () => module.exports["_BinkGetError@0"]({} as never, mem, []);
        expect(getError()).toBe(256);
        expect(mem[256]).toBe(0);
        expect(getError()).toBe(256);
        expect(allocations).toBe(1);
    } finally {
        write.mockRestore();
    }
});

test("BinkGetError describes a failed BinkOpen", async () => {
    const mem = new Uint8Array(1024);
    const module = new BinkW32();
    module.initialize({ memory: { alloc: () => 256 } } as never);
    Object.assign(module, { getMemory: () => mem, ensureLayout: async () => {} });
    const write = spyOn(Mem, "writeBytes").mockImplementation((addr: number, bytes: Uint8Array) => {
        mem.set(bytes, addr);
        return bytes.length;
    });
    try {
        expect(await module.exports["_BinkOpen@8"]({} as never, mem, [0, 0])).toBe(0);
        const ptr = module.exports["_BinkGetError@0"]({} as never, mem, []) as number;
        expect(mem[ptr]).not.toBe(0);
    } finally {
        write.mockRestore();
    }
});
