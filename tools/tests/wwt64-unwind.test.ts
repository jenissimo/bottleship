import { describe, expect, test } from "bun:test";
import { Win64Call } from "../../src/worker/wwt/win64/abi";
import { Win64Memory } from "../../src/worker/wwt/win64/memory";
import { mapPe64 } from "../../src/worker/wwt/win64/pe64";
import { walkWin64Stack } from "../../src/worker/wwt/win64/unwind";
import { DIR, fixture } from "./fixtures/amd64-pe";

const base = 0x10000n, stack = 0x21000n;
const pc = (rva: number) => base + BigInt(rva);
const leaf = 0x1100, inner = 0x1040, outer = 0x1080;
const info = 0x3180;
const simple = [1, 5, 2, 0, 5, 0x32, 1, 0x30]; // push rbx, sub rsp, 32
const framed = [1, 10, 3, 0x25, 10, 3, 5, 0x32, 1, 0x50, 0, 0]; // push rbp, sub rsp, 32, lea rbp, [rsp+32]

function machine(records: number[][] = [], instructions: number[] = [], instructionRva = inner + 16) {
    const f = fixture();
    if (records.length) {
        f.u32(DIR + 24, 0x3100);
        f.u32(DIR + 28, records.length * 12);
    }
    const image = mapPe64(f.file, { baseAddress: base });
    const table = new DataView(image.image.buffer, 0x3100);
    records.forEach((bytes, i) => {
        const begin = inner + i * 64;
        table.setUint32(i * 12, begin, true);
        table.setUint32(i * 12 + 4, begin + 0x30, true);
        table.setUint32(i * 12 + 8, info + i * 64, true);
        image.image.set(bytes, info + i * 64);
    });
    image.image.fill(0x90, 0x1000, 0x1200);
    image.image.set(instructions, instructionRva);
    const memory = new Win64Memory(new WebAssembly.Memory({ initial: 32 }), 0x1f0000);
    memory.writeGuestCode(image);
    const bottom = memory.allocateAt(0x20000n, 0x100000);
    const teb = memory.allocate(4096);
    memory.set64(teb + 8n, bottom + 0x100000n);
    memory.set64(teb + 16n, bottom);
    const call = new Win64Call(memory, memory.limit, {
        cpu: { XMM: 144 }, cpu64: { GPR: 0, GS_BASE: 128, SIZE: 512 },
    });
    call.setGs(teb);
    call.setReg(4, stack);
    const walk = (rva = inner + 16, limit?: number, stop?: bigint) =>
        walkWin64Stack(memory, call, image.headers, base, pc(rva), limit, stop);
    return { memory, call, walk, headers: image.headers };
}

describe("AMD64 diagnostic unwind", () => {
    test("leaf returns preserve complete addresses and stop before a host sentinel", () => {
        const { memory, walk } = machine();
        const stop = 0xfffffffffffffff0n;
        memory.set64(stack, pc(leaf));
        memory.set64(stack + 8n, stop);
        expect(walk(inner, 32, stop)).toEqual({ frames: [
            { rip: pc(inner), rsp: stack }, { rip: pc(leaf), rsp: stack + 8n },
        ] });
        expect(walk(inner).reason).toContain(stop.toString(16));
        expect(walk(inner, 1).frames).toHaveLength(1);
        expect(walk(inner, 0).frames).toHaveLength(0);
    });

    test("uses only completed prolog operations and treats the function end as exclusive", () => {
        const { memory, walk } = machine([simple]);
        for (const [offset, address] of [[0, 0], [1, 8], [4, 8], [5, 40], [32, 40], [48, 0]]) {
            memory.bytes(stack, 64).fill(0);
            memory.set64(stack + BigInt(address), pc(leaf));
            expect(walk(inner + offset).frames[1]).toEqual({ rip: pc(leaf), rsp: stack + BigInt(address + 8) });
        }
    });

    test("restores a parent frame pointer through SAVE_NONVOL without changing guest registers", () => {
        const save = [1, 8, 3, 0, 8, 0x54, 2, 0, 4, 0x32, 0, 0];
        const { memory, call, walk } = machine([save, framed]);
        call.setReg(5, 0xdeadbeefn);
        memory.set64(stack + 16n, stack + 128n);
        memory.set64(stack + 32n, pc(outer + 16));
        memory.set64(stack + 136n, pc(leaf));
        expect(walk()).toEqual({ frames: [
            { rip: pc(inner + 16), rsp: stack },
            { rip: pc(outer + 16), rsp: stack + 40n },
            { rip: pc(leaf), rsp: stack + 144n },
        ] });
        expect(call.reg(5)).toBe(0xdeadbeefn);
        expect(call.rsp).toBe(stack);
    });

    test("handles both ALLOC_LARGE slot widths and a scaled XMM save", () => {
        for (const [size, codes] of [
            [256, [1, 11, 4, 0, 11, 0x68, 2, 0, 7, 1, 32, 0]],
            [0x80000, [1, 7, 3, 0, 7, 0x11, 0, 0, 8, 0, 0, 0]],
        ] as const) {
            const { memory, walk } = machine([[...codes]]);
            memory.set64(stack + BigInt(size), pc(leaf));
            expect(walk().frames[1]).toEqual({ rip: pc(leaf), rsp: stack + BigInt(size + 8) });
        }
    });

    test("follows an aligned chained record exactly once and rejects a cycle", () => {
        const { memory, walk } = machine([simple, [0x21, 0, 0, 0]]);
        const parent = pc(info + 64 + 4);
        memory.set32(parent, inner);
        memory.set32(parent + 4n, inner + 0x30);
        memory.set32(parent + 8n, info);
        memory.set64(stack + 40n, pc(leaf));
        expect(walk(outer + 3).frames[1]).toEqual({ rip: pc(leaf), rsp: stack + 48n });
        memory.set32(parent + 8n, info + 64);
        expect(walk(outer + 3).reason).toMatch(/chain/);
    });

    test("interprets only the remaining epilog, including an already completed stack adjustment", () => {
        const { memory, walk } = machine([simple], [0x48, 0x83, 0xc4, 32, 0x5b, 0xf3, 0xc3]);
        for (const [offset, adjustment] of [[0, 40], [4, 8], [5, 0]]) {
            memory.bytes(stack, 64).fill(0);
            memory.set64(stack + BigInt(adjustment), pc(leaf));
            expect(walk(inner + 16 + offset).frames[1]).toEqual({ rip: pc(leaf), rsp: stack + BigInt(adjustment + 8) });
        }
        const fp = machine([framed], [0x48, 0x8d, 0x65, 0, 0x5d, 0xc2, 16, 0]);
        fp.call.setReg(5, stack + 64n);
        fp.memory.set64(stack + 72n, pc(leaf));
        expect(fp.walk().frames[1]).toEqual({ rip: pc(leaf), rsp: stack + 96n });
    });

    test("never retries an incomplete epilog as a body unwind", () => {
        for (const bytes of [[0x48, 0x83, 0xc4], [0x5b], [0x5b, 0x90, 0xc3], [0xff, 0x25, 0, 0, 0, 0]]) {
            const rva = inner + 0x30 - bytes.length;
            const { memory, walk } = machine([simple], bytes, rva);
            memory.set64(stack + 40n, pc(leaf));
            const result = walk(rva);
            expect(result.reason).toMatch(/epilog/);
            expect(result.frames).toHaveLength(1);
        }
    });

    test("machine frames restore the interrupted RIP and RSP without popping a second return", () => {
        const { memory, walk } = machine([[1, 1, 1, 0, 1, 0x1a, 0, 0]]);
        memory.set64(stack + 8n, pc(leaf));
        memory.set64(stack + 32n, stack + 192n);
        expect(walk().frames[1]).toEqual({ rip: pc(leaf), rsp: stack + 192n });
    });

    test("checks .pdata ordering, .xdata section limits and the thread stack reservation", () => {
        const { memory, call, headers, walk } = machine([simple, simple]);
        memory.set32(pc(0x3100 + 12), inner + 1);
        expect(walk().reason).toMatch(/order/);
        memory.set32(pc(0x3100 + 12), outer);
        memory.set32(pc(0x3100 + 8), 0x33fc);
        memory.set32(pc(0x33fc), 0x00010501);
        expect(walk().reason).toMatch(/\.xdata/);
        headers.dataDirectories[3].size = 13;
        expect(walk().reason).toMatch(/\.pdata/);
        headers.dataDirectories[3].size = 24;
        memory.set32(pc(0x3100 + 8), info);
        memory.set64(call.teb + 8n, stack + 32n);
        expect(walk().reason).toMatch(/stack bounds/);
        expect(walk(0x3100).reason).toMatch(/outside executable/);
    });

    test("stops on unknown records, bad slot counts and unsorted operation offsets", () => {
        for (const codes of [
            [2, 0, 0, 0], [1, 4, 1, 0, 4, 7, 0, 0], [1, 4, 1, 0, 4, 1, 0, 0],
            [1, 5, 2, 0, 1, 0x32, 5, 0x30], [1, 4, 1, 0, 4, 3, 0, 0],
        ]) {
            const { memory, walk } = machine([codes]);
            memory.set64(stack, pc(leaf));
            expect(walk().reason).toMatch(/unwind/i);
            expect(walk().frames).toHaveLength(1);
        }
    });
});
