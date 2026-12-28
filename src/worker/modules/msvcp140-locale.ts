/**
 * std::locale of the VS2015+ library: the implementation object with its table of facets, the
 * facets ctype and codecvt, _Locinfo, _Yarn and _Lockit.
 *
 * A locale holds a facet only once somebody asked for it (use_facet in the program makes it
 * through _Getcat) or put it there. Without one the "C" facet answers, so nothing here makes a
 * facet to use it. Locales with another name are accepted and behave like "C".
 */
import { Mem } from "../core/memory/mem-accessor";
import { enterGuestLock, leaveGuestLock } from "./crt-guest-lock";
import {
    CHAR, CHAR_KINDS, CODECVT, CODECVT_SLOT, CTYPE, CTYPE_SLOT, FACET, IOS_BASE, LOCALE, LOCIMP, WCHAR, WCTYPE_SLOT, set32, set8, u32, u8,
    type CharKind,
} from "./msvcp140-layout";
import { writeText, type Frame, type Handler, type Handlers, type Routine, type Runtime } from "./msvcp140-runtime";

/** What _Getcat answers, and the bit of a category in a mask. */
const CTYPE_CATEGORY = 2, NUMERIC_CATEGORY = 4;
const ALL_CATEGORIES = 0x3f;
const CATEGORY_FACETS: Array<[bit: number, facets: string[]]> = [
    [0x01, ["collate"]], [0x02, ["ctype", "codecvt"]], [0x04, ["money_get", "money_put", "moneypunct", "moneypunctIntl"]],
    [0x08, ["num_get", "num_put", "numpunct"]], [0x10, ["time_get", "time_put"]], [0x20, ["messages"]],
];
const MIN_FACETS = 40;
const OK = 0, PARTIAL = 1, ERROR = 2, NOCONV = 3;
const SPACE = 0x08;
const LOCALE_LOCK = 0;

/** Languages that setlocale knows by name. @transient(a constant table, never written) */
const LANGUAGES = new Set(("afrikaans albanian american arabic armenian australian azeri basque belarusian belgian bulgarian canadian catalan "
    + "chinese chinese-simplified chinese-traditional croatian czech danish dutch english english-american english-uk english-us estonian "
    + "faroese farsi finnish french french-canadian georgian german german-austrian german-swiss greek hebrew hindi hungarian icelandic "
    + "indonesian irish italian japanese kazakh korean latvian lithuanian macedonian malay norwegian polish portuguese portuguese-brazilian "
    + "romanian russian serbian slovak slovenian spanish spanish-mexican swedish thai turkish ukrainian urdu uzbek vietnamese").split(" "));

/** Whether setlocale would take the name: "", "C", a code page, a tag like en-US, or a language with an optional country. */
function isLocaleName(name: string): boolean {
    return name === "" || name === "C" || name === "POSIX" || /^\.[\w-]+$/.test(name) || /^[a-z]{2,3}([-_][a-z]{2,4}){0,2}(\.[\w-]+)?$/i.test(name)
        || name.startsWith("LC_") || LANGUAGES.has(name.split(/[_.]/, 1)[0]!.toLowerCase());
}

const inRange = (c: number, first: number): boolean => c >= first && c < first + 26;
/** The "C" locale knows the letters of ASCII only. */
const lower = (c: number): number => inRange(c, 0x41) ? c + 32 : c;
const upper = (c: number): number => inRange(c, 0x61) ? c - 32 : c;
export const isAsciiSpace = (c: number): boolean => c === 0x20 || (c >= 9 && c <= 13);

export class Locales {
    constructor(private readonly rt: Runtime) {}

    // ---- the implementation object ----

    /** The implementation behind a locale object, and behind the locale that a stream or a buffer points to. */
    of(locale: number): number { return u32(locale + LOCALE.implementation); }
    ofStream(ios: number): number { return this.of(u32(ios + IOS_BASE.locale)); }

    private newImplementation(transparent: boolean): number {
        const at = this.rt.allocate(LOCIMP.size);
        this.construct(at, transparent, 0, 0);
        this.setName(at, "*");
        return at;
    }

    private construct(at: number, transparent: boolean, categories: number, count: number): void {
        Mem.writeBytes(at, new Uint8Array(LOCIMP.size));
        set32(at, this.rt.statics.vtables["locimp"]!);
        set32(at + FACET.refs, 1);
        set8(at + LOCIMP.transparent, transparent ? 1 : 0);
        set32(at + LOCIMP.categories, categories);
        set32(at + LOCIMP.count, count);
    }

    private copyConstruct(at: number, from: number): number {
        const count = u32(from + LOCIMP.count);
        this.construct(at, u8(from + LOCIMP.transparent) !== 0, u32(from + LOCIMP.categories), count);
        this.setName(at, this.name(from));
        if (count) {
            const table = this.rt.allocate(count * 4), old = u32(from + LOCIMP.facets);
            set32(at + LOCIMP.facets, table);
            for (let i = 0; i < count; i++) {
                const facet = u32(old + i * 4);
                set32(table + i * 4, facet);
                if (facet) this.retain(facet);
            }
        }
        return at;
    }

    private *destroy(f: Frame, at: number): Routine<void> {
        const table = u32(at + LOCIMP.facets);
        for (let i = u32(at + LOCIMP.count); i-- > 0;) yield* this.release(f, u32(table + i * 4));
        this.rt.free(table);
        this.rt.free(u32(at + LOCIMP.name));
        set32(at + LOCIMP.facets, 0);
        set32(at + LOCIMP.count, 0);
        set32(at + LOCIMP.name, 0);
    }

    name(implementation: number): string {
        return this.rt.msvcrt.readGuestCString(u32(implementation + LOCIMP.name) || implementation + LOCIMP.name + 4, 0x400);
    }

    private setName(at: number, name: string): void {
        this.rt.free(u32(at + LOCIMP.name));
        const text = this.rt.allocate(name.length + 1);
        writeText(text, name);
        set32(at + LOCIMP.name, text);
    }

    retain(facet: number): number { set32(facet + FACET.refs, u32(facet + FACET.refs) + 1); return facet; }

    *release(f: Frame, facet: number): Routine<void> {
        if (!facet) return;
        const left = u32(facet + FACET.refs) - 1;
        set32(facet + FACET.refs, left);
        if (left === 0) yield* f.virtual(facet, 0, [1]);
    }

    /** The current global locale. The first use makes it, and it is the classic one then. */
    global(): number {
        const { statics } = this.rt, global = u32(statics.globalImplementation);
        if (global) return global;
        const classic = this.newImplementation(false);
        set32(classic + LOCIMP.categories, ALL_CATEGORIES);
        this.setName(classic, "C");
        set32(statics.globalImplementation, classic);
        set32(statics.classicImplementation, this.retain(classic));
        set32(statics.classicLocale + LOCALE.implementation, classic);
        return classic;
    }

    /** Constructs a locale object that refers to `implementation`. */
    make(at: number, implementation: number): number {
        set32(at + LOCALE.implementation, this.retain(implementation));
        return at;
    }

    /** locale::operator=. */
    *assign(f: Frame, at: number, implementation: number): Routine<void> {
        const old = this.of(at);
        if (old === implementation) return;
        this.make(at, implementation);
        yield* this.release(f, old);
    }

    idOf(at: number): number {
        if (u32(at) === 0) {
            const count = u32(this.rt.statics.idCount) + 1;
            set32(this.rt.statics.idCount, count);
            set32(at, count);
        }
        return u32(at);
    }

    /** The facet that a locale holds, 0 where the "C" one answers. */
    find(implementation: number, facet: string): number {
        const id = u32(this.rt.statics.ids[facet]!);
        if (!id || !implementation) return 0;
        const held = (at: number): number => at && id < u32(at + LOCIMP.count) ? u32(u32(at + LOCIMP.facets) + id * 4) : 0;
        return held(implementation) || (u8(implementation + LOCIMP.transparent) ? held(u32(this.rt.statics.globalImplementation)) : 0);
    }

    private *setFacet(f: Frame, at: number, facet: number, id: number): Routine<void> {
        const count = u32(at + LOCIMP.count);
        if (facet) this.retain(facet);
        if (id >= count) {
            if (!facet) return;
            const wanted = Math.max(id + 1, MIN_FACETS), table = this.rt.allocate(wanted * 4), old = u32(at + LOCIMP.facets);
            for (let i = 0; i < wanted; i++) set32(table + i * 4, i < count ? u32(old + i * 4) : 0);
            this.rt.free(old);
            set32(at + LOCIMP.facets, table);
            set32(at + LOCIMP.count, wanted);
        }
        const slot = u32(at + LOCIMP.facets) + id * 4, old = u32(slot);
        set32(slot, facet);
        yield* this.release(f, old);
    }

    /** Takes the facets of some categories from another locale, or those of a named locale, which are the "C" ones. */
    private *replaceCategories(f: Frame, info: number, categories: number, at: number, from: number): Routine<number> {
        for (const [bit, facets] of CATEGORY_FACETS) {
            if (!(categories & bit)) continue;
            for (const facet of facets.flatMap(name => CHAR_KINDS.map(({ prefix }) => prefix + name))) {
                const source = from ? this.find(this.of(from), facet) : 0, id = u32(this.rt.statics.ids[facet]!);
                if (id) yield* this.setFacet(f, at, source, id);
            }
        }
        set32(at + LOCIMP.categories, u32(at + LOCIMP.categories) | categories);
        this.setName(at, this.rt.msvcrt.readGuestCString(this.text(info + INFO_NEW_NAME), 0x400));
        return at;
    }

    // ---- what streams and numbers ask a locale ----

    /** ctype::widen of one char. */
    *widen(f: Frame, implementation: number, kind: CharKind, c: number): Routine<number> {
        const facet = this.find(implementation, `${kind.prefix}ctype`);
        if (!facet) return c & 0xff;
        return (yield* f.virtual(facet, (kind === CHAR ? CTYPE_SLOT : WCTYPE_SLOT)["do_widen"]!, [c])) & kind.mask;
    }

    *narrow(f: Frame, implementation: number, kind: CharKind, c: number, otherwise: number): Routine<number> {
        const facet = this.find(implementation, `${kind.prefix}ctype`);
        if (!facet) return (c & kind.mask) > 0xff ? otherwise : c & 0xff;
        return (yield* f.virtual(facet, (kind === CHAR ? CTYPE_SLOT : WCTYPE_SLOT)["do_narrow"]!, [c, otherwise])) & 0xff;
    }

    /** The text of the library, which is ASCII, as characters of the stream. */
    *widenText(f: Frame, implementation: number, kind: CharKind, text: string): Routine<number[]> {
        const units = Array.from(text, c => c.charCodeAt(0));
        const facet = this.find(implementation, `${kind.prefix}ctype`);
        if (!facet || !units.length || u32(facet) === this.rt.statics.vtables[`${kind.prefix}ctype`]) return units;
        const from = f.local(units.length), to = f.local(units.length * kind.size);
        units.forEach((c, i) => set8(from + i, c));
        yield* f.virtual(facet, (kind === CHAR ? CTYPE_SLOT : WCTYPE_SLOT)["do_widenText"]!, [from, from + units.length, to]);
        return units.map((_, i) => kind.read(to + i * kind.size));
    }

    *isSpace(f: Frame, implementation: number, kind: CharKind, c: number): Routine<boolean> {
        const facet = this.find(implementation, `${kind.prefix}ctype`);
        if (kind === CHAR) return facet ? this.classOf(facet, c, SPACE) : isAsciiSpace(c);
        if (facet && u32(facet) !== this.rt.statics.vtables["wctype"]) return ((yield* f.virtual(facet, WCTYPE_SLOT["do_is"]!, [SPACE, c])) & 0xff) !== 0;
        return c < 0x80 ? isAsciiSpace(c) : (this.wideClass(f, c) & SPACE) !== 0;
    }

    private classOf(facet: number, c: number, mask: number): boolean {
        return ((Mem.readUint16(u32(facet + CTYPE.table) + (c & 0xff) * 2) ?? 0) & mask) !== 0;
    }

    /** The CT_CTYPE1 bits of a wide character, which are those of ctype_base. */
    private wideClass(f: Frame, c: number): number {
        const at = f.local(8);
        WCHAR.write(at, c);
        this.wideClasses(at, 1, at + 4);
        return WCHAR.read(at + 4);
    }
    private wideClasses(from: number, count: number, to: number): void {
        if (count > 0) this.rt.kernel32("GetStringTypeW", 1, from, count, to);
    }

    // ---- exports ----

    /** _Yarn keeps a text it owns, or none. */
    private text(yarn: number): number { return u32(yarn) || yarn + 4; }
    private assignText(yarn: number, from: number, kind: CharKind): number {
        if (u32(yarn) !== from || !from) {
            this.rt.free(u32(yarn));
            set32(yarn, from ? this.rt.copyText(from, kind) : 0);
        }
        return yarn;
    }

    private yarn(kind: CharKind): Handlers {
        const make = (self: number, from: number): number => {
            set32(self, 0);
            set32(self + 4, 0);
            return this.assignText(self, from, kind);
        };
        const p = `${kind.prefix}yarn.`;
        return {
            [`${p}ctor`]: (_f, self) => make(self, 0),
            [`${p}ctorText`]: (_f, self, [from]) => make(self, from!),
            [`${p}copyCtor`]: (_f, self, [from]) => make(self, u32(from!)),
            [`${p}dtor`]: (_f, self) => { this.rt.free(u32(self)); set32(self, 0); },
            [`${p}assign`]: (_f, self, [from]) => this.assignText(self, u32(from!), kind),
            [`${p}assignText`]: (_f, self, [from]) => this.assignText(self, from!, kind),
            [`${p}c_str`]: (_f, self) => this.text(self),
            [`${p}empty`]: (_f, self) => +(u32(self) === 0),
        };
    }

    private lockit(): Handlers {
        const enter = (index: number): Routine => (function* (rt) { yield* enterGuestLock(rt.lock(index)); return 0; })(this.rt);
        const leave = (index: number): void => leaveGuestLock(this.rt.lock(index));
        const construct = function* (self: number, kind: number): Routine { set32(self, kind); yield* enter(kind); return self; };
        return {
            "lockit.ctor": (_f, self) => construct(self, LOCALE_LOCK),
            "lockit.ctorKind": (_f, self, [kind]) => construct(self, kind!),
            "lockit.dtor": (_f, self) => leave(u32(self)),
            "lockit.ctorOf": (_f, _self, [at]) => { set32(at!, LOCALE_LOCK); return enter(LOCALE_LOCK); },
            "lockit.ctorKindOf": (_f, _self, [at, kind]) => construct(at!, kind!),
            "lockit.lockKind": (_f, _self, [kind]) => enter(kind!),
            "lockit.dtorOf": (_f, _self, [at]) => leave(u32(at!)),
            "lockit.unlockKind": (_f, _self, [kind]) => leave(kind!),
        };
    }

    private locale(): Handlers {
        const { rt } = this, self = this;
        return {
            "locale_id.ctor": (_f, at, [value]) => { set32(at, value!); return at; },
            "locale_id.closure": (_f, at) => { set32(at, 0); return at; },
            "locale_id.value": (_f, at) => this.idOf(at),

            "locale._Init": (_f, _self, [retain]) => { const at = this.global(); return retain! & 0xff ? this.retain(at) : at; },
            "locale._Getgloballocale": () => u32(rt.statics.globalImplementation),
            "locale._Setgloballocale": (_f, _self, [at]) => set32(rt.statics.globalImplementation, at!),
            "locale.classic": () => { this.global(); return rt.statics.classicLocale; },
            "locale.empty": (_f, _self, [result]) => { set32(result! + LOCALE.implementation, this.newImplementation(true)); return result!; },
            "locale.global": function* (f, _self, [result, locale]) {
                const old = self.global(), next = self.of(locale!);
                self.make(result!, old);
                if (old !== next) {
                    set32(rt.statics.globalImplementation, self.retain(next));
                    const name = self.name(next);
                    if (name !== "*") rt.crt("setlocale", 0, self.text(next + LOCIMP.name));
                    yield* self.release(f, old);
                }
                return result!;
            },

            "locimp.ctor": (_f, at, [transparent]) => { this.construct(at, (transparent! & 0xff) !== 0, 0, 0); this.setName(at, "*"); return at; },
            "locimp.copyCtor": (_f, at, [from]) => this.copyConstruct(at, from!),
            "locimp.copyCtorOf": (_f, _self, [at, from]) => { this.copyConstruct(at!, from!); },
            "locimp.makeNew": (_f, _self, [transparent]) => this.newImplementation((transparent! & 0xff) !== 0),
            "locimp.makeCopy": (_f, _self, [from]) => this.copyConstruct(rt.allocate(LOCIMP.size), from!),
            "locimp.dtor": (f, at) => this.destroy(f, at),
            "locimp.dtorOf": (f, _self, [at]) => this.destroy(f, at!),
            "locimp.deleting": function* (f, at, [flags]) {
                yield* self.destroy(f, at);
                if (flags! & 1) rt.free(at);
                return at;
            },
            "locimp._Addfac": (f, at, [facet, id]) => this.setFacet(f, at, facet!, id!),
            "locimp.addFacet": (f, _self, [at, facet, id]) => this.setFacet(f, at!, facet!, id!),
            "locimp._Makeloc": (f, _self, [info, categories, at, from]) => this.replaceCategories(f, info!, categories!, at!, from!),

            "facet._Incref": (_f, at) => { this.retain(at); },
            "facet._Decref": (_f, at) => { const left = u32(at + FACET.refs) - 1; set32(at + FACET.refs, left); return left === 0 ? at : 0; },
            "facet._Getcat": () => 0xffffffff,
            "facet.deleting": (_f, at, [flags]) => { if (flags! & 1) rt.free(at); return at; },
            "facet_base.deleting": (_f, at, [flags]) => { if (flags! & 1) rt.free(at); return at; },
            "facet_base.ctor": (_f, at) => { set32(at, rt.statics.vtables["facet_base"]!); return at; },
            "facet_base.assign": (_f, at) => at,
            "facet_base.dtor": () => 0,
        };
    }

    /** Constructors and destructor of a facet class. `init` fills what the class adds. */
    private facetClass(kind: string, vtable: string, init: (at: number) => void = () => {}, tidy: (at: number) => void = () => {}): Handlers {
        const make = (at: number, refs: number): number => {
            set32(at, this.rt.statics.vtables[vtable]!);
            set32(at + FACET.refs, refs);
            init(at);
            return at;
        };
        return {
            [`${kind}.ctor`]: (_f, at, [refs]) => make(at, refs!),
            [`${kind}.ctorInfo`]: (_f, at, [, refs]) => make(at, refs!),
            [`${kind}.closure`]: (_f, at) => make(at, 0),
            [`${kind}.init`]: (_f, at) => init(at),
            [`${kind}.dtor`]: (_f, at) => tidy(at),
        };
    }

    /** _Getcat: makes the facet if the caller has none, and says which category it belongs to. */
    private getcat(kind: string, bytes: number, category: number, handlers: Handlers): Handlers {
        return {
            [`${kind}._Getcat`]: (f, _self, [result]) => {
                if (result && !u32(result)) set32(result, handlers[`${kind}.closure`]!(f, this.rt.allocate(bytes), []) as number);
                return category;
            },
        };
    }

    /** _Ctypevec: code page, table, who frees it, locale name. */
    private classification(at: number): void {
        const table = this.rt.allocate(512), classic = this.rt.msvcrt.getCharStubAddresses().ctypeTable;
        Mem.writeBytes(table, Mem.readBytes(classic, 512)!);
        [0, table, 1, 0].forEach((word, i) => set32(at + i * 4, word));
    }
    /** _Cvtvec of the "C" locale: code page 0, one byte for a character, no lead bytes. */
    private conversion(at: number): void {
        Mem.writeBytes(at, new Uint8Array(CODECVT.wideSize - CODECVT.conversion));
        set32(at + 4, 1);
        set32(at + 8, 1);
    }

    private narrowCtype(): Handlers {
        const { rt } = this, table = CTYPE.table;
        const init = (at: number): void => this.classification(at + table - 4);
        const tidy = (at: number): void => {
            if (u32(at + CTYPE.owned)) rt.free(u32(at + table));
            rt.free(u32(at + CTYPE.localeName));
            [table, CTYPE.owned, CTYPE.localeName].forEach(field => set32(at + field, 0));
        };
        const base = this.facetClass("ctype", "ctype", init, tidy);
        const each = (change: (c: number) => number): Handler => (_f, _self, [first, last]) => {
            for (let at = first!; at < last!; at++) set8(at, change(u8(at)));
            return last!;
        };
        const copy = (to: number): Handler => (_f, _self, a) => {
            const bytes = Mem.readBytes(a[0]!, a[1]! - a[0]!);
            if (bytes?.length) Mem.writeBytes(a[to]!, bytes.slice());
            return a[1]!;
        };
        const scan = (wanted: boolean): Handler => (_f, self, [mask, first, last]) => {
            let at = first!;
            while (at < last! && this.classOf(self, u8(at), mask! & 0xffff) !== wanted) at++;
            return at;
        };
        return {
            ...base, ...this.getcat("ctype", CTYPE.size, CTYPE_CATEGORY, base), ...callVirtuals("ctype", CTYPE_SLOT),
            "ctype.ctorTable": (f, at, [given, owned, refs]) => {
                base["ctype.ctor"]!(f, at, [refs!]);
                if (given) { tidy(at); set32(at + table, given); set32(at + CTYPE.owned, owned! & 0xff ? 0xffffffff : 0); }
                return at;
            },
            "ctype.tidy": (_f, at) => tidy(at),
            "ctype.deleting": (_f, at, [flags]) => { tidy(at); if (flags! & 1) rt.free(at); return at; },
            "ctype.classicTable": () => rt.msvcrt.getCharStubAddresses().ctypeTable,
            "ctype.table": (_f, at) => u32(at + table),
            "ctype.do_tolower": (_f, _self, [c]) => lower(c! & 0xff),
            "ctype.do_toupper": (_f, _self, [c]) => upper(c! & 0xff),
            "ctype.do_widen": (_f, _self, [c]) => c! & 0xff,
            "ctype.do_narrow": (_f, _self, [c]) => c! & 0xff,
            "ctype.do_tolowerText": each(lower),
            "ctype.do_toupperText": each(upper),
            "ctype.do_widenText": copy(2),
            "ctype.do_narrowText": copy(3),
            "ctype.is": (_f, self, [mask, c]) => +this.classOf(self, c!, mask! & 0xffff),
            "ctype.isText": (_f, self, [first, last, to]) => {
                for (let i = 0; first! + i < last!; i++) WCHAR.write(to! + i * 2, Mem.readUint16(u32(self + table) + u8(first! + i) * 2) ?? 0);
                return last!;
            },
            "ctype.scan_is": scan(true),
            "ctype.scan_not": scan(false),
        };
    }

    private wideCtype(): Handlers {
        const { rt } = this, vectors = CTYPE.table - 4;
        const tidy = (at: number): void => {
            if (u32(at + CTYPE.owned)) rt.free(u32(at + CTYPE.table));
            rt.free(u32(at + CTYPE.localeName));
            [CTYPE.table, CTYPE.owned, CTYPE.localeName].forEach(field => set32(at + field, 0));
        };
        const base = this.facetClass("wctype", "wctype", at => { this.classification(at + vectors); this.conversion(at + CTYPE.size); }, tidy);
        const each = (change: (c: number) => number): Handler => (_f, _self, [first, last]) => {
            for (let at = first!; at < last!; at += 2) WCHAR.write(at, change(WCHAR.read(at)));
            return last!;
        };
        const scan = (wanted: boolean): Handler => (f, _self, [mask, first, last]) => {
            let at = first!;
            const classes = f.local(8);
            for (; at < last!; at += 2) {
                this.wideClasses(at, 1, classes);
                if (((WCHAR.read(classes) & mask!) !== 0) === wanted) break;
            }
            return at;
        };
        return {
            ...base, ...this.getcat("wctype", CTYPE.wideSize, CTYPE_CATEGORY, base), ...callVirtuals("wctype", WCTYPE_SLOT),
            "wctype.deleting": (_f, at, [flags]) => { tidy(at); if (flags! & 1) rt.free(at); return at; },
            "wctype.do_is": (f, _self, [mask, c]) => +((this.wideClass(f, c!) & mask! & 0xffff) !== 0),
            "wctype.do_isText": (_f, _self, [first, last, to]) => { this.wideClasses(first!, (last! - first!) >> 1, to!); return last!; },
            "wctype.do_scan_is": scan(true),
            "wctype.do_scan_not": scan(false),
            "wctype.do_tolower": (_f, _self, [c]) => lower(c! & 0xffff),
            "wctype.do_toupper": (_f, _self, [c]) => upper(c! & 0xffff),
            "wctype.do_tolowerText": each(lower),
            "wctype.do_toupperText": each(upper),
            "wctype.do_widen": (_f, _self, [c]) => c! & 0xff,
            "wctype.do_narrow": (_f, _self, [c, otherwise]) => (c! & 0xffff) > 0xff ? otherwise! & 0xff : c! & 0xff,
            "wctype.do_widenText": (_f, _self, [first, last, to]) => {
                for (let i = 0; first! + i < last!; i++) WCHAR.write(to! + i * 2, u8(first! + i));
                return last!;
            },
            "wctype.do_narrowText": (_f, _self, [first, last, otherwise, to]) => {
                for (let i = 0; first! + i * 2 < last!; i++) { const c = WCHAR.read(first! + i * 2); set8(to! + i, c > 0xff ? otherwise! : c); }
                return last!;
            },
        };
    }

    private codecvts(): Handlers {
        const narrow = this.facetClass("codecvt", "codecvt");
        const broad = this.facetClass("wcodecvt", "wcodecvt", at => this.conversion(at + CODECVT.conversion));
        const unchanged: Handler = (_f, _self, [, first, , middle, to, , toMiddle]) => { set32(middle!, first!); set32(toMiddle!, to!); return NOCONV; };
        const length: Handler = (_f, _self, [, first, last, count]) => Math.min(count!, last! - first!);
        const unshift = (answer: number): Handler => (_f, _self, [, first, , middle]) => { set32(middle!, first!); return answer; };
        /** Between bytes and wide characters of the same value. */
        const convert = (from: CharKind, to: CharKind): Handler => (_f, _self, [, first, last, middle, toFirst, toLast, toMiddle]) => {
            let at = first!, out = toFirst!, failed = false;
            for (; at < last! && out < toLast!; at += from.size, out += to.size) {
                const c = from.read(at);
                if (c > 0xff) { failed = true; break; }
                to.write(out, c);
            }
            set32(middle!, at);
            set32(toMiddle!, out);
            return failed ? ERROR : at < last! ? PARTIAL : OK;
        };
        return {
            ...this.facetClass("facet", "facet"), ...this.facetClass("ctype_base", "ctype_base"), ...this.facetClass("codecvt_base", "codecvt_base"),
            ...narrow, ...this.getcat("codecvt", FACET.end, CTYPE_CATEGORY, narrow), ...callVirtuals("codecvt", CODECVT_SLOT),
            ...broad, ...this.getcat("wcodecvt", CODECVT.wideSize, CTYPE_CATEGORY, broad), ...callVirtuals("wcodecvt", CODECVT_SLOT),
            ...callVirtuals("codecvt_base", { do_always_noconv: 3, do_max_length: 4, do_encoding: 5 }),
            "codecvt_base.do_always_noconv": () => 1, "codecvt_base.do_max_length": () => 1, "codecvt_base.do_encoding": () => 1,
            "codecvt.do_always_noconv": () => 1, "codecvt.do_in": unchanged, "codecvt.do_out": unchanged,
            "codecvt.do_unshift": unshift(NOCONV), "codecvt.do_length": length,
            "wcodecvt.do_always_noconv": () => 0, "wcodecvt.do_max_length": () => 1, "wcodecvt.do_encoding": () => 1,
            "wcodecvt.do_in": convert(CHAR, WCHAR), "wcodecvt.do_out": convert(WCHAR, CHAR),
            "wcodecvt.do_unshift": unshift(OK), "wcodecvt.do_length": length,
        };
    }

    /** _Locinfo switches the C library to a named locale while facets are made. Ours need only the name. */
    private info(): Handlers {
        const { rt } = this, self = this;
        const store = (at: number, name: string): void => {
            rt.free(u32(at));
            const text = rt.allocate(name.length + 1);
            writeText(text, name);
            set32(at, text);
        };
        const construct = function* (f: Frame, at: number, name: number): Routine<number> {
            Mem.writeBytes(at, new Uint8Array(INFO_SIZE));
            yield* enterGuestLock(rt.lock(LOCALE_LOCK));
            store(at + INFO_OLD_NAME, "C");
            if (!name) { leaveGuestLock(rt.lock(LOCALE_LOCK)); return yield* f.raise("runtime_error", "bad locale name"); }
            const text = rt.msvcrt.readGuestCString(name, 0x400);
            store(at + INFO_NEW_NAME, isLocaleName(text) ? text : "*");
            return at;
        };
        const destroy = (at: number): void => {
            for (const field of [...INFO_TEXTS, INFO_OLD_NAME, INFO_NEW_NAME]) { rt.free(u32(at + field)); set32(at + field, 0); }
            leaveGuestLock(rt.lock(LOCALE_LOCK));
        };
        const add = (f: Frame, at: number, name: number): number | Routine<number> => {
            if (!name) return f.raise("runtime_error", "bad locale name");
            const text = rt.msvcrt.readGuestCString(name, 0x400), current = rt.msvcrt.readGuestCString(self.text(at + INFO_NEW_NAME), 0x400);
            if (text !== current) store(at + INFO_NEW_NAME, "*");
            return at;
        };
        return {
            "locinfo.ctor": (f, at, [name]) => construct(f, at, name!),
            "locinfo.ctorCategory": (f, at, [, name]) => construct(f, at, name!),
            "locinfo.closure": (f, at) => construct(f, at, rt.statics.texts.c),
            "locinfo.ctorOf": (f, _self, [at, name]) => construct(f, at!, name!),
            "locinfo.ctorCategoryOf": (f, _self, [at, , name]) => construct(f, at!, name!),
            "locinfo.dtor": (_f, at) => destroy(at),
            "locinfo.dtorOf": (_f, _self, [at]) => destroy(at!),
            "locinfo.addCategory": (f, at, [, name]) => add(f, at, name!),
            "locinfo.addCategoryOf": (f, _self, [at, , name]) => add(f, at!, name!),
            "locinfo._Getname": (_f, at) => this.text(at + INFO_NEW_NAME),
            "locinfo._Getcoll": (_f, _self, [result]) => { set32(result!, 0); set32(result! + 4, 0); return result!; },
            "locinfo._Getctype": (_f, _self, [result]) => { this.classification(result!); return result!; },
            "locinfo._Getcvt": (_f, _self, [result]) => { this.conversion(result!); return result!; },
            "locinfo._Getdateorder": () => MONTH_DAY_YEAR,
            "locinfo._Getdays": () => rt.statics.texts.days,
            "locinfo._Getmonths": () => rt.statics.texts.months,
            "locinfo._Getfalse": () => rt.statics.texts.false,
            "locinfo._Gettrue": () => rt.statics.texts.true,
            "locinfo._W_Getdays": () => rt.statics.wideDays,
            "locinfo._W_Getmonths": () => rt.statics.wideMonths,
        };
    }

    handlers(): Handlers {
        const numeric: Handlers = {};
        for (const kind of CHAR_KINDS.flatMap(({ prefix }) => [`${prefix}num_get`, `${prefix}num_put`])) {
            const base = this.facetClass(kind, kind);
            Object.assign(numeric, base, this.getcat(kind, FACET.end, NUMERIC_CATEGORY, base));
        }
        return { ...this.locale(), ...this.info(), ...this.lockit(), ...this.yarn(CHAR), ...this.yarn(WCHAR),
            ...this.narrowCtype(), ...this.wideCtype(), ...this.codecvts(), ...numeric };
    }
}

/** _Locinfo: the lock, six texts and the two names. */
const INFO_TEXTS = [4, 12, 20, 28], INFO_OLD_NAME = 36, INFO_NEW_NAME = 44, INFO_SIZE = 52;
const MONTH_DAY_YEAR = 2;

/** The public functions of a facet: each calls the protected virtual of the same name. */
export function callVirtuals(kind: string, slots: Record<string, number>): Handlers {
    return Object.fromEntries(Object.entries(slots).filter(([key]) => key.startsWith("do_"))
        .map(([key, slot]): [string, Handler] => [`${kind}.${key.slice(3)}`, (f, self, a) => f.virtual(self, slot, a)]));
}
