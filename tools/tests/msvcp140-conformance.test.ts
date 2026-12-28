/**
 * conform.dll (fixtures/msvcp140) uses the C++ streams, locales and exceptions as a program built
 * with Visual Studio does, with half of their code compiled into it. What it says over our
 * MSVCP140 must be what it says over the library of Windows, which expected.txt records.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { MSVCP140_EXPORTS } from "../../src/worker/api/msvcp140-exports";
import { savestateParticipants } from "../../src/worker/savestate/participant";
import { loadGuestDll, type GuestDll } from "./helpers/guest-dll";
import { preserveMemBinding, preserveSavestateParticipants } from "./helpers/scoped-process-state";

preserveMemBinding();
preserveSavestateParticipants();

const fixture = (name: string) => Bun.file(new URL(`./fixtures/msvcp140/${name}`, import.meta.url));
const lines = async (name: string) => (await fixture(name).text()).replaceAll("\r\n", "\n").split("\n");
const TEXT_BYTES = 1 << 17;
let dll: GuestDll;

beforeAll(async () => { dll = await loadGuestDll(await fixture("conform.dll").bytes()); });
afterAll(() => dll?.dispose());

function conform(): string[] {
    const out = dll.allocate(TEXT_BYTES), path = dll.allocate(0x100);
    dll.memory().set(new TextEncoder().encode("C:\\streams.bin\0"), path);
    const length = dll.call("conform", out, TEXT_BYTES, path);
    return new TextDecoder("latin1").decode(dll.memory().slice(out, out + length)).split("\n");
}

test("the streams say what they say on Windows", async () => {
    expect(conform()).toEqual(await lines("expected.txt"));
    expect(dll.process.dispatcher.callbackManager!.getPendingCount()).toBe(0);
});

test("a saved state brings the streams back where they were in memory", async () => {
    const module = dll.msvcp140 as unknown as { runtime: { statics: { base: number } }; registerSavestate(): () => void };
    const unregister = module.registerSavestate();
    try {
        const participant = savestateParticipants.all().find(({ id }) => id === "msvcp140")!;
        const state = structuredClone(participant.capture({} as never)) as { base: number };
        expect(state.base).toBe(module.runtime.statics.base);
        expect(() => participant.verify!({ base: -1 }, {} as never)).toThrow("data section");
        // A new process has put the data elsewhere before the state arrives.
        dll.msvcp140.reregisterExports(dll.process);
        expect(module.runtime.statics.base).not.toBe(state.base);
        participant.verify!(state, {} as never);
        participant.restore(state, {} as never);
        expect(module.runtime.statics.base).toBe(state.base);
        // The program counts its callbacks over both runs.
        const others = (said: string[]): string[] => said.filter(line => !line.startsWith("callbacks "));
        expect(others(conform())).toEqual(others(await lines("expected.txt")));
    } finally { unregister(); }
});

test("a member function pops what the one of the DLL pops", async () => {
    // popped-bytes.txt has the operand of the RET that ends each function of the real DLL.
    const popped = new Map((await lines("popped-bytes.txt")).filter(Boolean).map(line => {
        const [bytes, name] = line.split(" ") as [string, string];
        return [name, bytes];
    }));
    expect(popped.size).toBe(MSVCP140_EXPORTS.length);
    for (const { name, bytes, cdecl } of MSVCP140_EXPORTS) {
        const real = popped.get(name);
        // Some functions end in a jump or throw, so they have no RET to read.
        if (/^\d+$/.test(real!)) expect([name, cdecl ? 0 : bytes]).toEqual([name, Number(real)]);
    }
});

test("every export has its own name and a handler, and every slot of a vtable leads to code of the module", () => {
    // Stubs are looked up in lower case.
    expect(new Set(MSVCP140_EXPORTS.map(({ name }) => name.toLowerCase())).size).toBe(MSVCP140_EXPORTS.length);
    for (const { name } of MSVCP140_EXPORTS) expect([name, typeof dll.msvcp140.exports[name]]).toEqual([name, "function"]);
    const { thunkGenerator: generator } = dll.process, slots: Record<string, number> = { ostream: 1, ios: 1, streambuf: 15, istream: 1, iostream: 1 };
    for (const [name, count] of Object.entries(slots)) {
        for (const char of ["D", "_W"]) {
            const table = generator.getDataExportAddress("msvcp140", `??_7?$basic_${name}@${char}U?$char_traits@${char}@std@@@std@@6B@`)!;
            for (let slot = 0; slot < count; slot++) {
                const stub = generator.getStubByAddress(dll.view().getUint32(table + slot * 4, true));
                expect([name, slot, typeof dll.msvcp140.exports[stub?.functionName ?? ""]]).toEqual([name, slot, "function"]);
            }
        }
    }
});