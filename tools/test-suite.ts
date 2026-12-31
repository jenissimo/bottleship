/**
 * Canonical Bun suites. All generic tests stay in the normal suite. Tests that instantiate
 * the optional v86 CPU or inspect its compiler source run with the legacy checkout.
 */
import { existsSync } from "node:fs";
import { availableParallelism } from "node:os";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const legacyOnly = [
    "tools/aot/identity-envelope.test.mjs",
    "tools/aot/lib/inline-rotate.test.mjs",
    "tools/aot/lib/shufps-specialize.test.mjs",
    "tools/tests/cpu-views-legacy.test.ts",
    "tools/tests/crt-bsearch-exec.test.ts",
    "tools/tests/delphi-rtl-record-exec.test.ts",
    "tools/tests/fn-unit-exec.test.ts",
    "tools/tests/kernel32-fibers-exec.test.ts",
    "tools/tests/native-ftol-exec.test.ts",
    "tools/tests/native-splice-sjlj-exec.test.ts",
    "tools/tests/native-tls-hypercall.test.ts",
    "tools/tests/ntqit-stub.test.ts",
    "tools/tests/scheduler-self-suspend-exec.test.ts",
    "tools/tests/stub-trampolines-exec.test.ts",
    "tools/tests/tls-set-value-hypercall.test.ts",
];
const mixed = [
    "tools/tests/dll-thread-notify.test.ts",
    "tools/tests/jit-exec-density.test.ts",
    "tools/tests/jit-publications.test.ts",
    "tools/tests/teb-stubs.test.ts",
];

const args = process.argv.slice(2);
const legacy = args[0] === "--legacy";
if (legacy) args.shift();
const listed = [...legacyOnly, ...mixed];
const required = legacy ? [...listed, "vendor/v86/build/libv86.mjs", "vendor/v86/build/v86.wasm", "public/v86.wasm", "vendor/v86/src/cpu.js"] : listed;
for (const file of required) {
    if (!existsSync(resolve(root, file))) throw new Error(`Required ${legacy ? "legacy suite" : "test list"} input is absent: ${file}`);
}
// A time limit only ends a test that hangs: how long a good one takes depends on what else runs.
const command = [process.execPath, "test", "--timeout", "60000", "--path-ignore-patterns", "logs/**"];
if (legacy) {
    command.push(...listed.map(file => "./" + file));
} else {
    for (const file of legacyOnly) command.push("--path-ignore-patterns", file);
}

// Each group of fixtures has a process of its own, so its native buffers end with it. The groups
// run at the same time where the machine has the processors (validate-test-isolation.ts is what
// lets them), and print when they are done. Filtered runs, explicit shards and the small legacy
// suite keep a single process with the caller's original arguments.
const shards = !legacy && args.length === 0 ? 4 : 1;

async function run(options: readonly string[], label: string, stream: "inherit" | "pipe"): Promise<number> {
    const child = Bun.spawn([...command, ...options], {
        cwd: root,
        env: { ...process.env, BS_RUN_LEGACY_TESTS: legacy ? "1" : "0" },
        stdin: "inherit", stdout: stream, stderr: stream,
    });
    if (stream === "pipe") {
        const [out, err] = await Promise.all([child.stdout, child.stderr].map(text => new Response(text as ReadableStream).text()));
        console.log(`[suite] bun run ${label}\n${out}${err}`);
    }
    const code = await child.exited;
    if (code === 0 && !child.signalCode) return 0;
    console.error(`[suite] ${label} failed (${child.signalCode ?? `exit ${code}`})`);
    return code || 1;
}

if (shards === 1) process.exit(await run(args, legacy ? "test:legacy" : "test", "inherit"));
const waiting = Array.from({ length: shards }, (_, i) => `--shard=${i + 1}/${shards}`);
const codes: number[] = [];
async function next(): Promise<void> {
    for (let shard = waiting.shift(); shard; shard = waiting.shift()) codes.push(await run([shard], `test ${shard}`, "pipe"));
}
await Promise.all(Array.from({ length: Math.min(shards, availableParallelism()) }, next));
process.exitCode = codes.find(code => code !== 0) ?? 0;
