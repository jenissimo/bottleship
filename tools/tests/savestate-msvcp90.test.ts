import { expect, test } from "bun:test";
import type { Process } from "../../src/worker/core/process";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { Msvcp90 } from "../../src/worker/modules/msvcp90";
import { savestateParticipants, type CaptureContext, type RestoreContext } from "../../src/worker/savestate/participant";
import { decodeValue, encodeValue } from "../../src/worker/savestate/value-codec";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

test("MSVCP90 rebinds ymath data exports to their saved guest addresses", async () => {
    const ram = new Uint8Array(0x1000);
    Mem.bind(() => ram, (addr, size) => addr >= 0 && addr + size <= ram.length);
    let nextAddress = 0x100;
    const addresses = new Map<string, number>();
    const process = {
        memory: { alloc: () => { const address = nextAddress; nextAddress += 0x100; return address; } },
        thunkGenerator: {
            registerDataExport(_module: string, name: string, address: number) {
                addresses.set(name, address);
            },
        },
    } as unknown as Process;
    const original = new Msvcp90();
    original.reregisterExports(process);
    const savedAddresses = new Map(addresses);
    const unregisterOriginal = original.registerSavestate();
    try {
        const originalParticipant = savestateParticipants.all().find(participant => participant.id === "msvcp90")!;
        const state = decodeValue(encodeValue(originalParticipant.capture({} as CaptureContext)));
        const restored = new Msvcp90();
        restored.reregisterExports(process);
        expect(addresses.get("_FInf")).toBe(0x200);
        const unregisterRestored = restored.registerSavestate();
        try {
            const participant = savestateParticipants.all().find(participant => participant.id === "msvcp90")!;
            expect(participant.covers).toEqual(["msvcp90"]);
            await participant.verify!(state, () => { throw new Error("unexpected blob"); });
            await participant.restore(state, {} as RestoreContext);
            addresses.clear();
            restored.reregisterExports(process);
            expect(addresses).toEqual(savedAddresses);
            expect(nextAddress).toBe(0x300);
        } finally {
            unregisterRestored();
        }
    } finally {
        unregisterOriginal();
    }
});
