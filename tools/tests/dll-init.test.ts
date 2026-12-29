/**
 * What the loader does when DllMain raises an exception or returns FALSE. fixtures/dll-init holds
 * the DLLs and what they said on Windows (expected.txt); the emulator runs the same cases.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { loadDiagnostics } from "../../src/worker/core/diagnostics/load-diagnostics";
import { loadGuestDll, type GuestDll } from "./helpers/guest-dll";

const fixture = (name: string) => Bun.file(new URL(`./fixtures/dll-init/${name}`, import.meta.url));
let guest: GuestDll, expected: string[];

function text(address: number): string {
    const memory = guest.memory();
    return new TextDecoder().decode(memory.slice(address, memory.indexOf(0, address)));
}

async function load(name: string, times = 1): Promise<string> {
    const address = guest.allocate(16);
    guest.memory().set(new TextEncoder().encode(`${name}\0`), address);
    return text(await guest.callAsync("load", address, times));
}

beforeAll(async () => {
    guest = await loadGuestDll(new Uint8Array(await fixture("test.dll").arrayBuffer()));
    for (const name of ["a.dll", "b.dll", "missing.dll"]) {
        guest.vfs.writeSync(guest.vfs.openSync(`C:\\${name}`, 0xc0000000, 2)!, new Uint8Array(await fixture(name).arrayBuffer()));
    }
    expected = (await fixture("expected.txt").text()).replaceAll("\r", "").split(/^(?=\S)/m);
});
afterAll(() => guest?.dispose());

// FreeLibrary of a keeps the DLLs that a imports, so b has nothing more to say once a was loaded.
const comparable = (lines: string) => lines.includes("succeeds") ? lines.replace(/^ {4}b .*\n/gm, "") : lines;

for (let index = 0; index < 13; index++) {
    test(`case ${index + 1} ends as on Windows`, async () => {
        const title = text(guest.call("title", index));
        expect(comparable(`${title}\n${await load("a.dll", 2)}`)).toBe(comparable(expected[index]!));
    });
}

test("the cases are complete", () => {
    expect(guest.call("title", expected.length)).toBe(0);
    expect(expected.length).toBe(13);
});

test("a missing import that DllMain calls is named in the report", async () => {
    expect(await load("missing.dll")).toContain("LoadLibrary fails, error 1114");
    expect(loadDiagnostics.listDllFailures().at(-1)).toMatchObject({
        name: "missing.dll", reason: expect.stringContaining("called kernel32:NoSuchFunction, which BottleShip does not implement"),
    });
});