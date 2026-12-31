import { runGuestRoutine, type GuestRoutine } from "../../thunking/guest-routine";
import type { X86Context } from "../../thunking/thunk-dispatcher";
import { Mem } from "../../memory/mem-accessor";
import { isValidUserAddress } from "../../memory/address-guard";
import type { TypeInfoDescriptor } from "./typelib-types";

export function invokeMember(ctx: X86Context, mem: Uint8Array, args: number[], entry: TypeInfoDescriptor) {
    const [, object, id, flags, params, result] = args;
    const method = entry.methods?.find(m => m.id === (id | 0) && (m.flags & flags));
    if (!method || method.offset < 12) return 0x80020003;
    const read = (p: number, n: number) => isValidUserAddress(mem, p, n, "r");
    if (!read(object, 4) || !read(params, 16)) return 0x80004003;
    const table = Mem.readUint32(object) ?? 0;
    if (!read(table, method.offset + 4)) return 0x80004003;
    const fn = Mem.readUint32(table + method.offset) ?? 0;
    const count = Mem.readUint32(params + 8) ?? 0;
    const array = Mem.readUint32(params) ?? 0;
    if (count > 64 || count && !read(array, count * 16)) return 0x8002000e;
    const values = [object];
    let remaining = count, outType = 0;
    for (const arg of method.args) {
        const base = arg.type & 0xfff;
        if (arg.flags & 8) {
            if (!(arg.type & 0x4000) || !isValidUserAddress(mem, result, 16, "rw")) return 0x80004003;
            outType = base;
            values.push(base === 12 ? result : result + 8);
            continue;
        }
        if (!remaining) return 0x8002000e;
        const p = array + --remaining * 16;
        let source = Mem.readUint16(p) ?? 0;
        if (arg.type === 0x400c) { values.push(p); continue; }
        if (arg.type === 12) {
            // A VARIANT by value takes any type, so nothing is converted.
            for (let i = 0; i < 16; i += 4) values.push(Mem.readUint32(p + i) ?? 0);
            continue;
        }
        let addr = p + 8;
        if (source & 0x4000) {
            addr = Mem.readUint32(addr) ?? 0;
            source &= ~0x4000;
            const size = source === 17 ? 1 : [2,11].includes(source) ? 2 : [5,6,7].includes(source) ? 8 : source === 12 ? 16 : 4;
            if (!read(addr, size)) return 0x80004003;
        }
        if (source !== base && !([2,3,11,17,19].includes(base) && [2,3,11,17,19].includes(source))) return 0x80020005;
        const bits = source === 17 ? mem[addr] : [2,11].includes(source) ? Mem.readUint16(addr) ?? 0 : Mem.readUint32(addr) ?? 0;
        if (arg.type & 0x4000) values.push(addr);
        else if ([5,6,7].includes(base)) values.push(bits, Mem.readUint32(addr + 4) ?? 0);
        else if ([2,3,4,8,9,11,13,17,19].includes(base)) values.push(source === 2 || source === 11 ? bits << 16 >> 16 : source === 17 ? bits & 255 : bits);
        else return 0x80020008;
    }
    if (remaining) return 0x8002000e;
    if (outType) mem.fill(0, result, result + 16);
    return runGuestRoutine(ctx, mem, (function* (): GuestRoutine {
        const hr = yield {fn, args: values, tag: "ITypeInfo.Invoke"};
        if (!(hr >>> 31) && outType && outType !== 12) Mem.writeUint16(result, outType);
        return hr;
    })(), 32, "ITypeInfo.Invoke");
}
