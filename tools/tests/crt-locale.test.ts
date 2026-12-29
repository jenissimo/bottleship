import { describe, expect, test } from "bun:test";
import { changeCrtLocale, crtLocaleName, LC_ALL, LC_COLLATE, LC_CTYPE, LC_TIME, resolveCrtLocale } from "../../src/worker/modules/crt-locale";
import { crtForEachTest, OUT } from "./helpers/booted-crt";

const LC_NUMERIC = 4;
const meaning = (name: string): string | null => { const found = resolveCrtLocale(name); return found && `${found.entry.name} ${found.codePage}`; };

describe("the locale that a name of setlocale means", () => {
    test("a language takes its first country, or the named one, and the ANSI page of the locale", () => {
        expect(["German", "german_Germany.1252", "deu", "German_Austria", "German_CHE", "de-DE", "English", "English_United Kingdom", "Russian", "Czech_Czech Republic.1250"].map(meaning))
            .toEqual(["de-DE 1252", "de-DE 1252", "de-DE 1252", "de-AT 1252", "de-CH 1252", "de-DE 1252", "en-US 1252", "en-GB 1252", "ru-RU 1251", "cs-CZ 1250"]);
    });
    test("the language and country strings of the documentation", () => {
        expect(["american", "english-uk", "english_britain", "chinese_hong-kong", "spanish", "Portuguese", "portuguese-brazilian", "norwegian", "belgian", "German_holland"].map(meaning))
            .toEqual(["en-US 1252", "en-GB 1252", "en-GB 1252", "zh-HK 950", "es-ES 1252", "pt-PT 1252", "pt-BR 1252", "nb-NO 1252", "nl-BE 1252", "de-DE 1252"]);
    });
    test("Chinese by the names of old and new versions of Windows", () => {
        expect(["Chinese", "chs", "cht", "Chinese_Taiwan.950", "Chinese (Traditional)_Taiwan.950", "Chinese (Simplified)_People's Republic of China.936"].map(meaning))
            .toEqual(["zh-CN 936", "zh-CN 936", "zh-TW 950", "zh-TW 950", "zh-TW 950", "zh-CN 936"]);
    });
    test("a code page alone is of the default locale, and one with a name replaces that of the locale", () => {
        expect([".1251", ".ACP", ".OCP", "Russian.866", "de-DE.UTF-8"].map(meaning)).toEqual(["en-US 1251", "en-US 1252", "en-US 437", "ru-RU 866", "de-DE 65001"]);
    });
    test("\"C\" and a name that Windows does not have mean no locale", () => {
        expect(["C", "Klingon", "Klingon_Germany", "ru_RU"].map(meaning)).toEqual([null, null, null, null]);
    });
});

describe("the categories of a locale", () => {
    const GERMAN_TIME = "LC_COLLATE=C;LC_CTYPE=C;LC_MONETARY=C;LC_NUMERIC=C;LC_TIME=German";
    test("a category that differs makes a list, and equal ones make a name again", () => {
        expect(changeCrtLocale("C", LC_TIME, "German")).toBe(GERMAN_TIME);
        expect([LC_ALL, LC_CTYPE, LC_TIME].map((category) => crtLocaleName(GERMAN_TIME, category))).toEqual([GERMAN_TIME, "C", "German"]);
        expect(changeCrtLocale(GERMAN_TIME, LC_TIME, "C")).toBe("C");
        expect(changeCrtLocale(GERMAN_TIME, LC_ALL, "French")).toBe("French");
    });
    test("LC_ALL takes a list back; a single category and a broken list are refused", () => {
        expect(changeCrtLocale("French", LC_ALL, GERMAN_TIME)).toBe(GERMAN_TIME);
        expect(changeCrtLocale("C", LC_ALL, "LC_TIME=German")).toBe(GERMAN_TIME);
        expect([changeCrtLocale("C", LC_COLLATE, GERMAN_TIME), changeCrtLocale("C", LC_ALL, "LC_TIME="), changeCrtLocale("C", LC_ALL, "LC_WRONG=German")]).toEqual([null, null, null]);
    });
});

describe("setlocale", () => {
    const guest = crtForEachTest();
    const { call, put, putWide, putWords, text, wide, errno } = guest;
    const set = (category: number, name: string | null) => { const at = call("setlocale", category, name === null ? 0 : put(name)); return at && text(at); };
    const tuesday = () => putWords(9, 5, 13, 29, 11, 126, 2, 362, 0);
    const time = (format: string) => { call("strftime", OUT, 100, put(format), tuesday()); return text(OUT); };

    test("answers with the name of the category, and strftime follows LC_TIME alone", () => {
        expect([set(LC_NUMERIC, "German"), set(LC_TIME, null), time("%A %B")]).toEqual(["German", "C", "Tuesday December"]);
        expect([set(LC_TIME, "German"), time("%A %B")]).toEqual(["German", "Dienstag Dezember"]);
        expect([set(LC_NUMERIC, "C"), time("%A %B")]).toEqual(["C", "Dienstag Dezember"]);
    });
    test("a program can save the locale, change it and put it back", () => {
        set(LC_ALL, "German");
        set(LC_NUMERIC, "C");
        const saved = text(call("setlocale", LC_ALL, 0));
        expect(saved).toBe("LC_COLLATE=German;LC_CTYPE=German;LC_MONETARY=German;LC_NUMERIC=C;LC_TIME=German");
        expect([set(LC_ALL, "C"), time("%a")]).toEqual(["C", "Tue"]);
        expect([set(LC_ALL, saved), time("%a")]).toEqual([saved, "Di."]);
        expect(wide(call("_wsetlocale", LC_ALL, 0))).toBe(saved);
    });
    test("letters above 0x7f follow LC_CTYPE alone", () => {
        set(LC_TIME, "German");
        expect(call("tolower", 0xc4)).toBe(0xc4);
        set(LC_CTYPE, "German");
        expect(call("tolower", 0xc4)).toBe(0xe4);
    });
    test("an unknown category is refused, and the same question keeps its text in the same place", () => {
        expect([set(6, "C"), errno(), call("_wsetlocale", -1, putWide("C")), errno()]).toEqual([0, 22, 0, 22]);
        expect(call("setlocale", LC_ALL, 0)).toBe(call("setlocale", LC_ALL, 0));
    });
    test("every name that setlocale takes has an answer in the time functions", () => {
        for (const name of ["German_Germany.1252", "Russian", "Japanese", "Klingon", "ru_RU.UTF-8", ".1252"]) {
            expect(set(LC_ALL, name)).toBe(name);
            expect(time("%A").length).toBeGreaterThan(2);
            for (const list of ["_Getdays", "_Getmonths", "_Gettnames"]) expect(call(list)).toBeGreaterThan(0);
        }
        expect(errno()).toBe(0);
        set(LC_ALL, "Klingon");
        expect(time("%A, %x %X")).toBe("Tuesday, 12/29/26 13:05:09");
    });
});
