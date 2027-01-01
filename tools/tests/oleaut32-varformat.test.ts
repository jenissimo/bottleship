import { afterEach, beforeEach, expect, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { Oleaut32 } from "../../src/worker/modules/oleaut32";

const system = System.getInstance();
const previous = system.process;
const mem = new Uint8Array(0x20000);
const v = new DataView(mem.buffer);
const src = 0x10100, fmt = 0x10200, dst = 0x10400;
let ole: Oleaut32;
let exhausted = false;
const call = (name: string, ...args: number[]) => ole.exports[name]!({} as never, mem, args) as number;

beforeEach(() => {
    mem.fill(0);
    exhausted = false;
    let heap = 0x11000;
    system.process = { memory: {
        allocHeapBlock(size: number) { if (exhausted) return 0; const p = heap; heap += size; return p; },
        free() {}
    } } as any;
    ole = new Oleaut32();
    (ole as any).typeLibRuntime.initialize = () => {};
    ole.initialize({} as any);
    v.setUint16(src, 2, true);
});
afterEach(() => { system.process = previous; });

function format(mask: string, value: number): string {
    for (let i = 0; i <= mask.length; i++) v.setUint16(fmt + i * 2, mask.charCodeAt(i) || 0, true);
    v.setInt16(src + 8, value, true);
    expect(call("VarFormat", src, fmt, 1, 1, 0, dst)).toBe(0);
    const p = v.getUint32(dst, true);
    const size = call("SysStringByteLen", p);
    expect(v.getUint16(p + size, true)).toBe(0);
    return new TextDecoder("utf-16le").decode(mem.slice(p, p + size));
}

test("VarFormat pads required digits without clipping larger numbers", () => {
    expect(format("000", 7)).toBe("007");
    expect(format("00", 123)).toBe("123");
    expect(format("0000", -11)).toBe("-0011");
    expect(format("##0", 0)).toBe("0");
    expect(format("##", 0)).toBe("");
});

test("VarFormat reads an indirect signed integer and preserves the input", () => {
    v.setUint16(src, 0x4003, true);
    v.setUint32(src + 8, 0x10600, true);
    v.setInt32(0x10600, -13, true);
    v.setUint16(fmt, 48, true);
    expect(call("VarFormat", src, fmt, 0, 0, 0, dst)).toBe(0);
    const p = v.getUint32(dst, true);
    expect(new TextDecoder("utf-16le").decode(mem.slice(p, p + 6))).toBe("-13");
    expect(v.getUint32(src + 8, true)).toBe(0x10600);
});

test("VarFormat validates pointers and reports allocation failure", () => {
    expect(call("VarFormat", src, 0, 0, 0, 0, mem.length - 1)).toBe(0x80070057);
    expect(call("VarFormat", src, mem.length - 1, 0, 0, 0, dst)).toBe(0x80070057);
    exhausted = true;
    expect(call("VarFormat", src, 0, 0, 0, 0, dst)).toBe(0x8007000e);
});

function readBstr(slot: number): string {
    const p = v.getUint32(slot, true);
    return new TextDecoder("utf-16le").decode(mem.slice(p, p + call("SysStringByteLen", p)));
}

test("integer converters respect the argument width", () => {
    for (const [name, text] of [["I2", "-1"], ["I4", "65535"], ["UI1", "255"]] as const) {
        expect(call("VarBstrFrom" + name, 65535, 0, 0, dst)).toBe(0);
        expect(readBstr(dst)).toBe(text);
    }
});

test("BSTR concatenation and comparison preserve embedded zeros", () => {
    const a = call("SysAllocStringLen", 0, 3);
    const b = call("SysAllocStringLen", 0, 3);
    mem.set([65, 0, 0, 0, 66, 0], a);
    mem.set([65, 0, 0, 0, 67, 0], b);
    expect(call("VarBstrCat", a, b, dst)).toBe(0);
    expect(readBstr(dst)).toBe("A\0BA\0C");
    expect(call("VarBstrCmp", a, b, 0, 0)).toBe(0);
    expect(call("VarBstrCmp", b, a, 0, 0)).toBe(2);
    expect(call("VarBstrCmp", a, a, 0, 0)).toBe(1);
    expect(call("VarBstrCat", 0, a, dst)).toBe(0);
    expect(readBstr(dst)).toBe("A\0B");
});

function parse(text: string, flags = 0x1fff) {
    for (let i = 0; i <= text.length; i++) v.setUint16(fmt + i * 2, text.charCodeAt(i) || 0, true);
    v.setInt32(src, 16, true);
    v.setUint32(src + 4, flags, true);
    return call("VarParseNumFromStr", fmt, 1033, 0, src, dst);
}

test("decimal NUMPARSE strips zeros and transfers sign and scale to R8", () => {
    expect(parse(" -0012.300 ")).toBe(0);
    expect(v.getInt32(src, true)).toBe(3);
    expect([...mem.slice(dst, dst + 3)]).toEqual([1, 2, 3]);
    expect(v.getInt32(src + 20, true)).toBe(-1);
    expect(v.getInt32(src + 12, true)).toBe(11);
    expect(call("VarNumFromParseNum", src, dst, 1 << 5, fmt)).toBe(0);
    expect(v.getUint16(fmt, true)).toBe(5);
    expect(v.getFloat64(fmt + 8, true)).toBe(-12.3);
});

test("decimal NUMPARSE observes USE_ALL and the requested type", () => {
    expect(parse("123abc")).toBe(0x80020005);
    expect(parse("123abc", 0)).toBe(0);
    expect(v.getInt32(src + 12, true)).toBe(3);
    expect(call("VarNumFromParseNum", src, dst, 1 << 3, fmt)).toBe(0);
    expect(v.getUint16(fmt, true)).toBe(3);
    expect(v.getInt32(fmt + 8, true)).toBe(123);
    expect(parse("0")).toBe(0);
    expect(v.getInt32(src, true)).toBe(1);
    expect(mem[dst]).toBe(0);
});

function wide(text: string) {
    for (let i = 0; i <= text.length; i++) v.setUint16(fmt + i * 2, text.charCodeAt(i) || 0, true);
    return fmt;
}

test("VarDateFromUdate and VarFormat use calendar days independent of host timezone", () => {
    [2000,2,0,29,12,30,0,0,60].forEach((n, i) => v.setUint16(src + i * 2, n, true));
    expect(call("VarDateFromUdate", src, 0, dst)).toBe(0);
    expect(v.getFloat64(dst, true)).toBeCloseTo(36585 + 12.5/24, 8);
    v.setUint16(src, 7, true);
    v.setFloat64(src+8, v.getFloat64(dst, true), true);
    expect(call("VarFormat",src,wide("yymmdd hh:nn:ss"),1,1,0,dst)).toBe(0);
    expect(readBstr(dst)).toBe("000229 12:30:00");
    v.setFloat64(src+8,-1.25,true);
    expect(call("VarFormat",src,wide("yyyy-mm-dd hh:mm"),1,1,0,dst)).toBe(0);
    expect(readBstr(dst)).toBe("1899-12-29 06:00");
});

test("date variants retain chronological order and day differences", () => {
    for (const p of [src,fmt]) v.setUint16(p,7,true);
    for (const [days,cmp] of [[-1,2],[0,1],[29,0],[30,0],[31,0]]) {
        v.setFloat64(src+8,45000,true);
        v.setFloat64(fmt+8,45000+days,true);
        expect(call("VarCmp",src,fmt,1033,0)).toBe(cmp);
        expect(call("VarSub",fmt,src,dst)).toBe(0);
        expect(v.getFloat64(dst+8,true)).toBe(days);
    }
});

test("integer narrowing checks bounds, preserves the destination and supports an aliased source", () => {
    v.setUint16(src,3,true);
    v.setInt32(src+8,-32769,true);
    expect(call("VariantChangeType",src,src,0,2)).toBe(0x8002000a);
    expect(v.getInt32(src+8,true)).toBe(-32769);
    v.setInt32(src+8,-32768,true);
    expect(call("VariantChangeType",src,src,0,2)).toBe(0);
    expect(call("VariantChangeType",src,src,0,2)).toBe(0);
    expect(call("VariantChangeType",src,src,0,3)).toBe(0);
    expect(v.getInt32(src+8,true)).toBe(-32768);
});

test("string converters handle signed decimal, ties, different bases and invalid input", () => {
    for (const [s,n] of [["&H2F",47],["&O17",15],["-2.5",-2],["3.5",4]] as const) {
        v.setUint32(dst,0xdeadbeef,true);
        expect(call("VarI2FromStr",wide(s),1033,0,dst)).toBe(0);
        expect(v.getInt16(dst,true)).toBe(n);
        expect(v.getUint16(dst+2,true)).toBe(0xdead);
    }
    expect(call("VarI2FromStr",wide("32768"),1033,0,dst)).toBe(0x8002000a);
    expect(call("VarI4FromStr",wide("1.234,5"),1031,0,dst)).toBe(0);
    expect(v.getInt32(dst,true)).toBe(1234);
    expect(call("VarI4FromStr",wide("11abc"),1033,0,dst)).toBe(0x80020005);
    v.setFloat64(src,1234.125,true);
    expect(call("VarBstrFromR8",v.getUint32(src,true),v.getUint32(src+4,true),1033,0,dst)).toBe(0);
    expect(readBstr(dst)).toBe("1234.125");
});

test("integer masks keep sign literals and choose separate positive, negative and zero sections", () => {
    const mask = "+0000;- 0000;  0000";
    expect(format(mask, 52)).toBe("+0052");
    expect(format(mask, -5)).toBe("- 0005");
    expect(format(mask, 0)).toBe("  0000");
});

test("by-reference integers convert the referenced value and leave the caller's storage intact", () => {
    v.setUint16(src, 0x4002, true);
    v.setUint32(src + 8, fmt, true);
    v.setInt16(fmt, -14, true);
    expect(call("VariantChangeType", dst, src, 0, 3)).toBe(0);
    expect(v.getInt32(dst + 8, true)).toBe(-14);
    expect(call("VariantChangeType", src, src, 0, 2)).toBe(0);
    expect(v.getUint16(src, true)).toBe(2);
    expect(v.getInt16(src + 8, true)).toBe(-14);
    expect(v.getInt16(fmt, true)).toBe(-14);
});

test("VariantCopyInd dereferences BSTR* while VariantCopy preserves the reference", () => {
    v.setUint16(src, 0x4008, true);
    v.setUint32(src + 8, fmt, true);
    v.setUint32(fmt, fmt + 12, true);
    v.setUint32(fmt + 8, 3, true);
    mem.set([65, 0, 66, 0xfe], fmt + 12);
    expect(call("VariantCopy", dst, src)).toBe(0);
    expect(v.getUint16(dst, true)).toBe(0x4008);
    expect(v.getUint32(dst + 8, true)).toBe(fmt);
    expect(call("VariantCopyInd", dst, src)).toBe(0);
    expect(v.getUint16(dst, true)).toBe(8);
    const ptr = v.getUint32(dst + 8, true);
    expect(ptr).not.toBe(fmt + 12);
    expect([...mem.subarray(ptr, ptr + 5)]).toEqual([65, 0, 66, 0, 0]);
    expect(v.getUint32(ptr - 4, true)).toBe(3);
    v.setUint32(src + 8, mem.length - 1, true);
    expect(call("VariantCopyInd", dst, src)).toBe(0x80070057);
});

test("VariantChangeTypeEx converts signed short coordinates to single precision and back", () => {
    v.setInt16(src + 8, -32768, true);
    expect(call("VariantChangeTypeEx", dst, src, 0, 0, 4)).toBe(0);
    expect(v.getFloat32(dst + 8, true)).toBe(-32768);
    for (const [value, expected] of [[-2.5, -2], [3.5, 4], [4.1, 4]]) {
        v.setFloat32(dst + 8, value!, true);
        expect(call("VariantChangeTypeEx", src, dst, 0, 0, 2)).toBe(0);
        expect(v.getInt16(src + 8, true)).toBe(expected);
    }
    v.setFloat32(dst + 8, 32767.5, true);
    expect(call("VariantChangeTypeEx", src, dst, 0, 0, 2)).toBe(0x8002000a);
});

test("VarFormat handles double precision integers with a fifteen-digit zero mask", () => {
    v.setUint16(src, 5, true);
    for (const [value, expected] of [[345678901234, "000345678901234"], [999999999999999, "999999999999999"]] as const) {
        v.setFloat64(src + 8, value, true);
        expect(call("VarFormat",src,wide("000000000000000"),1,1,0,dst)).toBe(0);
        const p = v.getUint32(dst, true);
        expect(new TextDecoder("utf-16le").decode(mem.slice(p,p+30))).toBe(expected);
    }
});

test("VariantChangeTypeEx reads both words of a referenced DATE including its fractional part", () => {
    v.setUint16(src, 0x4007, true);
    v.setUint32(src + 8, fmt, true);
    v.setFloat64(fmt, 45297.375, true);
    for (const type of [7,5]) {
        expect(call("VariantChangeTypeEx",dst,src,0,0,type)).toBe(0);
        expect(v.getUint16(dst, true)).toBe(type);
        expect(v.getFloat64(dst + 8, true)).toBe(45297.375);
    }
});

test("VarFormat without a mask keeps the fraction of a real number", () => {
    const text = (type: number, value: number) => {
        v.setUint16(src, type, true);
        if (type === 4) v.setFloat32(src + 8, value, true);
        else v.setFloat64(src + 8, value, true);
        expect(call("VarFormat", src, 0, 1, 1, 0, dst)).toBe(0);
        const p = v.getUint32(dst, true);
        return new TextDecoder("utf-16le").decode(mem.slice(p, p + call("SysStringByteLen", p)));
    };
    expect([text(5, 1.5), text(5, -0.25), text(4, 0.1)]).toEqual(["1.5", "-0.25", "0.1"]);
});

test("VarUdateFromDate unpacks signed dates, day of year, weekday and time", () => {
    const unpack = (days: number, out = dst) => {
        v.setFloat64(src, days, true);
        return call("VarUdateFromDate", v.getUint32(src, true), v.getUint32(src + 4, true), 0, out);
    };
    const fields = () => Array.from({length: 9}, (_, i) => v.getUint16(dst + 2 * i, true));
    expect(unpack(0)).toBe(0);
    expect(fields()).toEqual([1899, 12, 6, 30, 0, 0, 0, 0, 364]);
    expect(unpack(-1.25)).toBe(0);
    expect(fields()).toEqual([1899, 12, 5, 29, 6, 0, 0, 0, 363]);
    expect(unpack(36585.5)).toBe(0);
    expect(fields()).toEqual([2000, 2, 2, 29, 12, 0, 0, 0, 60]);
    expect(unpack(NaN)).toBe(0x80070057);
    expect(unpack(2958466)).toBe(0x80070057);
    expect(unpack(0, mem.length - 17)).toBe(0x80070057);
});

function readDate(input: string, flags = 0, lcid = 0x409): number {
    for (let i = 0; i <= input.length; i++) v.setUint16(src + i * 2, input.charCodeAt(i) || 0, true);
    return call("VarDateFromStr", src, lcid, flags, dst);
}

test("VarDateFromStr reads unambiguous Gregorian year-first dates across locales", () => {
    for (const locale of [0x409, 0x407, 0x400]) {
        expect(readDate("#2000-02-29 12:00:00#", 0, locale)).toBe(0);
        expect(v.getFloat64(dst, true)).toBe(36585.5);
    }
    expect(readDate("1899-12-29 06:00:00")).toBe(0);
    expect(v.getFloat64(dst, true)).toBe(-1.25);
    expect(readDate("1899-12-30")).toBe(0);
    expect(v.getFloat64(dst, true)).toBe(0);
});

test("VarDateFromStr handles separated date and time fields and projection flags", () => {
    expect(readDate(" #18:00:00# ")).toBe(0);
    expect(v.getFloat64(dst, true)).toBe(0.75);
    expect(readDate("2000-02-29 09:10:11", 1)).toBe(0);
    expect(v.getFloat64(dst, true)).toBeCloseTo(33011 / 86400, 10);
    expect(readDate("2000-02-29 12:00", 2)).toBe(0);
    expect(v.getFloat64(dst, true)).toBe(36585);
});

test("VarDateFromStr rejects malformed literals and invalid memory", () => {
    for (const bad of ["", "1900-02-29", "#2024-01-02", "2024-02-30", "24:01:00", "12:60:00", "2022-10-10xyz"]) {
        expect(readDate(bad)).toBe(0x80020005);
    }
    expect(call("VarDateFromStr", src, 0x409, 0, mem.length - 7)).toBe(0x80070057);
    v.setUint16(mem.length - 2, 49, true);
    expect(call("VarDateFromStr", mem.length - 2, 0x409, 0, dst)).toBe(0x80070057);
});
