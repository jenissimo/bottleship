import { describe, expect, test } from "bun:test";
import { Crtdll, CRTDLL_FIELDS } from "../../src/worker/modules/crtdll";
import { coverageRefusal } from "../../src/worker/savestate/session";
import { encodeValue } from "../../src/worker/savestate/value-codec";

type Internals = Record<string, unknown>;

describe("crtdll participant", () => {
    test("a program that uses crtdll can be saved", () => {
        const target = { touchedModules: () => ["crtdll.dll"] };
        const remove = new Crtdll().registerSavestate();
        try { expect(coverageRefusal(target)).toBeNull(); } finally { remove(); }
        expect(coverageRefusal(target)).toBe("savestate: no participant captures crtdll");
    });

    test("every instance field has a policy", () => {
        expect(Object.keys(new Crtdll()).sort()).toEqual(Object.keys(CRTDLL_FIELDS).sort());
    });

    test("rand seed, locale, allocations and open files survive a round trip", () => {
        const boot = { errnoAddr: 0x100, pctypeAddr: 0x200, mbCurMaxAddr: 0x300, adjustFdivAddr: 0x400, qsortCodeAddr: 0x500 };
        const a = new Crtdll() as Crtdll & Internals;
        Object.assign(a, boot, { randSeed: 0x1234567, localeAddr: 0x900, currentLocale: "German_Germany.1252", fdNext: 6 });
        (a.crtAllocations as Map<number, number>).set(0x7000, 48);
        (a.fds as Map<number, unknown>).set(5, { kind: "file", path: "/rom/data.pak", position: 4096, access: 1, source: "rom", sequentialFlag: true });
        const saved = a.captureSavestate();
        expect(() => encodeValue(saved as never)).not.toThrow();
        const b = new Crtdll() as Crtdll & Internals;
        Object.assign(b, boot);
        b.restoreSavestate(saved);
        expect([b.randSeed, b.currentLocale, b.localeAddr, b.fdNext]).toEqual([0x1234567, "German_Germany.1252", 0x900, 6]);
        expect([...(b.crtAllocations as Map<number, number>)]).toEqual([[0x7000, 48]]);
        expect((b.fds as Map<number, unknown>).get(5)).toEqual({ kind: "file", path: "/rom/data.pak", position: 4096, access: 1, source: "rom", sequentialFlag: true });
    });

    test("a different boot layout is refused", () => {
        const a = new Crtdll() as Crtdll & Internals;
        Object.assign(a, { errnoAddr: 0x100 });
        const saved = a.captureSavestate();
        const b = new Crtdll() as Crtdll & Internals;
        Object.assign(b, { errnoAddr: 0x104 });
        expect(() => b.restoreSavestate(saved)).toThrow("crtdll: errnoAddr booted at 0x104");
    });
});
