/**
 * std::basic_streambuf of the VS2015+ library, and the buffers of cin, cout and cerr.
 *
 * The get and put areas are pointers to the next character and a count of characters left. A
 * buffer without its own storage keeps them in itself; a filebuf points them into its FILE.
 */
import { Logger, LogCategory } from "../core/logger";
import { Mem } from "../core/memory/mem-accessor";
import { enterGuestLock, leaveGuestLock } from "./crt-guest-lock";
import type { Locales } from "./msvcp140-locale";
import {
    CHAR_KINDS, FPOS, LOCALE, STREAMBUF, STREAMBUF_SLOT, i32, set32, set64, u32, wide, type CharKind,
} from "./msvcp140-layout";
import { FILEBUF_FILE, type Frame, type Handler, type Handlers, type Routine, type Runtime } from "./msvcp140-runtime";

const EOF = 0xffffffff;

/** One of the two areas: where the address of the next character is kept, and where the count. */
type Area = readonly [nextAt: number, countAt: number, firstAt: number];
const GET: Area = [STREAMBUF.getNextAt, STREAMBUF.getCountAt, STREAMBUF.getFirstAt];
const PUT: Area = [STREAMBUF.putNextAt, STREAMBUF.putCountAt, STREAMBUF.putFirstAt];

const next = (sb: number, [nextAt]: Area): number => u32(u32(sb + nextAt));
const first = (sb: number, [, , firstAt]: Area): number => u32(u32(sb + firstAt));
const available = (sb: number, area: Area): number => next(sb, area) ? i32(u32(sb + area[1])) : 0;
const last = (sb: number, kind: CharKind, area: Area): number => next(sb, area) + i32(u32(sb + area[1])) * kind.size;
/** Moves the next pointer; the count follows. Returns where the pointer was. */
function advance(sb: number, kind: CharKind, area: Area, by: number): number {
    const at = next(sb, area);
    set32(u32(sb + area[0]), at + by * kind.size);
    set32(u32(sb + area[1]), i32(u32(sb + area[1])) - by);
    return at;
}
function setArea(sb: number, kind: CharKind, area: Area, start: number, at: number, end: number): void {
    set32(u32(sb + area[2]), start);
    set32(u32(sb + area[0]), at);
    set32(u32(sb + area[1]), Math.trunc((end - at) / kind.size));
}

const virtualInt = function* (f: Frame, kind: CharKind, sb: number, slot: string, args: number[] = []): Routine<number> {
    return ((yield* f.virtual(sb, STREAMBUF_SLOT[slot]!, args)) & kind.intMask) >>> 0;
};

export const buffers = {
    available: (sb: number): number => available(sb, GET),

    *sgetc(f: Frame, kind: CharKind, sb: number): Routine<number> {
        return available(sb, GET) > 0 ? kind.read(next(sb, GET)) : yield* virtualInt(f, kind, sb, "underflow");
    },
    *sbumpc(f: Frame, kind: CharKind, sb: number): Routine<number> {
        return available(sb, GET) > 0 ? kind.read(advance(sb, kind, GET, 1)) : yield* virtualInt(f, kind, sb, "uflow");
    },
    *snextc(f: Frame, kind: CharKind, sb: number): Routine<number> {
        if (available(sb, GET) > 1) { advance(sb, kind, GET, 1); return kind.read(next(sb, GET)); }
        return (yield* buffers.sbumpc(f, kind, sb)) === kind.eof ? kind.eof : yield* buffers.sgetc(f, kind, sb);
    },
    /** Goes back by one character, over `c` if it is given. */
    *back(f: Frame, kind: CharKind, sb: number, c?: number): Routine<number> {
        const at = next(sb, GET);
        if (at && first(sb, GET) < at && (c === undefined || kind.read(at - kind.size) === (c & kind.mask))) {
            advance(sb, kind, GET, -1);
            return kind.read(at - kind.size);
        }
        return yield* virtualInt(f, kind, sb, "pbackfail", [c === undefined ? kind.eof : c & kind.mask]);
    },
    *sputc(f: Frame, kind: CharKind, sb: number, c: number): Routine<number> {
        if (available(sb, PUT) <= 0) return yield* virtualInt(f, kind, sb, "overflow", [c & kind.mask]);
        kind.write(advance(sb, kind, PUT, 1), c);
        return c & kind.mask;
    },
    sync: (f: Frame, sb: number): Routine<number> => f.virtual(sb, STREAMBUF_SLOT["sync"]!),
    sputn: (f: Frame, sb: number, from: number, low: number, high = 0): Routine<number> => f.virtual64(sb, STREAMBUF_SLOT["xsputn"]!, [from, low, high]),
    sgetn: (f: Frame, sb: number, to: number, low: number, high = 0): Routine<number> => f.virtual64(sb, STREAMBUF_SLOT["xsgetn"]!, [to, low, high]),
    *inAvail(f: Frame, sb: number): Routine<number> {
        const count = available(sb, GET);
        return count > 0 ? count : yield* f.virtual64(sb, STREAMBUF_SLOT["showmanyc"]!);
    },
    seekoff: (f: Frame, sb: number, result: number, offset: [number, number], way: number, which: number): Routine<number> =>
        f.virtual(sb, STREAMBUF_SLOT["seekoff"]!, [result, ...offset, way, which]),
    seekpos: (f: Frame, sb: number, result: number, position: number[], which: number): Routine<number> =>
        f.virtual(sb, STREAMBUF_SLOT["seekpos"]!, [result, ...position, which]),
    *lock(f: Frame, sb: number): Routine<void> { if (sb) yield* f.virtual(sb, STREAMBUF_SLOT["_Lock"]!); },
    *unlock(f: Frame, sb: number): Routine<void> { if (sb) yield* f.virtual(sb, STREAMBUF_SLOT["_Unlock"]!); },
    /** Puts characters one by one, as a stream buffer iterator does. False if the buffer refuses one. */
    *putAll(f: Frame, kind: CharKind, sb: number, units: ArrayLike<number>): Routine<boolean> {
        if (!sb) return false;
        for (let i = 0; i < units.length; i++) if ((yield* buffers.sputc(f, kind, sb, units[i]!)) === kind.eof) return false;
        return true;
    },
};

/** fpos: a character offset and the position of a FILE. A failed seek is the offset -1. */
export function setPosition(at: number, offset: bigint | number): number {
    set64(at + FPOS.offset, offset);
    set64(at + FPOS.position, 0);
    set64(at + FPOS.state, 0);
    return at;
}

export class StreamBuffers {
    constructor(private readonly rt: Runtime, private readonly locales: Locales) {}

    /** The locale of a buffer lies in an object of its own. */
    private construct(sb: number, kind: CharKind): number {
        const locale = this.rt.allocate(LOCALE.size);
        this.locales.make(locale, this.locales.global());
        set32(sb, this.rt.statics.vtables[`${kind.prefix}streambuf`]!);
        set32(sb + STREAMBUF.locale, locale);
        this.reset(sb, kind);
        return sb;
    }
    /** _Init(): no storage, and the areas described by the buffer itself. */
    private reset(sb: number, kind: CharKind): void {
        const { getFirstAt, putFirstAt, getNextAt, putNextAt, getCountAt, putCountAt } = STREAMBUF;
        for (const [at, field] of [[getFirstAt, STREAMBUF.getFirst], [putFirstAt, STREAMBUF.putFirst], [getNextAt, STREAMBUF.getNext],
            [putNextAt, STREAMBUF.putNext], [getCountAt, STREAMBUF.getCount], [putCountAt, STREAMBUF.putCount]] as const) set32(sb + at, sb + field);
        setArea(sb, kind, PUT, 0, 0, 0);
        setArea(sb, kind, GET, 0, 0, 0);
    }
    private *destroy(f: Frame, sb: number): Routine<void> {
        const locale = u32(sb + STREAMBUF.locale);
        set32(sb + STREAMBUF.locale, 0);
        if (locale) { yield* this.locales.release(f, this.locales.of(locale)); this.rt.free(locale); }
    }

    private buffer(kind: CharKind): Handlers {
        const { rt, locales } = this, self = this;
        const pointer = (area: Area): Handler => (_f, sb) => next(sb, area);
        const count = (area: Area): Handler => (_f, sb) => BigInt(available(sb, area));
        /** Copies between the caller and an area block by block; `more` serves one character where the area is empty. */
        const transfer = (area: Area, more: (f: Frame, sb: number, at: number) => Routine<boolean>): Handler => function* (f, sb, [at, low, high]) {
            const wanted = Number(wide(low!, high!));
            let done = 0;
            while (done < wanted) {
                const room = Math.min(available(sb, area), wanted - done), here = at! + done * kind.size;
                if (room > 0) {
                    const inside = advance(sb, kind, area, room), bytes = room * kind.size;
                    const [from, to] = area === GET ? [inside, here] : [here, inside];
                    const data = Mem.readBytes(from, bytes);
                    if (!data) break;
                    Mem.writeBytes(to, data);
                    done += room;
                } else if (yield* more(f, sb, here)) done++;
                else break;
            }
            return BigInt(done);
        };
        const assign = function* (f: Frame, sb: number, from: number): Routine<number> {
            setArea(sb, kind, PUT, first(from, PUT), next(from, PUT), last(from, kind, PUT));
            setArea(sb, kind, GET, first(from, GET), next(from, GET), last(from, kind, GET));
            yield* locales.assign(f, u32(sb + STREAMBUF.locale), locales.of(u32(from + STREAMBUF.locale)));
            return sb;
        };
        const refuse: Handler = () => kind.eof;
        const nowhere: Handler = (_f, _self, [result]) => setPosition(result!, -1);
        const p = `${kind.prefix}streambuf.`;
        const handlers: Handlers = {
            ctor: (_f, sb) => this.construct(sb, kind),
            ctorUninitialized: (_f, sb) => sb,
            copyCtor: (f, sb, [from]) => assign(f, this.construct(sb, kind), from!),
            dtor: (f, sb) => this.destroy(f, sb),
            *deleting(f, sb, [flags]) { yield* self.destroy(f, sb); if (flags! & 1) rt.free(sb); return sb; },
            assign: (f, sb, [from]) => assign(f, sb, from!),
            *swap(f, sb, [other]) {
                if (sb === other) return;
                const areas = [sb, other!].map(at => [PUT, GET].map(area => [first(at, area), next(at, area), last(at, kind, area)] as const));
                [PUT, GET].forEach((area, i) => {
                    setArea(sb, kind, area, ...areas[1]![i]!);
                    setArea(other!, kind, area, ...areas[0]![i]!);
                });
                const locale = u32(sb + STREAMBUF.locale);
                set32(sb + STREAMBUF.locale, u32(other! + STREAMBUF.locale));
                set32(other! + STREAMBUF.locale, locale);
            },
            init: (_f, sb) => this.reset(sb, kind),
            initPointers: (_f, sb, a) => {
                const fields = [STREAMBUF.getFirstAt, STREAMBUF.getNextAt, STREAMBUF.getCountAt, STREAMBUF.putFirstAt, STREAMBUF.putNextAt, STREAMBUF.putCountAt];
                fields.forEach((field, i) => set32(sb + field, a[i]!));
            },
            _Lock: () => 0, _Unlock: () => 0,

            _Gnavail: count(GET), _Pnavail: count(PUT),
            _Gninc: (_f, sb) => advance(sb, kind, GET, 1),
            _Gnpreinc: (_f, sb) => advance(sb, kind, GET, 1) + kind.size,
            _Gndec: (_f, sb) => advance(sb, kind, GET, -1) - kind.size,
            _Pninc: (_f, sb) => advance(sb, kind, PUT, 1),
            eback: (_f, sb) => first(sb, GET), gptr: pointer(GET), egptr: (_f, sb) => last(sb, kind, GET),
            pbase: (_f, sb) => first(sb, PUT), pptr: pointer(PUT), epptr: (_f, sb) => last(sb, kind, PUT),
            gbump: (_f, sb, [by]) => { advance(sb, kind, GET, by! | 0); },
            pbump: (_f, sb, [by]) => { advance(sb, kind, PUT, by! | 0); },
            setg: (_f, sb, [start, at, end]) => setArea(sb, kind, GET, start!, at!, end!),
            setp: (_f, sb, [start, end]) => setArea(sb, kind, PUT, start!, start!, end!),
            setpThree: (_f, sb, [start, at, end]) => setArea(sb, kind, PUT, start!, at!, end!),

            getloc: (_f, sb, [result]) => locales.make(result!, locales.of(u32(sb + STREAMBUF.locale))),
            *pubimbue(f, sb, [result, locale]) {
                const own = u32(sb + STREAMBUF.locale);
                locales.make(result!, locales.of(own));
                yield* f.virtual(sb, STREAMBUF_SLOT["imbue"]!, [locale!]);
                yield* locales.assign(f, own, locales.of(locale!));
                return result!;
            },
            in_avail: function* (f, sb) { return BigInt(yield* buffers.inAvail(f, sb)); },
            pubseekoff: (f, sb, a) => f.virtual(sb, STREAMBUF_SLOT["seekoff"]!, a),
            pubseekpos: (f, sb, a) => f.virtual(sb, STREAMBUF_SLOT["seekpos"]!, a),
            pubsetbuf: (f, sb, a) => f.virtual(sb, STREAMBUF_SLOT["setbuf"]!, a),
            pubsync: (f, sb) => buffers.sync(f, sb),
            sgetc: (f, sb) => buffers.sgetc(f, kind, sb),
            sbumpc: (f, sb) => buffers.sbumpc(f, kind, sb),
            snextc: (f, sb) => buffers.snextc(f, kind, sb),
            *stossc(f, sb) { yield* buffers.sbumpc(f, kind, sb); },
            sputbackc: (f, sb, [c]) => buffers.back(f, kind, sb, c!),
            sungetc: (f, sb) => buffers.back(f, kind, sb),
            sputc: (f, sb, [c]) => buffers.sputc(f, kind, sb, c!),
            *sgetn(f, sb, [at, low, high]) { return BigInt(yield* buffers.sgetn(f, sb, at!, low!, high!)); },
            *sputn(f, sb, [at, low, high]) { return BigInt(yield* buffers.sputn(f, sb, at!, low!, high!)); },

            overflow: refuse, pbackfail: refuse, underflow: refuse,
            showmanyc: () => 0n,
            *uflow(f, sb) {
                return (yield* virtualInt(f, kind, sb, "underflow")) === kind.eof ? kind.eof : kind.read(advance(sb, kind, GET, 1));
            },
            xsgetn: transfer(GET, function* (f, sb, at) {
                const c = yield* virtualInt(f, kind, sb, "uflow");
                if (c !== kind.eof) kind.write(at, c);
                return c !== kind.eof;
            }),
            xsputn: transfer(PUT, function* (f, sb, at) { return (yield* virtualInt(f, kind, sb, "overflow", [kind.read(at)])) !== kind.eof; }),
            seekoff: nowhere, seekpos: nowhere,
            setbuf: (_f, sb) => sb,
            sync: () => 0,
            imbue: () => 0,
        };
        return Object.fromEntries(Object.entries(handlers).map(([key, handler]) => [p + key, handler]));
    }

    /**
     * The buffer of a standard stream has no storage: each character goes to the FILE, which the
     * program may have redirected with freopen. A wide character goes out as the byte of its value.
     */
    private file(kind: CharKind): Handlers {
        const { rt } = this;
        const put = (sb: number, bytes: Uint8Array): number => this.writeStandard(u32(sb + FILEBUF_FILE), bytes);
        const p = `${kind.prefix}filebuf.`;
        return {
            [`${p}overflow`]: (_f, sb, [c]) => {
                const unit = c! & kind.intMask;
                if (unit >>> 0 === kind.eof) return 0;
                return unit > 0xff || put(sb, Uint8Array.of(unit)) !== 1 ? kind.eof : unit;
            },
            [`${p}xsputn`]: (_f, sb, [at, low]) => {
                const units = Array.from({ length: low! }, (_, i) => kind.read(at! + i * kind.size));
                const foreign = units.findIndex(c => c > 0xff);
                return BigInt(put(sb, Uint8Array.from(foreign < 0 ? units : units.slice(0, foreign))));
            },
            [`${p}uflow`]: (_f, sb) => (rt.crt("fgetc", u32(sb + FILEBUF_FILE)) & kind.intMask) >>> 0,
            [`${p}underflow`]: (_f, sb) => {
                const file = u32(sb + FILEBUF_FILE), c = rt.crt("fgetc", file);
                if (c !== EOF) rt.crt("ungetc", c, file);
                return (c & kind.intMask) >>> 0;
            },
            [`${p}pbackfail`]: (_f, sb, [c]) => {
                const unit = c! & kind.intMask;
                return unit > 0xff ? kind.eof : (rt.crt("ungetc", unit, u32(sb + FILEBUF_FILE)) & kind.intMask) >>> 0;
            },
        };
    }

    // @transient(the unfinished line of a program's console output, which goes to the log only)
    private consoleLine = "";

    /** Output of the program to a FILE. Without a file behind it that is the console, and the console is our log. */
    private writeStandard(file: number, bytes: Uint8Array): number {
        if (!bytes.length) return 0;
        if (this.rt.msvcrt.hasOpenFile(file)) {
            const at = this.rt.allocate(bytes.length);
            Mem.writeBytes(at, bytes);
            const written = this.rt.crt("fwrite", at, 1, bytes.length, file);
            this.rt.free(at);
            return written;
        }
        const lines = (this.consoleLine + String.fromCharCode(...bytes)).split("\n");
        this.consoleLine = lines.pop()!.slice(-0x1000);
        for (const line of lines) Logger.log(LogCategory.SYSTEM, `std::cout: ${line.replace(/\r$/, "")}`);
        return bytes.length;
    }

    /** Constructs the buffer of a standard stream over its FILE. */
    makeStandard(sb: number, kind: CharKind, file: number): number {
        this.construct(sb, kind);
        set32(sb, this.rt.statics.vtables[`${kind.prefix}filebuf`]!);
        set32(sb + FILEBUF_FILE, file);
        return sb;
    }

    handlers(): Handlers {
        const locked = (sb: number): number => this.rt.msvcrt.fileLock(u32(sb + FILEBUF_FILE));
        return Object.assign({
            "filebuf._Lock": function* (_f, sb) { const lock = locked(sb); if (lock) yield* enterGuestLock(lock); },
            "filebuf._Unlock": (_f, sb) => { const lock = locked(sb); if (lock) leaveGuestLock(lock); },
            "filebuf.sync": () => 0,
        } satisfies Handlers, ...CHAR_KINDS.flatMap(kind => [this.buffer(kind), this.file(kind)]));
    }
}
