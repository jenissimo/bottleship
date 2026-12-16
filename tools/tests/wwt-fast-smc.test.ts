import { expect, test } from "bun:test";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCompiler } from "../../src/worker/wwt/translator";

const LIMIT = 4 << 20;
const PAGE = 0x1000;
const START = 0x20000;
const STACK = 0x18000;

const artifact = process.env.BS_WWT_TEST_COMPILER ??
    new URL("../../public/wwt-provider/wwt_abi11.wasm", import.meta.url);

async function execute(code: Uint8Array, entry = START, expectedTranslations?: number, cold = false) {
    const compiler = await WwtCompiler.fromBytes(await Bun.file(artifact).arrayBuffer(), true);
    const machine = new BottleShipMachine(compiler, LIMIT, 0x40000, 0);
    await machine.init();
    try {
        const cpu = machine.newCpu();
        const bytes = new Uint8Array(machine.memory.buffer);
        const view = new DataView(bytes.buffer);
        const { GPR, PREEMPT_AT } = machine.abi.cpu;
        bytes.set(code, entry);
        const nearby = START + 2 * PAGE;
        bytes.set(Uint8Array.of(0xb8, 42, 0, 0, 0, 0xc3), nearby);
        const warm = START + PAGE + 0x800;
        bytes[warm] = 0xc3;
        machine.codeEnd = address => {
            if (address === nearby) return nearby + 6;
            if (address === warm) return warm + 1;
            if (cold && address < START + PAGE) return START + 13;
            return entry + code.length;
        };
        machine.canWriteCode = page => cold ? page === START + PAGE : page >= START && page <= START + PAGE;
        view.setUint32(STACK, machine.stopAddress, true);
        view.setUint32(cpu + PREEMPT_AT, 1000, true);
        const faults: { code: number; pc: number }[] = [];
        machine.onFault = (_cpu, code, pc) => {
            faults.push({ code, pc });
            return machine.stopAddress;
        };
        if (!cold) {
            view.setUint32(cpu + GPR + 16, STACK, true);
            expect(machine.run(cpu, warm)).toBe(machine.stopAddress);
        }
        view.setUint32(cpu + GPR + 16, STACK, true);
        expect(machine.run(cpu, nearby)).toBe(machine.stopAddress);
        const nearbySlot = machine.lookup(nearby);
        expect(nearbySlot).toBeGreaterThan(0);
        view.setUint32(cpu + GPR + 16, STACK, true);
        const compiledBefore = machine.translationStats.compiled;
        expect(machine.run(cpu, entry)).toBe(machine.stopAddress);
        if (expectedTranslations !== undefined) {
            expect(machine.translationStats.compiled - compiledBefore).toBe(expectedTranslations);
        }
        if (!cold) expect(machine.lookup(nearby)).toBe(nearbySlot);
        expect(faults).toEqual([]);
        expect(view.getUint32(cpu + GPR + 16, true)).toBe(STACK + 4);
        return view.getUint32(cpu + GPR, true);
    } finally { machine.dispose(); }
}

function dword(code: Uint8Array, offset: number, value: number) {
    new DataView(code.buffer).setUint32(offset, value, true);
}

test("a completed store replaces a later instruction and preserves carry", async () => {
    const code = Uint8Array.of(
        0xf9,                                // stc
        0xc7, 0x05, 0, 0, 0, 0, 5, 0, 0, 0,  // mov dword [mov's immediate],5
        0xb8, 1, 0, 0, 0,                    // mov eax,1 (rewritten to 5)
        0x83, 0xd0, 0,                       // adc eax,0
        0xc3,
    );
    dword(code, 3, START + 12);
    expect(await execute(code)).toBe(6);
});

test("a write crossing a page invalidates a decoded block without its own entry", async () => {
    const entry = START + PAGE - 32;
    const code = new Uint8Array(38).fill(0x90);
    code.set(Uint8Array.of(0xc7, 0x05, 0, 0, 0, 0, 0x90, 0x90, 0xb8, 5, 0xe9, 17, 0, 0, 0));
    dword(code, 2, START + PAGE - 2);
    code.set(Uint8Array.of(0xb8, 1, 0, 0, 0, 0xc3), 32);
    expect(await execute(code, entry)).toBe(5);
});

test("a callee can replace the caller's continuation before returning", async () => {
    const code = new Uint8Array(43).fill(0x90);
    code.set(Uint8Array.of(0xe8, 27, 0, 0, 0, 0xb8, 1, 0, 0, 0, 0xc3));
    code.set(Uint8Array.of(0xc7, 0x05, 0, 0, 0, 0, 5, 0, 0, 0, 0xc3), 32);
    dword(code, 34, START + 6);
    expect(await execute(code)).toBe(5);
});

test("a data store on a code page keeps the live translation", async () => {
    const code = Uint8Array.of(0xc7, 0x05, 0, 0, 0, 0, 0x34, 0x12, 0, 0, 0xb8, 5, 0, 0, 0, 0xc3);
    dword(code, 2, START + 0x180);
    expect(await execute(code, START, 1)).toBe(5);
});

test("an active read-only caller unwinds before entering the first writable code", async () => {
    const code = new Uint8Array(PAGE + 6);
    code.set(Uint8Array.of(0xb9, 41, 0, 0, 0, 0xe8, 0, 0, 0, 0, 0x01, 0xc8, 0xc3));
    dword(code, 6, PAGE - 10);
    code.set(Uint8Array.of(0xb8, 1, 0, 0, 0, 0xc3), PAGE);
    expect(await execute(code, START, undefined, true)).toBe(42);
});

test("making a jump alias writable drops it and tracks its instruction bytes", async () => {
    const compiler = await WwtCompiler.fromBytes(await Bun.file(artifact).arrayBuffer(), true);
    const machine = new BottleShipMachine(compiler, LIMIT, 0x40000, 0);
    await machine.init();
    try {
        const cpu = machine.newCpu();
        const bytes = new Uint8Array(machine.memory.buffer);
        const view = new DataView(bytes.buffer);
        const { GPR, PREEMPT_AT } = machine.abi.cpu;
        const target = START + PAGE;
        const warm = target + PAGE;
        const writer = warm + 16;
        const jump = Uint8Array.of(0xe9, 0, 0, 0, 0, 0xc3);
        dword(jump, 1, target - START - 5);
        const store = Uint8Array.of(0xc6, 0x05, 0, 0, 0, 0, 0xb8, 0xc3);
        dword(store, 2, START);
        bytes.set(jump, START);
        bytes.set(Uint8Array.of(0xb8, 42, 0, 0, 0, 0xc3), target);
        bytes[warm] = 0xc3;
        bytes.set(store, writer);
        machine.codeEnd = address => address < warm ? (address & ~(PAGE - 1)) + 6
            : address < writer ? warm + 1 : writer + store.length;
        let writable = false;
        machine.canWriteCode = page => page === warm || (writable && page === START);
        const run = (address: number) => {
            view.setUint32(STACK, machine.stopAddress, true);
            view.setUint32(cpu + GPR + 16, STACK, true);
            view.setUint32(cpu + PREEMPT_AT, 1000, true);
            expect(machine.run(cpu, address)).toBe(machine.stopAddress);
            return view.getUint32(cpu + GPR, true);
        };
        run(warm);
        expect(run(START)).toBe(42);
        expect(machine.translationStats.jumpAliases).toBe(1);

        writable = true;
        const page = START >>> 12;
        expect(machine.updateCodePermissions(page, page + 1)).toBe(true);
        expect(machine.lookup(START)).toBe(0);
        expect(run(START)).toBe(42);
        expect(machine.translationStats.jumpAliases).toBe(1);

        run(writer);
        expect(machine.lookup(START)).toBe(0);
        expect(run(START)).toBe(target - START - 5);
    } finally { machine.dispose(); }
});

test("code-write checks are compiled in only once precise tracking is on", async () => {
    const compiler = await WwtCompiler.fromBytes(await Bun.file(artifact).arrayBuffer(), true);
    const NO_SMC_CHECKS = 2;
    expect(compiler.abi.fault.SMC_RESUME).toBeDefined();
    expect(compiler.flags(LIMIT, false, false) & NO_SMC_CHECKS).toBe(NO_SMC_CHECKS);
    expect(compiler.flags(LIMIT, false, true) & NO_SMC_CHECKS).toBe(0);
});

test("a host call that makes its caller's code writable resumes the caller in checked code", async () => {
    const compiler = await WwtCompiler.fromBytes(await Bun.file(artifact).arrayBuffer(), true);
    const machine = new BottleShipMachine(compiler, LIMIT, 0x40000, 0);
    await machine.init();
    try {
        const cpu = machine.newCpu();
        const bytes = new Uint8Array(machine.memory.buffer);
        const view = new DataView(bytes.buffer);
        const { GPR, PREEMPT_AT } = machine.abi.cpu;
        const host = START + PAGE + 0x800;
        const caller = Uint8Array.of(
            0xe8, 0, 0, 0, 0,                    // call host
            0xc6, 0x05, 0, 0, 0, 0, 5,           // mov byte [mov's immediate],5
            0xb8, 1, 0, 0, 0,                    // mov eax,1 (rewritten to 5)
            0xc3,
        );
        dword(caller, 1, host - START - 5);
        dword(caller, 7, START + 13);
        bytes.set(caller, START);
        bytes.set(Uint8Array.of(0x0f, 0x0b, 0xc3), host); // ud2 (the host call); ret
        machine.codeEnd = address => address < host ? START + caller.length : host + 3;
        let writable = false;
        machine.canWriteCode = address => writable && address === START;
        machine.onFault = (_cpu, _code, pc) => {
            expect(pc).toBe(host);
            // A VirtualProtect that makes the caller's page writable, completed by an inline return.
            writable = true;
            expect(machine.updateCodePermissions(START >>> 12, (START >>> 12) + 1)).toBe(true);
            const esp = view.getUint32(cpu + GPR + 16, true);
            view.setUint32(cpu + GPR + 16, esp + 4, true);
            return view.getUint32(esp, true);
        };
        view.setUint32(STACK, machine.stopAddress, true);
        view.setUint32(cpu + GPR + 16, STACK, true);
        view.setUint32(cpu + PREEMPT_AT, 1000, true);
        expect(machine.run(cpu, START)).toBe(machine.stopAddress);
        expect(view.getUint32(cpu + GPR, true)).toBe(5);
        expect(view.getUint32(cpu + GPR + 16, true)).toBe(STACK + 4);
    } finally { machine.dispose(); }
});

for (let top = 0; top < 8; ++top) {
    test("live exact qword and tag survive writable-code transition at TOP " + top, async () => {
        const input = 0x30000, out = 0x31000;
        const compiler = await WwtCompiler.fromBytes(await Bun.file(artifact).arrayBuffer(), true);
        const machine = new BottleShipMachine(compiler, LIMIT, 0x40000, 0);
        await machine.init();
        try {
            const cpu = machine.newCpu();
            const mem = new Uint8Array(machine.memory.buffer);
            const view = new DataView(mem.buffer);
            const A = machine.abi.cpu;
            const reg = (off: number, x: number) => view.setUint32(cpu + A.GPR + off, x, true);
            const val = top % 2 === 0 ? 9007199254740993n : -1152921504606846979n;
            const code = Uint8Array.of(
                0xdf, 0x2e,                              // fild qword [esi]
                0xb9, 112, 0, 0, 0, 0x49, 0x75, 0xfd,  // mov ecx,112; dec ecx; jnz back
                0xc6, 0x05, 0, 0, 0, 0, 5,             // rewrite immediate below
                0xb8, 1, 0, 0, 0,                       // mov eax,1
                0xd9, 0x37,                             // fnstenv [edi]
                0xdf, 0x7f, 0x20,                       // fistp qword [edi+32]
                0xd9, 0x77, 0x30, 0xc3,                 // fnstenv [edi+48]; ret
            );
            dword(code, 12, START + 18);
            mem.set(code, START);
            machine.codeEnd = () => START + code.length;
            let polls = 0;
            machine.canWriteCode = address => polls > 0 && address === START;
            reg(16, STACK);
            reg(24, input);
            reg(28, out);
            view.setUint32(STACK, machine.stopAddress, true);
            view.setBigInt64(input, val, true);
            view.setUint8(cpu + A.FPU_TOP, top);
            view.setUint8(cpu + A.FPU_TAG, 0);
            view.setUint8(cpu + A.FPU_I64_VALID, 0);
            view.setUint32(machine.tickAddr, 100, true);
            view.setUint32(cpu + A.PREEMPT_AT, 99, true);
            machine.onPreempt = (_cpu, pc) => {
                expect(pc).toBe(START + 7);
                ++polls;
                expect(machine.updateCodePermissions(START >>> 12, (START >>> 12) + 1)).toBe(true);
                view.setUint32(cpu + A.PREEMPT_AT, 1000, true);
                return false; // Continue this timeslice, including after the mode switch.
            };
            expect(machine.run(cpu, START)).toBe(machine.stopAddress);
            expect(polls).toBe(1);
            expect(view.getUint32(cpu + A.GPR, true)).toBe(5);
            expect(view.getUint32(cpu + A.GPR + 4, true)).toBe(0);
            expect(view.getBigInt64(out + 32, true)).toBe(val);
            const slot = (top + 7) & 7;
            expect((view.getUint16(out + 4, true) >>> 11) & 7).toBe(slot);
            expect(view.getUint16(out + 8, true)).toBe(0xffff ^ (3 << (slot * 2)));
            expect((view.getUint16(out + 52, true) >>> 11) & 7).toBe(top);
            expect(view.getUint16(out + 56, true)).toBe(0xffff);
            expect(view.getUint32(cpu + A.GPR + 16, true)).toBe(STACK + 4);
        } finally { machine.dispose(); }
    });
}
