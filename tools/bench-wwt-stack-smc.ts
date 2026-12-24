/** bun tools/bench-wwt-stack-smc.ts [pushes] [pairs]. Measures warm ABI11 execution only. */
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { cpus } from "node:os";
import { BottleShipMachine } from "../src/worker/wwt/machine";
import { WwtCompiler } from "../src/worker/wwt/translator";

const pushes = Number(process.argv[2] ?? 50_000), pairs = Number(process.argv[3] ?? 8);
assert(Number.isInteger(pushes) && pushes >= 1 && pushes <= 1_000_000);
assert(Number.isInteger(pairs) && pairs >= 2 && pairs <= 100 && pairs % 2 === 0);
const limit = 4 << 20, stack = 0x18000, esp = stack + 0x800, trampoline = stack + 0x100, entry = 0x20000;
const stub = Uint8Array.of(0x43, 0xc3); // inc ebx; ret
const loop = Uint8Array.of(
    0x51, 0x5a, 0x01, 0xd0,    // push ecx; pop edx; add eax, edx
    0x46, 0x49, 0x75, 0xf8,    // inc esi; dec ecx; jnz loop
    0xe9, 0, 0, 0, 0,          // jmp trampoline
);
new DataView(loop.buffer).setInt32(9, trampoline - (entry + loop.length), true);
const provider = new URL("../public/wwt-provider/wwt_abi11.wasm", import.meta.url);
const compiler = await WwtCompiler.fromBytes(await Bun.file(provider).arrayBuffer(), "fast");
assert.equal(compiler.abi.version, 11);

async function sample(keep: boolean) {
    const machine = new BottleShipMachine(compiler, limit);
    const flags = globalThis as { __wwtKeepStackCode?: boolean; __wwtKeepGuestStackCode?: boolean };
    const { __wwtKeepStackCode, __wwtKeepGuestStackCode } = flags;
    try {
        flags.__wwtKeepStackCode = flags.__wwtKeepGuestStackCode = keep;
        await machine.init();
        const cpu = machine.newCpu(), { GPR, PREEMPT_AT } = machine.abi.cpu;
        const memory = new Uint8Array(machine.memory.buffer);
        const regs = new Uint32Array(memory.buffer, cpu + GPR, 8);
        const words = new Uint32Array(memory.buffer);
        memory.set(stub, trampoline);
        machine.registerTransientCode(trampoline, trampoline + stub.length);
        memory.set(loop, entry);
        // Stores by writable code are checked at once, stores by read-only code only later.
        machine.canWriteCode = address => address === stack || address === entry;
        words[esp / 4] = machine.stopAddress;
        // Static tick throughout. Any preemption or exception fails the run.
        words[(cpu + PREEMPT_AT) / 4] = 1000;
        regs[4] = esp;
        assert.equal(machine.run(cpu, trampoline), machine.stopAddress);
        assert.equal(regs[3], 1);
        const traffic = (n: number) => {
            regs.set([0, n, 0, 0, esp, 0, 0, 0]);
            words[esp / 4 - 1] = 0;
            const start = performance.now();
            const next = machine.run(cpu, entry);
            const ms = performance.now() - start;
            assert.equal(next, machine.stopAddress);
            assert.deepEqual([...regs], [(n * (n + 1) / 2) >>> 0, 0, 1, 1, esp + 4, 0, n, 0]);
            assert.equal(words[esp / 4 - 1], 1);
            assert.ok(machine.lookup(trampoline));
            return ms;
        };
        traffic(16);
        const stats = machine.translationStats;
        const { smcPageChecks, smcStackEvictions, relinked, compiled } = stats;
        const ms = traffic(pushes);
        const checks = stats.smcPageChecks - smcPageChecks;
        const evictions = stats.smcStackEvictions - smcStackEvictions;
        const reuses = stats.relinked - relinked;
        assert.deepEqual([checks, evictions, reuses, stats.compiled - compiled], keep ? [pushes, 0, 0, 0] : [0, 1, 1, 0]);
        return { keep, ms, checks, evictions, reuses };
    } finally {
        Object.assign(flags, { __wwtKeepStackCode, __wwtKeepGuestStackCode });
        machine.dispose();
    }
}

const rows: ({ pair: number } & Awaited<ReturnType<typeof sample>>)[] = [];
for (let pair = -2; pair < pairs; pair++) {
    for (const keep of pair % 2 ? [false, true] : [true, false]) {
        rows.push({ pair, ...await sample(keep) });
    }
}
function summary(keep: boolean) {
    const ms = rows.filter(r => r.pair >= 0 && r.keep === keep).map(r => r.ms);
    const median = (xs: number[]) => {
        xs.sort((a, b) => a - b);
        return (xs[pairs / 2 - 1] + xs[pairs / 2]) / 2;
    };
    const medianMs = median(ms);
    return { medianMs, minMs: ms[0], maxMs: ms[pairs - 1], madMs: median(ms.map(t => Math.abs(t - medianMs))) };
}
const config = { pushes, pairs, limit, stack, esp, entry, trampoline, flags: compiler.flags(limit, false, true) };
const workload = createHash("sha256").update(stub).update(loop).update(JSON.stringify(config)).digest("hex");
const runtime = createHash("sha256").update(await Bun.file(import.meta.path).bytes());
for (const file of ["machine", "translator", "idle-translations"]) {
    runtime.update(await Bun.file(new URL(`../src/worker/wwt/${file}.ts`, import.meta.url)).bytes());
}
console.log(JSON.stringify({ config, workload, runtime: runtime.digest("hex"), provider: compiler.cacheId, bun: Bun.version, cpu: cpus()[0].model.trim(),
    platform: process.platform, arch: process.arch, warmupPairs: 2, rows, retained: summary(true), retired: summary(false) }));
