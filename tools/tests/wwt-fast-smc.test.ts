import { expect, test } from "bun:test";
import { WwtCpu } from "../../src/worker/wwt/cpu";
import { installWwtHypercall } from "../../src/worker/wwt/hypercall";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { runGuest } from "./helpers/run-guest";

const LIMIT = 4 << 20;
const PAGE = 0x1000;
const START = 0x20000;
const STACK = 0x18000;

const artifact = process.env.BS_WWT_TEST_COMPILER ??
    new URL("../../public/wwt-provider/wwt_abi11.wasm", import.meta.url);

async function execute(code: Uint8Array, entry = START, expectedTranslations?: number, cold = false) {
    const compiler = await WwtCompiler.fromBytes(await Bun.file(artifact).arrayBuffer(), "fast");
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

/** As after the first code that the guest wrote itself. */
function trackWrites(machine: BottleShipMachine) {
    (machine as unknown as { activatePreciseFast(reason: string, address: number): boolean }).activatePreciseFast("test", 0);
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

/** Callers from START up are writable, so each of their stores is checked at once, unless `readOnly`. */
async function withStackCode<T>(compiler: WwtCompiler, keep: boolean,
    exercise: (machine: BottleShipMachine, bytes: Uint8Array, run: (entry: number) => number, esp: number) => T, readOnly = false) {
    const machine = new BottleShipMachine(compiler, LIMIT, 0x40000, 0);
    await machine.init();
    const flags = globalThis as { __wwtKeepStackCode?: boolean };
    const prev = flags.__wwtKeepStackCode;
    try {
        flags.__wwtKeepStackCode = keep;
        const cpu = machine.newCpu();
        const { GPR, PREEMPT_AT } = machine.abi.cpu;
        const bytes = new Uint8Array(machine.memory.buffer);
        const view = new DataView(bytes.buffer);
        const esp = STACK + 0x800;
        machine.canWriteCode = address => address === STACK || (!readOnly && address >= START);
        const run = (entry: number) => {
            view.setUint32(esp, machine.stopAddress, true);
            view.setUint32(cpu + GPR + 16, esp, true);
            view.setUint32(cpu + PREEMPT_AT, 1000, true);
            expect(machine.run(cpu, entry)).toBe(machine.stopAddress);
            expect(view.getUint32(cpu + GPR + 16, true)).toBe(esp + 4);
            return view.getUint32(cpu + GPR, true);
        };
        return exercise(machine, bytes, run, esp);
    } finally {
        if (prev === undefined) delete flags.__wwtKeepStackCode;
        else flags.__wwtKeepStackCode = prev;
        machine.dispose();
    }
}

test("a caller's stack write retires a returned trampoline and re-entry checks its bytes", async () => {
    const compiler = await WwtCompiler.fromBytes(await Bun.file(artifact).arrayBuffer(), "fast");
    const exercise = (keep: boolean) => withStackCode(compiler, keep, (machine, bytes, run, esp) => {
        trackWrites(machine);
        const trampoline = STACK + 0x100, writer = START + PAGE;
        // Both sides push a value on the same page. The trampoline must survive its own push.
        bytes.set([0xb8, 40, 0, 0, 0, 0x50, 0x58, 0xc3], trampoline);
        machine.registerTransientCode(trampoline, trampoline + 8);
        const caller = Uint8Array.of(
            0xe8, 0, 0, 0, 0, 0xb9, 4, 0, 0, 0, // call trampoline; mov ecx,4
            0x50, 0x40, 0xe2, 0xfc,             // push eax; inc eax; loop
            0x83, 0xc4, 16, 0xc3,               // add esp,16; ret
        );
        dword(caller, 1, trampoline - START - 5);
        bytes.set(caller, START);
        const patch = Uint8Array.of(0xc6, 0x05, 0, 0, 0, 0, 41, 0xc3);
        dword(patch, 2, trampoline + 1);
        bytes.set(patch, writer);
        const call = (linked: boolean) => {
            const eax = run(START);
            expect(machine.lookup(trampoline) > 0).toBe(linked);
            return [eax, ...new Uint32Array(bytes.buffer, esp - 16, 4)];
        };
        expect(run(trampoline)).toBe(40);
        expect(machine.lookup(trampoline)).toBeGreaterThan(0);
        const first = call(keep);
        const slot = machine.lookup(START);
        expect(slot).toBeGreaterThan(0);
        const again = call(keep);
        run(writer);
        const changed = call(true); // Guest replacement no longer matches the published code.
        expect(machine.lookup(START)).toBe(slot);
        const { smcPageChecks, smcStackEvictions, relinked } = machine.translationStats;
        return { calls: [first, again, changed], smcPageChecks, smcStackEvictions, relinked };
    });
    const retained = await exercise(true);
    const retired = await exercise(false);
    expect(retained.calls).toEqual([[44, 43, 42, 41, 40], [44, 43, 42, 41, 40], [45, 44, 43, 42, 41]]);
    expect(retired.calls).toEqual(retained.calls);
    expect([retained.smcStackEvictions, retired.smcStackEvictions]).toEqual([0, 2]);
    expect([retained.relinked, retired.relinked]).toEqual([0, 1]);
    // Both check four inner pushes, the first CALL and four pushes after replacement.
    // Keeping code also checks the second CALL, eight earlier pushes and the patch.
    expect([retained.smcPageChecks, retired.smcPageChecks]).toEqual([19, 9]);
});

test("guest stack code survives repeated pushes, re-entry and replacement", async () => {
    const compiler = await WwtCompiler.fromBytes(await Bun.file(artifact).arrayBuffer(), "fast");
    const flags = globalThis as { __wwtKeepGuestStackCode?: boolean };
    const prev = flags.__wwtKeepGuestStackCode;
    const exercise = (keep: boolean) => withStackCode(compiler, false, (machine, bytes, run, esp) => {
        flags.__wwtKeepGuestStackCode = keep;
        const entry = STACK + 0x100;
        bytes.set([0xb8, 40, 0, 0, 0, 0xc3], entry);
        // Push 64 ascending values, restore ESP and return.
        bytes.set([0xb9, 64, 0, 0, 0, 0x50, 0x40, 0xe2, 0xfc, 0x81, 0xc4, 0, 1, 0, 0, 0xc3], START);
        const patch = Uint8Array.of(0xc6, 0x05, 0, 0, 0, 0, 41, 0xc3);
        dword(patch, 2, entry + 1);
        bytes.set(patch, START + PAGE);
        const calls = [];
        for (let i = 0; i < 3; i++) {
            if (i === 2) run(START + PAGE);
            calls.push([run(entry), run(START), ...new Uint32Array(bytes.buffer, esp - 256, 64)]);
        }
        const { smcPageChecks, smcStackEvictions, relinked } = machine.translationStats;
        return { calls, smcPageChecks, smcStackEvictions, relinked };
    });
    try {
        const retained = await exercise(true), parked = await exercise(false);
        expect(retained.calls).toEqual([40, 40, 41].map(n =>
            [n, n + 64, ...Array.from({ length: 64 }, (_, i) => n + 63 - i)]));
        expect(parked.calls).toEqual(retained.calls);
        expect([retained.smcStackEvictions, parked.smcStackEvictions]).toEqual([0, 3]);
        expect([retained.relinked, parked.relinked]).toEqual([0, 1]);
        expect([retained.smcPageChecks, parked.smcPageChecks]).toEqual([193, 93]);
    } finally {
        if (prev === undefined) delete flags.__wwtKeepGuestStackCode;
        else flags.__wwtKeepGuestStackCode = prev;
    }
});

test("a read-only caller's pushes beside stack code are checked once, when that code runs again", async () => {
    const compiler = await WwtCompiler.fromBytes(await Bun.file(artifact).arrayBuffer(), "fast");
    await withStackCode(compiler, false, (machine, bytes, run, esp) => {
        const entry = STACK + 0x100;
        bytes.set([0xb8, 40, 0, 0, 0, 0xc3], entry);
        // Push 64 ascending values, restore ESP and return.
        bytes.set([0xb9, 64, 0, 0, 0, 0x50, 0x40, 0xe2, 0xfc, 0x81, 0xc4, 0, 1, 0, 0, 0xc3], START);
        const patch = Uint8Array.of(0xc6, 0x05, 0, 0, 0, 0, 41, 0xc3);
        dword(patch, 2, entry + 1);
        bytes.set(patch, START + PAGE);
        const calls = [];
        for (let i = 0; i < 3; i++) {
            if (i === 2) run(START + PAGE);
            calls.push([run(entry), run(START), ...new Uint32Array(bytes.buffer, esp - 256, 64)]);
        }
        expect(calls).toEqual([40, 40, 41].map(n => [n, n + 64, ...Array.from({ length: 64 }, (_, i) => n + 63 - i)]));
        const { smcPageChecks, smcStackEvictions } = machine.translationStats;
        expect(smcStackEvictions).toBe(0);
        expect(smcPageChecks).toBeLessThanOrEqual(8);
    }, true);
});

test("retiring stack code still checks instructions rooted on the preceding page", async () => {
    const compiler = await WwtCompiler.fromBytes(await Bun.file(artifact).arrayBuffer(), "fast");
    await withStackCode(compiler, false, (machine, bytes, run) => {
        trackWrites(machine);
        const trampoline = STACK + 0x100, neighbour = trampoline + 1, second = STACK + 0x200, entry = STACK - 2;
        bytes.set([0xc3, 0xb8, 7, 0, 0, 0, 0xc3], trampoline);
        bytes[second] = 0xc3;
        machine.registerTransientCode(trampoline, neighbour);
        machine.registerTransientCode(second, second + 1);
        bytes.set([0xb8, 0, 1, 0, 0, 0xc3], entry); // mov eax,256; ret
        const patch = Uint8Array.of(0xc6, 0x05, 0, 0, 0, 0, 2, 0xc3);
        dword(patch, 2, STACK);
        bytes.set(patch, START);
        run(trampoline);
        run(second);
        expect(run(neighbour)).toBe(7);
        const slot = machine.lookup(neighbour);
        expect(slot).toBeGreaterThan(0);
        expect(run(entry)).toBe(256);
        expect(machine.lookup(trampoline)).toBeGreaterThan(0);
        expect(machine.lookup(second)).toBeGreaterThan(0);
        expect(machine.lookup(entry)).toBeGreaterThan(0);
        run(START);
        expect(machine.translationStats.smcStackEvictions).toBe(2);
        expect(machine.translationStats.smcPageChecks).toBe(1);
        expect(machine.lookup(trampoline)).toBe(0);
        expect(machine.lookup(second)).toBe(0);
        expect(machine.lookup(entry)).toBe(0);
        expect(machine.lookup(neighbour)).toBe(slot);
        expect(run(entry)).toBe(512);
    });
});

test("WwtCpu host invalidation ends transient ownership even if the same bytes return", async () => {
    const compiler = await WwtCompiler.fromBytes(await Bun.file(artifact).arrayBuffer(), "fast");
    const machine = new BottleShipMachine(compiler, LIMIT);
    await machine.init();
    try {
        const asset = (name: string) => Bun.file(new URL("../../public/" + name, import.meta.url)).arrayBuffer();
        const state = machine.nativeAlloc(PAGE, PAGE);
        const hooks = await installWwtHypercall(machine, LIMIT, state, {
            hypercall: await asset("wwt-hypercall.wasm"), d3d9Arena: await asset("wwt-d3d9-arena.wasm"),
        });
        const core = new WwtCpu(machine, LIMIT, hooks, state);
        core.setCodePermissionReader(address => address === STACK);
        trackWrites(machine);
        const trampoline = STACK + 0x100, esp = STACK + 0x800;
        core.mem8[trampoline] = 0xc3;
        const caller = Uint8Array.of(0xe8, 0, 0, 0, 0, 0x50, 0x58, 0xef, 0x90); // call; push eax; pop eax; out dx,eax
        dword(caller, 1, trampoline - START - 5);
        core.mem8.set(caller, START);
        let done = false;
        core.io.register_write(0x1234, null, undefined, undefined, () => { done = true; core.requestYield(); });
        const call = () => {
            done = false;
            core.enterProtectedMode({ eip: START, esp, gdtBase: 0, idtBase: 0 });
            core.reg32[2] = 0x1234;
            runGuest(core, () => done);
            expect(done).toBe(true);
            expect(core.reg32[4]).toBe(esp);
        };
        core.registerTransientCode(trampoline, trampoline + 1);
        call();
        expect(machine.lookup(trampoline)).toBe(0);
        expect(machine.translationStats.smcStackEvictions).toBe(1);
        core.invalidateCode(trampoline, trampoline + 1);
        call();
        expect(machine.lookup(trampoline)).toBeGreaterThan(0);
    } finally { machine.dispose(); }
});

test("an active read-only caller unwinds before entering the first writable code", async () => {
    const code = new Uint8Array(PAGE + 6);
    code.set(Uint8Array.of(0xb9, 41, 0, 0, 0, 0xe8, 0, 0, 0, 0, 0x01, 0xc8, 0xc3));
    dword(code, 6, PAGE - 10);
    code.set(Uint8Array.of(0xb8, 1, 0, 0, 0, 0xc3), PAGE);
    expect(await execute(code, START, undefined, true)).toBe(42);
});

test("making a jump alias writable drops it and tracks its instruction bytes", async () => {
    const compiler = await WwtCompiler.fromBytes(await Bun.file(artifact).arrayBuffer(), "fast");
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
    const compiler = await WwtCompiler.fromBytes(await Bun.file(artifact).arrayBuffer(), "fast");
    const NO_SMC_CHECKS = 2;
    expect(compiler.abi.fault.SMC_RESUME).toBeDefined();
    expect(compiler.flags(LIMIT, false, "ignore") & NO_SMC_CHECKS).toBe(NO_SMC_CHECKS);
    const checked = [compiler.flags(LIMIT, false, "record"), compiler.flags(LIMIT, false, "leave")];
    expect(checked.map(flags => flags & NO_SMC_CHECKS)).toEqual([0, 0]);
    expect(checked[0]).not.toBe(checked[1]);
});

test("a host call that makes its caller's code writable resumes the caller in checked code", async () => {
    const compiler = await WwtCompiler.fromBytes(await Bun.file(artifact).arrayBuffer(), "fast");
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
        const compiler = await WwtCompiler.fromBytes(await Bun.file(artifact).arrayBuffer(), "fast");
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

/** `publish` puts a trampoline that returns 40 on the stack, and the read-only code at START makes it return 41. */
async function withPublishedStackCode(exercise: (host: { machine: BottleShipMachine; bytes: Uint8Array; run: (entry: number) => number;
    trampoline: number; publish: () => void; precise: () => boolean }) => void) {
    const compiler = await WwtCompiler.fromBytes(await Bun.file(artifact).arrayBuffer(), "fast");
    await withStackCode(compiler, false, (machine, bytes, run) => {
        const trampoline = STACK + 0x100, page = STACK / PAGE;
        const patch = Uint8Array.of(0xc6, 0x05, 0, 0, 0, 0, 41, 0xc3);
        dword(patch, 2, trampoline + 1);
        bytes.set(patch, START);
        const publish = () => {
            bytes.set([0xb8, 40, 0, 0, 0, 0xc3], trampoline);
            machine.invalidateTranslationPages(page, page + 1, trampoline, trampoline + 6);
            machine.registerTransientCode(trampoline, trampoline + 6);
        };
        exercise({ machine, bytes, run, trampoline, publish, precise: () => (machine as unknown as { preciseFast: boolean }).preciseFast });
    }, true);
}

test("code that the host publishes on the stack does not turn on precise tracking", async () => {
    await withPublishedStackCode(({ machine, run, trampoline, publish, precise }) => {
        publish();
        expect(run(trampoline)).toBe(40);
        expect(machine.lookup(trampoline)).toBeGreaterThan(0);
        machine.updateCodePermissions(STACK / PAGE, STACK / PAGE + 1);
        expect(machine.lookup(trampoline)).toBe(0);
        expect(run(trampoline)).toBe(40);
        expect(machine.translationStats.relinked).toBe(1);
        publish();
        expect(run(trampoline)).toBe(40);
        expect(precise()).toBe(false);
    });
});

test("published stack code goes when the guest writes over it, and the guest's own code there is tracked", async () => {
    await withPublishedStackCode(({ machine, run, trampoline, publish, precise }) => {
        publish();
        expect(run(trampoline)).toBe(40);
        run(START);
        expect(machine.lookup(trampoline)).toBe(0);
        expect(precise()).toBe(false);
        expect(run(trampoline)).toBe(41);
        expect(precise()).toBe(true);
    });
});

test("stack code beside a publication still turns on precise tracking", async () => {
    await withPublishedStackCode(({ bytes, run, trampoline, publish, precise }) => {
        publish();
        bytes.set([0xb8, 7, 0, 0, 0, 0xc3], trampoline + 6);
        expect(run(trampoline + 6)).toBe(7);
        expect(precise()).toBe(true);
    });
});
