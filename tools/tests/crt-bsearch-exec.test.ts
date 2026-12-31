import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { ensureNativeCBsearch } from "../../src/worker/modules/crt-cbsearch";

test("bsearch returns the matching record even if cmp reuses its argument slots", async () => {
    const base = 0x100000, end = base + 0x10000;
    const search = base + 0x1000, cmp = base + 0x1200, table = base + 0x1400;
    const stack = end - 16, result = base + 0x1600;
    const mem = new Uint8Array(end);
    const dv = new DataView(mem.buffer);
    [0x1badb002, 0x10000, -0x1badb002 - 0x10000, base, base, end, end, base + 64]
        .forEach((v, i) => dv.setUint32(base + 4 * i, v, true));
    ensureNativeCBsearch({
        resetGeneration: -42, memory: { alloc: () => search }, getCurrentMemory: () => mem,
    } as unknown as Parameters<typeof ensureNativeCBsearch>[0]);
    // cmp(key, record) compares the first DWORD and writes the value back over arg 2.
    mem.set([
        0x8b, 0x44, 0x24, 4, 0x8b, 0x00,
        0x8b, 0x54, 0x24, 8, 0x8b, 0x12,
        0x89, 0x54, 0x24, 8, 0x29, 0xd0, 0xc3,
    ], cmp);
    const keys = [10, 30, 50, 20, 70];
    [10, 30, 50].forEach((n, i) => dv.setUint32(table + i * 8, n, true));
    const code = [0xbc];
    const word = (n: number) => code.push(n & 255, n >>> 8 & 255, n >>> 16 & 255, n >>> 24);
    word(stack);
    keys.forEach((key, i) => {
        const address = table + 64 + i * 4;
        dv.setUint32(address, key, true);
        for (const arg of [cmp, 8, 3, table, address]) { code.push(0x68); word(arg); }
        code.push(0xb8); word(search);
        code.push(0xff, 0xd0, 0x83, 0xc4, 20, 0xa3); word(result + i * 4);
    });
    code.push(0x89, 0xe0, 0xa3); word(result + 20);
    code.push(0xfa, 0xf4);
    mem.set(code, base + 64);

    const build = fileURLToPath(new URL("../../vendor/v86/build/", import.meta.url));
    const { V86 } = await import(build + "libv86.mjs");
    const em = new V86({ autostart: false, memory_size: 16 << 20, wasm_path: build + "v86.wasm", log_level: 0 });
    try {
        await new Promise<void>(r => em.add_listener("emulator-loaded", r));
        const cpu = em.v86.cpu;
        cpu.reboot_internal();
        cpu.reset_memory();
        cpu.load_multiboot(mem.slice(base).buffer);
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("guest did not halt")), 3000);
            em.bus.register("cpu-event-halt", () => { clearTimeout(timer); em.stop(); resolve(); });
            em.run();
        });
        expect(Array.from({ length: 6 }, (_, i) => cpu.read32s(result + 4 * i))).toEqual([
            table, table + 8, table + 16, 0, 0, stack,
        ]);
    } finally {
        await em.destroy();
    }
});
