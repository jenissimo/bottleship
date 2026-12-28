/**
 * ios_base, basic_ios and the stream classes of the VS2015+ library.
 *
 * basic_ios is a virtual base. A stream finds it through the vbtable that its first word points
 * to, and the constructor of the most derived class constructs it: that is the last, hidden
 * argument of the constructors. A program derives ifstream or stringstream from these classes
 * and calls the constructors of the DLL with that argument at zero.
 */
import { Mem } from "../core/memory/mem-accessor";
import type { Locales } from "./msvcp140-locale";
import type { ExceptionKind } from "./msvcp140-exceptions";
import {
    CALLBACK, CHAR, CHAR_KINDS, FPOS, IOS, IOS_BASE, IOSTREAM_IOS, IOSTREAM_OUT, ISTREAM_COUNT, ISTREAM_IOS, LOCALE, OSTREAM_IOS, SLOT,
    i32, i64, set32, set64, set8, u32, u8, wide, type CharKind,
} from "./msvcp140-layout";
import { FLAG, STATE, type NumberType, type Numbers } from "./msvcp140-numbers";
import type { Frame, Handler, Handlers, ManipulatorKey, Routine, Runtime } from "./msvcp140-runtime";
import { buffers, setPosition, type StreamBuffers } from "./msvcp140-streambuf";

const EVENT = { erase: 0, imbue: 1, copyfmt: 2 } as const;
/** ios_base::openmode. */
const OPEN = { in: 1, out: 2, atEnd: 4, append: 8, noCreate: 0x40, noReplace: 0x80, known: 0x3b } as const;
const FROM_CURRENT = 1;
/** The flags of a new stream and its precision. */
const FRESH_FLAGS = FLAG.skipws | FLAG.dec, FRESH_PRECISION = 6;
const NEWLINE = 0x0a;
/** A count of this size means no limit. */
const UNLIMITED = 0x7fffffffffffffffn;
const STATE_ERRORS: Array<[bit: number, text: string]> = [
    [STATE.bad, "ios_base::badbit set"], [STATE.fail, "ios_base::failbit set"], [STATE.eof, "ios_base::eofbit set"],
];

type StreamClass = "ostream" | "istream" | "iostream";
const IOS_OFFSET: Record<StreamClass, number> = { ostream: OSTREAM_IOS, istream: ISTREAM_IOS, iostream: IOSTREAM_IOS };

/** basic_ios of a stream object. */
const iosOf = (stream: number): number => stream + i32(u32(stream) + 4);
const state = (ios: number): number => u32(ios + IOS_BASE.state);
const bufferOf = (ios: number): number => u32(ios + IOS.buffer);

export class Streams {
    constructor(private readonly rt: Runtime, private readonly locales: Locales, private readonly numbers: Numbers, private readonly stock: StreamBuffers) {}

    // ---- ios_base ----

    private initBase(ios: number): void {
        const locale = this.rt.allocate(LOCALE.size);
        this.locales.make(locale, this.locales.global());
        for (const field of [IOS_BASE.standardIndex, IOS_BASE.slots, IOS_BASE.callbacks, IOS_BASE.exceptions, IOS_BASE.state]) set32(ios + field, 0);
        set32(ios + IOS_BASE.flags, FRESH_FLAGS);
        set64(ios + IOS_BASE.precision, FRESH_PRECISION);
        set64(ios + IOS_BASE.width, 0);
        set32(ios + IOS_BASE.locale, locale);
    }

    /** Runs the registered callbacks, the last one first. */
    private *callEvents(f: Frame, ios: number, event: number): Routine<void> {
        for (let at = u32(ios + IOS_BASE.callbacks); at; at = u32(at + CALLBACK.next)) {
            yield* f.call(u32(at + CALLBACK.fn), 0, [event, ios, u32(at + CALLBACK.index)]);
        }
    }

    private *tidyBase(f: Frame, ios: number): Routine<void> {
        yield* this.callEvents(f, ios, EVENT.erase);
        for (const field of [IOS_BASE.slots, IOS_BASE.callbacks]) {
            for (let at = u32(ios + field), after = 0; at; at = after) { after = u32(at + SLOT.next); this.rt.free(at); }
            set32(ios + field, 0);
        }
    }

    private *destroyBase(f: Frame, ios: number): Routine<void> {
        const index = i32(ios + IOS_BASE.standardIndex), count = this.rt.statics.standardObjects + index * 8 + 4;
        if (index > 0) {
            set32(count, u32(count) - 1);
            if (i32(count) > 0) return;
        }
        yield* this.tidyBase(f, ios);
        const locale = u32(ios + IOS_BASE.locale);
        set32(ios + IOS_BASE.locale, 0);
        if (locale) { yield* this.locales.release(f, this.locales.of(locale)); this.rt.free(locale); }
    }

    /** _Addstd: a standard stream may be constructed several times, and only its last destructor counts. */
    private addStandard(ios: number): void {
        const { standardObjects } = this.rt.statics;
        for (let index = 1; index <= 8; index++) {
            const at = standardObjects + index * 8, object = u32(at);
            if (object && object !== ios) continue;
            set32(at, ios);
            set32(at + 4, u32(at + 4) + 1);
            set32(ios + IOS_BASE.standardIndex, index);
            return;
        }
    }

    private slot(ios: number, index: number): number {
        let spare = 0;
        for (let at = u32(ios + IOS_BASE.slots); at; at = u32(at + SLOT.next)) {
            if (u32(at + SLOT.index) === index) return at;
            if (!spare && !u32(at + SLOT.integer) && !u32(at + SLOT.pointer)) spare = at;
        }
        if (spare) { set32(spare + SLOT.index, index); return spare; }
        const at = this.rt.allocate(SLOT.size);
        [u32(ios + IOS_BASE.slots), index, 0, 0].forEach((word, i) => set32(at + i * 4, word));
        set32(ios + IOS_BASE.slots, at);
        return at;
    }

    private addCallback(ios: number, fn: number, index: number): void {
        const at = this.rt.allocate(CALLBACK.size);
        [u32(ios + IOS_BASE.callbacks), index, fn].forEach((word, i) => set32(at + i * 4, word));
        set32(ios + IOS_BASE.callbacks, at);
    }

    private *copyBase(f: Frame, ios: number, from: number): Routine<number> {
        if (ios === from) return ios;
        yield* this.tidyBase(f, ios);
        yield* this.locales.assign(f, u32(ios + IOS_BASE.locale), this.locales.ofStream(from));
        set32(ios + IOS_BASE.flags, u32(from + IOS_BASE.flags));
        set64(ios + IOS_BASE.precision, i64(from + IOS_BASE.precision));
        set64(ios + IOS_BASE.width, i64(from + IOS_BASE.width));
        for (let at = u32(from + IOS_BASE.slots); at; at = u32(at + SLOT.next)) {
            const integer = u32(at + SLOT.integer), pointer = u32(at + SLOT.pointer);
            if (!integer && !pointer) continue;
            const slot = this.slot(ios, u32(at + SLOT.index));
            set32(slot + SLOT.integer, integer);
            set32(slot + SLOT.pointer, pointer);
        }
        const calls: number[] = [];
        for (let at = u32(from + IOS_BASE.callbacks); at; at = u32(at + CALLBACK.next)) calls.push(at);
        for (const at of calls.reverse()) this.addCallback(ios, u32(at + CALLBACK.fn), u32(at + CALLBACK.index));
        yield* this.callEvents(f, ios, EVENT.copyfmt);
        set32(ios + IOS_BASE.exceptions, u32(from + IOS_BASE.exceptions));
        return ios;
    }

    private swapWords(a: number, b: number, from: number, to: number): void {
        for (let at = from; at < to; at += 4) { const word = u32(a + at); set32(a + at, u32(b + at)); set32(b + at, word); }
    }
    private swapBase(a: number, b: number): void { if (a !== b) this.swapWords(a, b, IOS_BASE.state, IOS.buffer); }

    /** The state after a change; a stream without a buffer is always bad. */
    private store(ios: number, value: number, base = false): void {
        set32(ios + IOS_BASE.state, (value | (base || bufferOf(ios) ? 0 : STATE.bad)) & STATE.all);
    }

    /** Throws if the program asked for an exception in this state. */
    private *check(f: Frame, ios: number, reraise = false): Routine<void> {
        const raised = state(ios) & u32(ios + IOS_BASE.exceptions);
        if (!raised) return;
        if (reraise) yield* f.rethrow();
        yield* f.raise("failure", `${STATE_ERRORS.find(([bit]) => raised & bit)![1]}: iostream stream error`, 1);
    }

    private *clear(f: Frame, ios: number, value: number, base = false, reraise = false): Routine<void> {
        this.store(ios, value, base);
        yield* this.check(f, ios, reraise);
    }
    private *setState(f: Frame, ios: number, added: number, base = false, reraise = false): Routine<void> {
        if (added) yield* this.clear(f, ios, state(ios) | added, base, reraise);
    }

    private *imbueBase(f: Frame, ios: number, result: number, locale: number): Routine<number> {
        const own = u32(ios + IOS_BASE.locale);
        this.locales.make(result, this.locales.of(own));
        yield* this.locales.assign(f, own, this.locales.of(locale));
        yield* this.callEvents(f, ios, EVENT.imbue);
        return result;
    }

    private base(): Handlers {
        const { rt, locales } = this, self = this;
        const word = (field: number): Handler => (_f, ios) => u32(ios + field);
        const has = (bits: number): Handler => (_f, ios) => +((state(ios) & bits) !== 0);
        const lacks = (bits: number): Handler => (_f, ios) => +((state(ios) & bits) === 0);
        const setWord = (field: number, next: (old: number, a: number[]) => number): Handler => (_f, ios, a) => {
            const old = u32(ios + field);
            set32(ios + field, next(old, a));
            return old;
        };
        const setWide = (field: number): Handler => (_f, ios, [low, high]) => {
            const old = i64(ios + field);
            set64(ios + field, wide(low!, high!));
            return old;
        };
        const shift = function* (f: Frame, amount: number): Routine<number> {
            const { initCount, streams } = rt.statics, count = i32(initCount) + amount;
            set32(initCount, count);
            // The last Init object writes out what the standard streams hold.
            if (amount < 0 && count === 0) {
                for (const { name, reads, object } of streams) if (!reads && !name.startsWith("w")) yield* self.flush(f, CHAR, object);
            }
            return 0;
        };
        return {
            "ios_base.ctor": (_f, ios) => { set32(ios, rt.statics.vtables["ios_base"]!); return ios; },
            "ios_base.dtor": (f, ios) => this.destroyBase(f, ios),
            "ios_base.baseDtor": (f, _self, [ios]) => this.destroyBase(f, ios!),
            "ios_base.deleting": function* (f, ios, [flags]) { yield* self.destroyBase(f, ios); if (flags! & 1) rt.free(ios); return ios; },
            "ios_base.init": (_f, ios) => this.initBase(ios),
            "ios_base.tidy": (f, ios) => this.tidyBase(f, ios),
            "ios_base.addStandard": (_f, _self, [ios]) => this.addStandard(ios!),
            "ios_base.callEvents": (f, ios, [event]) => this.callEvents(f, ios, event!),
            "ios_base.registerCallback": (_f, ios, [fn, index]) => this.addCallback(ios, fn!, index!),
            "ios_base.findSlot": (_f, ios, [index]) => this.slot(ios, index!),
            "ios_base.iword": (_f, ios, [index]) => this.slot(ios, index!) + SLOT.integer,
            "ios_base.pword": (_f, ios, [index]) => this.slot(ios, index!) + SLOT.pointer,
            "ios_base.xalloc": () => { const index = u32(rt.statics.slotCount); set32(rt.statics.slotCount, index + 1); return index; },
            "ios_base.copyfmt": function* (f, ios, [from]) { yield* self.copyBase(f, ios, from!); yield* self.clear(f, ios, state(ios), true); return ios; },
            "ios_base.swap": (_f, ios, [other]) => this.swapBase(ios, other!),

            "ios_base.rdstate": word(IOS_BASE.state),
            "ios_base.good": lacks(STATE.all),
            "ios_base.eof": has(STATE.eof), "ios_base.bad": has(STATE.bad), "ios_base.fail": has(STATE.fail | STATE.bad), "ios_base.fails": has(STATE.fail | STATE.bad),
            "ios_base.works": lacks(STATE.fail | STATE.bad),
            "ios_base.clear": (f, ios, [value]) => this.clear(f, ios, value!, true),
            "ios_base.clearRaise": (f, ios, [value, reraise]) => this.clear(f, ios, value!, true, (reraise! & 0xff) !== 0),
            "ios_base.setstate": (f, ios, [added]) => this.setState(f, ios, added!, true),
            "ios_base.setstateRaise": (f, ios, [added, reraise]) => this.setState(f, ios, added!, true, (reraise! & 0xff) !== 0),
            "ios_base.exceptions": word(IOS_BASE.exceptions),
            "ios_base.setExceptions": (f, ios, [mask]) => { set32(ios + IOS_BASE.exceptions, mask! & STATE.all); return this.clear(f, ios, state(ios), true); },

            "ios_base.flags": word(IOS_BASE.flags),
            "ios_base.setFlags": setWord(IOS_BASE.flags, (_old, [flags]) => flags! & 0xffff),
            "ios_base.setf": setWord(IOS_BASE.flags, (old, [flags]) => old | flags! & 0xffff),
            "ios_base.setfMask": setWord(IOS_BASE.flags, (old, [flags, mask]) => old & ~mask! | flags! & mask! & 0xffff),
            "ios_base.unsetf": (_f, ios, [mask]) => set32(ios + IOS_BASE.flags, u32(ios + IOS_BASE.flags) & ~mask!),
            "ios_base.width": (_f, ios) => i64(ios + IOS_BASE.width), "ios_base.setWidth": setWide(IOS_BASE.width),
            "ios_base.precision": (_f, ios) => i64(ios + IOS_BASE.precision), "ios_base.setPrecision": setWide(IOS_BASE.precision),
            "ios_base.getloc": (_f, ios, [result]) => locales.make(result!, locales.ofStream(ios)),
            "ios_base.imbue": (f, ios, [result, locale]) => this.imbueBase(f, ios, result!, locale!),
            "ios_base.syncWithStdio": (_f, _self, [on]) => {
                const old = u8(rt.statics.syncWithStdio);
                set8(rt.statics.syncWithStdio, on! & 0xff ? 1 : 0);
                return old;
            },

            "ios_init.count": () => rt.statics.initCount,
            "ios_init.assign": (_f, at) => at,
            "ios_init.ctor": function* (f, at) { yield* shift(f, 1); return at; },
            "ios_init.ctorOf": (f) => shift(f, 1),
            "ios_init.dtor": (f) => shift(f, -1), "ios_init.dtorOf": (f) => shift(f, -1),
        };
    }

    // ---- basic_ios ----

    private *initIos(f: Frame, kind: CharKind, ios: number, buffer: number, standard: boolean): Routine<void> {
        this.initBase(ios);
        set32(ios + IOS.buffer, buffer);
        set32(ios + IOS.tie, 0);
        kind.write(ios + IOS.fill, yield* this.locales.widen(f, this.locales.ofStream(ios), kind, 0x20));
        if (!buffer) this.store(ios, state(ios));
        if (standard) this.addStandard(ios);
    }

    private swapIos(kind: CharKind, a: number, b: number): void {
        if (a === b) return;
        this.swapBase(a, b);
        this.swapWords(a, b, IOS.tie, IOS.tie + 4);
        const fill = kind.read(a + IOS.fill);
        kind.write(a + IOS.fill, kind.read(b + IOS.fill));
        kind.write(b + IOS.fill, fill);
    }

    private ios(kind: CharKind): Handlers {
        const { rt, locales } = this, self = this, vtable = `${kind.prefix}ios`;
        const move: Handler = (_f, ios, [from]) => { set32(ios + IOS.buffer, 0); set32(ios + IOS.tie, 0); this.swapIos(kind, ios, from!); };
        return {
            ctor: (_f, ios) => { set32(ios, rt.statics.vtables[vtable]!); return ios; },
            *ctorBuffer(f, ios, [buffer]) { set32(ios, rt.statics.vtables[vtable]!); yield* self.initIos(f, kind, ios, buffer!, false); return ios; },
            dtor: (f, ios) => this.destroyBase(f, ios),
            *deleting(f, ios, [flags]) { yield* self.destroyBase(f, ios); if (flags! & 1) rt.free(ios); return ios; },
            init: (f, ios, [buffer, standard]) => this.initIos(f, kind, ios, buffer!, (standard! & 0xff) !== 0),
            clear: (f, ios, [value]) => this.clear(f, ios, value!),
            clearRaise: (f, ios, [value, reraise]) => this.clear(f, ios, value!, false, (reraise! & 0xff) !== 0),
            setstate: (f, ios, [added]) => this.setState(f, ios, added!),
            setstateRaise: (f, ios, [added, reraise]) => this.setState(f, ios, added!, false, (reraise! & 0xff) !== 0),
            *copyfmt(f, ios, [from]) {
                set32(ios + IOS.tie, u32(from! + IOS.tie));
                kind.write(ios + IOS.fill, kind.read(from! + IOS.fill));
                yield* self.copyBase(f, ios, from!);
                yield* self.clear(f, ios, state(ios));
                return ios;
            },
            fill: (_f, ios) => kind.read(ios + IOS.fill),
            setFill: (_f, ios, [c]) => { const old = kind.read(ios + IOS.fill); kind.write(ios + IOS.fill, c!); return old; },
            *imbue(f, ios, [result, locale]) {
                yield* self.imbueBase(f, ios, result!, locale!);
                const buffer = bufferOf(ios);
                if (buffer) {
                    const old = f.local(LOCALE.size);
                    yield* (rt.handlers.get(`${kind.prefix}streambuf.pubimbue`)!(f, buffer, [old, locale!]) as Routine);
                    yield* locales.release(f, locales.of(old));
                }
                return result!;
            },
            move, swap: (_f, ios, [other]) => this.swapIos(kind, ios, other!),
            rdbuf: (_f, ios) => bufferOf(ios),
            *setRdbuf(f, ios, [buffer]) {
                const old = bufferOf(ios);
                set32(ios + IOS.buffer, buffer!);
                yield* self.clear(f, ios, 0);
                return old;
            },
            storeRdbuf: (_f, ios, [buffer]) => set32(ios + IOS.buffer, buffer!),
            tie: (_f, ios) => u32(ios + IOS.tie),
            setTie: (_f, ios, [stream]) => { const old = u32(ios + IOS.tie); set32(ios + IOS.tie, stream!); return old; },
            widen: (f, ios, [c]) => locales.widen(f, locales.ofStream(ios), kind, c!),
            narrow: (f, ios, [c, otherwise]) => locales.narrow(f, locales.ofStream(ios), kind, c!, otherwise! & 0xff),
        } satisfies Handlers;
    }

    // ---- construction of the streams ----

    /** Points a stream and its basic_ios to the tables of `type`. The word before basic_ios says how far it is from where this class has it. */
    private dress(kind: CharKind, type: StreamClass, stream: number, mostDerived: boolean): number {
        const { vbtables, vtables } = this.rt.statics;
        if (mostDerived) {
            set32(stream, type === "ostream" ? vbtables.ostream : type === "istream" ? vbtables.istream : vbtables.iostreamIn);
            if (type === "iostream") set32(stream + IOSTREAM_OUT, vbtables.iostreamOut);
        }
        const ios = iosOf(stream);
        set32(ios, vtables[kind.prefix + type]!);
        set32(ios - 4, ios - stream - IOS_OFFSET[type]);
        return ios;
    }

    /** Destroys the part of `type`, given its basic_ios as the class itself lays it out. */
    private undress(kind: CharKind, type: StreamClass, atBase: number): void {
        this.dress(kind, type, atBase - IOS_OFFSET[type], false);
    }

    /** What the three classes have in common: tables, destructors, swap and moves. */
    private stream(kind: CharKind, type: StreamClass, init: (f: Frame, stream: number, buffer: number, standard: boolean) => Routine<void>): Handlers {
        const { rt } = this, self = this, counts = type !== "ostream";
        const swap = (a: number, b: number): void => {
            if (a === b) return;
            this.swapIos(kind, iosOf(a), iosOf(b));
            if (counts) this.swapWords(a, b, ISTREAM_COUNT, ISTREAM_COUNT + 8);
        };
        const destroy = function* (f: Frame, stream: number): Routine<void> {
            self.undress(kind, type, stream + IOS_OFFSET[type]);
            yield* self.destroyBase(f, iosOf(stream));
        };
        return {
            *moveCtor(f, stream, [from, mostDerived]) {
                self.dress(kind, type, stream, mostDerived !== 0);
                if (counts) set64(stream + ISTREAM_COUNT, 0);
                yield* self.initIos(f, kind, iosOf(stream), 0, false);
                const ios = iosOf(stream);
                set32(ios + IOS.buffer, 0);
                swap(stream, from!);
                return stream;
            },
            *construct(f, stream, [buffer, standard, mostDerived]) {
                self.dress(kind, type, stream, mostDerived !== 0);
                yield* init(f, stream, buffer!, (standard! & 0xff) !== 0);
                return stream;
            },
            dtor: (_f, atBase) => this.undress(kind, type, atBase),
            vbaseDtor: (f, stream) => destroy(f, stream),
            *deletingAtBase(f, slot, [flags]) {
                // Through the vtable `this` is basic_ios of the whole object, which may lie elsewhere than in this class.
                const stream = slot - i32(slot - 4) - IOS_OFFSET[type];
                yield* destroy(f, stream);
                if (flags! & 1) rt.free(stream);
                return stream;
            },
            swap: (_f, stream, [other]) => swap(stream, other!),
            moveAssign: (_f, stream, [other]) => { swap(stream, other!); return stream; },
        } satisfies Handlers;
    }

    // ---- output ----

    private *flush(f: Frame, kind: CharKind, stream: number): Routine<number> {
        const ios = iosOf(stream);
        if (!bufferOf(ios)) return stream;
        const good = yield* this.openOutput(f, kind, stream);
        return yield* this.closeOutput(f, stream, good && (yield* buffers.sync(f, bufferOf(ios))) === 0xffffffff ? STATE.bad : 0);
    }

    /** opfx: whether the stream can write. The stream it is tied to is flushed first. */
    private *readyToWrite(f: Frame, kind: CharKind, stream: number): Routine<boolean> {
        const ios = iosOf(stream), tie = u32(ios + IOS.tie);
        if (state(ios) !== 0) return false;
        if (tie && tie !== stream) yield* this.flush(f, kind, tie);
        return state(ios) === 0;
    }
    /** The sentry of an output function: locks the buffer until closeOutput. */
    private *openOutput(f: Frame, kind: CharKind, stream: number): Routine<boolean> {
        yield* buffers.lock(f, bufferOf(iosOf(stream)));
        return yield* this.readyToWrite(f, kind, stream);
    }
    /** Ends an output function: the new state, the sentry's destructor and then the exception, if the program wants one. */
    private *closeOutput(f: Frame, stream: number, added: number): Routine<number> {
        const ios = iosOf(stream);
        if (added) this.store(ios, state(ios) | added);
        yield* this.afterOutput(f, stream);
        yield* buffers.unlock(f, bufferOf(ios));
        if (added) yield* this.check(f, ios);
        return stream;
    }
    /** _Osfx: a stream with unitbuf writes through. */
    private *afterOutput(f: Frame, stream: number): Routine<void> {
        const ios = iosOf(stream);
        if (state(ios) !== 0 || !(u32(ios + IOS_BASE.flags) & FLAG.unitbuf)) return;
        if ((yield* buffers.sync(f, bufferOf(ios))) === 0xffffffff) this.store(ios, state(ios) | STATE.bad);
    }

    private ostream(kind: CharKind): Handlers {
        const { numbers } = this, self = this;
        const common = this.stream(kind, "ostream", (f, stream, buffer, standard) => this.initIos(f, kind, iosOf(stream), buffer, standard));
        /** An output function: `write` answers the state to add. */
        const output = (write: (f: Frame, ios: number, a: number[]) => Routine<number>): Handler => function* (f, stream, a) {
            const ok = yield* self.openOutput(f, kind, stream);
            return yield* self.closeOutput(f, stream, ok ? yield* write(f, iosOf(stream), a) : STATE.bad);
        };
        const number = (type: NumberType, convert: (flags: number, a: number[]) => number[] = (_flags, a) => a): Handler =>
            function* (f, stream, a) {
                const ok = yield* self.openOutput(f, kind, stream), ios = iosOf(stream);
                let added = 0;
                if (ok) {
                    const words = convert(u32(ios + IOS_BASE.flags), a);
                    if (!(yield* numbers.insert(f, kind, type, bufferOf(ios), ios, kind.read(ios + IOS.fill), words))) added = STATE.bad;
                }
                return yield* self.closeOutput(f, stream, added);
            };
        const plainBase = (flags: number): boolean => { const base = flags & FLAG.base; return base !== FLAG.oct && base !== FLAG.hex; };
        const floatBits = new DataView(new ArrayBuffer(8));
        return {
            ...common,
            ctorBuffer: common["construct"]!,
            *ctorUninitialized(_f, stream, [, standard, mostDerived]) {
                self.dress(kind, "ostream", stream, mostDerived !== 0);
                if (standard! & 0xff) self.addStandard(iosOf(stream));
                return stream;
            },
            putShort: number("Long", (flags, [value]) => [plainBase(flags) ? value! << 16 >> 16 >>> 0 : value! & 0xffff]),
            putUnsignedShort: number("UnsignedLong", (_flags, [value]) => [value! & 0xffff]),
            putLong: number("Long"), putUnsignedLong: number("UnsignedLong"), putInt64: number("Int64"), putUnsigned64: number("Unsigned64"),
            putBool: number("Bool"), putPointer: number("Pointer"),
            putFloat: number("Double", (_flags, [value]) => {
                floatBits.setUint32(0, value!, true);
                floatBits.setFloat64(0, floatBits.getFloat32(0, true), true);
                return [floatBits.getUint32(0, true), floatBits.getUint32(4, true)];
            }),
            putDouble: number("Double"), putLongDouble: number("LongDouble"),
            putBuffer: function* (f, stream, [source]) {
                const ok = yield* self.openOutput(f, kind, stream), ios = iosOf(stream);
                let added = 0, copied = false;
                if (ok && source) {
                    for (let c = yield* buffers.sgetc(f, kind, source); c !== kind.eof; c = yield* buffers.snextc(f, kind, source)) {
                        if ((yield* buffers.sputc(f, kind, bufferOf(ios), c)) === kind.eof) { added = STATE.bad; break; }
                        copied = true;
                    }
                }
                set64(ios + IOS_BASE.width, 0);
                if (!source) added = STATE.bad;
                else if (!copied) added |= STATE.fail;
                return yield* self.closeOutput(f, stream, added);
            },
            manipulate: (f, stream, [fn]) => f.call(fn!, 0, [stream]),
            *manipulateIos(f, stream, [fn]) { yield* f.call(fn!, 0, [iosOf(stream)]); return stream; },
            put: output(function* (f, ios, [c]) { return (yield* buffers.sputc(f, kind, bufferOf(ios), c!)) === kind.eof ? STATE.bad : 0; }),
            write: output(function* (f, ios, [from, low, high]) {
                const wanted = Number(wide(low!, high!));
                return wanted > 0 && (yield* buffers.sputn(f, bufferOf(ios), from!, low!, high!)) !== wanted ? STATE.bad : 0;
            }),
            flush: (f, stream) => this.flush(f, kind, stream),
            opfx: function* (f, stream) { return +(yield* self.readyToWrite(f, kind, stream)); },
            osfx: (f, stream) => this.afterOutput(f, stream), _Osfx: (f, stream) => this.afterOutput(f, stream),
            *seekp(f, stream, [low, high, way]) { return yield* self.seek(f, kind, stream, OPEN.out, (sb, to) => buffers.seekoff(f, sb, to, [low!, high!], way!, OPEN.out)); },
            *seekpPosition(f, stream, position) { return yield* self.seek(f, kind, stream, OPEN.out, (sb, to) => buffers.seekpos(f, sb, to, position, OPEN.out)); },
            tellp: (f, stream, [result]) => this.tell(f, kind, stream, OPEN.out, result!),
        } satisfies Handlers;
    }

    /** seekp and seekg. */
    private *seek(f: Frame, kind: CharKind, stream: number, way: number, move: (buffer: number, to: number) => Routine<number>): Routine<number> {
        const ios = iosOf(stream), reads = way === OPEN.in;
        if (reads) this.store(ios, state(ios) & ~STATE.eof);
        if (reads) yield* this.openInput(f, kind, stream, true);
        else yield* this.openOutput(f, kind, stream);
        let added = 0;
        if (!(state(ios) & (STATE.fail | STATE.bad))) {
            const to = f.local(FPOS.size);
            yield* move(bufferOf(ios), to);
            if (i64(to + FPOS.offset) + i64(to + FPOS.position) === -1n) added = STATE.fail;
        }
        return yield* reads ? this.closeInput(f, stream, added) : this.closeOutput(f, stream, added);
    }
    private *tell(f: Frame, kind: CharKind, stream: number, way: number, result: number): Routine<number> {
        const ios = iosOf(stream), reads = way === OPEN.in;
        if (reads) yield* this.openInput(f, kind, stream, true);
        else yield* this.openOutput(f, kind, stream);
        setPosition(result, -1);
        if (!(state(ios) & (STATE.fail | STATE.bad))) yield* buffers.seekoff(f, bufferOf(ios), result, [0, 0], FROM_CURRENT, way);
        yield* reads ? this.closeInput(f, stream, 0) : this.closeOutput(f, stream, 0);
        return result;
    }

    // ---- input ----

    /** _Ipfx: whether the stream can read, after the white space if the stream skips it. */
    private *readyToRead(f: Frame, kind: CharKind, stream: number, keepSpace: boolean): Routine<boolean> {
        const ios = iosOf(stream), tie = u32(ios + IOS.tie);
        if (state(ios) !== 0) { yield* this.setState(f, ios, STATE.fail); return false; }
        if (tie) yield* this.flush(f, kind, tie);
        if (!keepSpace && u32(ios + IOS_BASE.flags) & FLAG.skipws) {
            const buffer = bufferOf(ios), implementation = this.locales.ofStream(ios);
            for (let c = yield* buffers.sgetc(f, kind, buffer); ; c = yield* buffers.snextc(f, kind, buffer)) {
                if (c === kind.eof) { yield* this.setState(f, ios, STATE.eof | STATE.fail); break; }
                if (!(yield* this.locales.isSpace(f, implementation, kind, c))) break;
            }
        }
        return state(ios) === 0;
    }
    private *openInput(f: Frame, kind: CharKind, stream: number, keepSpace: boolean): Routine<boolean> {
        yield* buffers.lock(f, bufferOf(iosOf(stream)));
        return yield* this.readyToRead(f, kind, stream, keepSpace);
    }
    private *closeInput(f: Frame, stream: number, added: number): Routine<number> {
        const ios = iosOf(stream);
        if (added) this.store(ios, state(ios) | added);
        yield* buffers.unlock(f, bufferOf(ios));
        if (added) yield* this.check(f, ios);
        return stream;
    }

    private istream(kind: CharKind): Handlers {
        const { numbers } = this, self = this;
        const setCount = (stream: number, count: number): void => set64(stream + ISTREAM_COUNT, count);
        const init = function* (f: Frame, stream: number, buffer: number, standard: boolean): Routine<void> {
            setCount(stream, 0);
            yield* self.initIos(f, kind, iosOf(stream), buffer, standard);
        };
        const common = this.stream(kind, "istream", init);
        const number = (type: NumberType, read: (f: Frame, sb: number, ios: number, to: number) => Routine<number> = (f, sb, ios, to) =>
            numbers.extract(f, kind, type, sb, ios, to)): Handler => function* (f, stream, [to]) {
            const ok = yield* self.openInput(f, kind, stream, false), ios = iosOf(stream);
            return yield* self.closeInput(f, stream, ok ? yield* read(f, bufferOf(ios), ios, to!) : 0);
        };
        /** An unformatted input function: `read` answers how many characters it took and the state to add. */
        const input = (read: (f: Frame, sb: number, a: number[], stream: number) => Routine<readonly [number, number]>, result?: (stream: number) => number | bigint): Handler =>
            function* (f, stream, a) {
                setCount(stream, 0);
                const ok = yield* self.openInput(f, kind, stream, true);
                let added = 0;
                if (ok) {
                    let count = 0;
                    [count, added] = yield* read(f, bufferOf(iosOf(stream)), a, stream);
                    setCount(stream, count);
                }
                yield* self.closeInput(f, stream, added);
                return result ? result(stream) : stream;
            };
        /** get and getline into an array. `line` takes the delimiter off the stream as well. */
        const text = (line: boolean, delimited: boolean): Handler => {
            const read = input(function* (f, sb, [to, low, high, given], stream) {
                const room = wide(low!, high!);
                const delimiter = delimited ? given! & kind.mask : yield* self.locales.widen(f, self.locales.ofStream(iosOf(stream)), kind, NEWLINE);
                let count = 0, stored = 0, added = 0;
                if (room > 0n) {
                    for (let c = yield* buffers.sgetc(f, kind, sb), left = room; ; c = yield* buffers.snextc(f, kind, sb)) {
                        // An empty array takes no character, and a line that does not fit is a failure.
                        if (!line && --left <= 0n) break;
                        if (c === kind.eof) { added |= STATE.eof; break; }
                        if (c === delimiter) {
                            if (line) { count++; yield* buffers.sbumpc(f, kind, sb); }
                            break;
                        }
                        if (line && --left <= 0n) { added |= STATE.fail; break; }
                        kind.write(to! + stored++ * kind.size, c);
                        count++;
                    }
                }
                if (room > 0n) kind.write(to! + stored * kind.size, 0);
                return [count, count === 0 ? added | STATE.fail : added];
            });
            return function* (f, stream, a) {
                if (a[1] || a[2]) kind.write(a[0]!, 0);
                return yield* read(f, stream, a) as Routine;
            };
        };
        const into = (delimited: boolean): Handler => input(function* (f, sb, [target, given], stream) {
            const delimiter = delimited ? given! & kind.mask : yield* self.locales.widen(f, self.locales.ofStream(iosOf(stream)), kind, NEWLINE);
            let count = 0, added = 0;
            for (let c = yield* buffers.sgetc(f, kind, sb); ; c = yield* buffers.snextc(f, kind, sb)) {
                if (c === kind.eof) { added = STATE.eof; break; }
                if (c === delimiter || (yield* buffers.sputc(f, kind, target!, c)) === kind.eof) break;
                count++;
            }
            return [count, count === 0 ? added | STATE.fail : added];
        });
        /** putback and unget. */
        const back = (given: boolean): Handler => function* (f, stream, [c]) {
            const ios = iosOf(stream);
            setCount(stream, 0);
            const old = state(ios);
            self.store(ios, old & ~STATE.eof);
            const ok = yield* self.openInput(f, kind, stream, true);
            const refused = ok && (yield* buffers.back(f, kind, bufferOf(ios), given ? c! : undefined)) === kind.eof;
            return yield* self.closeInput(f, stream, refused ? STATE.bad | old : 0);
        };
        return {
            ...common,
            ctorBuffer: common["construct"]!,
            // The third argument asks for no initialization, which an iostream leaves to its other half.
            *ctorBufferInit(f, stream, [buffer, standard, bare, mostDerived]) {
                self.dress(kind, "istream", stream, mostDerived !== 0);
                setCount(stream, 0);
                if (!(bare! & 0xff)) yield* init(f, stream, buffer!, (standard! & 0xff) !== 0);
                return stream;
            },
            ctorUninitialized: (_f, stream, [, mostDerived]) => {
                this.dress(kind, "istream", stream, mostDerived !== 0);
                this.addStandard(iosOf(stream));
                return stream;
            },
            getShort: number("Long", function* (f, sb, ios, to) {
                const at = f.local(8), added = yield* numbers.extract(f, kind, "Long", sb, ios, at), value = i32(at);
                const fits = value >= -0x8000 && value <= 0x7fff;
                Mem.writeUint16(to, value < -0x8000 ? -0x8000 : value > 0x7fff ? 0x7fff : value);
                return fits ? added : added | STATE.fail;
            }),
            getInt: number("Long"), getLong: number("Long"), getUnsignedShort: number("UnsignedShort"), getUnsignedLong: number("UnsignedLong"),
            getInt64: number("Int64"), getUnsigned64: number("Unsigned64"), getFloat: number("Float"), getDouble: number("Double"),
            getBool: number("Bool"), getPointer: number("Pointer"),
            manipulate: (f, stream, [fn]) => f.call(fn!, 0, [stream]),
            *manipulateIos(f, stream, [fn]) { yield* f.call(fn!, 0, [iosOf(stream)]); return stream; },
            *getBuffer(f, stream, [target]) {
                const ok = yield* self.openInput(f, kind, stream, false), sb = bufferOf(iosOf(stream));
                let added = 0, copied = false;
                if (ok && target) {
                    for (let c = yield* buffers.sgetc(f, kind, sb); ; c = yield* buffers.snextc(f, kind, sb)) {
                        if (c === kind.eof) { added = STATE.eof; break; }
                        if ((yield* buffers.sputc(f, kind, target, c)) === kind.eof) break;
                        copied = true;
                    }
                }
                return yield* self.closeInput(f, stream, copied ? added : added | STATE.fail);
            },
            _Ipfx: function* (f, stream, [keepSpace]) { return +(yield* self.readyToRead(f, kind, stream, (keepSpace! & 0xff) !== 0)); },
            isfx: () => 0,
            gcount: (_f, stream) => i64(stream + ISTREAM_COUNT),
            get: function* (f, stream, a) {
                let c = kind.eof;
                yield* input(function* (g, sb) {
                    c = yield* buffers.sbumpc(g, kind, sb);
                    return c === kind.eof ? [0, STATE.eof | STATE.fail] : [1, 0];
                })(f, stream, a) as Routine;
                return c;
            },
            getCharacter: input(function* (f, sb, [to]) {
                const c = yield* buffers.sbumpc(f, kind, sb);
                if (c === kind.eof) return [0, STATE.eof | STATE.fail];
                kind.write(to!, c);
                return [1, 0];
            }),
            getText: text(false, false), getTextDelimited: text(false, true), getline: text(true, false), getlineDelimited: text(true, true),
            getInto: into(false), getIntoDelimited: into(true),
            ignore: input(function* (f, sb, [low, high, delimiter]) {
                const limit = wide(low!, high!), stop = (delimiter! & kind.intMask) >>> 0;
                let count = 0, left = limit;
                while (limit === UNLIMITED || left-- > 0n) {
                    const c = yield* buffers.sbumpc(f, kind, sb);
                    if (c === kind.eof) return [count, STATE.eof];
                    count++;
                    if (c === stop) break;
                }
                return [count, 0];
            }),
            peek: function* (f, stream, a) {
                let c = kind.eof;
                yield* input(function* (g, sb) { c = yield* buffers.sgetc(g, kind, sb); return [0, c === kind.eof ? STATE.eof : 0]; })(f, stream, a) as Routine;
                return c;
            },
            read: input(function* (f, sb, [to, low, high]) {
                const wanted = Number(wide(low!, high!)), count = wanted > 0 ? yield* buffers.sgetn(f, sb, to!, low!, high!) : 0;
                return [count, count === Math.max(0, wanted) ? 0 : STATE.eof | STATE.fail];
            }),
            readsome: input(function* (f, sb, [to, low, high]) {
                const there = yield* buffers.inAvail(f, sb), wanted = Math.min(Number(wide(low!, high!)), there);
                if (there < 0) return [0, STATE.eof];
                return [wanted > 0 ? yield* buffers.sgetn(f, sb, to!, wanted) : 0, 0];
            }, stream => i64(stream + ISTREAM_COUNT)),
            putback: back(true), unget: back(false),
            *sync(f, stream) {
                const ok = yield* self.openInput(f, kind, stream, true), sb = bufferOf(iosOf(stream));
                const failed = !sb || !ok || (yield* buffers.sync(f, sb)) === 0xffffffff;
                yield* self.closeInput(f, stream, failed && sb && ok ? STATE.bad : 0);
                return failed ? 0xffffffff : 0;
            },
            seekg: (f, stream, [low, high, way]) => this.seek(f, kind, stream, OPEN.in, (sb, to) => buffers.seekoff(f, sb, to, [low!, high!], way!, OPEN.in)),
            seekgPosition: (f, stream, position) => this.seek(f, kind, stream, OPEN.in, (sb, to) => buffers.seekpos(f, sb, to, position, OPEN.in)),
            tellg: (f, stream, [result]) => this.tell(f, kind, stream, OPEN.in, result!),
        } satisfies Handlers;
    }

    private iostream(kind: CharKind): Handlers {
        const self = this;
        const init = function* (f: Frame, stream: number, buffer: number): Routine<void> {
            set64(stream + ISTREAM_COUNT, 0);
            yield* self.initIos(f, kind, iosOf(stream), buffer, false);
        };
        return {
            ...this.stream(kind, "iostream", init),
            *ctorBuffer(f, stream, [buffer, mostDerived]) {
                self.dress(kind, "iostream", stream, mostDerived !== 0);
                yield* init(f, stream, buffer!);
                return stream;
            },
        };
    }

    // ---- functions of namespace std ----

    private library(): Handlers {
        const { rt } = this;
        const raise = (kind: ExceptionKind): Handler => (f, _self, [text]) => f.raise(kind, text ? rt.msvcrt.readGuestCString(text, 0x1000) : "");
        /** A manipulator with an argument is a function and the value to call it with. */
        const manipulator = (key: ManipulatorKey, words = 1): Handler => (_f, _self, [result, ...value]) => {
            set32(result!, u32(rt.statics.manipulators[key]));
            if (words === 1) set32(result! + 4, value[0]!);
            else { set32(result! + 8, value[0]!); set32(result! + 12, value[1]!); }
            return result!;
        };
        const flags = (change: (old: number, value: number) => number): Handler => (_f, _self, [ios, value]) =>
            set32(ios! + IOS_BASE.flags, change(u32(ios! + IOS_BASE.flags), value!) & 0xffff);
        const wideField = (field: number): Handler => (_f, _self, [ios, low, high]) => set64(ios! + field, wide(low!, high!));
        const open = (kind: CharKind): Handler => (_f, _self, [path, mode]) => {
            const openAs = (letters: string): number => {
                const at = rt.allocate((letters.length + 1) * kind.size);
                for (let i = 0; i <= letters.length; i++) kind.write(at + i * kind.size, letters.charCodeAt(i) || 0);
                const file = rt.crt(kind === CHAR ? "fopen" : "_wfopen", path!, at);
                rt.free(at);
                return file;
            };
            const way = mode! | (mode! & OPEN.noCreate ? OPEN.in : 0) | (mode! & OPEN.append ? OPEN.out : 0), letters = OPEN_MODES[way & OPEN.known];
            if (!letters) return 0;
            if (way & OPEN.noReplace && way & OPEN.out) {
                const existing = openAs("r");
                if (existing) { rt.crt("fclose", existing); return 0; }
            }
            const file = openAs(letters);
            if (file && way & OPEN.atEnd && rt.crt("fseek", file, 0, 2)) { rt.crt("fclose", file); return 0; }
            return file;
        };
        const clock = (name: string): Handler => (f) => { const at = f.local(8); rt.kernel32(name, at); return i64(at); };
        return {
            "std.throwBadAlloc": (f) => f.raise("bad_alloc", rt.statics.texts.badAllocation),
            "std.throwBadFunction": (f) => f.raise("bad_function_call", rt.statics.texts.badFunctionCall),
            "std.throwInvalid": raise("invalid_argument"), "std.throwLength": raise("length_error"), "std.throwRange": raise("out_of_range"),
            "std.throwOverflow": raise("overflow_error"), "std.throwRuntime": raise("runtime_error"),
            "std._Syserror_map": (_f, _self, [code]) => rt.statics.messages.get(code! | 0) ?? rt.statics.texts.unknown,
            // Destructors that run while an exception unwinds the stack get this answer too: the unwinder keeps no count.
            "std.uncaught": () => 0, "std.uncaughtCount": () => 0,
            "std.setiosflags": manipulator("manipulator.setiosflags"), "std.resetiosflags": manipulator("manipulator.resetiosflags"),
            "std.setbase": manipulator("manipulator.setbase"), "std.setprecision": manipulator("manipulator.setprecision", 2), "std.setw": manipulator("manipulator.setw", 2),
            "manipulator.setiosflags": flags((old, value) => old | value),
            "manipulator.resetiosflags": flags((old, value) => old & ~value),
            "manipulator.setbase": flags((old, value) => old & ~FLAG.base | (value === 8 ? FLAG.oct : value === 10 ? FLAG.dec : value === 16 ? FLAG.hex : 0)),
            "manipulator.setprecision": wideField(IOS_BASE.precision), "manipulator.setw": wideField(IOS_BASE.width),
            "std.openFile": open(CHAR), "std.openFileWide": open(CHAR_KINDS[1]),
            "std._Query_perf_counter": clock("QueryPerformanceCounter"), "std._Query_perf_frequency": clock("QueryPerformanceFrequency"),
            "std._Xtime_get_ticks": (f, self, a) => (clock("GetSystemTimeAsFileTime")(f, self, a) as bigint) - TICKS_BEFORE_1970,
        };
    }

    /** Constructs cin, cout and the others over the FILEs of the C library. */
    *makeStandard(f: Frame): Routine<void> {
        const { streams } = this.rt.statics;
        const output = (prefix: string): number => streams.find(({ name }) => name === `${prefix}cout`)!.object;
        for (const { name, kind, reads, file, object, buffer, pointer } of streams) {
            const type = reads ? "istream" : "ostream";
            this.dress(kind, type, object, true);
            if (reads) set64(object + ISTREAM_COUNT, 0);
            yield* this.initIos(f, kind, iosOf(object), this.stock.makeStandard(buffer, kind, this.rt.crt("__acrt_iob_func", file)), true);
            set32(pointer, object);
            if (!name.endsWith("cout") && !name.endsWith("clog")) set32(iosOf(object) + IOS.tie, output(kind.prefix));
            if (name.endsWith("cerr")) set32(iosOf(object) + IOS_BASE.flags, FRESH_FLAGS | FLAG.unitbuf);
        }
    }

    handlers(): Handlers {
        const named = (prefix: string, handlers: Handlers): Handlers => Object.fromEntries(Object.entries(handlers).map(([key, handler]) => [prefix + key, handler]));
        return Object.assign(this.base(), this.library(), ...CHAR_KINDS.flatMap(kind => [
            named(`${kind.prefix}ios.`, this.ios(kind)), named(`${kind.prefix}ostream.`, this.ostream(kind)),
            named(`${kind.prefix}istream.`, this.istream(kind)), named(`${kind.prefix}iostream.`, this.iostream(kind)),
        ]));
    }
}

/** Between 1601, where FILETIME starts, and 1970, in units of 100 ns. */
const TICKS_BEFORE_1970 = 116444736000000000n;
/** The combinations of in, out, trunc (0x10), append and binary (0x20) that open a file, as fopen spells them. */
const OPEN_MODES: Record<number, string> = {
    0x01: "r", 0x02: "w", 0x12: "w", 0x0a: "a", 0x21: "rb", 0x22: "wb", 0x32: "wb", 0x2a: "ab",
    0x03: "r+", 0x13: "w+", 0x0b: "a+", 0x23: "r+b", 0x33: "w+b", 0x2b: "a+b",
};