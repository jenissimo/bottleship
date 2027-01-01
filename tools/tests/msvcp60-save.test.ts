import { expect, test } from "bun:test";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { ThunkGenerator } from "../../src/worker/core/thunking/thunk-generator";
import { Msvcp60 } from "../../src/worker/modules/msvcp60";
import { savestateParticipants } from "../../src/worker/savestate/participant";
import { decodeValue, encodeValue } from "../../src/worker/savestate/value-codec";

test("restoring VC6 runtime addresses rebinds exception construction to the saved guest tables", () => {
    const mem = new Uint8Array(0x20000);
    Mem.bind(() => mem);
    let next = 0x4000;
    const tg = new ThunkGenerator();
    tg.setBaseAddress(0x10000);
    const process = {
        memory: { alloc: (n: number) => { const p = next; next += n; return p; } },
        thunkGenerator: tg,
        getCurrentMemory: () => mem,
    };
    const mod = new Msvcp60();
    mod.initialize(process as never);
    const ctor = () => {
        mod.exports["??0bad_cast@std@@QAE@PBD@Z"]!({ ecx: 0x200 } as never, mem, [0]);
        return Mem.readUint32(0x200);
    };
    const remove = mod.registerSavestate();
    try {
        expect(savestateParticipants.coveredModules().has("msvcp60")).toBe(true);
        const p = savestateParticipants.all().find(x => x.id === "msvcp60")!;
        const table = ctor();
        const saved = decodeValue(encodeValue(p.capture({} as never)));
        p.verify!(saved, () => new Uint8Array());
        expect(() => p.verify!({ ...saved as Record<string, number>, refcntAddr: -1 }, () => new Uint8Array())).toThrow();
        mod.reregisterExports(process as never);
        expect(ctor()).not.toBe(table);
        p.restore(saved, {} as never);
        expect(ctor()).toBe(table);
        expect(p.capture({} as never)).toEqual(saved);
    } finally {
        remove();
    }
});
