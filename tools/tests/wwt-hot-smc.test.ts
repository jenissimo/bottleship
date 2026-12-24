import { expect, test } from "bun:test";
import { WwtCpu } from "../../src/worker/wwt/cpu";
import { runSmcPage, SMC_QUIET_INSNS } from "../../src/worker/wwt/hot-smc";
import { installWwtHypercall } from "../../src/worker/wwt/hypercall";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCompiler, type WwtTarget } from "../../src/worker/wwt/translator";

const ENTRY = 0x1000;

function makeLoop() {
    const bytes = new Uint8Array(0x4000);
    bytes.set([
        0x05, 1, 0, 0, 0,                 // add eax, 1
        0x81, 0x05, 1, 0x10, 0, 0,      // add dword [ENTRY+1], 1
        1, 0, 0, 0,
        0x49,                           // dec ecx
        0x75, 0xee,                     // jnz ENTRY
        0xc3,                           // the translator handles ret
    ], ENTRY);
    const regs = new Int32Array(8);
    regs[1] = 4;
    return { memory: new DataView(bytes.buffer), regs };
}

test("the protected SMC loop reads the newly written immediate on every iteration", () => {
    const { memory, regs } = makeLoop();
    const result = runSmcPage(memory, regs, ENTRY, 0, 64, () => true);
    expect(result).toEqual({ pc: ENTRY + 18, flags: 0x44, retired: 16, quiet: false, writtenPages: new Set([1]) });
    expect(regs[0]).toBe(10);
    expect(regs[1]).toBe(0);
    expect(memory.getUint32(ENTRY + 1, true)).toBe(5);
});

test("a protected SMC batch leaves a rejected store for the translator", () => {
    const { memory, regs } = makeLoop();
    const result = runSmcPage(memory, regs, ENTRY, 0, 64, (_address, write) => !write);
    expect(result).toEqual({ pc: ENTRY + 5, flags: 0, retired: 1, quiet: false, writtenPages: new Set() });
    expect(regs[0]).toBe(1);
    expect(regs[1]).toBe(4);
    expect(memory.getUint32(ENTRY + 1, true)).toBe(1);
});

test("a protected SMC batch resumes at the next instruction when its budget runs out", () => {
    const { memory, regs } = makeLoop();
    const first = runSmcPage(memory, regs, ENTRY, 0, 2, () => true);
    expect(first.retired).toBe(2);
    expect(first.pc).toBe(ENTRY + 15);
    const rest = runSmcPage(memory, regs, first.pc, first.flags, 64, () => true);
    expect(rest.retired).toBe(14);
    expect(rest.pc).toBe(ENTRY + 18);
    expect(regs[0]).toBe(10);
});

test("a batch ends soon after the code has stopped writing to its page", () => {
    const { memory, regs } = makeLoop();
    memory.setUint32(ENTRY + 7, 0x3000, true);
    regs[1] = 1 << 20;
    const result = runSmcPage(memory, regs, ENTRY, 0, 1 << 20, () => true);
    expect([result.quiet, result.retired, [...result.writtenPages]]).toEqual([true, SMC_QUIET_INSNS, [3]]);
});

const LIMIT = 4 << 20, CODE = 0x40000, DATA = 0x60000, STACK = 0x18000, PORT = 0x1234;
const dword = (value: number) => [value & 255, (value >>> 8) & 255, (value >>> 16) & 255, value >>> 24];
const asset = (path: string) => Bun.file(new URL(`../../public/${path}`, import.meta.url)).arrayBuffer();
/** mov edx,PORT; out dx,eax */
const report = [0xba, ...dword(PORT), 0xef];

async function guest(target: WwtTarget) {
    const machine = new BottleShipMachine(await WwtCompiler.fromBytes(await asset("wwt-provider/wwt_abi11.wasm"), target), LIMIT);
    await machine.init();
    const state = machine.nativeAlloc(0x1000, 0x1000);
    const core = new WwtCpu(machine, LIMIT, await installWwtHypercall(machine, LIMIT, state, {
        hypercall: await asset("wwt-hypercall.wasm"), d3d9Arena: await asset("wwt-d3d9-arena.wasm"),
    }), state);
    let answer: number | undefined;
    core.setCodePermissionReader(() => true);
    core.io.register_write(PORT, null, undefined, undefined, value => { answer = value; core.requestYield(); });
    return {
        core, machine,
        run(code: number[], regs: Record<number, number>): number {
            core.mem8.set(code, CODE);
            core.enterProtectedMode({ eip: CODE, esp: STACK, gdtBase: 0, idtBase: 0 });
            for (const [reg, value] of Object.entries(regs)) core.reg32[Number(reg)] = value;
            for (let slice = 0; answer === undefined; slice++) {
                if (slice === 10_000) throw new Error("the guest does not finish");
                core.main_loop();
            }
            return answer;
        },
    };
}

test.each(["fast", "protected-flat"] as const)("a loop that changes its own key at every step decrypts its data (%s)", async target => {
    const { core, machine, run } = await guest(target);
    try {
        const count = 20_000, xorKey = CODE + 4, addKey = CODE + 9;
        const bswap = (v: number) => new DataView(Uint8Array.from(dword(v)).buffer).getUint32(0, false) | 0;
        const data = new Int32Array(core.mem8.buffer, DATA, count + 1);
        for (let i = 0; i <= count; i++) data[i] = Math.imul(i, 0x9e3779b1);
        const expected = data.slice();
        for (let i = count, x = 0x12345678, a = 0x0badcafe; i > 0; i--) {
            expected[i] = bswap(((expected[i]! ^ x) + a) | 0);
            x = (x - 0x3835682d) | 0;
            a = (bswap(a) + 1) | 0;
        }
        const loop = [
            0x8b, 0x04, 0x11,                                   // mov eax,[ecx+edx]
            0x35, ...dword(0x12345678),                         // xor eax,key
            0x05, ...dword(0x0badcafe),                         // add eax,key
            0x0f, 0xc8,                                         // bswap eax
            0x81, 0x2d, ...dword(xorKey), ...dword(0x3835682d), // sub dword [xorKey],n
            0x89, 0x04, 0x11,                                   // mov [ecx+edx],eax
            0xa1, ...dword(addKey), 0x0f, 0xc8, 0x40,           // mov eax,[addKey]; bswap eax; inc eax
            0xa3, ...dword(addKey),                             // mov [addKey],eax
            0x83, 0xe9, 0x04,                                   // sub ecx,4
        ];
        const code = [...loop, 0x75, 256 - loop.length - 2, 0x89, 0xc8, ...report];
        expect(run(code, { 1: count * 4, 2: DATA })).toBe(0);
        expect(data).toEqual(expected);
        expect(machine.translationStats.compiled).toBeLessThan(60);
    } finally { core.dispose(); }
});

test("code that switches between two variants keeps its translations", async () => {
    const { core, machine, run } = await guest("fast");
    try {
        let interpreted = 0;
        const hot = machine.onHotSmc!;
        machine.onHotSmc = (cpu, pc) => { interpreted++; return hot(cpu, pc); };
        const code = [
            0xb8, ...dword(1),                              // mov eax,1
            0x01, 0xc6,                                     // add esi,eax
            0x81, 0x35, ...dword(CODE + 1), ...dword(3),    // xor dword [CODE+1],3: 1, 2, 1, ...
            0x49, 0x75, 256 - 20,                           // dec ecx; jnz CODE
            0x89, 0xf0, ...report,                          // mov eax,esi
        ];
        expect(run(code, { 1: 1000, 6: 0 })).toBe(1500);
        expect(interpreted).toBe(0);
        expect(machine.translationStats.compiled).toBeLessThan(20);
        expect(machine.translationStats.relinked).toBeGreaterThan(900);
    } finally { core.dispose(); }
});
