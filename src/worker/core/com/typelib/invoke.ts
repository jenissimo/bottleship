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
        const source = Mem.readUint16(p) ?? 0;
        if (arg.type === 0x400c) { values.push(p); continue; }
        if (source !== base && !([2,3,11,17,19].includes(base) && [2,3,11,17,19].includes(source))) return 0x80020005;
        const bits = Mem.readUint32(p + 8) ?? 0;
        if (arg.type & 0x4000) values.push(p + 8);
        else if (base === 12) for (let i = 0; i < 16; i += 4) values.push(Mem.readUint32(p + i) ?? 0);
        else if ([5,6,7].includes(base)) values.push(bits, Mem.readUint32(p + 12) ?? 0);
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
