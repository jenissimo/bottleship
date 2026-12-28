/**
 * The objects of the VS2015+ C++ library as a 32-bit program sees them.
 *
 * The compiler inlines most of iostreams, so a program reads these fields and calls through these
 * vtables itself, and its own filebuf and stringbuf extend them. Offsets are those of the
 * compiler's class layout report. Virtual functions of one name stand in reverse order of
 * their declaration.
 */
import { NARROW, WIDE, type CharCode } from "../api/msvcp140-exports";
import { Mem } from "../core/memory/mem-accessor";
import { EXCEPTION_SLOTS } from "./crt-cpp-exception";

export const u8 = (at: number): number => Mem.readUint8(at) ?? 0;
export const u32 = (at: number): number => (Mem.readUint32(at) ?? 0) >>> 0;
export const i32 = (at: number): number => (Mem.readUint32(at) ?? 0) | 0;
export const set8 = (at: number, value: number): void => { Mem.writeUint8(at, value & 0xff); };
export const set32 = (at: number, value: number): void => { Mem.writeUint32(at, value >>> 0); };
export const i64 = (at: number): bigint => (BigInt(i32(at + 4)) << 32n) | BigInt(u32(at));
export const set64 = (at: number, value: bigint | number): void => {
    const bits = BigInt.asUintN(64, BigInt(value));
    set32(at, Number(bits & 0xffffffffn));
    set32(at + 4, Number(bits >> 32n));
};
/** A 64-bit argument from its two stack words. */
export const wide = (low: number, high: number): bigint => (BigInt(high | 0) << 32n) | BigInt(low >>> 0);

/** What the narrow and the wide form of a template do differently. */
export interface CharKind {
    /** Goes before the kind of a handler key: "" or "w". */
    prefix: "" | "w";
    code: CharCode;
    size: 1 | 2;
    /** Masks a character that arrives in a register or a stack slot. */
    mask: number;
    /** traits::eof() as an int_type, and the bits of a register that hold an int_type. */
    eof: number;
    intMask: number;
    read(at: number): number;
    write(at: number, value: number): void;
}

export const CHAR: CharKind = {
    prefix: "", code: NARROW, size: 1, mask: 0xff, eof: 0xffffffff, intMask: 0xffffffff, read: u8, write: set8,
};
export const WCHAR: CharKind = {
    prefix: "w", code: WIDE, size: 2, mask: 0xffff, eof: 0xffff, intMask: 0xffff,
    read: at => Mem.readUint16(at) ?? 0, write: (at, value) => { Mem.writeUint16(at, value & 0xffff); },
};
export const CHAR_KINDS = [CHAR, WCHAR] as const;

export const IOS_BASE = {
    standardIndex: 0x08, state: 0x0c, exceptions: 0x10, flags: 0x14, precision: 0x18, width: 0x20, slots: 0x28, callbacks: 0x2c, locale: 0x30,
} as const;
/** basic_ios continues ios_base; `end` is its size. */
export const IOS = { buffer: 0x38, tie: 0x3c, fill: 0x40, end: 0x48 } as const;
/** ios_base's lists: iword and pword by index, and the registered callbacks. */
export const SLOT = { next: 0, index: 4, integer: 8, pointer: 12, size: 16 } as const;
export const CALLBACK = { next: 0, index: 4, fn: 8, size: 12 } as const;

export const STREAMBUF = {
    /** The six pointers and counts of a buffer without storage of its own. */
    getFirst: 0x04, putFirst: 0x08, getNext: 0x14, putNext: 0x18, getCount: 0x24, putCount: 0x28,
    /** Pointers to the ones in use, which lie in a FILE when a filebuf shares its buffer. */
    getFirstAt: 0x0c, putFirstAt: 0x10, getNextAt: 0x1c, putNextAt: 0x20, getCountAt: 0x2c, putCountAt: 0x30,
    locale: 0x34, end: 0x38,
} as const;

export const ISTREAM_COUNT = 8;
/** Where a stream class keeps its virtual base basic_ios, and what the vbtable at offset 0 says. */
export const OSTREAM_IOS = 0x08, ISTREAM_IOS = 0x18, IOSTREAM_IOS = 0x20;
/** The ostream inside an iostream. */
export const IOSTREAM_OUT = 0x10;

/** A locale object is two words; the second is its _Locimp. */
export const LOCALE = { implementation: 4, size: 8 } as const;
export const FACET = { refs: 4, end: 8 } as const;
export const LOCIMP = { facets: 0x08, count: 0x0c, categories: 0x10, transparent: 0x14, name: 0x18, size: 0x20 } as const;
export const CTYPE = { table: 0x0c, owned: 0x10, localeName: 0x14, size: 0x18, wideSize: 0x44 } as const;
export const CODECVT = { conversion: 0x08, wideSize: 0x34 } as const;
export const FPOS = { offset: 0, position: 8, state: 0x10, size: 0x18 } as const;
/** std::string and std::wstring: inline text or its address, length, capacity. */
export const STRING = { length: 0x10, capacity: 0x14, size: 0x18, inlineBytes: 0x10 } as const;

const FACET_SLOTS = ["facet._Incref", "facet._Decref"];

/** Handler keys by vtable slot. `%` stands for the prefix of the character kind. */
export const VTABLES: Record<string, string[]> = {
    facet_base: ["facet_base.deleting", "facet._Incref", "facet._Decref"],
    facet: ["facet.deleting", ...FACET_SLOTS],
    locimp: ["locimp.deleting", ...FACET_SLOTS],
    ctype_base: ["facet.deleting", ...FACET_SLOTS],
    codecvt_base: ["facet.deleting", ...FACET_SLOTS, "codecvt_base.do_always_noconv", "codecvt_base.do_max_length", "codecvt_base.do_encoding"],
    ctype: ["ctype.deleting", ...FACET_SLOTS, "ctype.do_tolowerText", "ctype.do_tolower", "ctype.do_toupperText", "ctype.do_toupper",
        "ctype.do_widenText", "ctype.do_widen", "ctype.do_narrowText", "ctype.do_narrow"],
    wctype: ["wctype.deleting", ...FACET_SLOTS, "wctype.do_isText", "wctype.do_is", "wctype.do_scan_is", "wctype.do_scan_not",
        "wctype.do_tolowerText", "wctype.do_tolower", "wctype.do_toupperText", "wctype.do_toupper",
        "wctype.do_widenText", "wctype.do_widen", "wctype.do_narrowText", "wctype.do_narrow"],
    codecvt: ["facet.deleting", ...FACET_SLOTS, "codecvt.do_always_noconv", "codecvt_base.do_max_length", "codecvt_base.do_encoding",
        "codecvt.do_in", "codecvt.do_out", "codecvt.do_unshift", "codecvt.do_length"],
    wcodecvt: ["facet.deleting", ...FACET_SLOTS, "wcodecvt.do_always_noconv", "wcodecvt.do_max_length", "wcodecvt.do_encoding",
        "wcodecvt.do_in", "wcodecvt.do_out", "wcodecvt.do_unshift", "wcodecvt.do_length"],
    "%num_get": ["facet.deleting", ...FACET_SLOTS, ...["Pointer", "LongDouble", "Double", "Float", "Unsigned64", "Int64", "UnsignedLong", "Long",
        "UnsignedInt", "UnsignedShort", "Bool"].map(type => `%num_get.do_get${type}`)],
    "%num_put": ["facet.deleting", ...FACET_SLOTS, ...["Pointer", "LongDouble", "Double", "Unsigned64", "Int64", "UnsignedLong", "Long", "Bool"]
        .map(type => `%num_put.do_put${type}`)],
    ios_base: ["ios_base.deleting"],
    "%ios": ["%ios.deleting"],
    // The destructor of a class with a virtual base is entered with the address of that base.
    "%ostream": ["%ostream.deletingAtBase"],
    "%istream": ["%istream.deletingAtBase"],
    "%iostream": ["%iostream.deletingAtBase"],
    "%streambuf": ["%streambuf.deleting", ...["_Lock", "_Unlock", "overflow", "pbackfail", "showmanyc", "underflow", "uflow", "xsgetn", "xsputn",
        "seekoff", "seekpos", "setbuf", "sync", "imbue"].map(name => `%streambuf.${name}`)],
    // The buffers of cin, cout and cerr, over the FILE of the C library.
    "%filebuf": ["%streambuf.deleting", "filebuf._Lock", "filebuf._Unlock", "%filebuf.overflow", "%filebuf.pbackfail", "%streambuf.showmanyc",
        "%filebuf.underflow", "%filebuf.uflow", "%streambuf.xsgetn", "%filebuf.xsputn", "%streambuf.seekoff", "%streambuf.seekpos",
        "%streambuf.setbuf", "filebuf.sync", "%streambuf.imbue"],
    exception: [...EXCEPTION_SLOTS],
    iostream_category: ["category.deleting", "category.name", "category.message", "category.default_error_condition",
        "category.equivalentCode", "category.equivalentCondition"],
};

/** The slot of a virtual function, by the key of its handler without the kind. */
function slotsOf(table: string): Record<string, number> {
    return Object.fromEntries(VTABLES[table]!.map((key, slot) => [key.slice(key.indexOf(".") + 1), slot]));
}
export const STREAMBUF_SLOT = slotsOf("%streambuf");
export const CTYPE_SLOT = slotsOf("ctype");
export const WCTYPE_SLOT = slotsOf("wctype");
export const CODECVT_SLOT = slotsOf("codecvt");
export const NUM_GET_SLOT = slotsOf("%num_get");
export const NUM_PUT_SLOT = slotsOf("%num_put");
/** numpunct is instantiated in the program. */
export const NUMPUNCT_SLOT = { decimal_point: 3, thousands_sep: 4, grouping: 5, falsename: 6, truename: 7 } as const;

/** Argument bytes of the functions that only a vtable or the exception tables lead to. */
export const INTERNAL_BYTES: Record<string, number> = {
    "exception.what": 0, "exception.destroy": 0, "exception.copy": 4,
    "category.name": 0, "category.message": 8, "category.default_error_condition": 8, "category.equivalentCode": 8, "category.equivalentCondition": 8,
    "filebuf._Lock": 0, "filebuf._Unlock": 0, "filebuf.sync": 0,
    ...Object.fromEntries(CHAR_KINDS.flatMap(({ prefix }) =>
        [["overflow", 4], ["pbackfail", 4], ["underflow", 0], ["uflow", 0], ["xsputn", 12]].map(([name, bytes]) => [`${prefix}filebuf.${name}`, bytes]))),
};
