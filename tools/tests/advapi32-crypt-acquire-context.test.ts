import { afterEach, beforeEach, expect, test } from "bun:test";
import { Advapi32 } from "../../src/worker/modules/advapi32";
import type { Process } from "../../src/worker/core/process";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { System } from "../../src/worker/core/system";
import { advapi32Module } from "../../src/worker/api/advapi32.api";

const system = System.getInstance() as any;
const saved = { process: system.process, scheduler: system.scheduler };
const memory = new Uint8Array(0x4000);
const objects = new Map<number, unknown>();
let lastError = -1;
let advapi: Advapi32;

beforeEach(() => {
    memory.fill(0);
    objects.clear();
    const validateRange = (address: number, size: number) => address >= 0x1000 && address + size <= memory.length;
    const process = {
        addressSpace: { validateRange },
        resourceProvider: {
            registerKernelObject: (o: unknown) => { const h = 0x40000 + objects.size * 4; objects.set(h, o); return h; },
            unregisterKernelObject: (h: number) => objects.delete(h),
        },
    } as unknown as Process;
    system.process = process;
    system.scheduler = { ...(saved.scheduler ?? {}), setLastError: (e: number) => { lastError = e; } };
    Mem.bind(() => memory, validateRange);
    advapi = new Advapi32();
    advapi.initialize(process);
});
afterEach(() => { system.process = saved.process; system.scheduler = saved.scheduler; });

function wide(address: number, text: string) {
    for (let i = 0; i < text.length; i++) { memory[address + i * 2] = text.charCodeAt(i); memory[address + i * 2 + 1] = 0; }
}

test("CryptAcquireContextW hands out a provider handle like the A variant", () => {
    wide(0x2000, "Mono");
    wide(0x2100, "Microsoft Base Cryptographic Provider v1.0");
    expect(advapi.exports.CryptAcquireContextW({} as never, memory, [0x1800, 0x2000, 0x2100, 1, 0xf0000000] as never)).toEqual({ value: 1, stackCleanup: 20 });
    const handle = new DataView(memory.buffer).getUint32(0x1800, true);
    expect(objects.get(handle)).toEqual({ kind: "crypt_prov", container: "Mono", provider: "Microsoft Base Cryptographic Provider v1.0", provType: 1, flags: 0xf0000000 });
    expect(lastError).toBe(0);
    expect(advapi.exports.CryptAcquireContextW({} as never, memory, [0, 0, 0, 1, 0] as never)).toEqual({ value: 0, stackCleanup: 20 });
    expect(lastError).toBe(87);
    expect(advapi32Module.functions!.find(f => f.name === "CryptAcquireContextW")!.onUnimplemented).toBeUndefined();
});
