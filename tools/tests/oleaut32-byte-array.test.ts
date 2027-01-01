import { afterEach, beforeEach, expect, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { Oleaut32 } from "../../src/worker/modules/oleaut32";

const system = System.getInstance();
const previous = system.process;
const mem = new Uint8Array(0x20000);
const v = new DataView(mem.buffer);
const src = 0x10100, dst = 0x10200, ref = 0x10300, array = 0x10400, data = 0x10500;
let ole: Oleaut32;
let exhausted = false;
let freed: number[] = [];
const call = (name: string, ...args: number[]) => ole.exports[name]!({} as never, mem, args) as number;

beforeEach(() => {
    mem.fill(0);
    exhausted = false;
    freed = [];
    let heap = 0x11000;
    system.process = { memory: {
        allocHeapBlock(size: number) { if (exhausted) return 0; const p = heap; heap += size; return p; },
        free(p: number) { freed.push(p); }
    } } as any;
    ole = new Oleaut32();
    (ole as any).typeLibRuntime.initialize = () => {};
    ole.initialize({} as any);
    v.setUint16(src, 0x6011, true);
    v.setUint32(src+8, ref, true);
    v.setUint32(ref, array, true);
    v.setUint16(array, 1, true);
    v.setUint32(array+4, 1, true);
    v.setUint32(array+12, data, true);
    v.setUint32(array+16, 5, true);
    v.setInt32(array+20, -7, true);
    mem.set([65,0,0,0,255], data);
});
afterEach(() => { system.process = previous; });

test("VariantChangeTypeEx reads a referenced byte vector as a binary BSTR", () => {
    expect(call("VariantChangeTypeEx",dst,src,1024,2,8)).toBe(0);
    const b = v.getUint32(dst+8,true);
    expect(v.getUint16(dst,true)).toBe(8);
    expect(call("SysStringByteLen",b)).toBe(5);
    expect(Array.from(mem.slice(b,b+7))).toEqual([65,0,0,0,255,0,0]);
    expect(v.getUint16(src,true)).toBe(0x6011);
    expect(v.getUint32(ref,true)).toBe(array);
    call("VariantClear",dst);
    expect(freed).toEqual([b-4]);
});

test("VariantChangeType also accepts direct vectors and zero bytes", () => {
    v.setUint16(src,0x2011,true);
    v.setUint32(src+8,array,true);
    v.setUint32(array+16,0,true);
    v.setUint32(array+12,0,true);
    expect(call("VariantChangeType",dst,src,0,8)).toBe(0);
    const b = v.getUint32(dst+8,true);
    expect(b).toBeGreaterThan(0);
    expect(call("SysStringByteLen",b)).toBe(0);
});

test("in-place conversion preserves borrowed array storage", () => {
    expect(call("VariantChangeTypeEx",src,src,1024,2,8)).toBe(0);
    expect(v.getUint16(src,true)).toBe(8);
    expect(mem[data]).toBe(65);
    expect(freed).toEqual([]);
});

test("invalid descriptors, dimensions and ranges leave the destination unchanged", () => {
    v.setUint16(dst,3,true);
    for(const [off,bad] of [[ref,0],[ref,mem.length-8],[array,2],[array+4,4],[array+12,mem.length-3],[array+16,0xffffffff]]) {
        const old=v.getUint32(off!,true);
        v.setUint32(off!,bad!,true);
        expect(call("VariantChangeTypeEx",dst,src,1024,2,8)).toBe(0x80070057);
        expect(v.getUint16(dst,true)).toBe(3);
        v.setUint32(off!,old,true);
    }
});

test("out of memory preserves the destination", () => {
    exhausted=true;
    v.setUint16(dst,3,true);
    expect(call("VariantChangeType",dst,src,0,8)).toBe(0x8007000e);
    expect(v.getUint16(dst,true)).toBe(3);
});

test("locked owned vector remains intact on in-place failure", () => {
    v.setUint16(src,0x2011,true);
    v.setUint32(src+8,array,true);
    v.setUint32(array+8,1,true);
    expect(call("VariantChangeType",src,src,0,8)).toBe(0x8002000d);
    expect(v.getUint16(src,true)).toBe(0x2011);
    expect(v.getUint32(src+8,true)).toBe(array);
    expect(freed).toEqual([0x11000]);
});
