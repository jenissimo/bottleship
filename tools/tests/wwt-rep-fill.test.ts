import { expect, test } from "bun:test";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCompiler } from "../../src/worker/wwt/translator";

for (const writable of [false, true]) {
    for (const backwards of [false, true]) {
        test(`REP STOS preserves sentinel bytes and guest registers (writable=${writable}, backwards=${backwards})`, async () => {
            const path = new URL("../../public/wwt-provider/wwt_abi11.wasm", import.meta.url);
            const provider = await WwtCompiler.fromBytes(await Bun.file(path).arrayBuffer(), "fast");
            const machine = new BottleShipMachine(provider, 4 << 20);
            machine.canWriteCode = () => writable;
            await machine.init();
            try {
                const state = machine.newCpu();
                const { GPR, PREEMPT_AT } = machine.abi.cpu;
                const memory = new Uint8Array(machine.memory.buffer);
                const view = new DataView(memory.buffer);
                const regs = new Uint32Array(memory.buffer, state + GPR, 8);
                const pc = 0x20000, dst = 0x30003, stack = 0x54000;
                for (const width of [2, 4]) {
                    const prefix = width === 2 ? [0x66] : [];
                    memory.set([backwards ? 0xfd : 0xfc, ...prefix, 0xf3, 0xab, 0xc3], pc + width * 16);
                    for (const count of [0, 1, 3, 4, 7, 8, 9, 17, 33, 1023, 1024, 1025, 2047, 2048, 2049, 4096, 4097, 16384, 16385]) {
                        const bytes = count * width;
                        memory.fill(0x55, dst - 1, dst + bytes + 1);
                        regs[0] = 0x87654321;
                        regs[1] = count;
                        regs[4] = stack;
                        const initial = backwards && count ? dst + bytes - width : dst;
                        regs[7] = initial;
                        view.setUint32(stack, machine.stopAddress, true);
                        view.setUint32(state + PREEMPT_AT, 0x70000000, true);
                        expect(machine.run(state, pc + width * 16)).toBe(machine.stopAddress);
                        expect([regs[0], regs[1], regs[4], regs[7]]).toEqual([
                            0x87654321, 0, stack + 4, initial + (backwards ? -bytes : bytes),
                        ]);
                        const expected = new Uint8Array(bytes + 2).fill(0x55);
                        for (let i = 0; i < bytes; ++i) expected[i + 1] = [0x21, 0x43, 0x65, 0x87][i % width];
                        expect(memory.slice(dst - 1, dst + bytes + 1)).toEqual(expected);
                    }
                }
            } finally { machine.dispose(); }
        });
    }
}

test("REP STOSW and REP STOSD translate to 16-byte vector stores, REP STOSB does not", async () => {
    const path = new URL("../../public/wwt-provider/wwt_abi11.wasm", import.meta.url);
    const provider = await WwtCompiler.fromBytes(await Bun.file(path).arrayBuffer(), "fast");
    const hasVectorStore = (code: number[]) => {
        const module = provider.translate(Uint8Array.from(code), 0x20000, [], 4 << 20);
        for (let i = 0; i + 1 < module.length; i++) if (module[i] === 0xfd && module[i + 1] === 0x0b) return true;
        return false;
    };
    expect(hasVectorStore([0xf3, 0xab, 0xc3])).toBe(true);
    expect(hasVectorStore([0x66, 0xf3, 0xab, 0xc3])).toBe(true);
    expect(hasVectorStore([0xf3, 0xaa, 0xc3])).toBe(false);
});

test("REP STOSD invalidates an already translated writable destination", async () => {
    const path = new URL("../../public/wwt-provider/wwt_abi11.wasm", import.meta.url);
    const provider = await WwtCompiler.fromBytes(await Bun.file(path).arrayBuffer(), "fast");
    const machine = new BottleShipMachine(provider, 4 << 20);
    machine.canWriteCode = () => true;
    await machine.init();
    try {
        const cpu = machine.newCpu(), pc = 0x20000, dst = 0x30000, stack = 0x54000;
        const { GPR, PREEMPT_AT } = machine.abi.cpu;
        const memory = new Uint8Array(machine.memory.buffer);
        const view = new DataView(memory.buffer);
        const regs = new Uint32Array(memory.buffer, cpu + GPR, 8);
        memory.set([0xfc, 0xf3, 0xab, 0xc3], pc);
        memory.set([0x31, 0xc0, 0xc3], dst);
        machine.codeEnd = address => address < dst ? pc + 4 : dst + 16;
        function run(address: number) {
            regs.set([0xc340c031, 4, 0, 0, stack, 0, 0, dst]);
            view.setUint32(stack, machine.stopAddress, true);
            view.setUint32(cpu + PREEMPT_AT, 0x70000000, true);
            expect(machine.run(cpu, address)).toBe(machine.stopAddress);
            return regs[0];
        }
        expect(run(dst)).toBe(0);
        expect(machine.lookup(dst)).toBeGreaterThan(0);
        run(pc);
        expect(run(dst)).toBe(1);
    } finally { machine.dispose(); }
});

test("a fill crossing the guest limit stops at the scalar fault boundary", async () => {
    const path = new URL("../../public/wwt-provider/wwt_abi11.wasm", import.meta.url);
    const provider = await WwtCompiler.fromBytes(await Bun.file(path).arrayBuffer(), "fast");
    const limit = 4 << 20;
    const machine = new BottleShipMachine(provider, limit);
    machine.canWriteCode = () => false;
    await machine.init();
    try {
        const cpu = machine.newCpu(), pc = 0x20000;
        const { GPR, PREEMPT_AT } = machine.abi.cpu;
        const memory = new Uint8Array(machine.memory.buffer);
        const view = new DataView(memory.buffer);
        const regs = new Uint32Array(memory.buffer, cpu + GPR, 8);
        memory.set([0xfc, 0xf3, 0xab, 0xc3], pc);
        const faults: number[] = [];
        machine.onFault = (_cpu, _code, address) => {
            faults.push(address);
            return machine.stopAddress;
        };
        regs.set([0x12345678, 16, 0, 0, 0x54000, 0, 0, limit - 32]);
        view.setUint32(0x54000, machine.stopAddress, true);
        view.setUint32(cpu + PREEMPT_AT, 0x70000000, true);
        expect(machine.run(cpu, pc)).toBe(machine.stopAddress);
        expect(faults).toEqual([pc + 1]);
        expect([regs[1], regs[7]]).toEqual([11, limit - 12]);
        expect(view.getUint32(limit - 16, true)).toBe(0x12345678);
    } finally { machine.dispose(); }
});
