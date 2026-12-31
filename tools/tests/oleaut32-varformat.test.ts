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
