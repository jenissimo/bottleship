/**
 * The locale of the C runtime: one name for each category, and the locale of Windows that a name means.
 * https://learn.microsoft.com/en-us/cpp/c-runtime-library/reference/setlocale-wsetlocale
 * https://learn.microsoft.com/en-us/cpp/c-runtime-library/language-strings
 */
import { localeAnsiCodePage, localeInfo, localeText } from "./kernel32/locale-data";
import { findLocaleByLcid, findLocaleByName, installedLocaleLcids, type LocaleEntry, userDefaultLocale } from "./kernel32/locale-names";

export const LC_ALL = 0, LC_COLLATE = 1, LC_CTYPE = 2, LC_TIME = 5;
/** In the order of their numbers, which start at 1. */
const CATEGORIES = ["LC_COLLATE", "LC_CTYPE", "LC_MONETARY", "LC_NUMERIC", "LC_TIME"];
const isList = (locale: string): boolean => locale.startsWith("LC_");

function parseList(list: string, current: readonly string[]): string[] | null {
    const names = [...current];
    for (const part of list.split(";")) {
        const at = part.indexOf("="), category = CATEGORIES.indexOf(part.slice(0, at));
        if (category < 0 || at === part.length - 1) return null;
        names[category] = part.slice(at + 1);
    }
    return names;
}
const namesOf = (locale: string): string[] => {
    const c = CATEGORIES.map(() => "C");
    return isList(locale) ? parseList(locale, c) ?? c : c.fill(locale);
};

/** The answer of setlocale for a category. A `locale` is the answer for LC_ALL: one name, or a list when the categories differ. */
export function crtLocaleName(locale: string, category: number): string {
    return category === LC_ALL || !isList(locale) ? locale : namesOf(locale)[category - 1]!;
}

/** The locale after setlocale(category, requested), or null when it refuses the request. */
export function changeCrtLocale(locale: string, category: number, requested: string): string | null {
    let names: string[] | null = namesOf(locale);
    if (category === LC_ALL) names = isList(requested) ? parseList(requested, names) : names.fill(requested);
    else if (isList(requested)) return null;
    else names[category - 1] = requested;
    if (!names) return null;
    return names.every((name) => name === names![0]) ? names[0]! : CATEGORIES.map((category, i) => `${category}=${names![i]}`).join(";");
}

/** The language strings that are no English name and no abbreviation of Windows, or that mean another country than its first. */
const LANGUAGES: Record<string, string> = {
    american: "en-US", "american english": "en-US", "american-english": "en-US", "english-american": "en-US", "english-us": "en-US",
    "english-usa": "en-US", us: "en-US", usa: "en-US", "english-uk": "en-GB", uk: "en-GB", australian: "en-AU", "english-aus": "en-AU",
    canadian: "en-CA", "english-can": "en-CA", "english-nz": "en-NZ", chinese: "zh-CN", "chinese-simplified": "zh-CN", "chinese-traditional": "zh-TW",
    belgian: "nl-BE", "dutch-belgian": "nl-BE", "french-belgian": "fr-BE", "french-canadian": "fr-CA", "french-swiss": "fr-CH",
    "german-austrian": "de-AT", "german-swiss": "de-CH", "italian-swiss": "it-CH", norwegian: "nb-NO", "norwegian-bokmal": "nb-NO",
    "norwegian-nynorsk": "nn-NO", portuguese: "pt-PT", "portuguese-brazilian": "pt-BR", spanish: "es-ES", esp: "es-ES",
    "spanish-mexican": "es-MX", "spanish-modern": "es-ES",
};
/** The country strings that are no English name of Windows, with the abbreviation of the country. */
const COUNTRIES: Record<string, string> = {
    america: "usa", "united-states": "usa", britain: "gbr", england: "gbr", "great britain": "gbr", uk: "gbr", "united-kingdom": "gbr",
    holland: "nld", "pr china": "chn", "pr-china": "chn", "people's republic of china": "chn", "hong kong": "hkg", "hong-kong": "hkg",
    "new-zealand": "nzl", "south korea": "kor", "south-korea": "kor", czech: "cze", "czech republic": "cze", slovak: "svk",
};

const SENGLANGUAGE = 0x1001, SABBREVLANGNAME = 0x0003, SENGCOUNTRY = 0x1002, SABBREVCTRYNAME = 0x0007, SISO3166CTRYNAME = 0x005a, IDEFAULTCODEPAGE = 0x000b;

function findLanguage(language: string, country: string): LocaleEntry | undefined {
    const is = (entry: LocaleEntry, type: number, value: string): boolean => localeText(entry, type)?.toLowerCase() === value;
    /** Without the script or the form, which older versions of Windows did not have in the name. */
    const plain = (name: string): string => name.replace(/ \(.*\)$/, "");
    const name = (entry: LocaleEntry): string => plain(localeText(entry, SENGLANGUAGE)!.toLowerCase());
    const locales = installedLocaleLcids().map((lcid) => findLocaleByLcid(lcid)!).filter((entry) => !entry.neutral && !entry.alternateSort);
    const known = LANGUAGES[language] ?? LANGUAGES[plain(language)];
    const found = locales.find((entry) => is(entry, SENGLANGUAGE, language) || is(entry, SABBREVLANGNAME, language))
        ?? (known ? undefined : locales.find((entry) => name(entry) === plain(language)));
    const first = LANGUAGES[language] ? findLocaleByName(LANGUAGES[language]!) : found ?? (known ? findLocaleByName(known) : undefined);
    if (!first || !country) return first;
    const code = COUNTRIES[country] ?? country;
    return locales.find((entry) => name(entry) === name(first)
        && (is(entry, SENGCOUNTRY, country) || is(entry, SABBREVCTRYNAME, code) || is(entry, SISO3166CTRYNAME, code))) ?? first;
}

/**
 * The locale that "language[_country[.code page]]", ".code page" or a name like de-DE means, with the code page of
 * its narrow text. Null for "C" and for a name that Windows has no locale for.
 */
export function resolveCrtLocale(name: string): { entry: LocaleEntry; codePage: number } | null {
    if (name === "C") return null;
    const [, place, page] = /^(.*?)(?:\.(\d+|acp|ocp|utf-?8))?$/i.exec(name)!;
    const at = place!.indexOf("_"), language = (at < 0 ? place! : place!.slice(0, at)).toLowerCase();
    const country = at < 0 ? "" : place!.slice(at + 1).toLowerCase();
    let entry = language ? findLanguage(language, country) : userDefaultLocale();
    if (!entry && at < 0 && /^[a-z]{2,3}(-[a-z0-9]+)*$/.test(language)) entry = findLocaleByName(language)?.specific;
    if (!entry) return null;
    const named = page?.toLowerCase();
    const codePage = named === undefined || named === "acp" ? localeAnsiCodePage(entry, 0)
        : named === "ocp" ? localeInfo(entry, IDEFAULTCODEPAGE) as number : named.startsWith("utf") ? 65001 : Number(named);
    return { entry, codePage };
}
