import { expect, test } from "bun:test";
import { loadGuestDll } from "./helpers/guest-dll";
import { peWithImports } from "./helpers/pe-with-imports";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

/** A DLL with `check`, which compares ESP with itself and calls the check of /GZ with 1234h in EAX. */
function checkedDll(): Uint8Array {
    const file = peWithImports({ "msvcrt.dll": ["_chkesp"] }), view = new DataView(file.buffer);
    const raw = (rva: number) => rva - 0xe00, optional = 0x98, section = optional + 224;
    const words = (rva: number, ...values: number[]) => values.forEach((value, i) => view.setUint32(raw(rva) + i * 4, value, true));
    const slot = view.getUint32(raw(0x1000) + 16, true);
    view.setUint16(0x80 + 22, 0x2102, true);
    view.setUint32(section + 36, 0x60000060, true);
    view.setUint32(optional + 96, 0x1800, true);
    view.setUint32(optional + 100, 0x100, true);
    words(0x1800, 0, 0, 0, 0x1840, 1, 1, 1, 0x1830, 0x1834, 0x1838);
    words(0x1830, 0x1900, 0x1850, 0);
    file.set(new TextEncoder().encode("test.dll"), raw(0x1840));
    file.set(new TextEncoder().encode("check"), raw(0x1850));
    file.set([0xb8, 0x34, 0x12, 0, 0, 0x39, 0xe4, 0xff, 0x15], raw(0x1900)); // mov eax,1234h; cmp esp,esp; call [slot]
    words(0x1909, 0x400000 + slot);
    file[raw(0x190d)] = 0xc3;
    return file;
}

test("a function checked by _chkesp keeps its result", async () => {
    const guest = await loadGuestDll(checkedDll());
    try {
        expect(guest.call("check")).toBe(0x1234);
    } finally { await guest.dispose(); }
});